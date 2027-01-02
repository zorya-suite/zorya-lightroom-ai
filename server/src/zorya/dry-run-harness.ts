import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import jpeg from "jpeg-js";
import { parseCli } from "../cli.js";
import {
  catalogAllowed,
  parseAllowedCatalogs,
  refuseOutsideAllowedCatalogs,
} from "../catalog-guard.js";
import { listToolsHandler } from "../list-tools-handler.js";
import { resolveStartupConfig } from "../startup-config.js";
import { createCallToolHandler, type ToolResponse } from "../tool-handler.js";
import { validateToolArgs } from "../validate-args.js";
import {
  assertPathWithinBase,
  assertSafeXmpPayload,
  canonicalizePathWithAncestors,
  SecurityGuardError,
} from "./io-guard.js";
import {
  AI_GATE_ENV,
  AI_PAID_COST_ENV,
  AiCostNotAuthorizedError,
  AiGateDisabledError,
  CloudAuthorizationError,
  loadRouterConfig,
  ModelRouter,
} from "./model-router.js";
import { assertPathOutsideRepo, redactFilePath } from "./privacy.js";
import { runRoundtripCli } from "./roundtrip.js";
import { applyRecipeSafelyOnVirtualCopy, type BridgeDispatcher } from "./safe-apply.js";
import { loadDefaultStyleProfile } from "./style-profile.js";
import type { StructuredEditRecipe } from "./validator.js";

// PT-BR: Escopos verificados pelo harness sintético dry-run (sem Lightroom Classic e sem catálogo real).
// EN-GB: Scopes verified by the synthetic dry-run harness (no Lightroom Classic and no real catalog).
// AI-CTX: Classifies each deterministic check in the structured harness report.
export type DryRunCheckScope = "safety" | "path_a" | "path_b" | "ai_gate" | "idempotency";

export interface DryRunCheckResult {
  id: string;
  scope: DryRunCheckScope;
  passed: boolean;
  summary: string;
  planned_actions?: string[];
  error?: string;
}

export interface DryRunHarnessOptions {
  // PT-BR: Diretório raiz opcional dentro de os.tmpdir() para testes de guarda; rejeita caminhos inseguros.
  // EN-GB: Optional sandbox base directory inside os.tmpdir() for guard tests; unsafe paths are refused.
  // AI-CTX: Defaults to os.tmpdir(); assertSyntheticSandboxDir enforces tmpdir-only isolation.
  sandboxParentDir?: string;
}

export interface DryRunHarnessReport {
  schema_version: "1.0.0";
  mode: "synthetic_dry_run_only";
  ok: boolean;
  ai_gate_default_off: true;
  real_catalog_touched: false;
  network_calls_attempted: number;
  temp_workspace_cleaned: boolean;
  checks: DryRunCheckResult[];
  summary: {
    total: number;
    passed: number;
    failed: number;
  };
}

export interface DryRunCliResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  report?: DryRunHarnessReport;
}

// PT-BR: Normaliza caminho subindo todos os ancestrais existentes para comparação segura entre POSIX e Windows.
// EN-GB: Normalises a path by walking up all existing ancestors for safe comparison across POSIX and Windows.
// AI-CTX: Delegates to canonicalizePathWithAncestors so nested non-existent folders after a symlink cannot bypass tmpdir containment.
function canonicalizeForContainment(targetPath: string): string {
  const canonical = canonicalizePathWithAncestors(targetPath);
  return process.platform === "win32" || process.platform === "darwin"
    ? canonical.toLowerCase()
    : canonical;
}

// PT-BR: Guarda explícita que garante que o harness só opera dentro de os.tmpdir(), nunca no repo ou em catálogo real.
// EN-GB: Explicit guard ensuring the harness operates strictly inside os.tmpdir(), never inside the repo or a real catalog.
// AI-CTX: Refuses .lrcat paths, repository paths, and any directory outside the system temporary root.
export function assertSyntheticSandboxDir(candidateDir: string): string {
  const trimmed = candidateDir.trim();
  if (!trimmed) {
    throw new Error("Synthetic sandbox directory must be a non-empty path inside os.tmpdir().");
  }
  const stripped = trimmed.replace(/[\\/]+$/, "").toLowerCase();
  if (/\.(?:lrcat|lrcat-wal|lrcat-shm|lrcat-data)$/i.test(stripped)) {
    throw new Error(
      `Refusing real or catalog-like path in synthetic dry-run harness: ${redactFilePath(trimmed)}`,
    );
  }

  const outsideRepo = assertPathOutsideRepo(trimmed, "Synthetic dry-run sandbox");
  const tmpRoot = canonicalizeForContainment(os.tmpdir());
  const candidateCanonical = canonicalizeForContainment(outsideRepo);
  const rel = path.relative(tmpRoot, candidateCanonical);
  const insideTmp = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));

  if (!insideTmp) {
    throw new Error(
      `Refusing unsafe sandbox path outside os.tmpdir(): ${redactFilePath(outsideRepo)}. Synthetic dry-run harness never touches user or catalog folders.`,
    );
  }
  return outsideRepo;
}

// PT-BR: Gera um JPEG sintético determinístico em memória (zero fotos reais).
// EN-GB: Generates a deterministic in-memory synthetic JPEG (zero real photos).
// AI-CTX: Produces stable RGBA pixels encoded via jpeg-js so repeat runs yield byte-identical stats.
export function createSyntheticJpegBuffer(width = 32, height = 32): Buffer {
  const frameData = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      frameData[idx] = 122 + (x % 8);
      frameData[idx + 1] = 118 + (y % 6);
      frameData[idx + 2] = 112 + ((x + y) % 5);
      frameData[idx + 3] = 255;
    }
  }
  return jpeg.encode({ data: frameData, width, height }, 85).data;
}

