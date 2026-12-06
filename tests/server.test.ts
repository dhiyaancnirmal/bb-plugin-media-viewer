import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost, type ExperimentalFakeHostRpcCall, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { inspectMp4Buffer } from "../mp4.ts";
import plugin, { type MediaItem, type SiblingStub } from "../server.ts";
import * as transcode from "../transcode.ts";
import { endMoovVideo, hasFfmpeg, mp4, png } from "./fixtures.ts";

vi.mock("../transcode.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../transcode.ts")>();
  // Server tests run without media tools unless a test opts in.
  return { ...actual, detectTools: vi.fn(async () => actual.NO_TOOLS), makeImagePreview: vi.fn(actual.makeImagePreview) };
});

const LOCAL = "host_local";
const REMOTE = "host_remote";
const THREAD = "thr_test";

let root: string;
let storage: string;
let remoteDir: string;
let upstream: http.Server;
let loopbackBaseUrl: string;
const upstreamHits: Array<{ url: string; range: string | undefined }> = [];
/** While set, whole-file reads (the background copy) wait for it; Range reads do not. */
let gate: Promise<void> | null = null;
const harnesses: FakePluginHarness[] = [];

/** Stands in for BB's own file routes: `/api/v1/hosts/<id>/files/<abs path>` with Range support. */
function startUpstream(): Promise<void> {
  upstream = http.createServer(async (request, response) => {
    if (gate && !request.headers.range) await gate;
    upstreamHits.push({ url: request.url ?? "", range: request.headers.range });
    const match = /^\/api\/v1\/hosts\/[^/]+\/files\/(.*)$/.exec(request.url ?? "");
    const file = match ? "/" + match[1].split("/").map(decodeURIComponent).join("/") : "";
    if (!file || !fs.existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    const data = fs.readFileSync(file);
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
      response.writeHead(206, { "content-range": `bytes ${start}-${end}/${data.length}`, "content-length": String(end - start + 1), "cache-control": "private, no-cache" });
      response.end(request.method === "HEAD" ? undefined : data.subarray(start, end + 1));
      return;
    }
    response.writeHead(200, { "content-length": String(data.length), "cache-control": "private, no-cache" });
    response.end(request.method === "HEAD" ? undefined : data);
  });
  return new Promise((resolve) =>
    upstream.listen(0, "127.0.0.1", () => {
      loopbackBaseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "media-server-"));
  storage = path.join(root, "storage");
  remoteDir = path.join(root, "remote");
  fs.mkdirSync(path.join(storage, "shots"), { recursive: true });
  fs.mkdirSync(remoteDir);
  fs.writeFileSync(path.join(storage, "shots", "10-last.png"), png(640, 480, 2000));
  fs.writeFileSync(path.join(storage, "shots", "2-second.mp4"), mp4(["ftyp", "free", "mdat", "moov"]));
  fs.writeFileSync(path.join(storage, "shots", "1-first.png"), png(3000, 2000, 300 * 1024));
  fs.writeFileSync(path.join(storage, "shots", "notes.txt"), "not media");
  fs.writeFileSync(path.join(storage, "shots", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  fs.writeFileSync(path.join(remoteDir, "clip.mp4"), Buffer.from(Array.from({ length: 50_000 }, (_, index) => index % 251)));
  fs.writeFileSync(path.join(remoteDir, "remote.png"), png(4000, 3000, 400 * 1024));
  await startUpstream();
});

afterEach(async () => {
  while (harnesses.length) await harnesses.pop()!.dispose();
  vi.restoreAllMocks();
  vi.mocked(transcode.detectTools).mockImplementation(async () => transcode.NO_TOOLS);
  upstreamHits.length = 0;
  gate = null;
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
        directory:
          options.directory ??
          (async ({ path: folder }: { path?: string }) => ({ entries: fs.readdirSync(folder!).map((name) => ({ name, kind: "file" })) })),
      },
    },
    experimental_callHostRpc:
      options.hostRpc ??
      (() => {
        throw new Error("host worker offline");
      }),
  });
  await plugin(bb);
  harnesses.push(harness);
  return harness;
}

const storageSource = { kind: "thread-storage" as const, threadId: THREAD, environmentId: null, projectId: null, hostId: null };
const remoteSource = { kind: "host" as const, threadId: null, environmentId: null, projectId: null, hostId: REMOTE };

const resolve = async (harness: FakePluginHarness, file: string, source: object = storageSource) =>
  ((await harness.callRpc("resolvePrimary", { source, path: file })) as { item: MediaItem }).item;

