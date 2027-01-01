import fs from "node:fs";
import path from "node:path";
import { resolveRepoRoot } from "../token.js";
import {
  assertPathWithinBase,
  assertSafeXmpPayload,
  MAX_MANIFEST_JSON_BYTES,
  MAX_XMP_BYTES,
  readTextFileSafe,
  SecurityGuardError,
  writeFileSafe,
} from "./io-guard.js";
import { assertPathOutsideRepo, resolveZoryaConfigDir } from "./privacy.js";
import { ALLOWLISTED_DEVELOP_BOUNDS } from "./validator.js";

// PT-BR: Usa resolveRepoRoot() compartilhado para localizar presets MIT embutidos sem import.meta.url.
// EN-GB: Uses shared resolveRepoRoot() to locate bundled MIT presets without import.meta.url.
// AI-CTX: Avoids TS1343 under ts-jest while keeping runtime ESM resolution intact.
const REPO_ROOT = resolveRepoRoot();
const DEFAULT_BUNDLED_DIR = path.join(REPO_ROOT, "presets", "bundled", "emulsion-mit");

export type PresetSource =
  | "lightroom-installed"
  | "user-xmp"
  | "bundled-open-source"
  | "external-documented-only";

export type RiskLevel = "none" | "low" | "medium" | "high";
export type GrainLevel = "none" | "fine" | "medium" | "pronounced";
export type ContrastLevel = "soft" | "medium-soft" | "medium" | "medium-high" | "high";

export interface RecommendedAmountRange {
  min: number;
  default: number;
  max: number;
}

export interface PresetRecord {
  id: string;
  name: string;
  source: PresetSource;
  license: string;
  redistribution_allowed: boolean;
  commercial_use_allowed: boolean;
  intended_scene: string[];
  skin_tone_risk: RiskLevel;
  color_risk: RiskLevel;
  grain: GrainLevel;
  contrast: ContrastLevel;
  recommended_amount: RecommendedAmountRange;
  folder?: string;
  uuid?: string;
  local_path?: string;
  settings?: Record<string, unknown>;
  has_non_identity_curve?: boolean;
  has_ai_masks?: boolean;
  has_custom_lut_profile?: boolean;
}

export interface ParsedXmpPreset {
  name: string;
  uuid?: string;
  group?: string;
  treatment?: string;
  supports_amount: boolean;
  settings: Record<string, number>;
  has_non_identity_curve: boolean;
  has_ai_masks: boolean;
  has_custom_lut_profile: boolean;
}

const VALID_SOURCES: ReadonlySet<string> = new Set([
  "lightroom-installed",
  "user-xmp",
  "bundled-open-source",
  "external-documented-only",
]);
const VALID_RISKS: ReadonlySet<string> = new Set(["none", "low", "medium", "high"]);
const VALID_GRAINS: ReadonlySet<string> = new Set(["none", "fine", "medium", "pronounced"]);
const VALID_CONTRASTS: ReadonlySet<string> = new Set(["soft", "medium-soft", "medium", "medium-high", "high"]);

// Known free commercial-use packs whose terms prohibit redistribution.
const NON_REDISTRIBUTABLE_PACK_PATTERNS: ReadonlyArray<RegExp> = [
  /lu'?s\s+art\s+factory/i,
  /\bpreseton\b/i,
  /\bcinemora\b/i,
  /\bpsd\s*stack\b/i,
  /\bluke\s+taylor\b/i,
  /\badobe\b/i,
];

const PERMISSIVE_REDISTRIBUTABLE_LICENSE_PATTERN = /\b(MIT|CC0-1\.0|Apache-2\.0|BSD-2-Clause|BSD-3-Clause|Unlicense)\b/i;

export class PresetLicenseError extends Error {
  readonly code = "PRESET_LICENSE_BLOCKED";
  constructor(message: string) {
    super(message);
    this.name = "PresetLicenseError";
  }
}

