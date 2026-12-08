// bb-plugin-media-viewer backend.
//
// - RPCs turn a file BB is opening (or a `::media` directive's file) into an
//   opaque media handle with metadata and per-variant URLs, bounded under 1s
//   without waiting on a folder listing or a slow/disconnected remote machine.
// - GET/HEAD `/media?id=&variant=&v=` streams those variants using only
//   server-issued handles, verifies magic bytes against MIME spoofing, and
//   pins versioned URLs to exact versions.
// - Remote files and derived variants live in a bounded SQLite-indexed LRU disk cache.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { CACHE_MIGRATIONS, MediaCache, QueueBusyError, Semaphore, type CacheEntry } from "./cache.ts";
import { hostContract, MAX_PREVIEW_BASE64_CHARS, MAX_PREVIEW_BYTES, type HostContract } from "./host-contract.ts";
import { extensionOf, imageDimensions, isBrowserNativeImage, isMp4Family, mediaKind, mimeType, needsConversion, VARIANTS, wantsPreview, type MediaKind, type Variant } from "./media.ts";
import { ifRangeMatches, noneMatch, planResponse } from "./range.ts";
import { fetchWithHeaderTimeout, fileStream, guardStream, HostHealth, isLinkDownError, parseContentLength, peekStreamHead, plain, raceBudget, setBounded, TIMED_OUT, TtlCache, withTimeout } from "./resilience.ts";
import { rpcContract, type MediaItem, type MediaSource, type SiblingStub, type Target } from "./rpc-contract.ts";
import { absolutePath, assertLoopbackUrl, confine, inspectFdMp4, isDangerousPayload, isMissingError, isSafeFileName, isSafePreviewMime, isTransientReadError, openRegularFile, OUTSIDE_ROOT, readFdHead, relativePath, resolveSafeMime, safeDerivedMime, SNIFF_BYTES, SVG_SNIFF_BYTES, VERSION_PATTERN, versionOf } from "./security.ts";
import { detectTools, extractPoster, imageSize, makeImagePreview, makeSprite, MAX_CONVERSIONS, probeVideo, remuxFaststart, SPRITE_COUNT, SPRITE_THUMB_WIDTH, transcodeCompat, type Tools } from "./transcode.ts";

export { absolutePath, relativePath, rpcContract, type MediaItem, type MediaSource, type SiblingStub, type Target };

// ---------------------------------------------------------------------------
// Types & budgets

type Location = {
  hostId: string | null;
  folder: string | null;
  root: string | null;
  sibling: (name: string) => { upstreamUrl: string; target: Target | null; absPath: string | null; path: string };
};

type Handle = {
  id: string;
  identity: string;
  name: string;
  kind: MediaKind;
  hostId: string | null;
  absPath: string | null;
  root: string | null;
  upstreamUrl: string;
  target: Target | null;
  isLocal: boolean;
  blocked: boolean;
  spoofed: boolean;
  missingUntil: number;
  version: string | null;
  sizeBytes: number | null;
  verifiedAt: number;
  refreshing: Promise<void> | null;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fps: number | null;
  codec: string | null;
  moovAtEnd: boolean | null;
  probedVersion: string | null;
  failedVariants: Set<Variant>;
  previewAttemptedVersion: string | null;
  posterAttemptedVersion: string | null;
};

const MAX_HANDLES = 4096;
const MAX_LISTINGS = 256;
const MAX_LOCATIONS = 512;
const MAX_CONVERSION_QUEUE = 24;
const MAX_BACKGROUND_QUEUE = 32;
const SIBLING_WINDOW = 120;
const FRESH_TTL_MS = 2_000;
const MISSING_TTL_MS = 5_000;
const DIRECTORY_TTL_MS = 10_000;
const DIRECTORY_FAIL_TTL_MS = 8_000;
const LOCATION_TTL_MS = 60_000;
const HOST_LABELS_TTL_MS = 60_000;
const HOST_COOLDOWN_MS = 15_000;
const WORKER_FAIL_THRESHOLD = 3;
const INGEST_FAIL_TTL_MS = 30_000;
const SDK_CALL_TIMEOUT_MS = 900;
const DIRECTORY_TIMEOUT_MS = 850;
const HOST_CALL_TIMEOUT_MS = 4_000;
const REMOTE_BUDGET_MS: Record<MediaKind, number> = { image: 650, video: 300, audio: 300 };
const IMAGE_SIZE_WAIT_MS = 300;
const PROBE_WAIT_MS = 300;
const LOCAL_FASTSTART_WAIT_MS = 350;
const LOCAL_FASTSTART_MAX_BYTES = 50 * 1024 * 1024;
const VARIANT_WAIT_MS = 850;
const PROXY_HEADER_TIMEOUT_MS = 4_000;
const INGEST_HEADER_TIMEOUT_MS = 5_000;
const INGEST_IDLE_MS = 15_000;
const INGEST_TOTAL_TIMEOUT_MS = 120_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const BUSY = Symbol("BUSY");
type VariantResult = CacheEntry | typeof BUSY | null;
const isAbortError = (error: unknown) => (error as { name?: unknown } | null)?.name === "AbortError";

