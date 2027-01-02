import fs from "node:fs";
import path from "node:path";
import { parseReadOnly } from "../read-only.js";
import { photoStats } from "../photo-stats.js";
import {
  assertNoNullBytes,
  assertNotSymlink,
  assertPathWithinBase,
  canonicalizePathWithAncestors,
  MAX_EXPORT_IMAGE_BYTES,
  MAX_RECIPE_JSON_BYTES,
  readFileBufferSafe,
  readTextFileSafe,
  SecurityGuardError,
  writeFileSafe,
} from "./io-guard.js";
import { AI_GATE_ENV, AiGateDisabledError, parseAiGate } from "./model-router.js";
import { loadBundledOpenSourcePresets } from "./preset-library.js";
import { redactFilePath, redactSensitiveText } from "./privacy.js";
import {
  generateStructuredRecipe,
  PROFESSIONAL_RUBRIC_CRITERIA,
  type ImageStatsSummary,
} from "./recipe-engine.js";
import {
  loadDefaultStyleProfile,
  loadRuntimeStyleProfile,
  type QualityFloor,
  type ShootTypeKey,
} from "./style-profile.js";
import {
  ALLOWLISTED_DEVELOP_BOUNDS,
  validateRecipe,
  type StructuredEditRecipe,
  type ValidationResult,
} from "./validator.js";

// PT-BR: Tipos de ensaio aceitos pela CLI local do Caminho A (Lightroom desktop, sem plugin).
// EN-GB: Shoot types accepted by the Path A local round-trip CLI (Lightroom desktop, no plugin).
// AI-CTX: Matches ShootTypeKey in style-profile.ts without duplicating rubric logic.
const VALID_SHOOT_TYPES: ReadonlySet<ShootTypeKey> = new Set([
  "portrait",
  "wedding_event",
  "landscape_travel",
  "documentary_street",
  "black_and_white",
]);

const SUPPORTED_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".jpg",
  ".jpeg",
  ".tif",
  ".tiff",
]);

const FORBIDDEN_BATCH_FLAGS: ReadonlySet<string> = new Set([
  "--batch",
  "--auto",
  "--auto-batch",
  "--dir",
  "--folder",
  "--photos",
  "--recipes",
  "--copy-baseline",
  "--baseline-copy",
  "--all",
  "--multi",
  "--sync",
  "--glob",
  "--list",
]);

export interface RoundtripCliOptions {
  help?: boolean;
  photoPath?: string;
  recipePath?: string;
  styleProfilePath?: string;
  shootType: ShootTypeKey;
  presets: "none" | "bundled";
  outDir?: string;
  writeXmp: boolean;
  overwrite?: boolean;
  readOnly?: string;
  useAi: boolean;
}

export interface InspectedExportPhoto {
  format: "jpeg" | "tiff";
  stats: ImageStatsSummary;
  note: string;
}

export interface RoundtripReportDocument {
  schema_version: "1.0.0";
  path_mode: "path_a_local_roundtrip";
  single_photo_locked: true;
  ai_enabled: boolean;
  read_only: boolean;
  photo_display?: string;
  recipe_display?: string;
  shoot_type: ShootTypeKey;
  validation: ValidationResult;
  recipe?: StructuredEditRecipe;
  proposed_xmp_preview?: string;
  written_files: string[];
  rubric_criteria_count: number;
}

export interface RoundtripExecutionResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  report?: RoundtripReportDocument;
  writtenFiles: string[];
}

// PT-BR: Lê ZORYA_READ_ONLY (padrão true) com fallback para LIGHTROOM_MCP_READ_ONLY.
// EN-GB: Reads ZORYA_READ_ONLY (default true) with fallback to LIGHTROOM_MCP_READ_ONLY.
// AI-CTX: Enforces safe read-only default across both Path A and Path B.
export function parseZoryaReadOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  const zoryaRaw = env.ZORYA_READ_ONLY?.trim();
  if (zoryaRaw !== undefined && zoryaRaw !== "") {
    return parseReadOnly(zoryaRaw, "ZORYA_READ_ONLY");
  }
  return parseReadOnly(env.LIGHTROOM_MCP_READ_ONLY, "LIGHTROOM_MCP_READ_ONLY");
}

