import fs from "node:fs";
import path from "node:path";
import { ALLOWED_CATALOGS_ENV, parseAllowedCatalogs, type CatalogGuard } from "../catalog-guard.js";
import { isLocalOrPrivateHost } from "../plugin-socket.js";
import { parseReadOnly } from "../read-only.js";
import { isPathInsideRepo, resolveRepoRoot } from "../token.js";
import { MAX_MANIFEST_JSON_BYTES, readTextFileSafe } from "./io-guard.js";
import { AI_GATE_ENV, AI_PAID_COST_ENV, parseAiGate, parsePaidAiGate } from "./model-router.js";

// PT-BR: Variáveis de ambiente opt-in do Caminho B (plugin Lua + MCP), todas desligadas por padrão.
// EN-GB: Opt-in environment gates for Path B (Lua plugin + MCP), all disabled by default.
// AI-CTX: Keeps Lightroom Classic bridge, AI, cost, real photos, and real catalogs locked unless explicitly opted in.
export const PATH_B_ENABLED_ENV = "ZORYA_PATH_B_ENABLED";
export const REAL_PHOTOS_ENV = "ZORYA_ALLOW_REAL_PHOTOS";
export const REAL_CATALOG_ENV = "ZORYA_ALLOW_REAL_CATALOG";

const DEFAULT_PLUGIN_HOST = "127.0.0.1";
const MAX_LUA_FILE_BYTES = MAX_MANIFEST_JSON_BYTES;

export class PathBGateDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathBGateDisabledError";
  }
}

export interface PathBGuardEvaluationOptions {
  host?: string;
  tokenPath?: string;
  repoRoot?: string;
  platform?: NodeJS.Platform;
}

export interface PathBGuardSnapshot {
  path_b_enabled: boolean;
  ai_enabled: boolean;
  paid_ai_allowed: boolean;
  real_photos_allowed: boolean;
  real_catalog_allowed: boolean;
  read_only: boolean;
  allowed_catalogs_locked: boolean;
  allowed_catalogs_guard: CatalogGuard;
  host: string;
  host_is_local_or_private: boolean;
  token_path_outside_repo: boolean | null;
  violations: string[];
  safe_defaults_intact: boolean;
}

export interface LuaPluginGuardInvariant {
  id: string;
  file: string;
  passed: boolean;
  detail: string;
}

export interface LuaPluginGuardReport {
  plugin_dir_exists: boolean;
  ok: boolean;
  invariants: LuaPluginGuardInvariant[];
}

// PT-BR: Interpreta flags booleanas fail-closed (desligadas por padrão).
// EN-GB: Parses fail-closed boolean gates (disabled by default).
// AI-CTX: Accepts only explicit true/1/false/0; unset or empty always resolves to false.
export function parseGateOffByDefault(raw: string | undefined, envName: string): boolean {
  const value = raw?.trim() ?? "";
  if (value === "" || value === "false" || value === "0") return false;
  if (value === "true" || value === "1") return true;
  throw new Error(`${envName} has invalid value "${value}". Accepted values: true, 1, false, 0; unset or empty means false.`);
}

