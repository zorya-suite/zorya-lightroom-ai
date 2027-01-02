import {
  AI_GATE_ENV,
  AI_PAID_COST_ENV,
  AiCostNotAuthorizedError,
  AiGateDisabledError,
  parseAiGate,
  parsePaidAiGate,
  type ModelAuditEntry,
  type ModelRouter,
  type PerBatchCloudAuthorization,
} from "./model-router.js";
import type { PresetRecord } from "./preset-library.js";
import { redactFilePath, redactSensitiveText, stripSensitiveExif } from "./privacy.js";
import { generateStructuredRecipe, type ImageStatsSummary } from "./recipe-engine.js";
import { buildProposedXmpSidecar } from "./roundtrip.js";
import {
  applyRecipeSafelyOnVirtualCopy,
  type ApprovalStatus,
  type BridgeDispatcher,
  type SafeApplyResult,
} from "./safe-apply.js";
import type { ShootTypeKey, StyleProfile } from "./style-profile.js";
import { validateRecipe, type StructuredEditRecipe, type ValidationResult } from "./validator.js";

export interface BatchPhotoCandidate {
  photo_id: string;
  shoot_type: ShootTypeKey;
  scene_label?: string;
  stats: ImageStatsSummary;
  raw_exif?: Record<string, unknown>;
  current_settings?: Record<string, number>;
}

export interface SceneGroup {
  group_id: string;
  scene_label: string;
  shoot_type: ShootTypeKey;
  lighting_bucket: "daylight_low_iso" | "mixed_mid_iso" | "low_light_high_iso";
  wb_bucket: "warm" | "neutral" | "cool";
  anchor_photo_id: string;
  photos: BatchPhotoCandidate[];
}

export interface BatchPhotoReportEntry {
  photo_id: string;
  is_anchor: boolean;
  virtual_copy_id?: string;
  approval_status: ApprovalStatus;
  confidence: number;
  validation_passed?: boolean;
  plain_rationale: string;
  preset: {
    name: string;
    source: string;
    license: string;
    amount: number;
  } | null;
  manual_corrections_after_preset: Record<string, number>;
  history_steps: string[];
  before_after_summary: {
    mean_luminance_before: number;
    mean_luminance_after: number;
    luminance_delta: number;
    highlight_clipping_before: number;
    highlight_clipping_after: number;
    shadow_clipping_before: number;
    shadow_clipping_after: number;
    passes_quality_check: boolean;
  };
}

export interface BatchConsolidatedSummary {
  total_scene_groups: number;
  total_photos: number;
  anchor_count: number;
  validated_count: number;
  rejected_count: number;
  awaiting_human_approval_count: number;
  quality_check_passed_count: number;
  quality_check_needs_review_count: number;
  presets_used: Record<string, number>;
}

export interface BatchReportDocument {
  schema_version: "1.0.0";
  batch_id: string;
  generated_at: string;
  path_mode?: "path_a_local_roundtrip" | "path_b_classic_bridge";
  ai_enabled?: boolean;
  paid_ai_allowed?: boolean;
  read_only?: boolean;
  dry_run?: boolean;
  privacy_mode: "local_only" | "cloud_downscaled_authorized";
  catalog_display: string;
  total_photos: number;
  consolidated_summary?: BatchConsolidatedSummary;
  scene_groups: Array<{
    group_id: string;
    scene_label?: string;
    shoot_type: ShootTypeKey;
    lighting_bucket: string;
    wb_bucket: string;
    anchor_photo_id: string;
    anchor_preset: {
      name: string;
      source: string;
      license: string;
      amount: number;
      rationale: string;
    } | null;
    photos: BatchPhotoReportEntry[];
  }>;
  model_audit_trail: Array<{
    timestamp: string;
    provider: string;
    model: string;
    task: string;
    local: boolean;
    total_tokens: number;
  }>;
  quota_usage_summary: {
    total_calls: number;
    local_calls: number;
    cloud_calls: number;
    total_tokens: number;
  };
}

function classifyLightingBucket(iso?: number): SceneGroup["lighting_bucket"] {
  const v = iso ?? 200;
  if (v <= 640) return "daylight_low_iso";
  if (v <= 2000) return "mixed_mid_iso";
  return "low_light_high_iso";
}

