import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPathInsideRepo, resolveRepoRoot } from "../token.js";
import { assertNoNullBytes, assertNotSymlink } from "./io-guard.js";

// PT-BR: Usa resolveRepoRoot() compartilhado para manter compatibilidade com Jest e ESM.
// EN-GB: Uses shared resolveRepoRoot() to keep compatibility with Jest and ESM.
// AI-CTX: Avoids import.meta.url TS1343 when ts-jest compiles in CJS mode.
const REPO_ROOT = resolveRepoRoot();

export const MAX_CLOUD_PREVIEW_EDGE = 1280;

export interface EssentialExif {
  iso?: number;
  shutter_speed?: string;
  aperture?: string | number;
  focal_length?: string | number;
  focal_length_35mm?: number;
  camera_make?: string;
  camera_model?: string;
  lens?: string;
  capture_hour?: number;
  is_raw?: boolean;
  width?: number;
  height?: number;
  aspect_ratio?: number;
}

const SENSITIVE_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgsk_[0-9A-Za-z]{20,}\b/g,
  /\bsk-[0-9A-Za-z_-]{20,}\b/g,
  /\bBearer\s+[0-9A-Za-z._~+/-]+=*/gi,
  /\b[0-9a-f]{64}\b/gi,
];

const WINDOWS_PATH_PATTERN = /\b[A-Za-z]:\\(?:[^\\\r\n"'\s]+\\)+([^\\\r\n"'\s]+)/g;
const UNC_PATH_PATTERN = /\\\\[^\\\r\n"'\s]+\\[^\\\r\n"'\s]+(?:\\[^\\\r\n"'\s]+)*\\([^\\\r\n"'\s]+)/g;
const POSIX_USER_PATH_PATTERN = /\/(?:Users|home)\/[^/\r\n"'\s]+(?:\/[^/\r\n"'\s]+)*\/([^/\r\n"'\s]+)/g;

export function resolveZoryaConfigDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const override = env.ZORYA_CONFIG_DIR?.trim();
  let dir: string;
  if (override) {
    dir = path.resolve(override);
  } else if (platform === "win32") {
    const appData = env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    dir = path.join(appData, "zorya-lightroom-ai");
  } else {
    dir = path.join(os.homedir(), ".config", "zorya-lightroom-ai");
  }
  if (isPathInsideRepo(dir, REPO_ROOT)) {
    throw new Error(
      `Zorya config directory (${dir}) resolves inside the repository (${REPO_ROOT}). ` +
        `Local config, tokens, and user preset indices must stay outside the repository.`,
    );
  }
  return dir;
}

// PT-BR: Garante que o caminho esteja fora do repositório, bloqueando bytes nulos, symlinks e escape canônico.
// EN-GB: Ensures a path resides outside the repository, blocking null bytes, symlinks, and canonical escapes.
// AI-CTX: Checks both lexical resolution and nearest-existing-ancestor realpath against REPO_ROOT.
export function assertPathOutsideRepo(candidatePath: string, label: string): string {
  assertNoNullBytes(candidatePath, label);
  const resolved = assertNotSymlink(candidatePath, label);
  if (isPathInsideRepo(resolved, REPO_ROOT)) {
    throw new Error(`${label} (${resolved}) must reside outside the repository (${REPO_ROOT}).`);
  }
  const realRepo = fs.realpathSync(REPO_ROOT);
  let probe = resolved;
  while (true) {
    try {
      const realProbe = fs.realpathSync(probe);
      if (isPathInsideRepo(realProbe, realRepo)) {
        throw new Error(`${label} (${resolved}) resolves inside the repository (${REPO_ROOT}).`);
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
        continue;
      }
      throw err;
    }
  }
  return resolved;
}

export function stripSensitiveExif(raw: Record<string, unknown> | null | undefined): EssentialExif {
  if (!raw || typeof raw !== "object") return {};
  const out: EssentialExif = {};
  const num = (v: unknown): number | undefined => {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
    return undefined;
  };
  const cleanStr = (v: unknown, maxLen = 64): string | undefined => {
    if (typeof v !== "string") return undefined;
    const trimmed = redactSensitiveText(v.trim());
    return trimmed ? trimmed.slice(0, maxLen) : undefined;
  };

  const iso = num(raw.iso ?? raw.isoSpeedRating ?? raw.ISO);
  if (iso !== undefined && iso > 0) out.iso = Math.round(iso);

  const shutter = cleanStr(raw.shutter_speed ?? raw.shutterSpeed ?? raw.exposureTime, 32);
  if (shutter) out.shutter_speed = shutter;

  const apertureVal = raw.aperture ?? raw.fNumber;
  if (typeof apertureVal === "number" && Number.isFinite(apertureVal)) out.aperture = apertureVal;
  else if (typeof apertureVal === "string" && apertureVal.trim()) out.aperture = cleanStr(apertureVal, 24);

  const focalVal = raw.focal_length ?? raw.focalLength;
  if (typeof focalVal === "number" && Number.isFinite(focalVal)) out.focal_length = focalVal;
  else if (typeof focalVal === "string" && focalVal.trim()) out.focal_length = cleanStr(focalVal, 24);

  const focal35 = num(raw.focal_length_35mm ?? raw.focalLength35mm);
  if (focal35 !== undefined && focal35 > 0) out.focal_length_35mm = focal35;

  const make = cleanStr(raw.camera_make ?? raw.cameraMake ?? raw.make, 48);
  if (make) out.camera_make = make;

  const model = cleanStr(raw.camera_model ?? raw.cameraModel ?? raw.model, 64);
  if (model) out.camera_model = model;

  const lens = cleanStr(raw.lens, 64);
  if (lens) out.lens = lens;

  const captureTime = raw.dateTimeOriginal ?? raw.captureTime ?? raw.capture_time;
  if (typeof captureTime === "string") {
    const match = /T(\d{2}):/.exec(captureTime) ?? /\s(\d{2}):\d{2}/.exec(captureTime);
    if (match) {
      const hour = Number(match[1]);
      if (hour >= 0 && hour <= 23) out.capture_hour = hour;
    }
  } else if (typeof raw.capture_hour === "number" && raw.capture_hour >= 0 && raw.capture_hour <= 23) {
    out.capture_hour = Math.floor(raw.capture_hour);
  }

  if (typeof raw.is_raw === "boolean") out.is_raw = raw.is_raw;
  else if (typeof raw.fileFormat === "string") {
    out.is_raw = ["RAW", "DNG"].includes(raw.fileFormat.toUpperCase());
  }

  const width = num(raw.width ?? raw.croppedWidth);
  const height = num(raw.height ?? raw.croppedHeight);
  if (width && width > 0) out.width = Math.round(width);
  if (height && height > 0) out.height = Math.round(height);
  if (out.width && out.height) {
    out.aspect_ratio = Math.round((out.width / out.height) * 1000) / 1000;
  }

  return out;
}

export function redactFilePath(rawPath: string): string {
  const base = path.win32.basename(rawPath.includes("\\") ? rawPath : path.posix.basename(rawPath));
  return `<REDACTED_DIR>/${base}`;
}

export function redactSensitiveText(input: string): string {
  let out = input;
  for (const pattern of SENSITIVE_SECRET_PATTERNS) {
    out = out.replace(pattern, "<REDACTED_SECRET>");
  }
  out = out.replace(UNC_PATH_PATTERN, "<REDACTED_DIR>/$1");
  out = out.replace(WINDOWS_PATH_PATTERN, "<REDACTED_DIR>/$1");
  out = out.replace(POSIX_USER_PATH_PATTERN, "<REDACTED_DIR>/$1");
  return out;
}

export function verifyDownscaledPreview(
  preview: { width: number; height: number },
  maxEdge: number = MAX_CLOUD_PREVIEW_EDGE,
): void {
  if (!Number.isFinite(preview.width) || !Number.isFinite(preview.height) || preview.width <= 0 || preview.height <= 0) {
    throw new Error("Preview dimensions must be positive finite numbers.");
  }
  const longEdge = Math.max(preview.width, preview.height);
  if (longEdge > maxEdge) {
    throw new Error(
      `Refusing non-downscaled preview (${preview.width}x${preview.height}, long edge ${longEdge}px > ${maxEdge}px limit). ` +
        `Only downscaled previews may be sent to a vision provider.`,
    );
  }
}
