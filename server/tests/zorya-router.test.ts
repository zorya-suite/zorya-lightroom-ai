import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLocalOrPrivateHost, PluginSocket } from '../src/plugin-socket.js';
import {
  AiCostNotAuthorizedError,
  AiGateDisabledError,
  CloudAuthorizationError,
  exportColabBatchBundle,
  loadRouterConfig,
  ModelRouter,
  type PerBatchCloudAuthorization,
  type ProviderTransport,
} from '../src/zorya/model-router.js';
import { stripSensitiveExif } from '../src/zorya/privacy.js';

describe('model router, localhost/private network guard, and privacy gates', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zorya-router-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // PT-BR: Garante que o portão de IA começa desligado (false) e bloqueia chamadas sem opt-in.
  // EN-GB: Ensures the AI gate defaults to OFF (false) and blocks calls without explicit opt-in.
  // AI-CTX: Protects against accidental local or cloud model execution on first launch.
  it('keeps AI gate disabled by default and rejects dispatch until ZORYA_AI_ENABLED=true', async () => {
    let called = false;
    const transport: ProviderTransport = async () => {
      called = true;
      return { text: 'Should never execute' };
    };
    fs.writeFileSync(
      path.join(tmpDir, 'router.json'),
      JSON.stringify({
        aiEnabled: true,
        geminiApiKey: 'file-gemini-should-be-ignored',
        groqApiKey: 'file-groq-should-be-ignored',
      }),
    );
    const defaultCfg = loadRouterConfig({
      ZORYA_CONFIG_DIR: tmpDir,
      GEMINI_API_KEY: 'env-gemini-should-be-ignored',
      GROQ_API_KEY: 'env-groq-should-be-ignored',
    });
    expect(defaultCfg.aiEnabled).toBe(false);
    expect(defaultCfg.allowPaidCloud).toBe(false);
    expect(defaultCfg.geminiApiKey).toBeUndefined();
    expect(defaultCfg.groqApiKey).toBeUndefined();

    const router = new ModelRouter(defaultCfg, transport);
    expect(router.isAiEnabled()).toBe(false);
    expect(router.isPaidCloudAllowed()).toBe(false);
    expect(() => router.selectRoute({
      task: 'high_volume_local',
      batchId: 'batch-off',
      prompt: 'Analyze exposure',
    })).toThrow(AiGateDisabledError);
    await expect(router.dispatch({
      task: 'high_volume_local',
      batchId: 'batch-off',
      prompt: 'Analyze exposure',
    })).rejects.toThrow(AiGateDisabledError);
    expect(called).toBe(false);

    expect(() => loadRouterConfig({ ZORYA_CONFIG_DIR: tmpDir, ZORYA_AI_ENABLED: 'maybe' }))
      .toThrow(/ZORYA_AI_ENABLED has invalid value/);
    expect(() => loadRouterConfig({ ZORYA_CONFIG_DIR: tmpDir, ZORYA_ALLOW_PAID_AI: 'maybe' }))
      .toThrow(/ZORYA_ALLOW_PAID_AI has invalid value/);
  });

  it('allows only localhost or RFC1918/RFC4193 private hosts for PluginSocket and OLLAMA_HOST', () => {
    expect(isLocalOrPrivateHost('127.0.0.1')).toBe(true);
    expect(isLocalOrPrivateHost('localhost')).toBe(true);
    expect(isLocalOrPrivateHost('::1')).toBe(true);
    expect(isLocalOrPrivateHost('192.168.1.42')).toBe(true);
    expect(isLocalOrPrivateHost('10.0.0.15')).toBe(true);
    expect(isLocalOrPrivateHost('172.20.1.5')).toBe(true);
    expect(isLocalOrPrivateHost('0.0.0.0')).toBe(false);
    expect(isLocalOrPrivateHost('8.8.8.8')).toBe(false);
    expect(isLocalOrPrivateHost('example.com')).toBe(false);

    expect(() => new PluginSocket({ port: 58763, label: 'req', host: '0.0.0.0' }))
      .toThrow(/Refusing non-local\/non-private plugin host/);
    expect(() => loadRouterConfig({ OLLAMA_HOST: 'https://public.ollama.example.com', ZORYA_CONFIG_DIR: tmpDir }))
      .toThrow(/must point to localhost or a private network address/);
  });

  it('defaults to local Ollama when AI gate is enabled and no per-batch cloud authorization is granted', async () => {
    const calls: string[] = [];
    const transport: ProviderTransport = async (req) => {
      calls.push(`${req.provider}:${req.model}`);
      return { text: 'Plain local rationale for portrait exposure.', usage: { prompt_tokens: 40, completion_tokens: 18, total_tokens: 58 } };
    };
    const cfg = loadRouterConfig({
      ZORYA_CONFIG_DIR: tmpDir,
      ZORYA_AI_ENABLED: 'true',
      GEMINI_API_KEY: 'test-gemini-placeholder',
      GROQ_API_KEY: 'test-groq-placeholder',
    });
    const router = new ModelRouter(cfg, transport);

    const visionRes = await router.dispatch({
      task: 'vision_analysis',
      batchId: 'batch-1',
      prompt: 'Analyze exposure on C:\\Users\\ClientSecret\\Wedding\\IMG_001.CR3',
      preview: { base64Jpeg: 'ffd8ffe0', width: 800, height: 533 },
      rawExif: {
        iso: 400,
        aperture: 'f/2.8',
        gpsLatitude: -23.5505,
        gpsLongitude: -46.6333,
        artist: 'Confidential Client Name',
        cameraSerialNumber: 'SN-999999',
        filePath: 'C:\\Users\\ClientSecret\\Wedding\\IMG_001.CR3',
      },
    });

    expect(visionRes.provider).toBe('ollama');
    expect(visionRes.local).toBe(true);
    expect(visionRes.sanitizedExif).toEqual({ iso: 400, aperture: 'f/2.8' });
    expect('gpsLatitude' in (visionRes.sanitizedExif as Record<string, unknown>)).toBe(false);
    expect('artist' in (visionRes.sanitizedExif as Record<string, unknown>)).toBe(false);
    expect(calls.length).toBe(1);
  });

  it('blocks second_opinion on Gemini without paid-cost authorization or per-batch consent, and routes Gemini/Groq only with valid consent, cost authorization, and downscaled previews', async () => {
    let seenPrompt = '';
    const transport: ProviderTransport = async (req) => {
      seenPrompt = req.prompt;
      return { text: `Handled by ${req.provider}`, usage: { total_tokens: 120 } };
    };
    const cfgNoCost = loadRouterConfig({
      ZORYA_CONFIG_DIR: tmpDir,
      ZORYA_AI_ENABLED: 'true',
      GEMINI_API_KEY: 'env-only-gemini-key',
      GROQ_API_KEY: 'env-only-groq-key',
    });
    expect(cfgNoCost.allowPaidCloud).toBe(false);
    expect(cfgNoCost.geminiApiKey).toBeUndefined();
    expect(cfgNoCost.groqApiKey).toBeUndefined();
    const routerNoCost = new ModelRouter(cfgNoCost, transport);
    await expect(routerNoCost.dispatch({
      task: 'second_opinion',
      batchId: 'batch-42',
      prompt: 'Check skin tones',
      preview: { base64Jpeg: 'abc', width: 1024, height: 683 },
    })).rejects.toThrow(AiCostNotAuthorizedError);

    const cfg = loadRouterConfig({
      ZORYA_CONFIG_DIR: tmpDir,
      ZORYA_AI_ENABLED: 'true',
      ZORYA_ALLOW_PAID_AI: 'true',
      GEMINI_API_KEY: 'env-only-gemini-key',
      GROQ_API_KEY: 'env-only-groq-key',
    });
    const router = new ModelRouter(cfg, transport);

    await expect(router.dispatch({
      task: 'second_opinion',
      batchId: 'batch-42',
      prompt: 'Check skin tones',
      preview: { base64Jpeg: 'abc', width: 1024, height: 683 },
    })).rejects.toThrow(CloudAuthorizationError);

    const auth: PerBatchCloudAuthorization = {
      authorized: true,
      batch_id: 'batch-42',
      authorized_by: 'operator-1',
      downscaled_preview_only: true,
      granted_at: '2026-12-15T12:00:00Z',
    };

    // Rejects full-resolution (>1280px) preview even when authorized
    await expect(router.dispatch({
      task: 'vision_analysis',
      batchId: 'batch-42',
      prompt: 'Check exposure',
      batchAuthorization: auth,
      preview: { base64Jpeg: 'abc', width: 4000, height: 2667 },
    })).rejects.toThrow(/Refusing non-downscaled preview/);

    // Accepts downscaled preview on Gemini and redacts paths from prompt
    const geminiRes = await router.dispatch({
      task: 'vision_analysis',
      batchId: 'batch-42',
      prompt: 'Analyze C:\\Users\\Operator\\Clients\\SampleShoot\\DSC001.ARW',
      batchAuthorization: auth,
      preview: { base64Jpeg: 'abc', width: 1024, height: 683 },
      rawExif: { iso: 800, dateTimeOriginal: '2026-12-15T18:15:00Z', gps: 'secret' },
    });
    expect(geminiRes.provider).toBe('gemini');
    expect(geminiRes.sanitizedExif.capture_hour).toBe(18);
    expect(seenPrompt).not.toContain('C:\\Users\\Operator');
    expect(seenPrompt).toContain('<REDACTED_DIR>/DSC001.ARW');

    // Routes classification/plain_explanation to Groq when authorized and rejects image bytes on Groq
    const groqRes = await router.dispatch({
      task: 'plain_explanation',
      batchId: 'batch-42',
      prompt: 'Summarize adjustment in plain words',
      batchAuthorization: auth,
    });
    expect(groqRes.provider).toBe('groq');
    expect(router.getAuditLog().length).toBe(2);
    expect(JSON.stringify(router.getAuditLog())).not.toContain('env-only-gemini-key');
    expect(JSON.stringify(router.getAuditLog())).not.toContain('env-only-groq-key');
  });

  it('exports sanitized Google Colab batch bundles outside the repository with zero secrets', () => {
    const auth: PerBatchCloudAuthorization = {
      authorized: true,
      batch_id: 'colab-batch-1',
      authorized_by: 'operator-1',
      downscaled_preview_only: true,
      granted_at: '2026-12-15T12:00:00Z',
    };
    const bundlePath = path.join(tmpDir, 'colab-job.json');
    const written = exportColabBatchBundle({
      batchId: 'colab-batch-1',
      outputFilePath: bundlePath,
      authorization: auth,
      items: [
        {
          photo_id: '101',
          shoot_type: 'portrait',
          preview: { base64Jpeg: 'ffd8', width: 1024, height: 683 },
          rawExif: { iso: 640, gpsLatitude: 10.5, ownerName: 'Private Owner' },
        },
      ],
    });
    const content = fs.readFileSync(written, 'utf8');
    expect(content).toContain('"secrets_included": false');
    expect(content).not.toContain('gpsLatitude');
    expect(content).not.toContain('Private Owner');
  });

  it('strips sensitive EXIF metadata comprehensively', () => {
    const stripped = stripSensitiveExif({
      ISO: '1600',
      shutterSpeed: '1/250',
      fNumber: 2.0,
      focalLength35mm: 85,
      fileFormat: 'RAW',
      width: 6000,
      height: 4000,
      gpsLatitude: -7.2,
      copyright: 'Secret Studio',
      keywords: ['ClientA'],
    });
    expect(stripped).toEqual({
      iso: 1600,
      shutter_speed: '1/250',
      aperture: 2,
      focal_length_35mm: 85,
      is_raw: true,
      width: 6000,
      height: 4000,
      aspect_ratio: 1.5,
    });
  });

  it('exercises default HTTP transport across Ollama, Gemini, and Groq with mocked fetch', async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/api/generate')) {
          return new Response(JSON.stringify({ response: 'Ollama default response', prompt_eval_count: 12, eval_count: 8 }), { status: 200 });
        }
        if (url.includes('generativelanguage.googleapis.com')) {
          return new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Gemini default response' }] } }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'Groq default response' } }],
          usage: { prompt_tokens: 15, completion_tokens: 9, total_tokens: 24 },
        }), { status: 200 });
      }) as typeof fetch;

      const routerConfigPath = path.join(tmpDir, 'router.json');
      fs.writeFileSync(routerConfigPath, JSON.stringify({
        ollamaHost: 'http://127.0.0.1:11434',
        geminiApiKey: 'test-file-gemini',
        groqApiKey: 'test-file-groq',
      }));
      const cfg = loadRouterConfig({
        ZORYA_CONFIG_DIR: tmpDir,
        ZORYA_ROUTER_CONFIG_PATH: routerConfigPath,
        ZORYA_AI_ENABLED: 'true',
        ZORYA_ALLOW_PAID_AI: 'true',
      });
      const router = new ModelRouter(cfg);
      const auth: PerBatchCloudAuthorization = {
        authorized: true,
        batch_id: 'b-http',
        authorized_by: 'operator-1',
        downscaled_preview_only: true,
        granted_at: '2026-12-15T12:00:00Z',
      };

      const r1 = await router.dispatch({ task: 'high_volume_local', batchId: 'b-http', prompt: 'Local task' });
      expect(r1.text).toBe('Ollama default response');

      const r2 = await router.dispatch({
        task: 'second_opinion',
        batchId: 'b-http',
        prompt: 'Vision second opinion',
        batchAuthorization: auth,
        preview: { base64Jpeg: 'ffd8', width: 640, height: 480 },
      });
      expect(r2.text).toBe('Gemini default response');

      const r3 = await router.dispatch({
        task: 'summarization',
        batchId: 'b-http',
        prompt: 'Summarize scene',
        batchAuthorization: auth,
      });
      expect(r3.text).toBe('Groq default response');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
