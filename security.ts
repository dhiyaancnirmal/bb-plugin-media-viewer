// Path confinement, TOCTOU-safe descriptor opening, magic-byte MIME validation
// and loopback URL pinning shared by server.ts and host.ts.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { extensionOf, mediaKind, mimeType, type Variant } from "./media.ts";
import { inspectMp4, type Mp4Layout } from "./mp4.ts";

/** C0, DEL and C1 control characters are never accepted in paths or file names. */
// eslint-disable-next-line no-control-regex
export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

export const OUTSIDE_ROOT = "The file resolves outside its folder.";
export const NOT_A_FILE = "Path is not a regular file.";

export const SAFE_PREVIEW_MIMES = ["image/jpeg", "image/webp", "image/png"] as const;
export type SafePreviewMime = (typeof SAFE_PREVIEW_MIMES)[number];
const SAFE_PREVIEW_MIME_SET = new Set<string>(SAFE_PREVIEW_MIMES);

/** Allowed characters in a version tag (`mtimeMs-sizeBytes`). */
export const VERSION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Maximum header bytes read to inspect a file's magic signature. */
export const SNIFF_BYTES = 512;
export const SVG_SNIFF_BYTES = 4096;

/** A source-relative path with forward slashes and no way out of its root. */
export function relativePath(file: string): string {
  if (!file || CONTROL_CHARS.test(file)) throw new Error("Path contains control characters.");
  const posix = file.replace(/\\/g, "/");
  if (posix.startsWith("/") || posix.endsWith("/") || /^[a-zA-Z]:/.test(posix)) {
    throw new Error(`Expected a relative file path, got ${file}`);
  }
  if (posix.split("/").includes("..")) throw new Error(`Path must not contain "..": ${file}`);
  const normal = path.posix.normalize(posix);
  if (normal === "." || normal.startsWith("../") || normal.startsWith("/") || normal.endsWith("/")) {
    throw new Error(`Path escapes its folder: ${file}`);
  }
  return normal;
}

/** A clean POSIX absolute file path without control chars, backslashes or `..`. */
export function absolutePath(file: string): string {
  if (!file || CONTROL_CHARS.test(file)) throw new Error("Path contains control characters.");
  if (file.includes("\\")) throw new Error(`Path must not contain backslashes: ${file}`);
  if (!path.posix.isAbsolute(file) || file.endsWith("/")) throw new Error(`Expected an absolute file path, got ${file}`);
  if (file.split("/").includes("..")) throw new Error(`Path must not contain "..": ${file}`);
  const normal = path.posix.normalize(file);
  if (normal === "/" || !normal.startsWith("/")) throw new Error(`Expected an absolute file path, got ${file}`);
  return normal;
}

/** True when `name` is a single benign directory entry name (no traversal or separators). */
export function isSafeFileName(name: string): boolean {
  return Boolean(name) && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\") && !CONTROL_CHARS.test(name);
}

/**
 * The real path of `file`, refusing one that resolves (through symlinks)
 * outside `root`. With no root, any real file path is returned.
 */
export async function confine(file: string, root: string | null): Promise<string> {
  const real = await fsp.realpath(file);
  if (root) {
    const relative = path.relative(await fsp.realpath(root), real);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(OUTSIDE_ROOT);
  }
  return real;
}

const OPEN_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);

/**
 * Open an already-resolved (`realpath`) path without following a symlink swapped
 * in afterwards and without blocking on a FIFO. Closes and throws if not a regular file.
 */
export async function openRegularFile(realPath: string): Promise<{ fd: fsp.FileHandle; stat: fs.Stats }> {
  const fd = await fsp.open(realPath, OPEN_FLAGS);
  try {
    const stat = await fd.stat();
    if (!stat.isFile()) throw Object.assign(new Error(NOT_A_FILE), { code: "ENOTFILE" });
    return { fd, stat };
  } catch (error) {
    await fd.close().catch(() => undefined);
    throw error;
  }
}

