import { afterEach, describe, expect, it } from "@jest/globals";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import jpeg from "jpeg-js";
import {
  assertPathWithinBase,
  assertSafeXmpPayload,
  MAX_RECIPE_JSON_BYTES,
  MAX_STYLE_PROFILE_BYTES,
  MAX_XMP_BYTES,
  MAX_XMP_TAG_COUNT,
  SecurityGuardError,
  writeFileSafe,
} from "../src/zorya/io-guard.js";
import {
  indexUserXmpFolder,
  loadBundledOpenSourcePresets,
  parseXmpPreset,
} from "../src/zorya/preset-library.js";
import { runRoundtripCli } from "../src/zorya/roundtrip.js";
import {
  loadDefaultStyleProfile,
  loadRuntimeStyleProfile,
  saveRuntimeStyleProfile,
} from "../src/zorya/style-profile.js";
import { validateRecipe, type StructuredEditRecipe } from "../src/zorya/validator.js";

// PT-BR: Gera JPEG sintético em memória para testes adversariais e E2E sem usar fotos reais.
// EN-GB: Generates an in-memory synthetic JPEG for adversarial and E2E tests with zero real photos.
// AI-CTX: Uses jpeg-js encode on a flat RGBA buffer so all fixtures stay 100% synthetic.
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

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function buildValidSyntheticRecipe(): StructuredEditRecipe {
  return {
    schema_version: "1.0.0",
    shoot_type: "portrait",
    scene_summary: "Synthetic studio portrait E2E XMP fixture",
    plain_explanation: "Balanced exposure lift and gentle highlight protection with natural skin tones.",
    decisions: [
      {
        step: "exposure_balance",
        what: "Exposure2012 +0.25, Highlights2012 -12, Shadows2012 +8",
        why: "Recovers highlight detail while keeping skin midtones natural.",
      },
    ],
    confidence: 0.91,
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

// PT-BR: Cria symlink temporário e ignora graciosamente se o SO (ex.: Windows sem privilégio) negar EPERM/EACCES.
// EN-GB: Creates a temporary symlink and gracefully skips if the OS (e.g. unprivileged Windows) denies EPERM/EACCES.
// AI-CTX: Ensures POSIX CI runners exercise real symlinks without failing on restricted Windows hosts.
function tryCreateSymlink(target: string, linkPath: string, type: "file" | "dir" = "file"): boolean {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      return false;
    }
    throw err;
  }
}

