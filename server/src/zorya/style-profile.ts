import fs from "node:fs";
import path from "node:path";
import { resolveRepoRoot } from "../token.js";
import { MAX_STYLE_PROFILE_BYTES, readTextFileSafe, writeFileSafe } from "./io-guard.js";
import { assertPathOutsideRepo, resolveZoryaConfigDir } from "./privacy.js";

// PT-BR: Usa resolveRepoRoot() compartilhado para localizar o perfil padrão fora de import.meta.url.
// EN-GB: Uses shared resolveRepoRoot() to locate the default profile without import.meta.url.
// AI-CTX: Avoids TS1343 under ts-jest while keeping runtime ESM resolution intact.
const REPO_ROOT = resolveRepoRoot();
export const DEFAULT_STYLE_PROFILE_TEMPLATE_PATH = path.join(REPO_ROOT, "config", "style-profile.default.json");

export type ShootTypeKey =
  | "portrait"
  | "wedding_event"
  | "landscape_travel"
  | "documentary_street"
  | "black_and_white";

export interface QualityFloor {
  max_highlight_clipping_fraction: number;
  max_shadow_clipping_fraction: number;
  portrait_clarity_max: number;
  portrait_texture_min: number;
  portrait_orange_saturation_delta_max: number;
  portrait_orange_hue_delta_max: number;
  max_single_pass_exposure_delta: number;
  max_single_pass_contrast_delta: number;
  max_sharpening: number;
  min_portrait_sharpen_edge_masking: number;
  max_luminance_smoothing: number;
  max_crop_angle_degrees: number;
  min_crop_dimension_fraction: number;
  forbid_generative_person_alterations: true;
}

export interface ShootTypePreferences {
  label: string;
  target_luminance_range: [number, number];
  exposure_bounds: [number, number];
  contrast_bounds: [number, number];
  highlights_bounds: [number, number];
  shadows_bounds: [number, number];
  texture_bounds: [number, number];
  clarity_bounds: [number, number];
  vibrance_bounds: [number, number];
  saturation_bounds: [number, number];
  preferred_preset_amount: { min: number; default: number; max: number };
  preferred_presets: string[];
  rejected_presets: string[];
}

export interface ExplicitDecisionRecord {
  timestamp: string;
  shoot_type: ShootTypeKey;
  decision: "approve" | "correct" | "reject";
  preset_name?: string;
  preset_amount?: number;
  slider_corrections?: Record<string, number>;
  notes?: string;
}

export interface StyleProfile {
  schema_version: string;
  profile_name: string;
  description: string;
  quality_floor: QualityFloor;
  shoot_types: Record<ShootTypeKey, ShootTypePreferences>;
  explicit_approvals: ExplicitDecisionRecord[];
  explicit_corrections: ExplicitDecisionRecord[];
}

/**
 * Hard ceiling/floor values representing the mature professional photographer baseline.
 * User style profile edits and corrections can tighten preferences within this baseline,
 * never relax or degrade it.
 */
