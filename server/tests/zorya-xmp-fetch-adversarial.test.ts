import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
  AI_GATE_ENV,
  AI_PAID_COST_ENV,
  AiGateDisabledError,
  loadRouterConfig,
  ModelRouter,
  parseAiGate,
  parsePaidAiGate,
} from "../src/zorya/model-router.js";
import {
  PATH_B_ENABLED_ENV,
  REAL_CATALOG_ENV,
  REAL_PHOTOS_ENV,
  assertPathBOptIn,
  evaluatePathBGuards,
  parseGateOffByDefault,
} from "../src/zorya/path-b-guards.js";
import {
  COLAB_DENOISE_GATE_ENV,
  parseColabDenoiseGate,
} from "../src/zorya/colab-denoise.js";
import {
  MAX_XMP_BYTES,
  MAX_XMP_TAG_COUNT,
  SecurityGuardError,
  assertPathWithinBase,
  assertSafeXmpPayload,
} from "../src/zorya/io-guard.js";
import { parseXmpPreset } from "../src/zorya/preset-library.js";

describe("Adversarial XMP, fetch-blocking, and fail-closed gate tests", () => {
  const originalFetch = globalThis.fetch;
  let fetchSpy: ReturnType<typeof jest.fn>;
  let tmpDir: string;

  beforeEach(() => {
    fetchSpy = jest.fn(async () => {
      throw new Error("Network fetch must NEVER be called while gates are false");
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zorya-xmp-adv-"));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  describe("Fail-closed gates against missing, invalid, tampered, and wrong-type inputs", () => {
    it("defaults every gate to false when unset or empty", () => {
      expect(parseAiGate(undefined)).toBe(false);
      expect(parseAiGate("")).toBe(false);
      expect(parseAiGate("   ")).toBe(false);

      expect(parsePaidAiGate(undefined)).toBe(false);
      expect(parsePaidAiGate("")).toBe(false);

      expect(parseColabDenoiseGate(undefined)).toBe(false);
      expect(parseColabDenoiseGate("")).toBe(false);

      expect(parseGateOffByDefault(undefined, PATH_B_ENABLED_ENV)).toBe(false);
      expect(parseGateOffByDefault("", REAL_PHOTOS_ENV)).toBe(false);
      expect(parseGateOffByDefault("false", REAL_CATALOG_ENV)).toBe(false);
      expect(parseGateOffByDefault("0", REAL_CATALOG_ENV)).toBe(false);

      const snapshot = evaluatePathBGuards({});
      expect(snapshot.path_b_enabled).toBe(false);
      expect(snapshot.ai_enabled).toBe(false);
      expect(snapshot.paid_ai_allowed).toBe(false);
      expect(snapshot.real_photos_allowed).toBe(false);
      expect(snapshot.real_catalog_allowed).toBe(false);
      expect(snapshot.read_only).toBe(true);
      expect(snapshot.allowed_catalogs_locked).toBe(true);
      expect(snapshot.safe_defaults_intact).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("never activates gates from invalid strings or tampered router.json values", () => {
      const invalidValues = ["yes", "on", "enabled", "2", "-1", "true1", "false ", "null", "undefined", "{}", "[]"];
      for (const bad of invalidValues) {
        if (bad === "false ") {
          // trimmed "false" resolves to false
          expect(parseAiGate(bad)).toBe(false);
          expect(parsePaidAiGate(bad)).toBe(false);
          expect(parseColabDenoiseGate(bad)).toBe(false);
          expect(parseGateOffByDefault(bad, PATH_B_ENABLED_ENV)).toBe(false);
          continue;
        }
        expect(() => parseAiGate(bad)).toThrow();
        expect(() => parsePaidAiGate(bad)).toThrow();
        expect(() => parseColabDenoiseGate(bad)).toThrow();
        expect(() => parseGateOffByDefault(bad, PATH_B_ENABLED_ENV)).toThrow();
      }

      // Tampered router.json cannot flip aiEnabled or allowPaidCloud on
      const configDir = path.join(tmpDir, "config");
      fs.mkdirSync(configDir, { recursive: true });
      const tamperedValues: unknown[] = [true, "true", 1, "1", {}, [], null];
      for (const tampered of tamperedValues) {
        const cfgPath = path.join(configDir, "router.json");
        fs.writeFileSync(
          cfgPath,
          JSON.stringify({
            aiEnabled: tampered,
            allowPaidCloud: tampered,
            geminiApiKey: "fake-key-must-be-ignored",
            groqApiKey: "fake-key-must-be-ignored",
          }),
          "utf8",
        );
        const cfg = loadRouterConfig({
          ZORYA_CONFIG_DIR: configDir,
          [AI_GATE_ENV]: undefined,
          [AI_PAID_COST_ENV]: undefined,
        });
        expect(cfg.aiEnabled).toBe(false);
        expect(cfg.allowPaidCloud).toBe(false);
        expect(cfg.geminiApiKey).toBeUndefined();
        expect(cfg.groqApiKey).toBeUndefined();
      }

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("throws PathBGateDisabledError when Path B gate is false or absent", () => {
      expect(() => assertPathBOptIn({})).toThrow();
      expect(() => assertPathBOptIn({ [PATH_B_ENABLED_ENV]: "false" })).toThrow();
      expect(() => assertPathBOptIn({ [COLAB_DENOISE_GATE_ENV]: "true" })).toThrow();
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("Zero network/fetch and zero catalog/photo access when gates are false", () => {
    it("blocks ModelRouter.dispatch before any fetch or external I/O when AI gate is false", async () => {
      const config = loadRouterConfig({
        ZORYA_CONFIG_DIR: path.join(tmpDir, "empty-config"),
        [AI_GATE_ENV]: "false",
        [AI_PAID_COST_ENV]: "false",
      });

      const router = new ModelRouter(config);
      expect(router.isAiEnabled()).toBe(false);
      expect(router.isPaidCloudAllowed()).toBe(false);
      expect(() =>
        router.selectRoute({
          task: "high_volume_local",
          prompt: "Synthetic adversarial prompt",
          batchId: "batch-adv-01",
        }),
      ).toThrow(AiGateDisabledError);

      await expect(
        router.dispatch({
          task: "high_volume_local",
          prompt: "Synthetic adversarial prompt",
          batchId: "batch-adv-01",
          rawExif: { camera: "SyntheticCam" },
        }),
      ).rejects.toBeInstanceOf(AiGateDisabledError);

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("Adversarial XMP payloads fail closed", () => {
    it("rejects empty, whitespace, and non-string XMP inputs", () => {
      const badInputs: unknown[] = ["", "   \n\t  ", null, undefined, 123, {}, []];
      for (const bad of badInputs) {
        expect(() => assertSafeXmpPayload(bad as string)).toThrow(SecurityGuardError);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects XXE, DTD, SYSTEM/PUBLIC, xml-stylesheet, and custom entity payloads", () => {
      const payloads = [
        `<!DOCTYPE x [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><x:xmpmeta>&xxe;</x:xmpmeta>`,
        `<!DOCTYPE x SYSTEM "https://example.invalid/evil.dtd"><x:xmpmeta/>`,
        `<?xml-stylesheet type="text/xsl" href="https://example.invalid/evil.xsl"?><x:xmpmeta/>`,
        `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="&boom;"/></rdf:RDF></x:xmpmeta>`,
        `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="&#0;"/></rdf:RDF></x:xmpmeta>`,
        `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="ok\u0000bad"/></rdf:RDF></x:xmpmeta>`,
      ];
      for (const payload of payloads) {
        expect(() => assertSafeXmpPayload(payload)).toThrow(SecurityGuardError);
        expect(() => parseXmpPreset(payload, "adversarial")).toThrow(SecurityGuardError);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects oversized XMP payloads and tag bombs without network activity", () => {
      const oversized = `<x:xmpmeta>${"a".repeat(MAX_XMP_BYTES + 1)}</x:xmpmeta>`;
      expect(() => assertSafeXmpPayload(oversized)).toThrow(SecurityGuardError);

      const tagBomb = `<x:xmpmeta>${"<a/>".repeat(MAX_XMP_TAG_COUNT + 1)}</x:xmpmeta>`;
      expect(() => assertSafeXmpPayload(tagBomb)).toThrow(SecurityGuardError);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("handles truncated/malformed XMP and remote URLs inside attributes without fetching", () => {
      const truncated = `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="https://example.invalid/no-fetch" crs:Exposure2012="0.25"`;
      // Truncated XML contains no unsafe construct; parseXmpPreset must never fetch or throw unexpectedly on remote URLs
      const parsed = parseXmpPreset(truncated, "truncated-fallback");
      expect(parsed).toBeDefined();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("blocks POSIX and Windows backslash path traversal attempts", () => {
      const baseDir = path.join(tmpDir, "safe");
      fs.mkdirSync(baseDir, { recursive: true });
      const traversalTargets = ["../secret.xmp", "../../etc/passwd", "..\\secret.xmp", "nested/../../escape.xmp"];
      for (const target of traversalTargets) {
        expect(() => assertPathWithinBase(baseDir, target, "XMP adversarial path")).toThrow(SecurityGuardError);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
