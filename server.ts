// bb-plugin-media-viewer backend.
//
// - RPCs turn a file BB is opening (or a `::media` directive's file) into an
//   opaque media handle with metadata and per-variant URLs, without waiting
//   on a folder listing or a slow remote machine.
// - GET/HEAD `/media?id=&variant=&v=` streams those variants. It accepts only
//   server-issued handles, never paths, and a versioned URL only ever serves
//   bytes of that version.
// - Remote files are cached on this server (raw copy, preview, poster,
//   faststart remux, sprite, compat transcode) so repeat views and seeks are
//   local disk reads.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { CACHE_MIGRATIONS, MediaCache, Semaphore, type CacheEntry } from "./cache.ts";
import { hostContract, type HostContract } from "./host-contract.ts";
import { extensionOf, imageDimensions, isBrowserNativeImage, isMp4Family, mediaKind, mimeType, VARIANTS, wantsPreview, type MediaKind, type Variant } from "./media.ts";
import { inspectMp4 } from "./mp4.ts";
import { noneMatch, planResponse } from "./range.ts";
import {
  confine,
  detectTools,
  extractPoster,
  imageSize,
  makeImagePreview,
  makeSprite,
  MAX_CONVERSIONS,
  OUTSIDE_ROOT,
  probeVideo,
  remuxFaststart,
  SPRITE_COUNT,
  SPRITE_THUMB_WIDTH,
  transcodeCompat,
  type Tools,
} from "./transcode.ts";

// ---------------------------------------------------------------------------
// RPC contract (the app imports these types)

const sourceSchema = z
  .object({
    kind: z.enum(["host", "thread-storage", "workspace"]),
    threadId: z.string().min(1).nullable(),
    environmentId: z.string().min(1).nullable(),
    projectId: z.string().min(1).nullable(),
    hostId: z.string().min(1).nullable(),
  })
  .strict();
export type MediaSource = z.infer<typeof sourceSchema>;

const targetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("workspace"), environmentId: z.string(), path: z.string() }).strict(),
  z.object({ kind: z.literal("host"), hostId: z.string(), path: z.string() }).strict(),
  z.object({ kind: z.literal("thread-storage"), threadId: z.string(), path: z.string() }).strict(),
]);
export type Target = z.infer<typeof targetSchema>;

const kindSchema = z.enum(["image", "video", "audio"]);
const nullableUrl = z.string().nullable();

const itemSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    kind: kindSchema,
    version: z.string().nullable(),
    sizeBytes: z.number().nullable(),
    width: z.number().nullable(),
    height: z.number().nullable(),
    durationSec: z.number().nullable(),
    fps: z.number().nullable(),
    codec: z.string().nullable(),
    moovAtEnd: z.boolean().nullable(),
    hostLabel: z.string().nullable(),
    isLocalHost: z.boolean(),
    cacheState: z.enum(["hit", "warming", "pass-through"]),
    urls: z
      .object({
        original: z.string(),
        preview: nullableUrl,
        faststart: nullableUrl,
        poster: nullableUrl,
        sprite: nullableUrl,
        compat: nullableUrl,
        /** BB's own file route: the fallback if the plugin route fails. */
        direct: z.string(),
      })
      .strict(),
    previewMaxDim: z.number().nullable(),
    spriteMeta: z.object({ cols: z.number(), count: z.number(), thumbWidth: z.number(), thumbHeight: z.number() }).strict().nullable(),
    /** Work still running that may change this item (metadata, faststart, sprite). */
    pending: z.boolean(),
    target: targetSchema.nullable(),
  })
  .strict();
export type MediaItem = z.infer<typeof itemSchema>;

const siblingSchema = z
  .object({
    /** Null outside the window around the opened file; resolve by `path`. */
    id: z.string().nullable(),
    name: z.string(),
    kind: kindSchema,
    /** Source-relative path to pass back to `resolvePrimary`. */
    path: z.string(),
    target: targetSchema.nullable(),
    previewUrl: nullableUrl,
    originalUrl: nullableUrl,
  })
  .strict();
export type SiblingStub = z.infer<typeof siblingSchema>;

const fileInput = z.object({ source: sourceSchema, path: z.string().min(1).max(4096) }).strict();
const idSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

export const rpcContract = defineRpcContract({
  resolvePrimary: { input: fileInput, output: z.object({ item: itemSchema }).strict() },
  listSiblings: {
    input: fileInput,
    output: z.object({ items: z.array(siblingSchema), index: z.number().int().nonnegative() }).strict(),
  },
  prefetch: { input: z.object({ ids: z.array(idSchema).max(2) }).strict(), output: z.object({ queued: z.number().int() }).strict() },
  status: { input: z.object({ id: idSchema }).strict(), output: z.object({ item: itemSchema }).strict() },
  cacheStats: {
    input: z.object({}).strict(),
    output: z
      .object({ entries: z.number(), bytes: z.number(), hits: z.number(), misses: z.number(), maxBytes: z.number(), backgroundJobs: z.number() })
      .strict(),
  },
  clearCache: { input: z.object({}).strict(), output: z.object({ entries: z.number(), bytes: z.number() }).strict() },
});

// ---------------------------------------------------------------------------
// Path confinement

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A source-relative path with forward slashes and no way out of its root. */
export function relativePath(file: string): string {
  if (CONTROL.test(file)) throw new Error("Path contains control characters.");
  const posix = file.replace(/\\/g, "/");
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) throw new Error(`Expected a relative path, got ${file}`);
  if (posix.split("/").includes("..")) throw new Error(`Path must not contain "..": ${file}`);
  const normal = path.posix.normalize(posix);
  if (normal === "." || normal.startsWith("../") || normal.startsWith("/")) throw new Error(`Path escapes its folder: ${file}`);
  return normal;
}

export function absolutePath(file: string): string {
  if (CONTROL.test(file)) throw new Error("Path contains control characters.");
  if (!path.posix.isAbsolute(file)) throw new Error(`Expected an absolute path, got ${file}`);
  if (file.split("/").includes("..")) throw new Error(`Path must not contain "..": ${file}`);
  return path.posix.normalize(file);
}

const encodeSegments = (file: string) => file.split("/").filter(Boolean).map(encodeURIComponent).join("/");

