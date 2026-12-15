import type { QualityFloor, ShootTypeKey } from "./style-profile.js";

export interface SliderBounds {
  min: number;
  max: number;
  neutral: number;
  integer?: boolean;
  maxJump?: number;
}

export const ALLOWLISTED_DEVELOP_BOUNDS: Readonly<Record<string, SliderBounds>> = {
  Exposure2012: { min: -5, max: 5, neutral: 0, maxJump: 2.5 },
  Contrast2012: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 55 },
  Highlights2012: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 95 },
  Shadows2012: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 85 },
  Whites2012: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 70 },
  Blacks2012: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 70 },
  Temperature: { min: 2000, max: 50000, neutral: 5500, integer: true, maxJump: 3500 },
  Tint: { min: -150, max: 150, neutral: 0, integer: true, maxJump: 45 },
  IncrementalTemperature: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  IncrementalTint: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 40 },
  Texture: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  Clarity2012: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  Dehaze: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  Vibrance: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  Saturation: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 100 },
  Sharpness: { min: 0, max: 150, neutral: 40, integer: true, maxJump: 65 },
  SharpenRadius: { min: 0.5, max: 3.0, neutral: 1.0, maxJump: 1.5 },
  SharpenDetail: { min: 0, max: 100, neutral: 25, integer: true, maxJump: 60 },
  SharpenEdgeMasking: { min: 0, max: 100, neutral: 0, integer: true, maxJump: 95 },
  LuminanceSmoothing: { min: 0, max: 100, neutral: 0, integer: true, maxJump: 75 },
  ColorNoiseReduction: { min: 0, max: 100, neutral: 25, integer: true, maxJump: 75 },
  GrainAmount: { min: 0, max: 100, neutral: 0, integer: true, maxJump: 50 },
  GrainSize: { min: 0, max: 100, neutral: 25, maxJump: 60 },
  GrainRoughness: { min: 0, max: 100, neutral: 50, maxJump: 60 },
  PostCropVignetteAmount: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  HueAdjustmentRed: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 25 },
  HueAdjustmentOrange: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 20 },
  HueAdjustmentYellow: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 35 },
  HueAdjustmentGreen: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  HueAdjustmentAqua: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  HueAdjustmentBlue: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  HueAdjustmentPurple: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  HueAdjustmentMagenta: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 40 },
  SaturationAdjustmentRed: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 35 },
  SaturationAdjustmentOrange: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 30 },
  SaturationAdjustmentYellow: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  SaturationAdjustmentGreen: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 55 },
  SaturationAdjustmentAqua: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 55 },
  SaturationAdjustmentBlue: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 55 },
  SaturationAdjustmentPurple: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 55 },
  SaturationAdjustmentMagenta: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  LuminanceAdjustmentRed: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 35 },
  LuminanceAdjustmentOrange: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 35 },
  LuminanceAdjustmentYellow: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  LuminanceAdjustmentGreen: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 50 },
  LuminanceAdjustmentAqua: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 50 },
  LuminanceAdjustmentBlue: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 50 },
  LuminanceAdjustmentPurple: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 50 },
  LuminanceAdjustmentMagenta: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 45 },
  ColorGradeMidtoneHue: { min: 0, max: 360, neutral: 0, integer: true },
  ColorGradeMidtoneSat: { min: 0, max: 100, neutral: 0, integer: true, maxJump: 35 },
  ColorGradeMidtoneLum: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 35 },
  ColorGradeShadowHue: { min: 0, max: 360, neutral: 0, integer: true },
  ColorGradeShadowSat: { min: 0, max: 100, neutral: 0, integer: true, maxJump: 35 },
  ColorGradeShadowLum: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 35 },
  ColorGradeHighlightHue: { min: 0, max: 360, neutral: 0, integer: true },
  ColorGradeHighlightSat: { min: 0, max: 100, neutral: 0, integer: true, maxJump: 35 },
  ColorGradeHighlightLum: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 35 },
  ColorGradeGlobalHue: { min: 0, max: 360, neutral: 0, integer: true },
  ColorGradeGlobalSat: { min: 0, max: 100, neutral: 0, integer: true, maxJump: 30 },
  ColorGradeGlobalLum: { min: -100, max: 100, neutral: 0, integer: true, maxJump: 30 },
  ColorGradeBlending: { min: 0, max: 100, neutral: 50, integer: true },
  ColorGradeBalance: { min: -100, max: 100, neutral: 0, integer: true },
};