export class PresetInterpolationLimitError extends Error {
  readonly code = "SDK_PRESET_AMOUNT_UNSUPPORTED";
  constructor(message: string) {
    super(message);
    this.name = "PresetInterpolationLimitError";
  }
}

export function validatePresetRecord(candidate: unknown): PresetRecord {
  if (!candidate || typeof candidate !== "object") {
    throw new Error("Preset record must be an object.");
  }
  const rec = candidate as Record<string, unknown>;
  const requireString = (key: string): string => {
    const val = rec[key];
    if (typeof val !== "string" || val.trim() === "") {
      throw new Error(`Preset record field "${key}" must be a non-empty string.`);
    }
    return val.trim();
  };

  const name = requireString("name");
  const id = typeof rec.id === "string" && rec.id.trim() !== ""
    ? rec.id.trim()
    : name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const source = requireString("source");
  if (!VALID_SOURCES.has(source)) {
    throw new Error(`Preset "${name}" has invalid source "${source}".`);
  }
  const license = requireString("license");
  if (typeof rec.redistribution_allowed !== "boolean") {
    throw new Error(`Preset "${name}" must specify boolean redistribution_allowed.`);
  }
  if (typeof rec.commercial_use_allowed !== "boolean") {
    throw new Error(`Preset "${name}" must specify boolean commercial_use_allowed.`);
  }
  if (!Array.isArray(rec.intended_scene) || rec.intended_scene.length === 0
    || rec.intended_scene.some((s) => typeof s !== "string" || s.trim() === "")) {
    throw new Error(`Preset "${name}" must specify a non-empty string array for intended_scene.`);
  }
  const skinToneRisk = requireString("skin_tone_risk");
  if (!VALID_RISKS.has(skinToneRisk)) {
    throw new Error(`Preset "${name}" has invalid skin_tone_risk "${skinToneRisk}".`);
  }
  const colorRisk = requireString("color_risk");
  if (!VALID_RISKS.has(colorRisk)) {
    throw new Error(`Preset "${name}" has invalid color_risk "${colorRisk}".`);
  }
  const grain = requireString("grain");
  if (!VALID_GRAINS.has(grain)) {
    throw new Error(`Preset "${name}" has invalid grain "${grain}".`);
  }
  const contrast = requireString("contrast");
  if (!VALID_CONTRASTS.has(contrast)) {
    throw new Error(`Preset "${name}" has invalid contrast "${contrast}".`);
  }

  const amount = rec.recommended_amount as Record<string, unknown> | undefined;
  if (!amount || typeof amount !== "object") {
    throw new Error(`Preset "${name}" must specify recommended_amount { min, default, max }.`);
  }
  const min = Number(amount.min);
  const def = Number(amount.default);
  const max = Number(amount.max);
  if (!Number.isFinite(min) || !Number.isFinite(def) || !Number.isFinite(max)
    || min < 0 || max > 100 || min > def || def > max) {
    throw new Error(
      `Preset "${name}" has invalid recommended_amount (${String(amount.min)}..${String(amount.default)}..${String(amount.max)}); expected 0 <= min <= default <= max <= 100.`,
    );
  }

  // Enforce non-redistribution invariant on Adobe/installed/user/known restricted packs.
  if (rec.redistribution_allowed === true) {
    if (source === "lightroom-installed" || source === "user-xmp" || source === "external-documented-only") {
      throw new PresetLicenseError(
        `Preset "${name}" from source "${source}" cannot declare redistribution_allowed=true. Free to use does not mean free to redistribute.`,
      );
    }
    if (NON_REDISTRIBUTABLE_PACK_PATTERNS.some((pat) => pat.test(name) || pat.test(license))) {
      throw new PresetLicenseError(
        `Preset "${name}" matches a non-redistributable preset source and cannot be marked redistributable.`,
      );
    }
    if (!PERMISSIVE_REDISTRIBUTABLE_LICENSE_PATTERN.test(license)) {
      throw new PresetLicenseError(
        `Preset "${name}" claims redistribution_allowed=true without a verified open-source license (${license}).`,
      );
    }
  }

  return {
    id,
    name,
    source: source as PresetSource,
    license,
    redistribution_allowed: rec.redistribution_allowed,
    commercial_use_allowed: rec.commercial_use_allowed,
    intended_scene: (rec.intended_scene as string[]).map((s) => s.trim()),
    skin_tone_risk: skinToneRisk as RiskLevel,
    color_risk: colorRisk as RiskLevel,
    grain: grain as GrainLevel,
    contrast: contrast as ContrastLevel,
    recommended_amount: { min, default: def, max },
    ...(typeof rec.folder === "string" ? { folder: rec.folder } : {}),
    ...(typeof rec.uuid === "string" ? { uuid: rec.uuid } : {}),
    ...(typeof rec.local_path === "string" ? { local_path: rec.local_path } : {}),
    ...(rec.settings && typeof rec.settings === "object" ? { settings: rec.settings as Record<string, unknown> } : {}),
    ...(typeof rec.has_non_identity_curve === "boolean" ? { has_non_identity_curve: rec.has_non_identity_curve } : {}),
    ...(typeof rec.has_ai_masks === "boolean" ? { has_ai_masks: rec.has_ai_masks } : {}),
    ...(typeof rec.has_custom_lut_profile === "boolean" ? { has_custom_lut_profile: rec.has_custom_lut_profile } : {}),
  };
}

