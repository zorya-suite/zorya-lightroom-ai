import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// PT-BR: Resolve a raiz do repositório sem depender de import.meta.url (compatível com Jest CJS e ESM).
// EN-GB: Resolves the repository root without import.meta.url (compatible with both Jest CJS and ESM).
// AI-CTX: Walks up from argv[1] and cwd looking for config/style-profile.default.json or plugin/LightroomMCP.lrplugin.
export function resolveRepoRoot(): string {
  const seeds = [
    process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : undefined,
    process.cwd(),
  ].filter((v): v is string => Boolean(v));

  for (const seed of seeds) {
    let dir = seed;
    for (;;) {
      if (
        fs.existsSync(path.join(dir, "config", "style-profile.default.json")) ||
        fs.existsSync(path.join(dir, "plugin", "LightroomMCP.lrplugin"))
      ) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  return path.basename(process.cwd()) === "server"
    ? path.resolve(process.cwd(), "..")
    : process.cwd();
}

const REPO_ROOT = resolveRepoRoot();

export function isPathInsideRepo(candidatePath: string, repoRoot: string = REPO_ROOT): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedRepo = path.resolve(repoRoot);
  const rel = path.relative(resolvedRepo, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function tokenFilePath(): string {
  const configured =
    process.env.LIGHTROOM_MCP_TOKEN_PATH ??
    path.join(os.homedir(), ".config", "lightroom-mcp", "token");
  if (isPathInsideRepo(configured)) {
    throw new Error(
      `LIGHTROOM_MCP_TOKEN_PATH (${configured}) resolves inside the repository (${REPO_ROOT}). ` +
        `Auth tokens must live outside the repository (e.g., ~/.config/lightroom-mcp/token).`,
    );
  }
  return configured;
}

export function readToken(): string {
  const p = tokenFilePath();
  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf8");
  } catch {
    throw new Error(
      `Lightroom MCP token file not found at ${p}. ` +
        `Open Lightroom and click 'Start Server' in Plug-in Manager to generate one.`,
    );
  }
  const token = raw.trim();
  if (!token) throw new Error(`Token file ${p} is empty`);
  return token;
}
