import fs from "node:fs";
import path from "node:path";
import { isLocalOrPrivateHost } from "../plugin-socket.js";
import { MAX_MANIFEST_JSON_BYTES, readTextFileSafe } from "./io-guard.js";
import {
  assertPathOutsideRepo,
  MAX_CLOUD_PREVIEW_EDGE,
  redactSensitiveText,
  resolveZoryaConfigDir,
  stripSensitiveExif,
  verifyDownscaledPreview,
  type EssentialExif,
} from "./privacy.js";

export type ModelProvider = "ollama" | "gemini" | "groq" | "colab";

export type RouterTaskType =
  | "vision_analysis"
  | "second_opinion"
  | "classification"
  | "summarization"
  | "plain_explanation"
  | "high_volume_local"
  | "private_laptop_only";

export interface PerBatchCloudAuthorization {
  authorized: boolean;
  batch_id: string;
  authorized_by: string;
  downscaled_preview_only: boolean;
  granted_at: string;
}

// PT-BR: Variável de ambiente que controla o portão de IA (desligado por padrão).
// EN-GB: Environment variable controlling the AI gate (disabled by default).
// AI-CTX: Explicit opt-in gate; prevents any local or cloud model call unless set to true/1.
export const AI_GATE_ENV = "ZORYA_AI_ENABLED";

// PT-BR: Variável de ambiente que autoriza provedores em nuvem/pagos (desligado por padrão, custo zero).
// EN-GB: Environment variable authorising cloud/paid AI providers (disabled by default, zero cost).
// AI-CTX: Separate opt-in gate so enabling local Ollama never authorizes paid API keys or cloud billing.
export const AI_PAID_COST_ENV = "ZORYA_ALLOW_PAID_AI";

export interface RouterConfig {
  aiEnabled: boolean;
  allowPaidCloud?: boolean;
  ollamaHost: string;
  ollamaVisionModel: string;
  ollamaTextModel: string;
  geminiApiKey?: string;
  geminiModel: string;
  groqApiKey?: string;
  groqModel: string;
  maxCloudPreviewEdge: number;
}

export interface ModelUsageMetrics {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  latency_ms?: number;
}

export interface ModelAuditEntry {
  timestamp: string;
  batch_id: string;
  task: RouterTaskType;
  provider: ModelProvider;
  model: string;
  local: boolean;
  metadata_stripped: true;
  preview_dimensions?: { width: number; height: number };
  usage?: ModelUsageMetrics;
}

export interface RouteRequest {
  task: RouterTaskType;
  batchId: string;
  prompt: string;
  mustStayLocal?: boolean;
  preferSecondOpinion?: boolean;
  batchAuthorization?: PerBatchCloudAuthorization;
  preview?: {
    base64Jpeg: string;
    width: number;
    height: number;
  };
  rawExif?: Record<string, unknown>;
}

export interface RoutedModelResponse {
  provider: ModelProvider;
  model: string;
  local: boolean;
  text: string;
  sanitizedExif: EssentialExif;
  audit: ModelAuditEntry;
}

export type ProviderTransport = (req: {
  provider: "ollama" | "gemini" | "groq";
  model: string;
  endpoint: string;
  prompt: string;
  sanitizedExif: EssentialExif;
  preview?: { base64Jpeg: string; width: number; height: number };
  headers: Record<string, string>;
}) => Promise<{ text: string; usage?: ModelUsageMetrics }>;

export class CloudAuthorizationError extends Error {
  readonly code = "CLOUD_BATCH_AUTH_REQUIRED";
  constructor(message: string) {
    super(message);
    this.name = "CloudAuthorizationError";
  }
}

// PT-BR: Erro lançado quando qualquer chamada de IA é tentada com o portão desligado.
// EN-GB: Error thrown when any AI call is attempted while the AI gate is disabled.
// AI-CTX: Guarantees zero local/cloud model calls occur unless ZORYA_AI_ENABLED=true.
export class AiGateDisabledError extends Error {
  readonly code = "AI_GATE_DISABLED";
  constructor(message: string) {
    super(message);
    this.name = "AiGateDisabledError";
  }
}

