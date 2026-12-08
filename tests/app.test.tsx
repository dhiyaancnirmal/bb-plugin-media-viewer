// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginFileOpenerProps, PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { MediaItem, SiblingStub, rpcContract } from "../server.ts";
import { VideoControls } from "../ui/VideoControls.tsx";

beforeAll(() => {
  // jsdom lacks these browser APIs.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  HTMLImageElement.prototype.decode ??= () => Promise.resolve();
});

const url = (id: string, variant: string) => `/api/v1/plugins/media-viewer/http/media?id=${id}&variant=${variant}&v=1-2`;

function item(name: string, overrides: Partial<MediaItem> = {}): MediaItem {
  const id = name.replace(/\W/g, "").padEnd(22, "x").slice(0, 22);
  return {
    id,
    name,
    kind: "image",
    version: "1-2",
    sizeBytes: 2_600_000,
    width: 4000,
    height: 3000,
    durationSec: null,
    fps: null,
    codec: null,
    moovAtEnd: null,
    hostLabel: "Macbook",
    isLocalHost: false,
    cacheState: "hit",
    urls: { original: url(id, "original"), preview: url(id, "preview"), faststart: null, poster: null, sprite: null, compat: null, direct: `/api/v1/hosts/h/files/${name}` },
    previewMaxDim: 1920,
    spriteMeta: null,
    pending: false,
    target: { kind: "thread-storage", threadId: "thr_1", path: `shots/${name}` },
    ...overrides,
  };
}

const names = ["a.png", "b.png", "c.mp4"];
const stubs: SiblingStub[] = names.map((name) => {
  const resolved = item(name);
  return { id: resolved.id, name, kind: name.endsWith("mp4") ? "video" : "image", path: `shots/${name}`, target: resolved.target, previewUrl: resolved.urls.preview, originalUrl: resolved.urls.original };
});

const source = { kind: "thread-storage" as const, threadId: "thr_1", environmentId: null, projectId: null };

async function openPanel(rpc: Record<string, unknown> = {}, path = "shots/a.png") {
  const app = await loadPluginApp(() => import("../app.tsx"));
  const opener = app.fileOpeners[0];
  const calls: Array<{ method: string; input: unknown }> = [];
  const handlers = {
    resolvePrimary: async (input: { path: string }) => {
      calls.push({ method: "resolvePrimary", input });
      const name = input.path.split("/").pop()!;
      return { item: item(name, name.endsWith("mp4") ? { kind: "video", width: 320, height: 180, fps: 50, urls: { ...item(name).urls, preview: null } } : {}) };
    },
    listSiblings: async () => ({ items: stubs, index: 0 }),
    prefetch: async (input: { ids: string[] }) => (calls.push({ method: "prefetch", input }), { queued: input.ids.length }),
    status: async () => ({ item: item("a.png") }),
    cacheStats: async () => ({ entries: 0, bytes: 0, hits: 0, misses: 0, maxBytes: 0, backgroundJobs: 0 }),
    clearCache: async () => ({ entries: 0, bytes: 0 }),
    ...rpc,
  };
  const view = renderSlot<PluginFileOpenerProps, typeof rpcContract>(opener, { path, source, Original: () => <div>BB preview</div> }, {
    rpc: handlers as never,
    pluginId: "media-viewer",
  });
  return { view, calls };
}

