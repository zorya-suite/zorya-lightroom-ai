import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COLAB_DENOISE_GATE_ENV,
  COLAB_DENOISE_REQUEST_SCHEMA,
  COLAB_DENOISE_RESULT_SCHEMA,
  ColabDenoiseDisabledError,
  ColabDenoiseValidationError,
  exportColabDenoiseBundle,
  importColabDenoiseResults,
  parseColabDenoiseGate,
  resolveColabDenoiseContractConfig,
} from '../src/zorya/colab-denoise.js';
import {
  AiCostNotAuthorizedError,
  AiGateDisabledError,
  CloudAuthorizationError,
  type PerBatchCloudAuthorization,
} from '../src/zorya/model-router.js';
import { SecurityGuardError } from '../src/zorya/io-guard.js';

function makeAuth(batchId: string, overrides: Partial<PerBatchCloudAuthorization> = {}): PerBatchCloudAuthorization {
  return {
    authorized: true,
    batch_id: batchId,
    authorized_by: 'synthetic-operator',
    downscaled_preview_only: true,
    granted_at: '2027-01-01T12:00:00Z',
    ...overrides,
  };
}

function makeEnabledConfig() {
  return resolveColabDenoiseContractConfig({
    [COLAB_DENOISE_GATE_ENV]: 'true',
    ZORYA_AI_ENABLED: 'true',
    ZORYA_ALLOW_PAID_AI: 'true',
  });
}