// PT-BR: Erro lançado quando chave de API ou provedor pago/em nuvem é usado sem autorização explícita de custo.
// EN-GB: Error thrown when an API key or paid/cloud provider is used without explicit cost authorisation.
// AI-CTX: Fail-closed guard preventing accidental billing or unauthorized API key usage.
export class AiCostNotAuthorizedError extends Error {
  readonly code = "AI_COST_NOT_AUTHORIZED";
  constructor(message: string) {
    super(message);
    this.name = "AiCostNotAuthorizedError";
  }
}

function parseStrictBooleanEnv(raw: string | undefined, envName: string): boolean {
  const trimmed = raw?.trim().toLowerCase() ?? "";
  if (trimmed === "") return false;
  if (trimmed === "true" || trimmed === "1") return true;
  if (trimmed === "false" || trimmed === "0") return false;
  throw new Error(
    `${envName} has invalid value "${raw ?? ""}". Accepted values: true, 1, false, 0; unset or empty means false (disabled).`,
  );
}

// PT-BR: Interpreta o portão de IA com padrão estrito false (desligado); arquivo router.json não pode ligá-lo sozinho.
// EN-GB: Parses the AI gate with a strict false (disabled) default; router.json cannot silently enable it.
// AI-CTX: Only explicit env ZORYA_AI_ENABLED=true/1 enables AI routing; fileValue is intentionally ignored as an activator.
export function parseAiGate(raw?: string, _fileValue?: unknown): boolean {
  return parseStrictBooleanEnv(raw, AI_GATE_ENV);
}

// PT-BR: Interpreta autorização explícita para provedores pagos/em nuvem (padrão estrito false).
// EN-GB: Parses explicit authorisation for paid/cloud providers (strict false default).
// AI-CTX: Prevents accidental cloud costs or API key usage unless ZORYA_ALLOW_PAID_AI=true/1 is set.
export function parsePaidAiGate(raw?: string): boolean {
  return parseStrictBooleanEnv(raw, AI_PAID_COST_ENV);
}

export function loadRouterConfig(env: NodeJS.ProcessEnv = process.env): RouterConfig {
  let fileConfig: Record<string, unknown> = {};
  const externalConfigPath = env.ZORYA_ROUTER_CONFIG_PATH?.trim()
    ? assertPathOutsideRepo(env.ZORYA_ROUTER_CONFIG_PATH.trim(), "ZORYA_ROUTER_CONFIG_PATH")
    : path.join(resolveZoryaConfigDir(env), "router.json");

  if (fs.existsSync(externalConfigPath)) {
    const rawConfig = readTextFileSafe(externalConfigPath, {
      maxBytes: MAX_MANIFEST_JSON_BYTES,
      label: "router.json",
    });
    const parsed: unknown = JSON.parse(rawConfig);
    if (parsed && typeof parsed === "object") {
      fileConfig = parsed as Record<string, unknown>;
    }
  }

  const aiEnabled = parseAiGate(env[AI_GATE_ENV], fileConfig.aiEnabled);
  const allowPaidCloud = parsePaidAiGate(env[AI_PAID_COST_ENV]);
  const ollamaHost = String(env.OLLAMA_HOST ?? fileConfig.ollamaHost ?? "http://127.0.0.1:11434").trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(ollamaHost);
  } catch {
    throw new Error(`Invalid OLLAMA_HOST URL: "${ollamaHost}".`);
  }
  if (!isLocalOrPrivateHost(parsedUrl.hostname)) {
    throw new Error(
      `OLLAMA_HOST ("${parsedUrl.hostname}") must point to localhost or a private network address so local data never leaves the LAN.`,
    );
  }

  // PT-BR: Chaves de nuvem só são carregadas quando o gate de IA E a autorização de custo estão ambos ativos.
  // EN-GB: Cloud API keys are only loaded when both the AI gate AND paid/cloud cost authorisation are enabled.
  // AI-CTX: Keeps credentials unused in memory when running offline, local-only, or with default safe posture.
  const canLoadCloudKeys = aiEnabled && allowPaidCloud;
  const geminiApiKey = canLoadCloudKeys
    ? (env.GEMINI_API_KEY ?? (typeof fileConfig.geminiApiKey === "string" ? fileConfig.geminiApiKey : undefined))?.trim() || undefined
    : undefined;
  const groqApiKey = canLoadCloudKeys
    ? (env.GROQ_API_KEY ?? (typeof fileConfig.groqApiKey === "string" ? fileConfig.groqApiKey : undefined))?.trim() || undefined
    : undefined;

  return {
    aiEnabled,
    allowPaidCloud,
    ollamaHost: ollamaHost.replace(/\/+$/, ""),
    ollamaVisionModel: String(env.ZORYA_OLLAMA_VISION_MODEL ?? fileConfig.ollamaVisionModel ?? "qwen2.5vl:7b"),
    ollamaTextModel: String(env.ZORYA_OLLAMA_TEXT_MODEL ?? fileConfig.ollamaTextModel ?? "llama3.2:3b"),
    ...(geminiApiKey ? { geminiApiKey } : {}),
    geminiModel: String(env.ZORYA_GEMINI_MODEL ?? fileConfig.geminiModel ?? "gemini-2.5-flash"),
    ...(groqApiKey ? { groqApiKey } : {}),
    groqModel: String(env.ZORYA_GROQ_MODEL ?? fileConfig.groqModel ?? "llama-3.3-70b-versatile"),
    maxCloudPreviewEdge: MAX_CLOUD_PREVIEW_EDGE,
  };
}

