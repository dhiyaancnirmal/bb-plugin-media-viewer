// External media tools (ffmpeg, ffprobe, sips, magick), always run through
// execFile with an argument array: no shell, a hard timeout, and the caller's
// AbortSignal kills the child. Every function degrades to null/false when a
// tool is missing or fails, so callers fall back to original bytes.
import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";

export type Tools = { ffmpeg: boolean; ffprobe: boolean; sips: boolean; magick: boolean };
export const NO_TOOLS: Tools = { ffmpeg: false, ffprobe: false, sips: false, magick: false };

/** Conversions at once on one machine, so a filmstrip never starves playback. */
export const MAX_CONVERSIONS = 3;

export const TIMEOUTS = { probe: 5_000, preview: 15_000, poster: 15_000, faststart: 15_000, sprite: 15_000, compat: 90_000 } as const;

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
        maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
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

/**
 * The real path of `file`, refusing one that resolves (through symlinks)
 * outside `root`. With no root, any real file is allowed.
 */
export async function confine(file: string, root: string | null): Promise<string> {
  const real = await fsp.realpath(file);
  if (root) {
    const relative = path.relative(await fsp.realpath(root), real);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(OUTSIDE_ROOT);
  }
  return real;
}
export const OUTSIDE_ROOT = "The file resolves outside its folder.";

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
      const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", ffInput(input)], {
        timeoutMs: TIMEOUTS.probe,
        signal,
      });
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

// `file:` stops ffmpeg from reading a path as a protocol URL or option.
const ffInput = (file: string) => `file:${file}`;
const FF = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y"];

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
  const attempts: Array<[string, string, string[]]> = [];
  if (tools.sips) attempts.push(["sips", "sips", ["-Z", String(maxDim), "-s", "format", "jpeg", "-s", "formatOptions", String(quality), input, "--out", output]]);
  if (tools.ffmpeg) {
    // ffmpeg's -q:v runs 2 (best) to 31; map 50–95 onto roughly 8–2.
    const q = Math.max(2, Math.min(31, Math.round(2 + ((95 - quality) / 45) * 6)));
    attempts.push([
      "ffmpeg",
      "ffmpeg",
      [...FF, "-i", ffInput(input), "-frames:v", "1", "-vf", `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`, "-q:v", String(q), "-f", "image2", "-update", "1", "-c:v", "mjpeg", ffInput(output)],
    ]);
  }
  if (tools.magick) attempts.push(["magick", "magick", [`${input}[0]`, "-auto-orient", "-resize", `${maxDim}x${maxDim}>`, "-quality", String(quality), `jpeg:${output}`]]);
  for (const [tool, command, args] of attempts) {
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
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,codec_name,avg_frame_rate,r_frame_rate:format=duration", "-of", "json", ffInput(input)],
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
      width: stream?.width ?? null,
      height: stream?.height ?? null,
      codec: stream?.codec_name ?? null,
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
    await run("ffmpeg", [...FF, "-i", ffInput(input), "-frames:v", "1", "-vf", "scale='min(960,iw)':-2", "-q:v", "4", "-f", "image2", "-update", "1", "-c:v", "mjpeg", ffInput(output)], {
      timeoutMs: TIMEOUTS.poster,
      signal: options.signal,
    });
    return nonEmpty(output);
  } catch {
    return false;
  }
}

/** Lossless remux that moves `moov` to the front: same streams, new byte layout. */
export async function remuxFaststart(input: string, output: string, options: { signal?: AbortSignal } = {}): Promise<boolean> {
  assertAbsolute(input, output);
  try {
    await run("ffmpeg", [...FF, "-i", ffInput(input), "-map", "0", "-c", "copy", "-movflags", "+faststart", "-f", "mp4", ffInput(output)], {
      timeoutMs: TIMEOUTS.faststart,
      signal: options.signal,
    });
    return nonEmpty(output);
  } catch {
    return false;
  }
}

export const SPRITE_COUNT = 12;
export const SPRITE_THUMB_WIDTH = 160;

/**
 * A one-row sprite of `SPRITE_COUNT` evenly spaced frames, each seeked by
 * keyframe on its own input so nothing between them is decoded.
 */
export async function makeSprite(
  input: string,
  output: string,
  options: { durationSec: number; width: number; height: number; signal?: AbortSignal },
): Promise<{ cols: number; count: number; thumbWidth: number; thumbHeight: number } | null> {
  assertAbsolute(input, output);
  const { durationSec, width, height } = options;
  if (!(durationSec > 0) || !(width > 0) || !(height > 0)) return null;
  const thumbHeight = Math.max(2, Math.round((SPRITE_THUMB_WIDTH * height) / width / 2) * 2);
  const args: string[] = [...FF];
  const filters: string[] = [];
  for (let index = 0; index < SPRITE_COUNT; index++) {
    const at = ((index + 0.5) / SPRITE_COUNT) * durationSec;
    args.push("-ss", at.toFixed(3), "-i", ffInput(input));
    filters.push(`[${index}:v]scale=${SPRITE_THUMB_WIDTH}:${thumbHeight},setsar=1,trim=end_frame=1[f${index}]`);
  }
  const labels = Array.from({ length: SPRITE_COUNT }, (_, index) => `[f${index}]`).join("");
  filters.push(`${labels}hstack=inputs=${SPRITE_COUNT}[out]`);
  args.push("-filter_complex", filters.join(";"), "-map", "[out]", "-frames:v", "1", "-q:v", "5", "-f", "image2", "-update", "1", "-c:v", "mjpeg", ffInput(output));
  try {
    await run("ffmpeg", args, { timeoutMs: TIMEOUTS.sprite, signal: options.signal });
    if (!(await nonEmpty(output))) return null;
    return { cols: SPRITE_COUNT, count: SPRITE_COUNT, thumbWidth: SPRITE_THUMB_WIDTH, thumbHeight };
  } catch {
    return null;
  }
}

/** H.264/AAC faststart MP4 that every browser plays. */
export async function transcodeCompat(input: string, output: string, options: { signal?: AbortSignal } = {}): Promise<boolean> {
  assertAbsolute(input, output);
  try {
    await run(
      "ffmpeg",
      [
        ...FF, "-i", ffInput(input),
        "-map", "0:v:0", "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
        "-vf", "scale='trunc(iw/2)*2':'trunc(ih/2)*2'",
        "-c:a", "aac", "-b:a", "160k",
        "-movflags", "+faststart", "-f", "mp4", ffInput(output),
      ],
      { timeoutMs: TIMEOUTS.compat, signal: options.signal },
    );
    return nonEmpty(output);
  } catch {
    return false;
  }
}
