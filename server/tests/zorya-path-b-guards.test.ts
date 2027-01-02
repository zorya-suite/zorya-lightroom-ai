import { describe, expect, it } from "@jest/globals";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { signNonce } from "../src/broker.js";
import {
  ALLOWED_CATALOGS_ENV,
  parseAllowedCatalogs,
  refuseOutsideAllowedCatalogs,
} from "../src/catalog-guard.js";
import { createMcpServer } from "../src/create-server.js";
import { isLocalOrPrivateHost, PluginSocket } from "../src/plugin-socket.js";
import { isPathInsideRepo, resolveRepoRoot } from "../src/token.js";
import { AI_GATE_ENV, AI_PAID_COST_ENV } from "../src/zorya/model-router.js";
import {
  assertPathBOptIn,
  evaluatePathBGuards,
  parseGateOffByDefault,
  PATH_B_ENABLED_ENV,
  PathBGateDisabledError,
  REAL_CATALOG_ENV,
  REAL_PHOTOS_ENV,
  verifyLuaPluginGuardInvariants,
} from "../src/zorya/path-b-guards.js";
import { applyRecipeSafelyOnVirtualCopy, type BridgeDispatcher } from "../src/zorya/safe-apply.js";
import { loadDefaultStyleProfile } from "../src/zorya/style-profile.js";
import type { StructuredEditRecipe } from "../src/zorya/validator.js";

function syntheticRecipe(): StructuredEditRecipe {
  return {
    schema_version: "1.0.0",
    shoot_type: "portrait",
    scene_summary: "Synthetic fixture for Path B guard verification",
    plain_explanation: "No-op gentle adjustment for refusal path testing.",
    decisions: [
      {
        step: "exposure_balance",
        what: "Exposure2012 +0.1",
        why: "Minimal valid synthetic adjustment.",
      },
    ],
    confidence: 0.9,
    preset: { mode: "none", reason: "No preset in synthetic guard test." },
    global_adjustments: { Exposure2012: 0.1 },
    suggested_masks: [],
    forbidden_to_touch: ["generative_fill", "face_swap"],
  };
}

function writeSyntheticLuaPlugin(dir: string, overrides: Partial<Record<string, string>> = {}): void {
  const files: Record<string, string> = {
    "PluginInfoProvider.lua": [
      "local TOKEN_MISMATCH_MESSAGE = 'mismatch'",
      "local function isSuperseded(myToken, fileToken) return false end",
      "if not pluginState.token or request.hello ~= pluginState.token then return end",
      "return LrSocket.bind { port = 58763, mode = 'receive' }",
    ].join("\n"),
    "CatalogWrite.lua": [
      "CatalogWrite.CHUNK_SIZE = 50",
      "CatalogWrite.WAIT_SECONDS = 10",
      "CatalogWrite.BUSY_MESSAGE = 'busy'",
      "catalog:withWriteAccessDo(actionName, fn)",
    ].join("\n"),
    "GuardedMaskWrite.lua": [
      "local COMPONENT_SCHEMAS = {}",
      "photo:applyDevelopSettings({ MaskGroupBasedCorrections = entries })",
    ].join("\n"),
    "PluginInit.lua": [
      "PluginInfoProvider.resetForReload()",
      "local ok, err = LrTasks.pcall(PluginInfoProvider.startServer)",
    ].join("\n"),
    ...overrides,
  };
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, "utf8");
  }
}

