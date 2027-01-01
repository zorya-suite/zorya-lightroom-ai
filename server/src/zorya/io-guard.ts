import fs from "node:fs";
import path from "node:path";

// PT-BR: Limites explícitos de tamanho (em bytes) para entradas JSON, XMP, perfis de estilo e imagens exportadas.
// EN-GB: Explicit byte-size caps for JSON, XMP, style profile, and exported image inputs.
// AI-CTX: Exported constants prevent memory exhaustion / DoS before parsing untrusted local files.
export const MAX_RECIPE_JSON_BYTES = 256 * 1024;
export const MAX_STYLE_PROFILE_BYTES = 512 * 1024;
export const MAX_XMP_BYTES = 512 * 1024;
export const MAX_MANIFEST_JSON_BYTES = 512 * 1024;
export const MAX_EXPORT_IMAGE_BYTES = 64 * 1024 * 1024;
export const MAX_XMP_TAG_COUNT = 2000;

export type SecurityGuardCode =
  | "SECURITY_NULL_BYTE"
  | "SECURITY_PATH_TRAVERSAL"
  | "SECURITY_SYMLINK_REJECTED"
  | "SECURITY_SIZE_LIMIT"
  | "SECURITY_XXE_REJECTED"
  | "SECURITY_MALFORMED_XMP"
  | "SECURITY_OVERWRITE_BLOCKED"
  | "SECURITY_EXTENSION_REJECTED";

// PT-BR: Erro estruturado lançado por qualquer guarda de E/S, caminho, symlink, tamanho ou XMP/XXE.
// EN-GB: Structured error thrown by any I/O, path, symlink, size-cap, or XMP/XXE guard.
// AI-CTX: Provides deterministic error codes for adversarial unit tests and clean CLI diagnostics.
export class SecurityGuardError extends Error {
  readonly code: SecurityGuardCode;

  constructor(code: SecurityGuardCode, message: string) {
    super(message);
    this.name = "SecurityGuardError";
    this.code = code;
  }
}

// PT-BR: Padrões proibidos em XML/XMP que indicam DTD, entidades externas (XXE) ou expansão de entidades.
// EN-GB: Forbidden XML/XMP patterns indicating DTD declarations, external entities (XXE), or entity expansion.
// AI-CTX: Checked before any regex/string parsing of untrusted XMP payloads.
const FORBIDDEN_XMP_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /<!DOCTYPE\b/i, reason: "<!DOCTYPE declaration is forbidden in XMP" },
  { pattern: /<!ENTITY\b/i, reason: "<!ENTITY declaration is forbidden in XMP" },
  { pattern: /<!ELEMENT\b/i, reason: "<!ELEMENT DTD declaration is forbidden in XMP" },
  { pattern: /<!ATTLIST\b/i, reason: "<!ATTLIST DTD declaration is forbidden in XMP" },
  { pattern: /<!NOTATION\b/i, reason: "<!NOTATION DTD declaration is forbidden in XMP" },
  { pattern: /\b(?:SYSTEM|PUBLIC)\s+["']/i, reason: "external SYSTEM/PUBLIC DTD reference is forbidden in XMP" },
  { pattern: /<\?xml-stylesheet\b/i, reason: "xml-stylesheet processing instruction is forbidden in XMP" },
];

const XML_PREDEFINED_ENTITIES: ReadonlySet<string> = new Set(["amp", "lt", "gt", "quot", "apos"]);
// eslint-disable-next-line no-control-regex
const XML_INVALID_CONTROL_CHAR_PATTERN = /[\u0001-\u0008\u000B\u000C\u000E-\u001F]/;
const NUMERIC_NULL_ENTITY_PATTERN = /&#(?:0+|[xX]0+);/;
const PROCESSING_INSTRUCTION_PATTERN = /<\?([A-Za-z_][A-Za-z0-9._-]*)\b/g;
const ALLOWED_PROCESSING_INSTRUCTIONS: ReadonlySet<string> = new Set(["xml", "xpacket"]);
const NAMED_ENTITY_PATTERN = /&([A-Za-z_][A-Za-z0-9._-]*);/g;
const BACKSLASH_TRAVERSAL_PATTERN = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

// PT-BR: Rejeita bytes nulos (\0) em caminhos de arquivo ou payloads textuais.
// EN-GB: Rejects null bytes (\0) in file paths or text payloads.
// AI-CTX: Prevents null-byte path truncation and injection across Node fs calls.
export function assertNoNullBytes(value: string, label = "input"): string {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new SecurityGuardError("SECURITY_NULL_BYTE", `${label} contains forbidden null byte (\\0).`);
  }
  return value;
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}