describe("right-panel viewer", () => {
  it("shows the preview at its known size, then steps through the folder", async () => {
    const { calls } = await openPanel();
    const image = await screen.findByRole("img", { name: "a.png" });
    expect(image.getAttribute("src")).toContain("variant=preview");
    expect(screen.getByText("4000 × 3000")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Preview" })).toBeTruthy();
    await screen.findByText("1 / 3");

    fireEvent.keyDown(image, { key: "ArrowRight" });
    expect(await screen.findByRole("img", { name: "b.png" })).toBeTruthy();
    expect(calls.filter((call) => call.method === "resolvePrimary").map((call) => (call.input as { path: string }).path)).toContain("shots/b.png");
    await waitFor(() => expect(calls.some((call) => call.method === "prefetch")).toBe(true));
  });

  it("steps and closes with the filmstrip open when scrollIntoView returns a promise, as in Chromium", async () => {
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function () {
      return Promise.resolve();
    } as unknown as typeof original;
    try {
      const { view } = await openPanel();
      // Earlier tests leave their panels mounted; look only inside this one.
      const panel = within(view.container);
      const image = await panel.findByRole("img", { name: "a.png" });
      await panel.findByText("1 / 3");
      fireEvent.click(panel.getByRole("button", { name: "Show filmstrip" }));
      expect(panel.getByRole("listbox", { name: "Files in this folder" })).toBeTruthy();

      fireEvent.keyDown(image, { key: "ArrowRight" });
      expect(await panel.findByRole("img", { name: "b.png" })).toBeTruthy();
      expect(panel.getByRole("option", { name: "b.png" }).getAttribute("aria-selected")).toBe("true");
      expect(() => view.unmount()).not.toThrow();
    } finally {
      Element.prototype.scrollIntoView = original;
      window.localStorage.removeItem("media-viewer:filmstrip");
    }
  });

  it("opens the info popover with I and closes it with Escape", async () => {
    await openPanel();
    const image = await screen.findByRole("img", { name: "a.png" });
    fireEvent.keyDown(image, { key: "i" });
    const dialog = await screen.findByRole("dialog", { name: "Details for a.png" });
    expect(dialog.textContent).toContain("2.5 MB");
    expect(dialog.textContent).toContain("Macbook");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("offers BB's own preview when the file cannot be opened", async () => {
    // A path no earlier test resolved: the item cache would otherwise show the last good copy.
    await openPanel({ resolvePrimary: async () => Promise.reject(new Error("gone")) }, "shots/missing.png");
    const fallback = await screen.findByRole("button", { name: "Use BB's preview" });
    await act(async () => fireEvent.click(fallback));
    expect(screen.getByText("BB preview")).toBeTruthy();
  });
});

describe("::media directive", () => {
  it("reserves its final height from the file type before anything loads, and shows the caption", async () => {
    const app = await loadPluginApp(() => import("../app.tsx"));
    const directive = app.messageDirectives[0];
    const props = (attributes: Record<string, string>): PluginMessageDirectiveProps =>
      ({ attributes, source: "", message: { threadId: "thr_1" }, openWorkspaceFile: null }) as unknown as PluginMessageDirectiveProps;
    const pending = { resolvePrimary: () => new Promise(() => undefined), listSiblings: () => new Promise(() => undefined) };
    const { container, unmount } = renderSlot(directive, props({ file: "/tmp/shot.png", height: "400", caption: "Login, after" }), { rpc: pending as never });
    expect((container.querySelector("figure > div") as HTMLElement).style.height).toBe("400px");
    expect(screen.getByText("Login, after").tagName).toBe("FIGCAPTION");
    unmount();
    const audio = renderSlot(directive, props({ file: "/tmp/voice.m4a" }), { rpc: pending as never });
    expect((audio.container.querySelector("figure > div") as HTMLElement).style.height).toBe("168px");
  });
});

describe("scrub bar", () => {
  /** Just enough of a media element: seeks complete when the test says so. */
  class FakeMedia extends EventTarget {
    paused = false;
    muted = false;
    volume = 1;
    playbackRate = 1;
    loop = false;
    duration = 10;
    seeking = false;
    buffered = { length: 0, start: () => 0, end: () => 0 };
    plays = 0;
    time = 0;
    get currentTime() {
      return this.time;
    }
    set currentTime(value: number) {
      this.time = value;
      this.seeking = true;
    }
    pause() {
      this.paused = true;
    }
    play() {
      this.paused = false;
      this.plays += 1;
      return Promise.resolve();
    }
    land() {
      this.seeking = false;
      this.dispatchEvent(new Event("seeked"));
    }
  }

  function setup() {
    const media = new FakeMedia();
    render(<VideoControls media={media as unknown as HTMLMediaElement} isVideo fps={30} durationHint={10} sprite={null} />);
    const slider = screen.getByRole("slider", { name: "Seek" });
    slider.getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 10, right: 100, bottom: 10, x: 0, y: 0, toJSON: () => ({}) });
    slider.setPointerCapture = () => undefined;
    // jsdom has no PointerEvent; a MouseEvent carries clientX the same way.
    const pointer = (type: "pointerdown" | "pointerup", pointerId: number, clientX: number) =>
      act(() => {
        const event = new MouseEvent(type, { bubbles: true, clientX, button: 0 });
        Object.defineProperty(event, "pointerId", { value: pointerId });
        slider.dispatchEvent(event);
      });
    return { media, down: (id: number, x: number) => pointer("pointerdown", id, x), up: (id: number, x: number) => pointer("pointerup", id, x) };
  }
  afterEach(cleanup);

  it("resumes only after the release seek lands, and not when a newer scrub took over", () => {
    const { media, down, up } = setup();
    down(1, 50);
    expect(media.paused).toBe(true);
    up(1, 50);
    expect(media.currentTime).toBe(5);
    expect(media.plays).toBe(0);
    act(() => media.land());
    expect(media.plays).toBe(1);

    // A second scrub starts before the first release's seek lands: the stale `seeked` must not resume.
    down(2, 20);
    up(2, 20);
    down(3, 80);
    act(() => media.land());
    expect(media.plays).toBe(1);
    up(3, 80);
    act(() => media.land());
    expect(media.plays).toBe(2);
  });

  it("resumes at once when released where playback already is", () => {
    const { media, down, up } = setup();
    media.time = 5;
    down(1, 50);
    media.seeking = false; // the coalesced drag seek already landed
    up(1, 50);
    expect(media.plays).toBe(1);
  });
});