function classifyWbBucket(settings?: Record<string, number>): SceneGroup["wb_bucket"] {
  const temp = settings?.Temperature ?? 5400;
  if (temp < 4400) return "cool";
  if (temp > 6200) return "warm";
  return "neutral";
}

function anchorQualityScore(p: BatchPhotoCandidate): number {
  const clipPenalty = (p.stats.highlight_fraction + p.stats.shadow_fraction) * 1000;
  const exposureCenterPenalty = Math.abs(125 - p.stats.mean_luminance) * 0.4;
  return p.stats.sharpness - clipPenalty - exposureCenterPenalty;
}

function normalizeSceneTag(raw?: string): string {
  const normalized = (raw ?? "default").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  return normalized || "default";
}

function computeConsolidatedSummary(
  sceneGroups: BatchReportDocument["scene_groups"],
): BatchConsolidatedSummary {
  let totalPhotos = 0;
  let anchorCount = 0;
  let validatedCount = 0;
  let rejectedCount = 0;
  let awaitingHumanApprovalCount = 0;
  let qualityPassedCount = 0;
  let qualityNeedsReviewCount = 0;
  const presetsUsed: Record<string, number> = {};

  for (const group of sceneGroups) {
    for (const photo of group.photos) {
      totalPhotos++;
      if (photo.is_anchor) anchorCount++;
      if (photo.validation_passed === false) {
        rejectedCount++;
      } else {
        validatedCount++;
      }
      if (photo.approval_status === "awaiting_human_approval") {
        awaitingHumanApprovalCount++;
      }
      if (photo.before_after_summary.passes_quality_check) {
        qualityPassedCount++;
      } else {
        qualityNeedsReviewCount++;
      }
      const presetKey = photo.preset ? photo.preset.name : "none";
      presetsUsed[presetKey] = (presetsUsed[presetKey] ?? 0) + 1;
    }
  }

  return {
    total_scene_groups: sceneGroups.length,
    total_photos: totalPhotos,
    anchor_count: anchorCount,
    validated_count: validatedCount,
    rejected_count: rejectedCount,
    awaiting_human_approval_count: awaitingHumanApprovalCount,
    quality_check_passed_count: qualityPassedCount,
    quality_check_needs_review_count: qualityNeedsReviewCount,
    presets_used: presetsUsed,
  };
}

export function groupPhotosByScene(photos: ReadonlyArray<BatchPhotoCandidate>): SceneGroup[] {
  const buckets = new Map<string, { sceneLabel: string; list: BatchPhotoCandidate[] }>();
  for (const photo of photos) {
    const exif = stripSensitiveExif(photo.raw_exif);
    const lighting = classifyLightingBucket(exif.iso);
    const wb = classifyWbBucket(photo.current_settings);
    const sceneTag = normalizeSceneTag(photo.scene_label);
    const key = `${photo.shoot_type}__${sceneTag}__${lighting}__${wb}`;
    const existing = buckets.get(key) ?? { sceneLabel: sceneTag, list: [] };
    existing.list.push(photo);
    buckets.set(key, existing);
  }

  const groups: SceneGroup[] = [];
  let index = 1;
  for (const [, bucket] of buckets.entries()) {
    const { sceneLabel, list } = bucket;
    const first = list[0];
    const exif = stripSensitiveExif(first.raw_exif);
    const sortedForAnchor = [...list].sort((a, b) => anchorQualityScore(b) - anchorQualityScore(a));
    const anchor = sortedForAnchor[0];
    // Order anchor photo first, followed by remaining frames in original sequence
    const ordered = [anchor, ...list.filter((p) => p.photo_id !== anchor.photo_id)];
    groups.push({
      group_id: `scene-${index++}`,
      scene_label: sceneLabel,
      shoot_type: first.shoot_type,
      lighting_bucket: classifyLightingBucket(exif.iso),
      wb_bucket: classifyWbBucket(first.current_settings),
      anchor_photo_id: anchor.photo_id,
      photos: ordered,
    });
  }
  return groups;
}