export function assertPresetAllowedForUse(record: PresetRecord, opts: { commercialShoot?: boolean } = {}): void {
  const validated = validatePresetRecord(record);
  const commercialShoot = opts.commercialShoot ?? true;
  if (commercialShoot && !validated.commercial_use_allowed) {
    throw new PresetLicenseError(
      `Preset "${validated.name}" (${validated.license}) does not allow commercial client use.`,
    );
  }
}

export function assertPresetRedistributable(record: PresetRecord): void {
  const validated = validatePresetRecord(record);
  if (!validated.redistribution_allowed || validated.source !== "bundled-open-source") {
    throw new PresetLicenseError(
      `Redistribution blocked for preset "${validated.name}" (source=${validated.source}, license="${validated.license}"). ` +
        `Free to use does not mean free to redistribute.`,
    );
  }
}

function isIdentityCurveSequence(xmlChunk: string): boolean {
  const points = [...xmlChunk.matchAll(/<rdf:li>\s*(-?\d+)\s*,\s*(-?\d+)\s*<\/rdf:li>/g)]
    .map((m) => [Number(m[1]), Number(m[2])] as const);
  if (points.length === 0) return true;
  if (points.length === 2 && points[0][0] === 0 && points[0][1] === 0 && points[1][0] === 255 && points[1][1] === 255) {
    return true;
  }
  return points.every(([x, y]) => x === y);
}