export const SDK_SUPPORTED_MASK_TYPES: ReadonlySet<string> = new Set([
  "subject",
  "sky",
  "background",
  "people",
  "landscape",
  "linear_gradient",
  "radial_gradient",
  "luminance_range",
  "color_range",
]);

export const SDK_PEOPLE_PARTS: ReadonlySet<string> = new Set([
  "face_skin",
  "iris_and_pupil",
  "body_skin",
  "hair",
  "lips",
  "facial_hair",
  "eye_sclera",
  "eyebrows",
  "clothes",
  "teeth",
  "entire_person",
]);

export const SDK_MASK_SLIDER_BOUNDS: Readonly<Record<string, { min: number; max: number }>> = {
  exposure: { min: -2.5, max: 2.5 },
  contrast: { min: -60, max: 60 },
  highlights: { min: -100, max: 100 },
  shadows: { min: -100, max: 100 },
  whites: { min: -80, max: 80 },
  blacks: { min: -80, max: 80 },
  texture: { min: -35, max: 45 },
  clarity: { min: -30, max: 45 },
  dehaze: { min: -30, max: 45 },
  temperature: { min: -50, max: 50 },
  tint: { min: -50, max: 50 },
  saturation: { min: -60, max: 45 },
  sharpness: { min: -50, max: 60 },
  noise: { min: -20, max: 70 },
};

const FORBIDDEN_GENERATIVE_KEYWORDS: ReadonlyArray<RegExp> = [
  /generative[_\s-]*fill/i,
  /face[_\s-]*swap/i,
  /person[_\s-]*remov/i,
  /remove[_\s-]*person/i,
  /remove[_\s-]*people/i,
  /body[_\s-]*(reshape|slim|liquify|warp|alter)/i,
  /face[_\s-]*(reshape|slim|liquify|sculpt|alter)/i,
  /eye[_\s-]*enlarge/i,
  /ai[_\s-]*inpaint/i,
  /synthetic[_\s-]*skin/i,
];

export interface RecipePresetChoice {
  mode: "none" | "single" | "candidates";
  selected_preset_id?: string;
  selected_preset_name?: string;
  selected_amount?: number;
  candidates?: Array<{
    preset_id: string;
    preset_name: string;
    recommended_amount: number;
    reason: string;
  }>;
  reason: string;
}

export interface RecipeCropHorizon {
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
  angle_degrees?: number;
  reason: string;
}

export interface RecipeMaskSuggestion {
  mask_type: string;
  people_part?: string;
  adjustments: Record<string, number>;
  reason: string;
}

export interface RecipeExplanationItem {
  step: string;
  what: string;
  why: string;
}

export interface StructuredEditRecipe {
  schema_version: "1.0.0";
  shoot_type: ShootTypeKey;
  scene_summary: string;
  plain_explanation: string;
  decisions: RecipeExplanationItem[];
  confidence: number;
  preset: RecipePresetChoice;
  global_adjustments: Record<string, number>;
  crop_horizon?: RecipeCropHorizon;
  suggested_masks: RecipeMaskSuggestion[];
  forbidden_to_touch: string[];
}

