// Disk-backed LRU cache for media artifacts (raw copies of remote files,
// previews, posters, faststart remuxes, sprites, compat transcodes).
// Files live under one directory, sharded by key hash; a SQLite table
// indexes them. Writes go to a temp file and rename into place, so a reader
// never sees a partial artifact.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";

export const CACHE_MIGRATIONS = [
  `CREATE TABLE media_cache (
     key TEXT PRIMARY KEY,
     file TEXT NOT NULL,
     size INTEGER NOT NULL,
     mime TEXT NOT NULL,
     version TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     accessed_at INTEGER NOT NULL,
     hits INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX media_cache_accessed ON media_cache (accessed_at)`,
];

export type CacheEntry = {
  key: string;
  /** Absolute path of the cached file. */
  path: string;
  size: number;
  mime: string;
  version: string;
};

export type CacheStats = {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  maxBytes: number;
};

type Row = { key: string; file: string; size: number; mime: string; version: string; accessed_at: number };

const TMP_MARKER = ".tmp-";
const TEMP_GRACE_MS = 15 * 60 * 1000;
const MAX_PENDING_TOUCHES = 512;

export class QueueBusyError extends Error {
  constructor(message = "Conversion queue is busy.") {
    super(message);
    this.name = "QueueBusyError";
  }
}

export type SemaphoreRunOptions = {
  signal?: AbortSignal;
  /** Reject immediately if this many callers are already waiting in line. */
  maxQueue?: number;
};

