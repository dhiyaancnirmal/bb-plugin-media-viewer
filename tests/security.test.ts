import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import hostEntry from "../host.ts";
import { MAX_PREVIEW_BYTES } from "../host-contract.ts";
import { imageDimensions } from "../media.ts";
import { inspectMp4Buffer } from "../mp4.ts";
import { absolutePath, assertLoopbackUrl, detectMagicMime, isSafeFileName, openRegularFile, relativePath, resolveSafeMime } from "../security.ts";
import plugin, { type MediaItem, type SiblingStub } from "../server.ts";
import * as transcode from "../transcode.ts";
import { hasFfmpeg, png } from "./fixtures.ts";

vi.mock("../transcode.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../transcode.ts")>();
  return { ...actual, detectTools: vi.fn(async () => actual.NO_TOOLS), makeImagePreview: vi.fn(actual.makeImagePreview) };
});

const LOCAL = "host_local";
const REMOTE = "host_remote";
const THREAD = "thr_sec";
const storageSource = { kind: "thread-storage" as const, threadId: THREAD, environmentId: null, projectId: null, hostId: null };
const localHostSource = { kind: "host" as const, threadId: null, environmentId: null, projectId: null, hostId: LOCAL };
const remoteSource = { kind: "host" as const, threadId: null, environmentId: null, projectId: null, hostId: REMOTE };
const route = (url: string) => url.replace(/^\/api\/v1\/plugins\/[^/]+\/http/, "");

let root: string;
let storage: string;
let remoteDir: string;
let upstream: http.Server;
let loopbackBaseUrl: string;
let upstreamMode: "normal" | "chunked" | "split-svg" = "normal";
const harnesses: FakePluginHarness[] = [];

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "media-sec-"));
  storage = path.join(root, "storage");
  remoteDir = path.join(root, "remote");
  fs.mkdirSync(path.join(storage, "shots"), { recursive: true });
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.writeFileSync(path.join(storage, "shots", "ok.png"), png(32, 32, 128));
  upstream = http.createServer((req, res) => {
    const match = /^\/api\/v1\/hosts\/[^/]+\/files\/(.*)$/.exec(req.url ?? "");
    const file = match ? "/" + match[1].split("/").map(decodeURIComponent).join("/") : "";
    if (!file || !fs.existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    const data = fs.readFileSync(file);
    if (upstreamMode === "chunked") {
      // Deliberately omit Content-Length (Transfer-Encoding: chunked).
      res.writeHead(200, { "cache-control": "private, no-cache" });
      res.write(data.subarray(0, 16));
      setTimeout(() => res.end(data.subarray(16)), 5);
      return;
    }
    if (upstreamMode === "split-svg") {
      res.writeHead(200, { "content-length": String(data.length) });
      res.write(data.subarray(0, 8));
      setTimeout(() => res.end(data.subarray(8)), 5);
      return;
    }
    res.writeHead(200, { "content-length": String(data.length) });
    res.end(req.method === "HEAD" ? undefined : data);
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", () => {
      loopbackBaseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
      resolve();
    }),
  );
});

afterEach(async () => {
  upstreamMode = "normal";
  while (harnesses.length) await harnesses.pop()!.dispose();
  vi.restoreAllMocks();
  vi.mocked(transcode.detectTools).mockImplementation(async () => transcode.NO_TOOLS);
});

afterAll(() => {
  upstream.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function load(options: { hostRpc?: () => unknown; directory?: () => Promise<unknown> } = {}) {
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
        directory: options.directory ?? (async () => ({ entries: [{ name: "ok.png", kind: "file" }] })),
      },
    },
    experimental_callHostRpc:
      options.hostRpc ??
      (() => {
        throw new Error("offline");
      }),
  });
  await plugin(bb);
  harnesses.push(harness);
  return harness;
}