export const versionOf = (stat: { mtimeMs: number; size: number }) => `${Math.floor(stat.mtimeMs)}-${stat.size}`;

/** Read up to `length` bytes from offset 0 of an already-open descriptor. */
export async function readFdHead(fd: fsp.FileHandle, length: number): Promise<Uint8Array> {
  if (length <= 0) return new Uint8Array(0);
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await fd.read(buffer, 0, length, 0);
  return buffer.subarray(0, bytesRead);
}

/** Inspect an ISO-BMFF/MP4 file's top-level box layout using an already-open descriptor. */
export function inspectFdMp4(fd: fsp.FileHandle, size: number): Promise<Mp4Layout> {
  return inspectMp4(async (offset, length) => {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await fd.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  }, size);
}

/** Check that an error code indicates a transient read failure rather than missing/denied/escape. */
export function isTransientReadError(error: unknown): boolean {
  const code = (error as { code?: unknown; errno?: unknown } | null)?.code;
  const errno = (error as { errno?: unknown } | null)?.errno;
  return code === "EAGAIN" || code === "EWOULDBLOCK" || code === "EDEADLK" || code === "EINTR" || errno === -11;
}

/** Check whether an error indicates a missing path (`ENOENT` or `ENOTDIR`). */
export function isMissingError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return true;
  return /\bENOENT\b|\bENOTDIR\b|no such file or directory/i.test(String(error));
}

export function isSafePreviewMime(mime: string): mime is SafePreviewMime {
  return SAFE_PREVIEW_MIME_SET.has(mime);
}

/** Strict Content-Type allowlist for derived cached artifacts, regardless of stored SQLite metadata. */
export function safeDerivedMime(variant: Exclude<Variant, "original">, storedMime: string): string {
  if (variant === "faststart" || variant === "compat") return "video/mp4";
  return isSafePreviewMime(storedMime) ? storedMime : "image/jpeg";
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  if (offset + length > bytes.length) return "";
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function leadingText(bytes: Uint8Array, maxBytes = SNIFF_BYTES): string {
  let start = 0;
  // Skip UTF-8 BOM.
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  const slice = bytes.subarray(start, Math.min(bytes.length, start + maxBytes));
  // Ignore leading ASCII whitespace.
  let ws = 0;
  while (ws < slice.length && (slice[ws] === 0x20 || slice[ws] === 0x09 || slice[ws] === 0x0a || slice[ws] === 0x0d || slice[ws] === 0x0c)) ws += 1;
  return Buffer.from(slice.subarray(ws)).toString("latin1");
}

function hasBinaryDangerousMagic(bytes: Uint8Array): boolean {
  if (bytes.length >= 5 && asciiAt(bytes, 0, 5) === "%PDF-") return true;
  if (bytes.length >= 4) {
    // ELF executable.
    if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return true;
    // ZIP / JAR / OOXML / APK.
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) && (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)) {
      return true;
    }
    // Mach-O / fat binary.
    const word = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
    if (word === 0xfeedface || word === 0xfeedfacf || word === 0xcefaedfe || word === 0xcffaedfe || word === 0xcafebabe || word === 0xbebafeca) {
      return true;
    }
  }
  if (bytes.length >= 2) {
    // DOS/PE executable ("MZ") or shell shebang ("#!").
    if (bytes[0] === 0x4d && bytes[1] === 0x5a) return true;
    if (bytes[0] === 0x23 && bytes[1] === 0x21) return true;
  }
  return false;
}

const ACTIVE_MARKUP_PREFIX =
  /^(?:<!doctype\b|<html\b|<head\b|<body\b|<script\b|<iframe\b|<object\b|<embed\b|<svg\b|<\?xml\b|<\?php\b|#extm3u\b|#ext-x-|ffconcat\s+version\b|\[playlist\])/i;
const HTML_MARKUP_PREFIX = /^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<script\b|<iframe\b|<object\b|<embed\b|<\?php\b)/i;

