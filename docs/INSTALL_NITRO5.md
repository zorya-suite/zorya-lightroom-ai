# Acer Nitro 5 (AN515-44) Setup & Compatibility Guide

> **Critical Compatibility Notice — Adobe Lightroom Desktop vs. Lightroom Classic:**
> **Adobe Lightroom desktop (normal / cloud-based)** does **NOT** support Lua `.lrplugin` / `.lrdevplugin` plugins or the Lightroom Classic SDK (`LrSdk`).
> Only **Adobe Lightroom Classic** loads `plugin/LightroomMCP.lrplugin/`.
> Never attempt to install a `.lrplugin` bundle into Adobe Lightroom desktop — it has no Plug-in Manager and cannot run Lua SDK scripts.

---

## 1. Host-Agnostic Core vs. Lightroom Classic Lua SDK

| Component | Path in Repository | Requires Lightroom Classic (`LrSdk`)? | Works with Lightroom Desktop? |
| --- | --- | --- | --- |
| **Path A Local Round-Trip CLI (`npm run roundtrip`)** | `server/src/zorya/roundtrip.ts`, `server/src/roundtrip-bin.ts` | No (host-agnostic) | **Yes** (evaluates one exported JPEG/TIFF or recipe JSON, emits report + `.xmp` proposal) |
| **Zorya Recipe Engine & 11-Criterion Quality Rubric** | `server/src/zorya/recipe-engine.ts` | No (host-agnostic) | Yes (via exported/watched JPEG/TIFF/XMP round-trip) |
| **Strict Local Recipe Validator** | `server/src/zorya/validator.ts` | No (host-agnostic) | Yes |
| **Preset Library & Local XMP Indexer** | `server/src/zorya/preset-library.ts`, `presets/bundled/emulsion-mit/` | No (host-agnostic) | Yes (indexes local `.xmp` files outside repo) |
| **Privacy-Gated Model Router (`ZORYA_AI_ENABLED=false` default)** | `server/src/zorya/model-router.ts`, `server/src/zorya/privacy.ts` | No (host-agnostic) | Yes |
| **Sanitized Markdown & JSON Batch Reports (incl. Path A scene batch)** | `server/src/zorya/batch-report.ts` | No (host-agnostic) | Yes |
| **Optional Colab Heavy-Denoise Contract (`ZORYA_COLAB_DENOISE_ENABLED=false` default)** | `server/src/zorya/colab-denoise.ts` | No (host-agnostic) | Yes (file-based opt-in contract only; disabled by default) |
| **Path B Guard Evaluator (`ZORYA_PATH_B_ENABLED=false` default)** | `server/src/zorya/path-b-guards.ts` | No (static/offline check only) | Runs offline in unit tests without Lightroom Classic |
| **MCP Bridge Server (localhost TCP + stdio)** | `server/src/index.ts`, `server/src/plugin-socket.ts` | Bridge waits for Lua plugin on `127.0.0.1:58763/58764` | Only CLI/zorya modules run standalone without live catalog bridge |
| **Lua Plug-in (`LightroomMCP.lrplugin`)** | `plugin/LightroomMCP.lrplugin/` | **Yes — Lightroom Classic only (`LrSdk`)** | **No** (not supported by Adobe Lightroom desktop) |

---

## 2. Exact Windows Paths & Prerequisites (Acer Nitro 5 AN515-44)

### Prerequisites
- **OS:** Windows 10 or Windows 11 (64-bit)
- **Node.js:** `22.x` LTS (or `24.x` / `26.x` LTS)
- **Git:** Git for Windows
- *(Optional, only if opting into local AI)* **Ollama for Windows** listening on `http://127.0.0.1:11434`