function verifyBatchCloudConsent(auth: PerBatchCloudAuthorization | undefined, batchId: string, provider: string): void {
  if (!auth || auth.authorized !== true || auth.downscaled_preview_only !== true) {
    throw new CloudAuthorizationError(
      `Cloud provider "${provider}" blocked: explicit per-batch authorization (authorized=true, downscaled_preview_only=true) was not granted for batch "${batchId}".`,
    );
  }
  if (auth.batch_id !== batchId) {
    throw new CloudAuthorizationError(
      `Cloud provider "${provider}" blocked: authorization batch_id "${auth.batch_id}" does not match current batch "${batchId}".`,
    );
  }
  if (typeof auth.authorized_by !== "string" || auth.authorized_by.trim() === "") {
    throw new CloudAuthorizationError(`Cloud provider "${provider}" blocked: authorized_by must identify the human approver.`);
  }
}

const defaultHttpTransport: ProviderTransport = async (req) => {
  const started = Date.now();
  if (req.provider === "ollama") {
    const body: Record<string, unknown> = {
      model: req.model,
      prompt: `${req.prompt}\n\nEssential EXIF: ${JSON.stringify(req.sanitizedExif)}`,
      stream: false,
    };
    if (req.preview) body.images = [req.preview.base64Jpeg];
    const res = await fetch(`${req.endpoint}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...req.headers },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const json = (await res.json()) as { response?: string; prompt_eval_count?: number; eval_count?: number };
    return {
      text: String(json.response ?? ""),
      usage: {
        prompt_tokens: json.prompt_eval_count,
        completion_tokens: json.eval_count,
        total_tokens: (json.prompt_eval_count ?? 0) + (json.eval_count ?? 0),
        latency_ms: Date.now() - started,
      },
    };
  }

  if (req.provider === "gemini") {
    const parts: Array<Record<string, unknown>> = [
      { text: `${req.prompt}\n\nSanitized EXIF: ${JSON.stringify(req.sanitizedExif)}` },
    ];
    if (req.preview) {
      parts.push({
        inline_data: { mime_type: "image/jpeg", data: req.preview.base64Jpeg },
      });
    }
    const res = await fetch(req.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...req.headers },
      body: JSON.stringify({ contents: [{ parts }] }),
    });
    if (!res.ok) throw new Error(`Gemini API HTTP ${res.status}`);
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    };
    return {
      text: json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "",
      usage: {
        prompt_tokens: json.usageMetadata?.promptTokenCount,
        completion_tokens: json.usageMetadata?.candidatesTokenCount,
        total_tokens: json.usageMetadata?.totalTokenCount,
        latency_ms: Date.now() - started,
      },
    };
  }

  const res = await fetch(req.endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...req.headers },
    body: JSON.stringify({
      model: req.model,
      messages: [
        {
          role: "user",
          content: `${req.prompt}\n\nSanitized EXIF: ${JSON.stringify(req.sanitizedExif)}`,
        },
      ],
      temperature: 0.2,
    }),
  });
  if (!res.ok) throw new Error(`Groq API HTTP ${res.status}`);
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  return {
    text: json.choices?.[0]?.message?.content ?? "",
    usage: {
      prompt_tokens: json.usage?.prompt_tokens,
      completion_tokens: json.usage?.completion_tokens,
      total_tokens: json.usage?.total_tokens,
      latency_ms: Date.now() - started,
    },
  };
};

export class ModelRouter {
  private readonly config: RouterConfig;
  private readonly transport: ProviderTransport;
  private readonly auditLog: ModelAuditEntry[] = [];

  constructor(config: RouterConfig, transport: ProviderTransport = defaultHttpTransport) {
    this.config = config;
    this.transport = transport;
  }

  // PT-BR: Indica se o portão de IA foi explicitamente ativado nesta instância.
  // EN-GB: Reports whether the AI gate was explicitly enabled on this instance.
  // AI-CTX: Returns false by default so deterministic local heuristics run without AI calls.
  isAiEnabled(): boolean {
    return this.config.aiEnabled === true;
  }

  // PT-BR: Indica se chamadas em nuvem/pagas foram explicitamente autorizadas nesta instância.
  // EN-GB: Reports whether cloud/paid provider calls were explicitly authorised on this instance.
  // AI-CTX: Defaults to false so no cost or external API key usage can happen by accident.
  isPaidCloudAllowed(): boolean {
    return this.config.allowPaidCloud === true;
  }

  getAuditLog(): readonly ModelAuditEntry[] {
    return [...this.auditLog];
  }

  selectRoute(req: RouteRequest): { provider: "ollama" | "gemini" | "groq"; model: string; local: boolean } {
    // PT-BR: Bloqueia também a seleção de rota quando o portão de IA está desligado.
    // EN-GB: Also blocks route selection when the AI gate is disabled.
    // AI-CTX: Prevents callers from bypassing the gate via direct selectRoute() calls.
    if (!this.isAiEnabled()) {
      throw new AiGateDisabledError(
        `AI model routing is disabled by default. Set ${AI_GATE_ENV}=true explicitly to enable local/cloud AI calls.`,
      );
    }

    if (req.mustStayLocal || req.task === "high_volume_local" || req.task === "private_laptop_only") {
      const model = req.preview ? this.config.ollamaVisionModel : this.config.ollamaTextModel;
      return { provider: "ollama", model, local: true };
    }

    const hasValidCloudConsent = Boolean(
      this.isPaidCloudAllowed()
      && req.batchAuthorization
      && req.batchAuthorization.authorized === true
      && req.batchAuthorization.downscaled_preview_only === true
      && req.batchAuthorization.batch_id === req.batchId
      && req.batchAuthorization.authorized_by.trim() !== "",
    );

    if (req.task === "second_opinion" || req.preferSecondOpinion) {
      if (!this.isPaidCloudAllowed()) {
        throw new AiCostNotAuthorizedError(
          `Cloud/paid provider "gemini" blocked: set ${AI_PAID_COST_ENV}=true explicitly to authorize API key usage and potential cost.`,
        );
      }
      verifyBatchCloudConsent(req.batchAuthorization, req.batchId, "gemini");
      if (!this.config.geminiApiKey?.trim()) {
        throw new Error("GEMINI_API_KEY is not configured in environment or external router.json.");
      }
      return { provider: "gemini", model: this.config.geminiModel, local: false };
    }

    if (req.task === "vision_analysis") {
      if (hasValidCloudConsent && this.config.geminiApiKey?.trim()) {
        return { provider: "gemini", model: this.config.geminiModel, local: false };
      }
      return { provider: "ollama", model: this.config.ollamaVisionModel, local: true };
    }

    if (req.task === "classification" || req.task === "summarization" || req.task === "plain_explanation") {
      if (hasValidCloudConsent && this.config.groqApiKey?.trim()) {
        return { provider: "groq", model: this.config.groqModel, local: false };
      }
      return { provider: "ollama", model: this.config.ollamaTextModel, local: true };
    }

    return { provider: "ollama", model: this.config.ollamaTextModel, local: true };
  }

  async dispatch(req: RouteRequest): Promise<RoutedModelResponse> {
    // PT-BR: Bloqueia qualquer chamada de modelo local ou em nuvem quando o portão está desligado.
    // EN-GB: Blocks any local or cloud model call when the AI gate is disabled.
    // AI-CTX: Enforces AI-off-by-default security posture before route selection or network I/O.
    if (!this.isAiEnabled()) {
      throw new AiGateDisabledError(
        `AI model routing is disabled by default. Set ${AI_GATE_ENV}=true explicitly to enable local/cloud AI calls.`,
      );
    }

    const target = this.selectRoute(req);
    const sanitizedExif = stripSensitiveExif(req.rawExif);
    const sanitizedPrompt = redactSensitiveText(req.prompt);

    if (!target.local) {
      if (!this.isPaidCloudAllowed()) {
        throw new AiCostNotAuthorizedError(
          `Cloud/paid provider "${target.provider}" blocked: set ${AI_PAID_COST_ENV}=true explicitly to authorize API key usage and potential cost.`,
        );
      }
      verifyBatchCloudConsent(req.batchAuthorization, req.batchId, target.provider);
      if (req.preview) {
        verifyDownscaledPreview(req.preview, this.config.maxCloudPreviewEdge);
      }
      if (target.provider === "groq" && req.preview) {
        throw new Error("Groq text route must not receive image bytes; route vision previews to Ollama or authorized Gemini.");
      }
    }

    let endpoint = this.config.ollamaHost;
    const headers: Record<string, string> = {};
    if (target.provider === "gemini") {
      const apiKey = this.config.geminiApiKey?.trim();
      if (!apiKey) {
        throw new AiCostNotAuthorizedError("Cloud provider \"gemini\" blocked: missing GEMINI_API_KEY.");
      }
      endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(target.model)}:generateContent`;
      headers["x-goog-api-key"] = apiKey;
    } else if (target.provider === "groq") {
      const apiKey = this.config.groqApiKey?.trim();
      if (!apiKey) {
        throw new AiCostNotAuthorizedError("Cloud provider \"groq\" blocked: missing GROQ_API_KEY.");
      }
      endpoint = "https://api.groq.com/openai/v1/chat/completions";
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const result = await this.transport({
      provider: target.provider,
      model: target.model,
      endpoint,
      prompt: sanitizedPrompt,
      sanitizedExif,
      ...(req.preview ? { preview: req.preview } : {}),
      headers,
    });

    const audit: ModelAuditEntry = {
      timestamp: new Date().toISOString(),
      batch_id: req.batchId,
      task: req.task,
      provider: target.provider,
      model: target.model,
      local: target.local,
      metadata_stripped: true,
      ...(req.preview ? { preview_dimensions: { width: req.preview.width, height: req.preview.height } } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
    };
    this.auditLog.push(audit);

    return {
      provider: target.provider,
      model: target.model,
      local: target.local,
      text: redactSensitiveText(result.text),
      sanitizedExif,
      audit,
    };
  }
}

export interface ColabBatchItemInput {
  photo_id: string;
  shoot_type: string;
  preview: { base64Jpeg: string; width: number; height: number };
  rawExif?: Record<string, unknown>;
  currentSettings?: Record<string, number>;
}

/**
 * Optional file-based Google Colab heavy-batch bundle exporter.
 * Writes sanitized downscaled previews + stripped EXIF to an external folder outside the repo,
 * with ZERO saved API keys, tokens, or personal client paths.
 */
export function exportColabBatchBundle(opts: {
  batchId: string;
  outputFilePath: string;
  authorization: PerBatchCloudAuthorization;
  items: ReadonlyArray<ColabBatchItemInput>;
}): string {
  verifyBatchCloudConsent(opts.authorization, opts.batchId, "colab");
  const outPath = assertPathOutsideRepo(opts.outputFilePath, "Colab bundle output file");
  const sanitizedItems = opts.items.map((item) => {
    verifyDownscaledPreview(item.preview, MAX_CLOUD_PREVIEW_EDGE);
    return {
      photo_id: String(item.photo_id),
      shoot_type: item.shoot_type,
      essential_exif: stripSensitiveExif(item.rawExif),
      current_settings: item.currentSettings ?? {},
      preview: {
        mime_type: "image/jpeg",
        width: item.preview.width,
        height: item.preview.height,
        base64_jpeg: item.preview.base64Jpeg,
      },
    };
  });

  const payload = {
    schema: "zorya-colab-batch-v1",
    batch_id: opts.batchId,
    created_at: new Date().toISOString(),
    secrets_included: false,
    privacy_notice: "Editing analysis only — never publishing consent. Delete temporary Colab runtime files immediately after completion.",
    items: sanitizedItems,
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
  return outPath;
}