/** Detect disguised HTML/script/SVG/XML/PHP, playlists (HLS/ffconcat), PDF, ZIP, scripts or native executables. */
export function isDangerousPayload(head: Uint8Array, options: { allowSvg?: boolean } = {}): boolean {
  if (head.length === 0) return false;
  if (hasBinaryDangerousMagic(head)) return true;
  const text = leadingText(head);
  if (options.allowSvg) return HTML_MARKUP_PREFIX.test(text);
  return ACTIVE_MARKUP_PREFIX.test(text);
}

const AVIF_BRANDS = new Set(["avif", "avis", "MA1B", "MA1A"]);
const HEIC_EXACT_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs"]);
const GENERIC_HEIF_BRANDS = new Set(["mif1", "msf1", "miaf"]);
const AUDIO_MP4_BRANDS = new Set(["M4A ", "M4B ", "M4P "]);
const ISOBMFF_BOX_TYPES = new Set(["moov", "mdat", "free", "skip", "wide", "styp", "pnot", "uuid", "pdin"]);

function detectIsoBmffMime(head: Uint8Array): string | null {
  if (head.length < 8) return null;
  const boxSize = ((head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3]) >>> 0;
  if (boxSize !== 0 && boxSize !== 1 && boxSize < 8) return null;
  const boxType = asciiAt(head, 4, 4);
  if (boxType === "ftyp" && head.length >= 12) {
    const major = asciiAt(head, 8, 4);
    if (AVIF_BRANDS.has(major)) return "image/avif";
    if (HEIC_EXACT_BRANDS.has(major)) return "image/heic";
    if (GENERIC_HEIF_BRANDS.has(major)) {
      const end = boxSize >= 16 ? Math.min(head.length, boxSize) : head.length;
      let sawHeic = false;
      for (let off = 16; off + 4 <= end; off += 4) {
        const compat = asciiAt(head, off, 4);
        if (AVIF_BRANDS.has(compat)) return "image/avif";
        if (HEIC_EXACT_BRANDS.has(compat)) sawHeic = true;
      }
      return sawHeic ? "image/heic" : "image/heif";
    }
    if (AUDIO_MP4_BRANDS.has(major)) return "audio/mp4";
    if (major === "qt  ") return "video/quicktime";
    return "video/mp4";
  }
  if (ISOBMFF_BOX_TYPES.has(boxType)) return "video/mp4";
  return null;
}

/** Recognize canonical media MIME from leading magic bytes, or null when unrecognized/ambiguous. */
export function detectMagicMime(head: Uint8Array): string | null {
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) {
    return "image/png";
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 6 && (asciiAt(head, 0, 6) === "GIF87a" || asciiAt(head, 0, 6) === "GIF89a")) return "image/gif";
  if (head.length >= 12 && asciiAt(head, 0, 4) === "RIFF") {
    const form = asciiAt(head, 8, 4);
    if (form === "WEBP") return "image/webp";
    if (form === "AVI ") return "video/x-msvideo";
    if (form === "WAVE") return "audio/wav";
  }
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) return "image/bmp";
  if (head.length >= 4) {
    if ((head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00) || (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a)) {
      return "image/tiff";
    }
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "video/webm";
    if (asciiAt(head, 0, 4) === "OggS") return "audio/ogg";
    if (asciiAt(head, 0, 4) === "fLaC") return "audio/flac";
  }
  // Check ISO-BMFF before ICO: a 256- or 512-byte `ftyp`/`free`/`moov` box begins with `00 00 01 00` / `00 00 02 00`.
  const iso = detectIsoBmffMime(head);
  if (iso) return iso;
  if (head.length >= 6 && head[0] === 0x00 && head[1] === 0x00 && (head[2] === 0x01 || head[2] === 0x02) && head[3] === 0x00 && (head[4] | (head[5] << 8)) > 0) {
    return "image/x-icon";
  }
  return null;
}

