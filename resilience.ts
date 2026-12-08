// Bounded timeout helpers, pull-driven Node→Web streams, TTL promise cache and
// per-host circuit breakers separating link health from host-worker health.
import type fsp from "node:fs/promises";
import { Transform } from "node:stream";

export const TIMED_OUT = Symbol("TIMED_OUT");

/** Insert/refresh a key in a Map while keeping its size at or below `limit` (LRU order). */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value!);
}

/** Parse a strictly non-negative integer `Content-Length` header (`null` when absent or empty). */
export function parseContentLength(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Hardened plain-text HTTP response with `nosniff`, `no-referrer` and `no-store`. */
export function plain(status: number, message: string, extra?: Record<string, string>): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
      ...extra,
    },
  });
}

/** Resolve within `ms`, or return `TIMED_OUT` while letting `promise` keep running. */
export function raceBudget<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  const result = await raceBudget(promise, ms);
  if (result === TIMED_OUT) throw new Error(`${label} timed out after ${ms}ms`);
  return result;
}

/** `fetch` with a bounded timeout on response headers only — never aborts healthy slow streaming bodies. */
export async function fetchWithHeaderTimeout(url: URL, init: RequestInit, headerTimeoutMs: number, signal: AbortSignal): Promise<Response> {
  const headerAbort = new AbortController();
  const timer = setTimeout(() => headerAbort.abort(new Error("upstream header timeout")), headerTimeoutMs);
  try {
    return await fetch(url, { ...init, signal: AbortSignal.any([signal, headerAbort.signal]) });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A byte range of an already-open file as a web stream. Pull-driven with
 * 256 KB chunks (`Readable.toWeb` is ~10x slower); guards controller state so
 * concurrent client aborts never throw or leak listeners.
 */
export function fileStream(handle: fsp.FileHandle, range: { start: number; end: number }, signal: AbortSignal): ReadableStream<Uint8Array> {
  const CHUNK = 256 * 1024;
  const stream = handle.createReadStream({ start: range.start, end: range.end, highWaterMark: CHUNK, autoClose: true });
  let closed = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const cleanup = () => signal.removeEventListener("abort", onAbort);
  const stop = () => {
    closed = true;
    cleanup();
    stream.destroy();
  };
  const onAbort = () => {
    if (closed) return;
    stop();
    try {
      streamController?.error(signal.reason ?? new DOMException("Aborted", "AbortError"));
    } catch {
      // Already closed or cancelled.
    }
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        streamController = controller;
        stream.on("data", (chunk) => {
          if (closed) return;
          const bytes = chunk as Buffer;
          try {
            controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
            if ((controller.desiredSize ?? 1) <= 0) stream.pause();
          } catch {
            stop();
          }
        });
        stream.once("end", () => {
          if (closed) return;
          closed = true;
          cleanup();
          try {
            controller.close();
          } catch {
            // Already cancelled.
          }
        });
        stream.once("error", (error) => {
          if (closed) return;
          closed = true;
          cleanup();
          try {
            controller.error(error);
          } catch {
            // Already closed or cancelled.
          }
        });
        stream.once("close", cleanup);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      },
      pull() {
        if (!closed) stream.resume();
      },
      cancel() {
        stop();
      },
    },
    { highWaterMark: 4 * CHUNK, size: (chunk) => chunk.byteLength },
  );
}

/** Read leading chunks from `body` up to `minBytes` for magic-byte sniffing, then stitch them back without buffering the full body. */
export async function peekStreamHead(
  body: ReadableStream<Uint8Array>,
  minBytes: number,
): Promise<{ head: Uint8Array; body: ReadableStream<Uint8Array> | null; cancel: () => Promise<void> }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let collected = 0;
  let done = false;
  while (collected < minBytes) {
    const next = await reader.read();
    if (next.done) {
      done = true;
      break;
    }
    if (next.value && next.value.byteLength > 0) {
      chunks.push(next.value);
      collected += next.value.byteLength;
    }
  }
  const head = chunks.length === 0 ? new Uint8Array(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  const cancel = () => reader.cancel().catch(() => undefined);
  if (chunks.length === 0 && done) return { head, body: null, cancel };
  let index = 0;
  const restored = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
        return;
      }
      if (done) {
        controller.close();
        return;
      }
      const next = await reader.read();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => undefined);
    },
  });
  return { head, body: restored, cancel };
}

