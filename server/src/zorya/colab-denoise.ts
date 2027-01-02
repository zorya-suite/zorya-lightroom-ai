import path from "node:path";
import { MAX_MANIFEST_JSON_BYTES, readTextFileSafe, writeFileSafe } from "./io-guard.js";
import {
  AI_GATE_ENV,
  AI_PAID_COST_ENV,
  AiCostNotAuthorizedError,
  AiGateDisabledError,
  CloudAuthorizationError,
  parseAiGate,
  parsePaidAiGate,
  type PerBatchCloudAuthorization,
} from "./model-router.js";
import {
  assertPathOutsideRepo,
  MAX_CLOUD_PREVIEW_EDGE,
  redactSensitiveText,
  stripSensitiveExif,
  verifyDownscaledPreview,
  type EssentialExif,
} from "./privacy.js";

// PT-BR: Variável de ambiente que controla o opt-in isolado de Colab para denoise pesado (padrão false).
// EN-GB: Environment variable controlling the isolated Colab heavy-denoise opt-in (default false).
// AI-CTX: Disabled by default; requires ZORYA_AI_ENABLED=true and ZORYA_ALLOW_PAID_AI=true as well.
export const COLAB_DENOISE_GATE_ENV = "ZORYA_COLAB_DENOISE_ENABLED";
export const COLAB_DENOISE_REQUEST_SCHEMA = "zorya-colab-denoise-v1";
export const COLAB_DENOISE_RESULT_SCHEMA = "zorya-colab-denoise-result-v1";
export const MAX_COLAB_DENOISE_ITEMS = 50;

const SAFE_BATCH_ID_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;
const CATALOG_SUFFIX_PATTERN = /\.lrcat(?:-[A-Za-z0-9._-]+)?$/i;

const ALLOWED_RESULT_BUNDLE_KEYS: ReadonlySet<string> = new Set([
  "schema",
  "batch_id",
  "created_at",
  "secrets_included",
  "catalog_write",
  "results",
]);

const ALLOWED_RESULT_ITEM_KEYS: ReadonlySet<string> = new Set([
  "photo_id",
  "recommended_luminance_smoothing",
  "recommended_color_noise_reduction",
  "recommended_detail",
  "confidence",
  "notes",
]);

// PT-BR: Erro lançado quando o contrato opcional de Colab para denoise está desligado.
// EN-GB: Error thrown when the optional Colab heavy-denoise contract is disabled.
// AI-CTX: Fail-closed opt-in guard for ZORYA_COLAB_DENOISE_ENABLED.
export class ColabDenoiseDisabledError extends Error {
  readonly code = "COLAB_DENOISE_DISABLED";
  constructor(message: string) {
    super(message);
    this.name = "ColabDenoiseDisabledError";
  }
}

// PT-BR: Erro lançado quando um bundle ou resultado do contrato Colab falha na validação.
// EN-GB: Error thrown when a Colab contract bundle or result fails schema validation.
// AI-CTX: Rejects malformed payloads, unknown keys, out-of-range values, and catalog paths.
export class ColabDenoiseValidationError extends Error {
  readonly code = "COLAB_DENOISE_VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "ColabDenoiseValidationError";
  }
}

export interface ColabDenoiseContractConfig {
  colabDenoiseEnabled: boolean;
  aiEnabled: boolean;
  allowPaidCloud: boolean;
  catalogWriteAllowed: false;
  autoUploadAllowed: false;
  maxPreviewEdge: number;
  maxItemsPerBatch: number;
}

export interface ColabDenoiseItemInput {
  photo_id: string;
  shoot_type: string;
  preview: { base64Jpeg: string; width: number; height: number };
  rawExif?: Record<string, unknown>;
  currentLuminanceSmoothing?: number;
  currentColorNoiseReduction?: number;
}

export interface ColabDenoiseBundleItem {
  photo_id: string;
  shoot_type: string;
  essential_exif: EssentialExif;
  baseline_noise: {
    luminance_smoothing: number;
    color_noise_reduction: number;
  };
  preview: {
    mime_type: "image/jpeg";
    width: number;
    height: number;
    base64_jpeg: string;
  };
}

export interface ColabDenoiseRequestBundle {
  schema: typeof COLAB_DENOISE_REQUEST_SCHEMA;
  batch_id: string;
  created_at: string;
  secrets_included: false;
  editing_only: true;
  publishing_consent: false;
  auto_upload: false;
  catalog_write: false;
  privacy_notice: string;
  items: ColabDenoiseBundleItem[];
}

