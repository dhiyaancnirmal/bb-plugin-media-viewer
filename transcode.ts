// External media tools (ffmpeg, ffprobe, sips, magick), always run through
// execFile with an argument array: no shell, explicit file protocol whitelist,
// bounded thread/memory limits, a hard timeout, and AbortSignal cancellation.
// Every function degrades to null/false when a tool is missing or fails.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { extensionOf } from "./media.ts";
export { confine, OUTSIDE_ROOT } from "./security.ts";

export type Tools = { ffmpeg: boolean; ffprobe: boolean; sips: boolean; magick: boolean };
export const NO_TOOLS: Tools = { ffmpeg: false, ffprobe: false, sips: false, magick: false };

/** Conversions at once on one machine, so a filmstrip never starves playback. */
export const MAX_CONVERSIONS = 3;

export const TIMEOUTS = { probe: 5_000, preview: 15_000, poster: 15_000, faststart: 15_000, sprite: 15_000, compat: 90_000 } as const;

/** Per-allocation cap passed to ffmpeg (`-max_alloc`) to guard against malformed inputs. */
const FF_MAX_ALLOC = String(128 * 1024 * 1024);

/** Explicit demuxer allowlist: blocks local playlist/script demuxers (hls, concat, sdp) that can read arbitrary files. */
export const FF_FORMAT_WHITELIST =
  "mov,mp4,m4a,3gp,3g2,mj2,m4v,matroska,webm,avi,ogg,mp3,aac,wav,flac,image2,png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,tiff_pipe,gif,gif_pipe,ico";
const FF_SAFE_INPUT = ["-protocol_whitelist", "file", "-format_whitelist", FF_FORMAT_WHITELIST] as const;

const MAGICK_LIMITS = [
  "-limit", "memory", "256MiB",
  "-limit", "map", "512MiB",
  "-limit", "disk", "512MiB",
  "-limit", "area", "128MP",
  "-limit", "time", "10",
  "-limit", "thread", "2",
];

/** Explicit ImageMagick raster coder allowlist — prevents delegate/SVG/PDF/MVG execution. */
const MAGICK_CODER: Record<string, string> = {
  png: "png",
  jpg: "jpeg",
  jpeg: "jpeg",
  webp: "webp",
  bmp: "bmp",
  heic: "heic",
  heif: "heic",
  tif: "tiff",
  tiff: "tiff",
  avif: "avif",
};

const IMAGE2_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff"]);

export type VideoProbe = {
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fps: number | null;
  codec: string | null;
};

export function run(
  command: string,
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        shell: false,
        timeout: options.timeoutMs,
        killSignal: "SIGKILL",
        signal: options.signal,
        maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout, stderr) => (error ? reject(Object.assign(error, { stderr })) : resolve({ stdout, stderr })),
    );
  });
}

async function available(command: string, args: string[]): Promise<boolean> {
  try {
    await run(command, args, { timeoutMs: 3_000 });
    return true;
  } catch {
    return false;
  }
}

let toolsPromise: Promise<Tools> | null = null;

/** Detect installed tools once per process. */
export function detectTools(): Promise<Tools> {
  toolsPromise ??= (async () => {
    const [ffmpeg, ffprobe, sips, magick] = await Promise.all([
      available("ffmpeg", ["-hide_banner", "-version"]),
      available("ffprobe", ["-hide_banner", "-version"]),
      process.platform === "darwin" ? available("sips", ["--help"]) : Promise.resolve(false),
      available("magick", ["-version"]),
    ]);
    return { ffmpeg, ffprobe, sips, magick };
  })();
  return toolsPromise;
}

/** Pixel size of formats the header parser cannot read (AVIF, HEIC, TIFF). */
export async function imageSize(input: string, tools: Tools, signal?: AbortSignal): Promise<{ width: number; height: number } | null> {
  assertAbsolute(input);
  try {
    if (tools.sips) {
      const { stdout } = await run("sips", ["-g", "pixelWidth", "-g", "pixelHeight", input], { timeoutMs: TIMEOUTS.probe, signal });
      const width = Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1]);
      const height = Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1]);
      if (width > 0 && height > 0) return { width, height };
    }
    if (tools.ffprobe) {
      const { stdout } = await run(
        "ffprobe",
        ["-v", "error", ...FF_SAFE_INPUT, "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", ffInput(input)],
        { timeoutMs: TIMEOUTS.probe, signal },
      );
      const [width, height] = stdout.trim().split("\n")[0].split("x").map(Number);
      if (width > 0 && height > 0) return { width, height };
    }
  } catch {
    // Unknown size is fine; the viewer measures the image once it loads.
  }
  return null;
}

/** Test hook: forget detected tools so the next call probes again. */
export function resetToolDetection(): void {
  toolsPromise = null;
}

// `file:` + `-protocol_whitelist file` stops ffmpeg from following playlists, drefs or network URLs.
const ffInput = (file: string) => `file:${file}`;
const FF = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-max_alloc", FF_MAX_ALLOC];

function assertAbsolute(...files: string[]): void {
  for (const file of files) if (!file.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(file)) throw new Error(`Tool paths must be absolute: ${file}`);
}

