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
import { inspectMp4 } from "./mp4.ts";
import { confine, detectTools, extractPoster, imageSize, makeImagePreview, MAX_CONVERSIONS, probeVideo } from "./transcode.ts";

const conversions = new Semaphore(MAX_CONVERSIONS);

/** Resolve symlinks, enforce the root, then stat the real file. */
async function statVersion(file: string, rootDir: string | null) {
  const real = await confine(file, rootDir);
  const stat = await fsp.stat(real);
  if (!stat.isFile()) throw new Error(`Not a file: ${file}`);
  const mtimeMs = Math.floor(stat.mtimeMs);
  return { real, stat: { version: `${mtimeMs}-${stat.size}`, sizeBytes: stat.size, mtimeMs } };
}

async function readHead(file: string, length: number): Promise<Uint8Array> {
  const handle = await fsp.open(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function mp4Layout(file: string, size: number) {
  const handle = await fsp.open(file, "r");
  try {
    return await inspectMp4(async (offset, length) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    }, size);
  } finally {
    await handle.close();
  }
}

/** Run `work` with a scratch file path, removing it afterwards. */
async function withScratch<T>(tempDir: string, extension: string, work: (file: string) => Promise<T>): Promise<T> {
  await fsp.mkdir(tempDir, { recursive: true });
  const file = path.join(tempDir, `${randomBytes(8).toString("hex")}.${extension}`);
  try {
    return await work(file);
  } finally {
    await fsp.rm(file, { force: true });
  }
}

/** Abort on either the call's signal or the worker's lifecycle signal. */
const either = (a: AbortSignal, b: AbortSignal) => AbortSignal.any([a, b]);

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async inspectAndPreview({ path: file, rootDir, knownVersion, maxDim, quality, wantPreview }, context) {
      const { real, stat } = await statVersion(file, rootDir);
      if (knownVersion && knownVersion === stat.version) return { unchanged: true as const, ...stat };
      const signal = either(context.signal, context.lifecycle.signal);
      let natural = imageDimensions(await readHead(real, 64 * 1024));
      let preview: { base64: string; mime: string; width: number | null; height: number | null } | null = null;
      if (wantPreview && wantsPreview(file, stat.sizeBytes)) {
        const tools = await detectTools();
        natural ??= await imageSize(real, tools, signal);
        preview = await conversions.run(() =>
          withScratch(context.experimental_paths.tempDir, "jpg", async (output) => {
            const made = await makeImagePreview(real, output, { maxDim, quality, tools, signal });
            if (!made) return null;
            const bytes = await fsp.readFile(output);
            if (bytes.length > MAX_PREVIEW_BYTES) return null;
            // A bigger "preview" of a PNG is pointless, but HEIC and TIFF need one to show at all.
            if (isBrowserNativeImage(file) && bytes.length >= stat.sizeBytes) return null;
            const size = imageDimensions(bytes);
            return { base64: bytes.toString("base64"), mime: "image/jpeg", width: size?.width ?? null, height: size?.height ?? null };
          }),
        );
      }
      return { unchanged: false as const, ...stat, width: natural?.width ?? null, height: natural?.height ?? null, preview };
    },

    async probeVideo({ path: file, rootDir, knownVersion, wantPoster }, context) {
      const { real, stat } = await statVersion(file, rootDir);
      if (knownVersion && knownVersion === stat.version) return { unchanged: true as const, ...stat };
      const layout = isMp4Family(file) ? await mp4Layout(real, stat.sizeBytes) : null;
      const tools = await detectTools();
      const signal = either(context.signal, context.lifecycle.signal);
      const probe = tools.ffprobe ? await probeVideo(real, { signal }) : null;
      let poster: { base64: string; mime: string } | null = null;
      if (wantPoster && tools.ffmpeg) {
        poster = await conversions.run(() =>
          withScratch(context.experimental_paths.tempDir, "jpg", async (output) => {
            if (!(await extractPoster(real, output, { signal }))) return null;
            const bytes = await fsp.readFile(output);
            return bytes.length > MAX_PREVIEW_BYTES ? null : { base64: bytes.toString("base64"), mime: "image/jpeg" };
          }),
        );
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
        poster,
      };
    },
  },
});