// PT-BR: Texto de ajuda da CLI do Caminho A documentando segurança e uso foto a foto.
// EN-GB: Path A CLI help text documenting safety defaults and photo-by-photo usage.
// AI-CTX: Explicitly states ZORYA_AI_ENABLED=false and ZORYA_READ_ONLY=true defaults.
export function roundtripHelpText(): string {
  return `zorya-lightroom-ai Path A — Local Round-Trip Evaluator (Lightroom Desktop, No Plugin)

USAGE
  npm run roundtrip -- --photo <exported.jpg|tif> [options]
  npm run roundtrip -- --recipe <recipe.json> [options]
  npm run roundtrip -- --help

OPTIONS
  --photo <file>               Single exported JPEG/TIFF photo to inspect locally (read-only)
  --recipe <file>              Single Zorya recipe JSON to validate & convert to XMP proposal
  --style-profile <file>       Optional runtime style profile JSON outside the repository
  --shoot-type <type>          portrait | wedding_event | landscape_travel | documentary_street | black_and_white (default: portrait)
  --presets <none|bundled>     none (default) or bundled (6 MIT EmulsionPresets)
  --out-dir <dir>              Write report (.md/.json) and .zorya-proposal.xmp inside <dir> (requires ZORYA_READ_ONLY=false)
  --overwrite                  Allow overwriting existing Zorya artifacts inside --out-dir (default: false)
  --no-xmp                     Skip writing .zorya-proposal.xmp even when --out-dir is set
  --read-only[=<true|false>]   Override ZORYA_READ_ONLY / LIGHTROOM_MCP_READ_ONLY (default: true)
  --use-ai                     Opt in to local/cloud AI routing (requires ZORYA_AI_ENABLED=true)
  --help, -h                   Show this help text

SAFETY DEFAULTS
  ZORYA_AI_ENABLED=false       AI gate OFF by default (zero network calls, zero API keys required)
  ZORYA_ALLOW_PAID_AI=false    Paid/cloud AI providers OFF by default (blocks API keys and cloud billing)
  ZORYA_READ_ONLY=true         Read-only ON by default (refuses writing files until explicitly set to false)
  Single-photo only            Rejects batch/auto flags, globs, directories, and copied baselines
`;
}

function assertSingleFileArg(rawValue: string | undefined, flagName: string): string {
  if (!rawValue || rawValue.trim() === "" || rawValue.startsWith("-")) {
    throw new Error(`${flagName} requires a single local file path.`);
  }
  assertNoNullBytes(rawValue, flagName);
  const trimmed = rawValue.trim();
  if (trimmed.includes("*") || trimmed.includes("?") || trimmed.includes("[") || trimmed.includes("]")) {
    throw new Error(`${flagName} rejects glob patterns ("${trimmed}"); evaluate one photo at a time.`);
  }
  if (trimmed.includes(",") || trimmed.includes(";")) {
    throw new Error(`${flagName} rejects multi-file batch lists ("${trimmed}"); evaluate one photo at a time.`);
  }
  return trimmed;
}