export interface ColabDenoiseResultItem {
  photo_id: string;
  recommended_luminance_smoothing: number;
  recommended_color_noise_reduction: number;
  recommended_detail?: number;
  confidence: number;
  notes?: string;
}

export interface ColabDenoiseResultBundle {
  schema: typeof COLAB_DENOISE_RESULT_SCHEMA;
  batch_id: string;
  created_at: string;
  secrets_included: false;
  catalog_write: false;
  results: ColabDenoiseResultItem[];
}

export function parseColabDenoiseGate(raw?: string): boolean {
  const trimmed = raw?.trim().toLowerCase() ?? "";
  if (trimmed === "") return false;
  if (trimmed === "true" || trimmed === "1") return true;
  if (trimmed === "false" || trimmed === "0") return false;
  throw new ColabDenoiseValidationError(
    `${COLAB_DENOISE_GATE_ENV} has invalid value "${raw ?? ""}". Accepted values: true, 1, false, 0; unset or empty means false (disabled).`,
  );
}

// PT-BR: Resolve o estado dos gates do contrato opcional de Colab sem ativar rede, chave ou escrita em catálogo.
// EN-GB: Resolves the optional Colab contract gate state without enabling network, keys, or catalog writes.
// AI-CTX: Defaults every activation gate to false and hardcodes catalogWriteAllowed/autoUploadAllowed to false.
export function resolveColabDenoiseContractConfig(
  env: NodeJS.ProcessEnv = process.env,
): ColabDenoiseContractConfig {
  return {
    colabDenoiseEnabled: parseColabDenoiseGate(env[COLAB_DENOISE_GATE_ENV]),
    aiEnabled: parseAiGate(env[AI_GATE_ENV]),
    allowPaidCloud: parsePaidAiGate(env[AI_PAID_COST_ENV]),
    catalogWriteAllowed: false,
    autoUploadAllowed: false,
    maxPreviewEdge: MAX_CLOUD_PREVIEW_EDGE,
    maxItemsPerBatch: MAX_COLAB_DENOISE_ITEMS,
  };
}

function assertValidBatchId(batchId: string): string {
  if (typeof batchId !== "string" || !SAFE_BATCH_ID_PATTERN.test(batchId)) {
    throw new ColabDenoiseValidationError(
      `Invalid batch_id "${String(batchId)}". Expected 1-80 chars matching [A-Za-z0-9._-].`,
    );
  }
  return batchId;
}

function assertNotCatalogPath(targetPath: string, label: string): void {
  const segments = path.resolve(targetPath).split(path.sep);
  if (segments.some((seg) => CATALOG_SUFFIX_PATTERN.test(seg))) {
    throw new ColabDenoiseValidationError(
      `${label} must not point inside or target a Lightroom catalog (.lrcat).`,
    );
  }
}

function assertFiniteInRange(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new ColabDenoiseValidationError(
      `${label} must be a finite number between ${min} and ${max}.`,
    );
  }
  return value;
}

function assertNoUnknownKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ColabDenoiseValidationError(`${label} contains disallowed field "${key}".`);
    }
  }
}

// PT-BR: Garante opt-in triplo explícito e consentimento por lote antes de gerar um bundle para Colab.
// EN-GB: Enforces triple explicit opt-in and per-batch consent before exporting a Colab bundle.
// AI-CTX: Keeps Colab denoise strictly isolated from default local/Path A execution.
export function assertColabDenoiseOptIn(opts: {
  config: ColabDenoiseContractConfig;
  batchId: string;
  authorization?: PerBatchCloudAuthorization;
}): void {
  assertValidBatchId(opts.batchId);

  if (!opts.config.colabDenoiseEnabled) {
    throw new ColabDenoiseDisabledError(
      `Optional Colab heavy-denoise contract is disabled. Set ${COLAB_DENOISE_GATE_ENV}=true to opt in.`,
    );
  }
  if (!opts.config.aiEnabled) {
    throw new AiGateDisabledError(
      `Colab heavy-denoise contract blocked: ${AI_GATE_ENV} is disabled (default false).`,
    );
  }
  if (!opts.config.allowPaidCloud) {
    throw new AiCostNotAuthorizedError(
      `Colab heavy-denoise contract blocked: ${AI_PAID_COST_ENV} is disabled (zero external cost default).`,
    );
  }

  const auth = opts.authorization;
  if (!auth || auth.authorized !== true || auth.downscaled_preview_only !== true) {
    throw new CloudAuthorizationError(
      `Colab heavy-denoise contract blocked: explicit per-batch authorization (authorized=true, downscaled_preview_only=true) is required for batch "${opts.batchId}".`,
    );
  }
  if (auth.batch_id !== opts.batchId) {
    throw new CloudAuthorizationError(
      `Colab heavy-denoise contract blocked: authorization batch_id "${auth.batch_id}" does not match "${opts.batchId}".`,
    );
  }
  if (typeof auth.authorized_by !== "string" || auth.authorized_by.trim() === "") {
    throw new CloudAuthorizationError(
      "Colab heavy-denoise contract blocked: authorized_by must identify the human approver.",
    );
  }
}

