import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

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