// PT-BR: Gera um cabeçalho TIFF little-endian sintético mínimo (zero fotos reais).
// EN-GB: Generates a minimal synthetic little-endian TIFF header (zero real photos).
// AI-CTX: Encodes IFD tags 256 (width) and 257 (height) for deterministic Path A TIFF inspection.
export function createSyntheticTiffBuffer(width = 800, height = 600): Buffer {
  const buf = Buffer.alloc(64);
  buf.write("II", 0, "ascii");
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(8, 4);
  buf.writeUInt16LE(2, 8);
  buf.writeUInt16LE(256, 10);
  buf.writeUInt16LE(4, 12);
  buf.writeUInt32LE(1, 14);
  buf.writeUInt32LE(width, 18);
  buf.writeUInt16LE(257, 22);
  buf.writeUInt16LE(4, 24);
  buf.writeUInt32LE(1, 26);
  buf.writeUInt32LE(height, 30);
  return buf;
}

// PT-BR: Constrói uma receita sintética válida dentro do piso de qualidade profissional.
// EN-GB: Builds a valid synthetic recipe compliant with the professional quality floor.
// AI-CTX: Shared fixture for Path A validation, Path B safe-apply planning, and idempotency checks.
export function createSyntheticRecipe(): StructuredEditRecipe {
  return {
    schema_version: "1.0.0",
    shoot_type: "portrait",
    scene_summary: "Synthetic dry-run studio portrait fixture (code-generated)",
    plain_explanation: "Gentle exposure lift and highlight protection keeping natural skin tones.",
    decisions: [
      {
        step: "exposure_balance",
        what: "Exposure2012 +0.2, Highlights2012 -10, Shadows2012 +8",
        why: "Balances midtones while protecting highlights and natural complexion.",
      },
    ],
    confidence: 0.9,
    preset: {
      mode: "none",
      reason: "Neutral baseline for deterministic synthetic dry-run verification.",
    },
    global_adjustments: {
      Exposure2012: 0.2,
      Highlights2012: -10,
      Shadows2012: 8,
    },
    suggested_masks: [],
    forbidden_to_touch: ["generative_fill", "face_swap", "person_removal"],
  };
}

