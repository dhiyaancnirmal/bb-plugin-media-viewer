// Synthetic media fixtures: just enough structure for header parsers.
import { execFileSync } from "node:child_process";

/** One ISO-BMFF box of `size` bytes (header included). */
export function box(type: string, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  new DataView(bytes.buffer).setUint32(0, size);
  bytes.set(new TextEncoder().encode(type), 4);
  return bytes;
}

const SIZES: Record<string, number> = { ftyp: 24, moov: 64, mdat: 4096, free: 16 };

export function mp4(types: string[]): Uint8Array {
  const parts = types.map((type) => box(type, SIZES[type] ?? 16));
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** A PNG signature + IHDR declaring `width`×`height`, padded to `size` bytes. */
export function png(width: number, height: number, size = 64): Uint8Array {
  const bytes = new Uint8Array(Math.max(size, 33));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  bytes.set(new TextEncoder().encode("IHDR"), 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  return bytes;
}

export const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-hide_banner", "-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-hide_banner", "-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** A real 2-second H.264 MP4 with its moov atom at the end (ffmpeg's default). */
export function endMoovVideo(output: string): void {
  execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=50", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", output]);
}

/** A real 1600×1200 noise PNG (~2.8 MB), well over the 256 KB preview threshold. */
export function largePng(output: string): void {
  execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "nullsrc=s=1600x1200,geq=random(1)*255:128:128", "-frames:v", "1", output]);
}