// PT-BR: Faz o parse estrito dos argumentos da CLI do Caminho A, bloqueando modo lote/auto.
// EN-GB: Strictly parses Path A CLI arguments while rejecting batch/auto modes.
// AI-CTX: Enforces one exported photo and/or one recipe JSON per invocation.
export function parseRoundtripArgs(argv: string[]): RoundtripCliOptions {
  const args = argv.slice(2);
  const opts: RoundtripCliOptions = {
    shootType: "portrait",
    presets: "none",
    writeXmp: true,
    overwrite: false,
    useAi: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      return { ...opts, help: true };
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);

    if (FORBIDDEN_BATCH_FLAGS.has(name)) {
      throw new Error(
        `Flag "${name}" is rejected: Path A enforces photo-by-photo evaluation (no batch, auto, or copied baseline mode).`,
      );
    }

    if (name === "--photo") {
      if (opts.photoPath !== undefined) {
        throw new Error("--photo may only be specified once per invocation (single photo only).");
      }
      const val = assertSingleFileArg(inline ?? args[++i], "--photo");
      const ext = path.extname(val).toLowerCase();
      if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
        throw new SecurityGuardError(
          "SECURITY_EXTENSION_REJECTED",
          `Unsupported --photo extension "${ext || "(none)"}". Export a single JPEG (.jpg/.jpeg) or TIFF (.tif/.tiff) file.`,
        );
      }
      opts.photoPath = val;
    } else if (name === "--recipe") {
      if (opts.recipePath !== undefined) {
        throw new Error("--recipe may only be specified once per invocation (single recipe only).");
      }
      const val = assertSingleFileArg(inline ?? args[++i], "--recipe");
      const ext = path.extname(val).toLowerCase();
      if (ext !== ".json") {
        throw new SecurityGuardError(
          "SECURITY_EXTENSION_REJECTED",
          `Unsupported --recipe extension "${ext || "(none)"}". Provide a single .json recipe file.`,
        );
      }
      opts.recipePath = val;
    } else if (name === "--style-profile") {
      if (opts.styleProfilePath !== undefined) {
        throw new Error("--style-profile may only be specified once per invocation.");
      }
      const val = assertSingleFileArg(inline ?? args[++i], "--style-profile");
      if (path.extname(val).toLowerCase() !== ".json") {
        throw new SecurityGuardError(
          "SECURITY_EXTENSION_REJECTED",
          `Unsupported --style-profile extension. Provide a .json style profile file.`,
        );
      }
      opts.styleProfilePath = val;
    } else if (name === "--shoot-type") {
      const val = (inline ?? args[++i] ?? "").trim() as ShootTypeKey;
      if (!VALID_SHOOT_TYPES.has(val)) {
        throw new Error(
          `Invalid --shoot-type "${val}". Expected one of: ${Array.from(VALID_SHOOT_TYPES).join(", ")}.`,
        );
      }
      opts.shootType = val;
    } else if (name === "--presets") {
      const val = (inline ?? args[++i] ?? "").trim();
      if (val !== "none" && val !== "bundled") {
        throw new Error(`Invalid --presets "${val}". Expected "none" or "bundled".`);
      }
      opts.presets = val;
    } else if (name === "--out-dir") {
      const val = (inline ?? args[++i] ?? "").trim();
      if (!val || val.startsWith("-")) {
        throw new Error("--out-dir requires a directory path.");
      }
      assertNoNullBytes(val, "--out-dir");
      // PT-BR: Normaliza barras finais antes de bloquear caminhos de catálogo Lightroom (.lrcat e auxiliares).
      // EN-GB: Strip trailing slashes before rejecting Lightroom catalog paths (.lrcat and companion files).
      // AI-CTX: Prevents bypassing the .lrcat guard via trailing slashes or .lrcat-wal/.lrcat-shm/.lrcat-data suffixes.
      const strippedVal = val.replace(/[\\/]+$/, "").toLowerCase();
      if (/\.(?:lrcat|lrcat-wal|lrcat-shm|lrcat-data)$/i.test(strippedVal)) {
        throw new Error("--out-dir must never point to a Lightroom catalog (.lrcat).");
      }
      opts.outDir = val;
    } else if (name === "--overwrite") {
      opts.overwrite = true;
    } else if (name === "--no-xmp") {
      opts.writeXmp = false;
    } else if (name === "--read-only") {
      if (opts.readOnly !== undefined) {
        throw new Error("--read-only is given more than once.");
      }
      opts.readOnly = inline ?? "true";
    } else if (name === "--use-ai") {
      opts.useAi = true;
    } else {
      throw new Error(`Unknown ${arg.startsWith("-") ? "option" : "argument"}: ${arg}`);
    }
  }

  if (!opts.photoPath && !opts.recipePath) {
    throw new Error("Provide at least one of --photo <exported.jpg|tif> or --recipe <recipe.json>.");
  }
  return opts;
}