export const IMMUTABLE_QUALITY_FLOOR: QualityFloor = {
  max_highlight_clipping_fraction: 0.015,
  max_shadow_clipping_fraction: 0.025,
  portrait_clarity_max: 20,
  portrait_texture_min: -15,
  portrait_orange_saturation_delta_max: 18,
  portrait_orange_hue_delta_max: 10,
  max_single_pass_exposure_delta: 2.2,
  max_single_pass_contrast_delta: 50,
  max_sharpening: 85,
  min_portrait_sharpen_edge_masking: 35,
  max_luminance_smoothing: 75,
  max_crop_angle_degrees: 12,
  min_crop_dimension_fraction: 0.35,
  forbid_generative_person_alterations: true,
};

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function enforceQualityFloor(profile: StyleProfile): StyleProfile {
  const f = profile.quality_floor;
  const enforcedFloor: QualityFloor = {
    max_highlight_clipping_fraction: Math.min(
      f.max_highlight_clipping_fraction ?? IMMUTABLE_QUALITY_FLOOR.max_highlight_clipping_fraction,
      IMMUTABLE_QUALITY_FLOOR.max_highlight_clipping_fraction,
    ),
    max_shadow_clipping_fraction: Math.min(
      f.max_shadow_clipping_fraction ?? IMMUTABLE_QUALITY_FLOOR.max_shadow_clipping_fraction,
      IMMUTABLE_QUALITY_FLOOR.max_shadow_clipping_fraction,
    ),
    portrait_clarity_max: Math.min(
      f.portrait_clarity_max ?? IMMUTABLE_QUALITY_FLOOR.portrait_clarity_max,
      IMMUTABLE_QUALITY_FLOOR.portrait_clarity_max,
    ),
    portrait_texture_min: Math.max(
      f.portrait_texture_min ?? IMMUTABLE_QUALITY_FLOOR.portrait_texture_min,
      IMMUTABLE_QUALITY_FLOOR.portrait_texture_min,
    ),
    portrait_orange_saturation_delta_max: Math.min(
      f.portrait_orange_saturation_delta_max ?? IMMUTABLE_QUALITY_FLOOR.portrait_orange_saturation_delta_max,
      IMMUTABLE_QUALITY_FLOOR.portrait_orange_saturation_delta_max,
    ),
    portrait_orange_hue_delta_max: Math.min(
      f.portrait_orange_hue_delta_max ?? IMMUTABLE_QUALITY_FLOOR.portrait_orange_hue_delta_max,
      IMMUTABLE_QUALITY_FLOOR.portrait_orange_hue_delta_max,
    ),
    max_single_pass_exposure_delta: Math.min(
      f.max_single_pass_exposure_delta ?? IMMUTABLE_QUALITY_FLOOR.max_single_pass_exposure_delta,
      IMMUTABLE_QUALITY_FLOOR.max_single_pass_exposure_delta,
    ),
    max_single_pass_contrast_delta: Math.min(
      f.max_single_pass_contrast_delta ?? IMMUTABLE_QUALITY_FLOOR.max_single_pass_contrast_delta,
      IMMUTABLE_QUALITY_FLOOR.max_single_pass_contrast_delta,
    ),
    max_sharpening: Math.min(
      f.max_sharpening ?? IMMUTABLE_QUALITY_FLOOR.max_sharpening,
      IMMUTABLE_QUALITY_FLOOR.max_sharpening,
    ),
    min_portrait_sharpen_edge_masking: Math.max(
      f.min_portrait_sharpen_edge_masking ?? IMMUTABLE_QUALITY_FLOOR.min_portrait_sharpen_edge_masking,
      IMMUTABLE_QUALITY_FLOOR.min_portrait_sharpen_edge_masking,
    ),
    max_luminance_smoothing: Math.min(
      f.max_luminance_smoothing ?? IMMUTABLE_QUALITY_FLOOR.max_luminance_smoothing,
      IMMUTABLE_QUALITY_FLOOR.max_luminance_smoothing,
    ),
    max_crop_angle_degrees: Math.min(
      f.max_crop_angle_degrees ?? IMMUTABLE_QUALITY_FLOOR.max_crop_angle_degrees,
      IMMUTABLE_QUALITY_FLOOR.max_crop_angle_degrees,
    ),
    min_crop_dimension_fraction: Math.max(
      f.min_crop_dimension_fraction ?? IMMUTABLE_QUALITY_FLOOR.min_crop_dimension_fraction,
      IMMUTABLE_QUALITY_FLOOR.min_crop_dimension_fraction,
    ),
    forbid_generative_person_alterations: true,
  };

  const shootTypes = { ...profile.shoot_types };
  for (const key of ["portrait", "wedding_event"] as const) {
    const st = shootTypes[key];
    if (st) {
      shootTypes[key] = {
        ...st,
        clarity_bounds: [st.clarity_bounds[0], Math.min(st.clarity_bounds[1], enforcedFloor.portrait_clarity_max)],
        texture_bounds: [Math.max(st.texture_bounds[0], enforcedFloor.portrait_texture_min), st.texture_bounds[1]],
      };
    }
  }

  return {
    ...profile,
    quality_floor: enforcedFloor,
    shoot_types: shootTypes,
  };
}

export function loadDefaultStyleProfile(): StyleProfile {
  const text = readTextFileSafe(DEFAULT_STYLE_PROFILE_TEMPLATE_PATH, {
    maxBytes: MAX_STYLE_PROFILE_BYTES,
    label: "Default style profile template",
  });
  const raw = JSON.parse(text) as StyleProfile;
  return enforceQualityFloor(raw);
}

export function loadRuntimeStyleProfile(customPath?: string): StyleProfile {
  const targetPath = customPath
    ? assertPathOutsideRepo(customPath, "Runtime style profile path")
    : path.join(resolveZoryaConfigDir(), "style-profile.json");

  if (!fs.existsSync(targetPath)) {
    return loadDefaultStyleProfile();
  }
  const text = readTextFileSafe(targetPath, {
    maxBytes: MAX_STYLE_PROFILE_BYTES,
    label: "Runtime style profile",
  });
  const parsed = JSON.parse(text) as StyleProfile;
  return enforceQualityFloor(parsed);
}

