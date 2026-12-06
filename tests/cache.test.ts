import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CACHE_MIGRATIONS, MediaCache, Semaphore } from "../cache.ts";

let dir: string;
let db: Database.Database;
let now: number;
let maxBytes: number;

function makeCache() {
  return new MediaCache({ db, dir, maxBytes: () => maxBytes, ttlMs: () => 60_000, now: () => now });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-cache-"));
  db = new Database(":memory:");
  for (const statement of CACHE_MIGRATIONS) db.exec(statement);
  now = 1_000_000;
  maxBytes = 1024 * 1024;
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const bytes = (length: number, fill = 7) => new Uint8Array(length).fill(fill);
const meta = (version = "v1") => ({ mime: "image/jpeg", version, extension: "jpg" });

describe("MediaCache", () => {
  it("stores, reads back and touches entries; a new version misses and drops the old file", async () => {
    const cache = makeCache();
    const entry = await cache.putBuffer("preview|a", meta(), bytes(100));
    expect(fs.readFileSync(entry.path)).toEqual(Buffer.from(bytes(100)));
    expect(cache.get("preview|a", "v1")).toMatchObject({ size: 100, mime: "image/jpeg", version: "v1" });
    expect(cache.peekVersion("preview|a")).toBe("v1");
    expect(cache.get("preview|a", "v2")).toBeNull();
    expect(fs.existsSync(entry.path)).toBe(false);
    expect(cache.stats()).toMatchObject({ entries: 0, hits: 1, misses: 1 });
  });

  it("puts each version in its own file, so a reader of the old one never sees new bytes", async () => {
    const cache = makeCache();
    const first = await cache.putBuffer("original|a", meta("v1"), bytes(10, 1));
    const second = await cache.putBuffer("original|a", meta("v2"), bytes(10, 2));
    expect(second.path).not.toBe(first.path);
    expect(fs.existsSync(first.path)).toBe(false);
    expect(fs.readFileSync(second.path)[0]).toBe(2);
  });

  it("refuses entries over three quarters of the cap before writing or evicting anything", async () => {
    const cache = makeCache();
    const kept = await cache.putBuffer("preview|kept", meta(), bytes(100));
    expect(cache.admits(maxBytes * 0.75)).toBe(true);
    expect(cache.admits(maxBytes * 0.75 + 1)).toBe(false);
    await expect(cache.putBuffer("original|huge", meta(), bytes(maxBytes))).rejects.toThrow(/Too large/);
    expect(fs.existsSync(kept.path)).toBe(true);
    expect(cache.get("original|huge", "v1")).toBeNull();
  });

  it("evicts least-recently-used entries past the size cap", async () => {
    maxBytes = 250;
    const cache = makeCache();
    await cache.putBuffer("a", meta(), bytes(100));
    now += 1;
    await cache.putBuffer("b", meta(), bytes(100));
    now += 1;
    cache.get("a", "v1"); // a is now more recent than b
    now += 1;
    await cache.putBuffer("c", meta(), bytes(100));
    expect(cache.get("b", "v1")).toBeNull();
    expect(cache.get("a", "v1")).not.toBeNull();
    expect(cache.get("c", "v1")).not.toBeNull();
    expect(cache.stats().bytes).toBe(200);
  });

  it("expires entries idle past the TTL", async () => {
    const cache = makeCache();
    const entry = await cache.putBuffer("a", meta(), bytes(10));
    now += 60_001;
    expect(cache.get("a", "v1")).toBeNull();
    expect(cache.evict()).toBe(1);
    expect(fs.existsSync(entry.path)).toBe(false);
  });

  it("writes atomically: a failed writer leaves neither a file nor a row", async () => {
    const cache = makeCache();
    await expect(
      cache.put("a", meta(), async (temp) => {
        fs.writeFileSync(temp, "partial");
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");
    expect(cache.stats().entries).toBe(0);
    const leftovers = fs.readdirSync(dir, { recursive: true }).filter((name) => String(name).includes(".tmp-"));
    expect(leftovers).toEqual([]);
  });

  it("recovers: removes stale temp files and orphans, keeps fresh ones, drops rows without files", async () => {
    const cache = makeCache();
    const kept = await cache.putBuffer("kept", meta(), bytes(10));
    const gone = await cache.putBuffer("gone", meta(), bytes(10));
    fs.rmSync(gone.path);
    const shard = path.dirname(kept.path);
    const stale = new Date(Date.now() - 60 * 60 * 1000);
    for (const name of ["x.jpg.tmp-abc", "orphan.jpg"]) {
      fs.writeFileSync(path.join(shard, name), "junk");
      fs.utimesSync(path.join(shard, name), stale, stale);
    }
    fs.writeFileSync(path.join(shard, "live.jpg.tmp-def"), "still writing");
    expect(await cache.recover()).toEqual({ tempFiles: 1, orphans: 1, missing: 1 });
    expect(fs.readdirSync(shard).sort()).toEqual([path.basename(kept.path), "live.jpg.tmp-def"].sort());
    expect(cache.get("kept", "v1")).not.toBeNull();
  });

  it("dedupes concurrent work per key and forgets it once settled", async () => {
    const cache = makeCache();
    let runs = 0;
    let release!: () => void;
    const task = () => {
      runs += 1;
      return new Promise<string>((resolve) => (release = () => resolve("done")));
    };
    const first = cache.dedupe("k", task);
    const second = cache.dedupe("k", task);
    expect(cache.isInFlight("k")).toBe(true);
    release();
    expect(await Promise.all([first, second])).toEqual(["done", "done"]);
    expect(runs).toBe(1);
    expect(cache.isInFlight("k")).toBe(false);
  });

  it("clear removes every entry and file", async () => {
    const cache = makeCache();
    const entry = await cache.putBuffer("a", meta(), bytes(10));
    expect(cache.clear()).toEqual({ entries: 1, bytes: 10 });
    expect(fs.existsSync(entry.path)).toBe(false);
  });
});

describe("Semaphore", () => {
  it("never runs more than its limit at once", async () => {
    const semaphore = new Semaphore(2);
    let active = 0;
    let peak = 0;
    const job = () =>
      semaphore.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
      });
    await Promise.all(Array.from({ length: 6 }, job));
    expect(peak).toBe(2);
    expect(semaphore.pending).toBe(0);
  });
});