const encodeSegments = (file: string) => file.split("/").filter(Boolean).map(encodeURIComponent).join("/");
const etagOf = (version: string, variant: Variant) => `"${variant === "original" ? "" : `${variant}-`}${version}"`;
const changed = () => plain(410, "This file changed since it was opened.");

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
  const cache = new MediaCache({
    db,
    dir: path.join(bb.storage.experimental_directory(), "cache"),
    maxBytes: () => config.cacheMaxMb * 1024 * 1024,
    ttlMs: () => config.cacheTtlHours * 3600 * 1000,
  });
  const scratchDir = path.join(bb.storage.experimental_directory(), "scratch");
  const background = new Semaphore(2);
  const conversions = new Semaphore(MAX_CONVERSIONS);
  const compatQueue = new Semaphore(1);
  const health = new HostHealth(HOST_COOLDOWN_MS, WORKER_FAIL_THRESHOLD);
  const disposed = new AbortController();
  bb.onDispose(() => {
    disposed.abort();
    cache.flush();
  });

  const host = bb.hosts.experimental_client({ contract: hostContract });
  let toolsPromise: Promise<Tools> | null = null;
  const tools = () => (toolsPromise ??= detectTools());

  let primaryHost: Promise<string | null> | null = null;
  const primaryHostId = () =>
    (primaryHost ??= withTimeout(bb.sdk.system.config(), SDK_CALL_TIMEOUT_MS, "system.config").then(
      (system) => system.primaryHostId,
      (error: unknown) => {
        primaryHost = null;
        throw error;
      },
    ));

  const hostLabels = new Map<string, string>();
  let hostLabelsAt = 0;
  let hostLabelsInFlight: Promise<void> | null = null;
  async function hostLabel(hostId: string | null): Promise<string | null> {
    if (!hostId) return null;
    if (!hostLabels.size || (!hostLabels.has(hostId) && Date.now() - hostLabelsAt > HOST_LABELS_TTL_MS)) {
      hostLabelsInFlight ??= withTimeout(bb.sdk.hosts.list(), SDK_CALL_TIMEOUT_MS, "hosts.list")
        .then((entries) => {
          hostLabels.clear();
          for (const entry of entries) hostLabels.set(entry.id, entry.name);
          hostLabelsAt = Date.now();
        })
        .catch(() => undefined)
        .finally(() => {
          hostLabelsInFlight = null;
        });
      await hostLabelsInFlight;
    }
    return hostLabels.get(hostId) ?? null;
  }

  // -- Locations (bounded TTL cache over SDK metadata calls) -----------------

  const storageCache = new TtlCache<{ hostId: string; storageRootPath: string }>(LOCATION_TTL_MS, MAX_LOCATIONS, SDK_CALL_TIMEOUT_MS);
  const envCache = new TtlCache<{ id: string; hostId: string; path: string | null }>(LOCATION_TTL_MS, MAX_LOCATIONS, SDK_CALL_TIMEOUT_MS);
  const threadEnvCache = new TtlCache<string>(LOCATION_TTL_MS, MAX_LOCATIONS, SDK_CALL_TIMEOUT_MS);

  const storageLocation = (threadId: string) => storageCache.get(threadId, "threads.storageLocation", () => bb.sdk.threads.storageLocation({ threadId }));
  const environmentInfo = (environmentId: string) =>
    envCache.get(environmentId, "environments.get", async () => {
      const env = await bb.sdk.environments.get({ environmentId });
      return { id: environmentId, hostId: env.hostId, path: env.path ?? null };
    });
  const threadEnvironmentId = (threadId: string) =>
    threadEnvCache.get(threadId, "threads.get", async () => {
      const thread = await bb.sdk.threads.get({ threadId, include: "environment" });
      const environment = "environment" in thread ? thread.environment : null;
      if (!environment) throw new Error("This thread has no environment.");
      return environment.id;
    });

  async function locate(source: MediaSource, file: string): Promise<Location> {
    if (source.kind === "thread-storage") {
      if (!source.threadId) throw new Error("A thread-storage file needs its thread.");
      const threadId = source.threadId;
      const relative = relativePath(file);
      const storage = await storageLocation(threadId);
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
      if (!environmentId && !source.projectId && source.threadId) environmentId = await threadEnvironmentId(source.threadId);
      if (environmentId) {
        const environment = await environmentInfo(environmentId);
        const folder = environment.path ? path.posix.join(environment.path, dir) : null;
        return {
          hostId: environment.hostId,
          folder,
          root: environment.path,
          sibling: (name) => ({
            upstreamUrl: `/api/v1/environments/${encodeURIComponent(environment.id)}/files/${encodeSegments(join(name))}`,
            target: { kind: "workspace", environmentId: environment.id, path: join(name) },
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
    if (!hostId && source.environmentId) hostId = (await environmentInfo(source.environmentId)).hostId;
    if (!hostId && source.threadId) hostId = (await storageLocation(source.threadId)).hostId;
    hostId ??= await primaryHostId();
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

  // -- Handle registry (bounded LRU, isolated by confinement root) -----------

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
    const identity = location.hostId && entry.absPath ? `${location.hostId}|${location.root ?? "*"}|${entry.absPath}` : `url:${entry.upstreamUrl}`;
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
      spoofed: false,
      missingUntil: 0,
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
      failedVariants: new Set(),
      previewAttemptedVersion: null,
      posterAttemptedVersion: null,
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

  // -- Cache keys, state & host worker calls ---------------------------------

  const keyFor = (variant: Variant, handle: Handle) =>
    variant === "preview" ? `preview|${config.previewMaxDim}|${config.previewQuality}|${handle.identity}` : `${variant}|${handle.identity}`;
  const cached = (variant: Variant, handle: Handle): CacheEntry | null => (handle.version ? cache.get(keyFor(variant, handle), handle.version) : null);
  const has = (variant: Variant, handle: Handle) => Boolean(handle.version && cache.has(keyFor(variant, handle), handle.version));
  const isMissing = (handle: Handle) => handle.missingUntil > Date.now();
  const remoteReady = (handle: Handle) => !handle.isLocal && Boolean(handle.hostId && handle.absPath) && config.hostWorkerEnabled && !health.isWorkerOpen(handle.hostId);
  const withinIngestLimit = (handle: Handle) => handle.sizeBytes !== null && handle.sizeBytes <= config.maxIngestMb * 1024 * 1024 && cache.admits(handle.sizeBytes);
  const hasLocalSource = (handle: Handle) => handle.isLocal || has("original", handle);

  function mediaUrl(handle: Handle, variant: Variant): string {
    const query = new URLSearchParams({ id: handle.id, variant });
    if (handle.version) query.set("v", handle.version);
    return `/api/v1/plugins/${encodeURIComponent(bb.pluginId)}/http/media?${query}`;
  }

  async function confinedLocal(handle: Handle): Promise<string> {
    try {
      return await confine(handle.absPath!, handle.root);
    } catch (error) {
      if (error instanceof Error && error.message === OUTSIDE_ROOT) handle.blocked = true;
      throw error;
    }
  }

  const localSource = async (handle: Handle): Promise<string | null> =>
    handle.isLocal ? confinedLocal(handle).catch(() => null) : (cached("original", handle)?.path ?? null);

  async function callHost<M extends keyof HostContract & string>(
    method: M,
    input: z.input<HostContract[M]["input"]>,
    handle: Handle,
  ): Promise<z.output<HostContract[M]["output"]> | null> {
    if (health.isWorkerOpen(handle.hostId)) return null;
    const startedAt = Date.now();
    try {
      const result = (await host.call(method, input, {
        hostId: handle.hostId!,
        timeoutMs: HOST_CALL_TIMEOUT_MS,
        signal: AbortSignal.any([AbortSignal.timeout(HOST_CALL_TIMEOUT_MS), disposed.signal]),
      })) as z.output<HostContract[M]["output"]>;
      health.markWorkerSuccess(handle.hostId);
      handle.missingUntil = 0;
      return result;
    } catch (error) {
      if (String(error).includes(OUTSIDE_ROOT)) handle.blocked = true;
      else if (isMissingError(error)) handle.missingUntil = Date.now() + MISSING_TTL_MS;
      else if (!disposed.signal.aborted) health.markWorkerFailure(handle.hostId, error, startedAt);
      bb.log.debug(`host worker ${method} on ${handle.hostId} failed, falling back: ${String(error)}`);
      return null;
    }
  }

  function applyStat(handle: Handle, stat: { version: string; sizeBytes: number }) {
    if (handle.version !== stat.version) {
      handle.width = handle.height = handle.durationSec = handle.fps = null;
      handle.codec = handle.moovAtEnd = handle.probedVersion = null;
      handle.spoofed = false;
      handle.failedVariants.clear();
      handle.previewAttemptedVersion = handle.posterAttemptedVersion = null;
    }
    handle.missingUntil = 0;
    handle.version = stat.version;
    handle.sizeBytes = stat.sizeBytes;
    handle.verifiedAt = Date.now();
  }

  async function storeBase64(variant: "preview" | "poster", handle: Handle, data: { base64: string; mime: string } | null) {
    if (!data || !handle.version) return;
    if (!isSafePreviewMime(data.mime) || data.base64.length > MAX_PREVIEW_BASE64_CHARS) {
      bb.log.warn(`rejected unsafe or oversized ${variant} payload for ${handle.name}`);
      return;
    }
    const bytes = Buffer.from(data.base64, "base64");
    if (bytes.length === 0 || bytes.length > MAX_PREVIEW_BYTES || isDangerousPayload(bytes)) {
      bb.log.warn(`rejected invalid ${variant} payload for ${handle.name}`);
      return;
    }
    const extension = data.mime === "image/png" ? "png" : data.mime === "image/webp" ? "webp" : "jpg";
    await cache
      .putBuffer(keyFor(variant, handle), { mime: data.mime, version: handle.version, extension }, bytes)
      .catch((error: unknown) => bb.log.warn(`could not cache ${variant}: ${String(error)}`));
  }

  // -- Metadata refresh ------------------------------------------------------

  const probes = new Map<string, Promise<void>>();

  function probeLocal(handle: Handle, file: string): Promise<void> {
    const version = handle.version;
    if (!version || handle.spoofed) return Promise.resolve();
    const key = `${handle.identity}|${version}`;
    if (handle.probedVersion === version) return probes.get(key) ?? Promise.resolve();
    handle.probedVersion = version;
    const work = (async () => {
      const { fd, stat } = await openRegularFile(file);
      try {
        if (stat.size > 0) {
          const head = await readFdHead(fd, Math.min(stat.size, SNIFF_BYTES)).catch((error: unknown) =>
            isTransientReadError(error) ? null : Promise.reject(error),
          );
          if (head && !resolveSafeMime(head, handle.name).ok) {
            if (handle.version === version) handle.spoofed = true;
            return;
          }
        }
        if (isMp4Family(handle.name) && handle.sizeBytes !== null) {
          const layout = await inspectFdMp4(fd, handle.sizeBytes).catch((error: unknown) => (isTransientReadError(error) ? null : Promise.reject(error)));
          if (layout?.isMp4 && handle.version === version) handle.moovAtEnd = layout.moovAtEnd;
        }
      } finally {
        await fd.close().catch(() => undefined);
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
      .finally(() => probes.delete(key));
    probes.set(key, work);
    return work;
  }

  function refresh(handle: Handle, options: { force?: boolean } = {}): Promise<void> {
    if (handle.refreshing) return handle.refreshing;
    if (!options.force && handle.version && Date.now() - handle.verifiedAt < FRESH_TTL_MS) return Promise.resolve();
    if (!options.force && !handle.isLocal && isMissing(handle)) return Promise.resolve();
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
    const { fd, stat } = await openRegularFile(real).catch((error: unknown) => {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "ENOTFILE" || code === "ENXIO") throw new Error(`${handle.name} is not a file.`, { cause: error });
      if (code === "ELOOP") {
        handle.blocked = true;
        throw new Error(`${handle.name} links outside its folder.`, { cause: error });
      }
      throw new Error(`${handle.name} was not found. It may have been moved or deleted.`, { cause: error });
    });
    let head: Uint8Array | null = null;
    try {
      applyStat(handle, { version: versionOf(stat), sizeBytes: stat.size });
      head = await readFdHead(fd, handle.kind === "image" ? 64 * 1024 : SNIFF_BYTES).catch((error: unknown) =>
        isTransientReadError(error) ? null : Promise.reject(error),
      );
    } finally {
      await fd.close().catch(() => undefined);
    }
    if (head && !resolveSafeMime(head, handle.name).ok) {
      handle.spoofed = true;
      return;
    }
    if (handle.kind === "image" && handle.width === null) {
      let size = head ? imageDimensions(head) : null;
      if (!size) {
        const probed = await raceBudget(imageSize(real, await tools(), disposed.signal), IMAGE_SIZE_WAIT_MS);
        size = probed === TIMED_OUT ? null : probed;
      }
      handle.width = size?.width ?? null;
      handle.height = size?.height ?? null;
    }
    if (handle.kind === "video") await raceBudget(probeLocal(handle, real), PROBE_WAIT_MS);
  }

  async function refreshRemote(handle: Handle): Promise<void> {
    if (!remoteReady(handle) || isMissing(handle)) return;
    const base = { path: handle.absPath!, rootDir: handle.root };
    if (handle.kind === "video") {
      const posterVersion = cache.peekVersion(keyFor("poster", handle));
      const knownVersion = handle.width !== null ? handle.version : null;
      const wantPoster = !posterVersion || posterVersion !== handle.version;
      const result = await callHost("probeVideo", { ...base, knownVersion, wantPoster }, handle);
      if (!result) return;
      applyStat(handle, result);
      if (result.unchanged) return;
      if (result.spoofed) {
        handle.spoofed = true;
        return;
      }
      Object.assign(handle, {
        width: result.width,
        height: result.height,
        durationSec: result.durationSec,
        fps: result.fps,
        codec: result.codec,
        moovAtEnd: result.moovAtEnd,
        probedVersion: result.version,
      });
      if (wantPoster) {
        handle.posterAttemptedVersion = result.version;
        if (result.poster) await storeBase64("poster", handle, result.poster);
        else handle.failedVariants.add("poster");
      }
      return;
    }
    const previewVersion = cache.peekVersion(keyFor("preview", handle));
    const knownVersion = handle.kind === "audio" || handle.width !== null ? handle.version : null;
    const wantPreview = handle.kind === "image" && (!previewVersion || previewVersion !== handle.version || knownVersion === null);
    const result = await callHost("inspectAndPreview", { ...base, knownVersion, maxDim: config.previewMaxDim, quality: config.previewQuality, wantPreview }, handle);
    if (!result) return;
    applyStat(handle, result);
    if (result.unchanged) return;
    if (result.spoofed) {
      handle.spoofed = true;
      return;
    }
    handle.width = result.width ?? result.preview?.width ?? null;
    handle.height = result.height ?? result.preview?.height ?? null;
    if (wantPreview) {
      handle.previewAttemptedVersion = result.version;
      if (result.preview) await storeBase64("preview", handle, result.preview);
      else handle.failedVariants.add("preview");
    }
  }

  // -- Artifacts -------------------------------------------------------------

  const ingestFailures = new Map<string, number>();

  function ingest(handle: Handle): Promise<CacheEntry | null> {
    const version = handle.version;
    const expected = handle.sizeBytes;
    if (handle.isLocal || handle.spoofed || !version || expected === null || !withinIngestLimit(handle) || health.isLinkDown(handle.hostId) || isMissing(handle)) {
      return Promise.resolve(null);
    }
    const hit = cached("original", handle);
    if (hit) return Promise.resolve(hit);
    const key = keyFor("original", handle);
    const failKey = `${key}|${version}`;
    if ((ingestFailures.get(failKey) ?? 0) > Date.now()) return Promise.resolve(null);
    return cache
      .dedupe(`ingest|${failKey}`, () =>
        background.run(
          async () => {
            const targetUrl = assertLoopbackUrl(handle.upstreamUrl, bb.server.loopbackBaseUrl);
            const startedAt = Date.now();
            const stalled = new AbortController();
            const totalTimer = setTimeout(() => stalled.abort(new Error("ingest exceeded total timeout")), INGEST_TOTAL_TIMEOUT_MS);
            const signal = AbortSignal.any([disposed.signal, stalled.signal]);
            try {
              const response = await fetchWithHeaderTimeout(targetUrl, { redirect: "manual" }, INGEST_HEADER_TIMEOUT_MS, signal);
              if (!response.ok || !response.body) {
                await response.body?.cancel().catch(() => undefined);
                if (response.status === 504) health.markLinkDown(handle.hostId, startedAt);
                throw new Error(`upstream answered ${response.status}`);
              }
              health.markLinkUp(handle.hostId);
              const length = parseContentLength(response.headers.get("content-length")) ?? expected;
              if (length !== expected) {
                await response.body.cancel().catch(() => undefined);
                throw new Error(`upstream has ${length} bytes, expected ${expected}`);
              }
              return await cache.put(key, { mime: mimeType(handle.name), version, extension: extensionOf(handle.name) || "bin" }, async (temp) => {
                await pipeline(
                  Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
                  guardStream(expected, INGEST_IDLE_MS, () => stalled.abort(new Error("upstream stalled"))),
                  fs.createWriteStream(temp, { mode: 0o600 }),
                  { signal },
                );
                const { fd: tempFd, stat: tempStat } = await openRegularFile(temp);
                try {
                  if (tempStat.size !== expected) throw new Error(`size mismatch: expected ${expected}, got ${tempStat.size}`);
                  if (tempStat.size > 0) {
                    const sniffLen = Math.min(tempStat.size, extensionOf(handle.name) === "svg" ? SVG_SNIFF_BYTES : SNIFF_BYTES);
                    const verdict = resolveSafeMime(await readFdHead(tempFd, sniffLen), handle.name);
                    if (!verdict.ok) {
                      if (handle.version === version) handle.spoofed = true;
                      throw new Error(verdict.reason);
                    }
                  }
                } finally {
                  await tempFd.close().catch(() => undefined);
                }
                if (remoteReady(handle)) {
                  const check = await callHost(
                    "inspectAndPreview",
                    { path: handle.absPath!, rootDir: handle.root, knownVersion: version, maxDim: 640, quality: 50, wantPreview: false },
                    handle,
                  );
                  if (check && !check.unchanged) throw new Error("the file changed while it was copied");
                }
              });
            } finally {
              clearTimeout(totalTimer);
            }
          },
          { signal: disposed.signal, maxQueue: MAX_BACKGROUND_QUEUE },
        ),
      )
      .then((entry) => {
        ingestFailures.delete(failKey);
        if (!handle.spoofed) void afterLocalCopy(handle);
        return entry;
      })
      .catch((error: unknown) => {
        if (!disposed.signal.aborted) {
          if (!(error instanceof QueueBusyError)) {
            setBounded(ingestFailures, failKey, Date.now() + INGEST_FAIL_TTL_MS, 256);
          }
          bb.log.warn(`could not cache ${handle.name}: ${String(error)}`);
        }
        return null;
      });
  }

  async function afterLocalCopy(handle: Handle): Promise<void> {
    if (handle.kind !== "video" || handle.spoofed) return;
    const file = await localSource(handle);
    if (!file) return;
    await probeLocal(handle, file);
    if (handle.moovAtEnd && withinIngestLimit(handle)) void faststart(handle, { background: true });
    void sprite(handle);
  }

  function generate(
    variant: Exclude<Variant, "original">,
    handle: Handle,
    options: { extension: string; mime: string; queue: Semaphore; maxQueue: number; validateOutput?: (size: number) => boolean },
    make: (input: string, output: string) => Promise<boolean>,
  ): Promise<VariantResult> {
    const version = handle.version;
    if (!version || handle.spoofed || handle.failedVariants.has(variant)) return Promise.resolve(null);
    const hit = cached(variant, handle);
    if (hit) return Promise.resolve(hit);
    const key = keyFor(variant, handle);
    const task = async (): Promise<CacheEntry | null> => {
      const input = await localSource(handle);
      if (!input) return null;
      return cache.put(key, { mime: options.mime, version, extension: options.extension }, async (temp) => {
        await fsp.mkdir(scratchDir, { recursive: true, mode: 0o700 });
        const scratch = path.join(scratchDir, `${randomBytes(8).toString("hex")}.${options.extension}`);
        try {
          if (!(await make(input, scratch))) throw new Error(`${variant} generation failed`);
          if (options.validateOutput && !options.validateOutput((await fsp.stat(scratch)).size)) {
            throw new Error("oversized preview");
          }
          await fsp.rename(scratch, temp);
        } finally {
          await fsp.rm(scratch, { force: true });
        }
      });
    };
    return cache
      .dedupe(`${variant}|${key}|${version}`, () => options.queue.run(task, { signal: disposed.signal, maxQueue: options.maxQueue }))
      .catch((error: unknown): VariantResult => {
        if (error instanceof QueueBusyError) {
          bb.log.debug(`${variant} queue busy for ${handle.name}`);
          return BUSY;
        }
        if (handle.version === version && !disposed.signal.aborted && !isAbortError(error)) {
          handle.failedVariants.add(variant);
        }
        bb.log.debug(`${variant} for ${handle.name} unavailable: ${String(error)}`);
        return null;
      });
  }

  async function preview(handle: Handle): Promise<VariantResult> {
    await refresh(handle).catch(() => undefined);
    if (handle.spoofed || handle.blocked || isMissing(handle) || handle.failedVariants.has("preview") || !wantsPreview(handle.name, handle.sizeBytes)) {
      return null;
    }
    const hit = cached("preview", handle);
    if (hit) return hit;
    if (hasLocalSource(handle)) {
      const available = await tools();
      const native = isBrowserNativeImage(handle.name);
      return generate(
        "preview",
        handle,
        {
          extension: "jpg",
          mime: "image/jpeg",
          queue: conversions,
          maxQueue: MAX_CONVERSION_QUEUE,
          validateOutput: native && handle.sizeBytes !== null ? (size) => size < handle.sizeBytes! : undefined,
        },
        async (input, output) =>
          Boolean(await makeImagePreview(input, output, { maxDim: config.previewMaxDim, quality: config.previewQuality, tools: available, signal: disposed.signal })),
      );
    }
    if (remoteReady(handle) && handle.version && handle.previewAttemptedVersion !== handle.version) {
      const key = keyFor("preview", handle);
      return cache
        .dedupe(`preview|${key}|${handle.version}`, () =>
          conversions.run(async (): Promise<VariantResult> => {
            const result = await callHost(
              "inspectAndPreview",
              { path: handle.absPath!, rootDir: handle.root, knownVersion: null, maxDim: config.previewMaxDim, quality: config.previewQuality, wantPreview: true },
              handle,
            );
            // Only record attempt/failure when the host answered cleanly — never on transient RPC errors.
            if (!result) return !handle.blocked && !isMissing(handle) ? BUSY : null;
            if (!result.unchanged) {
              applyStat(handle, result);
              if (result.spoofed) {
                handle.spoofed = true;
                return null;
              }
              handle.previewAttemptedVersion = result.version;
              handle.width = result.width;
              handle.height = result.height;
              if (result.preview) await storeBase64("preview", handle, result.preview);
              else handle.failedVariants.add("preview");
            }
            return cached("preview", handle);
          }, { signal: disposed.signal, maxQueue: MAX_CONVERSION_QUEUE }),
        )
        .catch((error: unknown): VariantResult => (error instanceof QueueBusyError ? BUSY : null));
    }
    return null;
  }

  async function poster(handle: Handle): Promise<VariantResult> {
    await refresh(handle).catch(() => undefined);
    if (handle.spoofed || handle.blocked || isMissing(handle) || handle.failedVariants.has("poster")) return null;
    const hit = cached("poster", handle);
    if (hit) return hit;
    if (hasLocalSource(handle) && (await tools()).ffmpeg) {
      return generate("poster", handle, { extension: "jpg", mime: "image/jpeg", queue: conversions, maxQueue: MAX_CONVERSION_QUEUE }, (input, output) =>
        extractPoster(input, output, { signal: disposed.signal }),
      );
    }
    if (remoteReady(handle) && (!handle.version || handle.posterAttemptedVersion !== handle.version)) {
      const key = keyFor("poster", handle);
      return cache
        .dedupe(`poster|${key}|${handle.version ?? "unversioned"}`, () =>
          conversions.run(async (): Promise<VariantResult> => {
            const result = await callHost("probeVideo", { path: handle.absPath!, rootDir: handle.root, knownVersion: null, wantPoster: true }, handle);
            if (!result) return !handle.blocked && !isMissing(handle) ? BUSY : null;
            if (!result.unchanged) {
              applyStat(handle, result);
              if (result.spoofed) {
                handle.spoofed = true;
                return null;
              }
              handle.posterAttemptedVersion = result.version;
              if (result.poster) await storeBase64("poster", handle, result.poster);
              else handle.failedVariants.add("poster");
            }
            return cached("poster", handle);
          }, { signal: disposed.signal, maxQueue: MAX_CONVERSION_QUEUE }),
        )
        .catch((error: unknown): VariantResult => (error instanceof QueueBusyError ? BUSY : null));
    }
    return null;
  }

  async function faststart(handle: Handle, options: { background: boolean }): Promise<VariantResult> {
    if (handle.moovAtEnd !== true || !isMp4Family(handle.name) || !withinIngestLimit(handle) || !(await tools()).ffmpeg) return null;
    return generate(
      "faststart",
      handle,
      { extension: "mp4", mime: "video/mp4", queue: options.background ? background : conversions, maxQueue: MAX_BACKGROUND_QUEUE },
      (input, output) => remuxFaststart(input, output, { signal: disposed.signal }),
    );
  }

  function spriteMeta(handle: Handle) {
    if (!handle.width || !handle.height) return null;
    const thumbHeight = Math.max(2, Math.round((SPRITE_THUMB_WIDTH * handle.height) / handle.width / 2) * 2);
    return { cols: SPRITE_COUNT, count: SPRITE_COUNT, thumbWidth: SPRITE_THUMB_WIDTH, thumbHeight };
  }

  async function sprite(handle: Handle): Promise<VariantResult> {
    const { durationSec, width, height } = handle;
    if (!durationSec || !width || !height || !(await tools()).ffmpeg) {
      if (handle.version && handle.probedVersion === handle.version) handle.failedVariants.add("sprite");
      return null;
    }
    return generate("sprite", handle, { extension: "jpg", mime: "image/jpeg", queue: background, maxQueue: MAX_BACKGROUND_QUEUE }, async (input, output) =>
      Boolean(await makeSprite(input, output, { durationSec, width, height, signal: disposed.signal })),
    );
  }

  async function canCompat(handle: Handle): Promise<boolean> {
    if (handle.kind !== "video" || handle.spoofed || handle.failedVariants.has("compat") || !(await tools()).ffmpeg) return false;
    return hasLocalSource(handle) || (!handle.isLocal && Boolean(handle.version) && withinIngestLimit(handle));
  }

  const isCompatInFlight = (handle: Handle) =>
    Boolean(handle.version && (cache.isInFlight(`compat|${keyFor("compat", handle)}|${handle.version}`) || cache.isInFlight(`ingest|${keyFor("original", handle)}|${handle.version}`)));

  const isNonNativePreviewInFlight = (handle: Handle) =>
    Boolean(handle.kind === "image" && needsConversion(handle.name) && handle.version && cache.isInFlight(`preview|${keyFor("preview", handle)}|${handle.version}`));

  async function compat(handle: Handle): Promise<VariantResult> {
    await refresh(handle).catch(() => undefined);
    if (!(await canCompat(handle))) return null;
    if (!hasLocalSource(handle)) await ingest(handle);
    if (handle.spoofed) return null;
    return generate("compat", handle, { extension: "mp4", mime: "video/mp4", queue: compatQueue, maxQueue: 8 }, (input, output) =>
      transcodeCompat(input, output, { signal: disposed.signal }),
    );
  }

  // -- Items & folder listings -----------------------------------------------

  async function buildItem(handle: Handle): Promise<MediaItem> {
    const available = await tools();
    const rawHit = !handle.isLocal && has("original", handle);
    const previewHit = has("preview", handle);
    const fastHit = has("faststart", handle);
    const spriteHit = has("sprite", handle);
    const canConvertHere = available.sips || available.ffmpeg || available.magick;
    const eligible = !handle.spoofed && (handle.isLocal || !isMissing(handle));
    const hasPreview =
      handle.kind === "image" &&
      eligible &&
      !handle.failedVariants.has("preview") &&
      wantsPreview(handle.name, handle.sizeBytes) &&
      (previewHit || (hasLocalSource(handle) && canConvertHere) || remoteReady(handle));
    const hasPoster =
      handle.kind === "video" &&
      eligible &&
      !handle.failedVariants.has("poster") &&
      (has("poster", handle) || (hasLocalSource(handle) && available.ffmpeg) || remoteReady(handle));
    const warming = Boolean(handle.version && cache.isInFlight(`ingest|${keyFor("original", handle)}|${handle.version}`));
    const fastPending = handle.moovAtEnd === true && !fastHit && !handle.failedVariants.has("faststart") && withinIngestLimit(handle);
    const spritePending = !spriteHit && !handle.failedVariants.has("sprite");
    const pending =
      Boolean(handle.refreshing) ||
      isCompatInFlight(handle) ||
      isNonNativePreviewInFlight(handle) ||
      (handle.kind === "video" && !handle.spoofed && available.ffmpeg && (fastPending || spritePending) && (hasLocalSource(handle) || warming));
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

  const listings = new Map<string, { at: number; failed: boolean; names: Promise<string[]> }>();
  function listFolder(hostId: string, folder: string): Promise<string[]> {
    const key = `${hostId}:${folder}`;
    const hit = listings.get(key);
    if (hit && Date.now() - hit.at < (hit.failed ? DIRECTORY_FAIL_TTL_MS : DIRECTORY_TTL_MS)) return hit.names;
    if (health.isLinkDown(hostId)) return Promise.resolve([]);
    const startedAt = Date.now();
    const names = bb.sdk.hosts
      .directory({ hostId, path: folder })
      .then((listing) => {
        health.markLinkUp(hostId);
        return listing.entries.filter((entry) => entry.kind === "file" && isSafeFileName(entry.name) && mediaKind(entry.name)).map((entry) => entry.name);
      })
      .catch((error: unknown) => {
        if (isLinkDownError(error)) health.markLinkDown(hostId, startedAt);
        // Never overwrite a newer listing that started after this stale call timed out.
        if (listings.get(key)?.names === names) {
          setBounded(listings, key, { at: Date.now(), failed: true, names: Promise.resolve([]) }, MAX_LISTINGS);
        }
        bb.log.warn(`could not list media folder: ${String(error)}`);
        return [] as string[];
      });
    setBounded(listings, key, { at: startedAt, failed: false, names }, MAX_LISTINGS);
    return names;
  }

  function fileName(file: string): { name: string; kind: MediaKind } {
    const name = path.posix.basename(file.replace(/\\/g, "/"));
    const kind = isSafeFileName(name) ? mediaKind(name) : null;
    if (!kind) throw new Error(`Not an image, video or audio file: ${name}`);
    return { name, kind };
  }

  async function warm(handle: Handle): Promise<void> {
    if (handle.kind !== "video" || handle.spoofed) return;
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
      if (handle.isLocal) await refreshed;
      else await raceBudget(refreshed.catch((error: unknown) => bb.log.debug(`refresh failed: ${String(error)}`)), REMOTE_BUDGET_MS[kind]);
      if (handle.blocked) throw new Error(`${name} links outside its folder.`);
      const warmed = refreshed.then(() => warm(handle)).catch((error: unknown) => bb.log.debug(`warm-up failed: ${String(error)}`));
      if (handle.isLocal && handle.kind === "video" && !handle.spoofed && handle.sizeBytes !== null && handle.sizeBytes <= LOCAL_FASTSTART_MAX_BYTES) {
        await raceBudget(warmed, LOCAL_FASTSTART_WAIT_MS);
      }
      return { item: await buildItem(handle) };
    },

    async listSiblings({ source, path: file }) {
      const { name } = fileName(file);
      const location = await locate(source, file);
      const primary = await primaryHostId().catch(() => null);
      let names: string[] = [];
      if (location.hostId && location.folder) {
        const listed = await raceBudget(listFolder(location.hostId, location.folder), DIRECTORY_TIMEOUT_MS);
        if (listed === TIMED_OUT) bb.log.debug(`directory listing timed out for ${location.hostId}:${location.folder}`);
        else names = [...listed];
      }
      if (!names.includes(name)) names.push(name);
      names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const index = names.indexOf(name);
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
      register(location, name, mediaKind(name)!, primary);
      return { items, index };
    },

    async prefetch({ ids }) {
      let queued = 0;
      for (const id of ids) {
        const handle = getHandle(id);
        if (!handle || handle.blocked || handle.spoofed || isMissing(handle)) continue;
        queued += 1;
        void background
          .run(
            async () => {
              await refresh(handle);
              if (handle.kind === "image") await preview(handle);
              if (handle.kind === "video") {
                await poster(handle);
                if (!handle.isLocal) void ingest(handle);
              }
            },
            { signal: disposed.signal, maxQueue: MAX_BACKGROUND_QUEUE },
          )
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

  async function servePinned(
    request: Request,
    file: string,
    args: { variant: Variant; v: string; contentType: string; fileName?: string; version?: string; onStat?: (version: string, size: number) => void },
  ): Promise<Response | null> {
    const opened = await openRegularFile(file).catch(() => null);
    if (!opened) return null;
    const { fd, stat } = opened;
    let streaming = false;
    try {
      const version = args.version ?? versionOf(stat);
      args.onStat?.(version, stat.size);
      if (args.v && args.v !== version) return changed();
      let contentType = args.contentType;
      if (args.variant === "original" && args.fileName && stat.size > 0) {
        const sniffLen = Math.min(stat.size, extensionOf(args.fileName) === "svg" ? SVG_SNIFF_BYTES : SNIFF_BYTES);
        const verdict = resolveSafeMime(await readFdHead(fd, sniffLen), args.fileName);
        if (!verdict.ok) return plain(415, verdict.reason);
        contentType = verdict.mime;
      }
      const plan = planResponse({
        method: request.method,
        headers: request.headers,
        size: stat.size,
        etag: etagOf(version, args.variant),
        contentType,
        immutable: Boolean(args.v),
      });
      if (!plan.range) return new Response(null, { status: plan.status, headers: plan.headers });
      const body = fileStream(fd, plan.range, request.signal);
      streaming = true;
      return new Response(body, { status: plan.status, headers: plan.headers });
    } finally {
      if (!streaming) await fd.close().catch(() => undefined);
    }
  }

  const serveEntry = async (request: Request, entry: CacheEntry, variant: Exclude<Variant, "original">, v: string) =>
    (await servePinned(request, entry.path, { variant, v, contentType: safeDerivedMime(variant, entry.mime), version: entry.version })) ??
    plain(404, "Not available.");

  async function proxy(request: Request, handle: Handle, v: string): Promise<Response> {
    if (v && handle.version && v !== handle.version) return changed();
    if (health.isLinkDown(handle.hostId)) return plain(504, "Remote host is temporarily unreachable.");
    const etag = handle.version ? etagOf(handle.version, "original") : null;
    if (etag && noneMatch(request.headers.get("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers: { ETag: etag, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" } });
    }
    const headers = new Headers();
    const ifRange = request.headers.get("if-range");
    const range = request.headers.get("range");
    if (range && (etag ? ifRangeMatches(ifRange, etag) : !ifRange)) headers.set("range", range);
    for (const name of ["cookie", "authorization"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    if (handle.spoofed) return plain(415, "Refused disguised active or executable content.");
    const startedAt = Date.now();
    let upstream: Response;
    try {
      upstream = await fetchWithHeaderTimeout(
        assertLoopbackUrl(handle.upstreamUrl, bb.server.loopbackBaseUrl),
        { method: request.method === "HEAD" ? "HEAD" : "GET", headers, redirect: "manual" },
        PROXY_HEADER_TIMEOUT_MS,
        AbortSignal.any([request.signal, disposed.signal]),
      );
    } catch (error) {
      if (!request.signal.aborted && !disposed.signal.aborted && isLinkDownError(error)) health.markLinkDown(handle.hostId, startedAt);
      bb.log.debug(`proxy fetch failed for ${handle.name}: ${String(error)}`);
      return plain(502, "Could not reach the file.");
    }
    if (![200, 206, 416].includes(upstream.status)) {
      await upstream.body?.cancel().catch(() => undefined);
      if (upstream.status === 504) health.markLinkDown(handle.hostId, startedAt);
      if (upstream.status === 404) handle.missingUntil = Date.now() + MISSING_TTL_MS;
      return plain(upstream.status === 404 ? 404 : upstream.status === 504 ? 504 : 502, `The file could not be read (${upstream.status}).`);
    }
    health.markLinkUp(handle.hostId);
    const total =
      upstream.status === 206
        ? parseContentLength(/\/(\d+)$/.exec(upstream.headers.get("content-range") ?? "")?.[1] ?? null)
        : upstream.status === 200
          ? parseContentLength(upstream.headers.get("content-length"))
          : null;
    if (handle.sizeBytes !== null && total !== null && total !== handle.sizeBytes) {
      await upstream.body?.cancel().catch(() => undefined);
      handle.verifiedAt = 0;
      return changed();
    }
    let contentType = mimeType(handle.name);
    let body: ReadableStream<Uint8Array> | null = request.method === "HEAD" ? null : upstream.body;
    const startsAtZero = upstream.status === 200 || (upstream.status === 206 && /^bytes\s+0-/.test(upstream.headers.get("content-range") ?? ""));
    if (body && startsAtZero) {
      const peek = await peekStreamHead(body, extensionOf(handle.name) === "svg" ? SVG_SNIFF_BYTES : SNIFF_BYTES);
      if (peek.head.byteLength > 0) {
        const verdict = resolveSafeMime(peek.head, handle.name);
        if (!verdict.ok) {
          if (handle.version) handle.spoofed = true;
          await peek.cancel();
          return plain(415, verdict.reason);
        }
        contentType = verdict.mime;
      }
      body = peek.body;
    }
    const out = new Headers({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Accept-Ranges": "bytes", "Content-Type": contentType });
    for (const name of ["content-length", "content-range", "last-modified"]) {
      const value = upstream.headers.get(name);
      if (value) out.set(name, value);
    }
    if (etag) out.set("ETag", etag);
    out.set("Cache-Control", etag && v ? "private, max-age=31536000, immutable" : "private, max-age=60");
    if (contentType === "image/svg+xml") out.set("Content-Security-Policy", "sandbox");
    return new Response(body, { status: upstream.status, headers: out });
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
            fileName: handle.name,
            onStat: (version, sizeBytes) => version !== handle.version && applyStat(handle, { version, sizeBytes }),
          })
        : null;
      return response ?? plain(404, "The file is gone.");
    }
    const raw = cached("original", handle);
    if (raw) {
      const response = await servePinned(request, raw.path, { variant: "original", v, contentType, fileName: handle.name, version: raw.version });
      if (response) return response;
    }
    if (handle.version && withinIngestLimit(handle)) void ingest(handle);
    return proxy(request, handle, v);
  }

  function redirectToOriginal(handle: Handle, base: URL, temporary = false): Response {
    const target = new URL(mediaUrl(handle, "original"), base);
    return new Response(null, {
      status: 307,
      headers: {
        Location: target.pathname + target.search,
        "Cache-Control": temporary ? "no-store" : "private, max-age=60",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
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
    if (v && variant !== "original") {
      if (handle.isLocal && handle.root && !handle.verifiedAt) {
        await confinedLocal(handle).catch(() => null);
        if (handle.blocked) return plain(403, "This file links outside its folder.");
      }
      const key = keyFor(variant as Variant, handle);
      const entry = cache.peekVersion(key) === v ? cache.get(key, v) : null;
      if (entry) return serveEntry(request, entry, variant as Exclude<Variant, "original">, v);
    }
    switch (variant as Variant) {
      case "original":
        return serveOriginal(request, handle, v);
      case "preview": {
        if (handle.kind !== "image") return redirectToOriginal(handle, url);
        const raced = await raceBudget(preview(handle), VARIANT_WAIT_MS);
        if (handle.blocked) return plain(403, "This file links outside its folder.");
        if (handle.spoofed) return plain(415, "Refused disguised active or executable content.");
        if (raced === TIMED_OUT || raced === BUSY) {
          return isBrowserNativeImage(handle.name) ? redirectToOriginal(handle, url, true) : plain(503, "Preview is still being prepared.", { "Retry-After": "1" });
        }
        return raced ? serveEntry(request, raced, "preview", v) : redirectToOriginal(handle, url);
      }
      case "poster": {
        if (handle.kind !== "video") return plain(404, "No poster for this file.");
        const raced = await raceBudget(poster(handle), VARIANT_WAIT_MS);
        if (handle.blocked) return plain(403, "This file links outside its folder.");
        if (handle.spoofed) return plain(415, "Refused disguised active or executable content.");
        if (raced === BUSY) return plain(503, "Poster queue is busy.", { "Retry-After": "1" });
        return raced && raced !== TIMED_OUT ? serveEntry(request, raced, "poster", v) : plain(404, "No poster for this file.");
      }
      case "faststart": {
        await raceBudget(refresh(handle).catch(() => undefined), VARIANT_WAIT_MS);
        if (handle.blocked) return plain(403, "This file links outside its folder.");
        if (handle.spoofed) return plain(415, "Refused disguised active or executable content.");
        const hit = cached("faststart", handle);
        if (hit) return serveEntry(request, hit, "faststart", v);
        const raced = handle.isLocal ? await raceBudget(faststart(handle, { background: false }), VARIANT_WAIT_MS) : null;
        if (raced === BUSY) return plain(503, "Remux queue is busy.", { "Retry-After": "1" });
        return raced && raced !== TIMED_OUT ? serveEntry(request, raced, "faststart", v) : plain(404, "Not remuxed yet.");
      }
      case "sprite": {
        if (handle.spoofed) return plain(415, "Refused disguised active or executable content.");
        const entry = cached("sprite", handle);
        return entry ? serveEntry(request, entry, "sprite", v) : plain(404, "No sprite yet.");
      }
      case "compat": {
        const raced = await raceBudget(compat(handle), VARIANT_WAIT_MS);
        if (handle.blocked) return plain(403, "This file links outside its folder.");
        if (handle.spoofed) return plain(415, "Refused disguised active or executable content.");
        if (raced === TIMED_OUT || raced === BUSY) return plain(503, "Transcoding in progress.", { "Retry-After": "1" });
        return raced ? serveEntry(request, raced, "compat", v) : plain(404, "This video cannot be converted here.");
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