/** Pass bytes through, failing on an idle stall or on more bytes than expected. */
export function guardStream(expected: number, idleMs: number, onStall: () => void): Transform {
  let seen = 0;
  let timer = setTimeout(onStall, idleMs);
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      clearTimeout(timer);
      timer = setTimeout(onStall, idleMs);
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

/** Bounded async promise cache with TTL and automatic eviction on rejection. */
export class TtlCache<V> {
  private readonly entries = new Map<string, { at: number; value: Promise<V> }>();
  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly timeoutMs: number,
  ) {}

  get(key: string, label: string, load: () => Promise<V>): Promise<V> {
    const hit = this.entries.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value;
    const value = withTimeout(load(), this.timeoutMs, label);
    value.catch(() => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
    });
    setBounded(this.entries, key, { at: Date.now(), value }, this.maxEntries);
    return value;
  }
}

export const isLinkDownError = (error: unknown) =>
  /Host is not connected|HTTP 504|Timed out waiting for command result|upstream header timeout|ECONNREFUSED/i.test(String(error));

const isStartupTimeoutError = (error: unknown) => /startup timed out/i.test(String(error));

/**
 * Per-host circuit breakers keeping remote link outages (`Host is not connected`, 504)
 * separate from host-worker issues (so a crashed worker still falls back to HTTP proxy).
 * Compares request `startedAt` against `lastUpAt` so stale timeouts never trip a recovered host.
 */
export class HostHealth {
  private readonly linkCooldown = new Map<string, number>();
  private readonly lastLinkUpAt = new Map<string, number>();
  private readonly workerState = new Map<string, { failures: number; openUntil: number }>();
  private readonly lastWorkerUpAt = new Map<string, number>();

  constructor(
    private readonly cooldownMs: number,
    private readonly workerFailThreshold: number,
    private readonly maxHosts = 256,
  ) {}

  isLinkDown(hostId: string | null): boolean {
    if (!hostId) return false;
    const until = this.linkCooldown.get(hostId);
    if (!until) return false;
    if (Date.now() < until) return true;
    this.linkCooldown.delete(hostId);
    return false;
  }

  markLinkDown(hostId: string | null, startedAt = Date.now()): void {
    if (!hostId) return;
    if (startedAt < (this.lastLinkUpAt.get(hostId) ?? 0)) return;
    setBounded(this.linkCooldown, hostId, Date.now() + this.cooldownMs, this.maxHosts);
  }

  markLinkUp(hostId: string | null, at = Date.now()): void {
    if (!hostId) return;
    this.linkCooldown.delete(hostId);
    setBounded(this.lastLinkUpAt, hostId, Math.max(at, this.lastLinkUpAt.get(hostId) ?? 0), this.maxHosts);
  }

  isWorkerOpen(hostId: string | null): boolean {
    if (!hostId) return false;
    if (this.isLinkDown(hostId)) return true;
    const state = this.workerState.get(hostId);
    if (!state || state.openUntil <= 0) return false;
    if (Date.now() < state.openUntil) return true;
    this.workerState.delete(hostId);
    return false;
  }

  markWorkerSuccess(hostId: string | null, at = Date.now()): void {
    if (!hostId) return;
    this.workerState.delete(hostId);
    setBounded(this.lastWorkerUpAt, hostId, Math.max(at, this.lastWorkerUpAt.get(hostId) ?? 0), this.maxHosts);
    this.markLinkUp(hostId, at);
  }

  markWorkerFailure(hostId: string | null, error: unknown, startedAt = Date.now()): void {
    if (!hostId) return;
    if (isLinkDownError(error)) {
      if (startedAt < (this.lastLinkUpAt.get(hostId) ?? 0)) return;
      this.markLinkDown(hostId, startedAt);
      setBounded(this.workerState, hostId, { failures: this.workerFailThreshold, openUntil: Date.now() + this.cooldownMs }, this.maxHosts);
      return;
    }
    if (startedAt < (this.lastWorkerUpAt.get(hostId) ?? 0)) return;
    const failures = (this.workerState.get(hostId)?.failures ?? 0) + 1;
    const openUntil = isStartupTimeoutError(error) || failures >= this.workerFailThreshold ? Date.now() + this.cooldownMs : 0;
    setBounded(this.workerState, hostId, { failures, openUntil }, this.maxHosts);
  }
}