// PT-BR: Avalia todos os guardas obrigatórios do Caminho B sem conectar ao Lightroom Classic.
// EN-GB: Evaluates all mandatory Path B guards without connecting to Lightroom Classic.
// AI-CTX: Composes existing MCP guards (read-only, allowed catalogs, host restriction, token location) with Zorya opt-in gates.
export function evaluatePathBGuards(
  env: NodeJS.ProcessEnv = process.env,
  options: PathBGuardEvaluationOptions = {},
): PathBGuardSnapshot {
  const platform = options.platform ?? process.platform;
  const repoRoot = options.repoRoot ?? resolveRepoRoot();
  const host = options.host ?? DEFAULT_PLUGIN_HOST;

  const pathBEnabled = parseGateOffByDefault(env[PATH_B_ENABLED_ENV], PATH_B_ENABLED_ENV);
  const aiEnabled = parseAiGate(env[AI_GATE_ENV]);
  const paidAiAllowed = parsePaidAiGate(env[AI_PAID_COST_ENV]);
  const realPhotosAllowed = parseGateOffByDefault(env[REAL_PHOTOS_ENV], REAL_PHOTOS_ENV);
  const realCatalogAllowed = parseGateOffByDefault(env[REAL_CATALOG_ENV], REAL_CATALOG_ENV);
  const readOnly = parseReadOnly(env.LIGHTROOM_MCP_READ_ONLY);
  const allowedCatalogsGuard = parseAllowedCatalogs(env[ALLOWED_CATALOGS_ENV], platform);
  const allowedCatalogsLocked = Boolean(allowedCatalogsGuard.lockedByDefault || allowedCatalogsGuard.rules.length === 0);
  const hostIsLocalOrPrivate = isLocalOrPrivateHost(host);

  const tokenPath = options.tokenPath ?? env.LIGHTROOM_MCP_TOKEN_PATH;
  const tokenPathOutsideRepo = tokenPath === undefined || tokenPath.trim() === ""
    ? null
    : !isPathInsideRepo(tokenPath, repoRoot);

  const violations: string[] = [];
  if (!hostIsLocalOrPrivate) {
    violations.push(`Plugin host "${host}" is not local or private RFC1918/RFC4193.`);
  }
  if (tokenPathOutsideRepo === false) {
    violations.push("Token path resolves inside the repository.");
  }
  if (paidAiAllowed && !aiEnabled) {
    violations.push(`${AI_PAID_COST_ENV}=true has no effect while ${AI_GATE_ENV}=false.`);
  }
  if (!readOnly && allowedCatalogsLocked) {
    violations.push(`Read-only is disabled while ${ALLOWED_CATALOGS_ENV} is empty (catalog lock still blocks writes).`);
  }

  return {
    path_b_enabled: pathBEnabled,
    ai_enabled: aiEnabled,
    paid_ai_allowed: paidAiAllowed,
    real_photos_allowed: realPhotosAllowed,
    real_catalog_allowed: realCatalogAllowed,
    read_only: readOnly,
    allowed_catalogs_locked: allowedCatalogsLocked,
    allowed_catalogs_guard: allowedCatalogsGuard,
    host,
    host_is_local_or_private: hostIsLocalOrPrivate,
    token_path_outside_repo: tokenPathOutsideRepo,
    violations,
    safe_defaults_intact:
      !pathBEnabled &&
      !aiEnabled &&
      !paidAiAllowed &&
      !realPhotosAllowed &&
      !realCatalogAllowed &&
      readOnly &&
      allowedCatalogsLocked &&
      hostIsLocalOrPrivate &&
      tokenPathOutsideRepo !== false,
  };
}

// PT-BR: Exige opt-in explícito para qualquer execução do Caminho B (mantido desligado por padrão).
// EN-GB: Requires explicit opt-in for any Path B execution (kept disabled by default).
// AI-CTX: Throws PathBGateDisabledError whenever ZORYA_PATH_B_ENABLED is not explicitly enabled.
export function assertPathBOptIn(env: NodeJS.ProcessEnv = process.env): void {
  if (!parseGateOffByDefault(env[PATH_B_ENABLED_ENV], PATH_B_ENABLED_ENV)) {
    throw new PathBGateDisabledError(
      `Path B (Lightroom Classic Lua plugin + MCP bridge) is disabled by default. Set ${PATH_B_ENABLED_ENV}=true only when explicitly authorized.`,
    );
  }
}

function readLuaFile(pluginDir: string, fileName: string): string {
  const fullPath = path.join(pluginDir, fileName);
  return readTextFileSafe(fullPath, {
    baseDir: pluginDir,
    maxBytes: MAX_LUA_FILE_BYTES,
    label: `Lua plugin file ${fileName}`,
  });
}

