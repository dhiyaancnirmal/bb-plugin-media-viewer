import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost, type ExperimentalFakeHostRpcCall, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { QueueBusyError, Semaphore } from "../cache.ts";
import { fileStream, HostHealth } from "../resilience.ts";
import plugin, { type MediaItem, type SiblingStub } from "../server.ts";
import * as transcode from "../transcode.ts";
import { endMoovVideo, hasFfmpeg, png } from "./fixtures.ts";

vi.mock("../transcode.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../transcode.ts")>();
  return {
    ...actual,
    detectTools: vi.fn(async () => actual.NO_TOOLS),
    makeImagePreview: vi.fn(actual.makeImagePreview),
    makeSprite: vi.fn(actual.makeSprite),
    transcodeCompat: vi.fn(actual.transcodeCompat),
  };
});

const LOCAL = "host_local";
const REMOTE = "host_remote";
const THREAD = "thr_res";
const storageSource = { kind: "thread-storage" as const, threadId: THREAD, environmentId: null, projectId: null, hostId: null };
const remoteSource = { kind: "host" as const, threadId: null, environmentId: null, projectId: null, hostId: REMOTE };
const route = (url: string) => url.replace(/^\/api\/v1\/plugins\/[^/]+\/http/, "");

let root: string;
let storage: string;
let remoteDir: string;
let upstream: http.Server;
let loopbackBaseUrl: string;
let upstreamCalls = 0;
const harnesses: FakePluginHarness[] = [];

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "media-res-"));
  storage = path.join(root, "storage");
  remoteDir = path.join(root, "remote");
  fs.mkdirSync(path.join(storage, "shots"), { recursive: true });
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.writeFileSync(path.join(storage, "shots", "big.png"), png(3000, 2000, 300 * 1024));
  fs.writeFileSync(path.join(remoteDir, "remote.png"), png(2000, 1500, 300 * 1024));
  upstream = http.createServer((req, res) => {
    upstreamCalls += 1;
    const match = /^\/api\/v1\/hosts\/[^/]+\/files\/(.*)$/.exec(req.url ?? "");
    const file = match ? "/" + match[1].split("/").map(decodeURIComponent).join("/") : "";
    if (!file || !fs.existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    const data = fs.readFileSync(file);
    res.writeHead(200, { "content-length": String(data.length) });
    res.end(data);
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", () => {
      loopbackBaseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
      resolve();
    }),
  );
});

afterEach(async () => {
  upstreamCalls = 0;
  while (harnesses.length) await harnesses.pop()!.dispose();
  vi.restoreAllMocks();
  vi.mocked(transcode.detectTools).mockImplementation(async () => transcode.NO_TOOLS);
});

afterAll(() => {
  upstream.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function load(options: { hostRpc?: (call: ExperimentalFakeHostRpcCall) => unknown; directory?: () => Promise<unknown> } = {}) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "media-viewer",
    loopbackBaseUrl,
    sdk: {
      system: { config: async () => ({ primaryHostId: LOCAL }) },
      threads: { storageLocation: async () => ({ hostId: LOCAL, storageRootPath: storage }) },
      hosts: {
        list: async () => [
          { id: LOCAL, name: "doji" },
          { id: REMOTE, name: "Macbook" },
        ],
        directory: options.directory ?? (async () => ({ entries: [{ name: "big.png", kind: "file" }] })),
      },
    },
    experimental_callHostRpc:
      options.hostRpc ??
      (() => {
        throw new Error("Host is not connected");
      }),
  });
  await plugin(bb);
  harnesses.push(harness);
  return harness;
}

