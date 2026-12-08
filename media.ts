// File types and pure helpers shared by the server, the host worker and the
// app bundle. Nothing here touches Node or the DOM.
export const IMAGE_EXTENSIONS = [
  "png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "ico", "svg",
  "heic", "heif", "tif", "tiff",
] as const;
export const VIDEO_EXTENSIONS = ["mp4", "m4v", "mov", "webm", "mkv", "avi", "ogv"] as const;
export const AUDIO_EXTENSIONS = ["mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "flac"] as const;

export type MediaKind = "image" | "video" | "audio";

/** Every URL variant the `/media` route serves. Anything else is a 400. */
export const VARIANTS = ["original", "preview", "faststart", "poster", "sprite", "compat"] as const;
export type Variant = (typeof VARIANTS)[number];

/** Files at or under this size are served as-is instead of a lossy preview. */
export const SMALL_IMAGE_BYTES = 256 * 1024;

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
};

export function extensionOf(file: string): string {
  const name = file.slice(file.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export function mediaKind(file: string): MediaKind | null {
  const extension = extensionOf(file);
  if (!extension) return null;
  if ((IMAGE_EXTENSIONS as readonly string[]).includes(extension)) return "image";
  if ((VIDEO_EXTENSIONS as readonly string[]).includes(extension)) return "video";
  if ((AUDIO_EXTENSIONS as readonly string[]).includes(extension)) return "audio";
  return null;
}

export function mimeType(file: string): string {
  return MIME[extensionOf(file)] ?? "application/octet-stream";
}

/** Formats browsers cannot show at all; they need a converted preview. */
export function needsConversion(file: string): boolean {
  return ["heic", "heif", "tif", "tiff"].includes(extensionOf(file));
}

/** Images browsers decode natively; a preview larger than these is pointless. */
export function isBrowserNativeImage(file: string): boolean {
  return mediaKind(file) === "image" && !needsConversion(file);
}

/**
 * Whether an image gets a lossy, downscaled preview. Vectors, animations,
 * icons and small files keep their original bytes.
 */
export function wantsPreview(file: string, sizeBytes: number | null): boolean {
  const extension = extensionOf(file);
  if (needsConversion(file)) return true;
  if (!["png", "jpg", "jpeg", "webp", "avif", "bmp"].includes(extension)) return false;
  return sizeBytes === null || sizeBytes > SMALL_IMAGE_BYTES;
}

/** Containers most browsers cannot play, so a compat transcode is the default path. */
export function prefersCompat(file: string, codec: string | null): boolean {
  if (["mkv", "avi"].includes(extensionOf(file))) return true;
  return codec !== null && /^(hevc|h265|prores|mpeg2video|mpeg4|msmpeg4.*|wmv.*)$/i.test(codec);
}

export function isMp4Family(file: string): boolean {
  return ["mp4", "m4v", "mov", "m4a"].includes(extensionOf(file));
}

const positiveSize = (width: number, height: number) =>
  Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0 && width <= 1_000_000 && height <= 1_000_000
    ? { width, height }
    : null;

/** Natural size of PNG, JPEG, GIF, WebP and BMP data from its first bytes. */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const has = (n: number) => bytes.length >= n;
  const ascii = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length));
  // PNG: IHDR is always the first chunk.
  if (has(24) && view.getUint32(0) === 0x89504e47 && ascii(12, 4) === "IHDR") {
    return positiveSize(view.getUint32(16), view.getUint32(20));
  }
  // GIF
  if (has(10) && ascii(0, 3) === "GIF") return positiveSize(view.getUint16(6, true), view.getUint16(8, true));
  // BMP (guard Int32 min value -2147483648)
  if (has(26) && ascii(0, 2) === "BM") {
    const rawW = view.getInt32(18, true);
    const rawH = view.getInt32(22, true);
    if (rawW === -2147483648 || rawH === -2147483648) return null;
    return positiveSize(Math.abs(rawW), Math.abs(rawH));
  }
  // WebP: VP8, VP8L and VP8X.
  if (has(30) && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const chunk = ascii(12, 4);
    if (chunk === "VP8 ") return positiveSize(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
    if (chunk === "VP8L") {
      const bits = view.getUint32(21, true);
      return positiveSize((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8X") {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return positiveSize(width, height);
    }
  }
  // JPEG: walk segments to the first start-of-frame marker.
  if (has(4) && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      const marker = bytes[offset + 1];
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      // EOI / SOS: no more frame headers precede image entropy data.
      if (marker === 0xd9 || marker === 0xda) return null;
      // Standalone markers without a length field (TEM, RST0..RST7, SOI).
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        offset += 2;
        continue;
      }
      const length = view.getUint16(offset + 2);
      if (length < 2) return null;
      const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) {
        if (offset + 9 > bytes.length) return null;
        return positiveSize(view.getUint16(offset + 7), view.getUint16(offset + 5));
      }
      offset += 2 + length;
    }
  }
  return null;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function clock(seconds: number, precise = false): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const hours = Math.floor(minutes / 60);
  const rest = String(whole % 60).padStart(2, "0");
  const base = hours ? `${hours}:${String(minutes % 60).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
  return precise ? `${base}.${String(Math.floor((seconds - whole) * 100)).padStart(2, "0")}` : base;
}
