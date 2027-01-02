import { describe, it, expect } from '@jest/globals';
import {
  generateBatchReportJson,
  generateBatchReportMarkdown,
  groupPhotosByScene,
  runPathABatchSceneReport,
  runSceneConsistentBatch,
} from '../src/zorya/batch-report.js';
import { ModelRouter, type RouterConfig } from '../src/zorya/model-router.js';
import { loadBundledOpenSourcePresets } from '../src/zorya/preset-library.js';
import { generateStructuredRecipe, type ImageStatsSummary } from '../src/zorya/recipe-engine.js';
import {
  applyRecipeSafelyOnVirtualCopy,
  resolveHumanEditApproval,
  type BridgeDispatcher,
} from '../src/zorya/safe-apply.js';
import {
  enforceQualityFloor,
  IMMUTABLE_QUALITY_FLOOR,
  loadDefaultStyleProfile,
  recordExplicitHumanFeedback,
} from '../src/zorya/style-profile.js';

function createFakeBridge(initialStats: ImageStatsSummary, correctedStats?: ImageStatsSummary): {
  bridge: BridgeDispatcher;
  calls: Array<{ action: string; params: Record<string, unknown> }>;
  settingsByPhoto: Map<string, Record<string, number>>;
} {
  const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  const settingsByPhoto = new Map<string, Record<string, number>>();
  let statsReads = 0;

  const bridge: BridgeDispatcher = {
    callTool: async (action, params) => {
      calls.push({ action, params });
      if (action === 'create_virtual_copies') {
        const ids = params.photo_ids as string[];
        const vcId = `${ids[0]}-vc1`;
        settingsByPhoto.set(vcId, { ...(settingsByPhoto.get(String(ids[0])) ?? { Exposure2012: 0, Temperature: 5400 }) });
        return { created: 1, copies: [{ copy_id: vcId }] };
      }
      if (action === 'create_develop_snapshot') {
        return { success: true, snapshot: { id: `snap-${String(params.name)}`, name: params.name } };
      }
      if (action === 'set_develop_settings') {
        const id = String(params.photo_id);
        const cur = settingsByPhoto.get(id) ?? {};
        settingsByPhoto.set(id, { ...cur, ...(params.settings as Record<string, number>) });
        return { success: true, photo_id: id, history_name: params.history_name };
      }
      return { success: true };
    },
    measureStats: async () => {
      statsReads++;
      if (statsReads === 1) return initialStats;
      if (statsReads === 2 && correctedStats) {
        // First post-edit check triggers highlight clipping -> bounded correction pass runs -> third read is clean
        return { ...initialStats, mean_luminance: 132, highlight_fraction: 0.03 };
      }
      return correctedStats ?? { ...initialStats, mean_luminance: 126, highlight_fraction: 0.006, shadow_fraction: 0.008 };
    },
    readDevelopSettings: async (photoId) => settingsByPhoto.get(photoId) ?? { Exposure2012: 0, Temperature: 5400 },
  };

  return { bridge, calls, settingsByPhoto };
}