async function nonEmpty(file: string): Promise<boolean> {
  const stat = await fsp.stat(file).catch(() => null);
  return Boolean(stat && stat.size > 0);
}

/**
 * Downscale an image to fit `maxDim` and write a JPEG to `output`. Tries the
 * fastest tool first: sips (macOS), then ffmpeg, then ImageMagick.
 */
export async function makeImagePreview(
  input: string,
  output: string,
  options: { maxDim: number; quality: number; tools: Tools; signal?: AbortSignal },
): Promise<{ tool: string } | null> {
  assertAbsolute(input, output);
  const { maxDim, quality, tools, signal } = options;
  if (signal?.aborted) return null;
  const ext = extensionOf(input);
  const attempts: Array<[string, string, string[]]> = [];
  if (tools.sips) attempts.push(["sips", "sips", ["-Z", String(maxDim), "-s", "format", "jpeg", "-s", "formatOptions", String(quality), input, "--out", output]]);
  if (tools.ffmpeg) {
    // ffmpeg's -q:v runs 2 (best) to 31; map 50–95 onto roughly 8–2.
    const q = Math.max(2, Math.min(31, Math.round(2 + ((95 - quality) / 45) * 6)));
    const demux = IMAGE2_EXTENSIONS.has(ext) && input.includes("%") ? ["-f", "image2", "-pattern_type", "none"] : [];
    attempts.push([
      "ffmpeg",
      "ffmpeg",
      [
        ...FF, ...FF_SAFE_INPUT, "-threads", "2", "-an", "-sn", "-dn", ...demux,
        "-i", ffInput(input),
        "-filter_threads", "1", "-frames:v", "1",
        "-vf", `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`,
        "-q:v", String(q), "-f", "image2", "-update", "1", "-c:v", "mjpeg", ffInput(output),
      ],
    ]);
  }
  const coder = MAGICK_CODER[ext];
  if (tools.magick && coder) {
    // Escape `%` so ImageMagick never interprets printf sequence specs in filenames.
    const safeInput = `${coder}:${input.replace(/%/g, "%%")}[0]`;
    attempts.push(["magick", "magick", [...MAGICK_LIMITS, safeInput, "-auto-orient", "-resize", `${maxDim}x${maxDim}>`, "-quality", String(quality), `jpeg:${output}`]]);
  }
  for (const [tool, command, args] of attempts) {
    if (signal?.aborted) return null;
    try {
      await run(command, args, { timeoutMs: TIMEOUTS.preview, signal });
      if (await nonEmpty(output)) return { tool };
    } catch {
      if (signal?.aborted) return null;
    }
  }
  return null;
}

export async function probeVideo(input: string, options: { signal?: AbortSignal } = {}): Promise<VideoProbe | null> {
  assertAbsolute(input);
  try {
    const { stdout } = await run(
      "ffprobe",
      [
        "-v", "error", ...FF_SAFE_INPUT, "-select_streams", "v:0",
        "-show_entries", "stream=width,height,codec_name,avg_frame_rate,r_frame_rate:format=duration",
        "-of", "json", ffInput(input),
      ],
      { timeoutMs: TIMEOUTS.probe, signal: options.signal },
    );
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{ width?: number; height?: number; codec_name?: string; avg_frame_rate?: string; r_frame_rate?: string }>;
      format?: { duration?: string };
    };
    const stream = parsed.streams?.[0];
    const rate = (value: string | undefined) => {
      if (!value) return null;
      const [num, den] = value.split("/").map(Number);
      const fps = den ? num / den : num;
      return Number.isFinite(fps) && fps > 0 && fps < 1000 ? Math.round(fps * 1000) / 1000 : null;
    };
    const duration = Number(parsed.format?.duration);
    return {
      width: stream?.width && stream.width > 0 ? stream.width : null,
      height: stream?.height && stream.height > 0 ? stream.height : null,
      codec: stream?.codec_name ? stream.codec_name.slice(0, 64) : null,
      fps: rate(stream?.avg_frame_rate) ?? rate(stream?.r_frame_rate),
      durationSec: Number.isFinite(duration) && duration > 0 ? duration : null,
    };
  } catch {
    return null;
  }
}

/** First frame as a JPEG no wider than 960 px. */
export async function extractPoster(input: string, output: string, options: { signal?: AbortSignal } = {}): Promise<boolean> {
  assertAbsolute(input, output);
  try {
    await run(
      "ffmpeg",
      [
        ...FF, ...FF_SAFE_INPUT, "-threads", "2", "-an", "-sn", "-dn",
        "-i", ffInput(input),
        "-filter_threads", "1", "-frames:v", "1",
        "-vf", "scale='min(960,iw)':-2",
        "-q:v", "4", "-f", "image2", "-update", "1", "-c:v", "mjpeg", ffInput(output),
      ],
      { timeoutMs: TIMEOUTS.poster, signal: options.signal },
    );
    return nonEmpty(output);
  } catch {
    return false;
  }
}