type Location = {
  /** Machine holding the file, when known. */
  hostId: string | null;
  /** Folder that holds the file on `hostId`, when siblings can be listed. */
  folder: string | null;
  /** Workspace or storage root the file must stay inside (symlinks resolved), or null for host paths. */
  root: string | null;
  /** Everything needed to address one file name in the same folder. */
  sibling: (name: string) => { upstreamUrl: string; target: Target | null; absPath: string | null; path: string };
};

// ---------------------------------------------------------------------------
// Media handles

type Handle = {
  id: string;
  /** Stable identity of the underlying file: `${hostId}:${absPath}` or BB's URL. */
  identity: string;
  name: string;
  kind: MediaKind;
  hostId: string | null;
  absPath: string | null;
  root: string | null;
  upstreamUrl: string;
  target: Target | null;
  isLocal: boolean;
  /** The file resolved outside its root: refuse everything. */
  blocked: boolean;
  version: string | null;
  sizeBytes: number | null;
  verifiedAt: number;
  /** The in-flight refresh, shared by every caller that needs fresh metadata. */
  refreshing: Promise<void> | null;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fps: number | null;
  codec: string | null;
  moovAtEnd: boolean | null;
  /** Version whose ffprobe metadata is loaded (or loading). */
  probedVersion: string | null;
};

const MAX_HANDLES = 4096;
const SIBLING_WINDOW = 120;
const FRESH_TTL_MS = 2_000;
const DIRECTORY_TTL_MS = 5_000;
const HOST_CALL_TIMEOUT_MS = 6_000;
/** How long resolvePrimary waits for a remote machine before answering with what it has. */
const REMOTE_BUDGET_MS: Record<MediaKind, number> = { image: 700, video: 300, audio: 300 };
const LOCAL_FASTSTART_WAIT_MS = 400;
const LOCAL_FASTSTART_MAX_BYTES = 50 * 1024 * 1024;
const PROBE_WAIT_MS = 400;
const INGEST_IDLE_MS = 30_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const VERSION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

const versionOf = (stat: { mtimeMs: number; size: number }) => `${Math.floor(stat.mtimeMs)}-${stat.size}`;
const etagOf = (version: string, variant: Variant) => `"${variant === "original" ? "" : `${variant}-`}${version}"`;

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" },
  });
}

/** The URL's version is gone: the app re-resolves and gets the current one. */
const changed = () => plain(410, "This file changed since it was opened.");

/** Resolve within `ms`, or resolve null and let the work keep running. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)))]).finally(() => clearTimeout(timer));
}

/**
 * A byte range of an already-open file as a web stream. Pull-driven with
 * large chunks (Readable.toWeb is ~10x slower); the descriptor closes when the
 * stream ends or the client goes away.
 */
function fileStream(handle: fsp.FileHandle, range: { start: number; end: number }, signal: AbortSignal): ReadableStream<Uint8Array> {
  const CHUNK = 256 * 1024;
  const stream = handle.createReadStream({ start: range.start, end: range.end, highWaterMark: CHUNK, autoClose: true });
  const abort = () => stream.destroy();
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        stream.on("data", (chunk) => {
          const bytes = chunk as Buffer;
          controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          if ((controller.desiredSize ?? 1) <= 0) stream.pause();
        });
        stream.once("end", () => controller.close());
        stream.once("error", (error) => controller.error(error));
        stream.once("close", () => signal.removeEventListener("abort", abort));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      },
      pull() {
        stream.resume();
      },
      cancel() {
        stream.destroy();
      },
    },
    { highWaterMark: 4 * CHUNK, size: (chunk) => chunk.byteLength },
  );
}

