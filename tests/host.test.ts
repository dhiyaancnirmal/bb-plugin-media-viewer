import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import hostEntry from "../host.ts";
import * as transcode from "../transcode.ts";
import { endMoovVideo, hasFfmpeg, largePng, mp4, png } from "./fixtures.ts";

vi.mock("../transcode.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../transcode.ts")>();
  return { ...actual, detectTools: vi.fn(actual.detectTools), makeImagePreview: vi.fn(actual.makeImagePreview) };
});

let dir: string;
let harness: ReturnType<typeof makeHarness>;
const makeHarness = () =>
  experimental_createHostEntryHarness(hostEntry, { experimental_paths: { dataDir: path.join(dir, "data"), tempDir: path.join(dir, "tmp") } });

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-host-"));
  harness = makeHarness();
});
afterAll(async () => {
  await harness.experimental_dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, bytes: Uint8Array) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
};
const noTools = () => vi.mocked(transcode.detectTools).mockResolvedValueOnce(transcode.NO_TOOLS);
const previewInput = (file: string, knownVersion: string | null = null) => ({ path: file, rootDir: null, knownVersion, maxDim: 640, quality: 80, wantPreview: true });

describe("inspectAndPreview", () => {
  it("returns stat and dimensions, then answers a known version with zero payload", async () => {
    const file = write("shot.png", png(1200, 800, 100));
    const first = await harness.experimental_call("inspectAndPreview", previewInput(file));
    const stat = fs.statSync(file);
    expect(first).toMatchObject({ unchanged: false, width: 1200, height: 800, sizeBytes: 100, version: `${Math.floor(stat.mtimeMs)}-100`, preview: null });
    const second = await harness.experimental_call("inspectAndPreview", previewInput(file, first.version));
    expect(second).toEqual({ unchanged: true, version: first.version, sizeBytes: 100, mtimeMs: first.mtimeMs });
  });

  it("reports a rewritten file as changed", async () => {
    const file = write("again.png", png(10, 10, 100));
    const first = await harness.experimental_call("inspectAndPreview", previewInput(file));
    fs.writeFileSync(file, png(20, 10, 120));
    const second = await harness.experimental_call("inspectAndPreview", previewInput(file, first.version));
    expect(second).toMatchObject({ unchanged: false, width: 20, sizeBytes: 120 });
  });

  it("skips the preview without tools instead of failing", async () => {
    noTools();
    const file = write("big.png", png(4000, 3000, 400 * 1024));
    expect(await harness.experimental_call("inspectAndPreview", previewInput(file))).toMatchObject({ unchanged: false, width: 4000, preview: null });
  });

  it.skipIf(!hasFfmpeg)("makes a downscaled JPEG preview with real tools", async () => {
    const file = path.join(dir, "real.png");
    largePng(file);
    const result = await harness.experimental_call("inspectAndPreview", previewInput(file));
    if (result.unchanged) throw new Error("expected a fresh result");
    expect(result.width).toBe(1600);
    expect(result.preview).toMatchObject({ mime: "image/jpeg", width: 640, height: 480 });
    expect(Buffer.from(result.preview!.base64, "base64").length).toBeLessThan(fs.statSync(file).size);
    expect(fs.readdirSync(path.join(dir, "tmp"))).toEqual([]);
  });

  it("drops a preview no smaller than a PNG but keeps one for TIFF", async () => {
    const big = (_input: string, output: string) => fs.promises.writeFile(output, Buffer.alloc(400 * 1024)).then(() => ({ tool: "mock" }));
    for (const [name, kept] of [["huge.png", false], ["scan.tiff", true]] as const) {
      noTools();
      vi.mocked(transcode.makeImagePreview).mockImplementationOnce(big);
      const file = write(name, name.endsWith(".png") ? png(4000, 3000, 300 * 1024) : Buffer.alloc(300 * 1024));
      const result = await harness.experimental_call("inspectAndPreview", previewInput(file));
      if (result.unchanged) throw new Error("expected a fresh result");
      expect(Boolean(result.preview)).toBe(kept);
    }
  });

  it("refuses a symlink that escapes its root", async () => {
    const root = path.join(dir, "root");
    fs.mkdirSync(root, { recursive: true });
    const outside = write("secret.png", png(10, 10, 100));
    fs.symlinkSync(outside, path.join(root, "link.png"));
    await expect(harness.experimental_call("inspectAndPreview", { ...previewInput(path.join(root, "link.png")), rootDir: root })).rejects.toThrow(/outside/);
    await expect(harness.experimental_call("probeVideo", { path: path.join(root, "link.png"), rootDir: root, knownVersion: null, wantPoster: false })).rejects.toThrow(/outside/);
  });

  it("rejects relative and traversing paths at the contract boundary", async () => {
    await expect(harness.experimental_call("inspectAndPreview", previewInput("relative.png"))).rejects.toThrow();
    await expect(harness.experimental_call("inspectAndPreview", previewInput(`${dir}/../etc/passwd`))).rejects.toThrow();
  });
});

describe("probeVideo", () => {
  it("detects an end-of-file moov without any external tool", async () => {
    noTools();
    const file = write("clip.mp4", mp4(["ftyp", "free", "mdat", "moov"]));
    expect(await harness.experimental_call("probeVideo", { path: file, rootDir: null, knownVersion: null, wantPoster: true })).toMatchObject({
      unchanged: false,
      moovAtEnd: true,
      width: null,
      fps: null,
      poster: null,
    });
  });

  it.skipIf(!hasFfmpeg)("probes metadata and extracts a poster with real tools", async () => {
    const file = path.join(dir, "real.mp4");
    endMoovVideo(file);
    const result = await harness.experimental_call("probeVideo", { path: file, rootDir: null, knownVersion: null, wantPoster: true });
    expect(result).toMatchObject({ unchanged: false, moovAtEnd: true, width: 320, height: 180, fps: 50, codec: "h264" });
    if (result.unchanged) throw new Error("expected a fresh result");
    expect(result.durationSec).toBeCloseTo(2, 1);
    expect(result.poster?.mime).toBe("image/jpeg");
  });
});