export function parseXmpPreset(xmlContent: string, fallbackName = "Imported Preset"): ParsedXmpPreset {
  // PT-BR: Valida tamanho, bytes nulos e bloqueia DTD/XXE (<!DOCTYPE, <!ENTITY, SYSTEM/PUBLIC) antes do parse.
  // EN-GB: Validates byte size, null bytes, and blocks DTD/XXE (<!DOCTYPE, <!ENTITY, SYSTEM/PUBLIC) prior to parsing.
  // AI-CTX: Neutralizes XXE and entity expansion payloads before extracting crs:* attributes.
  assertSafeXmpPayload(xmlContent, MAX_XMP_BYTES);

  if (!xmlContent.includes("<x:xmpmeta") && !xmlContent.includes("crs:")) {
    throw new Error("Invalid XMP preset file: missing x:xmpmeta or crs namespace.");
  }

  const attrName = /\bcrs:Name="([^"]+)"/.exec(xmlContent)?.[1];
  const altName = /<crs:Name>\s*<rdf:Alt>\s*<rdf:li[^>]*>([^<]+)<\/rdf:li>/s.exec(xmlContent)?.[1];
  const name = (altName ?? attrName ?? fallbackName).trim();
  const uuid = /\bcrs:UUID="([^"]+)"/.exec(xmlContent)?.[1]?.trim();
  const group = /<crs:Group>\s*<rdf:Alt>\s*<rdf:li[^>]*>([^<]+)<\/rdf:li>/s.exec(xmlContent)?.[1]?.trim();
  const treatment = /\bcrs:Treatment="([^"]+)"/.exec(xmlContent)?.[1]?.trim();
  const supportsAmountAttr = /\bcrs:SupportsAmount="([^"]+)"/.exec(xmlContent)?.[1];
  const supports_amount = supportsAmountAttr ? supportsAmountAttr.toLowerCase() !== "false" : true;

  // Extract attributes only from outer preset rdf:Description (strip <crs:Look> inner block first)
  const withoutLook = xmlContent.replace(/<crs:Look>[\s\S]*?<\/crs:Look>/g, "");
  const settings: Record<string, number> = {};
  for (const match of withoutLook.matchAll(/\bcrs:([A-Za-z0-9_]+)="([^"]*)"/g)) {
    const key = match[1];
    const rawVal = match[2].trim();
    if (key in ALLOWLISTED_DEVELOP_BOUNDS && rawVal !== "") {
      const parsed = Number(rawVal);
      if (!Number.isFinite(parsed)) {
        throw new SecurityGuardError(
          "SECURITY_MALFORMED_XMP",
          `Malformed non-finite numeric value for crs:${key} in XMP.`,
        );
      }
      settings[key] = parsed;
    }
  }

  const curveTags = ["ToneCurvePV2012", "ToneCurvePV2012Red", "ToneCurvePV2012Green", "ToneCurvePV2012Blue"];
  let has_non_identity_curve = false;
  for (const tag of curveTags) {
    const block = new RegExp(`<crs:${tag}>([\\s\\S]*?)<\\/crs:${tag}>`).exec(withoutLook)?.[1];
    if (block && !isIdentityCurveSequence(block)) {
      has_non_identity_curve = true;
    }
  }

  const has_ai_masks = /MaskGroupBasedCorrections|CorrectionMasks|aiSelection/i.test(xmlContent);
  const lookMatch = /<crs:Look>([\s\S]*?)<\/crs:Look>/.exec(xmlContent)?.[1];
  const lookName = lookMatch ? /\bcrs:Name="([^"]+)"/.exec(lookMatch)?.[1] : undefined;
  const has_custom_lut_profile = Boolean(
    lookMatch && (/crs:Table=|RGBTable/i.test(lookMatch) || (lookName && !/^Adobe\s+(Color|Standard|Portrait|Landscape|Neutral|Vivid|Monochrome)$/i.test(lookName))),
  );

  return {
    name,
    ...(uuid ? { uuid } : {}),
    ...(group ? { group } : {}),
    ...(treatment ? { treatment } : {}),
    supports_amount,
    settings,
    has_non_identity_curve,
    has_ai_masks,
    has_custom_lut_profile,
  };
}

function inferRiskAndCharacter(parsed: ParsedXmpPreset): Pick<
  PresetRecord,
  "intended_scene" | "skin_tone_risk" | "color_risk" | "grain" | "contrast" | "recommended_amount"