### Exact Local Directories
| Purpose | Exact Windows Path | Notes |
| --- | --- | --- |
| **Repository checkout** | `C:\Dev\zorya-lightroom-ai` | Cloned from `zorya-suite/zorya-lightroom-ai` |
| **Zorya runtime config (outside repo)** | `%APPDATA%\zorya-lightroom-ai\` | Stores `style-profile.json`, `user-presets-index.json`, optional `router.json` |
| **Localhost bridge auth token (outside repo)** | `%USERPROFILE%\.config\lightroom-mcp\token` | Auto-created by the Classic Lua plugin; never inside repo |
| **Lightroom Classic Modules folder (Path B only)** | `%APPDATA%\Adobe\Lightroom\Modules\LightroomMCP.lrplugin` | Target for `node dist/index.js install-plugin` |
| **Isolated scratch workspace** | `C:\ZoryaScratch\` | `Catalog\ZoryaTest.lrcat`, `SamplePhotos\`, `MyLocalPresets\`, `RoundTrip\` |

---

## 3. Environment Variables & Safe Defaults (All Secrets Blank)

Never hardcode, commit, or log API keys. Set secrets only in your local Windows user environment or local secret vault.

| Variable | Default | Purpose & Security Rule |
| --- | --- | --- |
| `ZORYA_AI_ENABLED` | **`false`** | **AI gate is OFF by default.** Set `true` only when you explicitly want local/cloud model calls (`router.json` cannot override this). |
| `ZORYA_ALLOW_PAID_AI` | **`false`** | **Paid/cloud AI gate is OFF by default (zero cost).** Even when `ZORYA_AI_ENABLED=true`, cloud providers and API keys are ignored/blocked unless explicitly set to `true`. |
| `ZORYA_COLAB_DENOISE_ENABLED` | **`false`** | **Optional Colab heavy-denoise contract is OFF by default.** Also requires `ZORYA_AI_ENABLED=true`, `ZORYA_ALLOW_PAID_AI=true`, and per-batch consent. |
| `ZORYA_PATH_B_ENABLED` | **`false`** | **Path B (Lua plugin + MCP) opt-in gate is OFF by default.** Lightroom desktop users keep this `false`. |
| `ZORYA_ALLOW_REAL_PHOTOS` | **`false`** | **Real/client photos gate is OFF by default.** Use synthetic or explicitly authorized non-client test images only. |
| `ZORYA_ALLOW_REAL_CATALOG` | **`false`** | **Real/production catalog gate is OFF by default.** Keep `false` during all isolated test-catalog verification. |
| `ZORYA_READ_ONLY` | **`true`** | **Read-only by default (Path A).** Blocks writing reports/XMP sidecars to `--out-dir` until set to `false`. |
| `LIGHTROOM_MCP_READ_ONLY` | **`true`** | **Read-only by default (Path B + fallback).** Blocks all catalog writes and file-writing preview exports. |
| `LIGHTROOM_MCP_ALLOWED_CATALOGS` | **Unset (locked)** | **All writes blocked** until set to an explicit absolute `.lrcat` path (e.g., `C:\ZoryaScratch\Catalog\ZoryaTest.lrcat`). |
| `LIGHTROOM_MCP_REQUEST_PORT` | `58763` | Localhost-only (`127.0.0.1`) request socket port. |
| `LIGHTROOM_MCP_RESPONSE_PORT` | `58764` | Localhost-only (`127.0.0.1`) response socket port. |
| `LIGHTROOM_MCP_TOKEN_PATH` | *(unset)* | Optional override for auth token path (must be outside repo). |
| `ZORYA_CONFIG_DIR` | *(unset)* | Optional override for `%APPDATA%\zorya-lightroom-ai` (must be outside repo). |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Restricted strictly to `localhost` or private RFC1918/RFC4193 LAN addresses. |
| `GEMINI_API_KEY` | *(blank — unset)* | Optional opt-in cloud vision key; requires `ZORYA_AI_ENABLED=true`, `ZORYA_ALLOW_PAID_AI=true`, per-batch consent, and `<= 1280px` stripped previews. |
| `GROQ_API_KEY` | *(blank — unset)* | Optional opt-in cloud text key; requires `ZORYA_AI_ENABLED=true`, `ZORYA_ALLOW_PAID_AI=true`, and per-batch consent (zero image bytes sent). |

---

## 4. Build & Reproducible Release Package (On Nitro 5)

```powershell
git clone https://github.com/zorya-suite/zorya-lightroom-ai.git C:\Dev\zorya-lightroom-ai
cd C:\Dev\zorya-lightroom-ai\server
npm ci
npm run build
cd ..
node scripts/package-release.mjs --check
node scripts/package-release.mjs
```

`node scripts/package-release.mjs` outputs `dist-release\zorya-lightroom-ai-v<version>\` with separated `host-agnostic-server\`, `lightroom-classic-lua-plugin\`, `docs\`, and `SHA256SUMS.txt`.

---

## 5. Choose Your Adobe Lightroom Path (Both Ready Side by Side)

### Path A — Recommended Default: Adobe Lightroom Desktop (Normal / Cloud-Based, No Plugin)

Use this path if you use **Adobe Lightroom desktop** and do not want to install Lightroom Classic. No Lua plugin is installed and no catalog is touched.

1. Create a round-trip scratch folder:
   ```powershell
   New-Item -ItemType Directory -Force -Path "C:\ZoryaScratch\RoundTrip", "C:\ZoryaScratch\RoundTrip\out", "C:\ZoryaScratch\MyLocalPresets"
   ```
2. *(Optional)* Index your local `.xmp` presets outside the repo:
   ```powershell
   cd C:\Dev\zorya-lightroom-ai\server
   node dist/index.js index-presets "C:\ZoryaScratch\MyLocalPresets"
   ```
3. In **Adobe Lightroom desktop**, export **one** synthetic or copied non-client test photo (JPEG or TIFF) into `C:\ZoryaScratch\RoundTrip\`.
4. Evaluate that single exported photo locally in read-only mode (`ZORYA_AI_ENABLED=false`, `ZORYA_ALLOW_PAID_AI=false`, and `ZORYA_READ_ONLY=true` by default; zero network calls, zero API keys):
   ```powershell
   cd C:\Dev\zorya-lightroom-ai\server
   npm run roundtrip -- --help
   npm run roundtrip -- --photo "C:\ZoryaScratch\RoundTrip\photo.jpg" --shoot-type portrait
   ```
5. When ready to generate a reviewable Markdown/JSON report and deterministic `.zorya-proposal.xmp` sidecar into `C:\ZoryaScratch\RoundTrip\out` (never overwriting the original photo; existing Zorya artifacts require explicit `--overwrite`):
   ```powershell
   $env:ZORYA_READ_ONLY = "false"
   npm run roundtrip -- --photo "C:\ZoryaScratch\RoundTrip\photo.jpg" --shoot-type portrait --out-dir "C:\ZoryaScratch\RoundTrip\out"
   ```
   *(You can also validate a single recipe JSON via `--recipe "C:\ZoryaScratch\RoundTrip\recipe.json"`, pass `--style-profile <file>` outside the repo, or pass `--overwrite` when intentionally regenerating artifacts.)*
6. Review every proposed slider and rationale in the report and `.zorya-proposal.xmp` sidecar, then manually re-import or apply approved adjustments in Lightroom desktop.

### Path B — Opt-In Only: Lua Plugin + Live MCP Bridge (Requires Adobe Lightroom Classic)

Use this path **only** if you explicitly choose to install **Adobe Lightroom Classic** alongside or instead of Lightroom desktop. It is never required for Path A.

1. Back up any existing Lightroom catalog (`.lrcat`) and photos before testing.
2. Install the Lua plugin into `%APPDATA%\Adobe\Lightroom\Modules\LightroomMCP.lrplugin`:
   ```powershell
   cd C:\Dev\zorya-lightroom-ai\server
   node dist/index.js install-plugin
   ```
3. Launch **Adobe Lightroom Classic** while holding **Alt** and create an isolated test catalog at `C:\ZoryaScratch\Catalog\ZoryaTest.lrcat` (never test against a real/production catalog).
4. Inside Lightroom Classic, open **File > Plug-in Manager... > Add** and verify `%APPDATA%\Adobe\Lightroom\Modules\LightroomMCP.lrplugin` (or select `C:\Dev\zorya-lightroom-ai\plugin\LightroomMCP.lrplugin` directly).
5. Confirm status is **Installed and running** on `127.0.0.1:58763` / `127.0.0.1:58764` and verify the token exists at `%USERPROFILE%\.config\lightroom-mcp\token`.
6. Register the MCP server in your local MCP client config (keeping all opt-in gates `false` and all secret values blank):
   ```json
   {
     "mcpServers": {
       "zorya-lightroom-ai": {
         "command": "node",
         "args": ["C:\\Dev\\zorya-lightroom-ai\\server\\dist\\index.js"],
         "env": {
           "ZORYA_AI_ENABLED": "false",
           "ZORYA_ALLOW_PAID_AI": "false",
           "ZORYA_COLAB_DENOISE_ENABLED": "false",
           "ZORYA_PATH_B_ENABLED": "false",
           "ZORYA_ALLOW_REAL_PHOTOS": "false",
           "ZORYA_ALLOW_REAL_CATALOG": "false",
           "LIGHTROOM_MCP_READ_ONLY": "true",
           "LIGHTROOM_MCP_ALLOWED_CATALOGS": "",
           "GEMINI_API_KEY": "",
           "GROQ_API_KEY": ""
         }
       }
     }
   }
   ```
7. Follow [`docs/WINDOWS_MANUAL_TEST_CHECKLIST.md`](./WINDOWS_MANUAL_TEST_CHECKLIST.md) to verify read-only mode, `LIGHTROOM_MCP_ALLOWED_CATALOGS`, Virtual Copy creation, and before/after verification against `ZoryaTest.lrcat` only.

---

## 6. Synthetic Dry-Run Harness (`npm run dry-run`, No Real Catalog)

Before touching any real Lightroom installation on the Nitro 5, you can run the offline synthetic dry-run harness (and the Jest unit suite, which includes `zorya-path-b-guards.test.ts` without Lightroom Classic):

```powershell
cd C:\Dev\zorya-lightroom-ai\server
npm run dry-run
# Or structured JSON output:
npm run dry-run -- --json
```

### What the Synthetic Dry-Run Harness Proves
- **Zero real catalog / photo access:** Creates code-generated synthetic JPEG/TIFF/JSON fixtures strictly inside the OS temp directory (`os.tmpdir()`), refuses `.lrcat` or non-temp sandbox paths, and cleans up automatically.
- **Path A (Lightroom desktop round-trip):** Input parsing, 11-criterion rubric validation, read-only default (`ZORYA_READ_ONLY=true`), deterministic XMP proposal preview, error handling (missing files, malformed JSON, corrupted JPEG, out-of-range/generative recipes, `--batch` flags), unsafe `--out-dir` refusal (`.lrcat` paths, catalog folders, input-file overwrites), traversal/symlink/unsafe-XMP refusal, and repeat-run idempotency.
- **Path B (Lightroom Classic MCP + safe-apply):** CLI/startup safe defaults (`LIGHTROOM_MCP_READ_ONLY=true`, `LIGHTROOM_MCP_ALLOWED_CATALOGS` locked), read-only tool filtering, schema validation, catalog-guard refusal of unlisted/production `.lrcat` paths, and Virtual Copy + Snapshot action planning against an in-memory mock bridge.
- **AI & Cost Gates Fail-Closed:** `ZORYA_AI_ENABLED=false` blocks all local/cloud model routing and Path A `--use-ai`; `ZORYA_ALLOW_PAID_AI=false` ignores API keys and blocks paid/cloud calls even when `ZORYA_AI_ENABLED=true`; missing cloud consent or missing `GEMINI_API_KEY` fails closed with `0` network calls.

### What the Synthetic Dry-Run Harness Does NOT Prove
- Live **Adobe Lightroom desktop** export/re-import UX or XMP sidecar import behaviour on Windows.
- Live **Adobe Lightroom Classic** `LrSdk` Lua plugin loading (`LightroomMCP.lrplugin`), localhost TCP socket bind (`127.0.0.1:58763/58764`), or Windows Hyper-V/WinNAT port exclusions.
- Actual SQLite `.lrcat` catalog writes, Virtual Copy / Snapshot rendering, real RAW decoding, or visual grading quality on real client photos.

---

## 7. Remaining Manual Step on the Nitro 5 (Still Pending)

> **BACKUP WARNING:** Before opening Lightroom or testing any catalog operation on your Acer Nitro 5, **back up your real Lightroom catalog (`.lrcat`) and photos**. Never point `LIGHTROOM_MCP_ALLOWED_CATALOGS` or Path A `--out-dir` at a real production/client catalog; use an isolated scratch catalog (`C:\ZoryaScratch\Catalog\ZoryaTest.lrcat`) and synthetic or copied non-client test photos first.

Everything inside the repository is verified offline via CI and `npm run dry-run`. Nothing has been installed inside Adobe from remote environments. Your remaining local session on the Nitro 5 is strictly:

1. Pull `main` into `C:\Dev\zorya-lightroom-ai`, then run in `server\`:
   ```powershell
   npm ci
   npm run build
   npm run dry-run
   ```
2. Keep `ZORYA_AI_ENABLED=false`, `ZORYA_ALLOW_PAID_AI=false`, `ZORYA_COLAB_DENOISE_ENABLED=false`, `ZORYA_PATH_B_ENABLED=false`, `ZORYA_ALLOW_REAL_PHOTOS=false`, `ZORYA_ALLOW_REAL_CATALOG=false`, and `ZORYA_READ_ONLY=true` / `LIGHTROOM_MCP_READ_ONLY=true` on first run (all API keys blank).
3. **Path A (Recommended — Lightroom desktop):** Export 1 synthetic or copied non-client test JPEG/TIFF to `C:\ZoryaScratch\RoundTrip\` and run `npm run roundtrip -- --photo "C:\ZoryaScratch\RoundTrip\<file>.jpg" --shoot-type portrait`.
4. **Path B (Opt-in only — Lightroom Classic):** Only if you choose to test Classic, back up any existing catalog, create `C:\ZoryaScratch\Catalog\ZoryaTest.lrcat` (hold **Alt** at launch), run `node dist/index.js install-plugin`, verify **File > Plug-in Manager... > Lightroom MCP** is running on `127.0.0.1:58763/58764`, and complete [`docs/WINDOWS_MANUAL_TEST_CHECKLIST.md`](./WINDOWS_MANUAL_TEST_CHECKLIST.md).

