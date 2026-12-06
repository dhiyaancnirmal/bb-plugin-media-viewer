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

/** Counting semaphore: at most `limit` tasks run at once, the rest queue. */
export class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      this.queue.shift()?.();
    }
  }

  get pending(): number {
    return this.active + this.queue.length;
  }
}

export class MediaCache {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private hits = 0;
  private misses = 0;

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
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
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
    return size <= this.maxEntryBytes();
  }

  private maxEntryBytes(): number {
    return Math.floor(this.options.maxBytes() * 0.75);
  }

  private absolute(file: string): string {
    return path.join(this.options.dir, file);
  }

  /** A fresh entry for `key` at `version`, or null. Touches it for LRU. */
  get(key: string, version: string): CacheEntry | null {
    const row = this.options.db.prepare("SELECT * FROM media_cache WHERE key = ?").get(key) as Row | undefined;
    if (!row || row.version !== version || this.now() - row.accessed_at > this.options.ttlMs()) {
      if (row && row.version !== version) this.remove(key);
      this.misses += 1;
      return null;
    }
    const absolute = this.absolute(row.file);
    if (!fs.existsSync(absolute)) {
      this.options.db.prepare("DELETE FROM media_cache WHERE key = ?").run(key);
      this.misses += 1;
      return null;
    }
    this.options.db.prepare("UPDATE media_cache SET accessed_at = ?, hits = hits + 1 WHERE key = ?").run(this.now(), key);
    this.hits += 1;
    return { key, path: absolute, size: row.size, mime: row.mime, version: row.version };
  }

  /** Whether a fresh entry exists, without touching it or counting a hit or miss. */
  has(key: string, version: string): boolean {
    const row = this.options.db.prepare("SELECT file, version, accessed_at FROM media_cache WHERE key = ?").get(key) as
      | { file: string; version: string; accessed_at: number }
      | undefined;
    return Boolean(row && row.version === version && this.now() - row.accessed_at <= this.options.ttlMs() && fs.existsSync(this.absolute(row.file)));
  }

  /** The version last stored under `key`, without touching it. */
  peekVersion(key: string): string | null {
    const row = this.options.db.prepare("SELECT version FROM media_cache WHERE key = ?").get(key) as { version: string } | undefined;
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
      const previous = this.options.db.prepare("SELECT file FROM media_cache WHERE key = ?").get(key) as { file: string } | undefined;
      const now = this.now();
      this.options.db
        .prepare(
          `INSERT INTO media_cache (key, file, size, mime, version, created_at, accessed_at, hits)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0)
           ON CONFLICT(key) DO UPDATE SET file = excluded.file, size = excluded.size, mime = excluded.mime,
             version = excluded.version, created_at = excluded.created_at, accessed_at = excluded.accessed_at`,
        )
        .run(key, file, size, meta.mime, meta.version, now, now);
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
    return this.put(key, meta, (temp) => fsp.writeFile(temp, bytes, { mode: 0o600 }));
  }

  remove(key: string): void {
    const row = this.options.db.prepare("SELECT file FROM media_cache WHERE key = ?").get(key) as { file: string } | undefined;
    if (!row) return;
    this.options.db.prepare("DELETE FROM media_cache WHERE key = ?").run(key);
    fs.rmSync(this.absolute(row.file), { force: true });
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
    const db = this.options.db;
    let removed = 0;
    const expired = db.prepare("SELECT key FROM media_cache WHERE accessed_at < ?").all(this.now() - this.options.ttlMs()) as { key: string }[];
    for (const { key } of expired) {
      this.remove(key);
      removed += 1;
    }
    const maxBytes = this.options.maxBytes();
    let total = (db.prepare("SELECT COALESCE(SUM(size), 0) AS total FROM media_cache").get() as { total: number }).total;
    while (total > maxBytes) {
      const batch = db.prepare("SELECT key, size FROM media_cache ORDER BY accessed_at ASC LIMIT 32").all() as { key: string; size: number }[];
      if (!batch.length) break;
      for (const row of batch) {
        if (total <= maxBytes) break;
        this.remove(row.key);
        total -= row.size;
        removed += 1;
      }
    }
    if (removed) {
      try {
        db.pragma("incremental_vacuum(64)");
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
    const db = this.options.db;
    const known = new Set((db.prepare("SELECT file FROM media_cache").all() as { file: string }[]).map((row) => row.file));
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
        db.prepare("DELETE FROM media_cache WHERE file = ?").run(file);
        missing += 1;
      }
    }
    return { tempFiles, orphans, missing };
  }

  clear(): { entries: number; bytes: number } {
    const before = this.stats();
    const rows = this.options.db.prepare("SELECT key FROM media_cache").all() as { key: string }[];
    for (const { key } of rows) this.remove(key);
    return { entries: before.entries, bytes: before.bytes };
  }

  stats(): CacheStats {
    const row = this.options.db.prepare("SELECT COUNT(*) AS entries, COALESCE(SUM(size), 0) AS bytes FROM media_cache").get() as {
      entries: number;
      bytes: number;
    };
    return { entries: row.entries, bytes: row.bytes, hits: this.hits, misses: this.misses, maxBytes: this.options.maxBytes() };
  }
}