function isRelativeOutside(rel: string, allowSameAsBase: boolean): boolean {
  if (rel === "") return !allowSameAsBase;
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

// PT-BR: Resolve o caminho canônico subindo todos os ancestrais até o primeiro existente no disco.
// EN-GB: Resolves the canonical path by walking up all ancestors until the first existing directory/file on disk.
// AI-CTX: Prevents symlink-escape bypasses when nested non-existent subdirectories follow a symlink.
export function canonicalizePathWithAncestors(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let probe = resolved;

  while (true) {
    try {
      const realProbe = fs.realpathSync(probe);
      return missingSegments.length > 0
        ? path.join(realProbe, ...missingSegments.reverse())
        : realProbe;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = path.dirname(probe);
        if (parent === probe) return resolved;
        missingSegments.push(path.basename(probe));
        probe = parent;
        continue;
      }
      throw err;
    }
  }
}

// PT-BR: Garante que targetPath permaneça contido dentro de baseDir (sem escape via .. ou symlink).
// EN-GB: Ensures targetPath remains strictly contained inside baseDir (no .. traversal or symlink escape).
// AI-CTX: Validates lexical resolution, intermediate non-symlink segments, and canonical realpath containment.
export function assertPathWithinBase(
  baseDir: string,
  targetPath: string,
  label = "Path",
  opts: { allowSameAsBase?: boolean } = {},
): string {
  assertNoNullBytes(baseDir, `${label} base directory`);
  assertNoNullBytes(targetPath, label);

  if (path.sep !== "\\" && targetPath.includes("\\") && BACKSLASH_TRAVERSAL_PATTERN.test(targetPath)) {
    throw new SecurityGuardError(
      "SECURITY_PATH_TRAVERSAL",
      `${label} contains forbidden backslash path traversal sequence.`,
    );
  }

  const allowSameAsBase = opts.allowSameAsBase ?? false;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedBase, targetPath);

  const lexicalRel = path.relative(
    normalizeForCompare(resolvedBase),
    normalizeForCompare(resolvedTarget),
  );
  if (isRelativeOutside(lexicalRel, allowSameAsBase)) {
    throw new SecurityGuardError(
      "SECURITY_PATH_TRAVERSAL",
      `${label} escapes base directory via path traversal.`,
    );
  }

  // PT-BR: Verifica cada segmento relativo dentro de baseDir para barrar symlinks intermediários.
  // EN-GB: Inspects every relative segment inside baseDir to block intermediate symlinks.
  // AI-CTX: Avoids false positives on OS temp symlinks (e.g. /tmp -> /private/tmp) above baseDir.
  const rawRel = path.relative(resolvedBase, resolvedTarget);
  const segments = rawRel ? rawRel.split(path.sep).filter(Boolean) : [];
  let cursor = resolvedBase;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new SecurityGuardError(
        "SECURITY_SYMLINK_REJECTED",
        `${label} contains a symbolic link segment and is rejected.`,
      );
    }
  }

  // Canonical realpath check on baseDir and nearest existing target ancestor
  let realBase: string | undefined;
  try {
    realBase = fs.realpathSync(resolvedBase);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (realBase) {
    let probe = resolvedTarget;
    while (true) {
      try {
        const realProbe = fs.realpathSync(probe);
        const realRel = path.relative(
          normalizeForCompare(realBase),
          normalizeForCompare(realProbe),
        );
        // If probe is resolvedBase itself, allowSameAsBase applies only when target === base
        const isBaseProbe = normalizeForCompare(probe) === normalizeForCompare(resolvedBase);
        if (isRelativeOutside(realRel, isBaseProbe ? true : allowSameAsBase)) {
          throw new SecurityGuardError(
            "SECURITY_PATH_TRAVERSAL",
            `${label} resolves outside base directory via canonical path.`,
          );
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
  }

  return resolvedTarget;
}

// PT-BR: Rejeita se o caminho final existir como symlink antes de leitura ou escrita.
// EN-GB: Rejects if the target path exists as a symlink before reading or writing.
// AI-CTX: Uses lstatSync without following the final link so symlinks cannot redirect I/O.
export function assertNotSymlink(targetPath: string, label = "Path"): string {
  assertNoNullBytes(targetPath, label);
  const resolved = path.resolve(targetPath);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new SecurityGuardError(
        "SECURITY_SYMLINK_REJECTED",
        `${label} must not be a symbolic link.`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  return resolved;
}

// PT-BR: Lê um arquivo único com proteção contra symlink, TOCTOU (openSync+fstatSync) e limite de bytes.
// EN-GB: Reads a single file with symlink protection, TOCTOU-safe descriptor handling, and a byte-size cap.
// AI-CTX: Combines O_NOFOLLOW (when available) with lstatSync + fstatSync size check before reading.
export function readFileBufferSafe(
  filePath: string,
  opts: { maxBytes: number; label: string; notFoundLabel?: string; baseDir?: string },
): Buffer {
  assertNoNullBytes(filePath, opts.label);
  const resolved = opts.baseDir
    ? assertPathWithinBase(opts.baseDir, filePath, opts.label)
    : assertNotSymlink(filePath, opts.label);

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(resolved, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new SecurityGuardError(
        "SECURITY_SYMLINK_REJECTED",
        `${opts.label} must not be a symbolic link.`,
      );
    }
    if (code === "ENOENT") {
      throw new Error(`${opts.notFoundLabel ?? opts.label} not found.`);
    }
    if (code === "EISDIR") {
      throw new Error(`${opts.label} must point to a single file, not a directory.`);
    }
    throw err;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`${opts.label} must point to a single regular file.`);
    }
    if (stat.size > opts.maxBytes) {
      throw new SecurityGuardError(
        "SECURITY_SIZE_LIMIT",
        `${opts.label} exceeds maximum allowed size (${stat.size} bytes > ${opts.maxBytes} bytes).`,
      );
    }
    const buf = fs.readFileSync(fd);
    if (buf.length > opts.maxBytes) {
      throw new SecurityGuardError(
        "SECURITY_SIZE_LIMIT",
        `${opts.label} exceeds maximum allowed size (${buf.length} bytes > ${opts.maxBytes} bytes).`,
      );
    }
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

// PT-BR: Lê arquivo de texto UTF-8 seguro, rejeitando symlinks, tamanho excessivo e bytes nulos no conteúdo.
// EN-GB: Safely reads a UTF-8 text file, rejecting symlinks, oversized payloads, and embedded null bytes.
// AI-CTX: Used for recipe JSON, style profiles, preset manifests, and XMP files.
export function readTextFileSafe(
  filePath: string,
  opts: { maxBytes: number; label: string; notFoundLabel?: string; baseDir?: string },
): string {
  const buf = readFileBufferSafe(filePath, opts);
  const text = buf.toString("utf8");
  if (text.includes("\0")) {
    throw new SecurityGuardError(
      "SECURITY_NULL_BYTE",
      `${opts.label} content contains forbidden null byte (\\0).`,
    );
  }
  return text;
}

// PT-BR: Grava arquivo de forma segura: barra symlinks, escape de diretório e sobrescrita acidental.
// EN-GB: Safely writes a file: blocks symlinks, base-directory traversal, and accidental overwrites.
// AI-CTX: Uses O_EXCL when allowOverwrite is false and O_NOFOLLOW when overwriting explicitly.
export function writeFileSafe(
  filePath: string,
  content: string,
  opts: { baseDir?: string; allowOverwrite?: boolean; label: string },
): void {
  assertNoNullBytes(filePath, opts.label);
  const resolved = opts.baseDir
    ? assertPathWithinBase(opts.baseDir, filePath, opts.label)
    : assertNotSymlink(filePath, opts.label);

  const allowOverwrite = opts.allowOverwrite ?? false;
  let existingStat: fs.Stats | undefined;
  try {
    existingStat = fs.lstatSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new SecurityGuardError(
        "SECURITY_SYMLINK_REJECTED",
        `Refusing to write to symbolic link target (${opts.label}).`,
      );
    }
    if (!existingStat.isFile()) {
      throw new Error(`Refusing to write ${opts.label}: target exists and is not a regular file.`);
    }
    if (!allowOverwrite) {
      throw new SecurityGuardError(
        "SECURITY_OVERWRITE_BLOCKED",
        `Refusing to overwrite existing ${opts.label} without explicit overwrite opt-in.`,
      );
    }
  }

  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const flags = allowOverwrite
    ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | noFollow
    : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow;

  let fd: number;
  try {
    fd = fs.openSync(resolved, flags, 0o644);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new SecurityGuardError(
        "SECURITY_SYMLINK_REJECTED",
        `Refusing to write to symbolic link target (${opts.label}).`,
      );
    }
    if (code === "EEXIST") {
      throw new SecurityGuardError(
        "SECURITY_OVERWRITE_BLOCKED",
        `Refusing to overwrite existing ${opts.label} without explicit overwrite opt-in.`,
      );
    }
    throw err;
  }

  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

// PT-BR: Valida payload XMP antes do parse, bloqueando XXE, DOCTYPE, ENTITY, bytes nulos, entidades customizadas e excesso de tamanho/tags.
// EN-GB: Validates an XMP payload prior to parsing, blocking XXE, DOCTYPE, ENTITY, null bytes, custom entities, and oversized inputs/tag counts.
// AI-CTX: Centralizes XMP/XML security checks for both preset loading and Path A round-trip verification.
export function assertSafeXmpPayload(xmlContent: string, maxBytes: number = MAX_XMP_BYTES): void {
  if (typeof xmlContent !== "string" || xmlContent.trim() === "") {
    throw new SecurityGuardError("SECURITY_MALFORMED_XMP", "XMP payload must be a non-empty string.");
  }
  assertNoNullBytes(xmlContent, "XMP payload");

  const byteLen = Buffer.byteLength(xmlContent, "utf8");
  if (byteLen > maxBytes) {
    throw new SecurityGuardError(
      "SECURITY_SIZE_LIMIT",
      `XMP payload exceeds maximum allowed size (${byteLen} bytes > ${maxBytes} bytes).`,
    );
  }

  if (XML_INVALID_CONTROL_CHAR_PATTERN.test(xmlContent)) {
    throw new SecurityGuardError(
      "SECURITY_MALFORMED_XMP",
      "XMP payload contains forbidden XML 1.0 control character.",
    );
  }

  if (NUMERIC_NULL_ENTITY_PATTERN.test(xmlContent)) {
    throw new SecurityGuardError(
      "SECURITY_NULL_BYTE",
      "XMP payload contains forbidden numeric null character reference.",
    );
  }

  for (const rule of FORBIDDEN_XMP_PATTERNS) {
    if (rule.pattern.test(xmlContent)) {
      throw new SecurityGuardError(
        "SECURITY_XXE_REJECTED",
        `Unsafe XML/XMP construct rejected: ${rule.reason}.`,
      );
    }
  }

  for (const match of xmlContent.matchAll(PROCESSING_INSTRUCTION_PATTERN)) {
    const target = match[1].toLowerCase();
    if (!ALLOWED_PROCESSING_INSTRUCTIONS.has(target)) {
      throw new SecurityGuardError(
        "SECURITY_XXE_REJECTED",
        `Unsafe XML/XMP construct rejected: processing instruction <?${match[1]} is forbidden in XMP.`,
      );
    }
  }

  for (const match of xmlContent.matchAll(NAMED_ENTITY_PATTERN)) {
    const entity = match[1];
    if (!XML_PREDEFINED_ENTITIES.has(entity)) {
      throw new SecurityGuardError(
        "SECURITY_XXE_REJECTED",
        `Unsafe XML/XMP construct rejected: custom entity reference &${entity}; is forbidden in XMP.`,
      );
    }
  }

  const tagMatches = xmlContent.match(/<[A-Za-z_]/g);
  if (tagMatches && tagMatches.length > MAX_XMP_TAG_COUNT) {
    throw new SecurityGuardError(
      "SECURITY_MALFORMED_XMP",
      `XMP payload exceeds maximum allowed XML tag count (${tagMatches.length} > ${MAX_XMP_TAG_COUNT}).`,
    );
  }
}
