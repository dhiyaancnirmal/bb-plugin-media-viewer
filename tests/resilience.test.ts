import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost, type ExperimentalFakeHostRpcCall, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Semaphore } from "../cache.ts";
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
