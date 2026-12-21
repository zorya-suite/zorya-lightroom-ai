# Zorya Lightroom AI (`v1`)

**Mature, preset-aware, local-first AI editing assistant and MCP server for Adobe Lightroom Classic on Windows (and macOS).**

Forked from [`Automaat/lightroom-mcp`](https://github.com/Automaat/lightroom-mcp) (`Copyright (c) 2026 Marcin Skalski`, **MIT License**) under [`zorya-suite/zorya-lightroom-ai`](https://github.com/zorya-suite/zorya-lightroom-ai), preserving the MIT license, full upstream attribution, and third-party notices ([`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)).

> **Read First:** Architectural invariants, the 11-criterion professional photographer quality rubric, preset licensing gates, and privacy rules are governed by [`docs/AGENT_CONTEXT.md`](./docs/AGENT_CONTEXT.md).
>
> **Two Supported Delivery Paths (Shared Core & Safety Defaults):**
> - **Path A — Adobe Lightroom Desktop (normal / cloud-based, no plugin):** External local round-trip via exported JPEG/TIFF + `npm run roundtrip` (single-photo evaluation, reviewable Markdown/JSON report, and proposed `.xmp` sidecar for manual review and re-import).
> - **Path B — Adobe Lightroom Classic (opt-in, when you choose to install Classic):** `plugin/LightroomMCP.lrplugin/` + MCP stdio server (`node dist/index.js`) over localhost `127.0.0.1:58763/58764`.
>
> Both paths share the same host-agnostic core (`server/src/zorya/*`), **AI gate OFF by default** (`ZORYA_AI_ENABLED=false`), and **read-only mode ON by default** (`ZORYA_READ_ONLY=true` / `LIGHTROOM_MCP_READ_ONLY=true`). Neither path requires an API key, paid billing, or sending client photos off-machine. See **[`docs/INSTALL_NITRO5.md`](./docs/INSTALL_NITRO5.md)** for complete Acer Nitro 5 commands.

---

## Key Capabilities in `v1`

1. **Safe Default Posture on First Launch:**
   - **AI gate OFF by default** (`ZORYA_AI_ENABLED=false` blocks all local and cloud model calls unless explicitly enabled).
   - **Read-only mode enabled by default** (`ZORYA_READ_ONLY=true` and `LIGHTROOM_MCP_READ_ONLY=true` when unset).
   - **Allowed-catalog lock enabled by default** (`LIGHTROOM_MCP_ALLOWED_CATALOGS` blocks all Classic catalog writes when unset).
   - **Localhost / Private-Network Only:** Plug-in sockets connect strictly over `127.0.0.1` / `::1` or RFC1918/RFC4193 LAN addresses; auth tokens live outside the repository (`~/.config/lightroom-mcp/token`).
2. **Professional Photographer Quality Baseline (11 Verifiable Criteria):**
   - Evaluates and elevates every image across **exposure**, **white balance**, **natural skin tones**, **local contrast**, **color harmony**, **sharpening**, **noise control**, **crop/composition**, **horizon leveling**, **scene reading**, and **batch consistency**—never blind preset copying or uncritical habit imitation.
   - Every recipe explains *what* it changes and *why* in plain, simple language so the photographer can **approve**, **correct**, or **reject** each decision.
3. **Preset Library & Preset-Aware Recipe Engine:**
   - Discovers presets already installed in Lightroom Classic at runtime (Path B, without copying Adobe files), indexes user-provided `.xmp` folders outside the repo, and includes 6 curated MIT-licensed film-emulation presets from [`peva3/EmulsionPresets`](https://github.com/peva3/EmulsionPresets).
   - Uses presets **as a starting point only** (with honest local scalar slider interpolation for non-100% amounts), then computes photo-specific post-preset Develop corrections.
4. **Non-Destructive Path A Sidecar & Path B Virtual-Copy Verification:**
   - **Path A:** Inspects one exported JPEG/TIFF read-only without touching the original file and writes reviewable Markdown/JSON reports plus a deterministic `.zorya-proposal.xmp` sidecar only into an explicit `--out-dir` when `ZORYA_READ_ONLY=false`.
   - **Path B:** Creates a **Virtual Copy** (`Zorya AI v1`) and pre-edit **Develop Snapshot** (`Zorya Before Edit`), records **named Develop History steps**, compares rendered before/after previews, runs bounded correction passes (`<= 2` default, max `3`), and pauses for human review when confidence drops.
5. **Privacy-Gated Model Router (`zero secrets in code`):**
   - **Ollama (local):** Default for high-volume work and all data that must stay on the laptop when `ZORYA_AI_ENABLED=true`.
   - **Gemini API:** Vision analysis and second opinion **only** with `ZORYA_AI_ENABLED=true` and explicit per-batch cloud authorization on downscaled previews (`<= 1280px`) and stripped EXIF.
   - **Groq:** Fast classification, scene grouping summaries, and concise plain-language explanations (requires `ZORYA_AI_ENABLED=true` and explicit per-batch cloud authorization; receives zero image bytes, client names, or paths).
   - **Google Colab (optional):** Temporary heavy-batch runner via sanitized file-based bundles (`exportColabBatchBundle`) with zero saved credentials.
6. **Editable Style Profile & Sanitized Batch Reports:**
   - [`config/style-profile.default.json`](./config/style-profile.default.json) defines shoot-type bounds layered onto an **immutable professional quality floor**; preferences update **only** on explicit human approvals and corrections.
   - Scene-grouped batch engine locks one anchor photo + anchor preset/amount per lighting/WB cluster, adapts per frame, and outputs sanitized **Markdown** and **JSON** batch reports with zero leaked keys or raw personal paths.

---

## Windows Setup (Acer Nitro 5): Path A & Path B Side by Side

### Shared Build (Required for Both Paths)
- **Windows 10 or Windows 11 (64-bit)**, **Node.js 22+ (LTS)**, **Git for Windows**
```powershell
git clone https://github.com/zorya-suite/zorya-lightroom-ai.git C:\Dev\zorya-lightroom-ai
cd C:\Dev\zorya-lightroom-ai\server
npm ci
npm run build
```

### Path A — Adobe Lightroom Desktop (Normal / Cloud-Based, No Plugin)
1. Export **one** photo (JPEG or TIFF) from Lightroom desktop into `C:\ZoryaScratch\RoundTrip\`.
2. Inspect the photo read-only (default `ZORYA_AI_ENABLED=false`, `ZORYA_READ_ONLY=true`):
   ```powershell
   npm run roundtrip -- --help
   npm run roundtrip -- --photo "C:\ZoryaScratch\RoundTrip\photo.jpg" --shoot-type portrait
   ```
3. To write the reviewable Markdown/JSON report and `.zorya-proposal.xmp` sidecar into a separate output folder:
   ```powershell
   $env:ZORYA_READ_ONLY = "false"
   npm run roundtrip -- --photo "C:\ZoryaScratch\RoundTrip\photo.jpg" --shoot-type portrait --out-dir "C:\ZoryaScratch\RoundTrip\out"
   ```
4. Review the report and `.zorya-proposal.xmp` sidecar manually, then re-import or apply approved adjustments in Lightroom desktop.

### Path B — Adobe Lightroom Classic (Opt-In Lua Plugin + MCP Server)
Only if you choose to install **Adobe Lightroom Classic** (v13.3+ recommended):
1. **Install the Lightroom Classic Lua plug-in:**
   ```powershell
   node dist/index.js install-plugin
   ```
   This copies `LightroomMCP.lrplugin` into `%APPDATA%\Adobe\Lightroom\Modules\LightroomMCP.lrplugin`.
   *(Alternatively, in Lightroom Classic open **File -> Plug-in Manager... -> Add** and select `C:\Dev\zorya-lightroom-ai\plugin\LightroomMCP.lrplugin`.)*
2. **Verify plug-in startup & external auth token:**
   - Restart Lightroom Classic using an **isolated test catalog** first (see [Manual Verification Checklist](./docs/WINDOWS_MANUAL_TEST_CHECKLIST.md)).
   - Open **File -> Plug-in Manager... -> Lightroom MCP** and confirm status is **Installed and running** on `127.0.0.1:58763` (request) and `127.0.0.1:58764` (response).
   - The plug-in automatically writes a 256-bit localhost token outside the repository at `%USERPROFILE%\.config\lightroom-mcp\token`.
   - *Windows Hyper-V / WinNAT Port Note:* If Windows reserves ports `58763`–`58764` (`netsh int ipv4 show excludedportrange protocol=tcp`), choose two open ports in Plug-in Manager and set `LIGHTROOM_MCP_REQUEST_PORT` and `LIGHTROOM_MCP_RESPONSE_PORT`.
3. **Configure external untracked directory (`%APPDATA%\zorya-lightroom-ai`):**
   - Runtime style profile: `%APPDATA%\zorya-lightroom-ai\style-profile.json` (auto-seeded from `config\style-profile.default.json`).
   - Local XMP preset index: `%APPDATA%\zorya-lightroom-ai\user-presets-index.json`.
   - Optional model router config: `%APPDATA%\zorya-lightroom-ai\router.json` (or environment variables with blank defaults in repo: `OLLAMA_HOST`, `GEMINI_API_KEY`, `GROQ_API_KEY`). **Never commit API keys or tokens into the repository.**

---

## Safety Modes: AI Gate, Read-Only & Allowed-Catalog Lock

| Environment Variable / Flag | Default on Launch | Behavior |
| --- | --- | --- |
| `ZORYA_AI_ENABLED` | **`false`** | **AI gate OFF by default.** Blocks all local/cloud model calls until explicitly set to `true`. |
| `ZORYA_READ_ONLY` / `LIGHTROOM_MCP_READ_ONLY` / `--read-only` | **`true`** | Blocks Path A output writes (`--out-dir`), hides Path B write tools, and refuses file-writing preview options (`save_to`, `render="export"`). |
| `LIGHTROOM_MCP_ALLOWED_CATALOGS` | **Locked (no writes)** | Even when `LIGHTROOM_MCP_READ_ONLY=false`, every Classic write is refused until `LIGHTROOM_MCP_ALLOWED_CATALOGS` lists the exact absolute `.lrcat` file or parent folder (semicolon-separated on Windows). |
| `LIGHTROOM_MCP_TOOLSETS` / `--toolsets` | `core` | Enable `core,develop,masks` or `all` when running Develop recipes and SDK masks in Path B. |

To unlock Path B writes **strictly** for an isolated Windows test catalog:
```powershell
$env:LIGHTROOM_MCP_READ_ONLY = "false"
$env:LIGHTROOM_MCP_ALLOWED_CATALOGS = "C:\ZoryaScratch\Catalog\ZoryaTest.lrcat"
node dist/index.js --toolsets all
```

---

## Preset Library, Licensing Rules & Import Guide

> **Core Licensing Principle:** *Free to use does NOT mean free to redistribute.*

Every preset record in Zorya carries 11 required metadata fields: `name`, `source`, `license`, `redistribution_allowed`, `commercial_use_allowed`, `intended_scene`, `skin_tone_risk`, `color_risk`, `grain`, `contrast`, and `recommended_amount` (`min`, `default`, `max`).

### 1. Lightroom Classic Installed & Adobe Built-in Presets (Preferred Runtime Source)
- Discovered dynamically at runtime via `list_develop_presets` and `get_develop_preset`.
- Marked `source: "lightroom-installed"`, `redistribution_allowed: false`. Adobe preset files are **never** copied or redistributed.

### 2. User-Provided Local XMP Folder Import (`index-presets`)
- Point Zorya at any local folder of `.xmp` presets you legally own or downloaded:
  ```powershell
  node dist/index.js index-presets "C:\Users\<YourUser>\Documents\MyLightroomPresets"
  ```
- Zorya parses each `.xmp` and writes **only** preset metadata and local file paths to `%APPDATA%\zorya-lightroom-ai\user-presets-index.json` (strictly outside the repository). Never commit personal `.xmp` files.

### 3. Bundled Curated MIT Open-Source Presets (`presets/bundled/emulsion-mit/`)
- Verified **MIT License** (`Copyright (c) 2026 peva3`) from [`peva3/EmulsionPresets`](https://github.com/peva3/EmulsionPresets) (`peva3/Lightroom-Presets`).
- Curated 6-preset starting pack: **Kodak Portra 160**, **Kodak Portra 400**, **Fujifilm Pro 400H**, **Kodak Gold 200**, **Fujifilm Classic Chrome**, and **Kodak Tri-X 400**, with full license and attribution preserved in `presets/bundled/emulsion-mit/LICENSE`.

### 4. Optional Free Commercial-Use External Packs (Documented Only — Never Bundled)
The following third-party preset makers offer free packs that permit photographic use under their own terms while **prohibiting file redistribution**. Download directly from their official sites into your local presets folder and index locally with `index-presets`—**never bundle, re-upload, or commit their `.xmp` files** (Zorya's license gate automatically blocks redistribution):
- **Lu's Art Factory** (subject to author's license terms)
- **Preseton** (subject to author's license terms)
- **Cinemora** (subject to author's license terms)
- **PSD Stack — Fuji 400H** (subject to author's license terms)
- **Luke Taylor — Portra 400 v2** (subject to author's license terms)

### Honest Preset Amount Handling (Lightroom Classic SDK Limit)
Lightroom Classic's Lua SDK `LrPhoto:applyDevelopPreset(preset)` does **not** expose an `amount` parameter. Zorya never mocks SDK capabilities:
- At `amount = 100%` on an installed Lightroom preset, `apply_develop_preset` is used directly.
- At `amount != 100%` (or for external `.xmp` presets), Zorya linearly interpolates allowlisted scalar Develop sliders against the photo's baseline settings within validator bounds, and explicitly refuses non-100% scaling (`SDK_PRESET_AMOUNT_UNSUPPORTED`) if a preset relies on non-interpolatable point tone curves, custom LUTs, or AI mask groups.
- After preset application, Zorya always applies photo-specific Develop corrections for exposure, white balance, skin tones, local contrast, color harmony, sharpening, noise control, crop, and horizon.

---

## Privacy Invariants

- **Client Photos Are Personal Data:** Local processing (`ollama` / deterministic rubric) is the default.
- **Explicit Per-Batch Cloud Consent:** `gemini` and `groq` calls are blocked unless an explicit `PerBatchCloudAuthorization` token is granted for that specific batch.
- **Downscaled & Stripped Only:** Cloud vision calls enforce `max_edge <= 1280px` and strip GPS coordinates, camera serial numbers, artist/client names, keywords, captions, and filesystem paths.
- **Editing Consent != Publishing Consent:** Cloud vision analysis never authorizes publishing, external storage, or client delivery.

---

## Professional Photographer Quality Rubric & Style Profile

Every recipe is validated against 11 criteria before any write:
1. **Exposure** — Balanced midtone luminance with protected highlight roll-off and open shadows.
2. **White Balance** — Neutralizes accidental casts while respecting golden-hour or ambient mood.
3. **Natural Skin Tones** — Protects red/orange hue & saturation and forbids negative-texture "plastic skin" blurring.
4. **Local Contrast** — Restrained `Texture` / `Clarity2012` / `Dehaze` without halos (`Clarity2012 <= 20` on portraits).
5. **Color Harmony** — Cohesive Vibrance/Saturation and subtle HSL separation without gamut clipping.
6. **Sharpening** — Subject sharpening paired with `SharpenEdgeMasking` (`>= 35` on portraits).
7. **Noise Control** — ISO-proportional luminance and color noise smoothing (`<= 75` ceiling).
8. **Crop & Composition** — Conservative framing (`>= 35%` dimension floor) only when needed.
9. **Horizon Leveling** — Subtle `CropAngle` straightening (`+/- 12 deg` bound).
10. **Scene Reading** — Shoot-type & lighting diagnosis driving every slider.
11. **Batch Consistency** — Anchor-first preset + amount per lighting/WB group, adapted per frame.

---

## `v1` Limits & Out of Scope

Strictly **out of scope** and blocked by the local validator in `v1`:
- Generative fill, face swap, AI person/object removal, or facial/body reshaping.
- Automatic publishing, social uploads, or client gallery delivery.
- Editing real production catalogs without an isolated backup/allowlist.
- Lightroom Cloud (non-Classic) or unexposed Lightroom Classic SDK mask APIs.

---

## Synthetic Dry-Run Harness (No Lightroom Classic, No Real Catalog)

Verify Path A, Path B, safety guards, AI-gate fail-closed behaviour, and repeat-run idempotency offline using code-generated temporary fixtures:

```powershell
cd server
npm run dry-run
```

See **[`docs/INSTALL_NITRO5.md`](./docs/INSTALL_NITRO5.md)** for what the synthetic harness proves, what it does **not** prove, and the remaining manual Nitro 5 verification step (with catalog backup warning).

---

## Guided Windows Manual Test Checklist (Isolated Test Catalog Only)

Follow the complete step-by-step Windows verification guide in **[`docs/WINDOWS_MANUAL_TEST_CHECKLIST.md`](./docs/WINDOWS_MANUAL_TEST_CHECKLIST.md)** using a fresh scratch catalog (`C:\ZoryaScratch\Catalog\ZoryaTest.lrcat`). **Never test against a real client catalog.**

---

## License & Attribution

Released under the **[MIT License](./LICENSE)**.
- Upstream Lightroom Classic MCP bridge & Lua plug-in: **[`Automaat/lightroom-mcp`](https://github.com/Automaat/lightroom-mcp)** — Copyright (c) 2026 Marcin Skalski (MIT License).
- Bundled curated open-source film presets (`presets/bundled/emulsion-mit/`): **[`peva3/EmulsionPresets`](https://github.com/peva3/EmulsionPresets)** — Copyright (c) 2026 peva3 (MIT License).
- Full notices: **[`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)**.
