import {
  assertPresetAllowedForUse,
  interpolatePresetSettings,
  type PresetRecord,
} from "./preset-library.js";
import type { ImageStatsSummary } from "./recipe-engine.js";
import {
  recordExplicitHumanFeedback,
  type QualityFloor,
  type StyleProfile,
} from "./style-profile.js";
import {
  ALLOWLISTED_DEVELOP_BOUNDS,
  validateRecipe,
  type StructuredEditRecipe,
} from "./validator.js";

export type ApprovalStatus =
  | "approved"
  | "corrected"
  | "rejected"
  | "awaiting_human_approval";

export interface BeforeAfterComparison {
  luminance_delta: number;
  highlight_clipping_before: number;
  highlight_clipping_after: number;
  shadow_clipping_before: number;
  shadow_clipping_after: number;
  sharpness_before: number;
  sharpness_after: number;
  apparent_noise_spike: boolean;
  skin_tone_within_bounds: boolean;
  horizon_crop_verified: boolean;
  highlight_clipping_exceeded: boolean;
  shadow_clipping_exceeded: boolean;
  passes_quality_check: boolean;
  issues: string[];
}

export interface BridgeDispatcher {
  callTool: (action: string, params: Record<string, unknown>) => Promise<unknown>;
  measureStats: (photoId: string) => Promise<ImageStatsSummary>;
  readDevelopSettings: (photoId: string) => Promise<Record<string, number>>;
}

export interface SafeApplyOptions {
  photoId: string;
  recipe: StructuredEditRecipe;
  selectedPreset?: PresetRecord;
  styleProfile: StyleProfile;
  bridge: BridgeDispatcher;
  readOnly: boolean;
  catalogAllowed: boolean;
  commercialShoot?: boolean;
  maxCorrectionPasses?: number;
  confidenceApprovalThreshold?: number;
  applySuggestedMasks?: boolean;
}

export interface SafeApplyResult {
  source_photo_id: string;
  virtual_copy_id: string;
  before_snapshot_id: string;
  before_snapshot_name: string;
  candidate_snapshot_id: string;
  candidate_snapshot_name: string;
  history_steps: string[];
  preset_applied?: {
    name: string;
    source: string;
    license: string;
    amount: number;
    method: "sdk_apply_preset_100" | "local_scalar_interpolation";
  };
  manual_post_preset_adjustments: Record<string, number>;
  final_applied_adjustments: Record<string, number>;
  correction_passes_run: number;
  before_stats: ImageStatsSummary;
  after_stats: ImageStatsSummary;
  comparison: BeforeAfterComparison;
  approval_status: ApprovalStatus;
  pause_reason?: string;
}

export function compareBeforeAfterPreviews(
  before: ImageStatsSummary,
  after: ImageStatsSummary,
  floor: QualityFloor,
  expectedAngleDeg?: number,
  actualAngleDeg?: number,
): BeforeAfterComparison {
  const issues: string[] = [];
  const highlight_clipping_exceeded = after.highlight_fraction > floor.max_highlight_clipping_fraction;
  const shadow_clipping_exceeded = after.shadow_fraction > floor.max_shadow_clipping_fraction;

  if (highlight_clipping_exceeded) {
    issues.push(
      `Post-edit highlight clipping (${(after.highlight_fraction * 100).toFixed(2)}%) exceeds quality floor (${(floor.max_highlight_clipping_fraction * 100).toFixed(2)}%).`,
    );
  }
  if (shadow_clipping_exceeded) {
    issues.push(
      `Post-edit shadow clipping (${(after.shadow_fraction * 100).toFixed(2)}%) exceeds quality floor (${(floor.max_shadow_clipping_fraction * 100).toFixed(2)}%).`,
    );
  }

  // High-frequency Laplacian variance spike (> 2.35x baseline) signals excessive apparent noise/over-sharpening
  const apparent_noise_spike = before.sharpness > 0 && after.sharpness / before.sharpness > 2.35;
  if (apparent_noise_spike) {
    issues.push(
      `Apparent high-frequency noise/sharpening energy spiked (${before.sharpness.toFixed(1)} -> ${after.sharpness.toFixed(1)}).`,
    );
  }

  const beforeOrange = before.orange_band_saturation ?? 0.45;
  const afterOrange = after.orange_band_saturation ?? beforeOrange;
  const skin_tone_within_bounds = Math.abs(afterOrange - beforeOrange) <= 0.18 && afterOrange <= 0.72;
  if (!skin_tone_within_bounds) {
    issues.push("Skin-tone orange band saturation drifted outside natural complexion bounds.");
  }

  const horizon_crop_verified = expectedAngleDeg === undefined
    || actualAngleDeg === undefined
    || Math.abs(expectedAngleDeg - actualAngleDeg) <= 0.15;
  if (!horizon_crop_verified) {
    issues.push(`CropAngle readback (${String(actualAngleDeg)}) did not match requested ${String(expectedAngleDeg)} deg.`);
  }

  return {
    luminance_delta: Math.round((after.mean_luminance - before.mean_luminance) * 100) / 100,
    highlight_clipping_before: before.highlight_fraction,
    highlight_clipping_after: after.highlight_fraction,
    shadow_clipping_before: before.shadow_fraction,
    shadow_clipping_after: after.shadow_fraction,
    sharpness_before: before.sharpness,
    sharpness_after: after.sharpness,
    apparent_noise_spike,
    skin_tone_within_bounds,
    horizon_crop_verified,
    highlight_clipping_exceeded,
    shadow_clipping_exceeded,
    passes_quality_check: issues.length === 0,
    issues,
  };
}

