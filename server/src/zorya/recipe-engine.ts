import { assertPresetAllowedForUse, type PresetRecord } from "./preset-library.js";
import { stripSensitiveExif, type EssentialExif } from "./privacy.js";
import type { ShootTypeKey, StyleProfile } from "./style-profile.js";
import {
  validateRecipe,
  type RecipeExplanationItem,
  type RecipeMaskSuggestion,
  type RecipePresetChoice,
  type StructuredEditRecipe,
} from "./validator.js";
import type { ModelRouter, PerBatchCloudAuthorization } from "./model-router.js";

export interface ImageStatsSummary {
  width: number;
  height: number;
  mean_luminance: number;
  shadow_fraction: number;
  highlight_fraction: number;
  sharpness: number;
  histogram?: number[];
  orange_band_saturation?: number;
  horizon_tilt_estimate_deg?: number;
}

export interface RecipeInput {
  photoId: string;
  batchId?: string;
  shootType: ShootTypeKey;
  commercialShoot?: boolean;
  sceneNotes?: string;
  stats: ImageStatsSummary;
  rawExif?: Record<string, unknown>;
  currentSettings?: Record<string, number>;
  availablePresets?: ReadonlyArray<PresetRecord>;
  anchorPresetLock?: { preset: PresetRecord; amount: number } | null;
  preferPresetCandidateList?: boolean;
  styleProfile: StyleProfile;
  router?: ModelRouter;
  previewForVision?: { base64Jpeg: string; width: number; height: number };
  batchAuthorization?: PerBatchCloudAuthorization;
}