function readTiffDimensions(buf: Buffer): { width: number; height: number } {
  if (buf.length < 8) {
    throw new Error("TIFF file is too small to contain a valid header.");
  }
  const le = buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00;
  const be = buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a;
  if (!le && !be) {
    throw new Error("Invalid TIFF magic header (expected II*\\0 or MM\\0*).");
  }
  const readU16 = (offset: number) => (le ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset));
  const readU32 = (offset: number) => (le ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset));

  const ifdOffset = readU32(4);
  let width = 1000;
  let height = 1000;
  if (ifdOffset >= 8 && ifdOffset + 2 <= buf.length) {
    const entryCount = readU16(ifdOffset);
    for (let i = 0; i < entryCount; i++) {
      const entryOffset = ifdOffset + 2 + i * 12;
      if (entryOffset + 12 > buf.length) break;
      const tag = readU16(entryOffset);
      const fieldType = readU16(entryOffset + 2);
      const val = fieldType === 3 ? readU16(entryOffset + 8) : readU32(entryOffset + 8);
      if (tag === 256 && val > 0) width = val;
      if (tag === 257 && val > 0) height = val;
    }
  }
  return { width, height };
}

// PT-BR: Inspeciona uma única foto exportada em modo somente leitura sem alterar o original.
// EN-GB: Inspects a single exported photo read-only without modifying the original file.
// AI-CTX: Enforces symlink rejection and MAX_EXPORT_IMAGE_BYTES before decoding JPEG/TIFF headers.
export function inspectExportedPhoto(photoPath: string): InspectedExportPhoto {
  assertNoNullBytes(photoPath, "--photo");
  const resolved = path.resolve(photoPath);
  const ext = path.extname(resolved).toLowerCase();
  const buf = readFileBufferSafe(resolved, {
    maxBytes: MAX_EXPORT_IMAGE_BYTES,
    label: "--photo",
    notFoundLabel: "Exported photo",
  });
  if (ext === ".jpg" || ext === ".jpeg") {
    const decoded = photoStats(buf.toString("base64"));
    return {
      format: "jpeg",
      stats: decoded,
      note: `Decoded JPEG (${decoded.width}x${decoded.height}) locally via jpeg-js.`,
    };
  }

  const dims = readTiffDimensions(buf);
  return {
    format: "tiff",
    stats: {
      width: dims.width,
      height: dims.height,
      mean_luminance: 120,
      shadow_fraction: 0.01,
      highlight_fraction: 0.01,
      sharpness: 50,
    },
    note: `Verified TIFF header (${dims.width}x${dims.height}); using conservative neutral stats without altering original TIFF.`,
  };
}