> {
  const isMono = parsed.treatment?.toLowerCase() === "black & white" || parsed.settings.Saturation === -100;
  const orangeHue = Math.abs(parsed.settings.HueAdjustmentOrange ?? 0);
  const orangeSat = Math.abs(parsed.settings.SaturationAdjustmentOrange ?? 0);
  const sat = Math.abs(parsed.settings.Saturation ?? 0) + Math.abs(parsed.settings.Vibrance ?? 0);
  const grainVal = parsed.settings.GrainAmount ?? 0;
  const contrastVal = parsed.settings.Contrast2012 ?? 0;

  const skin_tone_risk: RiskLevel = isMono
    ? "none"
    : (orangeHue > 12 || orangeSat > 22) ? "high" : (orangeHue > 6 || orangeSat > 12) ? "medium" : "low";
  const color_risk: RiskLevel = isMono
    ? "none"
    : (sat > 35 || parsed.has_custom_lut_profile) ? "high" : sat > 18 ? "medium" : "low";
  const grain: GrainLevel = grainVal <= 0 ? "none" : grainVal <= 22 ? "fine" : grainVal <= 45 ? "medium" : "pronounced";
  const contrast: ContrastLevel = contrastVal <= -12
    ? "soft"
    : contrastVal < 0 ? "medium-soft" : contrastVal <= 15 ? "medium" : contrastVal <= 30 ? "medium-high" : "high";

  const intended_scene = isMono
    ? ["black_and_white", "documentary_street"]
    : skin_tone_risk === "low"
      ? ["portrait", "wedding_event"]
      : ["landscape_travel", "documentary_street"];

  const defaultAmt = skin_tone_risk === "high" ? 40 : skin_tone_risk === "medium" ? 52 : 62;
  return {
    intended_scene,
    skin_tone_risk,
    color_risk,
    grain,
    contrast,
    recommended_amount: { min: Math.max(20, defaultAmt - 25), default: defaultAmt, max: Math.min(90, defaultAmt + 25) },
  };
}

export function loadBundledOpenSourcePresets(bundledDir: string = DEFAULT_BUNDLED_DIR): PresetRecord[] {
  const licensePath = path.join(bundledDir, "LICENSE");
  const manifestPath = path.join(bundledDir, "manifest.json");
  if (!fs.existsSync(licensePath) || !fs.existsSync(manifestPath)) {
    throw new PresetLicenseError(
      `Bundled preset directory (${bundledDir}) is missing LICENSE or manifest.json; refusing to load unverified bundled presets.`,
    );
  }
  const licenseText = readTextFileSafe(licensePath, {
    baseDir: bundledDir,
    maxBytes: MAX_MANIFEST_JSON_BYTES,
    label: "Bundled preset LICENSE",
  });
  if (!/MIT License/i.test(licenseText) || !/Permission is hereby granted, free of charge/i.test(licenseText)) {
    throw new PresetLicenseError(
      `Bundled preset LICENSE in ${bundledDir} failed MIT license verification; refusing to load.`,
    );
  }

  const manifest = JSON.parse(
    readTextFileSafe(manifestPath, {
      baseDir: bundledDir,
      maxBytes: MAX_MANIFEST_JSON_BYTES,
      label: "Bundled preset manifest",
    }),
  ) as {
    presets?: Array<Record<string, unknown> & { file?: string }>;
  };
  if (!Array.isArray(manifest.presets)) {
    throw new Error(`Invalid bundled preset manifest at ${manifestPath}.`);
  }

  const declaredFiles = new Set(
    manifest.presets
      .map((entry) => (typeof entry.file === "string" ? entry.file : ""))
      .filter(Boolean),
  );
  const presetExtensions = new Set([".xmp", ".lrtemplate", ".dcp"]);
  const unlistedFiles = fs.readdirSync(bundledDir)
    .filter((entry) => presetExtensions.has(path.extname(entry).toLowerCase()) && !declaredFiles.has(entry))
    .sort();
  if (unlistedFiles.length > 0) {
    throw new PresetLicenseError(
      `Bundled preset directory (${bundledDir}) contains unlisted preset file(s) without manifest/license verification: ${unlistedFiles.join(", ")}.`,
    );
  }

  return manifest.presets.map((entry) => {
    const fileName = typeof entry.file === "string" ? entry.file : "";
    if (!fileName) {
      throw new Error(`Bundled preset manifest entry is missing file name.`);
    }
    const xmpPath = assertPathWithinBase(bundledDir, fileName, "Bundled preset XMP path");
    if (!fs.existsSync(xmpPath)) {
      throw new Error(`Bundled preset XMP file missing: ${xmpPath}`);
    }
    const xmpText = readTextFileSafe(xmpPath, {
      baseDir: bundledDir,
      maxBytes: MAX_XMP_BYTES,
      label: "Bundled preset XMP",
    });
    const parsed = parseXmpPreset(xmpText, String(entry.name ?? fileName));
    const record = validatePresetRecord({
      ...entry,
      uuid: parsed.uuid,
      settings: parsed.settings,
      has_non_identity_curve: parsed.has_non_identity_curve,
      has_ai_masks: parsed.has_ai_masks,
      has_custom_lut_profile: parsed.has_custom_lut_profile,
    });
    assertPresetRedistributable(record);
    return record;
  });
}

