import { afterEach, describe, expect, it } from "@jest/globals";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import jpeg from "jpeg-js";
import { runRoundtripCli } from "../src/zorya/roundtrip.js";
import type { StructuredEditRecipe } from "../src/zorya/validator.js";

// PT-BR: Gera JPEG sintético em memória para testes do Caminho A sem qualquer foto real.
// EN-GB: Generates an in-memory synthetic JPEG for Path A tests with zero real photos.
// AI-CTX: Uses jpeg-js encode on a flat neutral RGBA buffer so tests stay 100% synthetic.
function createSyntheticJpegBuffer(width = 32, height = 32): Buffer {
  const frameData = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    frameData[i * 4] = 128;
    frameData[i * 4 + 1] = 124;
    frameData[i * 4 + 2] = 118;
    frameData[i * 4 + 3] = 255;
  }
  return jpeg.encode({ data: frameData, width, height }, 85).data;
}

// PT-BR: Cria cabeçalho TIFF mínimo sintético (little-endian) com largura/altura em IFD.
// EN-GB: Builds a minimal synthetic little-endian TIFF header with width/height IFD tags.
// AI-CTX: Validates TIFF path inspection without shipping binary image fixtures in git.
function createSyntheticTiffBuffer(width = 640, height = 480): Buffer {
  const buf = Buffer.alloc(64);
  buf.write("II", 0, "ascii");
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(8, 4);
  buf.writeUInt16LE(2, 8);
  // Tag 256 (ImageWidth)
  buf.writeUInt16LE(256, 10);
  buf.writeUInt16LE(4, 12);
  buf.writeUInt32LE(1, 14);
  buf.writeUInt32LE(width, 18);
  // Tag 257 (ImageLength)
  buf.writeUInt16LE(257, 22);
  buf.writeUInt16LE(4, 24);
  buf.writeUInt32LE(1, 26);
  buf.writeUInt32LE(height, 30);
  return buf;
}

function buildValidSyntheticRecipe(): StructuredEditRecipe {
  return {
    schema_version: "1.0.0",
    shoot_type: "portrait",
    scene_summary: "Synthetic studio portrait test fixture",
    plain_explanation: "Balanced exposure lift and gentle highlight protection with natural skin tones.",
    decisions: [
      {
        step: "exposure_balance",
        what: "Exposure2012 +0.25, Highlights2012 -12",
        why: "Recovers highlight detail while keeping skin midtones natural.",
      },
    ],
    confidence: 0.9,
    preset: {
      mode: "none",
      reason: "Neutral camera profile baseline for single-photo evaluation.",
    },
    global_adjustments: {
      Exposure2012: 0.25,
      Highlights2012: -12,
      Shadows2012: 8,
    },
    suggested_masks: [],
    forbidden_to_touch: ["generative_fill", "face_swap", "person_removal"],
  };
}