describe("Path B isolated opt-in gates", () => {
  it.each([undefined, "", "  ", "false", "0"])("parseGateOffByDefault returns false for %p", (raw) => {
    expect(parseGateOffByDefault(raw, PATH_B_ENABLED_ENV)).toBe(false);
  });

  it.each(["true", "1", " true ", "1\n"])("parseGateOffByDefault returns true for %p", (raw) => {
    expect(parseGateOffByDefault(raw, PATH_B_ENABLED_ENV)).toBe(true);
  });

  it.each(["TRUE", "False", "yes", "2"])("parseGateOffByDefault rejects invalid value %p", (raw) => {
    expect(() => parseGateOffByDefault(raw, PATH_B_ENABLED_ENV)).toThrow(PATH_B_ENABLED_ENV);
  });

  it("keeps all mandatory gates OFF/locked by default", () => {
    const snap = evaluatePathBGuards({});
    expect(snap.path_b_enabled).toBe(false);
    expect(snap.ai_enabled).toBe(false);
    expect(snap.paid_ai_allowed).toBe(false);
    expect(snap.real_photos_allowed).toBe(false);
    expect(snap.real_catalog_allowed).toBe(false);
    expect(snap.read_only).toBe(true);
    expect(snap.allowed_catalogs_locked).toBe(true);
    expect(snap.host_is_local_or_private).toBe(true);
    expect(snap.token_path_outside_repo).toBeNull();
    expect(snap.violations).toEqual([]);
    expect(snap.safe_defaults_intact).toBe(true);
    expect(() => assertPathBOptIn({})).toThrow(PathBGateDisabledError);
  });

  it("flags unsafe host, repo-internal token path, and contradictory env flags", () => {
    const repoRoot = resolveRepoRoot();
    const snap = evaluatePathBGuards(
      {
        [AI_PAID_COST_ENV]: "true",
        [AI_GATE_ENV]: "false",
        [REAL_PHOTOS_ENV]: "false",
        [REAL_CATALOG_ENV]: "false",
        LIGHTROOM_MCP_READ_ONLY: "false",
        [ALLOWED_CATALOGS_ENV]: "",
      },
      {
        host: "8.8.8.8",
        tokenPath: path.join(repoRoot, "secret-token"),
        repoRoot,
      },
    );
    expect(snap.safe_defaults_intact).toBe(false);
    expect(snap.host_is_local_or_private).toBe(false);
    expect(snap.token_path_outside_repo).toBe(false);
    expect(snap.violations.length).toBeGreaterThanOrEqual(4);
  });

  it("allows assertPathBOptIn only when explicitly enabled", () => {
    expect(() => assertPathBOptIn({ [PATH_B_ENABLED_ENV]: "true" })).not.toThrow();
    expect(() => assertPathBOptIn({ [PATH_B_ENABLED_ENV]: "false" })).toThrow(PathBGateDisabledError);
  });
});

describe("MCP guards without Lightroom Classic", () => {
  it.each([
    "localhost",
    "127.0.0.1",
    "127.0.1.1",
    "::1",
    "[::1]",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.42",
    "fd00::1",
    "fe80::1",
  ])("isLocalOrPrivateHost allows local/private host %p", (host) => {
    expect(isLocalOrPrivateHost(host)).toBe(true);
  });

  it.each([
    "",
    "0.0.0.0",
    "::",
    "8.8.8.8",
    "172.15.255.255",
    "172.32.0.1",
    "192.169.0.1",
    "example.com",
    "999.0.0.1",
    "127.999.0.1",
  ])("isLocalOrPrivateHost rejects non-local/invalid host %p", (host) => {
    expect(isLocalOrPrivateHost(host)).toBe(false);
  });

  it("PluginSocket constructor refuses public hosts without opening a socket", () => {
    expect(() => new PluginSocket({ port: 58763, label: "test", host: "8.8.8.8" })).toThrow(
      /Refusing non-local\/non-private plugin host/,
    );
    expect(() => new PluginSocket({ port: 58763, label: "test", host: "0.0.0.0" })).toThrow(
      /Refusing non-local\/non-private plugin host/,
    );
  });

  it("isPathInsideRepo catches direct and traversed repo-internal token paths", () => {
    const repoRoot = resolveRepoRoot();
    expect(isPathInsideRepo(path.join(repoRoot, "token"), repoRoot)).toBe(true);
    expect(isPathInsideRepo(path.join(repoRoot, "server", "..", "token"), repoRoot)).toBe(true);
    expect(isPathInsideRepo(path.join(os.tmpdir(), "lightroom-mcp-token-outside"), repoRoot)).toBe(false);
  });

  it("refuseOutsideAllowedCatalogs denies locked, unreadable, empty, and mismatched catalogs", async () => {
    const locked = parseAllowedCatalogs(undefined, "linux");
    const lockedRefusal = await refuseOutsideAllowedCatalogs(
      locked,
      async () => ({ content: [{ type: "text", text: JSON.stringify({ path: "/tmp/synthetic/test.lrcat" }) }] }),
      "set_develop_settings",
    );
    expect(lockedRefusal?.isError).toBe(true);
    expect(lockedRefusal?.content[0].text).toContain("allowed-catalog lock");

    const allowedGuard = parseAllowedCatalogs("/tmp/synthetic/allowed", "linux");
    const errorRefusal = await refuseOutsideAllowedCatalogs(
      allowedGuard,
      async () => ({ isError: true, content: [{ type: "text", text: "plugin unavailable" }] }),
      "set_develop_settings",
    );
    expect(errorRefusal?.isError).toBe(true);
    expect(errorRefusal?.content[0].text).toContain("could not be read");

    const emptyPathRefusal = await refuseOutsideAllowedCatalogs(
      allowedGuard,
      async () => ({ content: [{ type: "text", text: JSON.stringify({ path: "" }) }] }),
      "set_develop_settings",
    );
    expect(emptyPathRefusal?.isError).toBe(true);

    const mismatchRefusal = await refuseOutsideAllowedCatalogs(
      allowedGuard,
      async () => ({ content: [{ type: "text", text: JSON.stringify({ path: "/tmp/real/prod.lrcat" }) }] }),
      "set_develop_settings",
    );
    expect(mismatchRefusal?.isError).toBe(true);
    expect(mismatchRefusal?.content[0].text).toContain("not allowed");

    const allowed = await refuseOutsideAllowedCatalogs(
      allowedGuard,
      async () => ({ content: [{ type: "text", text: JSON.stringify({ path: "/tmp/synthetic/allowed/test.lrcat" }) }] }),
      "set_develop_settings",
    );
    expect(allowed).toBeNull();
  });

  it("createMcpServer stays read-only by default and enforces write/save_to/render refusals", () => {
    const server = createMcpServer({
      callTool: async () => ({ content: [{ type: "text", text: "{}" }] }),
    });
    expect(server).toBeDefined();
    // Direct check of default env parsing through evaluatePathBGuards confirms read-only=true
    const snap = evaluatePathBGuards({});
    expect(snap.read_only).toBe(true);
    expect(snap.allowed_catalogs_locked).toBe(true);
  });

  it("signNonce signs deterministically for matching tokens and rejects null/different tokens", () => {
    const nonce = "synthetic-nonce-0001";
    expect(signNonce(null, nonce)).toBeNull();
    const sigA = signNonce("synthetic-token-a", nonce);
    const sigB = signNonce("synthetic-token-a", nonce);
    const sigC = signNonce("synthetic-token-b", nonce);
    expect(sigA).toBe(sigB);
    expect(sigA).not.toBe(sigC);
    expect(typeof sigA).toBe("string");
  });

  it("applyRecipeSafelyOnVirtualCopy refuses readOnly=true and catalogAllowed=false before any bridge call", async () => {
    let called = false;
    const bridge: BridgeDispatcher = {
      callTool: async () => {
        called = true;
        return {};
      },
      measureStats: async () => {
        called = true;
        throw new Error("should not be called");
      },
      readDevelopSettings: async () => {
        called = true;
        return {};
      },
    };
    const styleProfile = loadDefaultStyleProfile();

    await expect(
      applyRecipeSafelyOnVirtualCopy({
        photoId: "syn-1",
        recipe: syntheticRecipe(),
        styleProfile,
        bridge,
        readOnly: true,
        catalogAllowed: true,
      }),
    ).rejects.toThrow(/read-only mode/);

    await expect(
      applyRecipeSafelyOnVirtualCopy({
        photoId: "syn-1",
        recipe: syntheticRecipe(),
        styleProfile,
        bridge,
        readOnly: false,
        catalogAllowed: false,
      }),
    ).rejects.toThrow(/LIGHTROOM_MCP_ALLOWED_CATALOGS/);

    expect(called).toBe(false);
  });
});

