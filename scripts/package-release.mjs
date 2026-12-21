#!/usr/bin/env node
// PT-BR: Gera pacote de release local e reproduzível separando o servidor agnóstico do plugin Lua Classic.
// EN-GB: Builds a local reproducible release package separating the host-agnostic server from the Classic Lua plugin.
// AI-CTX: No paid signing, no external publish; supports --check for CI/verification without writing dist-release/.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checkOnly = process.argv.includes("--check");

function readVersion() {
  const pkgPath = path.join(repoRoot, "server", "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (!pkg?.version || typeof pkg.version !== "string") {
    throw new Error("Could not read version from server/package.json");
  }
  return pkg.version;
}

function assertExists(relPath) {
  const full = path.join(repoRoot, relPath);
  if (!fs.existsSync(full)) {
    throw new Error(`Required release artifact missing: ${relPath}`);
  }
  return full;
}

// PT-BR: Verifica consistência de versão e presença dos artefatos essenciais antes de empacotar.
// EN-GB: Verifies version consistency and presence of essential artifacts before packaging.
// AI-CTX: Fails fast if server/dist has not been built or required docs/plugin files are missing.
execFileSync(process.execPath, [path.join(repoRoot, "scripts", "bump-version.mjs"), "--check"], {
  stdio: "inherit",
});

const version = readVersion();
const requiredPaths = [
  "server/dist/index.js",
  // PT-BR: Garante presença do binário local do Caminho A no pacote agnóstico.
  // EN-GB: Ensures the Path A local round-trip binary is present in the host-agnostic package.
  // AI-CTX: Validates Path A CLI build output alongside the MCP server entrypoint.
  "server/dist/roundtrip-bin.js",
  "server/package.json",
  "server/package-lock.json",
  "config/style-profile.default.json",
  "presets/bundled/emulsion-mit/manifest.json",
  "plugin/LightroomMCP.lrplugin/Info.lua",
  "docs/INSTALL_NITRO5.md",
  "docs/AGENT_CONTEXT.md",
  "docs/WINDOWS_MANUAL_TEST_CHECKLIST.md",
  "README.md",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
];

for (const rel of requiredPaths) {
  assertExists(rel);
}

if (checkOnly) {
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: "check",
        version,
        verified_paths: requiredPaths.length,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const releaseName = `zorya-lightroom-ai-v${version}`;
const outDir = path.join(repoRoot, "dist-release", releaseName);
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

function copyItem(srcRel, destRel) {
  const src = path.join(repoRoot, srcRel);
  const dest = path.join(outDir, destRel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

// Host-agnostic server, recipe engine, validator, presets, and licenses
copyItem("server/dist", "host-agnostic-server/dist");
copyItem("server/package.json", "host-agnostic-server/package.json");
copyItem("server/package-lock.json", "host-agnostic-server/package-lock.json");
copyItem("config/style-profile.default.json", "host-agnostic-server/config/style-profile.default.json");
copyItem("presets/bundled/emulsion-mit", "host-agnostic-server/presets/bundled/emulsion-mit");
copyItem("LICENSE", "host-agnostic-server/LICENSE");
copyItem("THIRD_PARTY_NOTICES.md", "host-agnostic-server/THIRD_PARTY_NOTICES.md");

// Lightroom Classic Lua SDK plugin (NOT compatible with Adobe Lightroom desktop/cloud)
copyItem("plugin/LightroomMCP.lrplugin", "lightroom-classic-lua-plugin/LightroomMCP.lrplugin");

// Documentation
copyItem("docs/INSTALL_NITRO5.md", "docs/INSTALL_NITRO5.md");
copyItem("docs/AGENT_CONTEXT.md", "docs/AGENT_CONTEXT.md");
copyItem("docs/WINDOWS_MANUAL_TEST_CHECKLIST.md", "docs/WINDOWS_MANUAL_TEST_CHECKLIST.md");
copyItem("README.md", "README.md");

function collectFiles(dir, base = dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(full, base));
    } else if (entry.isFile()) {
      files.push(path.relative(base, full).replaceAll("\\", "/"));
    }
  }
  return files;
}

// PT-BR: Gera SHA256SUMS.txt determinístico para verificação de integridade offline.
// EN-GB: Generates deterministic SHA256SUMS.txt for offline integrity verification.
// AI-CTX: No external signing service required; local checksums cover every packaged file.
const packagedFiles = collectFiles(outDir);
const checksumLines = packagedFiles.map((rel) => {
  const hash = createHash("sha256").update(fs.readFileSync(path.join(outDir, rel))).digest("hex");
  return `${hash}  ${rel}`;
});
fs.writeFileSync(path.join(outDir, "SHA256SUMS.txt"), checksumLines.join("\n") + "\n", "utf8");

console.log(
  JSON.stringify(
    {
      ok: true,
      mode: "package",
      version,
      output_dir: path.relative(repoRoot, outDir).replaceAll("\\", "/"),
      file_count: packagedFiles.length,
    },
    null,
    2,
  ),
);