// PT-BR: Carrega e valida uma única receita JSON, rejeitando lotes, symlinks, excesso de tamanho e baselines copiados.
// EN-GB: Loads and validates a single recipe JSON, rejecting batch containers, symlinks, oversized inputs, and copied baselines.
// AI-CTX: Enforces .json extension, MAX_RECIPE_JSON_BYTES cap, and delegates slider/generative checks to validateRecipe().
export function loadAndCheckSingleRecipe(
  recipePath: string,
  shootType: ShootTypeKey,
  qualityFloor: QualityFloor,
): { parsed: Record<string, unknown>; validation: ValidationResult } {
  assertNoNullBytes(recipePath, "--recipe");
  const resolved = path.resolve(recipePath);
  if (path.extname(resolved).toLowerCase() !== ".json") {
    throw new SecurityGuardError(
      "SECURITY_EXTENSION_REJECTED",
      `Unsupported --recipe extension "${path.extname(resolved) || "(none)"}". Provide a single .json recipe file.`,
    );
  }
  const text = readTextFileSafe(resolved, {
    maxBytes: MAX_RECIPE_JSON_BYTES,
    label: "--recipe",
    notFoundLabel: "Recipe JSON",
  });
  const raw: unknown = JSON.parse(text);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Recipe JSON must be a single object (arrays/batch lists are rejected).");
  }
  const obj = raw as Record<string, unknown>;
  for (const batchKey of ["photos", "batch", "items", "recipes"]) {
    if (batchKey in obj) {
      throw new Error(`Recipe JSON contains batch field "${batchKey}"; only single-photo recipes are allowed.`);
    }
  }
  if (obj.copied_baseline === true) {
    throw new Error("Recipe JSON marks copied_baseline=true; blind baseline copying is rejected.");
  }

  const validation = validateRecipe(obj, {
    shootType,
    qualityFloor,
  });
  return { parsed: obj, validation };
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// PT-BR: Gera proposta determinística de sidecar .xmp apenas para receitas validadas.
// EN-GB: Builds a deterministic .xmp sidecar proposal only for validated recipes.
// AI-CTX: Emits only allowlisted scalar crs:* attributes and valid crop bounds for manual review.
export function buildProposedXmpSidecar(recipe: StructuredEditRecipe): string {
  const attrs: string[] = [
    'crs:ProcessVersion="15.4"',
    'crs:HasSettings="True"',
  ];

  const sortedKeys = Object.keys(recipe.global_adjustments).sort();
  for (const key of sortedKeys) {
    if (!(key in ALLOWLISTED_DEVELOP_BOUNDS)) continue;
    const val = recipe.global_adjustments[key];
    if (typeof val !== "number" || !Number.isFinite(val)) continue;
    attrs.push(`crs:${key}="${escapeXmlAttr(String(val))}"`);
  }

  if (recipe.crop_horizon) {
    const ch = recipe.crop_horizon;
    if (ch.left !== undefined || ch.top !== undefined || ch.right !== undefined || ch.bottom !== undefined) {
      attrs.push('crs:HasCrop="True"');
      if (ch.left !== undefined) attrs.push(`crs:CropLeft="${escapeXmlAttr(String(ch.left))}"`);
      if (ch.top !== undefined) attrs.push(`crs:CropTop="${escapeXmlAttr(String(ch.top))}"`);
      if (ch.right !== undefined) attrs.push(`crs:CropRight="${escapeXmlAttr(String(ch.right))}"`);
      if (ch.bottom !== undefined) attrs.push(`crs:CropBottom="${escapeXmlAttr(String(ch.bottom))}"`);
    }
    if (ch.angle_degrees !== undefined) {
      attrs.push(`crs:CropAngle="${escapeXmlAttr(String(ch.angle_degrees))}"`);
    }
  }

  return [
    '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Zorya Lightroom AI Path A">',
    ' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '  <rdf:Description rdf:about=""',
    '    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"',
    ...attrs.map((line, idx) => `    ${line}${idx === attrs.length - 1 ? "/>" : ""}`),
    " </rdf:RDF>",
    "</x:xmpmeta>",
    "",
  ].join("\n");
}

function renderMarkdownReport(report: RoundtripReportDocument): string {
  const lines: string[] = [
    "# Zorya Path A — Single-Photo Local Review Report",
    "",
    `- **Path Mode:** \`${report.path_mode}\``,
    `- **Single-Photo Lock:** \`${String(report.single_photo_locked)}\``,
    `- **AI Gate (\`ZORYA_AI_ENABLED\`):** \`${String(report.ai_enabled)}\``,
    `- **Read-Only (\`ZORYA_READ_ONLY\`):** \`${String(report.read_only)}\``,
    `- **Shoot Type:** \`${report.shoot_type}\``,
    `- **Photo:** ${report.photo_display ?? "(recipe-only evaluation)"}`,
    `- **Recipe Input:** ${report.recipe_display ?? "(generated locally by 11-criterion rubric)"}`,
    `- **Validation Status:** ${report.validation.valid ? "PASS" : "REJECTED"}`,
    "",
  ];

  if (!report.validation.valid) {
    lines.push("## Validation Errors", "");
    for (const err of report.validation.errors) {
      lines.push(`- ${redactSensitiveText(err)}`);
    }
    lines.push("");
    return lines.join("\n");
  }

  if (report.recipe) {
    lines.push("## Plain-Language Rationale", "");
    lines.push(redactSensitiveText(report.recipe.plain_explanation), "");
    lines.push("## Per-Adjustment Photographic Rationale", "");
    for (const d of report.recipe.decisions) {
      lines.push(`- **${redactSensitiveText(d.step)}** — ${redactSensitiveText(d.what)}: ${redactSensitiveText(d.why)}`);
    }
    lines.push("", "## Proposed Global Develop Sliders", "");
    const entries = Object.entries(report.recipe.global_adjustments).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) {
      lines.push("- *(No global slider changes proposed)*");
    } else {
      for (const [k, v] of entries) {
        lines.push(`- \`${k}\`: \`${v}\``);
      }
    }
    lines.push("");
  }

  if (report.written_files.length > 0) {
    lines.push("## Written Local Review Artifacts", "");
    for (const f of report.written_files) {
      lines.push(`- \`${redactFilePath(f)}\``);
    }
    lines.push("");
  }

  return lines.join("\n");
}