describe('Zorya optional Colab heavy-denoise contract (synthetic)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zorya-colab-denoise-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('defaults every activation gate to false and hardcodes catalog/auto-upload to false', () => {
    expect(parseColabDenoiseGate(undefined)).toBe(false);
    expect(parseColabDenoiseGate('')).toBe(false);
    expect(parseColabDenoiseGate('false')).toBe(false);
    expect(parseColabDenoiseGate('0')).toBe(false);
    expect(parseColabDenoiseGate('true')).toBe(true);
    expect(parseColabDenoiseGate('1')).toBe(true);
    expect(() => parseColabDenoiseGate('maybe')).toThrow(ColabDenoiseValidationError);

    const cfg = resolveColabDenoiseContractConfig({});
    expect(cfg.colabDenoiseEnabled).toBe(false);
    expect(cfg.aiEnabled).toBe(false);
    expect(cfg.allowPaidCloud).toBe(false);
    expect(cfg.catalogWriteAllowed).toBe(false);
    expect(cfg.autoUploadAllowed).toBe(false);
    expect(cfg.maxPreviewEdge).toBe(1280);
  });

  it('enforces triple opt-in gates and per-batch consent before exporting', () => {
    const outPath = path.join(tmpDir, 'denoise-request.json');
    const items = [
      {
        photo_id: 'synth-001',
        shoot_type: 'night_event',
        preview: { base64Jpeg: 'ffd8ff', width: 1024, height: 683 },
        rawExif: { ISO: 6400, gpsLatitude: -23.5, ownerName: 'Synthetic Client' },
      },
    ];

    // 1. Colab gate OFF (default)
    expect(() =>
      exportColabDenoiseBundle({
        batchId: 'denoise-batch-1',
        outputFilePath: outPath,
        config: resolveColabDenoiseContractConfig({}),
        authorization: makeAuth('denoise-batch-1'),
        items,
      }),
    ).toThrow(ColabDenoiseDisabledError);

    // 2. Colab ON, AI gate OFF
    expect(() =>
      exportColabDenoiseBundle({
        batchId: 'denoise-batch-1',
        outputFilePath: outPath,
        config: resolveColabDenoiseContractConfig({
          [COLAB_DENOISE_GATE_ENV]: 'true',
        }),
        authorization: makeAuth('denoise-batch-1'),
        items,
      }),
    ).toThrow(AiGateDisabledError);

    // 3. Colab ON, AI gate ON, paid cost gate OFF
    expect(() =>
      exportColabDenoiseBundle({
        batchId: 'denoise-batch-1',
        outputFilePath: outPath,
        config: resolveColabDenoiseContractConfig({
          [COLAB_DENOISE_GATE_ENV]: 'true',
          ZORYA_AI_ENABLED: 'true',
        }),
        authorization: makeAuth('denoise-batch-1'),
        items,
      }),
    ).toThrow(AiCostNotAuthorizedError);

    // 4. All gates ON, missing or mismatched batch authorization
    expect(() =>
      exportColabDenoiseBundle({
        batchId: 'denoise-batch-1',
        outputFilePath: outPath,
        config: makeEnabledConfig(),
        authorization: makeAuth('other-batch'),
        items,
      }),
    ).toThrow(CloudAuthorizationError);

    expect(fs.existsSync(outPath)).toBe(false);
  });

  it('exports a sanitized bundle outside the repo and blocks overwrites, symlinks, and .lrcat paths', () => {
    const outPath = path.join(tmpDir, 'denoise-bundle.json');
    const result = exportColabDenoiseBundle({
      batchId: 'denoise-batch-2',
      outputFilePath: outPath,
      config: makeEnabledConfig(),
      authorization: makeAuth('denoise-batch-2'),
      items: [
        {
          photo_id: 'synth-101',
          shoot_type: 'portrait',
          preview: { base64Jpeg: 'ffd8', width: 1280, height: 853 },
          rawExif: {
            ISO: 3200,
            shutterSpeed: '1/125',
            gpsLatitude: 10.5,
            ownerName: 'Private Owner',
            copyright: 'Studio X',
          },
          currentLuminanceSmoothing: 15,
          currentColorNoiseReduction: 25,
        },
      ],
    });

    expect(result.bundle.schema).toBe(COLAB_DENOISE_REQUEST_SCHEMA);
    expect(result.bundle.secrets_included).toBe(false);
    expect(result.bundle.editing_only).toBe(true);
    expect(result.bundle.publishing_consent).toBe(false);
    expect(result.bundle.auto_upload).toBe(false);
    expect(result.bundle.catalog_write).toBe(false);

    const raw = fs.readFileSync(result.path, 'utf8');
    expect(raw).not.toContain('gpsLatitude');
    expect(raw).not.toContain('Private Owner');
    expect(raw).not.toContain('Studio X');
    expect(raw).toContain('"iso": 3200');

    // Blocks silent overwrite when overwrite is not true
    expect(() =>
      exportColabDenoiseBundle({
        batchId: 'denoise-batch-2',
        outputFilePath: outPath,
        config: makeEnabledConfig(),
        authorization: makeAuth('denoise-batch-2'),
        items: [
          {
            photo_id: 'synth-101',
            shoot_type: 'portrait',
            preview: { base64Jpeg: 'ffd8', width: 800, height: 600 },
          },
        ],
      }),
    ).toThrow(SecurityGuardError);

    // Blocks .lrcat paths
    expect(() =>
      exportColabDenoiseBundle({
        batchId: 'denoise-batch-2',
        outputFilePath: path.join(tmpDir, 'synthetic.lrcat', 'bundle.json'),
        config: makeEnabledConfig(),
        authorization: makeAuth('denoise-batch-2'),
        items: [
          {
            photo_id: 'synth-101',
            shoot_type: 'portrait',
            preview: { base64Jpeg: 'ffd8', width: 800, height: 600 },
          },
        ],
      }),
    ).toThrow(ColabDenoiseValidationError);

    // Blocks paths inside the repository
    expect(() =>
      exportColabDenoiseBundle({
        batchId: 'denoise-batch-2',
        outputFilePath: path.resolve(process.cwd(), 'colab-should-fail.json'),
        config: makeEnabledConfig(),
        authorization: makeAuth('denoise-batch-2'),
        items: [
          {
            photo_id: 'synth-101',
            shoot_type: 'portrait',
            preview: { base64Jpeg: 'ffd8', width: 800, height: 600 },
          },
        ],
      }),
    ).toThrow();

    // Blocks oversized previews (>1280px)
    expect(() =>
      exportColabDenoiseBundle({
        batchId: 'denoise-batch-2',
        outputFilePath: path.join(tmpDir, 'oversized.json'),
        config: makeEnabledConfig(),
        authorization: makeAuth('denoise-batch-2'),
        items: [
          {
            photo_id: 'synth-101',
            shoot_type: 'portrait',
            preview: { base64Jpeg: 'ffd8', width: 2048, height: 1365 },
          },
        ],
      }),
    ).toThrow();
  });

  it('validates imported Colab denoise results and rejects unknown fields, secrets, out-of-range values, and symlinks', () => {
    const validPath = path.join(tmpDir, 'results-valid.json');
    fs.writeFileSync(
      validPath,
      JSON.stringify({
        schema: COLAB_DENOISE_RESULT_SCHEMA,
        batch_id: 'denoise-batch-3',
        created_at: '2027-01-01T12:10:00Z',
        secrets_included: false,
        catalog_write: false,
        results: [
          {
            photo_id: 'synth-201',
            recommended_luminance_smoothing: 42,
            recommended_color_noise_reduction: 28,
            recommended_detail: 50,
            confidence: 0.91,
            notes: 'High ISO shadow noise reduced cleanly without smearing /Users/alice/raw/IMG_1.ARW',
          },
        ],
      }),
      'utf8',
    );

    const parsed = importColabDenoiseResults({
      batchId: 'denoise-batch-3',
      inputFilePath: validPath,
      expectedPhotoIds: ['synth-201'],
    });
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0].recommended_luminance_smoothing).toBe(42);
    expect(parsed.results[0].notes).not.toContain('/Users/alice/raw');
    expect(parsed.results[0].notes).toContain('<REDACTED_DIR>');

    // Unknown/secret field rejected
    const secretPath = path.join(tmpDir, 'results-secret.json');
    fs.writeFileSync(
      secretPath,
      JSON.stringify({
        schema: COLAB_DENOISE_RESULT_SCHEMA,
        batch_id: 'denoise-batch-3',
        created_at: '2027-01-01T12:10:00Z',
        secrets_included: false,
        catalog_write: false,
        api_key: 'never-allowed',
        results: [
          {
            photo_id: 'synth-201',
            recommended_luminance_smoothing: 40,
            recommended_color_noise_reduction: 25,
            confidence: 0.8,
          },
        ],
      }),
      'utf8',
    );
    expect(() =>
      importColabDenoiseResults({
        batchId: 'denoise-batch-3',
        inputFilePath: secretPath,
        expectedPhotoIds: ['synth-201'],
      }),
    ).toThrow(ColabDenoiseValidationError);

    // Out-of-range slider rejected
    const rangePath = path.join(tmpDir, 'results-range.json');
    fs.writeFileSync(
      rangePath,
      JSON.stringify({
        schema: COLAB_DENOISE_RESULT_SCHEMA,
        batch_id: 'denoise-batch-3',
        created_at: '2027-01-01T12:10:00Z',
        secrets_included: false,
        catalog_write: false,
        results: [
          {
            photo_id: 'synth-201',
            recommended_luminance_smoothing: 150,
            recommended_color_noise_reduction: 25,
            confidence: 0.8,
          },
        ],
      }),
      'utf8',
    );
    expect(() =>
      importColabDenoiseResults({
        batchId: 'denoise-batch-3',
        inputFilePath: rangePath,
        expectedPhotoIds: ['synth-201'],
      }),
    ).toThrow(ColabDenoiseValidationError);

    // Symlink rejected
    const linkPath = path.join(tmpDir, 'results-link.json');
    fs.symlinkSync(validPath, linkPath);
    expect(() =>
      importColabDenoiseResults({
        batchId: 'denoise-batch-3',
        inputFilePath: linkPath,
        expectedPhotoIds: ['synth-201'],
      }),
    ).toThrow(SecurityGuardError);
  });
});
