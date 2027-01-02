# Guided Manual Verification Checklist — Isolated Windows Lightroom Classic Test Catalog (`v1`, Path B Opt-In Only)

> **COMPATIBILITY NOTE:** If you use **Adobe Lightroom desktop (normal / cloud-based)**, you do **not** need this checklist or Lightroom Classic — stay on **Path A** in [`docs/INSTALL_NITRO5.md`](./INSTALL_NITRO5.md). This checklist applies **only** if you explicitly opt into **Path B** (Adobe Lightroom Classic + Lua plugin).
>
> **CRITICAL SAFETY RULE:** Never run manual verification or experimental recipes against a real production or client Lightroom catalog, and never use client photos without exact authorization. Every step below targets a brand-new, isolated throwaway test catalog (`ZoryaTest.lrcat`) containing synthetic or copied non-client test sample images, with **all opt-in gates kept `false`** (`ZORYA_AI_ENABLED=false`, `ZORYA_ALLOW_PAID_AI=false`, `ZORYA_COLAB_DENOISE_ENABLED=false`, `ZORYA_PATH_B_ENABLED=false`, `ZORYA_ALLOW_REAL_PHOTOS=false`, `ZORYA_ALLOW_REAL_CATALOG=false`).

---

## Phase 1 — Backup & Isolated Test Catalog Setup (Windows 10/11)

1. [ ] **Backup first:** Before launching Lightroom Classic for testing, back up any existing Lightroom catalog (`.lrcat`) and photos to a separate drive or folder.
2. [ ] Create a dedicated scratch folder outside your real photography drives:
   ```powershell
   New-Item -ItemType Directory -Force -Path "C:\ZoryaScratch\Catalog", "C:\ZoryaScratch\SamplePhotos", "C:\ZoryaScratch\MyLocalPresets"
   ```
3. [ ] Place **3 to 5 synthetic or copied non-client test RAW/JPEG photos** (e.g., synthetic test frames or personal non-client frames: 2 portraits under similar lighting, 1 high-ISO indoor frame, 1 outdoor/landscape frame with a slightly tilted horizon) into `C:\ZoryaScratch\SamplePhotos` — **copy**, never move, and never use client photos.
4. [ ] Launch **Adobe Lightroom Classic** while holding **Alt** (to open the *Select Catalog* dialog) -> click **Create a New Catalog...** -> save as:
   `C:\ZoryaScratch\Catalog\ZoryaTest.lrcat`
5. [ ] Confirm the Lightroom Classic title bar reads **`ZoryaTest`** (never a real/production catalog).
6. [ ] Click **Import...**, select `C:\ZoryaScratch\SamplePhotos` using **Add** (or **Copy** into `C:\ZoryaScratch\SamplePhotos`), and import the test frames.

---

## Phase 2 — Install Lua Plug-in & Verify Local Token Generation

1. Build the MCP server and install the Lightroom Classic plug-in into `%APPDATA%\Adobe\Lightroom\Modules\LightroomMCP.lrplugin`:
   ```powershell
   cd server
   npm ci
   npm run build
   node dist/index.js install-plugin
   ```
2. Restart Lightroom Classic (confirming `ZoryaTest.lrcat` reopens, not your production catalog).
3. In Lightroom Classic, open **File -> Plug-in Manager...** and select **Lightroom MCP**:
   - Confirm Status is **Installed and running** and listening on localhost ports `58763` / `58764`.
   - Confirm the local auth token file was generated **outside** the repository at `%USERPROFILE%\.config\lightroom-mcp\token`.
   - *(Troubleshooting Windows port conflicts)*: If Hyper-V/WinNAT reserved `58763`–`58764` (`netsh int ipv4 show excludedportrange protocol=tcp`), pick two unreserved localhost ports in Plug-in Manager and set `LIGHTROOM_MCP_REQUEST_PORT` / `LIGHTROOM_MCP_RESPONSE_PORT` to match.

---