function clampToBounds(key: string, value: number): number {
  const b = ALLOWLISTED_DEVELOP_BOUNDS[key];
  if (!b) return value;
  const clamped = Math.min(b.max, Math.max(b.min, value));
  const rounded = b.integer ? Math.round(clamped) : Math.round(clamped * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export async function applyRecipeSafelyOnVirtualCopy(opts: SafeApplyOptions): Promise<SafeApplyResult> {
  if (opts.readOnly) {
    throw new Error("Safe apply refused: server is in read-only mode (LIGHTROOM_MCP_READ_ONLY=true).");
  }
  if (!opts.catalogAllowed) {
    throw new Error("Safe apply refused: active catalog is not unlocked in LIGHTROOM_MCP_ALLOWED_CATALOGS.");
  }

  const maxPasses = Math.min(3, Math.max(0, opts.maxCorrectionPasses ?? 2));
  const confidenceThreshold = opts.confidenceApprovalThreshold ?? 0.75;
  const floor = opts.styleProfile.quality_floor;

  // Validate recipe before touching any catalog object
  const baselineMasterSettings = await opts.bridge.readDevelopSettings(opts.photoId);
  const validation = validateRecipe(opts.recipe, {
    currentSettings: baselineMasterSettings,
    shootType: opts.recipe.shoot_type,
    qualityFloor: floor,
  });
  if (!validation.valid) {
    throw new Error(`Local validator rejected recipe before write: ${validation.errors.join("; ")}`);
  }

  // 1. Create Virtual Copy so original/master Develop state is never touched
  const vcResp = (await opts.bridge.callTool("create_virtual_copies", {
    photo_ids: [opts.photoId],
    copy_name: "Zorya AI v1",
  })) as { copies?: Array<{ copy_id?: string | number; id?: string | number }> };
  const rawCopyId = vcResp?.copies?.[0]?.copy_id ?? vcResp?.copies?.[0]?.id;
  if (rawCopyId === undefined || String(rawCopyId).trim() === "") {
    throw new Error("Virtual copy creation did not return a valid virtual copy ID.");
  }
  const virtualCopyId = String(rawCopyId);

  // 2. Capture baseline preview stats & create pre-edit Develop Snapshot
  const beforeStats = await opts.bridge.measureStats(virtualCopyId);
  const beforeSnapResp = (await opts.bridge.callTool("create_develop_snapshot", {
    photo_id: virtualCopyId,
    name: "Zorya Before Edit",
    replace: true,
  })) as { snapshot?: { id?: string; name?: string } };
  const beforeSnapshotId = String(beforeSnapResp?.snapshot?.id ?? "snap-before");
  const beforeSnapshotName = String(beforeSnapResp?.snapshot?.name ?? "Zorya Before Edit");

  const historySteps: string[] = [];
  let presetApplied: SafeApplyResult["preset_applied"];
  let workingSettings: Record<string, number> = { ...baselineMasterSettings };

  // 3. Apply Preset Starting Point (if chosen)
  if (opts.recipe.preset.mode !== "none" && opts.selectedPreset) {
    const preset = opts.selectedPreset;
    assertPresetAllowedForUse(preset, { commercialShoot: opts.commercialShoot ?? true });
    const amount = opts.recipe.preset.selected_amount ?? preset.recommended_amount.default;

    if (amount === 100 && preset.source === "lightroom-installed") {
      await opts.bridge.callTool("apply_develop_preset", {
        photo_ids: [virtualCopyId],
        preset_name: preset.name,
        ...(preset.uuid ? { preset_uuid: preset.uuid } : {}),
        ...(preset.folder ? { preset_folder: preset.folder } : {}),
        dry_run: false,
      });
      historySteps.push("Apply Develop Preset");
      workingSettings = await opts.bridge.readDevelopSettings(virtualCopyId);
      presetApplied = {
        name: preset.name,
        source: preset.source,
        license: preset.license,
        amount: 100,
        method: "sdk_apply_preset_100",
      };
    } else {
      const interpolated = interpolatePresetSettings(workingSettings, preset, amount);
      const stepName = `Zorya Preset: ${preset.name} (${amount}%)`;
      await opts.bridge.callTool("set_develop_settings", {
        photo_id: virtualCopyId,
        settings: interpolated,
        history_name: stepName,
      });
      historySteps.push(stepName);
      workingSettings = { ...workingSettings, ...interpolated };
      presetApplied = {
        name: preset.name,
        source: preset.source,
        license: preset.license,
        amount,
        method: "local_scalar_interpolation",
      };
    }
  }

  // 4. Apply photo-specific post-preset professional adjustments with named History step
  const manualPostPresetAdjustments: Record<string, number> = {};
  for (const [key, val] of Object.entries(opts.recipe.global_adjustments)) {
    manualPostPresetAdjustments[key] = clampToBounds(key, val);
  }
  if (Object.keys(manualPostPresetAdjustments).length > 0) {
    const recipeStepName = `Zorya Recipe Pass 1 (${opts.recipe.shoot_type})`;
    await opts.bridge.callTool("set_develop_settings", {
      photo_id: virtualCopyId,
      settings: manualPostPresetAdjustments,
      history_name: recipeStepName,
    });
    historySteps.push(recipeStepName);
    workingSettings = { ...workingSettings, ...manualPostPresetAdjustments };
  }

  // Optional crop / horizon leveling
  if (opts.recipe.crop_horizon) {
    const ch = opts.recipe.crop_horizon;
    await opts.bridge.callTool("set_crop", {
      photo_id: virtualCopyId,
      left: ch.left ?? 0,
      top: ch.top ?? 0,
      right: ch.right ?? 1,
      bottom: ch.bottom ?? 1,
      angle: ch.angle_degrees ?? 0,
    });
    historySteps.push("Set Crop");
  }

  // Optional SDK-supported masks
  if (opts.applySuggestedMasks && opts.recipe.suggested_masks.length > 0) {
    for (const mask of opts.recipe.suggested_masks) {
      if (mask.mask_type === "subject" || mask.mask_type === "sky" || mask.mask_type === "background") {
        await opts.bridge.callTool("create_mask", {
          photo_id: virtualCopyId,
          type: mask.mask_type,
          adjustments: mask.adjustments,
        });
        historySteps.push(`Create Mask (${mask.mask_type})`);
      }
    }
  }

  // 5. Render post-edit preview & compare Before vs. After with bounded correction passes
  let afterStats = await opts.bridge.measureStats(virtualCopyId);
  const readbackSettings = await opts.bridge.readDevelopSettings(virtualCopyId);
  let comparison = compareBeforeAfterPreviews(
    beforeStats,
    afterStats,
    floor,
    opts.recipe.crop_horizon?.angle_degrees,
    readbackSettings.CropAngle ?? opts.recipe.crop_horizon?.angle_degrees,
  );

  let passesRun = 0;
  const finalApplied = { ...manualPostPresetAdjustments };

  while (!comparison.passes_quality_check && passesRun < maxPasses) {
    const correction: Record<string, number> = {};
    if (comparison.highlight_clipping_exceeded) {
      const curHl = workingSettings.Highlights2012 ?? 0;
      const curExp = workingSettings.Exposure2012 ?? 0;
      correction.Highlights2012 = clampToBounds("Highlights2012", curHl - 20);
      correction.Exposure2012 = clampToBounds("Exposure2012", curExp - 0.2);
    }
    if (comparison.shadow_clipping_exceeded) {
      const curSh = workingSettings.Shadows2012 ?? 0;
      correction.Shadows2012 = clampToBounds("Shadows2012", curSh + 18);
    }
    if (comparison.apparent_noise_spike) {
      const curSmooth = workingSettings.LuminanceSmoothing ?? 0;
      const curSharp = workingSettings.Sharpness ?? 40;
      correction.LuminanceSmoothing = clampToBounds("LuminanceSmoothing", Math.min(floor.max_luminance_smoothing, curSmooth + 15));
      correction.Sharpness = clampToBounds("Sharpness", Math.max(25, curSharp - 10));
    }

    if (Object.keys(correction).length === 0) break;

    passesRun++;
    const passStepName = `Zorya Correction Pass ${passesRun}`;
    await opts.bridge.callTool("set_develop_settings", {
      photo_id: virtualCopyId,
      settings: correction,
      history_name: passStepName,
    });
    historySteps.push(passStepName);
    workingSettings = { ...workingSettings, ...correction };
    Object.assign(finalApplied, correction);

    afterStats = await opts.bridge.measureStats(virtualCopyId);
    comparison = compareBeforeAfterPreviews(
      beforeStats,
      afterStats,
      floor,
      opts.recipe.crop_horizon?.angle_degrees,
      opts.recipe.crop_horizon?.angle_degrees,
    );
  }

  // Create candidate post-edit snapshot
  const candSnapResp = (await opts.bridge.callTool("create_develop_snapshot", {
    photo_id: virtualCopyId,
    name: "Zorya Candidate Result",
    replace: true,
  })) as { snapshot?: { id?: string; name?: string } };
  const candidateSnapshotId = String(candSnapResp?.snapshot?.id ?? "snap-candidate");
  const candidateSnapshotName = String(candSnapResp?.snapshot?.name ?? "Zorya Candidate Result");

  // 6. Pause for human approval whenever confidence drops, multiple preset candidates need review, or quality issues persist
  const pauseReasons: string[] = [];
  if (opts.recipe.confidence < confidenceThreshold) {
    pauseReasons.push(
      `Recipe confidence (${opts.recipe.confidence.toFixed(2)}) is below auto-ready threshold (${confidenceThreshold.toFixed(2)}).`,
    );
  }
  if (opts.recipe.preset.mode === "candidates") {
    // PT-BR: Pausa para revisão humana usando termo neutro de papel profissional.
    // EN-GB: Pauses for human review using a neutral professional role term.
    // AI-CTX: No personal names in source; photographer always approves, edits, or rejects.
    pauseReasons.push("Multiple candidate presets were shortlisted for the photographer to choose from.");
  }
  if (!comparison.passes_quality_check) {
    pauseReasons.push(...comparison.issues);
  }

  return {
    source_photo_id: opts.photoId,
    virtual_copy_id: virtualCopyId,
    before_snapshot_id: beforeSnapshotId,
    before_snapshot_name: beforeSnapshotName,
    candidate_snapshot_id: candidateSnapshotId,
    candidate_snapshot_name: candidateSnapshotName,
    history_steps: historySteps,
    ...(presetApplied ? { preset_applied: presetApplied } : {}),
    manual_post_preset_adjustments: finalApplied,
    final_applied_adjustments: workingSettings,
    correction_passes_run: passesRun,
    before_stats: beforeStats,
    after_stats: afterStats,
    comparison,
    approval_status: "awaiting_human_approval",
    ...(pauseReasons.length > 0
      ? { pause_reason: pauseReasons.join(" ") }
      : { pause_reason: "Ready for the photographer's final approve / correct / reject sign-off." }),
  };
}

export async function resolveHumanEditApproval(opts: {
  applied: SafeApplyResult;
  recipe: StructuredEditRecipe;
  decision: "approve" | "correct" | "reject";
  sliderCorrections?: Record<string, number>;
  correctedPresetAmount?: number;
  notes?: string;
  styleProfile: StyleProfile;
  bridge: BridgeDispatcher;
}): Promise<{ status: ApprovalStatus; updatedProfile: StyleProfile; rolledBack: boolean }> {
  let rolledBack = false;

  if (opts.decision === "reject") {
    await opts.bridge.callTool("apply_develop_snapshot", {
      photo_id: opts.applied.virtual_copy_id,
      snapshot_id: opts.applied.before_snapshot_id,
    });
    rolledBack = true;
  } else if (opts.decision === "correct" && opts.sliderCorrections && Object.keys(opts.sliderCorrections).length > 0) {
    const safeCorrections: Record<string, number> = {};
    for (const [key, val] of Object.entries(opts.sliderCorrections)) {
      if (!(key in ALLOWLISTED_DEVELOP_BOUNDS)) {
        throw new Error(`Unsupported correction slider "${key}".`);
      }
      safeCorrections[key] = clampToBounds(key, val);
    }
    await opts.bridge.callTool("set_develop_settings", {
      photo_id: opts.applied.virtual_copy_id,
      settings: safeCorrections,
      history_name: "Zorya Human Correction",
    });
    await opts.bridge.callTool("create_develop_snapshot", {
      photo_id: opts.applied.virtual_copy_id,
      name: "Zorya Approved",
      replace: true,
    });
  } else if (opts.decision === "approve") {
    await opts.bridge.callTool("create_develop_snapshot", {
      photo_id: opts.applied.virtual_copy_id,
      name: "Zorya Approved",
      replace: true,
    });
  }

  const updatedProfile = recordExplicitHumanFeedback(opts.styleProfile, {
    shootType: opts.recipe.shoot_type,
    decision: opts.decision,
    explicitHumanConfirmation: true,
    presetName: opts.applied.preset_applied?.name,
    presetAmount: opts.correctedPresetAmount ?? opts.applied.preset_applied?.amount,
    sliderCorrections: opts.sliderCorrections,
    notes: opts.notes,
  });

  const status: ApprovalStatus = opts.decision === "approve"
    ? "approved"
    : opts.decision === "correct" ? "corrected" : "rejected";

  return { status, updatedProfile, rolledBack };
}