describe("latency budgets, circuit breakers and zero errors", () => {
  it("accepts omitted, null and empty-object input for zero-arg cacheStats and clearCache RPCs", async () => {
    const harness = await load();
    expect(await harness.callRpc("cacheStats", undefined)).toMatchObject({ entries: 0, backgroundJobs: 0 });
    expect(await harness.callRpc("cacheStats", null)).toMatchObject({ entries: 0 });
    expect(await harness.callRpc("cacheStats", {})).toMatchObject({ entries: 0 });
    expect(await harness.callRpc("clearCache", undefined)).toEqual({ entries: 0, bytes: 0 });
    expect(await harness.callRpc("clearCache", null)).toEqual({ entries: 0, bytes: 0 });
    await expect(harness.callRpc("cacheStats", { bogus: true })).rejects.toThrow();
  });

  it("bounds listSiblings under 1s when hosts.directory hangs for 30s", async () => {
    const harness = await load({ directory: () => new Promise(() => undefined) });
    const started = Date.now();
    const result = (await harness.callRpc("listSiblings", { source: storageSource, path: "shots/big.png" })) as { items: SiblingStub[]; index: number };
    expect(Date.now() - started).toBeLessThan(1_200);
    expect(result.items.map((entry) => entry.name)).toEqual(["big.png"]);
    expect(result.index).toBe(0);
  });

  it("negative-caches failing directory listings instead of hammering missing folders", async () => {
    let dirCalls = 0;
    const harness = await load({
      directory: async () => {
        dirCalls += 1;
        throw new Error("ENOENT: no such file or directory");
      },
    });
    await harness.callRpc("listSiblings", { source: storageSource, path: "shots/big.png" });
    await harness.callRpc("listSiblings", { source: storageSource, path: "shots/big.png" });
    await harness.callRpc("listSiblings", { source: storageSource, path: "shots/big.png" });
    expect(dirCalls).toBe(1);
  });

  it("negative-caches remote ENOENT files so resolvePrimary + preview do not repeat host calls", async () => {
    let calls = 0;
    const missing = path.join(remoteDir, "gone.png");
    const harness = await load({
      hostRpc: () => {
        calls += 1;
        throw new Error(`ENOENT: no such file or directory, realpath '${missing}'`);
      },
    });
    const first = ((await harness.callRpc("resolvePrimary", { source: remoteSource, path: missing })) as { item: MediaItem }).item;
    expect(first.urls.preview).toBeNull();
    await harness.callRpc("resolvePrimary", { source: remoteSource, path: missing });
    const prev = await harness.fetchHttp("GET", route(first.urls.original).replace("variant=original", "variant=preview"));
    expect(prev.status).toBe(307);
    expect(calls).toBe(1);
  });

  it("trips link circuit breaker on disconnected host and keeps HTTP proxy alive on worker startup timeout", async () => {
    let disconnectedCalls = 0;
    const file = path.join(remoteDir, "remote.png");
    const dead = await load({
      hostRpc: () => {
        disconnectedCalls += 1;
        throw new Error("Host is not connected");
      },
    });
    const item = ((await dead.callRpc("resolvePrimary", { source: remoteSource, path: file })) as { item: MediaItem }).item;
    await dead.callRpc("resolvePrimary", { source: remoteSource, path: file });
    const proxyRes = await dead.fetchHttp("GET", route(item.urls.original));
    expect(disconnectedCalls).toBe(1);
    expect(proxyRes.status).toBe(504);
    expect(upstreamCalls).toBe(0);

    // Worker startup timeout trips workerHealth ONLY — HTTP proxy still serves 200.
    let workerCalls = 0;
    const workerDown = await load({
      hostRpc: () => {
        workerCalls += 1;
        throw new Error("host plugin media-viewer startup timed out");
      },
    });
    const item2 = ((await workerDown.callRpc("resolvePrimary", { source: remoteSource, path: file })) as { item: MediaItem }).item;
    await workerDown.callRpc("resolvePrimary", { source: remoteSource, path: file });
    expect(workerCalls).toBe(1);
    expect((await workerDown.fetchHttp("GET", route(item2.urls.original))).status).toBe(200);
    expect(upstreamCalls).toBe(1);
  });

  it("does not double-call host worker on preview when refreshRemote already returned preview: null", async () => {
    let calls = 0;
    const file = path.join(remoteDir, "remote.png");
    const harness = await load({
      hostRpc: () => {
        calls += 1;
        const st = fs.statSync(file);
        return { unchanged: false, version: `${Math.floor(st.mtimeMs)}-${st.size}`, sizeBytes: st.size, mtimeMs: Math.floor(st.mtimeMs), width: 2000, height: 1500, preview: null };
      },
    });
    const item = ((await harness.callRpc("resolvePrimary", { source: remoteSource, path: file })) as { item: MediaItem }).item;
    expect(item.urls.preview).toBeNull();
    const prev = await harness.fetchHttp("GET", route(item.urls.original).replace("variant=original", "variant=preview"));
    expect(prev.status).toBe(307);
    expect(calls).toBe(1);
  });

  it("never caches or re-generates an oversized local PNG preview", async () => {
    vi.mocked(transcode.detectTools).mockImplementation(async () => ({ ...transcode.NO_TOOLS, sips: true }));
    let runs = 0;
    vi.mocked(transcode.makeImagePreview).mockImplementation(async (_input, output) => {
      runs += 1;
      fs.writeFileSync(output, Buffer.alloc(400 * 1024));
      return { tool: "mock" };
    });
    const harness = await load();
    const item = ((await harness.callRpc("resolvePrimary", { source: storageSource, path: "shots/big.png" })) as { item: MediaItem }).item;
    const first = await harness.fetchHttp("GET", route(item.urls.preview!));
    const second = await harness.fetchHttp("GET", route(item.urls.preview!));
    expect(first.status).toBe(307);
    expect(second.status).toBe(307);
    expect(runs).toBe(1);
    expect(await harness.callRpc("cacheStats", {})).toMatchObject({ entries: 0 });
  });

  it("returns 503 with Retry-After in <1s while compat transcode runs in background, then 200 when done", async () => {
    vi.mocked(transcode.detectTools).mockImplementation(async () => ({ ...transcode.NO_TOOLS, ffmpeg: true }));
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    vi.mocked(transcode.transcodeCompat).mockImplementation(async (_input, output) => {
      await gate;
      fs.writeFileSync(output, Buffer.from("mp4-compat-bytes"));
      return true;
    });
    const clip = path.join(storage, "shots", "slow.mp4");
    fs.writeFileSync(clip, Buffer.alloc(1024, 1));
    const harness = await load();
    try {
      const item = ((await harness.callRpc("resolvePrimary", { source: storageSource, path: "shots/slow.mp4" })) as { item: MediaItem }).item;
      const started = Date.now();
      const pendingRes = await harness.fetchHttp("GET", route(item.urls.compat!));
      expect(Date.now() - started).toBeLessThan(1_200);
      expect(pendingRes.status).toBe(503);
      expect(pendingRes.headers.get("retry-after")).toBe("1");
      const mid = ((await harness.callRpc("status", { id: item.id })) as { item: MediaItem }).item;
      expect(mid.pending).toBe(true);
      finish();
      await new Promise((resolve) => setTimeout(resolve, 40));
      const readyRes = await harness.fetchHttp("GET", route(item.urls.compat!));
      expect(readyRes.status).toBe(200);
      expect(await readyRes.text()).toBe("mp4-compat-bytes");
    } finally {
      fs.rmSync(clip, { force: true });
    }
  });

  it("clears item.pending once sprite generation fails instead of polling forever", async () => {
    vi.mocked(transcode.detectTools).mockImplementation(async () => ({ ...transcode.NO_TOOLS, ffmpeg: true }));
    vi.mocked(transcode.makeSprite).mockResolvedValue(null);
    const clip = path.join(storage, "shots", "nosprite.mp4");
    fs.writeFileSync(clip, Buffer.alloc(1024, 2));
    const harness = await load();
    try {
      const item = ((await harness.callRpc("resolvePrimary", { source: storageSource, path: "shots/nosprite.mp4" })) as { item: MediaItem }).item;
      await new Promise((resolve) => setTimeout(resolve, 40));
      const next = ((await harness.callRpc("status", { id: item.id })) as { item: MediaItem }).item;
      expect(next.pending).toBe(false);
    } finally {
      fs.rmSync(clip, { force: true });
    }
  });

  it("handles mid-stream client abort on fileStream without unhandled errors", async () => {
    const large = path.join(storage, "shots", "stream.png");
    fs.writeFileSync(large, png(2000, 2000, 1024 * 1024));
    const harness = await load();
    try {
      const item = ((await harness.callRpc("resolvePrimary", { source: storageSource, path: "shots/stream.png" })) as { item: MediaItem }).item;
      const ac = new AbortController();
      const getRoute = harness.registrations.httpRoutes.find((entry) => entry.method === "GET")!;
      const req = new Request(`http://bb.test${item.urls.original}`, { signal: ac.signal });
      const res = await getRoute.handler({ req: { raw: req } } as unknown as Parameters<typeof getRoute.handler>[0]);
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      await reader.read();
      ac.abort();
      await reader.cancel().catch(() => undefined);
    } finally {
      fs.rmSync(large, { force: true });
    }
  });

  it("caches SDK storageLocation lookups across repeated resolvePrimary calls", async () => {
    const harness = await load();
    await harness.callRpc("resolvePrimary", { source: storageSource, path: "shots/big.png" });
    await harness.callRpc("resolvePrimary", { source: storageSource, path: "shots/big.png" });
    await harness.callRpc("listSiblings", { source: storageSource, path: "shots/big.png" });
    expect(harness.sdk.callsTo("threads.storageLocation")).toHaveLength(1);
  });

  it("Semaphore removes aborted waiters without running them and enforces maxQueue", async () => {
    const sem = new Semaphore(1);
    let release!: () => void;
    const first = sem.run(() => new Promise<string>((resolve) => (release = () => resolve("first"))));
    const ac = new AbortController();
    let abortedRan = false;
    const cancelled = sem.run(
      async () => {
        abortedRan = true;
        return "cancelled";
      },
      { signal: ac.signal, maxQueue: 1 },
    );
    await expect(sem.run(async () => "overflow", { maxQueue: 1 })).rejects.toThrow(/busy/i);
    ac.abort();
    await expect(cancelled).rejects.toThrow();
    const after = sem.run(async () => "after", { maxQueue: 1 });
    release();
    expect(await first).toBe("first");
    expect(await after).toBe("after");
    expect(abortedRan).toBe(false);
    expect(sem.pending).toBe(0);
  });

  it("Semaphore transfers slots atomically without microtask limit violations or running aborted woken waiters (P1-9)", async () => {
    const sem = new Semaphore(1);
    let active = 0;
    let peak = 0;
    let releaseFirst!: () => void;
    const first = sem.run(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => (releaseFirst = resolve));
      active -= 1;
    });
    const abortedAfterWake = new AbortController();
    let abortedWaiterRan = false;
    const second = sem.run(
      async () => {
        abortedWaiterRan = true;
      },
      { signal: abortedAfterWake.signal },
    );
    const third = sem.run(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return "third";
    });
    // Schedule abort + newcomer strictly between `first`'s `finally` calling `wake()` (woken = true)
    // and `second`'s resumption microtask:
    //   releaseFirst() -> job A (`first` returns -> queues B1 `sem.run` finally)
    //   queueMicrotask  -> job A2 (runs after A, queues X right behind B1)
    //   B1 calls wake() -> queues C (`second` continuation) right behind X
    //   X runs while `second` owns the transferred slot but has not resumed yet.
    let pendingAtHandoff = -1;
    let newcomer!: Promise<string>;
    releaseFirst();
    queueMicrotask(() => {
      queueMicrotask(() => {
        pendingAtHandoff = sem.pending; // second (transferred active) + third (queued) === 2
        abortedAfterWake.abort(new DOMException("aborted after wake", "AbortError"));
        newcomer = sem.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await Promise.resolve();
          active -= 1;
          return "newcomer";
        });
      });
    });
    await first;
    await expect(second).rejects.toThrow(/aborted after wake/);
    expect(await Promise.all([third, newcomer])).toEqual(["third", "newcomer"]);
    expect(pendingAtHandoff).toBe(2);
    expect(abortedWaiterRan).toBe(false);
    expect(peak).toBe(1);
    expect(sem.pending).toBe(0);
  });

  it("Semaphore throws QueueBusyError on overflow, never poisoning failedVariants (P1-2)", async () => {
    const sem = new Semaphore(1);
    let release!: () => void;
    const hold = sem.run(() => new Promise<void>((resolve) => (release = resolve)));
    await expect(sem.run(async () => "x", { maxQueue: 0 })).rejects.toBeInstanceOf(QueueBusyError);
    release();
    await hold;

    // Also verify failed compat clears urls.compat in canCompat(), while QueueBusyError keeps it retryable.
    vi.mocked(transcode.detectTools).mockImplementation(async () => ({ ...transcode.NO_TOOLS, ffmpeg: true }));
    vi.mocked(transcode.transcodeCompat).mockResolvedValueOnce(false);
    const clip = path.join(storage, "shots", "fail-compat.mp4");
    fs.writeFileSync(clip, Buffer.alloc(512, 4));
    const harness = await load();
    try {
      const item = ((await harness.callRpc("resolvePrimary", { source: storageSource, path: "shots/fail-compat.mp4" })) as { item: MediaItem }).item;
      expect(item.urls.compat).toContain("variant=compat");
      expect((await harness.fetchHttp("GET", route(item.urls.compat!))).status).toBe(404);
      const after = ((await harness.callRpc("status", { id: item.id })) as { item: MediaItem }).item;
      expect(after.urls.compat).toBeNull();
    } finally {
      fs.rmSync(clip, { force: true });
    }
  });

  it("tracks slow non-native TIFF preview in buildItem().pending and returns 503 Retry-After until ready (P1-1)", async () => {
    vi.mocked(transcode.detectTools).mockImplementation(async () => ({ ...transcode.NO_TOOLS, sips: true }));
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    vi.mocked(transcode.makeImagePreview).mockImplementationOnce(async (_input, output) => {
      await gate;
      fs.writeFileSync(output, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
      return { tool: "mock" };
    });
    const tiff = path.join(storage, "shots", "slow.tiff");
    fs.writeFileSync(tiff, Buffer.alloc(1024));
    const harness = await load();
    try {
      const item = ((await harness.callRpc("resolvePrimary", { source: storageSource, path: "shots/slow.tiff" })) as { item: MediaItem }).item;
      const pendingRes = await harness.fetchHttp("GET", route(item.urls.preview!));
      expect(pendingRes.status).toBe(503);
      expect(pendingRes.headers.get("retry-after")).toBe("1");
      const mid = ((await harness.callRpc("status", { id: item.id })) as { item: MediaItem }).item;
      expect(mid.pending).toBe(true);
      finish();
      await new Promise((resolve) => setTimeout(resolve, 40));
      const done = ((await harness.callRpc("status", { id: item.id })) as { item: MediaItem }).item;
      expect(done.pending).toBe(false);
      expect((await harness.fetchHttp("GET", route(item.urls.preview!))).status).toBe(200);
    } finally {
      fs.rmSync(tiff, { force: true });
    }
  });

  it("ignores stale listFolder 504 rejections after a newer listing succeeds and protects HostHealth (P1-3)", async () => {
    const health = new HostHealth(15_000, 3);
    health.markLinkUp("h1", 2000);
    health.markLinkDown("h1", 1000); // started before recovery
    expect(health.isLinkDown("h1")).toBe(false);
    health.markLinkDown("h1", 2500); // started after recovery
    expect(health.isLinkDown("h1")).toBe(true);

    let failStale!: (err: Error) => void;
    let callNum = 0;
    const harness = await load({
      directory: () => {
        callNum += 1;
        if (callNum === 1) return new Promise((_resolve, reject) => (failStale = reject));
        return Promise.resolve({ entries: [{ name: "big.png", kind: "file" }, { name: "fresh.png", kind: "file" }] });
      },
    });
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(1_000);
    const first = (await harness.callRpc("listSiblings", { source: storageSource, path: "shots/big.png" })) as { items: SiblingStub[] };
    expect(first.items.map((e) => e.name)).toEqual(["big.png"]);
    // Advance past DIRECTORY_TTL_MS (10s); second listing succeeds cleanly.
    nowSpy.mockReturnValue(15_000);
    const second = (await harness.callRpc("listSiblings", { source: storageSource, path: "shots/big.png" })) as { items: SiblingStub[] };
    expect(second.items.map((e) => e.name)).toEqual(["big.png", "fresh.png"]);
    // Stale first listing now rejects with HTTP 504 — must NOT clobber cached fresh listing or trip linkCooldown.
    nowSpy.mockReturnValue(16_000);
    failStale(new Error("HTTP 504: Timed out waiting for command result"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const third = (await harness.callRpc("listSiblings", { source: storageSource, path: "shots/big.png" })) as { items: SiblingStub[] };
    expect(third.items.map((e) => e.name)).toEqual(["big.png", "fresh.png"]);
    expect(callNum).toBe(2);
  });

  it("errors pending ReadableStream readers when fileStream AbortSignal fires without reader.cancel() (P1-4)", async () => {
    const file = path.join(storage, "shots", "abort-read.bin");
    fs.writeFileSync(file, Buffer.alloc(512 * 1024, 9));
    const fd = await fs.promises.open(file, "r");
    const ac = new AbortController();
    const stream = fileStream(fd, { start: 0, end: 512 * 1024 - 1 }, ac.signal);
    const reader = stream.getReader();
    ac.abort(new Error("client disconnected"));
    await expect(
      Promise.race([
        (async () => {
          for (;;) {
            const { done } = await reader.read();
            if (done) return "done";
          }
        })(),
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error("reader hung")), 500)),
      ]),
    ).rejects.toThrow(/client disconnected/);
    fs.rmSync(file, { force: true });
  });

  it("returns 503/temp-307 on real conversion queue overflow and transient host errors without poisoning state (P1-2)", async () => {
    // Part A: Saturate local conversions semaphore (3 active + 24 queued = 27) and assert the 28th/29th hit QueueBusyError cleanly.
    vi.mocked(transcode.detectTools).mockImplementation(async () => ({ ...transcode.NO_TOOLS, sips: true }));
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => (unblock = resolve));
    let blocking = true;
    vi.mocked(transcode.makeImagePreview).mockImplementation(async (_input, output) => {
      if (blocking) await gate;
      fs.writeFileSync(output, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
      return { tool: "mock" };
    });
    const created: string[] = [];
    const jpegBuf = Buffer.alloc(300 * 1024, 0x11);
    try {
      const localHarness = await load();
      const fillerUrls: string[] = [];
      for (let i = 0; i < 27; i += 1) {
        const name = `sat-${i}.png`;
        const full = path.join(storage, "shots", name);
        fs.writeFileSync(full, png(100, 100, 300 * 1024));
        created.push(full);
        const item = ((await localHarness.callRpc("resolvePrimary", { source: storageSource, path: `shots/${name}` })) as { item: MediaItem }).item;
        fillerUrls.push(item.urls.preview!);
      }
      const extraPng = path.join(storage, "shots", "sat-over.png");
      const extraTiff = path.join(storage, "shots", "sat-over.tiff");
      fs.writeFileSync(extraPng, png(100, 100, 300 * 1024));
      fs.writeFileSync(extraTiff, jpegBuf);
      created.push(extraPng, extraTiff);
      const overPng = ((await localHarness.callRpc("resolvePrimary", { source: storageSource, path: "shots/sat-over.png" })) as { item: MediaItem }).item;
      const overTiff = ((await localHarness.callRpc("resolvePrimary", { source: storageSource, path: "shots/sat-over.tiff" })) as { item: MediaItem }).item;

      // Launch 27 blocked conversions so all 3 active slots + all 24 queue slots are occupied.
      const pendingFillers = fillerUrls.map((u) => localHarness.fetchHttp("GET", route(u)));
      await new Promise((resolve) => setTimeout(resolve, 40));

      const busyPng = await localHarness.fetchHttp("GET", route(overPng.urls.preview!));
      expect(busyPng.status).toBe(307);
      expect(busyPng.headers.get("cache-control")).toBe("no-store");
      const busyTiff = await localHarness.fetchHttp("GET", route(overTiff.urls.preview!));
      expect(busyTiff.status).toBe(503);
      expect(busyTiff.headers.get("retry-after")).toBe("1");

      blocking = false;
      unblock();
      await Promise.all(pendingFillers);
      // Neither item's `failedVariants` was poisoned: retrying now produces 200 previews.
      expect((await localHarness.fetchHttp("GET", route(overPng.urls.preview!))).status).toBe(200);
      expect((await localHarness.fetchHttp("GET", route(overTiff.urls.preview!))).status).toBe(200);
    } finally {
      blocking = false;
      unblock?.();
      for (const file of created) fs.rmSync(file, { force: true });
    }

    // Part B: Transient host RPC failure during remote preview() returns 503 Retry-After (non-native) without poisoning previewAttemptedVersion.
    const heicRemote = path.join(remoteDir, "transient.heic");
    fs.writeFileSync(heicRemote, Buffer.alloc(1024));
    try {
      const hSt = fs.statSync(heicRemote);
      const hVer = `${Math.floor(hSt.mtimeMs)}-${hSt.size}`;
      let hCalls = 0;
      const hHarness = await load({
        hostRpc: async () => {
          hCalls += 1;
          if (hCalls === 1) return { unchanged: true, version: hVer, sizeBytes: hSt.size, mtimeMs: Math.floor(hSt.mtimeMs) };
          if (hCalls === 2) throw new Error("transient rpc timeout");
          return {
            unchanged: false,
            version: hVer,
            sizeBytes: hSt.size,
            mtimeMs: Math.floor(hSt.mtimeMs),
            width: 1200,
            height: 900,
            preview: { base64: Buffer.from("heic-jpg").toString("base64"), mime: "image/jpeg", width: 1200, height: 900 },
          };
        },
      });
      const seeded = ((await hHarness.callRpc("resolvePrimary", { source: remoteSource, path: heicRemote })) as { item: MediaItem }).item;
      const firstTry = await hHarness.fetchHttp("GET", route(seeded.urls.preview!));
      expect(firstTry.status).toBe(503);
      expect(firstTry.headers.get("retry-after")).toBe("1");
      const secondTry = await hHarness.fetchHttp("GET", route(seeded.urls.preview!));
      expect(secondTry.status).toBe(200);
      expect(await secondTry.text()).toBe("heic-jpg");
      expect(hCalls).toBe(3);
    } finally {
      fs.rmSync(heicRemote, { force: true });
    }
  });

  it.skipIf(!hasFfmpeg)("batched makeSprite produces full 12-tile JPEG and cleans strip temp files", async () => {
    const actual = await vi.importActual<typeof import("../transcode.ts")>("../transcode.ts");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-sprite-"));
    try {
      const video = path.join(dir, "clip.mp4");
      const out = path.join(dir, "sprite.jpg");
      endMoovVideo(video);
      const meta = await actual.makeSprite(video, out, { durationSec: 2, width: 320, height: 180 });
      expect(meta).toEqual({ cols: 12, count: 12, thumbWidth: 160, thumbHeight: 90 });
      expect(fs.readdirSync(dir).filter((name) => name.includes(".sprite-"))).toEqual([]);
      expect(fs.statSync(out).size).toBeGreaterThan(1000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
