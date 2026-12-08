// Data flow for the viewer: two-phase resolution (the file itself first,
// its folder second), stale-result cancellation when stepping quickly,
// adjacent prefetch, background-artifact polling and handle-expiry recovery.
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

/** Items resolved during this page's life, so stepping back is instant. */
const itemCache = new Map<string, MediaItem>();
const cacheKey = (source: MediaSource, path: string) => JSON.stringify([source, path]);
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
  /** Re-resolve after a media URL failed; resolves false if nothing changed. */
  recover: () => Promise<boolean>;
};

export function useViewerData(source: MediaSource | null, initialPath: string): ViewerData {
  const rpc = useRpc<typeof rpcContract>();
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
  const generation = useRef(0);

  useEffect(() => {
    setPath(initialPath);
  }, [initialPath, sourceKey]);

  // Phase 1: the file itself.
  const resolve = useCallback(
    (target: string, options: { force?: boolean } = {}) => {
      if (!stableSource) return Promise.resolve(null);
      const run = ++generation.current;
      const key = cacheKey(stableSource, target);
      const known = options.force ? null : itemCache.get(key);
      if (known) {
        setItem(known);
        setError(null);
      } else if (!options.force) {
        setItem(null);
        setError(null);
      }
      return rpc.call("resolvePrimary", { source: stableSource, path: target }).then(
        ({ item: next }) => {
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

  // Phase 2: the folder, once per opened file. Never blocks the first frame.
  useEffect(() => {
    if (!stableSource) return;
    let live = true;
    setSiblings([]);
    setIndex(0);
    setListed(false);
    rpc.call("listSiblings", { source: stableSource, path: initialPath }).then(
      (listing) => {
        if (!live) return;
        setSiblings(listing.items);
        setIndex(listing.index);
        setListed(true);
      },
      () => live && setListed(true),
    );
    return () => {
      live = false;
    };
  }, [rpc, stableSource, initialPath]);

  const goTo = useCallback(
    (next: number) => {
      if (!siblings.length) return;
      const wrapped = (next + siblings.length) % siblings.length;
      setIndex(wrapped);
      setPath(siblings[wrapped].path);
    },
    [siblings],
  );
  const go = useCallback((offset: number) => goTo(index + offset), [goTo, index]);

  // Warm the neighbours once the current file settles.
  useEffect(() => {
    if (!stableSource || !item || siblings.length < 2) return;
    const neighbours = [siblings[(index + 1) % siblings.length], siblings[(index - 1 + siblings.length) % siblings.length]].filter(
      (entry, position, list) => entry && entry.path !== siblings[index]?.path && list.indexOf(entry) === position,
    );
    const timer = setTimeout(() => {
      void rpc.call("prefetch", { ids: neighbours.flatMap((entry) => (entry.id ? [entry.id] : [])) }).catch(() => undefined);
      for (const entry of neighbours) {
        const key = cacheKey(stableSource, entry.path);
        if (itemCache.has(key)) continue;
        rpc.call("resolvePrimary", { source: stableSource, path: entry.path }).then(({ item: next }) => {
          remember(key, next);
          const warm = next.urls.preview ?? (next.kind === "image" ? next.urls.original : next.urls.poster);
          if (warm) new Image().src = absolute(warm);
        }, () => undefined);
      }
    }, PREFETCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [rpc, stableSource, item?.id, siblings, index]); // eslint-disable-line react-hooks/exhaustive-deps

  // Pick up a sprite or faststart copy that finishes after the first response.
  useEffect(() => {
    if (!item?.pending || !stableSource) return;
    let polls = 0;
    const id = item.id;
    const key = cacheKey(stableSource, path);
    const timer = setInterval(() => {
      if (++polls > POLL_LIMIT) return clearInterval(timer);
      rpc.call("status", { id }).then(({ item: next }) => {
        remember(key, next);
        setItem((current) => (current?.id === id ? next : current));
        if (!next.pending) clearInterval(timer);
      }, () => clearInterval(timer));
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [rpc, stableSource, item?.id, item?.pending, path]);

  const recover = useCallback(async () => {
    if (!item || !stableSource) return false;
    // Re-resolve: mints a new handle after a reload and picks up a new
    // version after a 410. Ignore it if the user has moved on meanwhile.
    const run = generation.current;
    itemCache.delete(cacheKey(stableSource, path));
    const next = run === generation.current ? await resolve(path, { force: true }) : null;
    return Boolean(next && (next.id !== item.id || next.version !== item.version));
  }, [rpc, stableSource, item, path, resolve]);

  const name = siblings[index]?.path === path ? siblings[index].name : (item?.name ?? path.split("/").pop() ?? path);
  return { item, error, siblings, index, listed, name, go, goTo, recover };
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