## Phase 3 — Verify Default Read-Only Mode, All Gates OFF & Allowed-Catalog Lock

1. Clear all write and opt-in overrides, then start the server with **no** flags:
   ```powershell
   Remove-Item Env:ZORYA_AI_ENABLED -ErrorAction SilentlyContinue
   Remove-Item Env:ZORYA_ALLOW_PAID_AI -ErrorAction SilentlyContinue
   Remove-Item Env:ZORYA_COLAB_DENOISE_ENABLED -ErrorAction SilentlyContinue
   Remove-Item Env:ZORYA_PATH_B_ENABLED -ErrorAction SilentlyContinue
   Remove-Item Env:ZORYA_ALLOW_REAL_PHOTOS -ErrorAction SilentlyContinue
   Remove-Item Env:ZORYA_ALLOW_REAL_CATALOG -ErrorAction SilentlyContinue
   Remove-Item Env:LIGHTROOM_MCP_READ_ONLY -ErrorAction SilentlyContinue
   Remove-Item Env:LIGHTROOM_MCP_ALLOWED_CATALOGS -ErrorAction SilentlyContinue
   node dist/index.js --toolsets all
   ```
2. Check startup state and stderr banner:
   - [ ] Confirm `read-only true (default)` is logged.
   - [ ] Confirm `writes locked until LIGHTROOM_MCP_ALLOWED_CATALOGS is set (default)` is logged.
   - [ ] Confirm `ZORYA_AI_ENABLED`, `ZORYA_ALLOW_PAID_AI`, `ZORYA_COLAB_DENOISE_ENABLED`, `ZORYA_PATH_B_ENABLED`, `ZORYA_ALLOW_REAL_PHOTOS`, and `ZORYA_ALLOW_REAL_CATALOG` are unset or `false` (and `GEMINI_API_KEY` / `GROQ_API_KEY` are blank).
3. From your MCP client:
   - [ ] Call `get_catalog_info`, `get_selected_photos`, `list_develop_presets`, and `get_photo_preview` (`size: 512`) -> **PASS** (read tools work).
   - [ ] Attempt any write tool (`create_virtual_copies` or `set_develop_settings`) -> **PASS if REFUSED** with read-only mode message before touching Lightroom.
4. Restart with `--read-only=false` **without** setting `LIGHTROOM_MCP_ALLOWED_CATALOGS`:
   - [ ] Attempt `create_virtual_copies` -> **PASS if REFUSED** with `allowed-catalog lock is enabled by default and LIGHTROOM_MCP_ALLOWED_CATALOGS is not set`.

---

## Phase 4 — Verify Preset Discovery, Local XMP Indexing & Bundled MIT Presets

1. Optional: Place 1–2 personal `.xmp` presets into `C:\ZoryaScratch\MyLocalPresets` and index them outside the repository:
   ```powershell
   node dist/index.js index-presets "C:\ZoryaScratch\MyLocalPresets"
   ```
   - [ ] Confirm `%APPDATA%\zorya-lightroom-ai\user-presets-index.json` is created **outside** the git repository and `git status` in the repo remains 100% clean.
2. Optionally import the 6 bundled MIT presets from `presets\bundled\emulsion-mit\*.xmp` in Lightroom Classic (**Develop -> Presets (+) -> Import Presets...**).
3. Call `list_develop_presets` and `get_develop_preset` on an installed preset -> confirm Lightroom returns preset metadata and Develop settings without copying Adobe preset files into the repo.

---

## Phase 5 — Unlock Only `ZoryaTest.lrcat` & Verify Safe Virtual-Copy Recipe Workflow

1. Unlock writes **exclusively** for `C:\ZoryaScratch\Catalog\ZoryaTest.lrcat` while keeping AI, cost, real-photo, and real-catalog gates `false`:
   ```powershell
   $env:ZORYA_AI_ENABLED = "false"
   $env:ZORYA_ALLOW_PAID_AI = "false"
   $env:ZORYA_ALLOW_REAL_PHOTOS = "false"
   $env:ZORYA_ALLOW_REAL_CATALOG = "false"
   $env:LIGHTROOM_MCP_READ_ONLY = "false"
   $env:LIGHTROOM_MCP_ALLOWED_CATALOGS = "C:\ZoryaScratch\Catalog\ZoryaTest.lrcat"
   ```