// PT-BR: Exporta um bundle JSON sanitizado de denoise para Colab (sem segredos, sem upload e sem catálogo).
// EN-GB: Exports a sanitized JSON denoise bundle for Colab (zero secrets, no auto-upload, no catalog writes).
// AI-CTX: File-based handoff only; uses writeFileSafe to block symlinks and accidental overwrites.
export function exportColabDenoiseBundle(opts: {
  batchId: string;
  outputFilePath: string;
  config?: ColabDenoiseContractConfig;
  authorization?: PerBatchCloudAuthorization;
  items: ReadonlyArray<ColabDenoiseItemInput>;
  overwrite?: boolean;
}): { path: string; bundle: ColabDenoiseRequestBundle } {
  const config = opts.config ?? resolveColabDenoiseContractConfig();
  assertColabDenoiseOptIn({
    config,
    batchId: opts.batchId,
    authorization: opts.authorization,
  });

  const rawItems: unknown = opts.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new ColabDenoiseValidationError("Colab denoise bundle requires at least one item.");
  }
  if (opts.items.length > config.maxItemsPerBatch) {
    throw new ColabDenoiseValidationError(
      `Colab denoise bundle exceeds maxItemsPerBatch (${opts.items.length} > ${config.maxItemsPerBatch}).`,
    );
  }

  const outPath = assertPathOutsideRepo(opts.outputFilePath, "Colab denoise bundle output file");
  assertNotCatalogPath(outPath, "Colab denoise bundle output file");

  const seenIds = new Set<string>();
  const sanitizedItems: ColabDenoiseBundleItem[] = opts.items.map((item) => {
    const photoId = String(item.photo_id ?? "").trim();
    if (!photoId) {
      throw new ColabDenoiseValidationError("Each Colab denoise item must have a non-empty photo_id.");
    }
    if (seenIds.has(photoId)) {
      throw new ColabDenoiseValidationError(`Duplicate photo_id "${photoId}" in Colab denoise bundle.`);
    }
    seenIds.add(photoId);

    verifyDownscaledPreview(item.preview, config.maxPreviewEdge);

    const luminance = item.currentLuminanceSmoothing ?? 0;
    const colorNoise = item.currentColorNoiseReduction ?? 0;
    assertFiniteInRange(luminance, 0, 100, `currentLuminanceSmoothing for "${photoId}"`);
    assertFiniteInRange(colorNoise, 0, 100, `currentColorNoiseReduction for "${photoId}"`);

    const shootType = String(item.shoot_type ?? "").trim();
    if (!shootType || shootType.length > 64) {
      throw new ColabDenoiseValidationError(`Invalid shoot_type for "${photoId}".`);
    }

    return {
      photo_id: photoId,
      shoot_type: shootType,
      essential_exif: stripSensitiveExif(item.rawExif),
      baseline_noise: {
        luminance_smoothing: luminance,
        color_noise_reduction: colorNoise,
      },
      preview: {
        mime_type: "image/jpeg",
        width: item.preview.width,
        height: item.preview.height,
        base64_jpeg: item.preview.base64Jpeg,
      },
    };
  });

  const bundle: ColabDenoiseRequestBundle = {
    schema: COLAB_DENOISE_REQUEST_SCHEMA,
    batch_id: opts.batchId,
    created_at: new Date().toISOString(),
    secrets_included: false,
    editing_only: true,
    publishing_consent: false,
    auto_upload: false,
    catalog_write: false,
    privacy_notice:
      "Optional Colab denoise analysis only — never publishing consent, zero secrets, no auto-upload, no catalog writes. Delete temporary Colab runtime files immediately after completion.",
    items: sanitizedItems,
  };

  writeFileSafe(outPath, JSON.stringify(bundle, null, 2), {
    allowOverwrite: opts.overwrite === true,
    label: "Colab denoise bundle",
  });

  return { path: outPath, bundle };
}