describe("adversarial path fuzzing", () => {
  it.each([
    "",
    ".",
    "..",
    "../a.png",
    "a/../../b.png",
    "a\\..\\..\\b.png",
    "/etc/passwd.png",
    "\\etc\\passwd.png",
    "C:/x.png",
    "d:\\x.png",
    "shots/a.png/",
    "shots/a\u0000.png",
    "shots/a\r\n.png",
    "shots/a\u001f.png",
    "shots/a\u007f.png",
    "shots/a\u0085.png",
    "shots/a\u009b.png",
  ])("relativePath rejects %j", (candidate) => {
    expect(() => relativePath(candidate)).toThrow();
  });

  it.each([
    "",
    "/",
    "relative.png",
    "/tmp/../etc/passwd.png",
    "/tmp\\..\\etc\\passwd.png",
    "/tmp/sub\\..\\..\\x.png",
    "/tmp/a.png/",
    "/tmp/a\u0000.png",
    "/tmp/a\n.png",
    "/tmp/a\u007f.png",
    "/tmp/a\u009b.png",
  ])("absolutePath rejects %j", (candidate) => {
    expect(() => absolutePath(candidate)).toThrow();
  });

  it("isSafeFileName rejects separators, traversal and control chars while accepting benign names", () => {
    for (const bad of ["", ".", "..", "../a.png", "a/b.png", "a\\b.png", "a\0.png", "a\n.png", "a\u0085.png"]) {
      expect(isSafeFileName(bad)).toBe(false);
    }
    for (const good of ["shot.png", "100%2d[1].png", "屏幕截图 (2).webp", "my..file.jpg"]) {
      expect(isSafeFileName(good)).toBe(true);
    }
  });

  it("strips traversal/nested entry names returned by a hostile directory listing", async () => {
    const harness = await load({
      directory: async () => ({
        entries: [
          { name: "../../etc/passwd.png", kind: "file" },
          { name: "sub/nested.png", kind: "file" },
          { name: "bad\\slash.png", kind: "file" },
          { name: "null\u0000.png", kind: "file" },
          { name: "ok.png", kind: "file" },
        ],
      }),
    });
    const res = (await harness.callRpc("listSiblings", { source: storageSource, path: "shots/ok.png" })) as { items: SiblingStub[] };
    expect(res.items.map((item) => item.name)).toEqual(["ok.png"]);
  });

  it("isolates unconfined host handles from confined thread-storage handles for the same path", async () => {
    const outside = path.join(root, "outside-secret.png");
    const link = path.join(storage, "shots", "cross-root.png");
    fs.writeFileSync(outside, png(16, 16, 100));
    fs.symlinkSync(outside, link);
    const harness = await load();
    try {
      // Unconfined host source resolves fine.
      const hostItem = ((await harness.callRpc("resolvePrimary", { source: localHostSource, path: link })) as { item: MediaItem }).item;
      expect((await harness.fetchHttp("GET", route(hostItem.urls.original))).status).toBe(200);
      // Confined thread-storage source MUST NOT alias the unconfined handle.
      await expect(harness.callRpc("resolvePrimary", { source: storageSource, path: "shots/cross-root.png" })).rejects.toThrow(/outside its folder/);
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(outside, { force: true });
    }
  });

  it("blocks a symlink stub minted via listSiblings when fetched directly", async () => {
    const outside = path.join(root, "stub-secret.png");
    const link = path.join(storage, "shots", "stub-link.png");
    fs.writeFileSync(outside, png(16, 16, 100));
    fs.symlinkSync(outside, link);
    const harness = await load({
      directory: async () => ({
        entries: [
          { name: "ok.png", kind: "file" },
          { name: "stub-link.png", kind: "file" },
        ],
      }),
    });
    try {
      const listing = (await harness.callRpc("listSiblings", { source: storageSource, path: "shots/ok.png" })) as { items: SiblingStub[] };
      const evil = listing.items.find((entry) => entry.name === "stub-link.png")!;
      expect((await harness.fetchHttp("GET", route(evil.previewUrl!))).status).toBe(403);
      expect((await harness.fetchHttp("GET", route(evil.originalUrl!))).status).toBe(403);
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(outside, { force: true });
    }
  });

  it("assertLoopbackUrl blocks protocol-relative and off-origin URLs", () => {
    expect(assertLoopbackUrl("/api/v1/hosts/h/files/a.png", "http://127.0.0.1:38886").href).toBe("http://127.0.0.1:38886/api/v1/hosts/h/files/a.png");
    for (const bad of ["//evil.com/x.png", "http://evil.com/x.png", "/api/v1/\r\nHost:evil", "relative.png"]) {
      expect(() => assertLoopbackUrl(bad, "http://127.0.0.1:38886")).toThrow();
    }
  });
});

