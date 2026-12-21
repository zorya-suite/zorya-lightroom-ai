# Acer Nitro 5 (AN515-44) Setup & Compatibility Guide

> **Critical Compatibility Notice — Adobe Lightroom Desktop vs. Lightroom Classic:**
> **Adobe Lightroom desktop (normal / cloud-based)** does **NOT** support Lua `.lrplugin` / `.lrdevplugin` plugins or the Lightroom Classic SDK (`LrSdk`).
> Only **Adobe Lightroom Classic** loads `plugin/LightroomMCP.lrplugin/`.
> Never attempt to install a `.lrplugin` bundle into Adobe Lightroom desktop — it has no Plug-in Manager and cannot run Lua SDK scripts.

---

## 1. Host-Agnostic Core vs. Lightroom Classic Lua SDK

| Component | Path in Repository | Requires Lightroom Classic (`LrSdk`)? | Works with Lightroom Desktop? |
| --- | --- | --- | --- |
| **Zorya Recipe Engine & 11-Criterion Quality Rubric** | `server/src/zorya/recipe-engine.ts` | No (host-agnostic) | Yes (via exported/watched JPEG/TIFF/XMP round-trip) |
| **Strict Local Recipe Validator** | `server/src/zorya/validator.ts` | No (host-agnostic) | Yes |
| **Preset Library & Local XMP Indexer** | `server/src/zorya/preset-library.ts`, `presets/bundled/emulsion-mit/` | No (host-agnostic) | Yes (indexes local `.xmp` files outside repo) |
| **Privacy-Gated Model Router (`ZORYA_AI_ENABLED=false` default)** | `server/src/zorya/model-router.ts`, `server/src/zorya/privacy.ts` | No (host-agnostic) | Yes |
| **Sanitized Markdown & JSON Batch Reports** | `server/src/zorya/batch-report.ts` | No (host-agnostic) | Yes |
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
| `ZORYA_AI_ENABLED` | **`false`** | **AI gate is OFF by default.** Set `true` only when you explicitly want local/cloud model calls. |
| `LIGHTROOM_MCP_READ_ONLY` | **`true`** | **Read-only by default.** Blocks all catalog writes and file-writing preview exports. |
| `LIGHTROOM_MCP_ALLOWED_CATALOGS` | **Unset (locked)** | **All writes blocked** until set to an explicit absolute `.lrcat` path (e.g., `C:\ZoryaScratch\Catalog\ZoryaTest.lrcat`). |
| `LIGHTROOM_MCP_REQUEST_PORT` | `58763` | Localhost-only (`127.0.0.1`) request socket port. |
| `LIGHTROOM_MCP_RESPONSE_PORT` | `58764` | Localhost-only (`127.0.0.1`) response socket port. |
| `LIGHTROOM_MCP_TOKEN_PATH` | *(unset)* | Optional override for auth token path (must be outside repo). |
| `ZORYA_CONFIG_DIR` | *(unset)* | Optional override for `%APPDATA%\zorya-lightroom-ai` (must be outside repo). |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Restricted strictly to `localhost` or private RFC1918/RFC4193 LAN addresses. |
| `GEMINI_API_KEY` | *(blank — unset)* | Optional opt-in cloud vision key; requires `ZORYA_AI_ENABLED=true`, per-batch consent, and `<= 1280px` stripped previews. |
| `GROQ_API_KEY` | *(blank — unset)* | Optional opt-in cloud text key; requires `ZORYA_AI_ENABLED=true` and per-batch consent (zero image bytes sent). |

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

## 5. Choose Your Adobe Lightroom Path

### Path A — Stay on Adobe Lightroom Desktop (Normal / Cloud-Based)

Use this path if you use **Adobe Lightroom desktop** and do not want to install Lightroom Classic. No Lua plugin is installed.

1. Create a round-trip scratch folder:
   ```powershell
   New-Item -ItemType Directory -Force -Path "C:\ZoryaScratch\RoundTrip", "C:\ZoryaScratch\MyLocalPresets"
   ```
2. *(Optional)* Index your local `.xmp` presets outside the repo:
   ```powershell
   cd C:\Dev\zorya-lightroom-ai\server
   node dist/index.js index-presets "C:\ZoryaScratch\MyLocalPresets"
   ```
3. In **Adobe Lightroom desktop**, export one photo at a time (JPEG/TIFF + XMP sidecar if applicable) into `C:\ZoryaScratch\RoundTrip\` for inspection.
4. Keep `ZORYA_AI_ENABLED=false` (deterministic 11-criterion rubric) or opt in explicitly with `ZORYA_AI_ENABLED=true` and local Ollama, evaluate one photo at a time (no auto-batch blind preset copying), review every proposed slider rationale, and apply approved adjustments manually in Lightroom desktop.

### Path B — Enable Lua Plugin + Live MCP Bridge (Requires Adobe Lightroom Classic)

Use this path **only** if you explicitly choose to install **Adobe Lightroom Classic** alongside or instead of Lightroom desktop.

1. Install the Lua plugin into `%APPDATA%\Adobe\Lightroom\Modules\LightroomMCP.lrplugin`:
   ```powershell
   cd C:\Dev\zorya-lightroom-ai\server
   node dist/index.js install-plugin
   ```
2. Launch **Adobe Lightroom Classic** while holding **Alt** and create an isolated test catalog at `C:\ZoryaScratch\Catalog\ZoryaTest.lrcat` (never test against a production catalog).
3. Inside Lightroom Classic, open **File > Plug-in Manager... > Add** and verify `%APPDATA%\Adobe\Lightroom\Modules\LightroomMCP.lrplugin` (or select `C:\Dev\zorya-lightroom-ai\plugin\LightroomMCP.lrplugin` directly).
4. Confirm status is **Installed and running** on `127.0.0.1:58763` / `127.0.0.1:58764` and verify the token exists at `%USERPROFILE%\.config\lightroom-mcp\token`.
5. Follow [`docs/WINDOWS_MANUAL_TEST_CHECKLIST.md`](./WINDOWS_MANUAL_TEST_CHECKLIST.md) to verify read-only mode, `LIGHTROOM_MCP_ALLOWED_CATALOGS`, Virtual Copy creation, and before/after verification.

---

## 6. Single Remaining Manual Step Outside the Browser

Everything inside the repository (security defaults, AI gate `false` by default, localhost binding, tests, release packaging script, and docs) is complete and verified. The **only remaining manual step** happens locally on your Acer Nitro 5 outside this remote session:

1. Pull `main` and run `npm ci && npm run build` in `server/`.
2. Choose **Path A** (Lightroom desktop exported/watched round-trip) or **Path B** (install Lightroom Classic and add the Lua plugin via **File > Plug-in Manager... > Add**).
3. If you ever opt into AI routing, set `ZORYA_AI_ENABLED=true` and any local vault/env variables (`OLLAMA_HOST`, or `GEMINI_API_KEY` / `GROQ_API_KEY` for consented batches) directly on the Nitro 5.
