// Data flow for the viewer: two-phase resolution (the file itself first,
// its folder second), stale-result cancellation when stepping quickly,
// folder-level listing coalescing across inline directives, adjacent prefetch,
// background-artifact polling and handle-expiry recovery.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { MediaItem, MediaSource, SiblingStub, rpcContract } from "../server.ts";

export type { MediaItem, MediaSource, SiblingStub };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const absolute = (url: string) => new URL(url, window.location.href).href;

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

const POLL_MS = 2_000;
const POLL_LIMIT = 45;
const PREFETCH_DELAY_MS = 180;
const SIBLING_CACHE_TTL_MS = 5_000;

/** Items resolved during this page's life, so stepping back is instant. */
const itemCache = new Map<string, MediaItem>();
const inFlightResolve = new Map<string, Promise<MediaItem>>();
const siblingCache = new Map<string, { at: number; promise: Promise<SiblingStub[]> }>();

const cacheKey = (source: MediaSource, path: string) => JSON.stringify([source, path]);
const folderOf = (file: string) => {
  const normal = file.replace(/\\/g, "/");
  const slash = normal.lastIndexOf("/");
  return slash < 0 ? "." : slash === 0 ? "/" : normal.slice(0, slash);
};
const folderKey = (source: MediaSource, file: string) => JSON.stringify([source, folderOf(file)]);

function remember(key: string, item: MediaItem) {
  itemCache.delete(key);
  itemCache.set(key, item);
  if (itemCache.size > 200) itemCache.delete(itemCache.keys().next().value!);
}

export type ViewerData = {
  item: MediaItem | null;
  error: string | null;
  siblings: SiblingStub[];
  index: number;
  /** The folder listing has answered (or failed). */
  listed: boolean;
  /** Name of the file being shown, known before it resolves. */
  name: string;
  go: (offset: number) => void;
  goTo: (index: number) => void;
  /** Fetch current server status for this item (used while background compat transcode runs). */
  pollStatus: () => Promise<MediaItem | null>;
  /** Re-resolve after a media URL failed; resolves false if nothing changed. */
  recover: () => Promise<boolean>;
};