describe("FIFO and O_NOFOLLOW protection", () => {
  it("refuses a symlink at openRegularFile (O_NOFOLLOW)", async () => {
    const target = path.join(root, "real-target.png");
    const link = path.join(root, "direct-link.png");
    fs.writeFileSync(target, png(4, 4, 64));
    fs.symlinkSync(target, link);
    try {
      await expect(openRegularFile(link)).rejects.toMatchObject({ code: "ELOOP" });
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(target, { force: true });
    }
  });

  it.skipIf(process.platform === "win32")("rejects a FIFO named pipe without hanging", async () => {
    const fifo = path.join(storage, "shots", "hang.png");
    execFileSync("mkfifo", [fifo]);
    const harness = await load();
    try {
      const started = Date.now();
      await expect(harness.callRpc("resolvePrimary", { source: storageSource, path: "shots/hang.png" })).rejects.toThrow(/not a file/i);
      expect(Date.now() - started).toBeLessThan(500);
    } finally {
      fs.rmSync(fifo, { force: true });
    }
  });
});

describe("MIME spoofing defense", () => {
  it.each([
    ["HTML doctype as PNG", "evil.png", Buffer.from("<!DOCTYPE html><html><script>alert(1)</script></html>")],
    ["script tag as JPG", "evil.jpg", Buffer.from("  \n<script>alert(1)</script>")],
    ["SVG as PNG", "evil.png", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ["PHP as WEBP", "evil.webp", Buffer.from("<?php system('id'); ?>")],
    ["PDF as PNG", "evil.png", Buffer.from("%PDF-1.7\n1 0 obj")],
    ["ELF binary as MP4", "evil.mp4", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0])],
    ["Mach-O binary as MP3", "evil.mp3", Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])],
    ["PE/MZ binary as GIF", "evil.gif", Buffer.from("MZ\x90\x00\x03\x00\x00\x00")],
    ["ZIP archive as PNG", "evil.png", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])],
    ["shell shebang as JPG", "evil.jpg", Buffer.from("#!/bin/sh\nrm -rf /")],
    ["HLS #EXTM3U playlist as MP4", "evil.mp4", Buffer.from("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:1,\nfile:///etc/passwd\n")],
    ["ffconcat script as MP4", "evil.mp4", Buffer.from("ffconcat version 1.0\nfile file:///etc/passwd\n")],
    ["PLS playlist as MP3", "evil.mp3", Buffer.from("[playlist]\nFile1=file:///etc/passwd\n")],
    ["HTML disguised as SVG", "evil.svg", Buffer.from("<!DOCTYPE html><html><script>alert(1)</script></html>")],
    ["PNG bytes disguised as SVG", "evil.svg", Buffer.from(png(8, 8, 64))],
    ["PNG bytes disguised as MP4", "evil.mp4", Buffer.from(png(8, 8, 64))],
    ["WAV bytes disguised as PNG", "evil.png", Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ")],
  ])("rejects %s", (_label, file, bytes) => {
    expect(resolveSafeMime(bytes, file).ok).toBe(false);
  });

  it("normalizes mismatched raster image header to canonical MIME and accepts BOM+XML SVG", () => {
    const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
    expect(resolveSafeMime(jpegHeader, "renamed.png")).toEqual({ ok: true, mime: "image/jpeg" });
    const bomSvg = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<?xml version="1.0"?><!-- note --><!DOCTYPE svg><svg viewBox="0 0 1 1"/>')]);
    expect(resolveSafeMime(bomSvg, "icon.svg")).toEqual({ ok: true, mime: "image/svg+xml" });
  });

  it("classifies 256/512-byte ISO-BMFF boxes before ICO, requires ICO count > 0, and inspects compatible brands for mif1/miaf (P1-6)", () => {
    // 256-byte ftyp box starts with 00 00 01 00 — must NOT be mistaken for ICO.
    const mp4Box256 = Buffer.alloc(32);
    mp4Box256.writeUInt32BE(256, 0);
    mp4Box256.write("ftypisom", 4, "ascii");
    expect(detectMagicMime(mp4Box256)).toBe("video/mp4");
    expect(resolveSafeMime(mp4Box256, "clip.mp4")).toEqual({ ok: true, mime: "video/mp4" });

    // 512-byte legacy QuickTime wide/free box starts with 00 00 02 00.
    const movBox512 = Buffer.alloc(16);
    movBox512.writeUInt32BE(512, 0);
    movBox512.write("wide", 4, "ascii");
    expect(detectMagicMime(movBox512)).toBe("video/mp4");
    expect(resolveSafeMime(movBox512, "legacy.mov")).toEqual({ ok: true, mime: "video/quicktime" });

    // Real ICO with count=1 vs malformed ICO with count=0.
    expect(detectMagicMime(Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]))).toBe("image/x-icon");
    expect(detectMagicMime(Buffer.from([0x00, 0x00, 0x01, 0x00, 0x00, 0x00]))).toBeNull();

    // AVIF with generic major brand `mif1` and compatible brand `avif` at bytes 20..23.
    const mif1Avif = Buffer.alloc(24);
    mif1Avif.writeUInt32BE(24, 0);
    mif1Avif.write("ftypmif1", 4, "ascii");
    mif1Avif.write("miafavif", 16, "ascii");
    expect(detectMagicMime(mif1Avif)).toBe("image/avif");
    expect(resolveSafeMime(mif1Avif, "photo.avif")).toEqual({ ok: true, mime: "image/avif" });

    // HEIC with generic major brand `miaf` and compatible brand `heic`.
    const miafHeic = Buffer.alloc(24);
    miafHeic.writeUInt32BE(24, 0);
    miafHeic.write("ftypmiaf", 4, "ascii");
    miafHeic.write("mif1heic", 16, "ascii");
    expect(detectMagicMime(miafHeic)).toBe("image/heic");
    expect(resolveSafeMime(miafHeic, "photo.heic")).toEqual({ ok: true, mime: "image/heic" });
  });

  it("blocks spoofed remote files signaled by host worker and rejects spoofed remote ingest before caching/ffprobe (P1-8)", async () => {
    vi.mocked(transcode.detectTools).mockImplementation(async () => ({ ...transcode.NO_TOOLS, ffmpeg: true, ffprobe: true }));
    const spoofVideo = path.join(remoteDir, "spoof.mp4");
    const payload = Buffer.from("#EXTM3U\n#EXT-X-VERSION:3\nfile:///etc/hosts\n");
    fs.writeFileSync(spoofVideo, payload);
    const st = fs.statSync(spoofVideo);
    const probeSpy = vi.spyOn(transcode, "probeVideo");

    // Case A: real host entry flags `spoofed: true` -> server sets handle.spoofed, skips ingest, returns 415 even on mid-file Range.
    const hostHarness = experimental_createHostEntryHarness(hostEntry, {
      experimental_paths: { dataDir: path.join(root, "hdata"), tempDir: path.join(root, "htmp") },
    });
    const hostOut = await hostHarness.experimental_call("probeVideo", { path: spoofVideo, rootDir: null, knownVersion: null, wantPoster: true });
    expect(hostOut).toMatchObject({ unchanged: false, spoofed: true, poster: null });
    await hostHarness.experimental_dispose();

    const harnessA = await load({ hostRpc: () => hostOut });
    const itemA = ((await harnessA.callRpc("resolvePrimary", { source: remoteSource, path: spoofVideo })) as { item: MediaItem }).item;
    expect(itemA.urls.poster).toBeNull();
    expect(itemA.urls.compat).toBeNull();
    expect((await harnessA.fetchHttp("GET", route(itemA.urls.original), { headers: { range: "bytes=5-15" } })).status).toBe(415);
    expect(await harnessA.callRpc("cacheStats", {})).toMatchObject({ entries: 0 });

    // Case B: even if a worker omits `spoofed`, ingest() verifies magic bytes before committing or running probeLocal/ffprobe.
    const harnessB = await load({
      hostRpc: () => ({
        unchanged: false,
        version: `${Math.floor(st.mtimeMs)}-${st.size}`,
        sizeBytes: st.size,
        mtimeMs: Math.floor(st.mtimeMs),
        moovAtEnd: false,
        width: 320,
        height: 180,
        durationSec: 1,
        fps: 30,
        codec: "h264",
        poster: null,
      }),
    });
    const itemB = ((await harnessB.callRpc("resolvePrimary", { source: remoteSource, path: spoofVideo })) as { item: MediaItem }).item;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await harnessB.callRpc("cacheStats", {})).toMatchObject({ entries: 0 });
    expect(probeSpy).not.toHaveBeenCalled();
    expect((await harnessB.fetchHttp("GET", route(itemB.urls.original), { headers: { range: "bytes=5-15" } })).status).toBe(415);
    fs.rmSync(spoofVideo, { force: true });
  });

  it.skipIf(!hasFfmpeg)("ffprobe/ffmpeg reject ffconcat playlist via -format_whitelist (P1-7)", async () => {
    const actual = await vi.importActual<typeof import("../transcode.ts")>("../transcode.ts");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-wl-"));
    try {
      const playlist = path.join(dir, "evil.mp4");
      const out = path.join(dir, "poster.jpg");
      fs.writeFileSync(playlist, "ffconcat version 1.0\nfile file:///etc/hosts\n");
      expect(await actual.probeVideo(playlist)).toBeNull();
      expect(await actual.extractPoster(playlist, out)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns 415 on local spoofed HTML-as-PNG and never runs image conversion tools on it", async () => {
    vi.mocked(transcode.detectTools).mockImplementation(async () => ({ ...transcode.NO_TOOLS, sips: true, ffmpeg: true }));
    const spoof = path.join(storage, "shots", "spoof.png");
    fs.writeFileSync(spoof, "<!DOCTYPE html><html><script>alert(1)</script></html>" + " ".repeat(300 * 1024));
    const harness = await load();
    try {
      const item = ((await harness.callRpc("resolvePrimary", { source: storageSource, path: "shots/spoof.png" })) as { item: MediaItem }).item;
      expect(item.urls.preview).toBeNull();
      const origRes = await harness.fetchHttp("GET", route(item.urls.original));
      expect(origRes.status).toBe(415);
      expect(origRes.headers.get("x-content-type-options")).toBe("nosniff");
      const prevRes = await harness.fetchHttp("GET", route(item.urls.original).replace("variant=original", "variant=preview"));
      expect(prevRes.status).toBe(415);
      expect(transcode.makeImagePreview).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(spoof, { force: true });
    }
  });

  it("returns 415 on uncached remote proxied spoofed HTML-as-PNG, and serves split-chunk SVG & chunked PNG properly", async () => {
    const spoof = path.join(remoteDir, "remote-spoof.png");
    const svg = path.join(remoteDir, "split.svg");
    const chunkedPng = path.join(remoteDir, "chunked.png");
    fs.writeFileSync(spoof, "<html><script>alert(1)</script></html>");
    fs.writeFileSync(svg, '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
    const pngBytes = Buffer.from(png(64, 64, 512));
    fs.writeFileSync(chunkedPng, pngBytes);
    const harness = await load();
    try {
      const spoofItem = ((await harness.callRpc("resolvePrimary", { source: remoteSource, path: spoof })) as { item: MediaItem }).item;
      expect((await harness.fetchHttp("GET", route(spoofItem.urls.original))).status).toBe(415);

      upstreamMode = "split-svg";
      const svgItem = ((await harness.callRpc("resolvePrimary", { source: remoteSource, path: svg })) as { item: MediaItem }).item;
      const svgRes = await harness.fetchHttp("GET", route(svgItem.urls.original));
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");
      expect(svgRes.headers.get("content-security-policy")).toBe("sandbox");
      expect(await svgRes.text()).toContain("<rect");

      // Chunked 200 OK without Content-Length must NOT falsely return 410 (Number(null) === 0 bug).
      upstreamMode = "chunked";
      const chunkedHarness = await load({
        hostRpc: () => {
          const st = fs.statSync(chunkedPng);
          return { unchanged: false, version: `${Math.floor(st.mtimeMs)}-${st.size}`, sizeBytes: st.size, mtimeMs: Math.floor(st.mtimeMs), width: 64, height: 64, preview: null };
        },
      });
      const pngItem = ((await chunkedHarness.callRpc("resolvePrimary", { source: remoteSource, path: chunkedPng })) as { item: MediaItem }).item;
      const pngRes = await chunkedHarness.fetchHttp("GET", route(pngItem.urls.original));
      expect(pngRes.status).toBe(200);
      expect(Buffer.from(await pngRes.arrayBuffer()).equals(pngBytes)).toBe(true);
    } finally {
      fs.rmSync(spoof, { force: true });
      fs.rmSync(svg, { force: true });
      fs.rmSync(chunkedPng, { force: true });
    }
  });

  it("rejects spoofed text/html MIME returned by a compromised host worker", async () => {
    const file = path.join(remoteDir, "bad-worker.png");
    fs.writeFileSync(file, png(100, 100, 300 * 1024));
    const harness = await load({
      hostRpc: () => {
        const st = fs.statSync(file);
        return {
          unchanged: false,
          version: `${Math.floor(st.mtimeMs)}-${st.size}`,
          sizeBytes: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
          width: 100,
          height: 100,
          preview: { base64: Buffer.from("<script>alert(1)</script>").toString("base64"), mime: "text/html", width: 100, height: 100 },
        };
      },
    });
    try {
      const item = ((await harness.callRpc("resolvePrimary", { source: remoteSource, path: file })) as { item: MediaItem }).item;
      const prev = await harness.fetchHttp("GET", route(item.urls.original).replace("variant=original", "variant=preview"));
      // Compromised worker output is rejected at contract validation and never served as text/html.
      expect(prev.status).toBe(307);
      expect(prev.headers.get("content-type") ?? "").not.toContain("text/html");
      expect(await harness.callRpc("cacheStats", {})).toMatchObject({ entries: 0 });
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});

describe("host worker bounds & parser edge cases", () => {
  it("drops oversized host previews (> MAX_PREVIEW_BYTES) via stat before reading and rejects control chars in contract", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-host-sec-"));
    const harness = experimental_createHostEntryHarness(hostEntry, {
      experimental_paths: { dataDir: path.join(dir, "data"), tempDir: path.join(dir, "tmp") },
    });
    try {
      const tiff = path.join(dir, "huge.tiff");
      fs.writeFileSync(tiff, Buffer.alloc(300 * 1024));
      vi.mocked(transcode.makeImagePreview).mockImplementationOnce(async (_input, output) => {
        // Sparse-ish write over MAX_PREVIEW_BYTES.
        const fd = fs.openSync(output, "w");
        fs.ftruncateSync(fd, MAX_PREVIEW_BYTES + 1024);
        fs.closeSync(fd);
        return { tool: "mock" };
      });
      const result = await harness.experimental_call("inspectAndPreview", {
        path: tiff,
        rootDir: null,
        knownVersion: null,
        maxDim: 1920,
        quality: 82,
        wantPreview: true,
      });
      expect(result.unchanged).toBe(false);
      if (!result.unchanged) expect(result.preview).toBeNull();
      // Backslash and control-char paths rejected at contract boundary.
      await expect(
        harness.experimental_call("inspectAndPreview", { path: "/tmp\\..\\etc\\x.png", rootDir: null, knownVersion: null, maxDim: 640, quality: 80, wantPreview: false }),
      ).rejects.toThrow();
      await expect(
        harness.experimental_call("inspectAndPreview", { path: "/tmp/a\nb.png", rootDir: null, knownVersion: null, maxDim: 640, quality: 80, wantPreview: false }),
      ).rejects.toThrow();
    } finally {
      await harness.experimental_dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles corrupt JPEG lengths, BMP Int32 min, 0x0 PNG and 64-bit MP4 largesize overflow safely", async () => {
    expect(imageDimensions(png(0, 100))).toBeNull();
    const badJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 8, 0, 10, 0, 10]);
    expect(imageDimensions(badJpeg)).toBeNull();
    const sosJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd0, 0xff, 0xda, 0x00, 0x08, 0, 0, 0, 0]);
    expect(imageDimensions(sosJpeg)).toBeNull();
    const minBmp = new Uint8Array(26);
    minBmp[0] = 0x42;
    minBmp[1] = 0x4d;
    new DataView(minBmp.buffer).setInt32(18, -2147483648, true);
    new DataView(minBmp.buffer).setInt32(22, 10, true);
    expect(imageDimensions(minBmp)).toBeNull();

    const overflowMp4 = new Uint8Array(16);
    const view = new DataView(overflowMp4.buffer);
    view.setUint32(0, 1);
    overflowMp4.set(new TextEncoder().encode("ftyp"), 4);
    view.setUint32(8, 0xffffffff);
    view.setUint32(12, 0xffffffff);
    expect(await inspectMp4Buffer(overflowMp4, Number.MAX_SAFE_INTEGER)).toMatchObject({ isMp4: true, moovAtEnd: null });
  });

  it.skipIf(!hasFfmpeg)("makeImagePreview handles filenames containing %2d with real ffmpeg", async () => {
    const actual = await vi.importActual<typeof import("../transcode.ts")>("../transcode.ts");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-pct-"));
    try {
      const input = path.join(dir, "shot%2d[1].png");
      const output = path.join(dir, "out.jpg");
      execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=10", "-frames:v", "1", "-update", "1", input]);
      const res = await actual.makeImagePreview(input, output, { maxDim: 160, quality: 80, tools: { ...actual.NO_TOOLS, ffmpeg: true } });
      expect(res).toEqual({ tool: "ffmpeg" });
      expect(fs.statSync(output).size).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