/** Lossless remux that moves `moov` to the front: same streams, new byte layout. */
export async function remuxFaststart(input: string, output: string, options: { signal?: AbortSignal } = {}): Promise<boolean> {
  assertAbsolute(input, output);
  try {
    await run(
      "ffmpeg",
      [...FF, ...FF_SAFE_INPUT, "-i", ffInput(input), "-map", "0", "-c", "copy", "-movflags", "+faststart", "-f", "mp4", ffInput(output)],
      { timeoutMs: TIMEOUTS.faststart, signal: options.signal },
    );
    return nonEmpty(output);
  } catch {
    return false;
  }
}

export const SPRITE_COUNT = 12;
export const SPRITE_THUMB_WIDTH = 160;
/** Cap concurrent video decoders per ffmpeg invocation (4 vs 12 cuts 4K peak RAM ~19x). */
const SPRITE_BATCH = 4;

/**
 * A one-row sprite of `SPRITE_COUNT` evenly spaced frames. Runs sequential
 * 4-input keyframe seeks (`-noaccurate_seek -threads 1 -an -sn -dn`) and
 * stitches the 3 tiny strips so peak RSS stays bounded even on 4K videos.
 */
export async function makeSprite(
  input: string,
  output: string,
  options: { durationSec: number; width: number; height: number; signal?: AbortSignal },
): Promise<{ cols: number; count: number; thumbWidth: number; thumbHeight: number } | null> {
  assertAbsolute(input, output);
  const { durationSec, width, height, signal } = options;
  if (!(durationSec > 0) || !(width > 0) || !(height > 0) || signal?.aborted) return null;
  const thumbHeight = Math.max(2, Math.round((SPRITE_THUMB_WIDTH * height) / width / 2) * 2);
  const batches = Math.ceil(SPRITE_COUNT / SPRITE_BATCH);
  const token = randomBytes(6).toString("hex");
  const dir = path.dirname(output);
  const strips: string[] = [];
  const deadline = Date.now() + TIMEOUTS.sprite;
  try {
    for (let batch = 0; batch < batches; batch++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || signal?.aborted) return null;
      const start = batch * SPRITE_BATCH;
      const count = Math.min(SPRITE_BATCH, SPRITE_COUNT - start);
      const args: string[] = [...FF];
      const filters: string[] = [];
      for (let j = 0; j < count; j++) {
        const at = ((start + j + 0.5) / SPRITE_COUNT) * durationSec;
        args.push(...FF_SAFE_INPUT, "-noaccurate_seek", "-threads", "1", "-an", "-sn", "-dn", "-ss", at.toFixed(3), "-i", ffInput(input));
        filters.push(`[${j}:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=${SPRITE_THUMB_WIDTH}:${thumbHeight},setsar=1[f${j}]`);
      }
      const labels = Array.from({ length: count }, (_, j) => `[f${j}]`).join("");
      filters.push(count > 1 ? `${labels}hstack=inputs=${count}[out]` : `[f0]copy[out]`);
      const strip = path.join(dir, `.sprite-${token}-${batch}.bmp`);
      strips.push(strip);
      args.push("-filter_threads", "1", "-threads", "1", "-filter_complex", filters.join(";"), "-map", "[out]", "-frames:v", "1", "-f", "image2", "-update", "1", ffInput(strip));
      await run("ffmpeg", args, { timeoutMs: remaining, signal });
      if (!(await nonEmpty(strip))) return null;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0 || signal?.aborted) return null;
    const stitchArgs: string[] = [...FF];
    for (const strip of strips) stitchArgs.push(...FF_SAFE_INPUT, "-i", ffInput(strip));
    const labels = strips.map((_, index) => `[${index}:v]`).join("");
    stitchArgs.push(
      "-filter_threads", "1", "-threads", "1",
      "-filter_complex", `${labels}hstack=inputs=${strips.length}[out]`,
      "-map", "[out]", "-frames:v", "1", "-q:v", "5", "-f", "image2", "-update", "1", "-c:v", "mjpeg", ffInput(output),
    );
    await run("ffmpeg", stitchArgs, { timeoutMs: remaining, signal });
    if (!(await nonEmpty(output))) return null;
    return { cols: SPRITE_COUNT, count: SPRITE_COUNT, thumbWidth: SPRITE_THUMB_WIDTH, thumbHeight };
  } catch {
    return null;
  } finally {
    await Promise.all(strips.map((strip) => fsp.rm(strip, { force: true })));
  }
}

/** H.264/AAC faststart MP4 that every browser plays. */
export async function transcodeCompat(input: string, output: string, options: { signal?: AbortSignal } = {}): Promise<boolean> {
  assertAbsolute(input, output);
  try {
    await run(
      "ffmpeg",
      [
        ...FF, ...FF_SAFE_INPUT, "-threads", "2", "-i", ffInput(input),
        "-map", "0:v:0", "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
        "-vf", "scale='trunc(iw/2)*2':'trunc(ih/2)*2'",
        "-c:a", "aac", "-b:a", "160k",
        "-threads", "2", "-movflags", "+faststart", "-f", "mp4", ffInput(output),
      ],
      { timeoutMs: TIMEOUTS.compat, signal: options.signal },
    );
    return nonEmpty(output);
  } catch {
    return false;
  }
}
