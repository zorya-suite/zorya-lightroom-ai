import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertPresetAllowedForUse,
  assertPresetRedistributable,
  indexUserXmpFolder,
  interpolatePresetSettings,
  loadBundledOpenSourcePresets,
  mapLightroomInstalledPresets,
  parseXmpPreset,
  PresetInterpolationLimitError,
  PresetLicenseError,
  validatePresetRecord,
} from '../src/zorya/preset-library.js';

const SAMPLE_SCALAR_XMP = `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:RDF>
    <rdf:Description rdf:about=""
      crs:PresetType="Normal"
      crs:UUID="1234567890ABCDEF1234567890ABCDEF"
      crs:SupportsAmount="True"
      crs:Name="Clean Portrait Film"
      crs:Treatment="Color"
      crs:Exposure2012="+0.40"
      crs:Contrast2012="-12"
      crs:Highlights2012="-30"
      crs:Shadows2012="+24"
      crs:GrainAmount="18"
      crs:HueAdjustmentOrange="+3"
      crs:SaturationAdjustmentOrange="-6">
      <crs:Name><rdf:Alt><rdf:li xml:lang="x-default">Clean Portrait Film</rdf:li></rdf:Alt></crs:Name>
      <crs:Group><rdf:Alt><rdf:li xml:lang="x-default">User Portraits</rdf:li></rdf:Alt></crs:Group>
      <crs:ToneCurvePV2012><rdf:Seq><rdf:li>0, 0</rdf:li><rdf:li>255, 255</rdf:li></rdf:Seq></crs:ToneCurvePV2012>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`;

const NON_LINEAR_CURVE_XMP = `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:RDF>
    <rdf:Description rdf:about="" crs:Name="S-Curve Matte" crs:Contrast2012="+10">
      <crs:ToneCurvePV2012><rdf:Seq><rdf:li>0, 18</rdf:li><rdf:li>128, 134</rdf:li><rdf:li>255, 242</rdf:li></rdf:Seq></crs:ToneCurvePV2012>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`;