export interface IndexUserXmpOptions {
  folderPath: string;
  indexOutputPath?: string;
  licenseLabel?: string;
  commercialUseAllowed?: boolean;
}

export function indexUserXmpFolder(opts: IndexUserXmpOptions): { indexPath: string; presets: PresetRecord[] } {
  const folder = assertPathOutsideRepo(opts.folderPath, "User XMP presets folder");
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    throw new Error(`User XMP presets folder does not exist or is not a directory: ${folder}`);
  }
  const indexPath = opts.indexOutputPath
    ? assertPathOutsideRepo(opts.indexOutputPath, "User preset index file")
    : path.join(resolveZoryaConfigDir(), "user-presets-index.json");

  const files = fs.readdirSync(folder)
    .filter((f) => f.toLowerCase().endsWith(".xmp"))
    .sort();

  const presets: PresetRecord[] = [];
  for (const file of files) {
    const fullPath = assertPathWithinBase(folder, file, "User XMP preset path");
    const xml = readTextFileSafe(fullPath, {
      baseDir: folder,
      maxBytes: MAX_XMP_BYTES,
      label: "User XMP preset",
    });
    const parsed = parseXmpPreset(xml, path.basename(file, path.extname(file)));
    const inferred = inferRiskAndCharacter(parsed);
    const record = validatePresetRecord({
      name: parsed.name,
      source: "user-xmp",
      license: opts.licenseLabel ?? "User Local Preset (Non-Redistributable)",
      redistribution_allowed: false,
      commercial_use_allowed: opts.commercialUseAllowed ?? true,
      ...inferred,
      folder: parsed.group ?? path.basename(folder),
      uuid: parsed.uuid,
      local_path: fullPath,
      settings: parsed.settings,
      has_non_identity_curve: parsed.has_non_identity_curve,
      has_ai_masks: parsed.has_ai_masks,
      has_custom_lut_profile: parsed.has_custom_lut_profile,
    });
    presets.push(record);
  }

  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  writeFileSafe(indexPath, JSON.stringify({ updated_at: new Date().toISOString(), presets }, null, 2), {
    allowOverwrite: true,
    label: "User preset index",
  });
  return { indexPath, presets };
}