/** Pass bytes through, failing on a stall or on more bytes than expected. */
function guard(expected: number, onStall: () => void): Transform {
  let seen = 0;
  let timer = setTimeout(onStall, INGEST_IDLE_MS);
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      clearTimeout(timer);
      timer = setTimeout(onStall, INGEST_IDLE_MS);
      seen += chunk.length;
      callback(seen > expected ? new Error(`more than the expected ${expected} bytes`) : null, chunk);
    },
    flush(callback) {
      clearTimeout(timer);
      callback();
    },
    destroy(error, callback) {
      clearTimeout(timer);
      callback(error);
    },
  });
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    cacheMaxMb: {
      type: "number",
      label: "Cache size (MB)",
      description: "Disk space for cached previews, posters and copies of files from other machines.",
      default: 1024,
      experimental_schema: z.number().int().min(64).max(16384),
    },
    cacheTtlHours: {
      type: "number",
      label: "Cache lifetime (hours)",
      description: "Cached files not viewed for this long are deleted.",
      default: 72,
      experimental_schema: z.number().int().min(1).max(720),
    },
    maxIngestMb: {
      type: "number",
      label: "Largest video to cache (MB)",
      description: "Videos on other machines up to this size are copied to this server so seeking is instant.",
      default: 150,
      experimental_schema: z.number().int().min(10).max(2048),
    },
    previewMaxDim: {
      type: "number",
      label: "Preview size (px)",
      description: "Longest side of the fast first image. Zooming in loads the full-resolution original.",
      default: 1920,
      experimental_schema: z.number().int().min(640).max(4096),
    },
    previewQuality: {
      type: "number",
      label: "Preview quality",
      description: "JPEG quality of image previews, from 50 to 95.",
      default: 82,
      experimental_schema: z.number().int().min(50).max(95),
    },
    hostWorkerEnabled: {
      type: "boolean",
      label: "Prepare previews on the file's machine",
      description: "Make image previews and video posters where the file lives, so less data crosses between machines.",
      default: true,
    },
  });
  let config = await settings.get();
  settings.onChange((next) => {
    config = next;
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, CACHE_MIGRATIONS);
  const cacheDir = path.join(bb.storage.experimental_directory(), "cache");
  const cache = new MediaCache({
    db,
    dir: cacheDir,
    maxBytes: () => config.cacheMaxMb * 1024 * 1024,
    ttlMs: () => config.cacheTtlHours * 3600 * 1000,
  });
  const scratchDir = path.join(bb.storage.experimental_directory(), "scratch");
  /** Raw copies, faststart remuxes and sprites: never more than two at once. */
  const background = new Semaphore(2);
  /** Previews and posters, on this server or requested from a host worker. */
  const conversions = new Semaphore(MAX_CONVERSIONS);
  const compatQueue = new Semaphore(1);
  const disposed = new AbortController();
  bb.onDispose(() => disposed.abort());

  const host = bb.hosts.experimental_client({ contract: hostContract });
  let toolsPromise: Promise<Tools> | null = null;
  const tools = () => (toolsPromise ??= detectTools());

  let primaryHost: Promise<string | null> | null = null;
  const primaryHostId = () =>
    (primaryHost ??= bb.sdk.system.config().then(
      (system) => system.primaryHostId,
      (error: unknown) => {
        primaryHost = null;
        throw error;
      },
    ));

  const hostLabels = new Map<string, string>();
  async function hostLabel(hostId: string | null): Promise<string | null> {
    if (!hostId) return null;
    if (!hostLabels.size) {
      try {
        for (const entry of await bb.sdk.hosts.list()) hostLabels.set(entry.id, entry.name);
      } catch {
        // Labels are cosmetic.
      }
    }
    return hostLabels.get(hostId) ?? null;
  }

  // -- Locations -------------------------------------------------------------

  async function threadEnvironment(threadId: string) {
    const thread = await bb.sdk.threads.get({ threadId, include: "environment" });
    const environment = "environment" in thread ? thread.environment : null;
    if (!environment) throw new Error("This thread has no environment.");
    return environment;
  }

  async function locate(source: MediaSource, file: string): Promise<Location> {
    if (source.kind === "thread-storage") {
      if (!source.threadId) throw new Error("A thread-storage file needs its thread.");
      const threadId = source.threadId;
      const relative = relativePath(file);
      const storage = await bb.sdk.threads.storageLocation({ threadId });
      const dir = path.posix.dirname(relative);
      const folder = path.posix.join(storage.storageRootPath, dir);
      return {
        hostId: storage.hostId,
        folder,
        root: storage.storageRootPath,
        sibling: (name) => {
          const next = dir === "." ? name : `${dir}/${name}`;
          return {
            upstreamUrl: `/api/v1/threads/${encodeURIComponent(threadId)}/thread-storage/files/${encodeSegments(next)}`,
            target: { kind: "thread-storage", threadId, path: next },
            absPath: path.posix.join(folder, name),
            path: next,
          };
        },
      };
    }
    if (source.kind === "workspace") {
      const relative = relativePath(file);
      const dir = path.posix.dirname(relative);
      const join = (name: string) => (dir === "." ? name : `${dir}/${name}`);
      let environmentId = source.environmentId;
      if (!environmentId && !source.projectId && source.threadId) environmentId = (await threadEnvironment(source.threadId)).id;
      if (environmentId) {
        const environment = await bb.sdk.environments.get({ environmentId });
        const id = environmentId;
        const folder = environment.path ? path.posix.join(environment.path, dir) : null;
        return {
          hostId: environment.hostId,
          folder,
          root: environment.path ?? null,
          sibling: (name) => ({
            upstreamUrl: `/api/v1/environments/${encodeURIComponent(id)}/files/${encodeSegments(join(name))}`,
            target: { kind: "workspace", environmentId: id, path: join(name) },
            absPath: folder ? path.posix.join(folder, name) : null,
            path: join(name),
          }),
        };
      }
      if (!source.projectId) throw new Error("A workspace file needs its environment or project.");
      const base = source.hostId
        ? `/api/v1/projects/${encodeURIComponent(source.projectId)}/hosts/${encodeURIComponent(source.hostId)}/files/`
        : `/api/v1/projects/${encodeURIComponent(source.projectId)}/files/`;
      return {
        hostId: source.hostId,
        folder: null,
        root: null,
        sibling: (name) => ({ upstreamUrl: base + encodeSegments(join(name)), target: null, absPath: null, path: join(name) }),
      };
    }
    const absolute = absolutePath(file);
    let hostId = source.hostId;
    if (!hostId && source.environmentId) hostId = (await bb.sdk.environments.get({ environmentId: source.environmentId })).hostId;
    if (!hostId && source.threadId) hostId = (await bb.sdk.threads.storageLocation({ threadId: source.threadId })).hostId;
    if (!hostId) hostId = await primaryHostId();
    if (!hostId) throw new Error("Could not tell which machine holds this file.");
    const owner = hostId;
    const dir = path.posix.dirname(absolute);
    return {
      hostId: owner,
      folder: dir,
      root: null,
      sibling: (name) => {
        const next = path.posix.join(dir, name);
        return {
          upstreamUrl: `/api/v1/hosts/${encodeURIComponent(owner)}/files/${encodeSegments(next)}`,
          target: { kind: "host", hostId: owner, path: next },
          absPath: next,
          path: next,
        };
      },
    };
  }

  // -- Handle registry (bounded LRU; serving a handle refreshes it) ----------

  const handles = new Map<string, Handle>();
  const byIdentity = new Map<string, string>();

  function getHandle(id: string): Handle | null {
    const handle = handles.get(id);
    if (!handle) return null;
    handles.delete(id);
    handles.set(id, handle);
    return handle;
  }

  function register(location: Location, name: string, kind: MediaKind, primary: string | null): Handle {
    const entry = location.sibling(name);
    const identity = location.hostId && entry.absPath ? `${location.hostId}:${entry.absPath}` : `url:${entry.upstreamUrl}`;
    const existing = byIdentity.get(identity);
    const known = existing ? getHandle(existing) : null;
    if (known) {
      known.target = entry.target;
      return known;
    }
    const handle: Handle = {
      id: randomBytes(16).toString("base64url"),
      identity,
      name,
      kind,
      hostId: location.hostId,
      absPath: entry.absPath,
      root: location.root,
      upstreamUrl: entry.upstreamUrl,
      target: entry.target,
      isLocal: Boolean(entry.absPath && location.hostId && location.hostId === primary),
      blocked: false,
      version: null,
      sizeBytes: null,
      verifiedAt: 0,
      refreshing: null,
      width: null,
      height: null,
      durationSec: null,
      fps: null,
      codec: null,
      moovAtEnd: null,
      probedVersion: null,
    };
    handles.set(handle.id, handle);
    byIdentity.set(identity, handle.id);
    while (handles.size > MAX_HANDLES) {
      const [oldest] = handles.values();
      handles.delete(oldest.id);
      byIdentity.delete(oldest.identity);
    }
    return handle;
  }

  // -- Cache keys and URLs ---------------------------------------------------

  const keyFor = (variant: Variant, handle: Handle) =>
    variant === "preview" ? `preview|${config.previewMaxDim}|${config.previewQuality}|${handle.identity}` : `${variant}|${handle.identity}`;

  const cached = (variant: Variant, handle: Handle): CacheEntry | null =>
    handle.version ? cache.get(keyFor(variant, handle), handle.version) : null;

  const has = (variant: Variant, handle: Handle) => Boolean(handle.version && cache.has(keyFor(variant, handle), handle.version));

  function mediaUrl(handle: Handle, variant: Variant): string {
    const query = new URLSearchParams({ id: handle.id, variant });
    if (handle.version) query.set("v", handle.version);
    return `/api/v1/plugins/${encodeURIComponent(bb.pluginId)}/http/media?${query}`;
  }

  const remoteReady = (handle: Handle) => !handle.isLocal && Boolean(handle.hostId && handle.absPath) && config.hostWorkerEnabled;
  /** Copies must fit both the ingest limit and a share of the cache, or they would flush it. */
  const withinIngestLimit = (handle: Handle) =>
    handle.sizeBytes !== null && handle.sizeBytes <= config.maxIngestMb * 1024 * 1024 && cache.admits(handle.sizeBytes);

  /** The real local path, after checking it has not escaped its root through a symlink. */
  async function confinedLocal(handle: Handle): Promise<string> {
    try {
      return await confine(handle.absPath!, handle.root);
    } catch (error) {
      if (error instanceof Error && error.message === OUTSIDE_ROOT) handle.blocked = true;
      throw error;
    }
  }

  /** A path on this server holding the file's exact bytes, if there is one. */
  async function localSource(handle: Handle): Promise<string | null> {
    if (handle.isLocal) return confinedLocal(handle).catch(() => null);
    return cached("original", handle)?.path ?? null;
  }
  const hasLocalSource = (handle: Handle) => handle.isLocal || has("original", handle);

  // -- Host worker calls -----------------------------------------------------

  async function callHost<M extends keyof HostContract & string>(
    method: M,
    input: z.input<HostContract[M]["input"]>,
    handle: Handle,
  ): Promise<z.output<HostContract[M]["output"]> | null> {
    try {
      return (await host.call(method, input, {
        hostId: handle.hostId!,
        timeoutMs: HOST_CALL_TIMEOUT_MS,
        signal: AbortSignal.any([AbortSignal.timeout(HOST_CALL_TIMEOUT_MS), disposed.signal]),
      })) as z.output<HostContract[M]["output"]>;
    } catch (error) {
      if (String(error).includes(OUTSIDE_ROOT)) handle.blocked = true;
      bb.log.debug(`host worker ${method} on ${handle.hostId} failed, falling back: ${String(error)}`);
      return null;
    }
  }

  function applyStat(handle: Handle, stat: { version: string; sizeBytes: number }) {
    if (handle.version !== stat.version) {
      handle.width = handle.height = handle.durationSec = handle.fps = null;
      handle.codec = null;
      handle.moovAtEnd = null;
      handle.probedVersion = null;
    }
    handle.version = stat.version;
    handle.sizeBytes = stat.sizeBytes;
    handle.verifiedAt = Date.now();
  }

  async function storeBase64(variant: Variant, handle: Handle, data: { base64: string; mime: string } | null) {
    if (!data || !handle.version) return;
    await cache
      .putBuffer(keyFor(variant, handle), { mime: data.mime, version: handle.version, extension: "jpg" }, Buffer.from(data.base64, "base64"))
      .catch((error: unknown) => bb.log.warn(`could not cache ${variant}: ${String(error)}`));
  }

  // -- Metadata refresh ------------------------------------------------------

  const probes = new Map<string, Promise<void>>();

  /** ffprobe + moov check for a local copy, once per version. */
  function probeLocal(handle: Handle, file: string): Promise<void> {
    const version = handle.version;
    if (!version) return Promise.resolve();
    const key = `${handle.identity}|${version}`;
    if (handle.probedVersion === version) return probes.get(key) ?? Promise.resolve();
    handle.probedVersion = version;
    const work = (async () => {
      if (isMp4Family(handle.name) && handle.sizeBytes !== null) {
        const fd = await fsp.open(file, "r");
        try {
          const layout = await inspectMp4(async (offset, length) => {
            const buffer = Buffer.alloc(length);
            const { bytesRead } = await fd.read(buffer, 0, length, offset);
            return buffer.subarray(0, bytesRead);
          }, handle.sizeBytes);
          if (layout.isMp4 && handle.version === version) handle.moovAtEnd = layout.moovAtEnd;
        } finally {
          await fd.close();
        }
      }
      if ((await tools()).ffprobe) {
        const probe = await probeVideo(file, { signal: disposed.signal });
        if (probe && handle.version === version) {
          handle.width ??= probe.width;
          handle.height ??= probe.height;
          handle.durationSec ??= probe.durationSec;
          handle.fps ??= probe.fps;
          handle.codec ??= probe.codec;
        }
      }
    })()
      .catch((error: unknown) => bb.log.debug(`probe failed for ${handle.name}: ${String(error)}`))
      .finally(() => setTimeout(() => probes.delete(key), 60_000).unref?.());
    probes.set(key, work);
    return work;
  }

  /**
   * Bring a handle's version and metadata up to date. Concurrent callers share
   * one run, so a preview or poster request joins the refresh resolvePrimary
   * started instead of asking the remote machine again.
   */
  function refresh(handle: Handle, options: { force?: boolean } = {}): Promise<void> {
    if (handle.refreshing) return handle.refreshing;
    if (!options.force && handle.version && Date.now() - handle.verifiedAt < FRESH_TTL_MS) return Promise.resolve();
    const run = (handle.isLocal && handle.absPath ? refreshLocal(handle) : refreshRemote(handle)).finally(() => {
      handle.refreshing = null;
    });
    handle.refreshing = run;
    return run;
  }

  async function refreshLocal(handle: Handle): Promise<void> {
    const real = await confinedLocal(handle).catch((error: unknown) => {
      throw new Error(handle.blocked ? `${handle.name} links outside its folder.` : `${handle.name} was not found. It may have been moved or deleted.`, { cause: error });
    });
    const stat = await fsp.stat(real);
    if (!stat.isFile()) throw new Error(`${handle.name} is not a file.`);
    applyStat(handle, { version: versionOf(stat), sizeBytes: stat.size });
    if (handle.kind === "image" && handle.width === null) {
      const fd = await fsp.open(real, "r");
      let size: { width: number; height: number } | null;
      try {
        const buffer = Buffer.alloc(64 * 1024);
        const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
        size = imageDimensions(buffer.subarray(0, bytesRead));
      } finally {
        await fd.close();
      }
      size ??= await imageSize(real, await tools(), disposed.signal);
      handle.width = size?.width ?? null;
      handle.height = size?.height ?? null;
    }
    if (handle.kind === "video") await within(probeLocal(handle, real), PROBE_WAIT_MS);
  }

  /** One host-worker round trip that also carries a new preview or poster when ours is stale. */
  async function refreshRemote(handle: Handle): Promise<void> {
    if (!remoteReady(handle)) return;
    const base = { path: handle.absPath!, rootDir: handle.root };
    if (handle.kind === "video") {
      const posterVersion = cache.peekVersion(keyFor("poster", handle));
      const knownVersion = handle.width !== null ? handle.version : null;
      const result = await callHost("probeVideo", { ...base, knownVersion, wantPoster: !posterVersion || posterVersion !== handle.version }, handle);
      if (!result) return;
      applyStat(handle, result);
      if (result.unchanged) return;
      Object.assign(handle, {
        width: result.width,
        height: result.height,
        durationSec: result.durationSec,
        fps: result.fps,
        codec: result.codec,
        moovAtEnd: result.moovAtEnd,
        probedVersion: result.version,
      });
      await storeBase64("poster", handle, result.poster);
      return;
    }
    const previewVersion = cache.peekVersion(keyFor("preview", handle));
    const knownVersion = handle.kind === "audio" || handle.width !== null ? handle.version : null;
    const result = await callHost(
      "inspectAndPreview",
      {
        ...base,
        knownVersion,
        maxDim: config.previewMaxDim,
        quality: config.previewQuality,
        wantPreview: handle.kind === "image" && (!previewVersion || previewVersion !== handle.version || knownVersion === null),
      },
      handle,
    );
    if (!result) return;
    applyStat(handle, result);
    if (result.unchanged) return;
    handle.width = result.width ?? result.preview?.width ?? null;
    handle.height = result.height ?? result.preview?.height ?? null;
    await storeBase64("preview", handle, result.preview);
  }

  // -- Artifacts -------------------------------------------------------------

  /**
   * Copy a remote file's exact bytes into the raw cache (deduped, background).
   * The copy is published only if it still matches the version it started from.
   */
  function ingest(handle: Handle): Promise<CacheEntry | null> {
    const version = handle.version;
    const expected = handle.sizeBytes;
    if (handle.isLocal || !version || expected === null || !withinIngestLimit(handle)) return Promise.resolve(null);
    const hit = cached("original", handle);
    if (hit) return Promise.resolve(hit);
    const key = keyFor("original", handle);
    return cache
      .dedupe(`ingest|${key}|${version}`, () =>
        background.run(async () => {
          const stalled = new AbortController();
          const signal = AbortSignal.any([disposed.signal, stalled.signal]);
          const response = await fetch(new URL(handle.upstreamUrl, bb.server.loopbackBaseUrl), { signal });
          if (!response.ok || !response.body) throw new Error(`upstream answered ${response.status}`);
          const length = Number(response.headers.get("content-length") ?? expected);
          if (length !== expected) throw new Error(`upstream has ${length} bytes, expected ${expected}`);
          return cache.put(key, { mime: mimeType(handle.name), version, extension: extensionOf(handle.name) || "bin" }, async (temp) => {
            await pipeline(
              Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
              guard(expected, () => stalled.abort(new Error("upstream stalled"))),
              fs.createWriteStream(temp, { mode: 0o600 }),
              { signal },
            );
            const { size } = await fsp.stat(temp);
            if (size !== expected) throw new Error(`size mismatch: expected ${expected}, got ${size}`);
            // The file may have been rewritten while it streamed: confirm the version still holds.
            if (remoteReady(handle)) {
              const check = await callHost("inspectAndPreview", { path: handle.absPath!, rootDir: handle.root, knownVersion: version, maxDim: 640, quality: 50, wantPreview: false }, handle);
              if (check && !check.unchanged) throw new Error("the file changed while it was copied");
            }
          });
        }),
      )
      .then((entry) => {
        afterLocalCopy(handle);
        return entry;
      })
      .catch((error: unknown) => {
        if (!disposed.signal.aborted) bb.log.warn(`could not cache ${handle.name}: ${String(error)}`);
        return null;
      });
  }

  /** Work that needs the bytes on this server: probe, faststart remux, sprite. */
  async function afterLocalCopy(handle: Handle): Promise<void> {
    if (handle.kind !== "video") return;
    const file = await localSource(handle);
    if (!file) return;
    await probeLocal(handle, file);
    if (handle.moovAtEnd) void faststart(handle, { background: true });
    void sprite(handle);
  }

  function generate(
    variant: Variant,
    handle: Handle,
    options: { extension: string; mime: string; queue: Semaphore },
    make: (input: string, output: string) => Promise<boolean>,
  ): Promise<CacheEntry | null> {
    const version = handle.version;
    if (!version) return Promise.resolve(null);
    const hit = cached(variant, handle);
    if (hit) return Promise.resolve(hit);
    const key = keyFor(variant, handle);
    const task = async () => {
      const input = await localSource(handle);
      if (!input) return null;
      return cache.put(key, { mime: options.mime, version, extension: options.extension }, async (temp) => {
        // Tools pick output formats from extensions; write a named file, then move it to the temp path.
        await fsp.mkdir(scratchDir, { recursive: true });
        const scratch = path.join(scratchDir, `${randomBytes(8).toString("hex")}.${options.extension}`);
        try {
          if (!(await make(input, scratch))) throw new Error(`${variant} generation failed`);
          await fsp.rename(scratch, temp);
        } finally {
          await fsp.rm(scratch, { force: true });
        }
      });
    };
    return cache
      .dedupe(`${variant}|${key}|${version}`, () => options.queue.run(task))
      .catch((error: unknown) => {
        bb.log.debug(`${variant} for ${handle.name} unavailable: ${String(error)}`);
        return null;
      });
  }

  async function preview(handle: Handle): Promise<CacheEntry | null> {
    await refresh(handle).catch(() => undefined);
    if (!wantsPreview(handle.name, handle.sizeBytes)) return null;
    const hit = cached("preview", handle);
    if (hit) return hit;
    if (hasLocalSource(handle)) {
      const available = await tools();
      const entry = await generate("preview", handle, { extension: "jpg", mime: "image/jpeg", queue: conversions }, async (input, output) =>
        Boolean(await makeImagePreview(input, output, { maxDim: config.previewMaxDim, quality: config.previewQuality, tools: available, signal: disposed.signal })),
      );
      // A preview no smaller than a PNG is pointless; HEIC and TIFF need it to show at all.
      if (entry && isBrowserNativeImage(handle.name) && handle.sizeBytes !== null && entry.size >= handle.sizeBytes) return null;
      return entry;
    }
    if (remoteReady(handle) && handle.version) {
      const result = await conversions.run(() =>
        callHost(
          "inspectAndPreview",
          { path: handle.absPath!, rootDir: handle.root, knownVersion: null, maxDim: config.previewMaxDim, quality: config.previewQuality, wantPreview: true },
          handle,
        ),
      );
      if (result && !result.unchanged) {
        applyStat(handle, result);
        handle.width = result.width;
        handle.height = result.height;
        await storeBase64("preview", handle, result.preview);
      }
      return cached("preview", handle);
    }
    return null;
  }

  async function poster(handle: Handle): Promise<CacheEntry | null> {
    await refresh(handle).catch(() => undefined);
    const hit = cached("poster", handle);
    if (hit) return hit;
    if (hasLocalSource(handle) && (await tools()).ffmpeg) {
      return generate("poster", handle, { extension: "jpg", mime: "image/jpeg", queue: conversions }, (input, output) =>
        extractPoster(input, output, { signal: disposed.signal }),
      );
    }
    if (remoteReady(handle)) {
      const result = await conversions.run(() =>
        callHost("probeVideo", { path: handle.absPath!, rootDir: handle.root, knownVersion: null, wantPoster: true }, handle),
      );
      if (result && !result.unchanged) {
        applyStat(handle, result);
        await storeBase64("poster", handle, result.poster);
      }
      return cached("poster", handle);
    }
    return null;
  }

  async function faststart(handle: Handle, options: { background: boolean }): Promise<CacheEntry | null> {
    if (handle.moovAtEnd !== true || !isMp4Family(handle.name) || !(await tools()).ffmpeg) return null;
    return generate("faststart", handle, { extension: "mp4", mime: "video/mp4", queue: options.background ? background : conversions }, (input, output) =>
      remuxFaststart(input, output, { signal: disposed.signal }),
    );
  }

  function spriteMeta(handle: Handle) {
    if (!handle.width || !handle.height) return null;
    const thumbHeight = Math.max(2, Math.round((SPRITE_THUMB_WIDTH * handle.height) / handle.width / 2) * 2);
    return { cols: SPRITE_COUNT, count: SPRITE_COUNT, thumbWidth: SPRITE_THUMB_WIDTH, thumbHeight };
  }

  async function sprite(handle: Handle): Promise<CacheEntry | null> {
    const { durationSec, width, height } = handle;
    if (!durationSec || !width || !height || !(await tools()).ffmpeg) return null;
    return generate("sprite", handle, { extension: "jpg", mime: "image/jpeg", queue: background }, async (input, output) =>
      Boolean(await makeSprite(input, output, { durationSec, width, height, signal: disposed.signal })),
    );
  }

  /** Whether a compat transcode can actually run: ffmpeg plus the bytes here, or a copy that fits. */
  async function canCompat(handle: Handle): Promise<boolean> {
    if (handle.kind !== "video" || !(await tools()).ffmpeg) return false;
    return hasLocalSource(handle) || (!handle.isLocal && Boolean(handle.version) && withinIngestLimit(handle));
  }

  async function compat(handle: Handle): Promise<CacheEntry | null> {
    await refresh(handle).catch(() => undefined);
    if (!(await canCompat(handle))) return null;
    if (!hasLocalSource(handle)) await ingest(handle);
    return generate("compat", handle, { extension: "mp4", mime: "video/mp4", queue: compatQueue }, (input, output) =>
      transcodeCompat(input, output, { signal: disposed.signal }),
    );
  }

  // -- Items -----------------------------------------------------------------

  async function buildItem(handle: Handle): Promise<MediaItem> {
    const available = await tools();
    const rawHit = !handle.isLocal && has("original", handle);
    const previewHit = has("preview", handle);
    const fastHit = has("faststart", handle);
    const spriteHit = has("sprite", handle);
    const canConvertHere = available.sips || available.ffmpeg || available.magick;
    const hasPreview =
      handle.kind === "image" && wantsPreview(handle.name, handle.sizeBytes) && (previewHit || (hasLocalSource(handle) && canConvertHere) || remoteReady(handle));
    const hasPoster = handle.kind === "video" && (has("poster", handle) || (hasLocalSource(handle) && available.ffmpeg) || remoteReady(handle));
    const warming = cache.isInFlight(`ingest|${keyFor("original", handle)}|${handle.version}`);
    const pending =
      Boolean(handle.refreshing) ||
      (handle.kind === "video" && available.ffmpeg && ((handle.moovAtEnd === true && !fastHit) || !spriteHit) && (hasLocalSource(handle) || warming));
    return {
      id: handle.id,
      name: handle.name,
      kind: handle.kind,
      version: handle.version,
      sizeBytes: handle.sizeBytes,
      width: handle.width,
      height: handle.height,
      durationSec: handle.durationSec,
      fps: handle.fps,
      codec: handle.codec,
      moovAtEnd: handle.moovAtEnd,
      hostLabel: await hostLabel(handle.hostId),
      isLocalHost: handle.isLocal,
      cacheState: handle.isLocal || rawHit || previewHit ? "hit" : warming ? "warming" : "pass-through",
      urls: {
        original: mediaUrl(handle, "original"),
        preview: hasPreview ? mediaUrl(handle, "preview") : null,
        faststart: fastHit ? mediaUrl(handle, "faststart") : null,
        poster: hasPoster ? mediaUrl(handle, "poster") : null,
        sprite: spriteHit ? mediaUrl(handle, "sprite") : null,
        compat: (await canCompat(handle)) ? mediaUrl(handle, "compat") : null,
        direct: handle.upstreamUrl,
      },
      previewMaxDim: hasPreview ? config.previewMaxDim : null,
      spriteMeta: spriteHit ? spriteMeta(handle) : null,
      pending,
      target: handle.target,
    };
  }

  // -- Directory listings ----------------------------------------------------

  const listings = new Map<string, { at: number; names: Promise<string[]> }>();
  function listFolder(hostId: string, folder: string): Promise<string[]> {
    const key = `${hostId}:${folder}`;
    const hit = listings.get(key);
    if (hit && Date.now() - hit.at < DIRECTORY_TTL_MS) return hit.names;
    const names = bb.sdk.hosts
      .directory({ hostId, path: folder })
      .then((listing) => listing.entries.filter((entry) => entry.kind === "file" && mediaKind(entry.name)).map((entry) => entry.name));
    names.catch(() => listings.delete(key));
    listings.set(key, { at: Date.now(), names });
    if (listings.size > 256) listings.delete(listings.keys().next().value!);
    return names;
  }

  function fileName(file: string): { name: string; kind: MediaKind } {
    const name = path.posix.basename(file.replace(/\\/g, "/"));
    const kind = mediaKind(name);
    if (!kind) throw new Error(`Not an image, video or audio file: ${name}`);
    return { name, kind };
  }

  /** Background work once metadata is known: faststart and sprites locally, a raw copy for remote video. */
  async function warm(handle: Handle): Promise<void> {
    if (handle.kind !== "video") return;
    if (handle.isLocal) {
      if (handle.moovAtEnd && withinIngestLimit(handle)) await faststart(handle, { background: false });
      await afterLocalCopy(handle);
    } else if (has("original", handle)) {
      await afterLocalCopy(handle);
    } else if (handle.version && withinIngestLimit(handle)) {
      void ingest(handle);
    }
  }

  // -- RPC -------------------------------------------------------------------

  bb.rpc.register(rpcContract, {
    async resolvePrimary({ source, path: file }) {
      const { name, kind } = fileName(file);
      const location = await locate(source, file);
      const handle = register(location, name, kind, await primaryHostId().catch(() => null));
      const refreshed = refresh(handle);
      if (handle.isLocal) {
        await refreshed;
      } else {
        // A slow remote machine must not hold up a playable URL; the rest arrives via `status`.
        await within(refreshed.catch((error: unknown) => bb.log.debug(`refresh failed: ${String(error)}`)), REMOTE_BUDGET_MS[kind]);
      }
      if (handle.blocked) throw new Error(`${name} links outside its folder.`);
      const warmed = refreshed.then(() => warm(handle)).catch((error: unknown) => bb.log.debug(`warm-up failed: ${String(error)}`));
      if (handle.isLocal && handle.kind === "video" && handle.sizeBytes !== null && handle.sizeBytes <= LOCAL_FASTSTART_MAX_BYTES) {
        await within(warmed, LOCAL_FASTSTART_WAIT_MS);
      }
      return { item: await buildItem(handle) };
    },

    async listSiblings({ source, path: file }) {
      const { name } = fileName(file);
      const location = await locate(source, file);
      const primary = await primaryHostId().catch(() => null);
      let names: string[] = [];
      if (location.hostId && location.folder) {
        try {
          names = [...(await listFolder(location.hostId, location.folder))];
        } catch (error) {
          bb.log.warn(`could not list media folder: ${String(error)}`);
        }
      }
      if (!names.includes(name)) names.push(name);
      names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const index = names.indexOf(name);
      // Only a window around the opened file gets handles, so a huge folder
      // never pushes the file being watched out of the registry.
      const items = names.map((entry, position) => {
        const kind = mediaKind(entry)!;
        const sibling = location.sibling(entry);
        const stub = { id: null, name: entry, kind, path: sibling.path, target: sibling.target, previewUrl: null, originalUrl: null };
        if (Math.abs(position - index) > SIBLING_WINDOW) return stub;
        const handle = register(location, entry, kind, primary);
        return {
          ...stub,
          id: handle.id,
          previewUrl: kind === "image" ? mediaUrl(handle, "preview") : kind === "video" ? mediaUrl(handle, "poster") : null,
          originalUrl: mediaUrl(handle, "original"),
        };
      });
      // Re-touch the opened file last so it is the most recently used.
      register(location, name, mediaKind(name)!, primary);
      return { items, index };
    },

    async prefetch({ ids }) {
      let queued = 0;
      for (const id of ids) {
        const handle = getHandle(id);
        if (!handle) continue;
        queued += 1;
        void background
          .run(async () => {
            await refresh(handle);
            if (handle.kind === "image") await preview(handle);
            if (handle.kind === "video") {
              await poster(handle);
              if (!handle.isLocal) void ingest(handle);
            }
          })
          .catch((error: unknown) => bb.log.debug(`prefetch failed: ${String(error)}`));
      }
      return { queued };
    },

    async status({ id }) {
      const handle = getHandle(id);
      if (!handle) throw new Error("This media link expired. Open the file again.");
      return { item: await buildItem(handle) };
    },

    async cacheStats() {
      return { ...cache.stats(), backgroundJobs: background.pending + conversions.pending + compatQueue.pending };
    },

    async clearCache() {
      return cache.clear();
    },
  });

  // -- HTTP ------------------------------------------------------------------

  /**
   * Serve a file pinned by an open descriptor: headers and bytes come from
   * the same inode even if the path is replaced or evicted meanwhile. Returns
   * null when the file cannot be opened. A URL whose `v` names a different
   * version than the one on disk gets 410 instead of mixed bytes.
   */
  async function servePinned(
    request: Request,
    file: string,
    args: { variant: Variant; v: string; contentType: string; version?: string; onStat?: (version: string, size: number) => void },
  ): Promise<Response | null> {
    const fd = await fsp.open(file, "r").catch(() => null);
    if (!fd) return null;
    let streaming = false;
    try {
      const stat = await fd.stat();
      const version = args.version ?? versionOf(stat);
      args.onStat?.(version, stat.size);
      if (args.v && args.v !== version) return changed();
      const plan = planResponse({
        method: request.method,
        headers: request.headers,
        size: stat.size,
        etag: etagOf(version, args.variant),
        contentType: args.contentType,
        immutable: Boolean(args.v),
      });
      if (!plan.range) return new Response(null, { status: plan.status, headers: plan.headers });
      streaming = true;
      return new Response(fileStream(fd, plan.range, request.signal), { status: plan.status, headers: plan.headers });
    } finally {
      if (!streaming) await fd.close();
    }
  }

  const serveEntry = async (request: Request, entry: CacheEntry, variant: Variant, v: string, contentType = entry.mime) =>
    (await servePinned(request, entry.path, { variant, v, contentType, version: entry.version })) ?? plain(404, "Not available.");

  /** Stream BB's own file route for a remote file not cached yet. */
  async function proxy(request: Request, handle: Handle, v: string): Promise<Response> {
    if (v && handle.version && v !== handle.version) return changed();
    const etag = handle.version ? etagOf(handle.version, "original") : null;
    if (etag && noneMatch(request.headers.get("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers: { ETag: etag, "X-Content-Type-Options": "nosniff" } });
    }
    const headers = new Headers();
    // If-Range is ours to judge: our ETag is not BB's.
    const ifRange = request.headers.get("if-range");
    const range = request.headers.get("range");
    if (range && (!ifRange || ifRange.trim() === etag)) headers.set("range", range);
    for (const name of ["cookie", "authorization"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    let upstream: Response;
    try {
      upstream = await fetch(new URL(handle.upstreamUrl, bb.server.loopbackBaseUrl), { method: request.method === "HEAD" ? "HEAD" : "GET", headers, signal: request.signal, redirect: "manual" });
    } catch (error) {
      return plain(502, `Could not reach the file: ${String(error)}`);
    }
    if (![200, 206, 416].includes(upstream.status)) {
      await upstream.body?.cancel();
      return plain(upstream.status === 404 ? 404 : 502, `The file could not be read (${upstream.status}).`);
    }
    // The upstream representation must be the version this URL names.
    const total = upstream.status === 206 ? Number(/\/(\d+)$/.exec(upstream.headers.get("content-range") ?? "")?.[1]) : upstream.status === 200 ? Number(upstream.headers.get("content-length")) : NaN;
    if (handle.sizeBytes !== null && Number.isFinite(total) && total !== handle.sizeBytes) {
      await upstream.body?.cancel();
      handle.verifiedAt = 0;
      return changed();
    }
    const out = new Headers({ "X-Content-Type-Options": "nosniff", "Accept-Ranges": "bytes", "Content-Type": mimeType(handle.name) });
    for (const name of ["content-length", "content-range", "last-modified"]) {
      const value = upstream.headers.get(name);
      if (value) out.set(name, value);
    }
    if (etag) out.set("ETag", etag);
    out.set("Cache-Control", etag && v ? "private, max-age=31536000, immutable" : "private, max-age=60");
    if (mimeType(handle.name) === "image/svg+xml") out.set("Content-Security-Policy", "sandbox");
    return new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers: out });
  }

  async function serveOriginal(request: Request, handle: Handle, v: string): Promise<Response> {
    const contentType = mimeType(handle.name);
    if (handle.isLocal && handle.absPath) {
      const real = await confinedLocal(handle).catch(() => null);
      if (handle.blocked) return plain(403, "This file links outside its folder.");
      const response = real
        ? await servePinned(request, real, {
            variant: "original",
            v,
            contentType,
            onStat: (version, sizeBytes) => version !== handle.version && applyStat(handle, { version, sizeBytes }),
          })
        : null;
      return response ?? plain(404, "The file is gone.");
    }
    const raw = cached("original", handle);
    if (raw) {
      const response = await servePinned(request, raw.path, { variant: "original", v, contentType, version: raw.version });
      if (response) return response;
    }
    if (handle.version && withinIngestLimit(handle)) void ingest(handle);
    return proxy(request, handle, v);
  }

  function redirectToOriginal(handle: Handle, base: URL): Response {
    const target = new URL(mediaUrl(handle, "original"), base);
    return new Response(null, {
      status: 307,
      headers: { Location: target.pathname + target.search, "Cache-Control": "private, max-age=60", "X-Content-Type-Options": "nosniff" },
    });
  }

  async function serveMedia(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const id = url.searchParams.get("id") ?? "";
    const variant = url.searchParams.get("variant") ?? "original";
    const v = url.searchParams.get("v") ?? "";
    if (!ID_PATTERN.test(id)) return plain(400, "Bad media id.");
    if (!(VARIANTS as readonly string[]).includes(variant)) return plain(400, "Bad variant.");
    if (v && !VERSION_PATTERN.test(v)) return plain(400, "Bad version.");
    const handle = getHandle(id);
    if (!handle) return plain(404, "This media link expired.");
    if (handle.blocked) return plain(403, "This file links outside its folder.");
    // A versioned URL whose derived file is already on disk needs no freshness
    // check: cache files are immutable per version, so skip the host round trip.
    if (v && variant !== "original") {
      const key = keyFor(variant as Variant, handle);
      const entry = cache.peekVersion(key) === v ? cache.get(key, v) : null;
      if (entry) return serveEntry(request, entry, variant as Variant, v);
    }
    switch (variant as Variant) {
      case "original":
        return serveOriginal(request, handle, v);
      case "preview": {
        const entry = handle.kind === "image" ? await preview(handle) : null;
        if (handle.blocked) return plain(403, "This file links outside its folder.");
        // No preview (small, vector, animated, or no tools): the original is the preview.
        return entry ? serveEntry(request, entry, "preview", v) : redirectToOriginal(handle, url);
      }
      case "poster": {
        const entry = handle.kind === "video" ? await poster(handle) : null;
        return entry ? serveEntry(request, entry, "poster", v) : plain(404, "No poster for this file.");
      }
      case "faststart": {
        await refresh(handle).catch(() => undefined);
        const entry = cached("faststart", handle) ?? (handle.isLocal ? await faststart(handle, { background: false }) : null);
        // Never redirect: a media element keeps re-requesting this URL, and
        // its byte offsets must not switch layouts mid-playback.
        return entry ? serveEntry(request, entry, "faststart", v) : plain(404, "Not remuxed yet.");
      }
      case "sprite": {
        const entry = cached("sprite", handle);
        return entry ? serveEntry(request, entry, "sprite", v) : plain(404, "No sprite yet.");
      }
      case "compat": {
        const entry = await compat(handle);
        return entry ? serveEntry(request, entry, "compat", v) : plain(404, "This video cannot be converted here.");
      }
    }
  }

  const route = async (c: { req: { raw: Request } }) => {
    try {
      return await serveMedia(c.req.raw);
    } catch (error) {
      bb.log.warn(`media request failed: ${String(error)}`);
      return plain(500, "Media request failed.");
    }
  };
  bb.http.route("GET", "/media", route, { auth: "local" });
  bb.http.route("HEAD", "/media", route, { auth: "local" });

  // -- Maintenance -----------------------------------------------------------

  bb.background.service("cache-maintenance", {
    async start(signal) {
      void tools();
      await fsp.rm(scratchDir, { recursive: true, force: true });
      await cache.recover().catch((error: unknown) => bb.log.warn(`cache recovery failed: ${String(error)}`));
      while (!signal.aborted) {
        cache.evict();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 10 * 60 * 1000);
          signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
        });
      }
    },
  });
}