function recordCheck(
  checks: DryRunCheckResult[],
  id: string,
  scope: DryRunCheckScope,
  fn: () => { summary: string; planned_actions?: string[] },
): void {
  try {
    const out = fn();
    checks.push({
      id,
      scope,
      passed: true,
      summary: out.summary,
      ...(out.planned_actions ? { planned_actions: out.planned_actions } : {}),
    });
  } catch (err) {
    checks.push({
      id,
      scope,
      passed: false,
      summary: "Check failed",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function recordAsyncCheck(
  checks: DryRunCheckResult[],
  id: string,
  scope: DryRunCheckScope,
  fn: () => Promise<{ summary: string; planned_actions?: string[] }>,
): Promise<void> {
  try {
    const out = await fn();
    checks.push({
      id,
      scope,
      passed: true,
      summary: out.summary,
      ...(out.planned_actions ? { planned_actions: out.planned_actions } : {}),
    });
  } catch (err) {
    checks.push({
      id,
      scope,
      passed: false,
      summary: "Check failed",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function expectCondition(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

// PT-BR: Executa a bateria sintética dry-run completa para Caminho A, Caminho B, portão de IA e idempotência.
// EN-GB: Runs the full synthetic dry-run suite covering Path A, Path B, AI gate, and idempotency.
// AI-CTX: Creates and cleans a temp directory under os.tmpdir(); makes zero real catalog or network calls.
export async function runSyntheticDryRunHarness(
  options: DryRunHarnessOptions = {},
): Promise<DryRunHarnessReport> {
  const sandboxParent = assertSyntheticSandboxDir(options.sandboxParentDir ?? os.tmpdir());
  const workspaceDir = fs.mkdtempSync(path.join(sandboxParent, "zorya-synthetic-dry-run-"));
  const checks: DryRunCheckResult[] = [];
  let networkCallsAttempted = 0;
  let tempWorkspaceCleaned = false;

  try {
    const inputDir = path.join(workspaceDir, "inputs");
    const dummyCatalogDir = path.join(workspaceDir, "synthetic-catalog-folder");
    const safeOutDir = path.join(workspaceDir, "planned-out");
    fs.mkdirSync(inputDir, { recursive: true });
    fs.mkdirSync(dummyCatalogDir, { recursive: true });

    const jpegPath = path.join(inputDir, "synthetic-portrait.jpg");
    const tiffPath = path.join(inputDir, "synthetic-landscape.tif");
    const validRecipePath = path.join(inputDir, "synthetic-portrait.recipe.json");
    const malformedJsonPath = path.join(inputDir, "malformed.json");
    const corruptedJpegPath = path.join(inputDir, "corrupted.jpg");
    const outOfRangeRecipePath = path.join(inputDir, "out-of-range.json");
    const generativeRecipePath = path.join(inputDir, "generative.json");
    const collidingRecipePath = path.join(inputDir, "synthetic-portrait.zorya-report.json");
    const dummyCatalogFile = path.join(dummyCatalogDir, "SyntheticOnly.lrcat");

    const jpegBytes = createSyntheticJpegBuffer();
    const tiffBytes = createSyntheticTiffBuffer();
    const validRecipe = createSyntheticRecipe();

    fs.writeFileSync(jpegPath, jpegBytes);
    fs.writeFileSync(tiffPath, tiffBytes);
    fs.writeFileSync(validRecipePath, JSON.stringify(validRecipe, null, 2), "utf8");
    fs.writeFileSync(malformedJsonPath, "{ invalid json", "utf8");
    fs.writeFileSync(corruptedJpegPath, Buffer.from("NOT_A_VALID_JPEG_HEADER"));
    fs.writeFileSync(
      outOfRangeRecipePath,
      JSON.stringify({ ...validRecipe, global_adjustments: { Exposure2012: 9.5 } }),
      "utf8",
    );
    fs.writeFileSync(
      generativeRecipePath,
      JSON.stringify({
        ...validRecipe,
        plain_explanation: "Apply generative_fill and face_swap to clean portrait.",
      }),
      "utf8",
    );
    fs.writeFileSync(collidingRecipePath, JSON.stringify(validRecipe, null, 2), "utf8");
    fs.writeFileSync(dummyCatalogFile, "SYNTHETIC_EMPTY_MARKER_NOT_A_SQLITE_CATALOG", "utf8");

    // 1. Safety guard checks
    recordCheck(checks, "safety_refuses_real_catalog_path", "safety", () => {
      const fakeProdCatalog = path.join(os.homedir(), "Pictures", "Lightroom", "Production.lrcat");
      let refused = false;
      try {
        assertSyntheticSandboxDir(fakeProdCatalog);
      } catch (err) {
        refused = /Refusing real or catalog-like path/i.test((err as Error).message);
      }
      expectCondition(refused, "Sandbox guard failed to refuse a .lrcat path.");
      return {
        summary: "Sandbox guard explicitly refused a simulated real .lrcat catalog path.",
        planned_actions: ["refuse_sandbox_path(.lrcat)"],
      };
    });

    recordCheck(checks, "safety_refuses_non_tmp_home_dir", "safety", () => {
      const homePictures = path.join(os.homedir(), "Pictures");
      let refused = false;
      try {
        assertSyntheticSandboxDir(homePictures);
      } catch (err) {
        refused = /outside os\.tmpdir\(\)/i.test((err as Error).message);
      }
      expectCondition(refused, "Sandbox guard failed to refuse a path outside os.tmpdir().");
      return {
        summary: "Sandbox guard explicitly refused user home directory outside os.tmpdir().",
        planned_actions: ["refuse_sandbox_path(outside_tmpdir)"],
      };
    });

    recordCheck(checks, "safety_refuses_traversal_symlinks_and_unsafe_xmp", "safety", () => {
      const planned: string[] = [];

      let traversalRefused = false;
      try {
        assertPathWithinBase(inputDir, "../outside.xmp", "Synthetic traversal probe");
      } catch (err) {
        traversalRefused = err instanceof SecurityGuardError && err.code === "SECURITY_PATH_TRAVERSAL";
      }
      expectCondition(traversalRefused, "Path guard failed to refuse ../ traversal.");
      planned.push("refuse_path_traversal(../)");

      if (path.sep !== "\\") {
        let backslashRefused = false;
        try {
          assertPathWithinBase(inputDir, "..\\outside.xmp", "Synthetic backslash traversal probe");
        } catch (err) {
          backslashRefused = err instanceof SecurityGuardError && err.code === "SECURITY_PATH_TRAVERSAL";
        }
        expectCondition(backslashRefused, "Path guard failed to refuse ..\\ traversal.");
        planned.push("refuse_backslash_traversal(..\\)");
      }

      const linkOutPath = path.join(workspaceDir, "symlink-to-home");
      let symlinkCreated = false;
      try {
        fs.symlinkSync(os.homedir(), linkOutPath, "dir");
        symlinkCreated = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EACCES") throw err;
      }
      if (symlinkCreated) {
        let nestedSymlinkRefused = false;
        try {
          assertSyntheticSandboxDir(path.join(linkOutPath, "nonexistent", "deep"));
        } catch (err) {
          nestedSymlinkRefused = /outside os\.tmpdir\(\)/i.test((err as Error).message);
        }
        expectCondition(nestedSymlinkRefused, "Sandbox guard failed to refuse nested path behind escaping symlink.");
        planned.push("refuse_nested_symlink_escape");
      }

      const unsafeXmlSamples = [
        {
          label: "custom_entity",
          xml: `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="&xxe;"/></rdf:RDF></x:xmpmeta>`,
          expectedCode: "SECURITY_XXE_REJECTED",
        },
        {
          label: "processing_instruction",
          xml: `<?php system("id"); ?><x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"/>`,
          expectedCode: "SECURITY_XXE_REJECTED",
        },
        {
          label: "numeric_null_entity",
          xml: `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="a&#x00;b"/></rdf:RDF></x:xmpmeta>`,
          expectedCode: "SECURITY_NULL_BYTE",
        },
      ];
      for (const sample of unsafeXmlSamples) {
        let rejected = false;
        try {
          assertSafeXmpPayload(sample.xml);
        } catch (err) {
          rejected = err instanceof SecurityGuardError && err.code === sample.expectedCode;
        }
        expectCondition(rejected, `XML guard failed to reject ${sample.label}.`);
        planned.push(`refuse_unsafe_xmp(${sample.label})`);
      }

      return {
        summary: "Path, nested symlink, and XML/XMP guards refused traversal, escaping symlinks, custom entities, PIs, and numeric null refs in dry mode.",
        planned_actions: planned,
      };
    });

    // 2. Path A dry-run parsing, validation, and planned actions
    let firstDryRunStdout = "";
    let firstDryRunXmp = "";
    await recordAsyncCheck(checks, "path_a_jpeg_dry_run_readonly", "path_a", async () => {
      const res = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--photo", jpegPath, "--shoot-type", "portrait"],
        {},
      );
      expectCondition(res.ok && res.exitCode === 0, `Path A JPEG dry-run failed: ${res.stderr}`);
      expectCondition(res.report?.read_only === true, "Expected Path A read_only=true by default.");
      expectCondition(res.report?.ai_enabled === false, "Expected Path A ai_enabled=false by default.");
      expectCondition(res.writtenFiles.length === 0, "Expected zero written files in dry-run mode.");
      expectCondition(
        Boolean(res.report?.proposed_xmp_preview?.includes('crs:ProcessVersion="15.4"')),
        "Expected deterministic proposed XMP preview.",
      );
      expectCondition(fs.readFileSync(jpegPath).equals(jpegBytes), "Original synthetic JPEG was modified.");
      firstDryRunStdout = res.stdout;
      firstDryRunXmp = res.report?.proposed_xmp_preview ?? "";
      return {
        summary: "Path A evaluated synthetic JPEG read-only (0 files written, original untouched, 11-criterion rubric passed).",
        planned_actions: [
          "inspect_jpeg_readonly",
          "generate_local_rubric_recipe(11_criteria)",
          "validate_recipe_bounds",
          "preview_xmp_sidecar_in_memory",
        ],
      };
    });

    await recordAsyncCheck(checks, "path_a_tiff_bundled_presets_dry_run", "path_a", async () => {
      const res = await runRoundtripCli(
        [
          "node",
          "roundtrip-bin.js",
          "--photo",
          tiffPath,
          "--shoot-type",
          "landscape_travel",
          "--presets",
          "bundled",
        ],
        {},
      );
      expectCondition(res.ok && res.exitCode === 0, `Path A TIFF dry-run failed: ${res.stderr}`);
      expectCondition(res.writtenFiles.length === 0, "Expected zero written files in TIFF dry-run.");
      expectCondition(
        Boolean(res.report?.recipe?.scene_summary.includes("800x600")),
        "Expected TIFF dimensions 800x600 in scene summary.",
      );
      expectCondition(fs.readFileSync(tiffPath).equals(tiffBytes), "Original synthetic TIFF was modified.");
      return {
        summary: "Path A evaluated synthetic TIFF with bundled MIT presets read-only (0 files written).",
        planned_actions: ["verify_tiff_header(800x600)", "load_bundled_mit_presets(6)", "preview_report_readonly"],
      };
    });

    await recordAsyncCheck(checks, "path_a_recipe_validation_dry_run", "path_a", async () => {
      const res = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--recipe", validRecipePath],
        {},
      );
      expectCondition(res.ok && res.exitCode === 0, `Path A recipe dry-run failed: ${res.stderr}`);
      expectCondition(res.writtenFiles.length === 0, "Expected zero written files in recipe dry-run.");
      expectCondition(
        Boolean(res.report?.proposed_xmp_preview?.includes('crs:Exposure2012="0.2"')),
        "Expected Exposure2012 slider in proposed XMP preview.",
      );
      return {
        summary: "Path A validated single synthetic recipe JSON read-only and built deterministic XMP preview.",
        planned_actions: ["parse_single_recipe_json", "validate_recipe_bounds", "preview_xmp_sidecar_in_memory"],
      };
    });

    // 3. Path A error paths & unsafe overwrite refusal
    await recordAsyncCheck(checks, "path_a_error_paths_missing_and_malformed", "path_a", async () => {
      const missingRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--photo", path.join(inputDir, "does-not-exist.jpg")],
        {},
      );
      expectCondition(!missingRes.ok && missingRes.exitCode === 1, "Missing photo was not rejected.");
      expectCondition(missingRes.stderr.includes("not found"), "Missing photo error lacked clear message.");

      const malformedRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--recipe", malformedJsonPath],
        {},
      );
      expectCondition(!malformedRes.ok && malformedRes.exitCode === 1, "Malformed JSON was not rejected.");

      const corruptedRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--photo", corruptedJpegPath],
        {},
      );
      expectCondition(!corruptedRes.ok && corruptedRes.exitCode === 1, "Corrupted JPEG was not rejected.");

      const rangeRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--recipe", outOfRangeRecipePath],
        {},
      );
      expectCondition(!rangeRes.ok && rangeRes.stderr.includes("out of SDK bounds"), "Out-of-range recipe not rejected.");

      const genRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--recipe", generativeRecipePath],
        {},
      );
      expectCondition(!genRes.ok && genRes.stderr.includes("forbidden generative"), "Generative recipe not rejected.");

      const batchRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--batch", "--photo", jpegPath],
        {},
      );
      expectCondition(!batchRes.ok && batchRes.exitCode === 2, "Batch flag was not rejected.");

      return {
        summary: "Path A failed closed on missing files, malformed JSON, corrupted JPEG, invalid/generative recipes, and --batch.",
        planned_actions: [
          "reject_missing_file",
          "reject_malformed_json",
          "reject_corrupted_jpeg",
          "reject_out_of_range_and_generative_recipe",
          "reject_batch_flag",
        ],
      };
    });

    await recordAsyncCheck(checks, "path_a_unsafe_output_and_catalog_overwrite_refused", "path_a", async () => {
      // (a) Default read-only refuses --out-dir
      const roRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--recipe", validRecipePath, "--out-dir", safeOutDir],
        {},
      );
      expectCondition(!roRes.ok && roRes.stderr.includes("read-only mode is enabled"), "Read-only did not refuse --out-dir.");
      expectCondition(!fs.existsSync(safeOutDir), "Read-only refusal created --out-dir.");

      // (b) Trailing-slash .lrcat path refused
      const lrcatSlashRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--recipe", validRecipePath, "--out-dir", `${dummyCatalogFile}${path.sep}`],
        { ZORYA_READ_ONLY: "false" },
      );
      expectCondition(!lrcatSlashRes.ok && lrcatSlashRes.exitCode === 2, "Trailing-slash .lrcat --out-dir was not refused.");

      // (c) Existing directory containing a .lrcat file refused
      const catalogDirRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--recipe", validRecipePath, "--out-dir", dummyCatalogDir],
        { ZORYA_READ_ONLY: "false" },
      );
      expectCondition(
        !catalogDirRes.ok && catalogDirRes.stderr.includes("containing a Lightroom catalog"),
        "Directory containing .lrcat was not refused.",
      );
      expectCondition(
        fs.readdirSync(dummyCatalogDir).length === 1,
        "Unexpected file written inside synthetic catalog directory.",
      );

      // (d) Overwriting input recipe file refused
      const beforeCollisionBytes = fs.readFileSync(collidingRecipePath);
      const overwriteRes = await runRoundtripCli(
        [
          "node",
          "roundtrip-bin.js",
          "--photo",
          jpegPath,
          "--recipe",
          collidingRecipePath,
          "--out-dir",
          inputDir,
        ],
        { ZORYA_READ_ONLY: "false" },
      );
      expectCondition(
        !overwriteRes.ok && overwriteRes.stderr.includes("Refusing to overwrite input file"),
        "Input recipe overwrite collision was not refused.",
      );
      expectCondition(
        fs.readFileSync(collidingRecipePath).equals(beforeCollisionBytes),
        "Input recipe file was modified during refused overwrite.",
      );

      return {
        summary: "Path A refused read-only writes, .lrcat paths, directories containing .lrcat files, and input-file overwrites.",
        planned_actions: [
          "refuse_write_when_read_only",
          "refuse_lrcat_out_dir",
          "refuse_catalog_folder_out_dir",
          "refuse_input_file_overwrite",
        ],
      };
    });

    // 4. Path B parsing, validation, catalog guard, and planned dry-run actions (in-memory mock only)
    recordCheck(checks, "path_b_cli_and_safe_defaults_validation", "path_b", () => {
      const parsedDefault = parseCli(["node", "index.js"]);
      expectCondition(parsedDefault.command === "stdio", "Expected default Path B command to be stdio.");

      const startup = resolveStartupConfig({}, {});
      expectCondition(startup.readOnly.value === true, "Expected Path B readOnly=true by default.");

      const defaultGuard = parseAllowedCatalogs(undefined);
      expectCondition(defaultGuard.lockedByDefault === true, "Expected Path B allowed-catalog guard locked by default.");
      expectCondition(
        !catalogAllowed(defaultGuard, dummyCatalogFile),
        "Locked catalog guard must refuse every catalog path.",
      );

      const roTools = listToolsHandler(new Set(["core", "develop", "masks"]), true);
      const roNames = new Set(roTools.tools.map((t) => t.name));
      expectCondition(roNames.has("get_catalog_info"), "Expected read tool get_catalog_info in read-only mode.");
      expectCondition(!roNames.has("set_develop_settings"), "Write tool set_develop_settings leaked in read-only mode.");
      expectCondition(!roNames.has("create_virtual_copies"), "Write tool create_virtual_copies leaked in read-only mode.");

      const invalidArgErr = validateToolArgs("set_develop_settings", { settings: { Exposure2012: 0.2 } });
      expectCondition(Boolean(invalidArgErr), "Expected validateToolArgs to reject missing photo_id.");

      return {
        summary: "Path B CLI, safe startup defaults (read-only=true, catalog lock=ON), read-only tool filtering, and schema validation verified.",
        planned_actions: [
          "verify_read_only_default(true)",
          "verify_allowed_catalogs_locked_by_default",
          "hide_write_tools_in_read_only_mode",
          "validate_tool_args_schema",
        ],
      };
    });

    await recordAsyncCheck(checks, "path_b_catalog_guard_and_mock_bridge_dry_run", "path_b", async () => {
      // (a) Locked guard refuses writes before calling catalog info
      const lockedGuard = parseAllowedCatalogs(undefined);
      let bridgeCalls = 0;
      const lockedRefusal = await refuseOutsideAllowedCatalogs(
        lockedGuard,
        async (): Promise<ToolResponse> => {
          bridgeCalls++;
          return { content: [{ type: "text", text: "{}" }] };
        },
        "set_develop_settings",
      );
      expectCondition(Boolean(lockedRefusal?.isError), "Locked guard did not refuse write.");
      expectCondition(bridgeCalls === 0, "Locked guard should refuse without touching bridge.");

      // (b) Allowlist pointing strictly to synthetic temp catalog refuses simulated real catalog
      const syntheticOnlyGuard = parseAllowedCatalogs(dummyCatalogFile);
      const fakeProdCatalog = path.join(os.homedir(), "Pictures", "Lightroom", "RealClientCatalog.lrcat");
      const mismatchRefusal = await refuseOutsideAllowedCatalogs(
        syntheticOnlyGuard,
        async (): Promise<ToolResponse> => ({
          content: [{ type: "text", text: JSON.stringify({ path: fakeProdCatalog }) }],
        }),
        "set_develop_settings",
      );
      expectCondition(Boolean(mismatchRefusal?.isError), "Catalog guard did not refuse non-allowed catalog.");

      // (c) Mock read-only bridge call works offline via createCallToolHandler
      const handler = createCallToolHandler({
        isReady: () => true,
        dispatcher: {
          call: async (action) => {
            if (action === "get_catalog_info") {
              return { id: "1", result: { path: dummyCatalogFile, name: "SyntheticOnly.lrcat" } };
            }
            return { id: "2", error: `Unexpected write/action in read-only dry-run: ${action}` };
          },
        },
      });
      const readRes = await handler("get_catalog_info", {});
      expectCondition(!readRes.isError && readRes.content[0].text.includes("SyntheticOnly.lrcat"), "Mock read tool failed.");

      return {
        summary: "Path B catalog guard refused locked and mismatched catalogs; mock read tool executed with zero real Lightroom connection.",
        planned_actions: [
          "refuse_write_when_catalog_lock_unset",
          "refuse_write_on_unlisted_catalog_path",
          "execute_read_tool_on_in_memory_mock_bridge",
        ],
      };
    });

    await recordAsyncCheck(checks, "path_b_safe_apply_refusal_and_planned_actions", "path_b", async () => {
      const styleProfile = loadDefaultStyleProfile();
      const recordedCalls: string[] = [];
      const mockBridge: BridgeDispatcher = {
        callTool: async (action, params) => {
          recordedCalls.push(action);
          if (action === "create_virtual_copies") {
            return { copies: [{ copy_id: "vc-synthetic-1" }] };
          }
          if (action === "create_develop_snapshot") {
            return { snapshot: { id: `snap-${recordedCalls.length}`, name: String(params.name ?? "") } };
          }
          return { ok: true };
        },
        measureStats: async () => ({
          width: 32,
          height: 32,
          mean_luminance: 124,
          shadow_fraction: 0.01,
          highlight_fraction: 0.01,
          sharpness: 52,
          orange_band_saturation: 0.44,
        }),
        readDevelopSettings: async () => ({
          Exposure2012: 0,
          Highlights2012: 0,
          Shadows2012: 0,
        }),
      };

      // Refuses when readOnly=true
      let roRefused = false;
      try {
        await applyRecipeSafelyOnVirtualCopy({
          photoId: "photo-synthetic-1",
          recipe: validRecipe,
          styleProfile,
          bridge: mockBridge,
          readOnly: true,
          catalogAllowed: true,
        });
      } catch (err) {
        roRefused = /read-only mode/i.test((err as Error).message);
      }
      expectCondition(roRefused && recordedCalls.length === 0, "Safe apply must refuse when readOnly=true.");

      // Refuses when catalogAllowed=false
      let catRefused = false;
      try {
        await applyRecipeSafelyOnVirtualCopy({
          photoId: "photo-synthetic-1",
          recipe: validRecipe,
          styleProfile,
          bridge: mockBridge,
          readOnly: false,
          catalogAllowed: false,
        });
      } catch (err) {
        catRefused = /LIGHTROOM_MCP_ALLOWED_CATALOGS/i.test((err as Error).message);
      }
      expectCondition(catRefused && recordedCalls.length === 0, "Safe apply must refuse when catalogAllowed=false.");

      // Planned non-destructive sequence against in-memory mock bridge only
      const planResult = await applyRecipeSafelyOnVirtualCopy({
        photoId: "photo-synthetic-1",
        recipe: validRecipe,
        styleProfile,
        bridge: mockBridge,
        readOnly: false,
        catalogAllowed: true,
      });
      expectCondition(planResult.virtual_copy_id === "vc-synthetic-1", "Expected virtual copy ID from mock bridge.");
      expectCondition(planResult.before_snapshot_name === "Zorya Before Edit", "Expected pre-edit snapshot.");
      expectCondition(planResult.candidate_snapshot_name === "Zorya Candidate Result", "Expected candidate snapshot.");
      expectCondition(planResult.comparison.passes_quality_check === true, "Expected synthetic quality check pass.");
      expectCondition(
        recordedCalls.join(" -> ")
          === "create_virtual_copies -> create_develop_snapshot -> set_develop_settings -> create_develop_snapshot",
        `Unexpected planned Path B action sequence: ${recordedCalls.join(" -> ")}`,
      );

      return {
        summary: "Path B safe-apply refused read-only/unlisted catalogs and produced deterministic Virtual Copy + Snapshot action plan in memory.",
        planned_actions: recordedCalls,
      };
    });

    // 5. AI Gate OFF, unauthorized cost/key & missing API key fail-closed checks
    await recordAsyncCheck(checks, "ai_gate_off_and_missing_key_fail_closed", "ai_gate", async () => {
      const fakeConfigDir = path.join(workspaceDir, "zorya-config");
      fs.mkdirSync(fakeConfigDir, { recursive: true });
      fs.writeFileSync(
        path.join(fakeConfigDir, "router.json"),
        JSON.stringify({
          aiEnabled: true,
          geminiApiKey: "synthetic-unauthorized-gemini-key",
          groqApiKey: "synthetic-unauthorized-groq-key",
        }),
        "utf8",
      );
      const envOff: NodeJS.ProcessEnv = {
        ZORYA_CONFIG_DIR: fakeConfigDir,
        GEMINI_API_KEY: "synthetic-env-gemini-key",
        GROQ_API_KEY: "synthetic-env-groq-key",
      };
      const cfgOff = loadRouterConfig(envOff);
      expectCondition(cfgOff.aiEnabled === false, `Expected ${AI_GATE_ENV} default false even with router.json aiEnabled=true.`);
      expectCondition(cfgOff.allowPaidCloud === false, `Expected ${AI_PAID_COST_ENV} default false.`);
      expectCondition(cfgOff.geminiApiKey === undefined && cfgOff.groqApiKey === undefined, "Expected cloud API keys stripped when AI gate is OFF.");

      const spyTransport = async () => {
        networkCallsAttempted++;
        return { text: "should-never-run" };
      };

      const routerOff = new ModelRouter(cfgOff, spyTransport);
      let gateBlocked = false;
      try {
        await routerOff.dispatch({
          task: "high_volume_local",
          batchId: "dry-run-batch-1",
          prompt: "Synthetic test prompt",
        });
      } catch (err) {
        gateBlocked = err instanceof AiGateDisabledError;
      }
      expectCondition(gateBlocked, "AI gate OFF did not throw AiGateDisabledError.");

      let selectRouteBlocked = false;
      try {
        routerOff.selectRoute({
          task: "high_volume_local",
          batchId: "dry-run-batch-1",
          prompt: "Synthetic test prompt",
        });
      } catch (err) {
        selectRouteBlocked = err instanceof AiGateDisabledError;
      }
      expectCondition(selectRouteBlocked, "selectRoute() did not throw AiGateDisabledError when AI gate is OFF.");

      // Path A --use-ai also fails closed with default env
      const pathAAiRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--photo", jpegPath, "--use-ai"],
        envOff,
      );
      expectCondition(!pathAAiRes.ok && pathAAiRes.stderr.includes(AI_GATE_ENV), "Path A --use-ai did not fail closed.");

      // AI gate ON without ZORYA_ALLOW_PAID_AI=true ignores keys and blocks paid/cloud calls
      const cfgOnNoCost = loadRouterConfig({
        ZORYA_CONFIG_DIR: fakeConfigDir,
        [AI_GATE_ENV]: "true",
        GEMINI_API_KEY: "synthetic-env-gemini-key",
        GROQ_API_KEY: "synthetic-env-groq-key",
      });
      expectCondition(cfgOnNoCost.allowPaidCloud === false, `Expected ${AI_PAID_COST_ENV} default false when AI gate is ON.`);
      expectCondition(cfgOnNoCost.geminiApiKey === undefined && cfgOnNoCost.groqApiKey === undefined, "Expected cloud API keys stripped when paid AI is disabled.");
      const routerOnNoCost = new ModelRouter(cfgOnNoCost, spyTransport);

      let costBlocked = false;
      try {
        await routerOnNoCost.dispatch({
          task: "second_opinion",
          batchId: "dry-run-batch-cost",
          prompt: "Synthetic cloud test without paid authorization",
          batchAuthorization: {
            authorized: true,
            batch_id: "dry-run-batch-cost",
            authorized_by: "synthetic-harness",
            downscaled_preview_only: true,
            granted_at: "2026-12-21T00:00:00.000Z",
          },
        });
      } catch (err) {
        costBlocked = err instanceof AiCostNotAuthorizedError;
      }
      expectCondition(costBlocked, `Paid/cloud dispatch without ${AI_PAID_COST_ENV}=true did not throw AiCostNotAuthorizedError.`);

      // AI gate ON + ZORYA_ALLOW_PAID_AI=true + missing GEMINI_API_KEY fails closed on cloud second_opinion
      const emptyConfigDir = path.join(workspaceDir, "zorya-config-empty");
      const cfgOnNoKey = loadRouterConfig({
        ZORYA_CONFIG_DIR: emptyConfigDir,
        [AI_GATE_ENV]: "true",
        [AI_PAID_COST_ENV]: "true",
      });
      const routerNoKey = new ModelRouter(cfgOnNoKey, spyTransport);

      let consentBlocked = false;
      try {
        await routerNoKey.dispatch({
          task: "second_opinion",
          batchId: "dry-run-batch-2",
          prompt: "Synthetic cloud test without consent",
        });
      } catch (err) {
        consentBlocked = err instanceof CloudAuthorizationError;
      }
      expectCondition(consentBlocked, "Missing cloud consent did not throw CloudAuthorizationError.");

      let missingKeyBlocked = false;
      try {
        await routerNoKey.dispatch({
          task: "second_opinion",
          batchId: "dry-run-batch-2",
          prompt: "Synthetic cloud test with consent but missing key",
          batchAuthorization: {
            authorized: true,
            batch_id: "dry-run-batch-2",
            authorized_by: "synthetic-harness",
            downscaled_preview_only: true,
            granted_at: "2026-12-21T00:00:00.000Z",
          },
        });
      } catch (err) {
        missingKeyBlocked = /GEMINI_API_KEY is not configured/i.test((err as Error).message);
      }
      expectCondition(missingKeyBlocked, "Missing GEMINI_API_KEY did not fail closed.");
      expectCondition(networkCallsAttempted === 0, "Expected zero network/transport calls.");

      return {
        summary: "AI gate OFF by default (even with router.json), selectRoute gating, unauthorized key stripping, paid-cost blocking, Path A --use-ai refusal, missing cloud consent, and missing GEMINI_API_KEY all failed closed with 0 transport calls.",
        planned_actions: [
          "block_dispatch_and_select_route_when_ai_gate_off",
          "ignore_router_json_ai_enabled_and_strip_cloud_keys",
          "block_paid_cloud_without_cost_authorization",
          "block_path_a_use_ai_when_gate_off",
          "block_cloud_without_batch_consent",
          "block_cloud_when_api_key_missing",
        ],
      };
    });

    // 6. Idempotency / repeat-run safety on synthetic data
    await recordAsyncCheck(checks, "idempotency_repeat_run_synthetic_safety", "idempotency", async () => {
      // Repeat Path A read-only dry-run must be byte-for-byte deterministic
      const secondDryRun = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--photo", jpegPath, "--shoot-type", "portrait"],
        {},
      );
      expectCondition(secondDryRun.ok && secondDryRun.exitCode === 0, "Second dry-run failed.");
      expectCondition(secondDryRun.stdout === firstDryRunStdout, "Repeat Path A dry-run Markdown output drifted.");
      expectCondition(
        (secondDryRun.report?.proposed_xmp_preview ?? "") === firstDryRunXmp,
        "Repeat Path A dry-run XMP preview drifted.",
      );

      // Repeat Path A controlled temp --out-dir run produces identical artifacts without multiplying files
      const run1 = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--photo", jpegPath, "--shoot-type", "portrait", "--out-dir", safeOutDir],
        { ZORYA_READ_ONLY: "false" },
      );
      expectCondition(run1.ok && run1.writtenFiles.length === 3, "First synthetic temp out-dir run failed.");
      const snapshot1 = new Map<string, string>(
        fs.readdirSync(safeOutDir).sort().map((f) => [f, fs.readFileSync(path.join(safeOutDir, f), "utf8")]),
      );

      const blockedOverwrite = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--photo", jpegPath, "--shoot-type", "portrait", "--out-dir", safeOutDir],
        { ZORYA_READ_ONLY: "false" },
      );
      expectCondition(
        !blockedOverwrite.ok && blockedOverwrite.stderr.includes("without --overwrite"),
        "Repeat synthetic out-dir run without --overwrite should be refused.",
      );

      const run2 = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--photo", jpegPath, "--shoot-type", "portrait", "--out-dir", safeOutDir, "--overwrite"],
        { ZORYA_READ_ONLY: "false" },
      );
      expectCondition(run2.ok && run2.writtenFiles.length === 3, "Second synthetic temp out-dir run with --overwrite failed.");
      const snapshot2 = new Map<string, string>(
        fs.readdirSync(safeOutDir).sort().map((f) => [f, fs.readFileSync(path.join(safeOutDir, f), "utf8")]),
      );

      expectCondition(
        JSON.stringify([...snapshot1.entries()]) === JSON.stringify([...snapshot2.entries()]),
        "Repeat synthetic out-dir runs did not produce byte-identical artifacts.",
      );
      expectCondition(fs.readFileSync(jpegPath).equals(jpegBytes), "Original synthetic JPEG changed after repeat runs.");

      return {
        summary: "Repeat dry-run and controlled temp out-dir runs produced byte-identical reports and XMP proposals with untouched inputs.",
        planned_actions: [
          "compare_repeat_readonly_stdout_and_xmp",
          "compare_repeat_temp_out_dir_artifacts",
          "verify_original_synthetic_inputs_unchanged",
        ],
      };
    });
  } finally {
    // PT-BR: Remove sempre o workspace sintético temporário ao final da execução.
    // EN-GB: Always remove the temporary synthetic workspace at the end of the run.
    // AI-CTX: Guarantees zero residual synthetic files on disk even when a check fails.
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    tempWorkspaceCleaned = !fs.existsSync(workspaceDir);
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const failedCount = checks.length - passedCount;
  const ok = failedCount === 0 && networkCallsAttempted === 0 && tempWorkspaceCleaned;

  return {
    schema_version: "1.0.0",
    mode: "synthetic_dry_run_only",
    ok,
    ai_gate_default_off: true,
    real_catalog_touched: false,
    network_calls_attempted: networkCallsAttempted,
    temp_workspace_cleaned: tempWorkspaceCleaned,
    checks,
    summary: {
      total: checks.length,
      passed: passedCount,
      failed: failedCount,
    },
  };
}

