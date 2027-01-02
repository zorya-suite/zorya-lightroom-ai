# Zorya Lightroom AI — Settled Architecture & Agent Context (`v1`)

> **Context Protocol:** Read this file before modifying any repository file. Do not re-decide settled architecture, lower the professional quality baseline, or relax any privacy/safety invariant. Append to the Changelog at the end of every agent run.

## 1. Lineage, License & Attribution

- **Project:** `zorya-suite/zorya-lightroom-ai` (`v1`, branch `feat/v1-zorya-lightroom-ai`)
- **Upstream Base:** Forked from [`Automaat/lightroom-mcp`](https://github.com/Automaat/lightroom-mcp) (`Copyright (c) 2026 Marcin Skalski`), licensed under the **MIT License**.
- **License Preservation:** `zorya-lightroom-ai` remains MIT-licensed, preserving full upstream copyright notices (`LICENSE`, `server/LICENSE`) and third-party attributions (`THIRD_PARTY_NOTICES.md`).
- **Curated Bundled Open-Source Presets:** [`peva3/EmulsionPresets`](https://github.com/peva3/EmulsionPresets) (formerly `peva3/Lightroom-Presets`, `Copyright (c) 2026 peva3`, **MIT License**). Only verified MIT-licensed XMP files with full license text and attribution are bundled under `presets/bundled/emulsion-mit/`.
- **Non-Redistribution Rule ("Free to Use != Free to Redistribute"):**
  - Adobe built-in presets are discovered locally at runtime inside Lightroom Classic and **never** copied or redistributed.
  - User-provided XMP presets are indexed by local path and metadata stored **outside** the repository (`%APPDATA%\zorya-lightroom-ai` on Windows or `~/.config/zorya-lightroom-ai` on macOS/Linux) and **never** committed.
  - Free commercial-use external packs that prohibit redistribution (e.g., Lu's Art Factory, Preseton, Cinemora, PSD Stack Fuji 400H, Luke Taylor Portra 400 v2) are documented strictly as optional local imports subject to their authors' terms and **never** bundled, re-uploaded, or committed.

## 2. Settled Architecture

1. **Lightroom Classic Lua Plugin (`plugin/LightroomMCP.lrplugin/`):**
   - Extends `Automaat/lightroom-mcp` without rebuilding the TCP/JSON bridge.
   - Reads selection, stripped EXIF/metadata, current Develop adjustments, installed Develop presets (`preset:getSetting()`), and rendered JPEG previews.
   - Applies Develop adjustments with **named history steps** (`history_name`), presets, SDK-supported masks (`subject`, `sky`, `background`, `people`, `landscape`, linear/radial gradients, brush, range masks), crop/straightening (`CropLeft/Top/Right/Bottom`, `CropAngle`, Upright guides), snapshots, and virtual copies **only** upon authorized write commands.
2. **Local MCP Server (`server/src/`):**
   - Communicates with the Lua plugin over localhost (`127.0.0.1`) or explicitly configured private-network RFC1918/RFC4193 addresses only (public bind/connect addresses are strictly rejected).
   - Loads local authentication token from outside the repository (`LIGHTROOM_MCP_TOKEN_PATH` or `~/.config/lightroom-mcp/token`); rejects token paths inside the repository.
   - **Safe Default Posture on First Launch:**
     - `LIGHTROOM_MCP_READ_ONLY` defaults to **`true`** (read-only mode enabled unless explicitly set to `false` or `0`).
     - `LIGHTROOM_MCP_ALLOWED_CATALOGS` defaults to **locked (deny all writes)** when unset/empty; writes are permitted only when `readOnly=false` **and** the active `.lrcat` matches an explicit absolute path/pattern in `LIGHTROOM_MCP_ALLOWED_CATALOGS`.
3. **Model Router (`server/src/zorya/model-router.ts`):**
   - **AI Gate OFF by Default:** `ZORYA_AI_ENABLED` defaults to **`false`** (`AiGateDisabledError` blocks any local or cloud model call unless explicitly opted in).
   - Zero API keys or tokens in source code; credentials and endpoints load from environment variables or untracked local config outside the repository.
   - **Ollama (local, default `http://127.0.0.1:11434`):** Default local-first provider when AI is enabled for high-volume work and all data that must remain on the laptop.
   - **Gemini API:** Vision analysis and second opinion **only** when `ZORYA_AI_ENABLED=true` AND explicit per-batch cloud authorization is granted for a downscaled preview (`<= 1280px` long edge) with sensitive metadata stripped.
   - **Groq:** Fast classification, scene summarization, and short plain-language drafts (requires `ZORYA_AI_ENABLED=true` and explicit per-batch cloud authorization; receives zero raw paths, client names, or personal EXIF).
   - **Google Colab (optional):** Documented and supported strictly as a temporary heavy-batch runner via sanitized file-based I/O bundles (`exportColabBundle` / `importColabResults`) with zero saved secrets.
   - **Host-Agnostic vs. Classic SDK Split:** `server/src/zorya/*`, `config/`, and `presets/bundled/emulsion-mit/` are host-agnostic; only `plugin/LightroomMCP.lrplugin/` requires Adobe Lightroom Classic (`LrSdk`). Both **Path A** (Lightroom desktop external local round-trip via `npm run roundtrip`) and **Path B** (Lightroom Classic Lua plugin + MCP bridge) are supported side by side, sharing `ZORYA_AI_ENABLED=false` and `ZORYA_READ_ONLY=true` / `LIGHTROOM_MCP_READ_ONLY=true`. See `docs/INSTALL_NITRO5.md`.
4. **Preset Library (`server/src/zorya/preset-library.ts`):**
   - Manages three runtime tiers: (a) Lightroom-installed presets discovered via bridge, (b) user local XMP folder imports indexed outside the repo, and (c) bundled MIT open-source presets (`presets/bundled/emulsion-mit/`).
   - Every preset record carries: `name`, `source`, `license`, `redistribution_allowed`, `commercial_use_allowed`, `intended_scene`, `skin_tone_risk`, `color_risk`, `grain`, `contrast`, and `recommended_amount` (`min`, `default`, `max`).
   - **Verified SDK Limit — Preset Amount:** Lightroom Classic's Lua SDK `LrPhoto:applyDevelopPreset(preset)` has no `amount` argument. For `amount != 100` (or external XMP presets), Zorya never mocks SDK amount support; instead it linearly interpolates allowlisted scalar Develop settings against the photo's baseline settings within validator bounds, and explicitly refuses non-100% amount scaling if a preset relies on non-interpolatable tone curves, LUTs/profiles, or AI masks.
5. **Preset-Aware Recipe Engine & Local Validator (`server/src/zorya/recipe-engine.ts`, `validator.ts`):**
   - Stage 1 chooses **no preset**, **one preset**, or a **short candidate list** with plain-language reasons and recommended amount.
   - Stage 2 produces photo-specific Develop corrections after the preset across exposure, white balance, skin tones, local contrast, color harmony, sharpening, noise control, crop, horizon, SDK-supported masks, and `forbidden_to_touch` items.
   - Local validator rejects unknown keys, out-of-range values, abrupt slider jumps, unsupported mask types, and **any** generative person/face/body alteration before touching any photo.
6. **Safe Application & Before/After Verification (`server/src/zorya/safe-apply.ts`):**
   - Creates a **Virtual Copy**, captures a `"Zorya Before Edit"` **Develop Snapshot**, applies preset + recipe with **named history steps**, renders post-edit preview, and compares before vs. after (histogram, shadow/highlight clipping, skin-tone stability, sharpness/apparent noise, crop/horizon).
   - Runs a bounded number of correction passes (`<= 2` default, hard max `3`) and pauses for human review (`approve` / `correct` / `reject`) whenever confidence drops below threshold or ambiguity is detected.
7. **Editable Style Profile & Batch Reporting (`server/src/zorya/style-profile.ts`, `batch-workflow.ts`, `batch-report.ts`):**
   - Style profile (`config/style-profile.default.json` template; runtime user profile outside repo) layers shoot-type preferences and preset preferences from explicit approvals/corrections **without ever degrading the immutable professional quality floor**.
   - Batch workflow groups photos by scene, lighting, and white balance, solves the anchor photo + anchor preset/amount first, adapts per photo, and outputs sanitized Markdown and JSON reports.

## 3. Professional Photographer Quality Baseline

Zorya's reference standard is a mature, experienced professional photographer—never blind preset copying or uncritical habit imitation. Every recipe is evaluated against 11 verifiable criteria:

1. **Exposure:** Balanced tonal placement; protect highlight roll-off before pushing midtones; open shadows without milky blacks.
2. **White Balance:** Neutralize accidental color casts (fluorescent green, tungsten orange, mixed shade blue) while preserving intentional golden-hour or ambient mood.
3. **Natural Skin Tones:** Protect red/orange hue and saturation bounds; keep skin luminance believable; prohibit negative-clarity/negative-texture "plastic skin" blurring.
4. **Local Contrast:** Restrained `Texture`, `Clarity2012`, and `Dehaze` tailored to scene type (gentle on portraits, structured on architecture/landscapes).
5. **Color Harmony:** Cohesive Vibrance/Saturation balance and subtle HSL separation without gamut clipping or neon shifts.
6. **Sharpening:** Subject-appropriate `Sharpness` paired with `SharpenEdgeMasking` so smooth sky and skin pores are not over-sharpened.
7. **Noise Control:** ISO-aware `LuminanceSmoothing` and `ColorNoiseReduction` preserving micro-detail rather than smearing texture.
8. **Crop & Composition:** Suggest conservative SDK-supported framing improvements only when edge distractions or unbalanced headroom exist.
9. **Horizon Leveling:** Micro-straighten (`CropAngle`) within safe bounds when horizon or architectural verticals tilt.
10. **Scene Reading:** Explicit diagnosis of shoot type, lighting quality, and dynamic range driving preset selection and slider bounds.
11. **Batch Consistency:** Anchor-first preset, exposure, and white-balance target per scene cluster, adapted individually per frame.

## 4. Exact v1 Scope vs. Out-of-Scope Boundaries

### In Scope (`v1`)
- MIT fork with preserved `Automaat/lightroom-mcp` attribution, `peva3/EmulsionPresets` curated MIT subset, and third-party notices.
- Windows installation guide and isolated test-catalog workflow for Lightroom Classic.
- Default read-only mode (`true`) and default allowed-catalog write lock.
- Selection, stripped metadata, Develop settings, preset discovery, and rendered preview reading.
- Preset library (LrC runtime discovery + external local XMP folder indexing + curated MIT bundle) with 11-field metadata schema, license gating, redistribution blocking, and honest local scalar amount interpolation.
- Preset-aware structured recipe engine + plain-language rationale + human `approve` / `correct` / `reject` workflow + strict local validator.
- Safe application on Virtual Copy with pre-edit Snapshot, named History steps, before/after preview comparison, and bounded correction passes.
- Model router (Ollama, Gemini, Groq + optional file-based Colab bundle spec) with zero hardcoded secrets.
- Editable initial style profile enforcing the professional quality floor.
- Sanitized Markdown and JSON batch reports.
- Automated unit tests and lint/syntax verification across TypeScript, Lua, and Python.

### Strictly Out of Scope (`v1`)
- Generative fill, face swap, AI person/object removal, body reshaping, or unexposed SDK mask promises.
- Automatic publishing, social posting, or client gallery delivery.
- Editing real production Lightroom catalogs without backup (all manual test checklists target an isolated scratch `.lrcat`).
- Direct Lua plugin injection or cloud API integration with Lightroom Cloud (non-Classic) — Path A uses explicit local exported-file round-trip instead.
- Spending money, enabling paid billing, or bundling non-redistributable preset packs.

## 5. Privacy & Safety Invariants

1. **Client Photos Are Personal Data:** Local-first (`ollama` / deterministic local rubric) is the default. Cloud calls (`gemini`, `groq`) are blocked unless explicit per-batch authorization is supplied.
2. **Downscaled & Stripped Only:** Cloud vision calls never receive originals or full-resolution exports—only downscaled previews (`<= 1280px`) and essential camera exposure EXIF stripped of GPS coordinates, serial numbers, artist/client names, and filesystem paths.
3. **Editing Consent != Publishing Consent:** Authorization to analyze a downscaled preview for Develop recipe generation never grants permission to publish, store externally, or share client imagery.
4. **Zero Secrets or Personal Paths in Repo/Reports:** Auth tokens, API keys, user XMP indices, and runtime style profiles live outside the repository; batch reports redact filesystem directories and never print credentials.
5. **Non-Destructive Catalog Operations:** Never delete photos, never overwrite originals, never write outside `LIGHTROOM_MCP_ALLOWED_CATALOGS`, and always apply AI recipes on a Virtual Copy with a pre-edit Develop Snapshot.

## 6. Changelog

- **2026-12-15 (`feat/v1-zorya-lightroom-ai` — Initial Context):** Created `docs/AGENT_CONTEXT.md` establishing lineage from `Automaat/lightroom-mcp` (MIT), professional photographer quality baseline, preset library & licensing rules (including `peva3/EmulsionPresets` MIT verification and LrC SDK preset-amount local interpolation rule), model router privacy gates, v1 scope/out-of-scope boundaries, and safety invariants.
- **2026-12-15 (`feat/v1-zorya-lightroom-ai` — v1 Implementation Complete):** Implemented and verified full `v1` release + preset-aware editing amendment: extended `HandlerDevelop.lua` with optional named `history_name` steps; flipped MCP server & `.mcpb` defaults to read-only (`true`), allowed-catalog lock, external-only token paths, and localhost/private-network host checks; added curated 6-preset MIT bundle (`presets/bundled/emulsion-mit/`), `config/style-profile.default.json`, `THIRD_PARTY_NOTICES.md`, `server/src/zorya/*` (`privacy.ts`, `preset-library.ts`, `style-profile.ts`, `validator.ts`, `model-router.ts`, `recipe-engine.ts`, `safe-apply.ts`, `batch-report.ts`), `index-presets` CLI command, `README.md`, `docs/WINDOWS_MANUAL_TEST_CHECKLIST.md`, and automated unit tests (`server/tests/zorya-*.test.ts`). Verified 203 TypeScript tests, 133 Lua syntax checks + 227 Lua specs, 57 Node live-kit tests, and 20 Python tests passing before branch push.
- **2026-12-21 (`feat/v1-zorya-lightroom-ai` — Security Audit, AI Gate OFF Default, Nitro 5 & Compatibility Docs):** Audited live repo state; enforced `ZORYA_AI_ENABLED=false` AI gate by default in `model-router.ts` and `recipe-engine.ts` (`AiGateDisabledError`); removed personal name references from source/tests/docs; added trilingual (`PT-BR:`, `EN-GB:`, `AI-CTX:`) comments on all touched blocks; added reproducible release packaging script (`scripts/package-release.mjs`); created `docs/INSTALL_NITRO5.md` and updated `README.md` with explicit Adobe Lightroom desktop (no Lua plugin support, Path A round-trip) vs. Lightroom Classic (`LrSdk` Lua plugin, Path B) compatibility guidance.
- **2026-12-21 (`feat/path-a-roundtrip-cli` — Path A Round-Trip CLI & Side-by-Side Docs):** Closed the executable Path A gap by adding `server/src/zorya/roundtrip.ts`, `server/src/roundtrip-bin.ts`, `npm run roundtrip`, and synthetic unit tests (`server/tests/zorya-roundtrip.test.ts`). Enforces single-photo evaluation (rejects batch/auto/copied baselines), `ZORYA_AI_ENABLED=false` and `ZORYA_READ_ONLY=true` defaults, non-destructive output into `--out-dir` only (`.zorya-report.md`, `.zorya-report.json`, `.zorya-proposal.xmp`), and updated `README.md`, `docs/INSTALL_NITRO5.md`, and `docs/AGENT_CONTEXT.md` so Path A and Path B are both ready side by side.
- **2026-12-21 (`test/lightroom-synthetic-dry-run` — Synthetic Dry-Run Harness & Path A Overwrite Guards):** Added `server/src/zorya/dry-run-harness.ts`, `server/src/dry-run-bin.ts` (`npm run dry-run`), and `server/tests/zorya-dry-run-harness.test.ts` exercising Path A, Path B (in-memory mock bridge + MCP JSON-RPC), AI gate OFF/missing-key fail-closed behaviour, temp-only sandbox guards, and repeat-run idempotency with zero real catalogs or network calls. Hardened `server/src/zorya/roundtrip.ts` to refuse trailing-slash `.lrcat`/`.lrcat-*` `--out-dir` paths, directories containing `.lrcat` files, and input-file overwrite collisions. Updated `README.md`, `docs/INSTALL_NITRO5.md`, and `.github/workflows/ci.yml` documenting what the harness proves vs. does not prove and keeping the Nitro 5 manual step explicitly pending with a backup warning.
- **2026-12-21 (`feat/io-xmp-security-hardening-e2e` — I/O, Symlink, Size-Cap, XMP/XXE Hardening & E2E Round-Trip):** Added `server/src/zorya/io-guard.ts` (`SecurityGuardError`, `assertNoNullBytes`, `assertPathWithinBase`, `assertNotSymlink`, `readFileBufferSafe`, `readTextFileSafe`, `writeFileSafe`, `assertSafeXmpPayload`) with explicit byte caps (`MAX_RECIPE_JSON_BYTES=256KiB`, `MAX_STYLE_PROFILE_BYTES=512KiB`, `MAX_XMP_BYTES=512KiB`, `MAX_MANIFEST_JSON_BYTES=512KiB`, `MAX_EXPORT_IMAGE_BYTES=64MiB`). Hardened `parseXmpPreset` (`preset-library.ts`) against `<!DOCTYPE`, `<!ENTITY`, `SYSTEM`/`PUBLIC` XXE, null bytes, oversized XMP, and non-finite numeric attributes; hardened `loadBundledOpenSourcePresets`, `indexUserXmpFolder`, `assertPathOutsideRepo` (`privacy.ts`), `style-profile.ts`, and `roundtrip.ts` against path traversal, symlinks, disallowed recipe extensions, and silent artifact overwrites (requiring `--overwrite` opt-in, plus optional `--style-profile`). Added adversarial security + true E2E synthetic Path A XMP round-trip tests in `server/tests/zorya-io-xmp-security.test.ts`.
- **2026-12-31 (`chore/issue-7-io-xmp-security-dry-run` — Issue #7 Path, Symlink & XML Hardening in Dry Mode):** Added `canonicalizePathWithAncestors` and `MAX_XMP_TAG_COUNT` (`2000`) to `server/src/zorya/io-guard.ts`; blocked cross-platform backslash traversal (`..\\`) in `assertPathWithinBase` when `path.sep !== "\\"`; hardened `assertSafeXmpPayload` against XML 1.0 control characters, numeric null character references (`&#0;`/`&#x00;`), disallowed processing instructions (allowing only `xml`/`xpacket`), custom named entity references (allowing only `amp`/`lt`/`gt`/`quot`/`apos`), and excessive tag counts. Fixed multi-level symlink containment in `assertSyntheticSandboxDir` (`dry-run-harness.ts`), checked canonicalized `--out-dir` for `.lrcat` suffixes in `roundtrip.ts`, added `safety_refuses_traversal_symlinks_and_unsafe_xmp` to the dry-run harness, and added synthetic regression tests in `zorya-io-xmp-security.test.ts` and `zorya-dry-run-harness.test.ts`.
- **2027-01-01 (`chore/issue-10-ai-gate-cost` — Issue #10 AI Gate OFF & Unauthorized Key/Cost Guard):** Hardened `server/src/zorya/model-router.ts` with `AI_PAID_COST_ENV` (`ZORYA_ALLOW_PAID_AI`, default `false`), `parsePaidAiGate`, and `AiCostNotAuthorizedError`; prevented `router.json` (`aiEnabled: true`) from silently bypassing `ZORYA_AI_ENABLED=false`; switched `router.json` loading to `readTextFileSafe` (`MAX_MANIFEST_JSON_BYTES`); stripped cloud API keys (`GEMINI_API_KEY`, `GROQ_API_KEY`) whenever `!aiEnabled || !allowPaidCloud`; gated `ModelRouter.selectRoute()` and re-checked paid-cost authorisation + non-empty API keys in `dispatch()`. Updated `roundtrip.ts` help text, extended `dry-run-harness.ts` AI gate checks, and updated/added synthetic tests in `server/tests/zorya-router.test.ts`.
- **2027-01-01 (`feat/issue-11-path-a-batch-scene-report` — Issue #11 Path A Scene Batch & Consolidated Report):** Extended `server/src/zorya/batch-report.ts` to preserve normalized `scene_label` on `SceneGroup` and report groups, compute `consolidated_summary` across scene clusters/presets/validation/approvals, and added `runPathABatchSceneReport` for pure dry-run Path A scene batching without a Classic bridge (keeping `ZORYA_AI_ENABLED=false`, `ZORYA_ALLOW_PAID_AI=false`, and `read_only=true`, validating every recipe, generating optional in-memory XMP previews, and rendering consolidated Markdown/JSON reports). Added synthetic tests in `server/tests/zorya-workflow-report.test.ts`.
- **2027-01-02 (`feat/issue-12-skill-xmp-hardening` — Issue #12 Skill XMP Generator Hardening & Doc Accessibility Tests):** Hardened `skills/raw-photo-lightroom-preset/scripts/generate_xmp_preset.py` with `reject_control_chars`, metadata/setting length caps, finite-number and non-boolean curve-coordinate checks, symlink and size-cap guards on `load_catalog`, `MAX_XMP_BYTES` cap, `looks_like_catalog_path` (`.lrcat` refusal), resolved parent sidecar checks, and safe `--schema-info` missing-field handling. Added synthetic hardening and documentation/XMP accessibility tests in `skills/raw-photo-lightroom-preset/tests/test_generate_xmp_preset.py`.
- **2027-01-02 (`feat/issue-13-colab-denoise-optin` — Issue #13 Optional Colab Heavy-Denoise Contract):** Added `server/src/zorya/colab-denoise.ts` (re-exported in `server/src/zorya/index.ts`) isolating an optional file-based Google Colab heavy-denoise contract behind triple explicit opt-in gates (`ZORYA_COLAB_DENOISE_ENABLED=false`, `ZORYA_AI_ENABLED=false`, `ZORYA_ALLOW_PAID_AI=false` by default) plus per-batch cloud consent (`PerBatchCloudAuthorization`). Enforces `catalogWriteAllowed: false`, `autoUploadAllowed: false`, `secrets_included: false`, `.lrcat` path rejection, downscaled preview caps (`<= 1280px`), EXIF stripping, `writeFileSafe` overwrite/symlink guards (`zorya-colab-denoise-v1`), and strict allowlist schema validation on imported results (`zorya-colab-denoise-result-v1`) via `readTextFileSafe`. Added synthetic tests in `server/tests/zorya-colab-denoise.test.ts`.