/** Counting semaphore: at most `limit` tasks run at once; hands slots directly to waiters to avoid microtask races. */
export class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly limit: number;

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`Semaphore limit must be >= 1, got ${limit}`);
    this.limit = limit;
  }

  async run<T>(task: () => Promise<T>, options: SemaphoreRunOptions = {}): Promise<T> {
    const { signal, maxQueue } = options;
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    if (this.active >= this.limit) {
      if (maxQueue !== undefined && this.queue.length >= maxQueue) {
        throw new QueueBusyError();
      }
      await new Promise<void>((resolve, reject) => {
        let woken = false;
        const wake = () => {
          woken = true;
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          if (woken) return;
          const index = this.queue.indexOf(wake);
          if (index >= 0) this.queue.splice(index, 1);
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        this.queue.push(wake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    } else {
      this.active += 1;
    }
    try {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      return await task();
    } finally {
      // Transfer our slot directly to the next queued waiter so `active` never dips and lets a newcomer exceed `limit`.
      const next = this.queue.shift();
      if (next) next();
      else this.active -= 1;
    }
  }

  get pending(): number {
    return this.active + this.queue.length;
  }
}

export class MediaCache {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly pendingTouches = new Map<string, { at: number; hits: number }>();
  private hits = 0;
  private misses = 0;

  private readonly stmtGet: Database.Statement;
  private readonly stmtHas: Database.Statement;
  private readonly stmtPeek: Database.Statement;
  private readonly stmtFile: Database.Statement;
  private readonly stmtTouch: Database.Statement;
  private readonly stmtUpsert: Database.Statement;
  private readonly stmtDeleteKey: Database.Statement;
  private readonly stmtDeleteFile: Database.Statement;
  private readonly stmtExpired: Database.Statement;
  private readonly stmtTotal: Database.Statement;
  private readonly stmtOldest: Database.Statement;
  private readonly stmtAllFiles: Database.Statement;
  private readonly stmtAllKeys: Database.Statement;
  private readonly stmtStats: Database.Statement;
  private readonly flushTx: (entries: Array<[string, { at: number; hits: number }]>) => void;
  private readonly deleteKeysTx: (keys: string[]) => string[];

  constructor(
    private readonly options: {
      db: Database.Database;
      dir: string;
      maxBytes: () => number;
      ttlMs: () => number;
      now?: () => number;
    },
  ) {
    fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    const db = options.db;
    this.stmtGet = db.prepare("SELECT key, file, size, mime, version, accessed_at FROM media_cache WHERE key = ?");
    this.stmtHas = db.prepare("SELECT file, version, accessed_at FROM media_cache WHERE key = ?");
    this.stmtPeek = db.prepare("SELECT version FROM media_cache WHERE key = ?");
    this.stmtFile = db.prepare("SELECT file FROM media_cache WHERE key = ?");
    this.stmtTouch = db.prepare("UPDATE media_cache SET accessed_at = MAX(accessed_at, ?), hits = hits + ? WHERE key = ?");
    this.stmtUpsert = db.prepare(
      `INSERT INTO media_cache (key, file, size, mime, version, created_at, accessed_at, hits)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(key) DO UPDATE SET file = excluded.file, size = excluded.size, mime = excluded.mime,
         version = excluded.version, created_at = excluded.created_at, accessed_at = excluded.accessed_at, hits = 0`,
    );
    this.stmtDeleteKey = db.prepare("DELETE FROM media_cache WHERE key = ?");
    this.stmtDeleteFile = db.prepare("DELETE FROM media_cache WHERE file = ?");
    this.stmtExpired = db.prepare("SELECT key FROM media_cache WHERE accessed_at < ?");
    this.stmtTotal = db.prepare("SELECT COALESCE(SUM(size), 0) AS total FROM media_cache");
    this.stmtOldest = db.prepare("SELECT key, size FROM media_cache ORDER BY accessed_at ASC LIMIT 32");
    this.stmtAllFiles = db.prepare("SELECT file FROM media_cache");
    this.stmtAllKeys = db.prepare("SELECT key FROM media_cache");
    this.stmtStats = db.prepare("SELECT COUNT(*) AS entries, COALESCE(SUM(size), 0) AS bytes FROM media_cache");
    this.flushTx = db.transaction((entries) => {
      for (const [key, touch] of entries) this.stmtTouch.run(touch.at, touch.hits, key);
    });
    this.deleteKeysTx = db.transaction((keys) => {
      const files: string[] = [];
      for (const key of keys) {
        const row = this.stmtFile.get(key) as { file: string } | undefined;
        if (!row) continue;
        this.stmtDeleteKey.run(key);
        this.pendingTouches.delete(key);
        files.push(row.file);
      }
      return files;
    });
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private maxBytes(): number {
    const raw = this.options.maxBytes();
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }

  private ttlMs(): number {
    const raw = this.options.ttlMs();
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }

  private effectiveAccessedAt(key: string, rowAccessedAt: number): number {
    const pending = this.pendingTouches.get(key);
    return pending && pending.at > rowAccessedAt ? pending.at : rowAccessedAt;
  }

  /** Persist buffered LRU access timestamps and hit counters in a single transaction. */
  flush(): void {
    if (!this.pendingTouches.size) return;
    const batch = [...this.pendingTouches.entries()];
    this.pendingTouches.clear();
    try {
      this.flushTx(batch);
    } catch {
      // Ignore flush failure if the database is closing during teardown.
    }
  }

  /**
   * Each version gets its own file, so replacing an entry never rewrites a
   * file an in-flight response is still reading.
   */
  private fileFor(key: string, version: string, extension: string): string {
    const hash = createHash("sha256").update(key).digest("hex");
    const versionHash = createHash("sha256").update(version).digest("hex").slice(0, 12);
    const safeExt = /^[a-z0-9]{1,8}$/.test(extension) ? extension : "bin";
    return path.join(hash.slice(0, 2), `${hash}-${versionHash}.${safeExt}`);
  }

  /** Whether one artifact of `size` bytes may enter the cache at all. */
  admits(size: number): boolean {
    return Number.isFinite(size) && size >= 0 && size <= this.maxEntryBytes();
  }

  private maxEntryBytes(): number {
    return Math.floor(this.maxBytes() * 0.75);
  }

  private absolute(file: string): string {
    if (path.isAbsolute(file) || file.split(/[\\/]/).includes("..")) {
      throw new Error(`Invalid cache file path: ${file}`);
    }
    const resolved = path.resolve(this.options.dir, file);
    const base = path.resolve(this.options.dir);
    if (resolved === base || !resolved.startsWith(base + path.sep)) {
      throw new Error(`Cache file escapes root: ${file}`);
    }
    return resolved;
  }

  /** A fresh entry for `key` at `version`, or null. Records an LRU touch without blocking on a SQLite write. */
  get(key: string, version: string): CacheEntry | null {
    const row = this.stmtGet.get(key) as Row | undefined;
    const now = this.now();
    if (!row || row.version !== version || now - this.effectiveAccessedAt(key, row.accessed_at) > this.ttlMs()) {
      if (row && row.version !== version) this.remove(key);
      this.misses += 1;
      return null;
    }
    const absolute = this.absolute(row.file);
    if (!fs.existsSync(absolute)) {
      this.stmtDeleteKey.run(key);
      this.pendingTouches.delete(key);
      this.misses += 1;
      return null;
    }
    const previous = this.pendingTouches.get(key);
    this.pendingTouches.set(key, { at: Math.max(now, previous?.at ?? 0), hits: (previous?.hits ?? 0) + 1 });
    if (this.pendingTouches.size >= MAX_PENDING_TOUCHES) this.flush();
    this.hits += 1;
    return { key, path: absolute, size: row.size, mime: row.mime, version: row.version };
  }

  /** Whether a fresh entry exists, without touching it or counting a hit or miss. */
  has(key: string, version: string): boolean {
    const row = this.stmtHas.get(key) as { file: string; version: string; accessed_at: number } | undefined;
    return Boolean(
      row &&
        row.version === version &&
        this.now() - this.effectiveAccessedAt(key, row.accessed_at) <= this.ttlMs() &&
        fs.existsSync(this.absolute(row.file)),
    );
  }

  /** The version last stored under `key`, without touching it. */
  peekVersion(key: string): string | null {
    const row = this.stmtPeek.get(key) as { version: string } | undefined;
    return row?.version ?? null;
  }

  /**
   * Store an artifact atomically. `write` fills the temp path it is given;
   * the file is renamed into place only after `write` resolves.
   */
  async put(
    key: string,
    meta: { mime: string; version: string; extension: string },
    write: (tempPath: string) => Promise<void>,
  ): Promise<CacheEntry> {
    const file = this.fileFor(key, meta.version, meta.extension);
    const target = this.absolute(file);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}${TMP_MARKER}${randomBytes(6).toString("hex")}`;
    try {
      await write(temp);
      const { size } = await fsp.stat(temp);
      // Check admission before anything is evicted to make room.
      if (!this.admits(size)) throw new Error(`Too large to cache: ${size} bytes`);
      await fsp.rename(temp, target);
      const previous = this.stmtFile.get(key) as { file: string } | undefined;
      const now = this.now();
      this.pendingTouches.delete(key);
      this.stmtUpsert.run(key, file, size, meta.mime, meta.version, now, now);
      // Readers holding the old version's descriptor keep reading it after unlink.
      if (previous && previous.file !== file) fs.rmSync(this.absolute(previous.file), { force: true });
      this.evict();
      return { key, path: target, size, mime: meta.mime, version: meta.version };
    } catch (error) {
      await fsp.rm(temp, { force: true });
      throw error;
    }
  }

  putBuffer(key: string, meta: { mime: string; version: string; extension: string }, bytes: Uint8Array): Promise<CacheEntry> {
    if (!this.admits(bytes.byteLength)) {
      return Promise.reject(new Error(`Too large to cache: ${bytes.byteLength} bytes`));
    }
    return this.put(key, meta, (temp) => fsp.writeFile(temp, bytes, { mode: 0o600 }));
  }

  remove(key: string): void {
    const files = this.deleteKeysTx([key]);
    for (const file of files) fs.rmSync(this.absolute(file), { force: true });
  }

  /**
   * Share one run of `task` among concurrent callers asking for the same
   * key. The promise is forgotten once it settles, so a failure retries.
   */
  dedupe<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;
    const promise = task().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, promise);
    return promise;
  }

  isInFlight(key: string): boolean {
    return this.inFlight.has(key);
  }

  /** Drop expired entries, then least-recently-used ones until under the cap. */
  evict(): number {
    this.flush();
    const toRemove: string[] = [];
    const expired = this.stmtExpired.all(this.now() - this.ttlMs()) as { key: string }[];
    for (const { key } of expired) toRemove.push(key);
    if (toRemove.length) {
      for (const file of this.deleteKeysTx(toRemove)) fs.rmSync(this.absolute(file), { force: true });
    }
    let removed = toRemove.length;
    const maxBytes = this.maxBytes();
    let total = (this.stmtTotal.get() as { total: number }).total;
    while (total > maxBytes) {
      const batch = this.stmtOldest.all() as { key: string; size: number }[];
      if (!batch.length) break;
      const victims: string[] = [];
      for (const row of batch) {
        if (total <= maxBytes) break;
        victims.push(row.key);
        total -= row.size;
      }
      if (!victims.length) break;
      for (const file of this.deleteKeysTx(victims)) fs.rmSync(this.absolute(file), { force: true });
      removed += victims.length;
    }
    if (removed) {
      try {
        this.options.db.pragma("incremental_vacuum(64)");
      } catch {
        // Not every database uses incremental auto_vacuum; nothing to return then.
      }
    }
    return removed;
  }

  /**
   * Recovery: delete abandoned temp files, files no row points at, and rows
   * whose file is gone. Safe to run while puts are in flight.
   */
  async recover(): Promise<{ tempFiles: number; orphans: number; missing: number }> {
    this.flush();
    const known = new Set((this.stmtAllFiles.all() as { file: string }[]).map((row) => row.file));
    let tempFiles = 0;
    let orphans = 0;
    for (const shard of await fsp.readdir(this.options.dir).catch(() => [] as string[])) {
      const shardPath = this.absolute(shard);
      const stat = await fsp.stat(shardPath).catch(() => null);
      if (!stat?.isDirectory()) continue;
      for (const name of await fsp.readdir(shardPath)) {
        const relative = path.join(shard, name);
        const isTemp = name.includes(TMP_MARKER);
        if (!isTemp && known.has(relative)) continue;
        // A recent file may belong to a put that is still writing or indexing.
        const info = await fsp.stat(this.absolute(relative)).catch(() => null);
        if (!info || Date.now() - info.mtimeMs < TEMP_GRACE_MS) continue;
        await fsp.rm(this.absolute(relative), { force: true });
        if (isTemp) tempFiles += 1;
        else orphans += 1;
      }
    }
    let missing = 0;
    for (const file of known) {
      if (!fs.existsSync(this.absolute(file))) {
        this.stmtDeleteFile.run(file);
        missing += 1;
      }
    }
    return { tempFiles, orphans, missing };
  }

  clear(): { entries: number; bytes: number } {
    this.pendingTouches.clear();
    const before = this.stats();
    const keys = (this.stmtAllKeys.all() as { key: string }[]).map((row) => row.key);
    for (const file of this.deleteKeysTx(keys)) fs.rmSync(this.absolute(file), { force: true });
    return { entries: before.entries, bytes: before.bytes };
  }

  stats(): CacheStats {
    const row = this.stmtStats.get() as { entries: number; bytes: number };
    return { entries: row.entries, bytes: row.bytes, hits: this.hits, misses: this.misses, maxBytes: this.maxBytes() };
  }
}