export function saveRuntimeStyleProfile(profile: StyleProfile, customPath?: string): string {
  const targetPath = customPath
    ? assertPathOutsideRepo(customPath, "Runtime style profile path")
    : path.join(resolveZoryaConfigDir(), "style-profile.json");

  const enforced = enforceQualityFloor(profile);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  writeFileSafe(targetPath, JSON.stringify(enforced, null, 2), {
    allowOverwrite: true,
    label: "Runtime style profile",
  });
  return targetPath;
}

export interface HumanFeedbackInput {
  shootType: ShootTypeKey;
  decision: "approve" | "correct" | "reject";
  explicitHumanConfirmation: boolean;
  presetName?: string;
  presetAmount?: number;
  sliderCorrections?: Record<string, number>;
  notes?: string;
}

/**
 * Updates style & preset preferences ONLY on explicit human confirmation (approve / correct / reject).
 * Never promotes rules automatically and never degrades the professional quality floor.
 */
export function recordExplicitHumanFeedback(profile: StyleProfile, feedback: HumanFeedbackInput): StyleProfile {
  if (!feedback.explicitHumanConfirmation) {
    throw new Error("Refusing automatic style-profile promotion: explicitHumanConfirmation=true is required.");
  }

  const next: StyleProfile = JSON.parse(JSON.stringify(profile)) as StyleProfile;
  const shoot = next.shoot_types[feedback.shootType];
  if (!shoot) {
    throw new Error(`Unknown shootType "${feedback.shootType}".`);
  }

  const entry: ExplicitDecisionRecord = {
    timestamp: new Date().toISOString(),
    shoot_type: feedback.shootType,
    decision: feedback.decision,
    ...(feedback.presetName ? { preset_name: feedback.presetName } : {}),
    ...(feedback.presetAmount !== undefined ? { preset_amount: feedback.presetAmount } : {}),
    ...(feedback.sliderCorrections ? { slider_corrections: feedback.sliderCorrections } : {}),
    ...(feedback.notes ? { notes: feedback.notes } : {}),
  };

  if (feedback.decision === "approve") {
    next.explicit_approvals.push(entry);
    if (feedback.presetName) {
      shoot.rejected_presets = shoot.rejected_presets.filter((p) => p !== feedback.presetName);
      shoot.preferred_presets = [
        feedback.presetName,
        ...shoot.preferred_presets.filter((p) => p !== feedback.presetName),
      ];
    }
    if (typeof feedback.presetAmount === "number" && Number.isFinite(feedback.presetAmount)) {
      const blended = Math.round(shoot.preferred_preset_amount.default * 0.7 + clamp(feedback.presetAmount, 10, 95) * 0.3);
      shoot.preferred_preset_amount.default = clamp(
        blended,
        shoot.preferred_preset_amount.min,
        shoot.preferred_preset_amount.max,
      );
    }
  } else if (feedback.decision === "correct") {
    next.explicit_corrections.push(entry);
    if (feedback.presetName) {
      shoot.rejected_presets = shoot.rejected_presets.filter((p) => p !== feedback.presetName);
      if (!shoot.preferred_presets.includes(feedback.presetName)) {
        shoot.preferred_presets.push(feedback.presetName);
      }
    }
    if (typeof feedback.presetAmount === "number" && Number.isFinite(feedback.presetAmount)) {
      const amt = clamp(Math.round(feedback.presetAmount), 10, 95);
      shoot.preferred_preset_amount.min = Math.min(shoot.preferred_preset_amount.min, amt);
      shoot.preferred_preset_amount.max = Math.max(shoot.preferred_preset_amount.max, amt);
      shoot.preferred_preset_amount.default = Math.round((shoot.preferred_preset_amount.default + amt) / 2);
    }
    if (feedback.sliderCorrections) {
      const corr = feedback.sliderCorrections;
      if (typeof corr.Clarity2012 === "number") {
        shoot.clarity_bounds[1] = Math.max(shoot.clarity_bounds[0], Math.min(80, Math.round(corr.Clarity2012)));
      }
      if (typeof corr.Texture === "number") {
        shoot.texture_bounds[0] = Math.min(shoot.texture_bounds[1], Math.round(corr.Texture));
      }
    }
  } else if (feedback.decision === "reject") {
    next.explicit_corrections.push(entry);
    if (feedback.presetName && !shoot.rejected_presets.includes(feedback.presetName)) {
      shoot.rejected_presets.push(feedback.presetName);
      shoot.preferred_presets = shoot.preferred_presets.filter((p) => p !== feedback.presetName);
    }
  }

  return enforceQualityFloor(next);
}