// PT-BR: Lê e valida resultados sintéticos/externos do contrato Colab sem executar código nem tocar no catálogo.
// EN-GB: Reads and validates external/synthetic Colab contract results without running code or touching any catalog.
// AI-CTX: Enforces strict schema allowlist, byte caps, symlink blocking, and bounded slider ranges (0-100).
export function importColabDenoiseResults(opts: {
  batchId: string;
  inputFilePath: string;
  expectedPhotoIds: ReadonlyArray<string>;
}): ColabDenoiseResultBundle {
  const batchId = assertValidBatchId(opts.batchId);
  const expectedSet = new Set(
    opts.expectedPhotoIds.map((id) => String(id).trim()).filter(Boolean),
  );
  if (expectedSet.size === 0) {
    throw new ColabDenoiseValidationError("expectedPhotoIds must contain at least one photo_id.");
  }

  const inputPath = assertPathOutsideRepo(opts.inputFilePath, "Colab denoise results file");
  assertNotCatalogPath(inputPath, "Colab denoise results file");

  const rawText = readTextFileSafe(inputPath, {
    maxBytes: MAX_MANIFEST_JSON_BYTES,
    label: "Colab denoise results",
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ColabDenoiseValidationError("Colab denoise results file is not valid JSON.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ColabDenoiseValidationError("Colab denoise results payload must be a JSON object.");
  }

  const record = parsed as Record<string, unknown>;
  assertNoUnknownKeys(record, ALLOWED_RESULT_BUNDLE_KEYS, "Colab denoise results bundle");

  if (record.schema !== COLAB_DENOISE_RESULT_SCHEMA) {
    throw new ColabDenoiseValidationError(
      `Unsupported Colab denoise results schema "${String(record.schema)}". Expected "${COLAB_DENOISE_RESULT_SCHEMA}".`,
    );
  }
  if (record.batch_id !== batchId) {
    throw new ColabDenoiseValidationError(
      `Colab denoise results batch_id "${String(record.batch_id)}" does not match expected "${batchId}".`,
    );
  }
  if (record.secrets_included !== false) {
    throw new ColabDenoiseValidationError("Colab denoise results must declare secrets_included=false.");
  }
  if (record.catalog_write !== false) {
    throw new ColabDenoiseValidationError("Colab denoise results must declare catalog_write=false.");
  }
  if (typeof record.created_at !== "string" || record.created_at.trim() === "") {
    throw new ColabDenoiseValidationError("Colab denoise results must include a non-empty created_at string.");
  }
  if (!Array.isArray(record.results) || record.results.length === 0) {
    throw new ColabDenoiseValidationError("Colab denoise results must contain a non-empty results array.");
  }

  const seenIds = new Set<string>();
  const validatedResults: ColabDenoiseResultItem[] = record.results.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ColabDenoiseValidationError(`Result entry at index ${idx} must be an object.`);
    }
    const item = entry as Record<string, unknown>;
    assertNoUnknownKeys(item, ALLOWED_RESULT_ITEM_KEYS, `Colab denoise result[${idx}]`);

    const photoId = typeof item.photo_id === "string" ? item.photo_id.trim() : "";
    if (!photoId || !expectedSet.has(photoId)) {
      throw new ColabDenoiseValidationError(
        `Unexpected photo_id "${photoId}" in Colab denoise results.`,
      );
    }
    if (seenIds.has(photoId)) {
      throw new ColabDenoiseValidationError(
        `Duplicate photo_id "${photoId}" in Colab denoise results.`,
      );
    }
    seenIds.add(photoId);

    const luminance = assertFiniteInRange(
      item.recommended_luminance_smoothing,
      0,
      100,
      `recommended_luminance_smoothing for "${photoId}"`,
    );
    const colorNoise = assertFiniteInRange(
      item.recommended_color_noise_reduction,
      0,
      100,
      `recommended_color_noise_reduction for "${photoId}"`,
    );
    const confidence = assertFiniteInRange(
      item.confidence,
      0,
      1,
      `confidence for "${photoId}"`,
    );

    const out: ColabDenoiseResultItem = {
      photo_id: photoId,
      recommended_luminance_smoothing: luminance,
      recommended_color_noise_reduction: colorNoise,
      confidence,
    };

    if (item.recommended_detail !== undefined) {
      out.recommended_detail = assertFiniteInRange(
        item.recommended_detail,
        0,
        100,
        `recommended_detail for "${photoId}"`,
      );
    }
    if (item.notes !== undefined) {
      if (typeof item.notes !== "string" || item.notes.length > 500) {
        throw new ColabDenoiseValidationError(
          `notes for "${photoId}" must be a string up to 500 characters.`,
        );
      }
      out.notes = redactSensitiveText(item.notes);
    }

    return out;
  });

  return {
    schema: COLAB_DENOISE_RESULT_SCHEMA,
    batch_id: batchId,
    created_at: record.created_at,
    secrets_included: false,
    catalog_write: false,
    results: validatedResults,
  };
}