function isValidSvgHead(head: Uint8Array): boolean {
  if (head.length === 0) return true;
  if (hasBinaryDangerousMagic(head) || detectMagicMime(head) !== null) return false;
  const text = leadingText(head, SVG_SNIFF_BYTES);
  if (HTML_MARKUP_PREFIX.test(text)) return false;
  // Walk optional XML declaration, processing instructions, comments and <!DOCTYPE svg ...>.
  let rest = text;
  for (let step = 0; step < 32; step++) {
    rest = rest.trimStart();
    if (rest.startsWith("<?xml")) {
      const end = rest.indexOf("?>");
      if (end < 0) return false;
      rest = rest.slice(end + 2);
      continue;
    }
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      if (end < 0) return true; // Long leading license comment past sniff window; no HTML/binary magic.
      rest = rest.slice(end + 3);
      continue;
    }
    if (/^<!doctype\s+svg\b/i.test(rest)) {
      const end = rest.indexOf(">");
      if (end < 0) return false;
      rest = rest.slice(end + 1);
      continue;
    }
    break;
  }
  return /^<(?:[a-z_][\w.-]*:)?svg(?=[\s>/])/i.test(rest);
}

/**
 * Verify a file's leading bytes against its claimed media extension.
 * Rejects active markup/executables, bogus SVGs and cross-kind spoofing;
 * normalizes mismatched raster image headers to their true safe image MIME.
 */
export function resolveSafeMime(head: Uint8Array, fileName: string): { ok: true; mime: string } | { ok: false; reason: string } {
  const ext = extensionOf(fileName);
  const claimedMime = mimeType(fileName);
  const claimedKind = mediaKind(fileName);
  if (!claimedKind) return { ok: false, reason: "Unsupported media file extension." };
  if (head.length === 0) return { ok: true, mime: claimedMime };

  if (ext === "svg") {
    return isValidSvgHead(head) ? { ok: true, mime: "image/svg+xml" } : { ok: false, reason: "File content does not match SVG image format." };
  }
  if (isDangerousPayload(head)) {
    return { ok: false, reason: "Refused disguised active or executable content." };
  }
  const magic = detectMagicMime(head);
  if (!magic) return { ok: true, mime: claimedMime };

  // Container formats shared across extensions.
  if (magic === "video/webm" && (ext === "webm" || ext === "mkv")) return { ok: true, mime: claimedMime };
  if (magic === "audio/ogg" && (ext === "ogg" || ext === "oga" || ext === "opus" || ext === "ogv")) return { ok: true, mime: claimedMime };
  if (magic === "video/mp4" && (ext === "mp4" || ext === "m4v" || ext === "mov" || ext === "m4a")) return { ok: true, mime: claimedMime };
  if (magic === "video/quicktime" && (ext === "mov" || ext === "mp4")) return { ok: true, mime: claimedMime };
  if (magic === "audio/mp4" && ext === "m4a") return { ok: true, mime: claimedMime };
  if ((magic === "image/heic" || magic === "image/heif") && (ext === "heic" || ext === "heif")) return { ok: true, mime: claimedMime };
  if (magic === "image/heif" && ext === "avif") return { ok: true, mime: "image/avif" };

  const magicKind = magic.startsWith("image/") ? "image" : magic.startsWith("video/") ? "video" : "audio";
  if (magicKind !== claimedKind) {
    return { ok: false, reason: `File bytes (${magic}) do not match claimed ${claimedKind} extension.` };
  }
  // Same media kind: return canonical sniffed MIME for raster images so headers never lie.
  return { ok: true, mime: claimedKind === "image" ? magic : claimedMime };
}

/** Ensure an upstream path stays strictly on BB's loopback origin (prevents SSRF / credential leaks). */
export function assertLoopbackUrl(upstreamPath: string, loopbackBaseUrl: string): URL {
  if (!upstreamPath.startsWith("/") || upstreamPath.startsWith("//") || CONTROL_CHARS.test(upstreamPath)) {
    throw new Error("Invalid upstream path.");
  }
  const base = new URL(loopbackBaseUrl);
  const resolved = new URL(upstreamPath, base);
  if (resolved.origin !== base.origin) throw new Error("Upstream URL escaped loopback origin.");
  return resolved;
}