// PT-BR: Executa a avaliação local do Caminho A respeitando os padrões de IA desligada e somente leitura.
// EN-GB: Runs the Path A local evaluation enforcing AI-gate OFF and read-only defaults.
// AI-CTX: Never modifies original photos or Lightroom catalogs; writes proposals only when outDir & readOnly=false.
export async function evaluateRoundtrip(
  opts: RoundtripCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ report: RoundtripReportDocument; markdown: string; writtenFiles: string[] }> {
  const aiEnabled = parseAiGate(env[AI_GATE_ENV]);
  if (opts.useAi && !aiEnabled) {
    throw new AiGateDisabledError(
      `AI routing blocked: ${AI_GATE_ENV} is false by default. Remove --use-ai for deterministic local rubric or set ${AI_GATE_ENV}=true explicitly.`,
    );
  }

  const readOnly = opts.readOnly !== undefined
    ? parseReadOnly(opts.readOnly, "--read-only")
    : parseZoryaReadOnly(env);

  if (opts.outDir && readOnly) {
    throw new Error(
      `Refusing to write report/XMP into "${redactFilePath(opts.outDir)}" while read-only mode is enabled (ZORYA_READ_ONLY=true default). Set ZORYA_READ_ONLY=false or pass --read-only=false to write output files.`,
    );
  }

  const styleProfile = opts.styleProfilePath
    ? loadRuntimeStyleProfile(opts.styleProfilePath)
    : loadDefaultStyleProfile();
  let inspected: InspectedExportPhoto | undefined;
  if (opts.photoPath) {
    inspected = inspectExportedPhoto(opts.photoPath);
  }

  let validation: ValidationResult;
  let recipe: StructuredEditRecipe | undefined;
  let effectiveShootType: ShootTypeKey = opts.shootType;

  if (opts.recipePath) {
    const loaded = loadAndCheckSingleRecipe(opts.recipePath, opts.shootType, styleProfile.quality_floor);
    validation = loaded.validation;
    if (loaded.validation.valid) {
      recipe = loaded.parsed as unknown as StructuredEditRecipe;
      effectiveShootType = recipe.shoot_type;
    }
  } else if (inspected) {
    const availablePresets = opts.presets === "bundled" ? loadBundledOpenSourcePresets() : [];
    const generated = await generateStructuredRecipe({
      photoId: path.basename(opts.photoPath!),
      shootType: opts.shootType,
      stats: inspected.stats,
      availablePresets,
      styleProfile,
      sceneNotes: inspected.note,
    });
    recipe = generated.recipe;
    validation = validateRecipe(recipe, {
      shootType: opts.shootType,
      qualityFloor: styleProfile.quality_floor,
    });
  } else {
    throw new Error("Either --photo or --recipe must be provided.");
  }

  const xmpPreview = validation.valid && recipe && opts.writeXmp
    ? buildProposedXmpSidecar(recipe)
    : undefined;

  const writtenFiles: string[] = [];
  if (opts.outDir && !readOnly && validation.valid && recipe) {
    assertNoNullBytes(opts.outDir, "--out-dir");
    const resolvedOutDir = assertNotSymlink(opts.outDir, "--out-dir");
    // PT-BR: Bloqueia escrita em diretórios de catálogo Lightroom (.lrcat), symlinks ou sobre arquivos existentes.
    // EN-GB: Refuse writing into Lightroom catalog (.lrcat) folders, symlinks, or over existing artifacts without --overwrite.
    // AI-CTX: Uses lstatSync + assertPathWithinBase + writeFileSafe to prevent symlink/traversal/silent-overwrite bugs.
    const strippedOutDir = resolvedOutDir.replace(/[\\/]+$/, "").toLowerCase();
    const canonicalOutDir = canonicalizePathWithAncestors(resolvedOutDir);
    const strippedCanonicalOutDir = canonicalOutDir.replace(/[\\/]+$/, "").toLowerCase();
    if (
      /\.(?:lrcat|lrcat-wal|lrcat-shm|lrcat-data)$/i.test(strippedOutDir)
      || /\.(?:lrcat|lrcat-wal|lrcat-shm|lrcat-data)$/i.test(strippedCanonicalOutDir)
    ) {
      throw new Error(`Refusing to write into Lightroom catalog path: ${redactFilePath(resolvedOutDir)}`);
    }
    let outStat: fs.Stats | undefined;
    try {
      outStat = fs.lstatSync(resolvedOutDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (outStat) {
      if (outStat.isSymbolicLink()) {
        throw new SecurityGuardError(
          "SECURITY_SYMLINK_REJECTED",
          `--out-dir must not be a symbolic link: ${redactFilePath(resolvedOutDir)}`,
        );
      }
      if (!outStat.isDirectory()) {
        throw new Error(`--out-dir must be a directory, not a file: ${redactFilePath(resolvedOutDir)}`);
      }
      const existingEntries = fs.readdirSync(resolvedOutDir);
      const hasCatalog = existingEntries.some((entry) =>
        /\.(?:lrcat|lrcat-wal|lrcat-shm|lrcat-data)$/i.test(entry),
      );
      if (hasCatalog) {
        throw new Error(
          `Refusing to write Path A outputs into a directory containing a Lightroom catalog (.lrcat): ${redactFilePath(resolvedOutDir)}`,
        );
      }
    }

    const sourceStem = path.basename(
      opts.photoPath ?? opts.recipePath!,
      path.extname(opts.photoPath ?? opts.recipePath!),
    );
    const mdPath = assertPathWithinBase(resolvedOutDir, `${sourceStem}.zorya-report.md`, "Markdown report output");
    const jsonPath = assertPathWithinBase(resolvedOutDir, `${sourceStem}.zorya-report.json`, "JSON report output");
    const xmpPath = xmpPreview
      ? assertPathWithinBase(resolvedOutDir, `${sourceStem}.zorya-proposal.xmp`, "XMP sidecar output")
      : undefined;

    // PT-BR: Impede que a saída sobrescreva qualquer arquivo de entrada (--photo ou --recipe).
    // EN-GB: Prevent output artifacts from overwriting any input file (--photo or --recipe).
    // AI-CTX: Compares normalized resolved paths (case-insensitive on win32/darwin) before mkdir/write.
    const normalizeCompare = (p: string): string => {
      const r = path.resolve(p);
      return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
    };
    const inputPaths = new Set<string>(
      [opts.photoPath, opts.recipePath]
        .filter((p): p is string => Boolean(p))
        .map(normalizeCompare),
    );
    const candidateOutputs = [mdPath, jsonPath, ...(xmpPath ? [xmpPath] : [])];
    for (const outFile of candidateOutputs) {
      if (inputPaths.has(normalizeCompare(outFile))) {
        throw new Error(
          `Refusing to overwrite input file with output artifact: ${redactFilePath(outFile)}. Use a separate --out-dir.`,
        );
      }
      let existingOut: fs.Stats | undefined;
      try {
        existingOut = fs.lstatSync(outFile);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      if (existingOut) {
        if (existingOut.isSymbolicLink()) {
          throw new SecurityGuardError(
            "SECURITY_SYMLINK_REJECTED",
            `Refusing to write to symbolic link output target: ${redactFilePath(outFile)}`,
          );
        }
        if (!opts.overwrite) {
          throw new SecurityGuardError(
            "SECURITY_OVERWRITE_BLOCKED",
            `Refusing to overwrite existing output artifact without --overwrite: ${redactFilePath(outFile)}`,
          );
        }
      }
    }

    fs.mkdirSync(resolvedOutDir, { recursive: true });
    writtenFiles.push(...candidateOutputs);

    const reportForDisk: RoundtripReportDocument = {
      schema_version: "1.0.0",
      path_mode: "path_a_local_roundtrip",
      single_photo_locked: true,
      ai_enabled: aiEnabled,
      read_only: readOnly,
      ...(opts.photoPath ? { photo_display: redactFilePath(path.resolve(opts.photoPath)) } : {}),
      ...(opts.recipePath ? { recipe_display: redactFilePath(path.resolve(opts.recipePath)) } : {}),
      shoot_type: effectiveShootType,
      validation,
      recipe,
      ...(xmpPreview ? { proposed_xmp_preview: xmpPreview } : {}),
      written_files: writtenFiles.map((f) => redactFilePath(f)),
      rubric_criteria_count: PROFESSIONAL_RUBRIC_CRITERIA.length,
    };

    const markdown = renderMarkdownReport(reportForDisk);
    const allowOverwrite = Boolean(opts.overwrite);
    writeFileSafe(mdPath, markdown, { baseDir: resolvedOutDir, allowOverwrite, label: "Markdown report" });
    writeFileSafe(jsonPath, JSON.stringify(reportForDisk, null, 2) + "\n", {
      baseDir: resolvedOutDir,
      allowOverwrite,
      label: "JSON report",
    });
    if (xmpPath && xmpPreview) {
      writeFileSafe(xmpPath, xmpPreview, { baseDir: resolvedOutDir, allowOverwrite, label: "XMP sidecar" });
    }
    return { report: reportForDisk, markdown, writtenFiles };
  }

  const report: RoundtripReportDocument = {
    schema_version: "1.0.0",
    path_mode: "path_a_local_roundtrip",
    single_photo_locked: true,
    ai_enabled: aiEnabled,
    read_only: readOnly,
    ...(opts.photoPath ? { photo_display: redactFilePath(path.resolve(opts.photoPath)) } : {}),
    ...(opts.recipePath ? { recipe_display: redactFilePath(path.resolve(opts.recipePath)) } : {}),
    shoot_type: effectiveShootType,
    validation,
    ...(recipe ? { recipe } : {}),
    ...(xmpPreview ? { proposed_xmp_preview: xmpPreview } : {}),
    written_files: [],
    rubric_criteria_count: PROFESSIONAL_RUBRIC_CRITERIA.length,
  };

  return {
    report,
    markdown: renderMarkdownReport(report),
    writtenFiles: [],
  };
}

// PT-BR: Ponto de entrada programático da CLI do Caminho A para testes e binário Node.
// EN-GB: Programmatic Path A CLI runner shared by unit tests and the Node binary.
// AI-CTX: Returns deterministic exitCode, stdout, and stderr without calling process.exit().
export async function runRoundtripCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<RoundtripExecutionResult> {
  let opts: RoundtripCliOptions;
  try {
    opts = parseRoundtripArgs(argv);
  } catch (err) {
    return {
      ok: false,
      exitCode: 2,
      stdout: "",
      stderr: `${(err as Error).message}\n`,
      writtenFiles: [],
    };
  }

  if (opts.help) {
    return {
      ok: true,
      exitCode: 0,
      stdout: roundtripHelpText(),
      stderr: "",
      writtenFiles: [],
    };
  }

  try {
    const { report, markdown, writtenFiles } = await evaluateRoundtrip(opts, env);
    if (!report.validation.valid) {
      return {
        ok: false,
        exitCode: 1,
        stdout: markdown,
        stderr: `Recipe rejected by local validator: ${report.validation.errors.join("; ")}\n`,
        report,
        writtenFiles: [],
      };
    }
    return {
      ok: true,
      exitCode: 0,
      stdout: markdown,
      stderr: "",
      report,
      writtenFiles,
    };
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `${(err as Error).message}\n`,
      writtenFiles: [],
    };
  }
}