export const PROFESSIONAL_RUBRIC_CRITERIA: ReadonlyArray<{ id: string; criterion: string }> = [
  { id: "exposure", criterion: "Balanced midtone luminance with protected highlight roll-off and open shadows." },
  { id: "white_balance", criterion: "Neutralize accidental casts while preserving intentional golden-hour or ambient mood." },
  { id: "natural_skin_tones", criterion: "Keep red/orange skin hues natural, avoid oversaturation, and never blur skin plastically." },
  { id: "local_contrast", criterion: "Restrained Texture/Clarity/Dehaze appropriate to subject matter without halos." },
  { id: "color_harmony", criterion: "Cohesive Vibrance/Saturation and gentle HSL separation without gamut clipping." },
  { id: "sharpening", criterion: "Subject-focused sharpening paired with edge masking to keep sky and skin clean." },
  { id: "noise_control", criterion: "ISO-proportional luminance and color noise smoothing preserving fine detail." },
  { id: "crop_composition", criterion: "Conservative framing suggestions only when edge distractions or headroom call for it." },
  { id: "horizon_leveling", criterion: "Subtle straightening within safe bounds when horizon or verticals tilt." },
  { id: "scene_reading", criterion: "Explicit reading of light quality, dynamic range, and shoot context." },
  { id: "batch_consistency", criterion: "Anchor-first preset, exposure, and WB alignment adapted per individual frame." },
];

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function round2(val: number): number {
  const r = Math.round(val * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function scorePresetForScene(
  preset: PresetRecord,
  shootType: ShootTypeKey,
  styleProfile: StyleProfile,
  commercialShoot: boolean,
): { eligible: boolean; score: number; reason: string } {
  try {
    assertPresetAllowedForUse(preset, { commercialShoot });
  } catch {
    return { eligible: false, score: -1, reason: "Excluded by commercial-use or license policy." };
  }

  const prefs = styleProfile.shoot_types[shootType];
  if (prefs.rejected_presets.includes(preset.name)) {
    // PT-BR: Mensagem neutra sem nome pessoal real no código-fonte.
    // EN-GB: Neutral role-based message without personal names in source code.
    // AI-CTX: Reflects explicit per-shoot-type preset rejection from the local style profile.
    return { eligible: false, score: -1, reason: "Previously rejected by the photographer for this shoot type." };
  }

  const isPortraitLike = shootType === "portrait" || shootType === "wedding_event";
  if (isPortraitLike && preset.skin_tone_risk === "high") {
    return { eligible: false, score: -1, reason: "Excluded due to high skin-tone distortion risk on portraits." };
  }
  if (shootType !== "black_and_white" && preset.intended_scene.includes("black_and_white") && preset.intended_scene.length === 1) {
    return { eligible: false, score: -1, reason: "Monochrome-only preset excluded for color shoot." };
  }

  let score = 0;
  const reasons: string[] = [];

  if (preset.intended_scene.includes(shootType)) {
    score += 40;
    reasons.push(`designed for ${prefs.label.toLowerCase()}`);
  }
  if (preset.source === "lightroom-installed") {
    score += 15;
    reasons.push("already installed in Lightroom Classic");
  }
  const prefIdx = prefs.preferred_presets.indexOf(preset.name);
  if (prefIdx >= 0) {
    score += Math.max(8, 22 - prefIdx * 5);
    reasons.push("matches style profile preference");
  }
  if (isPortraitLike && preset.skin_tone_risk === "low") {
    score += 18;
    reasons.push("low skin-tone risk");
  }
  if (preset.color_risk === "low") {
    score += 8;
    reasons.push("controlled color shifts");
  }

  return {
    eligible: score > 0,
    score,
    reason: reasons.length > 0 ? reasons.join(", ") : "compatible tonal starting point",
  };
}

function choosePresetStartingPoint(input: RecipeInput): {
  choice: RecipePresetChoice;
  selectedRecord?: PresetRecord;
} {
  const commercialShoot = input.commercialShoot ?? true;
  const shootPrefs = input.styleProfile.shoot_types[input.shootType];

  if (input.anchorPresetLock !== undefined) {
    if (input.anchorPresetLock === null) {
      return {
        choice: {
          mode: "none",
          reason: "Scene group anchor uses a clean neutral Develop baseline without a preset for batch consistency.",
        },
      };
    }
    assertPresetAllowedForUse(input.anchorPresetLock.preset, { commercialShoot });
    return {
      selectedRecord: input.anchorPresetLock.preset,
      choice: {
        mode: "single",
        selected_preset_id: input.anchorPresetLock.preset.id,
        selected_preset_name: input.anchorPresetLock.preset.name,
        selected_amount: input.anchorPresetLock.amount,
        reason: `Locked to scene-group anchor preset "${input.anchorPresetLock.preset.name}" at ${input.anchorPresetLock.amount}% so every frame in this lighting setup shares a cohesive color foundation before individual photo corrections.`,
      },
    };
  }

  const presets = input.availablePresets ?? [];
  if (presets.length === 0) {
    return {
      choice: {
        mode: "none",
        reason: "No eligible presets were supplied; building recipe directly from the neutral camera profile and professional rubric.",
      },
    };
  }

  const scored = presets
    .map((preset) => ({
      preset,
      ...scorePresetForScene(preset, input.shootType, input.styleProfile, commercialShoot),
    }))
    .filter((entry) => entry.eligible)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    return {
      choice: {
        mode: "none",
        reason: "Available presets carry elevated skin-tone or color risk for this scene, so skipping a preset protects natural color fidelity.",
      },
    };
  }

  const computeRecommendedAmount = (p: PresetRecord): number => {
    const low = Math.max(p.recommended_amount.min, shootPrefs.preferred_preset_amount.min);
    const high = Math.min(p.recommended_amount.max, shootPrefs.preferred_preset_amount.max);
    const target = Math.round((p.recommended_amount.default + shootPrefs.preferred_preset_amount.default) / 2);
    return low <= high ? clamp(target, low, high) : clamp(p.recommended_amount.default, p.recommended_amount.min, p.recommended_amount.max);
  };

  if (input.preferPresetCandidateList && scored.length > 1) {
    const topCandidates = scored.slice(0, 3).map((c) => ({
      preset_id: c.preset.id,
      preset_name: c.preset.name,
      recommended_amount: computeRecommendedAmount(c.preset),
      reason: `${c.preset.name} (${c.preset.source}): ${c.reason}; contrast=${c.preset.contrast}, grain=${c.preset.grain}.`,
    }));
    return {
      selectedRecord: scored[0].preset,
      choice: {
        mode: "candidates",
        selected_preset_id: scored[0].preset.id,
        selected_preset_name: scored[0].preset.name,
        selected_amount: topCandidates[0].recommended_amount,
        candidates: topCandidates,
        reason: `Shortlisted ${topCandidates.length} low-risk starting-point presets for ${shootPrefs.label.toLowerCase()}, leading with "${scored[0].preset.name}" (${scored[0].reason}).`,
      },
    };
  }

  const best = scored[0];
  const amount = computeRecommendedAmount(best.preset);
  return {
    selectedRecord: best.preset,
    choice: {
      mode: "single",
      selected_preset_id: best.preset.id,
      selected_preset_name: best.preset.name,
      selected_amount: amount,
      reason: `Selected "${best.preset.name}" at ${amount}% as a subtle starting point (${best.reason}), leaving headroom for photo-specific exposure, white balance, and skin-tone refinement.`,
    },
  };
}

export async function generateStructuredRecipe(input: RecipeInput): Promise<{
  recipe: StructuredEditRecipe;
  selectedPreset?: PresetRecord;
  sanitizedExif: EssentialExif;
}> {
  const sanitizedExif = stripSensitiveExif(input.rawExif);
  const current = input.currentSettings ?? {};
  const floor = input.styleProfile.quality_floor;
  const shootPrefs = input.styleProfile.shoot_types[input.shootType];
  const isPortraitLike = input.shootType === "portrait" || input.shootType === "wedding_event";
  const isRaw = sanitizedExif.is_raw ?? true;

  // Stage 1: Preset selection
  const { choice: presetChoice, selectedRecord } = choosePresetStartingPoint(input);
  const decisions: RecipeExplanationItem[] = [
    {
      step: "preset_starting_point",
      what: presetChoice.mode === "none"
        ? "Use no preset"
        : `Start with preset "${presetChoice.selected_preset_name}" at ${presetChoice.selected_amount}%`,
      why: presetChoice.reason,
    },
  ];

  // Stage 2: Photo-specific professional Develop adjustments (layered cleanly after/with preset)
  const adj: Record<string, number> = {};
  const [minLum, maxLum] = shootPrefs.target_luminance_range;
  const targetMidLum = (minLum + maxLum) / 2;
  const lumError = targetMidLum - input.stats.mean_luminance;

  // 1. Exposure & Highlight/Shadow protection
  const baseExp = current.Exposure2012 ?? 0;
  if (Math.abs(lumError) > 6) {
    let rawExpDelta = clamp(lumError / 52, -1.2, 1.2);
    if (input.stats.highlight_fraction > floor.max_highlight_clipping_fraction && rawExpDelta > 0) {
      rawExpDelta = Math.min(rawExpDelta, 0.25);
    }
    const nextExp = round2(clamp(baseExp + rawExpDelta, shootPrefs.exposure_bounds[0], shootPrefs.exposure_bounds[1]));
    if (Math.abs(nextExp - baseExp) >= 0.05) {
      adj.Exposure2012 = nextExp;
      decisions.push({
        step: "exposure",
        what: `Adjust Exposure2012 from ${baseExp.toFixed(2)} to ${nextExp > 0 ? "+" : ""}${nextExp.toFixed(2)} EV`,
        why: lumError > 0
          ? `Midtones read slightly dark (mean luminance ${input.stats.mean_luminance.toFixed(1)} vs ${targetMidLum.toFixed(0)} target), lifting exposure while watching highlight headroom.`
          : `Overall frame reads bright (mean luminance ${input.stats.mean_luminance.toFixed(1)}), pulling exposure back gently to preserve highlight texture.`,
      });
    }
  }

  if (input.stats.highlight_fraction > 0.008) {
    const hl = Math.round(clamp(-25 - input.stats.highlight_fraction * 900, shootPrefs.highlights_bounds[0], -15));
    adj.Highlights2012 = hl;
    decisions.push({
      step: "highlights",
      what: `Recover Highlights2012 to ${hl}`,
      why: `Detected ${(input.stats.highlight_fraction * 100).toFixed(2)}% near-clipped highlights; recovering smooth highlight roll-off in bright fabric, sky, or skin speculars.`,
    });
  }

  if (input.stats.shadow_fraction > 0.015 || input.stats.mean_luminance < minLum) {
    const sh = Math.round(clamp(18 + input.stats.shadow_fraction * 500, 12, shootPrefs.shadows_bounds[1]));
    adj.Shadows2012 = sh;
    decisions.push({
      step: "shadows",
      what: `Open Shadows2012 to +${sh}`,
      why: "Lifts detail in dark shadow regions while keeping true black anchor points so the image never looks washed out.",
    });
  }

  // 2. White Balance
  const captureHour = sanitizedExif.capture_hour;
  if (captureHour !== undefined && (captureHour >= 17 && captureHour <= 19)) {
    if (isRaw && current.Temperature !== undefined) {
      const targetTemp = Math.round(clamp(current.Temperature + 150, 4800, 6400));
      if (targetTemp !== current.Temperature) {
        adj.Temperature = targetTemp;
        decisions.push({
          step: "white_balance",
          what: `Refine White Balance Temperature to ${targetTemp}K`,
          why: "Preserves golden-hour warmth without letting skin tones drift overly orange.",
        });
      }
    } else if (!isRaw) {
      adj.IncrementalTemperature = 4;
      decisions.push({
        step: "white_balance",
        what: "Nudge IncrementalTemperature to +4",
        why: "Maintains gentle golden-hour warmth on rendered file without skewing neutral highlights.",
      });
    }
  } else if (isRaw && current.Temperature !== undefined && (current.Temperature < 3400 || current.Temperature > 7800)) {
    const correctedTemp = current.Temperature < 3400 ? current.Temperature + 350 : current.Temperature - 450;
    adj.Temperature = Math.round(correctedTemp);
    decisions.push({
      step: "white_balance",
      what: `Balance extreme Temperature from ${current.Temperature}K toward ${adj.Temperature}K`,
      why: "Softens heavy artificial or deep-shade color cast while retaining the authentic ambience of the room/scene.",
    });
  }

  // 3. Natural Skin Tones & Color Harmony
  if (input.shootType === "black_and_white") {
    adj.Saturation = -100;
    adj.Contrast2012 = Math.round(clamp((current.Contrast2012 ?? 0) + 16, shootPrefs.contrast_bounds[0], shootPrefs.contrast_bounds[1]));
    decisions.push({
      step: "monochrome_tonality",
      what: `Set monochrome Saturation (-100) and Contrast2012 (+${adj.Contrast2012})`,
      why: "Establishes clean silver-gelatin tonal separation with crisp midtone depth.",
    });
  } else if (isPortraitLike) {
    const orangeSat = input.stats.orange_band_saturation ?? 0;
    const baseOrangeSat = current.SaturationAdjustmentOrange ?? 0;
    if (orangeSat > 0.58) {
      adj.SaturationAdjustmentOrange = Math.round(clamp(baseOrangeSat - 6, -16, 8));
      adj.LuminanceAdjustmentOrange = Math.round(clamp((current.LuminanceAdjustmentOrange ?? 0) + 5, -10, 14));
      decisions.push({
        step: "natural_skin_tones",
        what: `Calm SaturationAdjustmentOrange (${adj.SaturationAdjustmentOrange}) and lift LuminanceAdjustmentOrange (+${adj.LuminanceAdjustmentOrange})`,
        why: "Prevents warm lighting or film-preset contrast from making skin appear overly red/orange, keeping complexion clean and natural.",
      });
    } else {
      adj.Vibrance = Math.round(clamp((current.Vibrance ?? 0) + 6, shootPrefs.vibrance_bounds[0], shootPrefs.vibrance_bounds[1]));
      decisions.push({
        step: "color_harmony",
        what: `Add subtle Vibrance (${adj.Vibrance >= 0 ? "+" : ""}${adj.Vibrance})`,
        why: "Enriches muted background colors while Lightroom's Vibrance roll-off naturally protects skin tones from oversaturation.",
      });
    }
  } else {
    adj.Vibrance = Math.round(clamp((current.Vibrance ?? 0) + 10, shootPrefs.vibrance_bounds[0], shootPrefs.vibrance_bounds[1]));
    adj.Clarity2012 = Math.round(clamp((current.Clarity2012 ?? 0) + 8, shootPrefs.clarity_bounds[0], shootPrefs.clarity_bounds[1]));
    decisions.push({
      step: "color_and_local_contrast",
      what: `Set Vibrance (+${adj.Vibrance}) and Clarity2012 (+${adj.Clarity2012})`,
      why: "Adds crisp midtone micro-contrast and clean color separation suited to non-portrait scene structure.",
    });
  }

  // 4. ISO-Aware Noise Control & Subject-Safe Sharpening
  const iso = sanitizedExif.iso ?? 200;
  if (iso >= 1600) {
    const lumNoise = Math.round(clamp(14 + Math.log2(iso / 800) * 11, 15, floor.max_luminance_smoothing));
    adj.LuminanceSmoothing = lumNoise;
    adj.ColorNoiseReduction = 30;
    decisions.push({
      step: "noise_control",
      what: `Set LuminanceSmoothing (${lumNoise}) and ColorNoiseReduction (30) for ISO ${iso}`,
      why: `Tames high-ISO luminance grain and chroma speckle at ISO ${iso} without smearing fine hair, eyelashes, or fabric weave.`,
    });
  }

  const targetSharpness = isPortraitLike ? 42 : 48;
  const targetMasking = isPortraitLike ? Math.max(45, floor.min_portrait_sharpen_edge_masking) : 30;
  adj.Sharpness = Math.min(targetSharpness, floor.max_sharpening);
  adj.SharpenEdgeMasking = targetMasking;
  decisions.push({
    step: "sharpening",
    what: `Set Sharpness (${adj.Sharpness}) with SharpenEdgeMasking (${adj.SharpenEdgeMasking})`,
    why: isPortraitLike
      ? "Focuses crispness on eyes, lashes, and garment edges while masking out smooth skin pores and background bokeh."
      : "Sharpens structural edges cleanly without amplifying sky or shadow grain.",
  });

  // 5. Optional Horizon Leveling (only when estimated tilt warrants it)
  let cropHorizon: StructuredEditRecipe["crop_horizon"];
  const tilt = input.stats.horizon_tilt_estimate_deg ?? 0;
  if (Math.abs(tilt) >= 0.35 && Math.abs(tilt) <= floor.max_crop_angle_degrees) {
    const angle = round2(-tilt);
    cropHorizon = {
      angle_degrees: angle,
      reason: `Straightens subtle ${tilt.toFixed(2)} deg horizon/vertical tilt so the frame feels grounded and intentional.`,
    };
    decisions.push({
      step: "horizon_leveling",
      what: `Level CropAngle by ${angle > 0 ? "+" : ""}${angle} deg`,
      why: cropHorizon.reason,
    });
  }

  // 6. SDK-Supported Mask Suggestions
  const suggestedMasks: RecipeMaskSuggestion[] = [];
  if (isPortraitLike) {
    suggestedMasks.push({
      mask_type: "subject",
      adjustments: { exposure: 0.15, shadows: 8, sharpness: 8 },
      reason: "Gently separates the subject from the background with a subtle +0.15 EV lift using Lightroom's native AI Subject mask.",
    });
  } else if (input.shootType === "landscape_travel" && input.stats.highlight_fraction > 0.005) {
    suggestedMasks.push({
      mask_type: "sky",
      adjustments: { exposure: -0.25, highlights: -25, dehaze: 8 },
      reason: "Restores cloud depth and upper-sky tonal gradient using Lightroom's native AI Sky mask.",
    });
  }

  // Confidence calculation: lowers below human-pause threshold (0.75) on severe clipping or extreme ISO/WB
  let confidence = 0.88;
  if (input.stats.highlight_fraction > 0.04 || input.stats.shadow_fraction > 0.08) confidence -= 0.18;
  if (iso >= 6400) confidence -= 0.08;
  if (presetChoice.mode === "candidates") confidence = Math.min(confidence, 0.74);
  confidence = round2(clamp(confidence, 0.35, 0.98));

  let plainExplanation =
    `Evaluated as ${shootPrefs.label} (ISO ${iso}, mean luminance ${input.stats.mean_luminance.toFixed(1)}). ` +
    `${decisions.map((d) => `${d.what}: ${d.why}`).join(" ")}`;

  // Optional router refinement (explanation polishing or vision check) if caller provided a configured router with AI gate enabled
  // PT-BR: Só consulta o roteador de IA quando o portão explícito está ativado.
  // EN-GB: Only invokes the AI router when the explicit AI gate is enabled.
  // AI-CTX: Keeps deterministic local rubric as the zero-AI default.
  if (input.router && input.batchId && input.router.isAiEnabled()) {
    try {
      const routed = await input.router.dispatch({
        task: input.previewForVision ? "vision_analysis" : "plain_explanation",
        batchId: input.batchId,
        prompt:
          `Summarize this professional Lightroom Classic editing recipe in 2 concise, plain-language sentences for the photographer to approve, correct, or reject. ` +
          `Never suggest generative fill or face/body alteration.\nDraft: ${plainExplanation}`,
        ...(input.previewForVision ? { preview: input.previewForVision } : {}),
        rawExif: input.rawExif,
        ...(input.batchAuthorization ? { batchAuthorization: input.batchAuthorization } : {}),
      });
      if (routed.text.trim().length >= 20) {
        plainExplanation = routed.text.trim();
      }
    } catch {
      // Keep deterministic local plain-language explanation if local Ollama daemon isn't running
    }
  }

  const recipe: StructuredEditRecipe = {
    schema_version: "1.0.0",
    shoot_type: input.shootType,
    scene_summary: `${shootPrefs.label}${input.sceneNotes ? ` — ${input.sceneNotes}` : ""} (ISO ${iso})`,
    plain_explanation: plainExplanation,
    decisions,
    confidence,
    preset: presetChoice,
    global_adjustments: adj,
    ...(cropHorizon ? { crop_horizon: cropHorizon } : {}),
    suggested_masks: suggestedMasks,
    forbidden_to_touch: [
      "generative_fill",
      "face_swap",
      "person_removal",
      "facial_structure_and_body_proportions",
      "original_master_file_pixels",
    ],
  };

  const validation = validateRecipe(recipe, {
    currentSettings: current,
    shootType: input.shootType,
    qualityFloor: floor,
  });
  if (!validation.valid) {
    throw new Error(`Generated recipe failed local validator: ${validation.errors.join("; ")}`);
  }

  return {
    recipe,
    ...(selectedRecord ? { selectedPreset: selectedRecord } : {}),
    sanitizedExif,
  };
}