export interface ValidationContext {
  currentSettings?: Readonly<Record<string, number>>;
  shootType?: ShootTypeKey;
  qualityFloor: QualityFloor;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

const ALLOWED_TOP_LEVEL_RECIPE_KEYS: ReadonlySet<string> = new Set([
  "schema_version",
  "shoot_type",
  "scene_summary",
  "plain_explanation",
  "decisions",
  "confidence",
  "preset",
  "global_adjustments",
  "crop_horizon",
  "suggested_masks",
  "forbidden_to_touch",
]);

function containsGenerativeViolation(text: string): string | null {
  for (const pattern of FORBIDDEN_GENERATIVE_KEYWORDS) {
    if (pattern.test(text)) return pattern.source;
  }
  return null;
}

export function validateRecipe(candidate: unknown, ctx: ValidationContext): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { valid: false, errors: ["Recipe must be a JSON object."], warnings };
  }
  const rec = candidate as Record<string, unknown>;

  for (const key of Object.keys(rec)) {
    if (!ALLOWED_TOP_LEVEL_RECIPE_KEYS.has(key)) {
      errors.push(`Unknown top-level recipe field "${key}".`);
    }
    const genHit = containsGenerativeViolation(key);
    if (genHit) {
      errors.push(`Forbidden generative/body alteration field "${key}" matched rule /${genHit}/.`);
    }
  }

  if (typeof rec.plain_explanation !== "string" || rec.plain_explanation.trim().length < 12) {
    errors.push("plain_explanation must be a clear plain-language string (>= 12 characters).");
  } else {
    const hit = containsGenerativeViolation(rec.plain_explanation);
    if (hit) errors.push(`plain_explanation proposes forbidden generative/person alteration (/${hit}/).`);
  }

  if (!Array.isArray(rec.decisions) || rec.decisions.length === 0) {
    errors.push("decisions must be a non-empty array explaining what and why in plain language.");
  } else {
    rec.decisions.forEach((d, idx) => {
      if (!d || typeof d !== "object") {
        errors.push(`decisions[${idx}] must be an object.`);
        return;
      }
      const item = d as Record<string, unknown>;
      if (typeof item.what !== "string" || item.what.trim() === "" || typeof item.why !== "string" || item.why.trim() === "") {
        errors.push(`decisions[${idx}] must include non-empty "what" and "why" strings.`);
      } else {
        const hit = containsGenerativeViolation(`${item.what} ${item.why}`);
        if (hit) errors.push(`decisions[${idx}] proposes forbidden generative/person alteration (/${hit}/).`);
      }
    });
  }

  if (typeof rec.confidence !== "number" || !Number.isFinite(rec.confidence) || rec.confidence < 0 || rec.confidence > 1) {
    errors.push(`confidence must be a finite number in [0, 1], got ${String(rec.confidence)}.`);
  }

  // Preset choice validation
  if (!rec.preset || typeof rec.preset !== "object") {
    errors.push("preset choice object is required.");
  } else {
    const preset = rec.preset as Record<string, unknown>;
    if (preset.mode !== "none" && preset.mode !== "single" && preset.mode !== "candidates") {
      errors.push(`preset.mode must be "none", "single", or "candidates", got "${String(preset.mode)}".`);
    }
    if (typeof preset.reason !== "string" || preset.reason.trim() === "") {
      errors.push("preset.reason must explain preset selection in plain language.");
    }
    if (preset.mode === "single") {
      if (typeof preset.selected_preset_name !== "string" || preset.selected_preset_name.trim() === "") {
        errors.push("preset.selected_preset_name is required when preset.mode is 'single'.");
      }
      if (typeof preset.selected_amount !== "number" || !Number.isFinite(preset.selected_amount)
        || preset.selected_amount < 0 || preset.selected_amount > 100) {
        errors.push("preset.selected_amount must be between 0 and 100.");
      }
    }
    if (preset.mode === "candidates") {
      if (!Array.isArray(preset.candidates) || preset.candidates.length === 0 || preset.candidates.length > 5) {
        errors.push("preset.candidates must contain 1 to 5 candidate presets.");
      }
    }
  }

  // Forbidden-to-touch enforcement
  if (!Array.isArray(rec.forbidden_to_touch) || rec.forbidden_to_touch.some((x) => typeof x !== "string")) {
    errors.push("forbidden_to_touch must be an array of strings.");
  }
  const forbiddenSet = new Set(
    Array.isArray(rec.forbidden_to_touch) ? (rec.forbidden_to_touch as string[]) : [],
  );

  // Global adjustments validation
  if (!rec.global_adjustments || typeof rec.global_adjustments !== "object" || Array.isArray(rec.global_adjustments)) {
    errors.push("global_adjustments must be a key/value object.");
  } else {
    const adj = rec.global_adjustments as Record<string, unknown>;
    const current = ctx.currentSettings ?? {};
    const shootType = (rec.shoot_type as ShootTypeKey | undefined) ?? ctx.shootType ?? "portrait";
    const isPortraitLike = shootType === "portrait" || shootType === "wedding_event";

    for (const [key, rawVal] of Object.entries(adj)) {
      if (containsGenerativeViolation(key)) {
        errors.push(`Forbidden generative adjustment key "${key}".`);
        continue;
      }
      const spec = ALLOWLISTED_DEVELOP_BOUNDS[key];
      if (!spec) {
        errors.push(`Unknown or unexposed Develop setting "${key}".`);
        continue;
      }
      if (forbiddenSet.has(key)) {
        errors.push(`Setting "${key}" is listed in forbidden_to_touch and cannot be modified.`);
        continue;
      }
      if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) {
        errors.push(`Setting "${key}" must be a finite number, got ${String(rawVal)}.`);
        continue;
      }
      if (rawVal < spec.min || rawVal > spec.max) {
        errors.push(`Setting "${key}"=${rawVal} is out of SDK bounds [${spec.min}, ${spec.max}].`);
        continue;
      }

      const baseline = typeof current[key] === "number" && Number.isFinite(current[key])
        ? current[key]
        : spec.neutral;
      const delta = Math.abs(rawVal - baseline);

      if (key === "Exposure2012" && delta > ctx.qualityFloor.max_single_pass_exposure_delta) {
        errors.push(
          `Abrupt Exposure2012 jump (${baseline} -> ${rawVal}, delta ${delta.toFixed(2)} EV > ${ctx.qualityFloor.max_single_pass_exposure_delta} EV limit).`,
        );
      } else if (key === "Contrast2012" && delta > ctx.qualityFloor.max_single_pass_contrast_delta) {
        errors.push(
          `Abrupt Contrast2012 jump (${baseline} -> ${rawVal}, delta ${delta} > ${ctx.qualityFloor.max_single_pass_contrast_delta} limit).`,
        );
      } else if (spec.maxJump !== undefined && delta > spec.maxJump) {
        errors.push(`Abrupt jump on "${key}" (${baseline} -> ${rawVal}, delta ${delta} > ${spec.maxJump}).`);
      }

      if (key === "Sharpness" && rawVal > ctx.qualityFloor.max_sharpening) {
        errors.push(`Sharpness ${rawVal} exceeds professional quality floor ceiling (${ctx.qualityFloor.max_sharpening}).`);
      }
      if (key === "LuminanceSmoothing" && rawVal > ctx.qualityFloor.max_luminance_smoothing) {
        errors.push(
          `LuminanceSmoothing ${rawVal} exceeds detail-preserving ceiling (${ctx.qualityFloor.max_luminance_smoothing}).`,
        );
      }

      if (isPortraitLike) {
        if (key === "Clarity2012" && rawVal > ctx.qualityFloor.portrait_clarity_max) {
          errors.push(
            `Portrait Clarity2012 (${rawVal}) exceeds skin-safe limit (${ctx.qualityFloor.portrait_clarity_max}).`,
          );
        }
        if (key === "Texture" && rawVal < ctx.qualityFloor.portrait_texture_min) {
          errors.push(
            `Portrait Texture (${rawVal}) below ${ctx.qualityFloor.portrait_texture_min} causes artificial plastic skin smoothing.`,
          );
        }
        if (key === "SaturationAdjustmentOrange" && Math.abs(rawVal - baseline) > ctx.qualityFloor.portrait_orange_saturation_delta_max) {
          errors.push(
            `Portrait SaturationAdjustmentOrange shift (${rawVal - baseline}) exceeds natural skin-tone guardrail (${ctx.qualityFloor.portrait_orange_saturation_delta_max}).`,
          );
        }
        if (key === "HueAdjustmentOrange" && Math.abs(rawVal - baseline) > ctx.qualityFloor.portrait_orange_hue_delta_max) {
          errors.push(
            `Portrait HueAdjustmentOrange shift (${rawVal - baseline}) exceeds natural skin-tone guardrail (${ctx.qualityFloor.portrait_orange_hue_delta_max}).`,
          );
        }
      }
    }
  }

  // Crop / horizon validation
  if (rec.crop_horizon !== undefined) {
    if (!rec.crop_horizon || typeof rec.crop_horizon !== "object") {
      errors.push("crop_horizon must be an object when provided.");
    } else {
      const crop = rec.crop_horizon as Record<string, unknown>;
      const allowedCropKeys = new Set(["left", "top", "right", "bottom", "angle_degrees", "reason"]);
      for (const k of Object.keys(crop)) {
        if (!allowedCropKeys.has(k)) errors.push(`Unknown crop_horizon field "${k}".`);
      }
      if (typeof crop.reason !== "string" || crop.reason.trim() === "") {
        errors.push("crop_horizon.reason is required.");
      }
      if (crop.angle_degrees !== undefined) {
        if (typeof crop.angle_degrees !== "number" || !Number.isFinite(crop.angle_degrees)
          || Math.abs(crop.angle_degrees) > ctx.qualityFloor.max_crop_angle_degrees) {
          errors.push(
            `crop_horizon.angle_degrees (${String(crop.angle_degrees)}) exceeds safe leveling bound (+/-${ctx.qualityFloor.max_crop_angle_degrees} deg).`,
          );
        }
      }
      const left = crop.left === undefined ? 0 : Number(crop.left);
      const top = crop.top === undefined ? 0 : Number(crop.top);
      const right = crop.right === undefined ? 1 : Number(crop.right);
      const bottom = crop.bottom === undefined ? 1 : Number(crop.bottom);
      if ([left, top, right, bottom].some((v) => !Number.isFinite(v) || v < 0 || v > 1)) {
        errors.push("crop_horizon edges (left, top, right, bottom) must be normalized within [0, 1].");
      } else if (right - left < ctx.qualityFloor.min_crop_dimension_fraction
        || bottom - top < ctx.qualityFloor.min_crop_dimension_fraction) {
        errors.push(
          `crop_horizon rectangle is too aggressive (minimum width/height fraction is ${ctx.qualityFloor.min_crop_dimension_fraction}).`,
        );
      }
    }
  }

  // Mask suggestions validation
  if (!Array.isArray(rec.suggested_masks)) {
    errors.push("suggested_masks must be an array.");
  } else {
    rec.suggested_masks.forEach((m, idx) => {
      if (!m || typeof m !== "object") {
        errors.push(`suggested_masks[${idx}] must be an object.`);
        return;
      }
      const mask = m as Record<string, unknown>;
      const maskType = String(mask.mask_type ?? "");
      if (!SDK_SUPPORTED_MASK_TYPES.has(maskType)) {
        errors.push(
          `suggested_masks[${idx}] requests unsupported or unexposed SDK mask_type "${maskType}".`,
        );
      }
      if (maskType === "people" && mask.people_part !== undefined && !SDK_PEOPLE_PARTS.has(String(mask.people_part))) {
        errors.push(`suggested_masks[${idx}] requests unsupported SDK people_part "${String(mask.people_part)}".`);
      }
      if (typeof mask.reason !== "string" || mask.reason.trim() === "") {
        errors.push(`suggested_masks[${idx}].reason is required.`);
      } else {
        const hit = containsGenerativeViolation(mask.reason);
        if (hit) errors.push(`suggested_masks[${idx}].reason proposes forbidden generative alteration (/${hit}/).`);
      }
      if (!mask.adjustments || typeof mask.adjustments !== "object") {
        errors.push(`suggested_masks[${idx}].adjustments must be an object.`);
      } else {
        for (const [sKey, sVal] of Object.entries(mask.adjustments as Record<string, unknown>)) {
          const bounds = SDK_MASK_SLIDER_BOUNDS[sKey];
          if (!bounds) {
            errors.push(`suggested_masks[${idx}] uses unknown mask slider "${sKey}".`);
          } else if (typeof sVal !== "number" || !Number.isFinite(sVal) || sVal < bounds.min || sVal > bounds.max) {
            errors.push(
              `suggested_masks[${idx}].adjustments.${sKey}=${String(sVal)} out of bounds [${bounds.min}, ${bounds.max}].`,
            );
          }
        }
      }
    });
  }

  return { valid: errors.length === 0, errors, warnings };
}