// PT-BR: Verifica estaticamente os guardas do plugin Lua sem depender do Lightroom Classic ou runtime Lua.
// EN-GB: Statically verifies Lua plugin security guards without requiring Lightroom Classic or a Lua runtime.
// AI-CTX: Uses readTextFileSafe (symlink/size-cap guarded) to confirm auth, bind, write-timeout, and mask-write invariants.
export function verifyLuaPluginGuardInvariants(
  pluginDir: string = path.join(resolveRepoRoot(), "plugin", "LightroomMCP.lrplugin"),
): LuaPluginGuardReport {
  if (!fs.existsSync(pluginDir) || !fs.statSync(pluginDir).isDirectory()) {
    return {
      plugin_dir_exists: false,
      ok: false,
      invariants: [
        {
          id: "plugin_dir_exists",
          file: pluginDir,
          passed: false,
          detail: "Lua plugin directory not found.",
        },
      ],
    };
  }

  const invariants: LuaPluginGuardInvariant[] = [];
  const check = (id: string, file: string, fn: () => { passed: boolean; detail: string }): void => {
    try {
      const result = fn();
      invariants.push({ id, file, ...result });
    } catch (err) {
      invariants.push({
        id,
        file,
        passed: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  };

  check("lua_per_message_token_auth", "PluginInfoProvider.lua", () => {
    const src = readLuaFile(pluginDir, "PluginInfoProvider.lua");
    const hasCheck = src.includes("request.hello ~= pluginState.token");
    const hasMessage = src.includes("TOKEN_MISMATCH_MESSAGE");
    return {
      passed: hasCheck && hasMessage,
      detail: hasCheck && hasMessage
        ? "Per-message token authentication check and mismatch error present."
        : "Missing request.hello token check or TOKEN_MISMATCH_MESSAGE.",
    };
  });

  check("lua_superseded_instance_guard", "PluginInfoProvider.lua", () => {
    const src = readLuaFile(pluginDir, "PluginInfoProvider.lua");
    const passed = src.includes("local function isSuperseded(");
    return {
      passed,
      detail: passed
        ? "Superseded-instance reload guard (isSuperseded) present."
        : "Missing isSuperseded reload guard.",
    };
  });

  check("lua_no_public_socket_bind", "PluginInfoProvider.lua", () => {
    const src = readLuaFile(pluginDir, "PluginInfoProvider.lua");
    const hasPublicBind = /\b(?:address|host)\s*=\s*["'](?:0\.0\.0\.0|::)["']/.test(src);
    const hasBind = src.includes("LrSocket.bind");
    return {
      passed: hasBind && !hasPublicBind,
      detail: !hasBind
        ? "Missing expected LrSocket.bind calls."
        : hasPublicBind
          ? "Found LrSocket.bind with wildcard public address (0.0.0.0 or ::)."
          : "LrSocket.bind calls do not bind wildcard public addresses.",
    };
  });

  check("lua_bounded_catalog_write", "CatalogWrite.lua", () => {
    const src = readLuaFile(pluginDir, "CatalogWrite.lua");
    const passed =
      src.includes("CatalogWrite.WAIT_SECONDS") &&
      src.includes("CatalogWrite.CHUNK_SIZE") &&
      src.includes("CatalogWrite.BUSY_MESSAGE") &&
      src.includes("withWriteAccessDo");
    return {
      passed,
      detail: passed
        ? "CatalogWrite defines bounded timeout, chunk size, and busy refusal message."
        : "Missing WAIT_SECONDS, CHUNK_SIZE, BUSY_MESSAGE, or withWriteAccessDo in CatalogWrite.lua.",
    };
  });

  check("lua_guarded_mask_write_only", "GuardedMaskWrite.lua", () => {
    const guardedSrc = readLuaFile(pluginDir, "GuardedMaskWrite.lua");
    const hasGuardedApply = guardedSrc.includes("MaskGroupBasedCorrections = entries");
    const hasSchema = guardedSrc.includes("COMPONENT_SCHEMAS");

    const entries = fs.readdirSync(pluginDir).filter((name) => name.endsWith(".lua") && name !== "GuardedMaskWrite.lua");
    const directWriters: string[] = [];
    for (const fileName of entries) {
      const content = readLuaFile(pluginDir, fileName);
      if (/applyDevelopSettings\s*\(\s*\{[^}]*MaskGroupBasedCorrections/.test(content)) {
        directWriters.push(fileName);
      }
    }

    const passed = hasGuardedApply && hasSchema && directWriters.length === 0;
    return {
      passed,
      detail: passed
        ? "Only GuardedMaskWrite.lua writes MaskGroupBasedCorrections with schema checks."
        : directWriters.length > 0
          ? `Direct MaskGroupBasedCorrections writes found outside GuardedMaskWrite.lua: ${directWriters.join(", ")}.`
          : "Missing schema check or guarded write in GuardedMaskWrite.lua.",
    };
  });

  check("lua_init_pcall_and_reload_reset", "PluginInit.lua", () => {
    const src = readLuaFile(pluginDir, "PluginInit.lua");
    const passed =
      src.includes("PluginInfoProvider.resetForReload()") &&
      src.includes("LrTasks.pcall(PluginInfoProvider.startServer)");
    return {
      passed,
      detail: passed
        ? "PluginInit resets stale state on reload and guards auto-start with LrTasks.pcall."
        : "Missing resetForReload or guarded LrTasks.pcall(startServer) in PluginInit.lua.",
    };
  });

  return {
    plugin_dir_exists: true,
    ok: invariants.every((item) => item.passed),
    invariants,
  };
}