export async function runSceneConsistentBatch(opts: {
  batchId: string;
  catalogPath: string;
  photos: ReadonlyArray<BatchPhotoCandidate>;
  availablePresets: ReadonlyArray<PresetRecord>;
  styleProfile: StyleProfile;
  bridge?: BridgeDispatcher;
  readOnly?: boolean;
  catalogAllowed?: boolean;
  commercialShoot?: boolean;
  router?: ModelRouter;
  batchAuthorization?: PerBatchCloudAuthorization;
}): Promise<{
  report: BatchReportDocument;
  recipesByPhotoId: Map<string, StructuredEditRecipe>;
  appliedByPhotoId: Map<string, SafeApplyResult>;
}> {
  const groups = groupPhotosByScene(opts.photos);
  const recipesByPhotoId = new Map<string, StructuredEditRecipe>();
  const appliedByPhotoId = new Map<string, SafeApplyResult>();
  const reportGroups: BatchReportDocument["scene_groups"] = [];

  for (const group of groups) {
    const anchor = group.photos[0];
    const anchorGen = await generateStructuredRecipe({
      photoId: anchor.photo_id,
      batchId: opts.batchId,
      shootType: anchor.shoot_type,
      commercialShoot: opts.commercialShoot,
      sceneNotes: anchor.scene_label,
      stats: anchor.stats,
      rawExif: anchor.raw_exif,
      currentSettings: anchor.current_settings,
      availablePresets: opts.availablePresets,
      styleProfile: opts.styleProfile,
      router: opts.router,
      batchAuthorization: opts.batchAuthorization,
    });
    recipesByPhotoId.set(anchor.photo_id, anchorGen.recipe);

    const anchorLock = anchorGen.selectedPreset && anchorGen.recipe.preset.mode !== "none"
      ? {
          preset: anchorGen.selectedPreset,
          amount: anchorGen.recipe.preset.selected_amount ?? anchorGen.selectedPreset.recommended_amount.default,
        }
      : null;

    const photoEntries: BatchPhotoReportEntry[] = [];

    for (const photo of group.photos) {
      const isAnchor = photo.photo_id === anchor.photo_id;
      const generated = isAnchor
        ? anchorGen
        : await generateStructuredRecipe({
            photoId: photo.photo_id,
            batchId: opts.batchId,
            shootType: photo.shoot_type,
            commercialShoot: opts.commercialShoot,
            sceneNotes: photo.scene_label,
            stats: photo.stats,
            rawExif: photo.raw_exif,
            currentSettings: photo.current_settings,
            availablePresets: opts.availablePresets,
            anchorPresetLock: anchorLock,
            styleProfile: opts.styleProfile,
            router: opts.router,
            batchAuthorization: opts.batchAuthorization,
          });

      recipesByPhotoId.set(photo.photo_id, generated.recipe);

      let applied: SafeApplyResult | undefined;
      if (opts.bridge && opts.readOnly === false && opts.catalogAllowed === true) {
        applied = await applyRecipeSafelyOnVirtualCopy({
          photoId: photo.photo_id,
          recipe: generated.recipe,
          selectedPreset: generated.selectedPreset,
          styleProfile: opts.styleProfile,
          bridge: opts.bridge,
          readOnly: false,
          catalogAllowed: true,
          commercialShoot: opts.commercialShoot,
        });
        appliedByPhotoId.set(photo.photo_id, applied);
      }

      const presetMeta = generated.selectedPreset && generated.recipe.preset.mode !== "none"
        ? {
            name: generated.selectedPreset.name,
            source: generated.selectedPreset.source,
            license: generated.selectedPreset.license,
            amount: generated.recipe.preset.selected_amount ?? generated.selectedPreset.recommended_amount.default,
          }
        : null;

      photoEntries.push({
        photo_id: redactSensitiveText(String(photo.photo_id)),
        is_anchor: isAnchor,
        ...(applied ? { virtual_copy_id: applied.virtual_copy_id } : {}),
        approval_status: applied?.approval_status ?? "awaiting_human_approval",
        confidence: generated.recipe.confidence,
        plain_rationale: redactSensitiveText(generated.recipe.plain_explanation),
        preset: presetMeta,
        manual_corrections_after_preset: applied?.manual_post_preset_adjustments ?? generated.recipe.global_adjustments,
        history_steps: applied?.history_steps ?? [],
        before_after_summary: {
          mean_luminance_before: applied?.before_stats.mean_luminance ?? photo.stats.mean_luminance,
          mean_luminance_after: applied?.after_stats.mean_luminance ?? photo.stats.mean_luminance,
          luminance_delta: applied?.comparison.luminance_delta ?? 0,
          highlight_clipping_before: applied?.before_stats.highlight_fraction ?? photo.stats.highlight_fraction,
          highlight_clipping_after: applied?.after_stats.highlight_fraction ?? photo.stats.highlight_fraction,
          shadow_clipping_before: applied?.before_stats.shadow_fraction ?? photo.stats.shadow_fraction,
          shadow_clipping_after: applied?.after_stats.shadow_fraction ?? photo.stats.shadow_fraction,
          passes_quality_check: applied?.comparison.passes_quality_check ?? true,
        },
      });
    }

    reportGroups.push({
      group_id: group.group_id,
      scene_label: group.scene_label,
      shoot_type: group.shoot_type,
      lighting_bucket: group.lighting_bucket,
      wb_bucket: group.wb_bucket,
      anchor_photo_id: redactSensitiveText(String(group.anchor_photo_id)),
      anchor_preset: anchorLock
        ? {
            name: anchorLock.preset.name,
            source: anchorLock.preset.source,
            license: anchorLock.preset.license,
            amount: anchorLock.amount,
            rationale: redactSensitiveText(anchorGen.recipe.preset.reason),
          }
        : null,
      photos: photoEntries,
    });
  }

  const auditEntries: readonly ModelAuditEntry[] = opts.router ? opts.router.getAuditLog() : [];
  const auditTrail = auditEntries.map((a) => ({
    timestamp: a.timestamp,
    provider: a.provider,
    model: a.model,
    task: a.task,
    local: a.local,
    total_tokens: a.usage?.total_tokens ?? 0,
  }));

  const localCalls = auditTrail.filter((a) => a.local).length;
  const cloudCalls = auditTrail.filter((a) => !a.local).length;
  const totalTokens = auditTrail.reduce((acc, a) => acc + a.total_tokens, 0);

  const report: BatchReportDocument = {
    schema_version: "1.0.0",
    batch_id: redactSensitiveText(opts.batchId),
    generated_at: new Date().toISOString(),
    path_mode: "path_b_classic_bridge",
    privacy_mode: opts.batchAuthorization?.authorized ? "cloud_downscaled_authorized" : "local_only",
    catalog_display: redactFilePath(opts.catalogPath),
    total_photos: opts.photos.length,
    consolidated_summary: computeConsolidatedSummary(reportGroups),
    scene_groups: reportGroups,
    model_audit_trail: auditTrail,
    quota_usage_summary: {
      total_calls: auditTrail.length,
      local_calls: localCalls,
      cloud_calls: cloudCalls,
      total_tokens: totalTokens,
    },
  };

  return { report, recipesByPhotoId, appliedByPhotoId };
}