describe("Zorya I/O, XMP/XXE Security Hardening & E2E Synthetic Path A Round-Trip", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zorya-sec-e2e-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 1. XXE / DOCTYPE / ENTITY / null-byte / malformed numeric XMP rejection
  it("rejects XXE, <!DOCTYPE, <!ENTITY, SYSTEM/PUBLIC, null bytes, and malformed numbers in XMP", () => {
    const xxePayloads = [
      `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="&xxe;" crs:Exposure2012="0.2"/></rdf:RDF></x:xmpmeta>`,
      `<!DOCTYPE xmp><x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Exposure2012="0.1"/></rdf:RDF></x:xmpmeta>`,
      `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><!ENTITY lol "lol"><rdf:RDF><rdf:Description crs:Exposure2012="0.1"/></rdf:RDF></x:xmpmeta>`,
      `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/">SYSTEM "http://127.0.0.1:9999/dtd"<rdf:RDF><rdf:Description crs:Exposure2012="0.1"/></rdf:RDF></x:xmpmeta>`,
    ];

    for (const payload of xxePayloads) {
      expect(() => assertSafeXmpPayload(payload)).toThrow(SecurityGuardError);
      expect(() => parseXmpPreset(payload)).toThrow(/Unsafe XML\/XMP construct rejected/i);
    }

    const nullByteXmp = `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Exposure2012="0.1\0"/></rdf:RDF></x:xmpmeta>`;
    expect(() => parseXmpPreset(nullByteXmp)).toThrow(/null byte/i);

    const nanXmp = `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Exposure2012="NaN"/></rdf:RDF></x:xmpmeta>`;
    expect(() => parseXmpPreset(nanXmp)).toThrow(/non-finite numeric value/i);

    const dir = makeTempDir();
    const xmpFolder = path.join(dir, "xmp-presets");
    fs.mkdirSync(xmpFolder, { recursive: true });
    fs.writeFileSync(path.join(xmpFolder, "evil.xmp"), xxePayloads[0], "utf8");
    expect(() =>
      indexUserXmpFolder({
        folderPath: xmpFolder,
        indexOutputPath: path.join(dir, "index.json"),
      }),
    ).toThrow(/Unsafe XML\/XMP construct rejected/i);
  });

  // 2. Path traversal (../) rejection
  it("blocks path traversal (../) escaping base directory with zero files written outside", () => {
    const dir = makeTempDir();
    const baseDir = path.join(dir, "safe-base");
    const outsideTarget = path.join(dir, "outside-secret.txt");
    fs.mkdirSync(baseDir, { recursive: true });

    expect(() => assertPathWithinBase(baseDir, "../outside-secret.txt", "Test path")).toThrow(
      /path traversal/i,
    );
    expect(() =>
      writeFileSafe(path.join(baseDir, "..", "outside-secret.txt"), "PWNED", {
        baseDir,
        label: "Test output",
      }),
    ).toThrow(/path traversal/i);
    expect(fs.existsSync(outsideTarget)).toBe(false);

    // Manifest path traversal in loadBundledOpenSourcePresets
    const bundleDir = path.join(dir, "bundle");
    fs.mkdirSync(bundleDir, { recursive: true });
    fs.writeFileSync(
      path.join(bundleDir, "LICENSE"),
      "MIT License\nPermission is hereby granted, free of charge",
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "escape.xmp"), "<x:xmpmeta xmlns:crs=\"http://ns.adobe.com/camera-raw-settings/1.0/\"/>", "utf8");
    fs.writeFileSync(
      path.join(bundleDir, "manifest.json"),
      JSON.stringify({
        presets: [
          {
            name: "Escaping Preset",
            source: "bundled-open-source",
            license: "MIT",
            redistribution_allowed: true,
            commercial_use_allowed: true,
            intended_scene: ["portrait"],
            skin_tone_risk: "low",
            color_risk: "low",
            grain: "none",
            contrast: "medium",
            recommended_amount: { min: 20, default: 50, max: 80 },
            file: "../escape.xmp",
          },
        ],
      }),
      "utf8",
    );
    expect(() => loadBundledOpenSourcePresets(bundleDir)).toThrow(/path traversal/i);
  });

  // 3. Symlink escape rejection
  it("rejects symlink inputs, symlink --out-dir, symlink output targets, and symlink style profiles", async () => {
    const dir = makeTempDir();
    const outsideDir = path.join(dir, "outside");
    const outDir = path.join(dir, "out");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const secretTarget = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(secretTarget, "DO_NOT_OVERWRITE", "utf8");

    const realRecipe = path.join(outsideDir, "real-recipe.json");
    fs.writeFileSync(realRecipe, JSON.stringify(buildValidSyntheticRecipe()), "utf8");
    const linkRecipe = path.join(dir, "link-recipe.json");

    if (!tryCreateSymlink(realRecipe, linkRecipe, "file")) {
      // Windows without symlink privilege: skip symlink-creation assertions gracefully
      return;
    }

    const recipeLinkRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--recipe", linkRecipe],
      {},
    );
    expect(recipeLinkRes.ok).toBe(false);
    expect(recipeLinkRes.stderr).toMatch(/symbolic link/i);

    const linkOutDir = path.join(dir, "link-out-dir");
    if (tryCreateSymlink(outsideDir, linkOutDir, "dir")) {
      const outDirLinkRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--recipe", realRecipe, "--out-dir", linkOutDir],
        { ZORYA_READ_ONLY: "false" },
      );
      expect(outDirLinkRes.ok).toBe(false);
      expect(outDirLinkRes.stderr).toMatch(/symbolic link/i);
    }

    const poisonXmpLink = path.join(outDir, "real-recipe.zorya-proposal.xmp");
    if (tryCreateSymlink(secretTarget, poisonXmpLink, "file")) {
      const targetLinkRes = await runRoundtripCli(
        ["node", "roundtrip-bin.js", "--recipe", realRecipe, "--out-dir", outDir, "--overwrite"],
        { ZORYA_READ_ONLY: "false" },
      );
      expect(targetLinkRes.ok).toBe(false);
      expect(targetLinkRes.stderr).toMatch(/symbolic link/i);
      expect(fs.readFileSync(secretTarget, "utf8")).toBe("DO_NOT_OVERWRITE");
    }

    const realProfile = path.join(outsideDir, "profile.json");
    fs.writeFileSync(realProfile, JSON.stringify(loadDefaultStyleProfile()), "utf8");
    const linkProfile = path.join(dir, "link-profile.json");
    if (tryCreateSymlink(realProfile, linkProfile, "file")) {
      expect(() => loadRuntimeStyleProfile(linkProfile)).toThrow(/symbolic link/i);
      expect(() => saveRuntimeStyleProfile(loadDefaultStyleProfile(), linkProfile)).toThrow(/symbolic link/i);
    }
  });

  // 4. Oversized JSON / XMP input and extension allowlist rejection
  it("rejects oversized recipe JSON, XMP, style profile inputs, and disallowed extensions before parsing", async () => {
    const dir = makeTempDir();

    const oversizedRecipePath = path.join(dir, "huge.json");
    fs.writeFileSync(oversizedRecipePath, " ".repeat(MAX_RECIPE_JSON_BYTES + 64), "utf8");
    const hugeRecipeRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--recipe", oversizedRecipePath],
      {},
    );
    expect(hugeRecipeRes.ok).toBe(false);
    expect(hugeRecipeRes.stderr).toMatch(/exceeds maximum allowed size/i);

    const oversizedXmp = `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/">${"a".repeat(MAX_XMP_BYTES + 64)}</x:xmpmeta>`;
    expect(() => parseXmpPreset(oversizedXmp)).toThrow(/exceeds maximum allowed size/i);

    const oversizedProfilePath = path.join(dir, "huge-profile.json");
    fs.writeFileSync(oversizedProfilePath, " ".repeat(MAX_STYLE_PROFILE_BYTES + 64), "utf8");
    expect(() => loadRuntimeStyleProfile(oversizedProfilePath)).toThrow(/exceeds maximum allowed size/i);

    const badExtRecipe = path.join(dir, "recipe.txt");
    fs.writeFileSync(badExtRecipe, "{}", "utf8");
    const badExtRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--recipe", badExtRecipe],
      {},
    );
    expect(badExtRes.ok).toBe(false);
    expect(badExtRes.exitCode).toBe(2);
    expect(badExtRes.stderr).toMatch(/Unsupported --recipe extension/i);
  });

  // 5. True E2E Synthetic Path A Round-Trip: generate .xmp, re-read via parseXmpPreset, verify sliders & hash
  it("executes true E2E synthetic Path A round-trip: writes .xmp, re-parses it, verifies fidelity and non-overwrite", async () => {
    const dir = makeTempDir();
    const sourceDir = path.join(dir, "source");
    const outDir = path.join(dir, "out");
    fs.mkdirSync(sourceDir, { recursive: true });

    const photoPath = path.join(sourceDir, "e2e-portrait.jpg");
    const recipePath = path.join(sourceDir, "e2e-portrait.json");
    const profilePath = path.join(sourceDir, "e2e-style-profile.json");

    const jpegBytes = createSyntheticJpegBuffer(48, 48);
    const originalHash = sha256(jpegBytes);
    const recipe = buildValidSyntheticRecipe();
    const profile = loadDefaultStyleProfile();

    fs.writeFileSync(photoPath, jpegBytes);
    fs.writeFileSync(recipePath, JSON.stringify(recipe, null, 2), "utf8");
    saveRuntimeStyleProfile(profile, profilePath);

    // Run 1: generates report + .zorya-proposal.xmp into outDir
    const run1 = await runRoundtripCli(
      [
        "node",
        "roundtrip-bin.js",
        "--photo",
        photoPath,
        "--recipe",
        recipePath,
        "--style-profile",
        profilePath,
        "--out-dir",
        outDir,
      ],
      { ZORYA_READ_ONLY: "false", ZORYA_AI_ENABLED: "false" },
    );

    expect(run1.ok).toBe(true);
    expect(run1.exitCode).toBe(0);
    expect(run1.report?.ai_enabled).toBe(false);
    expect(run1.report?.read_only).toBe(false);
    expect(run1.writtenFiles).toHaveLength(3);

    // Verify source JPEG SHA-256 is byte-for-byte unchanged
    expect(sha256(fs.readFileSync(photoPath))).toBe(originalHash);

    // Re-read generated .xmp sidecar and parse with XMP parser
    const xmpPath = path.join(outDir, "e2e-portrait.zorya-proposal.xmp");
    expect(fs.existsSync(xmpPath)).toBe(true);
    const xmpRaw = fs.readFileSync(xmpPath, "utf8");
    const parsedXmp = parseXmpPreset(xmpRaw, "e2e-portrait");

    // Verify exact slider fidelity against input recipe
    expect(parsedXmp.settings).toEqual(recipe.global_adjustments);
    expect(parsedXmp.settings.Exposure2012).toBe(0.25);
    expect(parsedXmp.settings.Highlights2012).toBe(-12);
    expect(parsedXmp.settings.Shadows2012).toBe(8);

    // Verify quality-floor compliance on the round-tripped sliders
    const revalidated = validateRecipe(
      { ...recipe, global_adjustments: parsedXmp.settings },
      { shootType: "portrait", qualityFloor: profile.quality_floor },
    );
    expect(revalidated.valid).toBe(true);
    expect(revalidated.errors).toEqual([]);

    // Run 2 without --overwrite: must refuse to overwrite existing .xmp
    const run2Blocked = await runRoundtripCli(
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
      { ZORYA_READ_ONLY: "false", ZORYA_AI_ENABLED: "false" },
    );
    expect(run2Blocked.ok).toBe(false);
    expect(run2Blocked.stderr).toMatch(/without --overwrite/i);
    expect(fs.readFileSync(xmpPath, "utf8")).toBe(xmpRaw);

    // Run 3 with --overwrite: succeeds deterministically
    const run3Overwrite = await runRoundtripCli(
      [
        "node",
        "roundtrip-bin.js",
        "--photo",
        photoPath,
        "--recipe",
        recipePath,
        "--out-dir",
        outDir,
        "--overwrite",
      ],
      { ZORYA_READ_ONLY: "false", ZORYA_AI_ENABLED: "false" },
    );
    expect(run3Overwrite.ok).toBe(true);
    expect(fs.readFileSync(xmpPath, "utf8")).toBe(xmpRaw);
    expect(sha256(fs.readFileSync(photoPath))).toBe(originalHash);
  });

  // 6. Hardened XML/XMP constructs & cross-platform backslash traversal
  it("rejects custom XML entities, disallowed PIs, numeric null refs, control chars, tag bombs, and backslash traversal", () => {
    const validPredefined = `<?xml version="1.0"?><?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;" crs:Exposure2012="0.1"/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
    expect(() => assertSafeXmpPayload(validPredefined)).not.toThrow();

    const customEntity = `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="&secret;"/></rdf:RDF></x:xmpmeta>`;
    expect(() => assertSafeXmpPayload(customEntity)).toThrow(/custom entity reference/i);

    const disallowedPi = `<?target data?><x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"/>`;
    expect(() => assertSafeXmpPayload(disallowedPi)).toThrow(/processing instruction/i);

    const numericNullDec = `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="&#0;"/></rdf:RDF></x:xmpmeta>`;
    const numericNullHex = `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="&#x00;"/></rdf:RDF></x:xmpmeta>`;
    expect(() => assertSafeXmpPayload(numericNullDec)).toThrow(/numeric null character/i);
    expect(() => assertSafeXmpPayload(numericNullHex)).toThrow(/numeric null character/i);

    const controlChar = `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"><rdf:RDF><rdf:Description crs:Name="bad\u0007bell"/></rdf:RDF></x:xmpmeta>`;
    expect(() => assertSafeXmpPayload(controlChar)).toThrow(/control character/i);

    const tagBomb = `<x:xmpmeta xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/">${"<a/>".repeat(MAX_XMP_TAG_COUNT + 1)}</x:xmpmeta>`;
    expect(() => assertSafeXmpPayload(tagBomb)).toThrow(/tag count/i);

    if (path.sep !== "\\") {
      const baseDir = makeTempDir();
      expect(() => assertPathWithinBase(baseDir, "..\\escape.xmp", "Backslash probe")).toThrow(
        /backslash path traversal/i,
      );
    }
  });
});