export function mapLightroomInstalledPresets(
  discovered: ReadonlyArray<{
    name: string;
    folder?: string;
    uuid?: string;
    settings?: Record<string, unknown>;
  }>,
): PresetRecord[] {
  return discovered.map((item) => {
    const numericSettings: Record<string, number> = {};
    let has_non_identity_curve = false;
    let has_ai_masks = false;
    if (item.settings && typeof item.settings === "object") {
      for (const [key, val] of Object.entries(item.settings)) {
        if (key in ALLOWLISTED_DEVELOP_BOUNDS && typeof val === "number" && Number.isFinite(val)) {
          numericSettings[key] = val;
        }
        if (key.startsWith("ToneCurvePV2012") && Array.isArray(val) && val.length > 4) {
          has_non_identity_curve = true;
        }
        if (key === "MaskGroupBasedCorrections" && Array.isArray(val) && val.length > 0) {
          has_ai_masks = true;
        }
      }
    }
    const inferred = inferRiskAndCharacter({
      name: item.name,
      supports_amount: true,
      settings: numericSettings,
      has_non_identity_curve,
      has_ai_masks,
      has_custom_lut_profile: false,
    });
    const isAdobe = /^(Color|Creative|B&W|Curve|Grain|Sharpening|Vignetting|Adaptive|Portrait|Travel|Cinematic)/i.test(
      item.folder ?? "",
    );
    return validatePresetRecord({
      name: item.name,
      source: "lightroom-installed",
      license: isAdobe
        ? "Adobe Lightroom Classic Built-in (Proprietary — Local Runtime Only, Do Not Redistribute)"
        : "Installed Lightroom User Preset (Local Runtime Only, Do Not Redistribute)",
      redistribution_allowed: false,
      commercial_use_allowed: true,
      ...inferred,
      folder: item.folder,
      uuid: item.uuid,
      settings: numericSettings,
      has_non_identity_curve,
      has_ai_masks,
    });
  });
}

/**
 * Honest local interpolation for preset amount when amount != 100 (or for XMP presets).
 * Lightroom Classic's Lua SDK LrPhoto:applyDevelopPreset(preset) has no amount argument.
 * Never mocks support for non-interpolatable tone curves, LUT profiles, or AI masks.
 */
export function interpolatePresetSettings(
  baselineSettings: Readonly<Record<string, number>>,
  preset: Pick<PresetRecord, "name" | "settings" | "has_non_identity_curve" | "has_ai_masks" | "has_custom_lut_profile">,
  amount: number,
): Record<string, number> {
  if (!Number.isFinite(amount) || amount < 0 || amount > 100) {
    throw new Error(`Preset amount must be between 0 and 100, got ${String(amount)}.`);
  }
  if (!preset.settings || Object.keys(preset.settings).length === 0) {
    throw new PresetInterpolationLimitError(
      `Preset "${preset.name}" has no readable scalar Develop settings for local amount interpolation.`,
    );
  }
  if (amount !== 100) {
    const blockers: string[] = [];
    if (preset.has_non_identity_curve) blockers.push("non-linear point tone curves");
    if (preset.has_ai_masks) blockers.push("AI/local mask groups");
    if (preset.has_custom_lut_profile) blockers.push("custom LUT/camera look tables");
    if (blockers.length > 0) {
      throw new PresetInterpolationLimitError(
        `Lightroom Classic's Lua SDK applyDevelopPreset() does not support an amount parameter, and preset "${preset.name}" ` +
          `uses ${blockers.join(", ")} that cannot be honestly interpolated at ${amount}%. Use amount=100 via Lightroom preset application or choose a scalar-compatible preset.`,
      );
    }
  }

  const factor = amount / 100;
  const interpolated: Record<string, number> = {};
  for (const [key, rawTarget] of Object.entries(preset.settings)) {
    const bounds = ALLOWLISTED_DEVELOP_BOUNDS[key];
    if (!bounds || typeof rawTarget !== "number" || !Number.isFinite(rawTarget)) continue;
    const base = typeof baselineSettings[key] === "number" && Number.isFinite(baselineSettings[key])
      ? baselineSettings[key]
      : bounds.neutral;
    const blended = base + (rawTarget - base) * factor;
    const clamped = Math.min(bounds.max, Math.max(bounds.min, blended));
    const rounded = bounds.integer ? Math.round(clamped) : Math.round(clamped * 100) / 100;
    interpolated[key] = Object.is(rounded, -0) ? 0 : rounded;
  }
  return interpolated;
}