// PT-BR: Texto de ajuda da CLI do harness sintético dry-run.
// EN-GB: Help text for the synthetic dry-run harness CLI.
// AI-CTX: Documents strictly offline, zero-catalog, read-only/temp-only execution guarantees.
export function dryRunHarnessHelpText(): string {
  return `zorya-lightroom-ai Synthetic Dry-Run Harness (No Lightroom Classic, No Real Catalog)

USAGE
  npm run dry-run [-- --json]
  npm run dry-run -- --help

OPTIONS
  --json                 Output structured JSON report instead of Markdown summary
  --sandbox-dir <dir>    Optional parent directory strictly inside os.tmpdir() (unsafe paths are refused)
  --help, -h             Show this help text

SAFETY GUARANTEES
  - Uses only code-generated synthetic fixtures inside os.tmpdir() and cleans up automatically.
  - Never installs Lightroom Classic, never opens a real .lrcat catalog, never reads real photos.
  - Enforces ZORYA_AI_ENABLED=false by default and makes zero external network or AI calls.
`;
}

function renderDryRunSummary(report: DryRunHarnessReport): string {
  const lines: string[] = [
    "# Zorya Lightroom AI — Synthetic Dry-Run Harness Report",
    "",
    `- **Status:** ${report.ok ? "PASS" : "FAIL"} (${report.summary.passed}/${report.summary.total} checks passed)`,
    `- **Mode:** \`${report.mode}\``,
    `- **AI Gate Default OFF:** \`${String(report.ai_gate_default_off)}\``,
    `- **Real Catalog Touched:** \`${String(report.real_catalog_touched)}\``,
    `- **Network Calls Attempted:** \`${report.network_calls_attempted}\``,
    `- **Temp Workspace Cleaned:** \`${String(report.temp_workspace_cleaned)}\``,
    "",
    "## Checks",
    "",
  ];
  for (const check of report.checks) {
    const icon = check.passed ? "PASS" : "FAIL";
    lines.push(`- [${icon}] \`${check.id}\` (\`${check.scope}\`): ${check.summary}`);
    if (check.error) {
      lines.push(`  - Error: ${check.error}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

// PT-BR: Ponto de entrada programático da CLI `npm run dry-run`.
// EN-GB: Programmatic CLI entrypoint for `npm run dry-run`.
// AI-CTX: Parses --json / --sandbox-dir / --help and refuses unsafe paths with non-zero exit code.
export async function runDryRunCli(argv: string[]): Promise<DryRunCliResult> {
  const args = argv.slice(2);
  let jsonMode = false;
  let sandboxParentDir: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      return {
        ok: true,
        exitCode: 0,
        stdout: dryRunHarnessHelpText(),
        stderr: "",
      };
    }
    if (arg === "--json") {
      jsonMode = true;
      continue;
    }
    if (arg === "--sandbox-dir" || arg.startsWith("--sandbox-dir=")) {
      const val = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
      if (!val || val.startsWith("-")) {
        return {
          ok: false,
          exitCode: 2,
          stdout: "",
          stderr: "--sandbox-dir requires a directory path inside os.tmpdir().\n",
        };
      }
      sandboxParentDir = val;
      continue;
    }
    return {
      ok: false,
      exitCode: 2,
      stdout: "",
      stderr: `Unknown option: ${arg}\n`,
    };
  }

  try {
    const report = await runSyntheticDryRunHarness(
      sandboxParentDir ? { sandboxParentDir } : {},
    );
    const stdout = jsonMode
      ? JSON.stringify(report, null, 2) + "\n"
      : renderDryRunSummary(report);
    return {
      ok: report.ok,
      exitCode: report.ok ? 0 : 1,
      stdout,
      stderr: report.ok ? "" : "One or more synthetic dry-run harness checks failed.\n",
      report,
    };
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `${err instanceof Error ? err.message : String(err)}\n`,
    };
  }
}
