import { describe, it, expect } from '@jest/globals';
import { loadDefaultStyleProfile } from '../src/zorya/style-profile.js';
import { validateRecipe, type StructuredEditRecipe } from '../src/zorya/validator.js';

function makeValidRecipe(): StructuredEditRecipe {
  return {
    schema_version: '1.0.0',
    shoot_type: 'portrait',
    scene_summary: 'Portrait & Headshot (ISO 200)',
    plain_explanation: 'Lifted midtone exposure gently and recovered highlights while protecting natural skin tones.',
    decisions: [
      {
        step: 'exposure',
        what: 'Increase Exposure2012 to +0.35 EV',
        why: 'Opens facial midtones without clipping bright skin highlights.',
      },
    ],
    confidence: 0.86,
    preset: {
      mode: 'single',
      selected_preset_id: 'emulsion-kodak-portra-160',
      selected_preset_name: 'Kodak Portra 160',
      selected_amount: 60,
      reason: 'Soft contrast and low skin-tone risk.',
    },
    global_adjustments: {
      Exposure2012: 0.35,
      Highlights2012: -24,
      Shadows2012: 18,
      Clarity2012: 6,
      Texture: 4,
      Sharpness: 42,
      SharpenEdgeMasking: 50,
    },
    crop_horizon: {
      angle_degrees: -0.8,
      reason: 'Levels slight background horizon tilt.',
    },
    suggested_masks: [
      {
        mask_type: 'subject',
        adjustments: { exposure: 0.15, shadows: 8 },
        reason: 'Subtle subject separation.',
      },
    ],
    forbidden_to_touch: ['generative_fill', 'face_swap', 'person_removal'],
  };
}

describe('local recipe validator', () => {
  const floor = loadDefaultStyleProfile().quality_floor;

  it('accepts a valid rubric-grounded professional recipe', () => {
    const res = validateRecipe(makeValidRecipe(), {
      currentSettings: { Exposure2012: 0 },
      shootType: 'portrait',
      qualityFloor: floor,
    });
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it('rejects out-of-range values, unknown fields, and abrupt jumps', () => {
    const outOfRange = makeValidRecipe();
    outOfRange.global_adjustments.Exposure2012 = 6.5;
    outOfRange.global_adjustments.Sharpness = 95;
    (outOfRange.global_adjustments as Record<string, number>).MadeUpSlider = 10;
    (outOfRange as unknown as Record<string, unknown>).extra_top_field = true;

    const res1 = validateRecipe(outOfRange, {
      currentSettings: { Exposure2012: 0 },
      qualityFloor: floor,
    });
    expect(res1.valid).toBe(false);
    expect(res1.errors.some((e) => e.includes('out of SDK bounds'))).toBe(true);
    expect(res1.errors.some((e) => e.includes('Unknown or unexposed Develop setting "MadeUpSlider"'))).toBe(true);
    expect(res1.errors.some((e) => e.includes('Unknown top-level recipe field'))).toBe(true);

    const abruptJump = makeValidRecipe();
    abruptJump.global_adjustments.Exposure2012 = 2.8;
    const res2 = validateRecipe(abruptJump, {
      currentSettings: { Exposure2012: 0 },
      qualityFloor: floor,
    });
    expect(res2.valid).toBe(false);
    expect(res2.errors.some((e) => e.includes('Abrupt Exposure2012 jump'))).toBe(true);
  });

  it('rejects plastic portrait skin smoothing, excessive portrait clarity, and unsupported SDK masks', () => {
    const badPortrait = makeValidRecipe();
    badPortrait.global_adjustments.Texture = -35;
    badPortrait.global_adjustments.Clarity2012 = 35;
    badPortrait.suggested_masks.push({
      mask_type: 'magic_hair_relight_unexposed',
      adjustments: { exposure: 0.5 },
      reason: 'Unsupported mask type.',
    });

    const res = validateRecipe(badPortrait, {
      currentSettings: {},
      shootType: 'portrait',
      qualityFloor: floor,
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('plastic skin smoothing'))).toBe(true);
    expect(res.errors.some((e) => e.includes('Portrait Clarity2012'))).toBe(true);
    expect(res.errors.some((e) => e.includes('unsupported or unexposed SDK mask_type'))).toBe(true);
  });

  it('strictly rejects any generative fill, face swap, person removal, or body alteration', () => {
    const gen1 = makeValidRecipe();
    gen1.decisions.push({
      step: 'cleanup',
      what: 'Use generative fill and remove person in background',
      why: 'Clean background.',
    });
    const res1 = validateRecipe(gen1, { qualityFloor: floor });
    expect(res1.valid).toBe(false);
    expect(res1.errors.some((e) => e.includes('forbidden generative/person alteration'))).toBe(true);

    const gen2 = makeValidRecipe();
    (gen2.global_adjustments as Record<string, number>).face_swap_intensity = 50;
    const res2 = validateRecipe(gen2, { qualityFloor: floor });
    expect(res2.valid).toBe(false);
    expect(res2.errors.some((e) => e.includes('Forbidden generative adjustment key'))).toBe(true);

    const gen3 = makeValidRecipe();
    gen3.forbidden_to_touch = ['Exposure2012'];
    const res3 = validateRecipe(gen3, { qualityFloor: floor });
    expect(res3.valid).toBe(false);
    expect(res3.errors.some((e) => e.includes('listed in forbidden_to_touch'))).toBe(true);
  });
});