describe('style profile floor, safe virtual-copy workflow, and batch report output', () => {
  it('prevents user edits or feedback from lowering the immutable professional quality floor and blocks automatic promotion', () => {
    const base = loadDefaultStyleProfile();
    const degradedAttempt = JSON.parse(JSON.stringify(base)) as typeof base;
    degradedAttempt.quality_floor.portrait_clarity_max = 90;
    degradedAttempt.quality_floor.portrait_texture_min = -80;
    degradedAttempt.quality_floor.max_highlight_clipping_fraction = 0.25;
    degradedAttempt.shoot_types.portrait.clarity_bounds = [-10, 75];

    const enforced = enforceQualityFloor(degradedAttempt);
    expect(enforced.quality_floor.portrait_clarity_max).toBe(IMMUTABLE_QUALITY_FLOOR.portrait_clarity_max);
    expect(enforced.quality_floor.portrait_texture_min).toBe(IMMUTABLE_QUALITY_FLOOR.portrait_texture_min);
    expect(enforced.quality_floor.max_highlight_clipping_fraction).toBe(IMMUTABLE_QUALITY_FLOOR.max_highlight_clipping_fraction);
    expect(enforced.shoot_types.portrait.clarity_bounds[1]).toBeLessThanOrEqual(IMMUTABLE_QUALITY_FLOOR.portrait_clarity_max);

    expect(() => recordExplicitHumanFeedback(base, {
      shootType: 'portrait',
      decision: 'approve',
      explicitHumanConfirmation: false,
      presetName: 'Kodak Portra 160',
    })).toThrow(/explicitHumanConfirmation=true is required/);

    const afterReject = recordExplicitHumanFeedback(base, {
      shootType: 'portrait',
      decision: 'reject',
      explicitHumanConfirmation: true,
      presetName: 'Kodak Gold 200',
    });
    expect(afterReject.shoot_types.portrait.rejected_presets).toContain('Kodak Gold 200');

    const afterApprove = recordExplicitHumanFeedback(afterReject, {
      shootType: 'portrait',
      decision: 'approve',
      explicitHumanConfirmation: true,
      presetName: 'Kodak Portra 160',
      presetAmount: 64,
    });
    expect(afterApprove.shoot_types.portrait.preferred_presets[0]).toBe('Kodak Portra 160');

    const afterCorrect = recordExplicitHumanFeedback(afterApprove, {
      shootType: 'portrait',
      decision: 'correct',
      explicitHumanConfirmation: true,
      presetName: 'Fujifilm Pro 400H',
      presetAmount: 52,
      sliderCorrections: { Clarity2012: 12, Texture: -6 },
      notes: 'Keep skin softer under harsh noon light',
    });
    expect(afterCorrect.shoot_types.portrait.clarity_bounds[1]).toBe(12);
    expect(afterCorrect.shoot_types.portrait.texture_bounds[0]).toBe(-6);
  });

  it('executes safe application on a virtual copy with snapshots, named history steps, bounded correction pass, and rollback on reject', async () => {
    const presets = loadBundledOpenSourcePresets();
    const profile = loadDefaultStyleProfile();
    const initialStats: ImageStatsSummary = {
      width: 1024,
      height: 683,
      mean_luminance: 94,
      shadow_fraction: 0.02,
      highlight_fraction: 0.01,
      sharpness: 140,
      orange_band_saturation: 0.62,
      horizon_tilt_estimate_deg: 0.75,
    };

    const generated = await generateStructuredRecipe({
      photoId: '401',
      shootType: 'portrait',
      stats: initialStats,
      rawExif: { iso: 3200, is_raw: true, capture_hour: 18 },
      currentSettings: { Exposure2012: 0, Temperature: 5300 },
      availablePresets: presets,
      styleProfile: profile,
    });

    // Refuses in read-only mode or unlocked catalog
    const fake1 = createFakeBridge(initialStats);
    await expect(applyRecipeSafelyOnVirtualCopy({
      photoId: '401',
      recipe: generated.recipe,
      selectedPreset: generated.selectedPreset,
      styleProfile: profile,
      bridge: fake1.bridge,
      readOnly: true,
      catalogAllowed: true,
    })).rejects.toThrow(/read-only mode/);

    // Runs virtual copy -> pre-edit snapshot -> preset interpolation -> recipe pass -> bounded correction pass -> candidate snapshot
    const cleanStats: ImageStatsSummary = {
      ...initialStats,
      mean_luminance: 126,
      highlight_fraction: 0.007,
      shadow_fraction: 0.009,
    };
    const fake2 = createFakeBridge(initialStats, cleanStats);
    const applied = await applyRecipeSafelyOnVirtualCopy({
      photoId: '401',
      recipe: generated.recipe,
      selectedPreset: generated.selectedPreset,
      styleProfile: profile,
      bridge: fake2.bridge,
      readOnly: false,
      catalogAllowed: true,
    });

    expect(applied.virtual_copy_id).toBe('401-vc1');
    expect(applied.before_snapshot_name).toBe('Zorya Before Edit');
    expect(applied.candidate_snapshot_name).toBe('Zorya Candidate Result');
    expect(applied.preset_applied?.method).toBe('local_scalar_interpolation');
    expect(applied.correction_passes_run).toBe(1);
    expect(applied.history_steps.some((s) => s.startsWith('Zorya Preset:'))).toBe(true);
    expect(applied.history_steps).toContain('Zorya Recipe Pass 1 (portrait)');
    expect(applied.history_steps).toContain('Zorya Correction Pass 1');
    expect(applied.comparison.passes_quality_check).toBe(true);

    // Reject rolls back virtual copy to pre-edit snapshot
    const rejected = await resolveHumanEditApproval({
      applied,
      recipe: generated.recipe,
      decision: 'reject',
      styleProfile: profile,
      bridge: fake2.bridge,
    });
    expect(rejected.status).toBe('rejected');
    expect(rejected.rolledBack).toBe(true);
    expect(fake2.calls.some((c) => c.action === 'apply_develop_snapshot')).toBe(true);
  });

  it('groups batch photos by scene/lighting/WB, locks anchor preset & amount, adapts per photo, and sanitizes Markdown & JSON reports', async () => {
    const presets = loadBundledOpenSourcePresets();
    const profile = loadDefaultStyleProfile();
    const routerCfg: RouterConfig = {
      aiEnabled: true,
      ollamaHost: 'http://127.0.0.1:11434',
      ollamaVisionModel: 'qwen2.5vl:7b',
      ollamaTextModel: 'llama3.2:3b',
      geminiApiKey: 'AIzaSySecretKeyShouldNeverAppearInReport12345',
      geminiModel: 'gemini-2.5-flash',
      groqApiKey: 'gsk_SecretGroqKeyShouldNeverAppearInReport12345',
      groqModel: 'llama-3.3-70b-versatile',
      maxCloudPreviewEdge: 1280,
    };
    const router = new ModelRouter(routerCfg, async () => ({
      text: 'Balanced midtones and preserved natural portrait complexion across the ceremony scene.',
      usage: { prompt_tokens: 55, completion_tokens: 20, total_tokens: 75 },
    }));

    const { bridge } = createFakeBridge({
      width: 1024,
      height: 683,
      mean_luminance: 100,
      shadow_fraction: 0.01,
      highlight_fraction: 0.005,
      sharpness: 180,
    });

    const batch = await runSceneConsistentBatch({
      batchId: 'batch-wedding-01',
      catalogPath: 'C:\\Users\\Operator\\Clients\\SampleShoot\\ZoryaTest.lrcat',
      availablePresets: presets,
      styleProfile: profile,
      bridge,
      readOnly: false,
      catalogAllowed: true,
      router,
      photos: [
        {
          photo_id: '10',
          shoot_type: 'wedding_event',
          scene_label: 'ceremony-window-light',
          stats: { width: 1024, height: 683, mean_luminance: 96, shadow_fraction: 0.02, highlight_fraction: 0.005, sharpness: 150 },
          raw_exif: { iso: 400, is_raw: true },
          current_settings: { Exposure2012: 0, Temperature: 5400 },
        },
        {
          photo_id: '11',
          shoot_type: 'wedding_event',
          scene_label: 'ceremony-window-light',
          stats: { width: 1024, height: 683, mean_luminance: 122, shadow_fraction: 0.005, highlight_fraction: 0.003, sharpness: 240 },
          raw_exif: { iso: 400, is_raw: true },
          current_settings: { Exposure2012: 0, Temperature: 5450 },
        },
        {
          photo_id: '12',
          shoot_type: 'landscape_travel',
          scene_label: 'venue-exterior',
          stats: { width: 1024, height: 683, mean_luminance: 112, shadow_fraction: 0.01, highlight_fraction: 0.012, sharpness: 210 },
          raw_exif: { iso: 100, is_raw: true },
          current_settings: { Exposure2012: 0, Temperature: 5600 },
        },
      ],
    });

    expect(batch.report.scene_groups.length).toBe(2);
    const ceremonyGroup = batch.report.scene_groups.find((g) => g.shoot_type === 'wedding_event')!;
    // Photo 11 had higher sharpness and cleaner luminance, so it is chosen as anchor first!
    expect(ceremonyGroup.anchor_photo_id).toBe('11');
    expect(ceremonyGroup.anchor_preset).not.toBeNull();
    // Both photos in ceremony group share the exact same anchor preset & amount, but differ in manual post-preset Exposure2012!
    expect(ceremonyGroup.photos[0].preset?.name).toBe(ceremonyGroup.photos[1].preset?.name);
    expect(ceremonyGroup.photos[0].preset?.amount).toBe(ceremonyGroup.photos[1].preset?.amount);
    expect(ceremonyGroup.photos[0].manual_corrections_after_preset).not.toEqual(
      ceremonyGroup.photos[1].manual_corrections_after_preset,
    );

    const md = generateBatchReportMarkdown(batch.report);
    const jsonStr = generateBatchReportJson(batch.report);

    for (const output of [md, jsonStr]) {
      expect(output).toContain(ceremonyGroup.anchor_preset!.name);
      expect(output).toContain('bundled-open-source');
      expect(output).toContain('MIT');
      expect(output).toContain('ollama');
      expect(output).toContain('<REDACTED_DIR>/ZoryaTest.lrcat');
      expect(output).not.toContain('SampleShoot');
      expect(output).not.toContain('C:\\Users\\Operator');
      expect(output).not.toContain('AIzaSySecretKey');
      expect(output).not.toContain('gsk_SecretGroqKey');
    }
  });

  it('structures Path A scene-grouped batch in pure dry-run with AI/cost gates off and emits consolidated report', async () => {
    const presets = loadBundledOpenSourcePresets();
    const profile = loadDefaultStyleProfile();

    const syntheticPhotos = [
      {
        photo_id: 'syn-p1',
        shoot_type: 'portrait' as const,
        scene_label: 'Studio Window',
        stats: { width: 1024, height: 683, mean_luminance: 98, shadow_fraction: 0.02, highlight_fraction: 0.008, sharpness: 140 },
        raw_exif: { iso: 400, is_raw: true },
        current_settings: { Exposure2012: 0, Temperature: 5300 },
      },
      {
        photo_id: 'syn-p2',
        shoot_type: 'portrait' as const,
        scene_label: 'Studio Window',
        stats: { width: 1024, height: 683, mean_luminance: 124, shadow_fraction: 0.006, highlight_fraction: 0.004, sharpness: 220 },
        raw_exif: { iso: 400, is_raw: true },
        current_settings: { Exposure2012: 0, Temperature: 5350 },
      },
      {
        photo_id: 'syn-l1',
        shoot_type: 'landscape_travel' as const,
        scene_label: 'Golden Ridge',
        stats: { width: 1280, height: 853, mean_luminance: 110, shadow_fraction: 0.015, highlight_fraction: 0.01, sharpness: 190 },
        raw_exif: { iso: 100, is_raw: true },
        current_settings: { Exposure2012: 0, Temperature: 6600 },
      },
    ];

    const groups = groupPhotosByScene(syntheticPhotos);
    expect(groups).toHaveLength(2);
    expect(groups[0].scene_label).toBe('studio-window');
    expect(groups[0].anchor_photo_id).toBe('syn-p2');
    expect(groups[1].scene_label).toBe('golden-ridge');
    expect(groups[1].wb_bucket).toBe('warm');

    // Fail closed when AI or paid cost is requested with gates off
    const cleanEnv = { ZORYA_AI_ENABLED: 'false', ZORYA_ALLOW_PAID_AI: 'false' };
    await expect(runPathABatchSceneReport({
      batchId: 'path-a-gate-check',
      photos: syntheticPhotos,
      availablePresets: presets,
      styleProfile: profile,
      useAi: true,
      env: cleanEnv,
    })).rejects.toThrow(/AI routing blocked/);

    await expect(runPathABatchSceneReport({
      batchId: 'path-a-cost-check',
      photos: syntheticPhotos,
      availablePresets: presets,
      styleProfile: profile,
      usePaidAi: true,
      env: cleanEnv,
    })).rejects.toThrow(/paid AI blocked/);

    const result = await runPathABatchSceneReport({
      batchId: 'path-a-synthetic-01',
      sourceLabel: '/tmp/synthetic-client/SyntheticExportFolder',
      photos: syntheticPhotos,
      availablePresets: presets,
      styleProfile: profile,
      env: cleanEnv,
    });

    expect(result.report.path_mode).toBe('path_a_local_roundtrip');
    expect(result.report.ai_enabled).toBe(false);
    expect(result.report.paid_ai_allowed).toBe(false);
    expect(result.report.read_only).toBe(true);
    expect(result.report.dry_run).toBe(true);
    expect(result.report.privacy_mode).toBe('local_only');
    expect(result.report.quota_usage_summary.total_calls).toBe(0);
    expect(result.report.consolidated_summary).toEqual(expect.objectContaining({
      total_scene_groups: 2,
      total_photos: 3,
      anchor_count: 2,
      validated_count: 3,
      rejected_count: 0,
      awaiting_human_approval_count: 3,
      quality_check_passed_count: 3,
      quality_check_needs_review_count: 0,
    }));

    const studioGroup = result.report.scene_groups.find((g) => g.scene_label === 'studio-window')!;
    expect(studioGroup.anchor_photo_id).toBe('syn-p2');
    expect(studioGroup.photos[0].preset?.name).toBe(studioGroup.photos[1].preset?.name);
    expect(studioGroup.photos[0].preset?.amount).toBe(studioGroup.photos[1].preset?.amount);
    expect(studioGroup.photos[0].manual_corrections_after_preset).not.toEqual(
      studioGroup.photos[1].manual_corrections_after_preset,
    );
    expect(result.xmpByPhotoId.size).toBe(3);
    expect(result.xmpByPhotoId.get('syn-p2')).toContain('<x:xmpmeta');

    expect(result.markdown).toContain('## Consolidated Summary');
    expect(result.markdown).toContain('path_a_local_roundtrip');
    expect(result.markdown).toContain('[studio-window]');
    expect(result.markdown).not.toContain('synthetic-client');
    expect(result.json).toContain('"consolidated_summary"');
    expect(result.json).not.toContain('synthetic-client');
  });
});