/** Item URLs are mounted under /api/v1/plugins/<id>/http; the harness routes the rest. */
const route = (url: string) => url.replace(/^\/api\/v1\/plugins\/[^/]+\/http/, "");
const get = (harness: FakePluginHarness, url: string, headers: Record<string, string> = {}) => harness.fetchHttp("GET", route(url), { headers });

async function waitFor<T>(check: () => Promise<T | null | undefined | false>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((done) => setTimeout(done, 20));
  }
}

describe("path confinement", () => {
  it.each([
    ["thread-storage escape", storageSource, "../secret.png"],
    ["nested escape", storageSource, "shots/../../secret.png"],
    ["absolute path on a relative source", storageSource, "/etc/passwd.png"],
    ["Windows drive on a relative source", storageSource, "C:/Windows/x.png"],
    ["null byte", storageSource, "shots/a\u0000.png"],
    ["relative path on a host source", remoteSource, "shots/a.png"],
    ["traversal on a host source", remoteSource, "/tmp/../etc/x.png"],
    ["non-media file", storageSource, "shots/notes.txt"],
  ])("rejects %s", async (_label, source, file) => {
    const harness = await load();
    await expect(harness.callRpc("resolvePrimary", { source, path: file })).rejects.toThrow();
  });
});

describe("resolvePrimary", () => {
  it("returns a local file's metadata without listing its folder", async () => {
    const harness = await load({ directory: () => new Promise(() => undefined) });
    const item = await resolve(harness, "shots/1-first.png");
    const stat = fs.statSync(path.join(storage, "shots", "1-first.png"));
    expect(item).toMatchObject({
      name: "1-first.png",
      kind: "image",
      width: 3000,
      height: 2000,
      sizeBytes: 300 * 1024,
      version: `${Math.floor(stat.mtimeMs)}-${stat.size}`,
      isLocalHost: true,
      hostLabel: "doji",
      cacheState: "hit",
      target: { kind: "thread-storage", threadId: THREAD, path: "shots/1-first.png" },
    });
    expect(item.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(item.urls.original).toMatch(/^\/api\/v1\/plugins\/media-viewer\/http\/media\?id=[\w-]{22}&variant=original&v=\d+-\d+$/);
    expect(item.urls.direct).toBe(`/api/v1/threads/${THREAD}/thread-storage/files/shots/1-first.png`);
    expect(harness.sdk.callsTo("hosts.directory")).toHaveLength(0);
  });

  it("keeps one handle per file, so URLs stay stable and cacheable", async () => {
    const harness = await load();
    const first = await resolve(harness, "shots/1-first.png");
    const second = await resolve(harness, "shots/1-first.png");
    expect(second.id).toBe(first.id);
    expect(second.urls.original).toBe(first.urls.original);
  });

  it("degrades cleanly without ffmpeg: end-moov video has no faststart, poster or compat", async () => {
    const harness = await load();
    const item = await resolve(harness, "shots/2-second.mp4");
    expect(item).toMatchObject({ kind: "video", moovAtEnd: true, fps: null, urls: { faststart: null, poster: null, compat: null, sprite: null } });
    expect((await get(harness, item.urls.original)).status).toBe(200);
    expect((await harness.fetchHttp("GET", route(item.urls.original).replace("variant=original", "variant=poster"))).status).toBe(404);
  });

  it("without tools a large image has no preview URL, and the preview variant redirects to the original", async () => {
    const harness = await load();
    const item = await resolve(harness, "shots/1-first.png");
    expect(item.urls.preview).toBeNull();
    const response = await harness.fetchHttp("GET", route(item.urls.original).replace("variant=original", "variant=preview"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(item.urls.original);
  });
});

describe("local safety and previews", () => {
  it("refuses a file that symlinks out of thread storage", async () => {
    const secret = path.join(root, "secret.png");
    fs.writeFileSync(secret, png(10, 10, 100));
    fs.symlinkSync(secret, path.join(storage, "shots", "escape.png"));
    const harness = await load();
    try {
      await expect(resolve(harness, "shots/escape.png")).rejects.toThrow(/outside its folder/);
    } finally {
      fs.rmSync(path.join(storage, "shots", "escape.png"));
    }
  });

  it("refuses a versioned local URL after the file changes", async () => {
    const file = path.join(storage, "shots", "edit.png");
    fs.writeFileSync(file, png(10, 10, 100));
    const harness = await load();
    try {
      const item = await resolve(harness, "shots/edit.png");
      fs.writeFileSync(file, png(10, 10, 120));
      expect((await get(harness, item.urls.original)).status).toBe(410);
    } finally {
      fs.rmSync(file);
    }
  });

  it("keeps a TIFF preview even when it is bigger than the file, but drops one for PNG", async () => {
    vi.mocked(transcode.detectTools).mockImplementation(async () => ({ ...transcode.NO_TOOLS, sips: true }));
    vi.mocked(transcode.makeImagePreview).mockImplementation(async (_input, output) => {
      fs.writeFileSync(output, Buffer.alloc(400 * 1024));
      return { tool: "mock" };
    });
    const tiff = path.join(storage, "shots", "scan.tiff");
    fs.writeFileSync(tiff, Buffer.alloc(300 * 1024));
    const harness = await load();
    try {
      expect((await get(harness, (await resolve(harness, "shots/scan.tiff")).urls.preview!)).status).toBe(200);
      expect((await get(harness, (await resolve(harness, "shots/1-first.png")).urls.preview!)).status).toBe(307);
    } finally {
      fs.rmSync(tiff);
    }
  });
});

describe("listSiblings", () => {
  it("only mints handles for a window around the opened file", async () => {
    const folder = path.join(storage, "many");
    fs.mkdirSync(folder, { recursive: true });
    for (let index = 0; index < 300; index++) fs.writeFileSync(path.join(folder, `${String(index).padStart(3, "0")}.png`), png(4, 4, 80));
    const harness = await load();
    const { items, index } = (await harness.callRpc("listSiblings", { source: storageSource, path: "many/000.png" })) as { items: SiblingStub[]; index: number };
    expect(index).toBe(0);
    expect(items).toHaveLength(300);
    expect(items.filter((entry) => entry.id).length).toBe(121);
    expect(items[200]).toMatchObject({ id: null, previewUrl: null, originalUrl: null, path: "many/200.png" });
    fs.rmSync(folder, { recursive: true });
  });

  it("lists the folder's media in natural order with lightweight stubs", async () => {
    const harness = await load();
    const listing = (await harness.callRpc("listSiblings", { source: storageSource, path: "shots/2-second.mp4" })) as { items: SiblingStub[]; index: number };
    expect(listing.items.map((entry) => entry.name)).toEqual(["1-first.png", "2-second.mp4", "10-last.png", "logo.svg"]);
    expect(listing.index).toBe(1);
    expect(listing.items[0]).toMatchObject({ kind: "image", path: "shots/1-first.png" });
    expect(listing.items[0].previewUrl).toContain("variant=preview");
    expect(listing.items[1].previewUrl).toContain("variant=poster");
    // Stubs never stat or probe: no version in their URLs yet.
    expect(listing.items[2].originalUrl).not.toContain("&v=");
  });

  it("still returns the file itself when the listing fails", async () => {
    const harness = await load({ directory: async () => Promise.reject(new Error("offline")) });
    const listing = (await harness.callRpc("listSiblings", { source: storageSource, path: "shots/1-first.png" })) as { items: SiblingStub[]; index: number };
    expect(listing.items.map((entry) => entry.name)).toEqual(["1-first.png"]);
  });
});

describe("/media route", () => {
  it("is registered for GET and HEAD with local auth only", async () => {
    const harness = await load();
    expect(harness.registrations.httpRoutes.map(({ method, path: routePath, auth }) => `${method} ${routePath} ${auth}`).sort()).toEqual([
      "GET /media local",
      "HEAD /media local",
    ]);
  });

  it("accepts only server-issued ids and allowlisted variants, never paths", async () => {
    const harness = await load();
    const item = await resolve(harness, "shots/1-first.png");
    const base = route(item.urls.original);
    const status = async (url: string) => (await harness.fetchHttp("GET", url)).status;
    expect(await status("/media?path=/etc/passwd")).toBe(400);
    expect(await status("/media?id=../../etc/passwd")).toBe(400);
    expect(await status(`/media?id=${"A".repeat(22)}`)).toBe(404);
    expect(await status(base.replace("variant=original", "variant=thumbnail"))).toBe(400);
    expect(await status(base.replace(/v=[^&]+/, "v=../../x"))).toBe(400);
    expect(await status(`${base}&path=/etc/passwd`)).toBe(200);
  });

  it("serves 200, 206, 304, 416 and HEAD with immutable caching on versioned URLs", async () => {
    const harness = await load();
    const item = await resolve(harness, "shots/1-first.png");
    const bytes = fs.readFileSync(path.join(storage, "shots", "1-first.png"));

    const full = await get(harness, item.urls.original);
    expect(full.status).toBe(200);
    expect(Buffer.from(await full.arrayBuffer()).equals(bytes)).toBe(true);
    expect(full.headers.get("content-type")).toBe("image/png");
    expect(full.headers.get("x-content-type-options")).toBe("nosniff");
    expect(full.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    const etag = full.headers.get("etag")!;
    expect(etag).toBe(`"${item.version}"`);

    const partial = await get(harness, item.urls.original, { range: "bytes=16-23" });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 16-23/${bytes.length}`);
    expect(Buffer.from(await partial.arrayBuffer())).toEqual(bytes.subarray(16, 24));

    expect((await get(harness, item.urls.original, { "if-none-match": etag })).status).toBe(304);
    const unsatisfiable = await get(harness, item.urls.original, { range: `bytes=${bytes.length}-` });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("content-range")).toBe(`bytes */${bytes.length}`);

    // Hono answers HEAD through GET routes, so the fake cannot reach a HEAD
    // route; call the registered HEAD handler the way BB's router would.
    const headRoute = harness.registrations.httpRoutes.find((entry) => entry.method === "HEAD")!;
    const headRequest = new Request(`http://bb.test${item.urls.original}`, { method: "HEAD" });
    const head = await headRoute.handler({ req: { raw: headRequest } } as unknown as Parameters<typeof headRoute.handler>[0]);
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(bytes.length));
    expect(await head.text()).toBe("");

    const unversioned = await harness.fetchHttp("GET", route(item.urls.original).replace(/&v=[^&]+/, ""));
    expect(unversioned.headers.get("cache-control")).toBe("private, max-age=60");
  });

  it("sandboxes SVG so scripts in it never run", async () => {
    const harness = await load();
    const item = await resolve(harness, "shots/logo.svg");
    const response = await get(harness, item.urls.original);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
    expect(item.urls.preview).toBeNull();
  });

  it("answers 404 for handles from before a reload, so the app re-resolves", async () => {
    const harness = await load();
    const item = await resolve(harness, "shots/1-first.png");
    const reloaded = await harness.reload(plugin);
    harnesses.push(reloaded.harness);
    expect((await get(reloaded.harness, item.urls.original)).status).toBe(404);
    await expect(reloaded.harness.callRpc("status", { id: item.id })).rejects.toThrow(/expired/);
  });
});

describe("remote files", () => {
  const remoteVideo = () => path.join(remoteDir, "clip.mp4");

  function hostWorker(calls: ExperimentalFakeHostRpcCall[] = []) {
    return (call: ExperimentalFakeHostRpcCall) => {
      calls.push(call);
      const input = call.input as { path: string; knownVersion: string | null };
      const stat = fs.statSync(input.path);
      const version = `${Math.floor(stat.mtimeMs)}-${stat.size}`;
      const base = { version, sizeBytes: stat.size, mtimeMs: Math.floor(stat.mtimeMs) };
      if (input.knownVersion === version) return { unchanged: true, ...base };
      if (call.method === "probeVideo") {
        return { unchanged: false, ...base, moovAtEnd: false, width: 320, height: 180, durationSec: 2, fps: 50, codec: "h264", poster: { base64: Buffer.from("poster").toString("base64"), mime: "image/jpeg" } };
      }
      return { unchanged: false, ...base, width: 4000, height: 3000, preview: { base64: Buffer.from("tiny-jpeg").toString("base64"), mime: "image/jpeg", width: 1920, height: 1440 } };
    };
  }

  it("proxies Range requests until the raw copy lands, then serves identical bytes from the cache", async () => {
    let open!: () => void;
    gate = new Promise((done) => (open = done));
    const harness = await load({ hostRpc: hostWorker() });
    const item = await resolve(harness, remoteVideo(), remoteSource);
    expect(item).toMatchObject({ isLocalHost: false, hostLabel: "Macbook", fps: 50, width: 320 });
    expect(item.target).toEqual({ kind: "host", hostId: REMOTE, path: remoteVideo() });
    const bytes = fs.readFileSync(remoteVideo());
    const range = { range: "bytes=1000-1999" };

    // Cold: the copy is held back, so this range is proxied.
    const cold = await get(harness, item.urls.original, range);
    expect(cold.status).toBe(206);
    const coldBytes = Buffer.from(await cold.arrayBuffer());
    expect(upstreamHits.at(-1)).toMatchObject({ range: "bytes=1000-1999" });
    open();

    // resolvePrimary already started the background copy; wait for it.
    const cached = await waitFor(async () => {
      const { item: next } = (await harness.callRpc("status", { id: item.id })) as { item: MediaItem };
      return next.cacheState === "hit" && next;
    });
    expect(cached.urls.original).toBe(item.urls.original);
    const before = upstreamHits.length;
    const fromCache = await get(harness, item.urls.original, range);
    expect(fromCache.status).toBe(206);
    const warmBytes = Buffer.from(await fromCache.arrayBuffer());
    expect(warmBytes.equals(bytes.subarray(1000, 2000))).toBe(true);
    expect(warmBytes.equals(coldBytes)).toBe(true);
    expect(fromCache.headers.get("etag")).toBe(cold.headers.get("etag"));
    expect(upstreamHits.length).toBe(before);

    const poster = await get(harness, item.urls.poster!);
    expect(poster.status).toBe(200);
    expect(await poster.text()).toBe("poster");
  });

  it("streams through BB's route when the file is not cached yet", async () => {
    const harness = await load({ hostRpc: hostWorker() });
    await harness.setSettings({ maxIngestMb: 10 });
    const big = path.join(remoteDir, "big.mp4");
    fs.writeFileSync(big, Buffer.alloc(11 * 1024 * 1024, 3));
    const item = await resolve(harness, big, remoteSource);
    const response = await get(harness, item.urls.original, { range: "bytes=0-9" });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 0-9/${11 * 1024 * 1024}`);
    expect(response.headers.get("etag")).toBe(`"${item.version}"`);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.alloc(10, 3));
    expect(upstreamHits.at(-1)).toMatchObject({ range: "bytes=0-9" });
    expect(item.cacheState).toBe("pass-through");
  });

  it("gets a remote image's size and preview in one host round trip, then revalidates with zero payload", async () => {
    const calls: ExperimentalFakeHostRpcCall[] = [];
    const harness = await load({ hostRpc: hostWorker(calls) });
    const file = path.join(remoteDir, "remote.png");
    const item = await resolve(harness, file, remoteSource);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "inspectAndPreview", hostId: REMOTE, input: { path: file, knownVersion: null, wantPreview: true } });
    expect(item).toMatchObject({ width: 4000, height: 3000, cacheState: "hit", previewMaxDim: 1920 });
    const preview = await get(harness, item.urls.preview!);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-type")).toBe("image/jpeg");
    expect(await preview.text()).toBe("tiny-jpeg");

    // Within two seconds a repeat open skips the host entirely.
    await resolve(harness, file, remoteSource);
    expect(calls).toHaveLength(1);
    // After that it revalidates with the known version and gets `unchanged`.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000);
    const again = await resolve(harness, file, remoteSource);
    expect(calls[1]).toMatchObject({ input: { knownVersion: item.version } });
    expect(again).toMatchObject({ version: item.version, width: 4000, urls: { preview: item.urls.preview } });
  });

  it("answers quickly when the remote machine is slow, then fills in through status", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((done) => (answer = done));
    const slow = hostWorker();
    const harness = await load({ hostRpc: async (call) => (await answered, slow(call)) });
    const started = Date.now();
    const item = await resolve(harness, remoteVideo(), remoteSource);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(item).toMatchObject({ version: null, pending: true, urls: { compat: null } });
    answer();
    const filled = await waitFor(async () => {
      const { item: next } = (await harness.callRpc("status", { id: item.id })) as { item: MediaItem };
      return next.version && next;
    });
    expect(filled).toMatchObject({ width: 320, fps: 50 });
  });

  it("only offers a browser-compatible transcode it can actually make", async () => {
    vi.mocked(transcode.detectTools).mockImplementation(async () => ({ ...transcode.NO_TOOLS, ffmpeg: true, ffprobe: true }));
    const harness = await load({ hostRpc: hostWorker() });
    await harness.setSettings({ maxIngestMb: 10 });
    const big = path.join(remoteDir, "too-big.mp4");
    fs.writeFileSync(big, Buffer.alloc(11 * 1024 * 1024, 3));
    expect((await resolve(harness, big, remoteSource)).urls.compat).toBeNull();
    gate = new Promise(() => undefined); // keep the small one uncached: still eligible.
    expect((await resolve(harness, remoteVideo(), remoteSource)).urls.compat).toMatch(/variant=compat/);
  });

  it("refuses a versioned URL once the file has changed instead of mixing versions", async () => {
    const harness = await load({ hostRpc: hostWorker() });
    await harness.setSettings({ maxIngestMb: 10 }); // over the ingest limit: always proxied
    const file = path.join(remoteDir, "changing.mp4");
    fs.writeFileSync(file, Buffer.alloc(11 * 1024 * 1024, 1));
    const item = await resolve(harness, file, remoteSource);
    fs.writeFileSync(file, Buffer.alloc(11 * 1024 * 1024 + 10, 2));
    expect((await get(harness, item.urls.original, { range: "bytes=0-9" })).status).toBe(410);
  });

  it("falls back to streaming when the host worker is unavailable", async () => {
    const harness = await load();
    const file = path.join(remoteDir, "remote.png");
    const item = await resolve(harness, file, remoteSource);
    expect(item).toMatchObject({ version: null, width: null, cacheState: "pass-through" });
    const response = await get(harness, item.urls.original);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, max-age=60");
    expect((await response.arrayBuffer()).byteLength).toBe(400 * 1024);
    const preview = await get(harness, item.urls.preview!);
    expect(preview.status).toBe(307);
  });
});

describe.skipIf(!hasFfmpeg)("with ffmpeg", () => {
  it("remuxes a local end-moov video to faststart under its own URL and makes a poster", async () => {
    const actual = await vi.importActual<typeof import("../transcode.ts")>("../transcode.ts");
    vi.mocked(transcode.detectTools).mockImplementation(actual.detectTools);
    const file = path.join(storage, "shots", "real.mp4");
    endMoovVideo(file);
    try {
      const harness = await load();
      const item = await resolve(harness, "shots/real.mp4");
      expect(item).toMatchObject({ moovAtEnd: true, fps: 50, width: 320, height: 180, codec: "h264" });
      expect(item.urls.faststart).toContain("variant=faststart");
      expect(item.urls.compat).toContain("variant=compat");

      const remuxed = Buffer.from(await (await get(harness, item.urls.faststart!)).arrayBuffer());
      expect((await inspectMp4Buffer(remuxed)).moovAtEnd).toBe(false);
      // The original URL still serves the original bytes, layout untouched.
      const original = Buffer.from(await (await get(harness, item.urls.original)).arrayBuffer());
      expect(original.equals(fs.readFileSync(file))).toBe(true);
      expect((await inspectMp4Buffer(original)).moovAtEnd).toBe(true);

      const poster = await get(harness, item.urls.poster!);
      expect(poster.headers.get("content-type")).toBe("image/jpeg");
      const sprite = await waitFor(async () => {
        const { item: next } = (await harness.callRpc("status", { id: item.id })) as { item: MediaItem };
        return next.urls.sprite ? next : null;
      });
      expect(sprite.spriteMeta).toEqual({ cols: 12, count: 12, thumbWidth: 160, thumbHeight: 90 });
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it("serves a cached versioned faststart range with no host round trip, even after the freshness window", async () => {
    const actual = await vi.importActual<typeof import("../transcode.ts")>("../transcode.ts");
    vi.mocked(transcode.detectTools).mockImplementation(actual.detectTools);
    const file = path.join(remoteDir, "seek.mp4");
    endMoovVideo(file);
    const calls: ExperimentalFakeHostRpcCall[] = [];
    const harness = await load({
      hostRpc: (call) => {
        calls.push(call);
        const stat = fs.statSync(file);
        const base = { version: `${Math.floor(stat.mtimeMs)}-${stat.size}`, sizeBytes: stat.size, mtimeMs: Math.floor(stat.mtimeMs) };
        if ((call.input as { knownVersion: string | null }).knownVersion === base.version) return { unchanged: true, ...base };
        return { unchanged: false, ...base, moovAtEnd: true, width: 320, height: 180, durationSec: 2, fps: 50, codec: "h264", poster: null };
      },
    });
    try {
      const item = await resolve(harness, file, remoteSource);
      const ready = await waitFor(async () => {
        const { item: next } = (await harness.callRpc("status", { id: item.id })) as { item: MediaItem };
        return next.urls.faststart ? next : null;
      }, 15_000);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
      const before = calls.length;
      const response = await get(harness, ready.urls.faststart!, { range: "bytes=0-99" });
      expect(response.status).toBe(206);
      expect((await response.arrayBuffer()).byteLength).toBe(100);
      expect(calls.length).toBe(before);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});