export function useViewerData(source: MediaSource | null, initialPath: string, options: { inline?: boolean } = {}): ViewerData {
  const rpc = useRpc<typeof rpcContract>();
  const inline = Boolean(options.inline);
  const sourceKey = JSON.stringify(source);
  // `source` objects are rebuilt every render; key work on their content.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableSource = useMemo(() => source, [sourceKey]);
  const [path, setPath] = useState(initialPath);
  const [item, setItem] = useState<MediaItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [siblings, setSiblings] = useState<SiblingStub[]>([]);
  const [index, setIndex] = useState(0);
  const [listed, setListed] = useState(false);
  const [stepped, setStepped] = useState(false);
  const generation = useRef(0);

  useEffect(() => {
    setPath(initialPath);
    setStepped(false);
  }, [initialPath, sourceKey]);

  // Phase 1: the file itself (deduped across simultaneous viewers for the same file).
  const resolve = useCallback(
    (target: string, resolveOptions: { force?: boolean } = {}) => {
      if (!stableSource) return Promise.resolve(null);
      const run = ++generation.current;
      const key = cacheKey(stableSource, target);
      const known = resolveOptions.force ? null : itemCache.get(key);
      if (known) {
        setItem(known);
        setError(null);
      } else if (!resolveOptions.force) {
        setItem(null);
        setError(null);
      }
      let request = resolveOptions.force ? undefined : inFlightResolve.get(key);
      if (!request) {
        const clear = () => {
          if (inFlightResolve.get(key) === request) inFlightResolve.delete(key);
        };
        request = rpc.call("resolvePrimary", { source: stableSource, path: target }).then(({ item: next }) => next);
        inFlightResolve.set(key, request);
        request.then(clear, clear);
      }
      return request.then(
        (next) => {
          remember(key, next);
          if (run === generation.current) setItem(next);
          return next;
        },
        (reason: unknown) => {
          if (run === generation.current && !known) setError(errorText(reason));
          return null;
        },
      );
    },
    [rpc, stableSource],
  );

  useEffect(() => {
    void resolve(path);
  }, [resolve, path]);

  // Phase 2: the folder, coalesced per folder so multiple inline `::media` directives share one RPC.
  useEffect(() => {
    if (!stableSource) return;
    let live = true;
    setSiblings([]);
    setIndex(0);
    setListed(false);
    const key = folderKey(stableSource, initialPath);
    const cached = siblingCache.get(key);
    let promise = cached && Date.now() - cached.at < SIBLING_CACHE_TTL_MS ? cached.promise : undefined;
    if (!promise) {
      promise = rpc.call("listSiblings", { source: stableSource, path: initialPath }).then((listing) => listing.items);
      siblingCache.delete(key);
      siblingCache.set(key, { at: Date.now(), promise });
      if (siblingCache.size > 100) siblingCache.delete(siblingCache.keys().next().value!);
      promise.catch(() => {
        if (siblingCache.get(key)?.promise === promise) siblingCache.delete(key);
      });
    }
    promise.then(
      (items) => {
        if (!live) return;
        const found = items.findIndex((entry) => entry.path === initialPath);
        setSiblings(items);
        setIndex(found >= 0 ? found : 0);
        setListed(true);
      },
      () => {
        if (live) setListed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [rpc, stableSource, initialPath]);

  const goTo = useCallback(
    (next: number) => {
      if (!siblings.length) return;
      const wrapped = (next + siblings.length) % siblings.length;
      setStepped(true);
      setIndex(wrapped);
      setPath(siblings[wrapped].path);
    },
    [siblings],
  );
  const go = useCallback((offset: number) => goTo(index + offset), [goTo, index]);

  // Warm neighbours once the current file settles. For inline chat directives,
  // wait until the user steps so rendering many directives never storms the server.
  useEffect(() => {
    if (!stableSource || !item || siblings.length < 2 || (inline && !stepped)) return;
    const neighbours = [siblings[(index + 1) % siblings.length], siblings[(index - 1 + siblings.length) % siblings.length]].filter(
      (entry, position, list) => entry && entry.path !== siblings[index]?.path && list.indexOf(entry) === position,
    );
    const timer = setTimeout(() => {
      const ids = neighbours.flatMap((entry) => (entry.id ? [entry.id] : []));
      if (ids.length) void rpc.call("prefetch", { ids }).catch(() => undefined);
      for (const entry of neighbours) {
        const key = cacheKey(stableSource, entry.path);
        if (itemCache.has(key) || inFlightResolve.has(key)) continue;
        const req = rpc.call("resolvePrimary", { source: stableSource, path: entry.path }).then(({ item: next }) => next);
        inFlightResolve.set(key, req);
        const clear = () => {
          if (inFlightResolve.get(key) === req) inFlightResolve.delete(key);
        };
        req.then(
          (next) => {
            clear();
            remember(key, next);
            const warm = next.urls.preview ?? (next.kind === "image" ? next.urls.original : next.urls.poster);
            if (warm) new Image().src = absolute(warm);
          },
          clear,
        );
      }
    }, PREFETCH_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [rpc, stableSource, item?.id, siblings, index, inline, stepped]); // eslint-disable-line react-hooks/exhaustive-deps

  const pollStatus = useCallback(async () => {
    if (!item || !stableSource) return null;
    const id = item.id;
    const key = cacheKey(stableSource, path);
    try {
      const { item: next } = await rpc.call("status", { id });
      remember(key, next);
      setItem((current) => (current?.id === id ? next : current));
      return next;
    } catch {
      return null;
    }
  }, [rpc, stableSource, item, path]);

  // Pick up a sprite, faststart, non-native preview or compat copy that finishes after the first response.
  useEffect(() => {
    if (!item?.pending || !stableSource) return;
    let polls = 0;
    const id = item.id;
    const key = cacheKey(stableSource, path);
    const stopPending = () => {
      clearInterval(timer);
      // Clear local `pending` when polling hits its limit or errors out so waiting viewers never spin forever.
      setItem((current) => (current?.id === id && current.pending ? { ...current, pending: false } : current));
    };
    const timer = setInterval(() => {
      if (++polls > POLL_LIMIT) {
        stopPending();
        return;
      }
      rpc.call("status", { id }).then(
        ({ item: next }) => {
          remember(key, next);
          setItem((current) => (current?.id === id ? next : current));
          if (!next.pending) clearInterval(timer);
        },
        stopPending,
      );
    }, POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [rpc, stableSource, item?.id, item?.pending, path]);

  const recover = useCallback(async () => {
    if (!item || !stableSource) return false;
    const run = generation.current;
    itemCache.delete(cacheKey(stableSource, path));
    const next = run === generation.current ? await resolve(path, { force: true }) : null;
    return Boolean(next && (next.id !== item.id || next.version !== item.version));
  }, [stableSource, item, path, resolve]);

  const name = siblings[index]?.path === path ? siblings[index].name : (item?.name ?? path.split("/").pop() ?? path);
  return { item, error, siblings, index, listed, name, go, goTo, pollStatus, recover };
}

/** Copy pixels to the clipboard as PNG. Pass a promise so Safari keeps the user gesture. */
export async function copyPixels(draw: () => Promise<HTMLCanvasElement>): Promise<void> {
  const blob = draw().then(
    (canvas) =>
      new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("Could not encode the image."))), "image/png")),
  );
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

export function canvasFrom(source: CanvasImageSource, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable.");
  context.drawImage(source, 0, 0, width, height);
  return canvas;
}

export function useLocalFlag(key: string, initial: boolean): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState(() => {
    try {
      const stored = window.localStorage.getItem(key);
      return stored === null ? initial : stored === "1";
    } catch {
      return initial;
    }
  });
  const update = useCallback(
    (next: boolean) => {
      setValue(next);
      try {
        window.localStorage.setItem(key, next ? "1" : "0");
      } catch {
        // Storage is optional.
      }
    },
    [key],
  );
  return [value, update];
}