describe("Zorya Path A local round-trip CLI", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zorya-path-a-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows help text documenting AI gate OFF and read-only ON defaults", async () => {
    const res = await runRoundtripCli(["node", "roundtrip-bin.js", "--help"], {});
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("ZORYA_AI_ENABLED=false");
    expect(res.stdout).toContain("ZORYA_READ_ONLY=true");
    expect(res.stdout).toContain("Single-photo only");
  });

  it("evaluates one synthetic JPEG read-only by default without writing or altering original", async () => {
    const dir = makeTempDir();
    const photoPath = path.join(dir, "synthetic-portrait.jpg");
    const originalBytes = createSyntheticJpegBuffer();
    fs.writeFileSync(photoPath, originalBytes);

    const res = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--photo", photoPath, "--shoot-type", "portrait"],
      {},
    );

    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.writtenFiles).toEqual([]);
    expect(res.report?.single_photo_locked).toBe(true);
    expect(res.report?.ai_enabled).toBe(false);
    expect(res.report?.read_only).toBe(true);
    expect(res.report?.validation.valid).toBe(true);
    expect(res.report?.rubric_criteria_count).toBe(11);
    expect(res.stdout).toContain("Single-Photo Lock:");
    expect(fs.readFileSync(photoPath).equals(originalBytes)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(["synthetic-portrait.jpg"]);
  });

  it("accepts a valid single recipe and writes report + XMP only to --out-dir when ZORYA_READ_ONLY=false", async () => {
    const dir = makeTempDir();
    const photoDir = path.join(dir, "exported");
    const outDir = path.join(dir, "review-out");
    fs.mkdirSync(photoDir, { recursive: true });

    const photoPath = path.join(photoDir, "sample-01.jpg");
    const recipePath = path.join(photoDir, "sample-01.recipe.json");
    const originalBytes = createSyntheticJpegBuffer();
    fs.writeFileSync(photoPath, originalBytes);
    fs.writeFileSync(recipePath, JSON.stringify(buildValidSyntheticRecipe(), null, 2), "utf8");

    const res = await runRoundtripCli(
      [
        "node",
        "roundtrip-bin.js",
        "--photo",
        photoPath,
        "--recipe",
        recipePath,
        "--out-dir",
        outDir,
      ],
      { ZORYA_READ_ONLY: "false" },
    );

    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.writtenFiles).toHaveLength(3);
    for (const file of res.writtenFiles) {
      expect(path.dirname(file)).toBe(path.resolve(outDir));
      expect(fs.existsSync(file)).toBe(true);
    }

    const xmpFile = path.join(outDir, "sample-01.zorya-proposal.xmp");
    const xmpContent = fs.readFileSync(xmpFile, "utf8");
    expect(xmpContent).toContain('crs:ProcessVersion="15.4"');
    expect(xmpContent).toContain('crs:Exposure2012="0.25"');
    expect(xmpContent).toContain('crs:Highlights2012="-12"');
    expect(xmpContent).toContain('crs:Shadows2012="8"');

    // PT-BR: Garante que o arquivo original permanece intocado e nenhum arquivo extra foi criado na pasta de origem.
    // EN-GB: Ensures the original photo stays untouched and no sidecar was written into the source folder.
    // AI-CTX: Enforces non-destructive output isolation inside --out-dir only.
    expect(fs.readFileSync(photoPath).equals(originalBytes)).toBe(true);
    expect(fs.readdirSync(photoDir).sort()).toEqual(["sample-01.jpg", "sample-01.recipe.json"]);
    expect(res.stdout).toContain("<REDACTED_DIR>/");
  });

  it("refuses writing --out-dir while read-only mode is ON by default", async () => {
    const dir = makeTempDir();
    const outDir = path.join(dir, "out");
    const recipePath = path.join(dir, "valid.json");
    fs.writeFileSync(recipePath, JSON.stringify(buildValidSyntheticRecipe()), "utf8");

    const res = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--recipe", recipePath, "--out-dir", outDir],
      {},
    );

    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("read-only mode is enabled");
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it("rejects out-of-range and generative edit recipes without writing XMP", async () => {
    const dir = makeTempDir();
    const outDir = path.join(dir, "out");

    const outOfRange = buildValidSyntheticRecipe();
    outOfRange.global_adjustments.Exposure2012 = 9.5;
    const outOfRangePath = path.join(dir, "bad-range.json");
    fs.writeFileSync(outOfRangePath, JSON.stringify(outOfRange), "utf8");

    const resRange = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--recipe", outOfRangePath, "--out-dir", outDir],
      { ZORYA_READ_ONLY: "false" },
    );
    expect(resRange.ok).toBe(false);
    expect(resRange.exitCode).toBe(1);
    expect(resRange.stderr).toContain("out of SDK bounds");
    expect(fs.existsSync(outDir)).toBe(false);

    const generative = buildValidSyntheticRecipe();
    generative.plain_explanation = "Apply generative_fill and face_swap to clean background.";
    const genPath = path.join(dir, "bad-gen.json");
    fs.writeFileSync(genPath, JSON.stringify(generative), "utf8");

    const resGen = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--recipe", genPath, "--out-dir", outDir],
      { ZORYA_READ_ONLY: "false" },
    );
    expect(resGen.ok).toBe(false);
    expect(resGen.exitCode).toBe(1);
    expect(resGen.stderr).toContain("forbidden generative");
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it("rejects batch flags, comma lists, repeated --photo, and batch JSON containers", async () => {
    const dir = makeTempDir();
    const photoPath = path.join(dir, "one.jpg");
    fs.writeFileSync(photoPath, createSyntheticJpegBuffer());

    const batchFlagRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--batch", "--photo", photoPath],
      {},
    );
    expect(batchFlagRes.ok).toBe(false);
    expect(batchFlagRes.exitCode).toBe(2);
    expect(batchFlagRes.stderr).toContain("photo-by-photo");

    const commaListRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--photo", `${photoPath},${photoPath}`],
      {},
    );
    expect(commaListRes.ok).toBe(false);
    expect(commaListRes.exitCode).toBe(2);
    expect(commaListRes.stderr).toContain("multi-file batch lists");

    const repeatedPhotoRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--photo", photoPath, "--photo", photoPath],
      {},
    );
    expect(repeatedPhotoRes.ok).toBe(false);
    expect(repeatedPhotoRes.exitCode).toBe(2);
    expect(repeatedPhotoRes.stderr).toContain("only be specified once");

    const batchJsonPath = path.join(dir, "batch.json");
    fs.writeFileSync(batchJsonPath, JSON.stringify({ photos: [buildValidSyntheticRecipe()] }), "utf8");
    const batchJsonRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--recipe", batchJsonPath],
      {},
    );
    expect(batchJsonRes.ok).toBe(false);
    expect(batchJsonRes.exitCode).toBe(1);
    expect(batchJsonRes.stderr).toContain('batch field "photos"');
  });

  it("blocks --use-ai when ZORYA_AI_ENABLED is unset or false", async () => {
    const dir = makeTempDir();
    const photoPath = path.join(dir, "one.jpg");
    fs.writeFileSync(photoPath, createSyntheticJpegBuffer());

    const res = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--photo", photoPath, "--use-ai"],
      {},
    );
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("ZORYA_AI_ENABLED");
  });

  it("inspects a synthetic TIFF file without modifying it", async () => {
    const dir = makeTempDir();
    const tiffPath = path.join(dir, "synthetic.tif");
    const tiffBytes = createSyntheticTiffBuffer(800, 600);
    fs.writeFileSync(tiffPath, tiffBytes);

    const res = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--photo", tiffPath, "--shoot-type", "landscape_travel"],
      {},
    );
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.report?.recipe?.scene_summary).toContain("800x600");
    expect(fs.readFileSync(tiffPath).equals(tiffBytes)).toBe(true);
  });

  it("rejects --all, --multi, --sync, semicolon lists, and bracket globs", async () => {
    const dir = makeTempDir();
    const photoPath = path.join(dir, "one.jpg");
    fs.writeFileSync(photoPath, createSyntheticJpegBuffer());

    for (const flag of ["--all", "--multi", "--sync", "--glob", "--list"]) {
      const res = await runRoundtripCli(["node", "roundtrip-bin.js", flag, "--photo", photoPath], {});
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("photo-by-photo");
    }

    const semiRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--photo", `${photoPath};${photoPath}`],
      {},
    );
    expect(semiRes.ok).toBe(false);
    expect(semiRes.exitCode).toBe(2);
    expect(semiRes.stderr).toContain("multi-file batch lists");

    const bracketGlobRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--photo", path.join(dir, "photo[1-2].jpg")],
      {},
    );
    expect(bracketGlobRes.ok).toBe(false);
    expect(bracketGlobRes.exitCode).toBe(2);
    expect(bracketGlobRes.stderr).toContain("glob patterns");
  });

  it("runs completely offline with zero network calls and zero API keys", async () => {
    const dir = makeTempDir();
    const photoPath = path.join(dir, "offline.jpg");
    fs.writeFileSync(photoPath, createSyntheticJpegBuffer());

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("Network call attempted in Path A offline mode");
    }) as typeof fetch;

    try {
      const res = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--photo", photoPath, "--shoot-type", "portrait"],
        {},
      );
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.report?.single_photo_locked).toBe(true);
      expect(res.report?.ai_enabled).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