describe('preset-library metadata validation, license gating, and redistribution blocking', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zorya-presets-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('loads all 6 bundled MIT presets from peva3/EmulsionPresets with valid 11-field metadata', () => {
    const bundled = loadBundledOpenSourcePresets();
    expect(bundled.length).toBe(6);
    for (const preset of bundled) {
      expect(preset.source).toBe('bundled-open-source');
      expect(preset.redistribution_allowed).toBe(true);
      expect(preset.commercial_use_allowed).toBe(true);
      expect(preset.license).toMatch(/MIT/);
      expect(preset.intended_scene.length).toBeGreaterThan(0);
      expect(preset.recommended_amount.min).toBeLessThanOrEqual(preset.recommended_amount.default);
      expect(preset.recommended_amount.default).toBeLessThanOrEqual(preset.recommended_amount.max);
      expect(() => assertPresetRedistributable(preset)).not.toThrow();
      expect(() => assertPresetAllowedForUse(preset, { commercialShoot: true })).not.toThrow();
    }
  });

  it('refuses loading a bundled preset directory if MIT LICENSE verification fails', () => {
    const fakeDir = path.join(tmpDir, 'unverified-bundle');
    fs.mkdirSync(fakeDir, { recursive: true });
    fs.writeFileSync(path.join(fakeDir, 'LICENSE'), 'Proprietary All Rights Reserved');
    fs.writeFileSync(path.join(fakeDir, 'manifest.json'), JSON.stringify({ presets: [] }));
    expect(() => loadBundledOpenSourcePresets(fakeDir)).toThrow(PresetLicenseError);
  });

  it('refuses loading a bundled preset directory containing unlisted preset files', () => {
    const fakeDir = path.join(tmpDir, 'unlisted-bundle');
    fs.mkdirSync(fakeDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeDir, 'LICENSE'),
      'MIT License\nPermission is hereby granted, free of charge, to any person obtaining a copy',
    );
    fs.writeFileSync(path.join(fakeDir, 'manifest.json'), JSON.stringify({ presets: [] }));
    fs.writeFileSync(path.join(fakeDir, 'Unverified Free Pack.xmp'), SAMPLE_SCALAR_XMP);
    expect(() => loadBundledOpenSourcePresets(fakeDir)).toThrow(PresetLicenseError);
  });

  it('verifies THIRD_PARTY_NOTICES.md attributes the bundled MIT pack and every bundled preset file', () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const bundledDir = path.join(repoRoot, 'presets', 'bundled', 'emulsion-mit');
    const manifest = JSON.parse(fs.readFileSync(path.join(bundledDir, 'manifest.json'), 'utf8')) as {
      pack_id: string;
      upstream_repository: string;
      copyright: string;
      license: string;
      license_file: string;
      presets: Array<{ file: string; license: string; redistribution_allowed: boolean }>;
    };
    const notices = fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');

    expect(manifest.license).toBe('MIT');
    expect(fs.existsSync(path.join(bundledDir, manifest.license_file))).toBe(true);
    expect(notices).toContain(manifest.upstream_repository);
    expect(notices).toContain(manifest.copyright);
    for (const preset of manifest.presets) {
      expect(preset.redistribution_allowed).toBe(true);
      expect(preset.license).toMatch(/MIT/);
      expect(notices).toContain(preset.file);
    }
  });

  it('contains no preset files (.xmp, .lrtemplate, .dcp) outside presets/bundled/emulsion-mit', () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const allowedDir = path.join(repoRoot, 'presets', 'bundled', 'emulsion-mit');
    const presetExts = new Set(['.xmp', '.lrtemplate', '.dcp']);
    const strayFiles: string[] = [];

    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (presetExts.has(path.extname(entry.name).toLowerCase()) && !full.startsWith(allowedDir + path.sep)) {
          strayFiles.push(path.relative(repoRoot, full));
        }
      }
    };

    walk(repoRoot);
    expect(strayFiles).toEqual([]);
  });

  it('rejects incomplete or malformed preset metadata records', () => {
    expect(() => validatePresetRecord(null)).toThrow(/must be an object/);
    expect(() => validatePresetRecord({ name: '' })).toThrow(/name/);
    expect(() => validatePresetRecord({
      name: 'Bad Range',
      source: 'user-xmp',
      license: 'Custom',
      redistribution_allowed: false,
      commercial_use_allowed: true,
      intended_scene: ['portrait'],
      skin_tone_risk: 'low',
      color_risk: 'low',
      grain: 'fine',
      contrast: 'soft',
      recommended_amount: { min: 80, default: 50, max: 90 },
    })).toThrow(/recommended_amount/);
  });

  it('blocks redistribution for Adobe installed presets, user XMPs, and free commercial-use packs', () => {
    const restrictedPacks = [
      { name: "Lu's Art Factory Warm Film", source: 'bundled-open-source', license: 'Free Commercial Use (No Redistribution)' },
      { name: 'Preseton Editorial 01', source: 'bundled-open-source', license: 'MIT' },
      { name: 'Cinemora Gold', source: 'bundled-open-source', license: 'MIT' },
      { name: 'PSD Stack Fuji 400H', source: 'bundled-open-source', license: 'MIT' },
      { name: 'Luke Taylor Portra 400 v2', source: 'bundled-open-source', license: 'MIT' },
      { name: 'Adobe Color Vivid', source: 'lightroom-installed', license: 'MIT' },
      { name: 'Sample Local Preset', source: 'user-xmp', license: 'MIT' },
    ];

    for (const entry of restrictedPacks) {
      expect(() => validatePresetRecord({
        ...entry,
        redistribution_allowed: true,
        commercial_use_allowed: true,
        intended_scene: ['portrait'],
        skin_tone_risk: 'low',
        color_risk: 'low',
        grain: 'fine',
        contrast: 'soft',
        recommended_amount: { min: 30, default: 60, max: 80 },
      })).toThrow(PresetLicenseError);
    }

    const mappedLr = mapLightroomInstalledPresets([
      { name: 'CN01', folder: 'Creative', uuid: 'lr-1', settings: { Contrast2012: 12 } },
    ]);
    expect(mappedLr[0].redistribution_allowed).toBe(false);
    expect(() => assertPresetRedistributable(mappedLr[0])).toThrow(PresetLicenseError);
  });

  it('blocks non-commercial presets when commercialShoot is true', () => {
    const personalOnly = validatePresetRecord({
      name: 'Personal Study Only',
      source: 'user-xmp',
      license: 'Personal Non-Commercial Only',
      redistribution_allowed: false,
      commercial_use_allowed: false,
      intended_scene: ['portrait'],
      skin_tone_risk: 'low',
      color_risk: 'low',
      grain: 'none',
      contrast: 'medium',
      recommended_amount: { min: 25, default: 50, max: 75 },
    });
    expect(() => assertPresetAllowedForUse(personalOnly, { commercialShoot: true })).toThrow(PresetLicenseError);
    expect(() => assertPresetAllowedForUse(personalOnly, { commercialShoot: false })).not.toThrow();
  });

  it('indexes user XMP folder strictly outside the repository and refuses repo-internal output', () => {
    const xmpFolder = path.join(tmpDir, 'xmp-source');
    const indexFile = path.join(tmpDir, 'config', 'user-presets-index.json');
    fs.mkdirSync(xmpFolder, { recursive: true });
    fs.writeFileSync(path.join(xmpFolder, 'clean-portrait.xmp'), SAMPLE_SCALAR_XMP);

    const result = indexUserXmpFolder({ folderPath: xmpFolder, indexOutputPath: indexFile });
    expect(result.presets.length).toBe(1);
    expect(result.presets[0].name).toBe('Clean Portrait Film');
    expect(result.presets[0].redistribution_allowed).toBe(false);
    expect(fs.existsSync(indexFile)).toBe(true);

    expect(() => indexUserXmpFolder({
      folderPath: xmpFolder,
      indexOutputPath: path.resolve(process.cwd(), 'committed-index.json'),
    })).toThrow(/outside the repository/);
  });

  it('interpolates scalar Develop sliders within bounds and refuses non-100% amount on non-linear curves/AI masks', () => {
    const parsedScalar = parseXmpPreset(SAMPLE_SCALAR_XMP);
    const baseline = { Exposure2012: 0, Contrast2012: 0, Highlights2012: -10, Shadows2012: 0 };
    const half = interpolatePresetSettings(baseline, {
      name: parsedScalar.name,
      settings: parsedScalar.settings,
      has_non_identity_curve: parsedScalar.has_non_identity_curve,
      has_ai_masks: parsedScalar.has_ai_masks,
      has_custom_lut_profile: parsedScalar.has_custom_lut_profile,
    }, 50);

    expect(half.Exposure2012).toBe(0.2);
    expect(half.Contrast2012).toBe(-6);
    expect(half.Highlights2012).toBe(-20);
    expect(half.Shadows2012).toBe(12);
    expect(half.GrainAmount).toBe(9);

    expect(() => interpolatePresetSettings(baseline, { name: 'X', settings: parsedScalar.settings }, 120))
      .toThrow(/between 0 and 100/);

    const parsedCurved = parseXmpPreset(NON_LINEAR_CURVE_XMP);
    expect(parsedCurved.has_non_identity_curve).toBe(true);
    expect(() => interpolatePresetSettings(baseline, {
      name: parsedCurved.name,
      settings: parsedCurved.settings,
      has_non_identity_curve: true,
    }, 60)).toThrow(PresetInterpolationLimitError);
  });
});
