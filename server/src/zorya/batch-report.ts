import type { ModelAuditEntry, ModelRouter, PerBatchCloudAuthorization } from "./model-router.js";
import type { PresetRecord } from "./preset-library.js";
import { redactFilePath, redactSensitiveText, stripSensitiveExif } from "./privacy.js";
import { generateStructuredRecipe, type ImageStatsSummary } from "./recipe-engine.js";
import {
  applyRecipeSafelyOnVirtualCopy,
  type ApprovalStatus,
  type BridgeDispatcher,
  type SafeApplyResult,
} from "./safe-apply.js";
import type { ShootTypeKey, StyleProfile } from "./style-profile.js";
import type { StructuredEditRecipe } from "./validator.js";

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

export interface BatchReportDocument {
  schema_version: "1.0.0";
  batch_id: string;
  generated_at: string;
  privacy_mode: "local_only" | "cloud_downscaled_authorized";
  catalog_display: string;
  total_photos: number;
  scene_groups: Array<{
    group_id: string;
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

export function groupPhotosByScene(photos: ReadonlyArray<BatchPhotoCandidate>): SceneGroup[] {
  const buckets = new Map<string, BatchPhotoCandidate[]>();
  for (const photo of photos) {
    const exif = stripSensitiveExif(photo.raw_exif);
    const lighting = classifyLightingBucket(exif.iso);
    const wb = classifyWbBucket(photo.current_settings);
    const sceneTag = (photo.scene_label ?? "default").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
    const key = `${photo.shoot_type}__${sceneTag}__${lighting}__${wb}`;
    const list = buckets.get(key) ?? [];
    list.push(photo);
    buckets.set(key, list);
  }

  const groups: SceneGroup[] = [];
  let index = 1;
  for (const [, list] of buckets.entries()) {
    const first = list[0];
    const exif = stripSensitiveExif(first.raw_exif);
    const sortedForAnchor = [...list].sort((a, b) => anchorQualityScore(b) - anchorQualityScore(a));
    const anchor = sortedForAnchor[0];
    // Order anchor photo first, followed by remaining frames in original sequence
    const ordered = [anchor, ...list.filter((p) => p.photo_id !== anchor.photo_id)];
    groups.push({
      group_id: `scene-${index++}`,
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
    privacy_mode: opts.batchAuthorization?.authorized ? "cloud_downscaled_authorized" : "local_only",
    catalog_display: redactFilePath(opts.catalogPath),
    total_photos: opts.photos.length,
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

export function generateBatchReportJson(report: BatchReportDocument): string {
  return redactSensitiveText(JSON.stringify(report, null, 2));
}

export function generateBatchReportMarkdown(report: BatchReportDocument): string {
  const lines: string[] = [
    `# Zorya Lightroom AI — Batch Editing Report (\`${report.batch_id}\`)`,
    "",
    `- **Generated At:** ${report.generated_at}`,
    `- **Catalog (Sanitized):** \`${report.catalog_display}\``,
    `- **Privacy Mode:** \`${report.privacy_mode}\``,
    `- **Total Photos:** ${report.total_photos}`,
    `- **Quota & Model Usage:** ${report.quota_usage_summary.total_calls} model calls (${report.quota_usage_summary.local_calls} local, ${report.quota_usage_summary.cloud_calls} authorized cloud, ${report.quota_usage_summary.total_tokens} total tokens)`,
    "",
  ];

  for (const group of report.scene_groups) {
    lines.push(`## Scene Group \`${group.group_id}\` — \`${group.shoot_type}\` (${group.lighting_bucket}, WB: ${group.wb_bucket})`);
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
