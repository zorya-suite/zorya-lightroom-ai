# Guided Manual Verification Checklist — Isolated Windows Lightroom Classic Test Catalog (`v1`)

> **CRITICAL SAFETY RULE:** Never run manual verification or experimental recipes against a real production or client Lightroom catalog. Every step below targets a brand-new, isolated throwaway test catalog (`ZoryaTest.lrcat`) containing copied test RAW/JPEG sample images.

---

## Phase 1 — Isolated Test Catalog & Sample Folder Setup (Windows 10/11)

1. Create a dedicated scratch folder outside your real photography drives:
   ```powershell
   New-Item -ItemType Directory -Force -Path "C:\ZoryaScratch\Catalog", "C:\ZoryaScratch\SamplePhotos", "C:\ZoryaScratch\MyLocalPresets"
   ```
2. Copy **3 to 5 non-client test RAW/JPEG photos** (e.g., personal test frames: 2 portraits under similar lighting, 1 high-ISO indoor frame, 1 outdoor/landscape frame with a slightly tilted horizon) into `C:\ZoryaScratch\SamplePhotos` — **copy**, never move.
3. Launch **Adobe Lightroom Classic** while holding **Alt** (to open the *Select Catalog* dialog) -> click **Create a New Catalog...** -> save as:
   `C:\ZoryaScratch\Catalog\ZoryaTest.lrcat`
4. Confirm the Lightroom Classic title bar reads **`ZoryaTest`**.
5. Click **Import...**, select `C:\ZoryaScratch\SamplePhotos` using **Add** (or **Copy** into `C:\ZoryaScratch\SamplePhotos`), and import the test frames.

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

## Phase 3 — Verify Default Read-Only Mode & Default Allowed-Catalog Lock

1. Start the server with **no** flags and **no** environment overrides:
   ```powershell
   Remove-Item Env:LIGHTROOM_MCP_READ_ONLY -ErrorAction SilentlyContinue
   Remove-Item Env:LIGHTROOM_MCP_ALLOWED_CATALOGS -ErrorAction SilentlyContinue
   node dist/index.js --toolsets all
   ```
2. Check stderr startup banner:
   - [ ] Confirm `read-only true (default)` is logged.
   - [ ] Confirm `writes locked until LIGHTROOM_MCP_ALLOWED_CATALOGS is set (default)` is logged.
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

1. Unlock writes **exclusively** for `C:\ZoryaScratch\Catalog\ZoryaTest.lrcat`:
   ```powershell
   $env:LIGHTROOM_MCP_READ_ONLY = "false"
   $env:LIGHTROOM_MCP_ALLOWED_CATALOGS = "C:\ZoryaScratch\Catalog\ZoryaTest.lrcat"
   ```
2. Select 1 portrait test photo in `ZoryaTest.lrcat` and run a Zorya single-photo safe edit pass:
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

1. Close Lightroom Classic.
2. Clear `LIGHTROOM_MCP_READ_ONLY` and `LIGHTROOM_MCP_ALLOWED_CATALOGS` from your shell environment so the server returns to default read-only + locked posture.
3. When reopening Lightroom Classic for real work, hold **Alt** to verify you explicitly choose your desired catalog—never keep `LIGHTROOM_MCP_ALLOWED_CATALOGS` pointed at a real client catalog.