export interface PathABatchSceneReportResult {
  report: BatchReportDocument;
  recipesByPhotoId: Map<string, StructuredEditRecipe>;
  validationByPhotoId: Map<string, ValidationResult>;
  xmpByPhotoId: Map<string, string>;
  markdown: string;
  json: string;
}

// PT-BR: Estrutura lote por cena e gera relatório consolidado no Caminho A em modo dry-run puro (sem plugin Classic, sem escrita em disco e com gates de IA/custo desligados por padrão).
// EN-GB: Structures a scene-grouped batch and builds a consolidated Path A report in pure dry-run mode (no Classic plugin, no disk writes, AI/cost gates off by default).
// AI-CTX: Reuses groupPhotosByScene, generateStructuredRecipe, validateRecipe, and buildProposedXmpSidecar while refusing unauthorized AI or paid-cost flags.
export async function runPathABatchSceneReport(opts: {
  batchId: string;
  sourceLabel?: string;
  photos: ReadonlyArray<BatchPhotoCandidate>;
  availablePresets: ReadonlyArray<PresetRecord>;
  styleProfile: StyleProfile;
  commercialShoot?: boolean;
  includeXmpPreviews?: boolean;
  useAi?: boolean;
  usePaidAi?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<PathABatchSceneReportResult> {
  const env = opts.env ?? process.env;
  const aiEnabled = parseAiGate(env[AI_GATE_ENV]);
  const paidAiAllowed = parsePaidAiGate(env[AI_PAID_COST_ENV]);

  if (opts.useAi && !aiEnabled) {
    throw new AiGateDisabledError(
      `Path A batch AI routing blocked: ${AI_GATE_ENV} is false by default. Keep AI disabled for deterministic local dry-run.`,
    );
  }
  if (opts.usePaidAi && !paidAiAllowed) {
    throw new AiCostNotAuthorizedError(
      `Path A batch paid AI blocked: ${AI_PAID_COST_ENV} is false by default. Paid/cloud AI calls are not authorized.`,
    );
  }

  const groups = groupPhotosByScene(opts.photos);
  const recipesByPhotoId = new Map<string, StructuredEditRecipe>();
  const validationByPhotoId = new Map<string, ValidationResult>();
  const xmpByPhotoId = new Map<string, string>();
  const reportGroups: BatchReportDocument["scene_groups"] = [];

  for (const group of groups) {
    const anchor = group.photos[0];
    const anchorGen = await generateStructuredRecipe({
      photoId: anchor.photo_id,
      batchId: opts.batchId,
      shootType: anchor.shoot_type,
      commercialShoot: opts.commercialShoot,
      sceneNotes: anchor.scene_label,
      stats: anchor.stats,
      rawExif: anchor.raw_exif,
      currentSettings: anchor.current_settings,
      availablePresets: opts.availablePresets,
      styleProfile: opts.styleProfile,
    });

    const anchorLock = anchorGen.selectedPreset && anchorGen.recipe.preset.mode !== "none"
      ? {
          preset: anchorGen.selectedPreset,
          amount: anchorGen.recipe.preset.selected_amount ?? anchorGen.selectedPreset.recommended_amount.default,
        }
      : null;

    const photoEntries: BatchPhotoReportEntry[] = [];

    for (const photo of group.photos) {
      const isAnchor = photo.photo_id === anchor.photo_id;
      const generated = isAnchor
        ? anchorGen
        : await generateStructuredRecipe({
            photoId: photo.photo_id,
            batchId: opts.batchId,
            shootType: photo.shoot_type,
            commercialShoot: opts.commercialShoot,
            sceneNotes: photo.scene_label,
            stats: photo.stats,
            rawExif: photo.raw_exif,
            currentSettings: photo.current_settings,
            availablePresets: opts.availablePresets,
            anchorPresetLock: anchorLock,
            styleProfile: opts.styleProfile,
          });

      const validation = validateRecipe(generated.recipe, {
        shootType: photo.shoot_type,
        qualityFloor: opts.styleProfile.quality_floor,
      });

      recipesByPhotoId.set(photo.photo_id, generated.recipe);
      validationByPhotoId.set(photo.photo_id, validation);

      if (validation.valid && opts.includeXmpPreviews !== false) {
        xmpByPhotoId.set(photo.photo_id, buildProposedXmpSidecar(generated.recipe));
      }

      const presetMeta = generated.selectedPreset && generated.recipe.preset.mode !== "none"
        ? {
            name: generated.selectedPreset.name,
            source: generated.selectedPreset.source,
            license: generated.selectedPreset.license,
            amount: generated.recipe.preset.selected_amount ?? generated.selectedPreset.recommended_amount.default,
          }
        : null;

      photoEntries.push({
        photo_id: redactSensitiveText(String(photo.photo_id)),
        is_anchor: isAnchor,
        approval_status: "awaiting_human_approval",
        confidence: generated.recipe.confidence,
        validation_passed: validation.valid,
        plain_rationale: redactSensitiveText(generated.recipe.plain_explanation),
        preset: presetMeta,
        manual_corrections_after_preset: generated.recipe.global_adjustments,
        history_steps: [],
        before_after_summary: {
          mean_luminance_before: photo.stats.mean_luminance,
          mean_luminance_after: photo.stats.mean_luminance,
          luminance_delta: 0,
          highlight_clipping_before: photo.stats.highlight_fraction,
          highlight_clipping_after: photo.stats.highlight_fraction,
          shadow_clipping_before: photo.stats.shadow_fraction,
          shadow_clipping_after: photo.stats.shadow_fraction,
          passes_quality_check: validation.valid,
        },
      });
    }

    reportGroups.push({
      group_id: group.group_id,
      scene_label: group.scene_label,
      shoot_type: group.shoot_type,
      lighting_bucket: group.lighting_bucket,
      wb_bucket: group.wb_bucket,
      anchor_photo_id: redactSensitiveText(String(group.anchor_photo_id)),
      anchor_preset: anchorLock
        ? {
            name: anchorLock.preset.name,
            source: anchorLock.preset.source,
            license: anchorLock.preset.license,
            amount: anchorLock.amount,
            rationale: redactSensitiveText(anchorGen.recipe.preset.reason),
          }
        : null,
      photos: photoEntries,
    });
  }

  const report: BatchReportDocument = {
    schema_version: "1.0.0",
    batch_id: redactSensitiveText(opts.batchId),
    generated_at: new Date().toISOString(),
    path_mode: "path_a_local_roundtrip",
    ai_enabled: aiEnabled,
    paid_ai_allowed: paidAiAllowed,
    read_only: true,
    dry_run: true,
    privacy_mode: "local_only",
    catalog_display: opts.sourceLabel ? redactFilePath(opts.sourceLabel) : "(path-a-local-dry-run)",
    total_photos: opts.photos.length,
    consolidated_summary: computeConsolidatedSummary(reportGroups),
    scene_groups: reportGroups,
    model_audit_trail: [],
    quota_usage_summary: {
      total_calls: 0,
      local_calls: 0,
      cloud_calls: 0,
      total_tokens: 0,
    },
  };

  return {
    report,
    recipesByPhotoId,
    validationByPhotoId,
    xmpByPhotoId,
    markdown: generateBatchReportMarkdown(report),
    json: generateBatchReportJson(report),
  };
}

export function generateBatchReportJson(report: BatchReportDocument): string {
  return redactSensitiveText(JSON.stringify(report, null, 2));
}

export function generateBatchReportMarkdown(report: BatchReportDocument): string {
  const lines: string[] = [
    `# Zorya Lightroom AI — Batch Editing Report (\`${report.batch_id}\`)`,
    "",
    `- **Generated At:** ${report.generated_at}`,
    ...(report.path_mode ? [`- **Path Mode:** \`${report.path_mode}\``] : []),
    ...(report.ai_enabled !== undefined ? [`- **AI Gate (\`${AI_GATE_ENV}\`):** \`${String(report.ai_enabled)}\``] : []),
    ...(report.paid_ai_allowed !== undefined ? [`- **Paid AI Gate (\`${AI_PAID_COST_ENV}\`):** \`${String(report.paid_ai_allowed)}\``] : []),
    ...(report.read_only !== undefined ? [`- **Read-Only / Dry-Run:** read_only=\`${String(report.read_only)}\`, dry_run=\`${String(report.dry_run ?? false)}\``] : []),
    `- **Catalog (Sanitized):** \`${report.catalog_display}\``,
    `- **Privacy Mode:** \`${report.privacy_mode}\``,
    `- **Total Photos:** ${report.total_photos}`,
    `- **Quota & Model Usage:** ${report.quota_usage_summary.total_calls} model calls (${report.quota_usage_summary.local_calls} local, ${report.quota_usage_summary.cloud_calls} authorized cloud, ${report.quota_usage_summary.total_tokens} total tokens)`,
    "",
  ];

  if (report.consolidated_summary) {
    const s = report.consolidated_summary;
    const presetPairs = Object.entries(s.presets_used)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, count]) => `${name} (${count})`)
      .join(", ");
    lines.push("## Consolidated Summary");
    lines.push(`- **Scene Groups:** ${s.total_scene_groups}`);
    lines.push(`- **Anchors Selected:** ${s.anchor_count}`);
    lines.push(`- **Validation:** ${s.validated_count} passed, ${s.rejected_count} rejected`);
    lines.push(`- **Quality Checks:** ${s.quality_check_passed_count} passed, ${s.quality_check_needs_review_count} needs review`);
    lines.push(`- **Awaiting Human Approval:** ${s.awaiting_human_approval_count}`);
    lines.push(`- **Presets Used:** ${presetPairs || "None"}`);
    lines.push("");
  }

  for (const group of report.scene_groups) {
    const labelPart = group.scene_label ? ` [${group.scene_label}]` : "";
    lines.push(`## Scene Group \`${group.group_id}\`${labelPart} — \`${group.shoot_type}\` (${group.lighting_bucket}, WB: ${group.wb_bucket})`);
    lines.push(`- **Anchor Photo:** \`${group.anchor_photo_id}\``);
    if (group.anchor_preset) {
      lines.push(
        `- **Anchor Preset:** **${group.anchor_preset.name}** @ **${group.anchor_preset.amount}%** ` +
          `(Source: \`${group.anchor_preset.source}\`, License: ${group.anchor_preset.license})`,
      );
      lines.push(`- **Preset Rationale:** ${group.anchor_preset.rationale}`);
    } else {
      lines.push("- **Anchor Preset:** None (neutral baseline)");
    }
    lines.push("");

    for (const photo of group.photos) {
      lines.push(`### Photo \`${photo.photo_id}\`${photo.is_anchor ? " (Scene Anchor)" : ""}`);
      lines.push(`- **Approval Status:** \`${photo.approval_status}\` (Confidence: ${photo.confidence.toFixed(2)})`);
      if (photo.validation_passed !== undefined) {
        lines.push(`- **Recipe Validation:** ${photo.validation_passed ? "PASS" : "REJECTED"}`);
      }
      if (photo.virtual_copy_id) {
        lines.push(`- **Virtual Copy ID:** \`${photo.virtual_copy_id}\``);
      }
      if (photo.preset) {
        lines.push(
          `- **Preset Starting Point:** ${photo.preset.name} (${photo.preset.amount}%, source=\`${photo.preset.source}\`, license="${photo.preset.license}")`,
        );
      } else {
        lines.push("- **Preset Starting Point:** None");
      }
      const corrPairs = Object.entries(photo.manual_corrections_after_preset)
        .map(([k, v]) => `${k}=${v > 0 ? `+${v}` : v}`)
        .join(", ");
      lines.push(`- **Manual Corrections After Preset:** ${corrPairs || "None"}`);
      lines.push(
        `- **Before / After Summary:** Luminance ${photo.before_after_summary.mean_luminance_before.toFixed(1)} -> ${photo.before_after_summary.mean_luminance_after.toFixed(1)} ` +
          `(delta ${photo.before_after_summary.luminance_delta >= 0 ? "+" : ""}${photo.before_after_summary.luminance_delta.toFixed(1)}), ` +
          `Highlight clip ${(photo.before_after_summary.highlight_clipping_before * 100).toFixed(2)}% -> ${(photo.before_after_summary.highlight_clipping_after * 100).toFixed(2)}%, ` +
          `Shadow clip ${(photo.before_after_summary.shadow_clipping_before * 100).toFixed(2)}% -> ${(photo.before_after_summary.shadow_clipping_after * 100).toFixed(2)}%, ` +
          `Quality check: ${photo.before_after_summary.passes_quality_check ? "PASS" : "NEEDS REVIEW"}`,
      );
      lines.push(`- **Plain-Language Rationale:** ${photo.plain_rationale}`);
      if (photo.history_steps.length > 0) {
        lines.push(`- **Develop History Steps:** ${photo.history_steps.map((s) => `\`${s}\``).join(" -> ")}`);
      }
      lines.push("");
    }
  }

  if (report.model_audit_trail.length > 0) {
    lines.push("## Provider / Model Audit Trail");
    lines.push("| Timestamp | Provider | Model | Task | Local | Tokens |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const entry of report.model_audit_trail) {
      lines.push(
        `| ${entry.timestamp} | \`${entry.provider}\` | \`${entry.model}\` | \`${entry.task}\` | ${entry.local ? "Yes" : "No"} | ${entry.total_tokens} |`,
      );
    }
    lines.push("");
  }

  return redactSensitiveText(lines.join("\n"));
}