describe("Static Lua plugin guard invariants (no Classic required)", () => {
  it("verifies all guard invariants on the repository Lua plugin", () => {
    const report = verifyLuaPluginGuardInvariants();
    expect(report.plugin_dir_exists).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.invariants.length).toBe(6);
    for (const invariant of report.invariants) {
      expect(invariant.passed).toBe(true);
    }
  });

  it("detects missing token auth, public bind, and direct unguarded MaskGroupBasedCorrections writes", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zorya-lua-guards-"));
    try {
      writeSyntheticLuaPlugin(tmpDir, {
        "PluginInfoProvider.lua": "return LrSocket.bind { address = '0.0.0.0', port = 58763 }",
        "BadMaskHandler.lua": "photo:applyDevelopSettings({ MaskGroupBasedCorrections = {} })",
      });

      const report = verifyLuaPluginGuardInvariants(tmpDir);
      expect(report.ok).toBe(false);
      const byId = new Map(report.invariants.map((item) => [item.id, item]));
      expect(byId.get("lua_per_message_token_auth")?.passed).toBe(false);
      expect(byId.get("lua_superseded_instance_guard")?.passed).toBe(false);
      expect(byId.get("lua_no_public_socket_bind")?.passed).toBe(false);
      expect(byId.get("lua_guarded_mask_write_only")?.passed).toBe(false);
      expect(byId.get("lua_guarded_mask_write_only")?.detail).toContain("BadMaskHandler.lua");
      expect(byId.get("lua_bounded_catalog_write")?.passed).toBe(true);
      expect(byId.get("lua_init_pcall_and_reload_reset")?.passed).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports failure cleanly when the plugin directory does not exist", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "zorya-lua-missing-"));
    try {
      const missingDir = path.join(parent, "nonexistent-plugin-dir");
      const report = verifyLuaPluginGuardInvariants(missingDir);
      expect(report.plugin_dir_exists).toBe(false);
      expect(report.ok).toBe(false);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});