2. Select 1 synthetic or copied non-client portrait test photo in `ZoryaTest.lrcat` and run a Zorya single-photo safe edit pass:
   - [ ] **Master untouched:** Confirm a new **Virtual Copy** (`Zorya AI v1`) is created and the master photo's Develop History has **zero** AI edits.
   - [ ] **Pre-edit Snapshot:** Open the Virtual Copy in **Develop -> Snapshots** and confirm **`Zorya Before Edit`** exists.
   - [ ] **Preset + Post-Preset Corrections:** Open **Develop -> History** on the Virtual Copy and confirm distinct named steps appear in order:
     1. `Zorya Preset: <PresetName> (<Amount>%)` (locally interpolated scalar sliders within validator bounds, or `Apply Develop Preset` at 100%)
     2. `Zorya Recipe Pass 1 (portrait)` (photo-specific exposure, WB, natural skin tones, sharpening/masking, noise control)
     3. Optional `Zorya Correction Pass 1` if before/after clipping check triggered damping
   - [ ] **Candidate Snapshot:** Confirm **`Zorya Candidate Result`** exists in Snapshots.
   - [ ] **Before/After & Human Sign-Off:** Review the plain-language explanation and test:
     - **Reject:** Trigger `reject` -> confirm the Virtual Copy rolls back cleanly to `Zorya Before Edit` and the rejected preset is recorded in `%APPDATA%\zorya-lightroom-ai\style-profile.json`.
     - **Approve / Correct:** Trigger `approve` (or `correct` with a slider tweak) -> confirm `Zorya Approved` snapshot is created and `style-profile.json` updates without lowering `quality_floor`.

---

## Phase 6 — Verify Scene-Consistent Batch & Sanitized Reports

1. Select all 3–5 test photos in `ZoryaTest.lrcat` and run a batch analysis/edit report:
   - [ ] Confirm photos are grouped by scene, lighting/ISO tier, and white balance.
   - [ ] Confirm one anchor photo and one anchor preset + amount are selected per scene group, with adapted post-preset corrections per photo.
   - [ ] Inspect both generated `.md` and `.json` batch reports:
     - Confirm preset name, source, license, amount, manual post-preset adjustments, before/after summary, provider/model/timestamp, and approval status are present.
     - Confirm **zero** API keys, auth tokens, or raw `C:\Users\<YourName>\...` directory paths appear anywhere in the Markdown or JSON report (`<REDACTED_DIR>/ZoryaTest.lrcat` only).

---

## Phase 7 — Post-Test Teardown

1. [ ] Close Lightroom Classic.
2. [ ] Clear `LIGHTROOM_MCP_READ_ONLY`, `LIGHTROOM_MCP_ALLOWED_CATALOGS`, and any `ZORYA_*` overrides from your shell environment so the server returns to default read-only + locked + AI-OFF posture:
   ```powershell
   Remove-Item Env:LIGHTROOM_MCP_READ_ONLY, Env:LIGHTROOM_MCP_ALLOWED_CATALOGS -ErrorAction SilentlyContinue
   Remove-Item Env:ZORYA_AI_ENABLED, Env:ZORYA_ALLOW_PAID_AI, Env:ZORYA_COLAB_DENOISE_ENABLED, Env:ZORYA_PATH_B_ENABLED, Env:ZORYA_ALLOW_REAL_PHOTOS, Env:ZORYA_ALLOW_REAL_CATALOG -ErrorAction SilentlyContinue
   ```
3. [ ] When reopening Lightroom Classic for real work, hold **Alt** to verify you explicitly choose your desired catalog—never keep `LIGHTROOM_MCP_ALLOWED_CATALOGS` pointed at a real client catalog.
