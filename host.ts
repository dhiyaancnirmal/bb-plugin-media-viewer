// bb.host worker: runs on the machine that holds the file, so a remote
// screenshot crosses the relay as a ~200 KB preview instead of a multi-MB
// PNG, and a remote video's metadata and poster arrive in one round trip.
import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { Semaphore } from "./cache.ts";
import { hostContract, MAX_PREVIEW_BYTES } from "./host-contract.ts";
import { imageDimensions, isBrowserNativeImage, isMp4Family, wantsPreview } from "./media.ts";
import { confine, inspectFdMp4, isTransientReadError, openRegularFile, readFdHead, resolveSafeMime, versionOf } from "./security.ts";
import { detectTools, extractPoster, imageSize, makeImagePreview, MAX_CONVERSIONS, probeVideo } from "./transcode.ts";

const conversions = new Semaphore(MAX_CONVERSIONS);
const MAX_CONVERSION_QUEUE = 16;

/** Run `work` with a scratch file path, removing it afterwards. */
async function withScratch<T>(tempDir: string, extension: string, work: (file: string) => Promise<T>): Promise<T> {
  await fsp.mkdir(tempDir, { recursive: true, mode: 0o700 });
  const file = path.join(tempDir, `${randomBytes(8).toString("hex")}.${extension}`);
  try {
    return await work(file);
  } finally {
    await fsp.rm(file, { force: true });
  }
}

/** Read a generated preview only if its on-disk size fits `MAX_PREVIEW_BYTES` (never buffers huge files). */
async function readBounded(file: string, limit = MAX_PREVIEW_BYTES): Promise<Buffer | null> {
  const info = await fsp.stat(file).catch(() => null);
  if (!info || !info.isFile() || info.size === 0 || info.size > limit) return null;
  const bytes = await fsp.readFile(file);
  return bytes.length <= limit ? bytes : null;
}

/** Abort on either the call's signal or the worker's lifecycle signal. */
const either = (a: AbortSignal, b: AbortSignal) => AbortSignal.any([a, b]);

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async inspectAndPreview({ path: file, rootDir, knownVersion, maxDim, quality, wantPreview }, context) {
      const real = await confine(file, rootDir);
      const { fd, stat: rawStat } = await openRegularFile(real);
      const mtimeMs = Math.floor(rawStat.mtimeMs);
      const stat = { version: versionOf(rawStat), sizeBytes: rawStat.size, mtimeMs };
      let head: Uint8Array | null = null;
      try {
        if (knownVersion && knownVersion === stat.version) return { unchanged: true as const, ...stat };
        head = await readFdHead(fd, 64 * 1024).catch((error: unknown) => {
          if (isTransientReadError(error)) return null;
          throw error;
        });
      } finally {
        await fd.close().catch(() => undefined);
      }
      if (head && !resolveSafeMime(head, file).ok) {
        return { unchanged: false as const, ...stat, width: null, height: null, spoofed: true, preview: null };
      }
      const signal = either(context.signal, context.lifecycle.signal);
      let natural = head ? imageDimensions(head) : null;
      let preview: { base64: string; mime: "image/jpeg"; width: number | null; height: number | null } | null = null;
      if (wantPreview && wantsPreview(file, stat.sizeBytes)) {
        const tools = await detectTools();
        natural ??= await imageSize(real, tools, signal);
        preview = await conversions
          .run(
            () =>
              withScratch(context.experimental_paths.tempDir, "jpg", async (output) => {
                const made = await makeImagePreview(real, output, { maxDim, quality, tools, signal });
                if (!made) return null;
                const cap = isBrowserNativeImage(file) ? Math.min(MAX_PREVIEW_BYTES, Math.max(0, stat.sizeBytes - 1)) : MAX_PREVIEW_BYTES;
                const bytes = await readBounded(output, cap);
                if (!bytes) return null;
                const size = imageDimensions(bytes);
                return { base64: bytes.toString("base64"), mime: "image/jpeg" as const, width: size?.width ?? null, height: size?.height ?? null };
              }),
            { signal, maxQueue: MAX_CONVERSION_QUEUE },
          )
          .catch(() => null);
      }
      return { unchanged: false as const, ...stat, width: natural?.width ?? null, height: natural?.height ?? null, spoofed: false, preview };
    },

    async probeVideo({ path: file, rootDir, knownVersion, wantPoster }, context) {
      const real = await confine(file, rootDir);
      const { fd, stat: rawStat } = await openRegularFile(real);
      const mtimeMs = Math.floor(rawStat.mtimeMs);
      const stat = { version: versionOf(rawStat), sizeBytes: rawStat.size, mtimeMs };
      let head: Uint8Array | null = null;
      let layout: Awaited<ReturnType<typeof inspectFdMp4>> | null = null;
      try {
        if (knownVersion && knownVersion === stat.version) return { unchanged: true as const, ...stat };
        head = await readFdHead(fd, 512).catch((error: unknown) => (isTransientReadError(error) ? null : Promise.reject(error)));
        if (isMp4Family(file)) {
          // Degrade cleanly on macOS dataless/FileProvider EDEADLK (-11) or EAGAIN reads.
          layout = await inspectFdMp4(fd, stat.sizeBytes).catch((error: unknown) => (isTransientReadError(error) ? null : Promise.reject(error)));
        }
      } finally {
        await fd.close().catch(() => undefined);
      }
      if (head && !resolveSafeMime(head, file).ok) {
        return { unchanged: false as const, ...stat, moovAtEnd: null, width: null, height: null, durationSec: null, fps: null, codec: null, spoofed: true, poster: null };
      }
      const tools = await detectTools();
      const signal = either(context.signal, context.lifecycle.signal);
      const probe = tools.ffprobe ? await probeVideo(real, { signal }) : null;
      let poster: { base64: string; mime: "image/jpeg" } | null = null;
      if (wantPoster && tools.ffmpeg) {
        poster = await conversions
          .run(
            () =>
              withScratch(context.experimental_paths.tempDir, "jpg", async (output) => {
                if (!(await extractPoster(real, output, { signal }))) return null;
                const bytes = await readBounded(output, MAX_PREVIEW_BYTES);
                return bytes ? { base64: bytes.toString("base64"), mime: "image/jpeg" as const } : null;
              }),
            { signal, maxQueue: MAX_CONVERSION_QUEUE },
          )
          .catch(() => null);
      }
      return {
        unchanged: false as const,
        ...stat,
        moovAtEnd: layout?.isMp4 ? layout.moovAtEnd : null,
        width: probe?.width ?? null,
        height: probe?.height ?? null,
        durationSec: probe?.durationSec ?? null,
        fps: probe?.fps ?? null,
        codec: probe?.codec ?? null,
        spoofed: false,
        poster,
      };
    },
  },
});
