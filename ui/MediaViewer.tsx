// The viewer shared by the right panel and the inline `::media` directive:
// toolbar, zoomable stage, playback controls, filmstrip and shortcuts.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { clock, mediaKind, needsConversion } from "../media.ts";
import type { Target } from "../server.ts";
import { absolute, canvasFrom, copyPixels, useLocalFlag, useViewerData, type MediaItem, type MediaSource, type SiblingStub } from "./hooks.ts";
import { InfoPopover } from "./InfoPopover.tsx";
import { PanZoomStage, type Backdrop, type Size, type StageHandle } from "./PanZoomStage.tsx";
import { icons, Spinner, TextButton, ToolButton } from "./primitives.tsx";
import { stepMedia, VideoControls } from "./VideoControls.tsx";

const STEP = 1.25;
const JUMP_SECONDS = 5;
const BACKDROP_ORDER: Backdrop[] = ["checker", "dark", "light"];
const BACKDROP_NAMES: Record<Backdrop, string> = { checker: "Checkerboard", dark: "Dark", light: "Light" };
const BACKDROP_KEY = "media-viewer:backdrop";

export type InlineOptions = { start: number | null; loop: boolean; muted: boolean; autoplay: boolean };

type Props = {
  source: MediaSource | null;
  path: string;
  inline: boolean;
  options?: InlineOptions;
  onOpenInPanel?: (target: Target) => void;
  /** Panel only: hand the file back to BB's own preview. */
  onUseBbPreview?: () => void;
};

type Candidate = { url: string; label: string };

/** URLs to try, best first. Each keeps its own byte layout for its whole life. */
function candidates(item: MediaItem): Candidate[] {
  const list: Array<Candidate | null> =
    item.kind === "image"
      ? [item.urls.preview ? { url: item.urls.preview, label: "Preview" } : null, { url: item.urls.original, label: "Original" }]
      : item.kind === "video"
        ? [
            item.urls.faststart ? { url: item.urls.faststart, label: "Original (fast start)" } : null,
            { url: item.urls.original, label: "Original" },
            item.urls.compat ? { url: item.urls.compat, label: "Converted for this browser" } : null,
          ]
        : [{ url: item.urls.original, label: "Original" }];
  list.push({ url: item.urls.direct, label: "Original (via BB)" });
  return list.filter((entry): entry is Candidate => entry !== null).map((entry) => ({ ...entry, url: absolute(entry.url) }));
}

function readBackdrop(): Backdrop {
  try {
    const stored = window.localStorage.getItem(BACKDROP_KEY);
    return BACKDROP_ORDER.includes(stored as Backdrop) ? (stored as Backdrop) : "checker";
  } catch {
    return "checker";
  }
}

/** Owns one media element and tears its stream down on unmount, so no range requests linger. */
function MediaElement(props: {
  kind: "video" | "audio";
  src: string;
  poster?: string;
  options?: InlineOptions;
  onElement: (element: HTMLMediaElement | null) => void;
  onSize: (size: Size) => void;
  onReady: () => void;
  onError: () => void;
}) {
  const ref = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const { onElement, options } = props;
  useEffect(() => {
    const element = ref.current!;
    onElement(element);
    if (options?.loop) element.loop = true;
    if (options?.muted) element.muted = true;
    return () => {
      onElement(null);
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  }, [onElement]); // eslint-disable-line react-hooks/exhaustive-deps
  const started = useRef(false);
  const onLoadedMetadata = (event: React.SyntheticEvent<HTMLMediaElement>) => {
    const element = event.currentTarget;
    if (element instanceof HTMLVideoElement && element.videoWidth) props.onSize({ width: element.videoWidth, height: element.videoHeight });
    if (started.current) return;
    started.current = true;
    if (options?.start && options.start > 0) element.currentTime = Math.min(options.start, element.duration || options.start);
    if (options?.autoplay) {
      void element.play().catch(() => {
        // Browsers allow muted autoplay; retry muted once.
        element.muted = true;
        void element.play().catch(() => undefined);
      });
    }
  };
  if (props.kind === "audio") {
    return <audio ref={ref} src={props.src} preload="metadata" onLoadedMetadata={onLoadedMetadata} onLoadedData={props.onReady} onError={props.onError} />;
  }
  return (
        <video
      ref={ref}
      src={props.src}
      poster={props.poster}
      playsInline
      preload="metadata"
      disablePictureInPicture={false}
      className="block size-full object-scale-down"
      onLoadedMetadata={onLoadedMetadata}
      onLoadedData={props.onReady}
      onError={props.onError}
    />
  );
}

function Filmstrip({ items, index, onPick }: { items: SiblingStub[]; index: number; onPick: (index: number) => void }) {
  const current = useRef<HTMLButtonElement>(null);
  // Block body: Chromium's scrollIntoView returns a Promise, which React would call as the cleanup.
  useEffect(() => {
    current.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [index]);
  return (
    <div role="listbox" aria-label="Files in this folder" aria-orientation="horizontal" className="flex h-16 shrink-0 gap-1.5 overflow-x-auto overscroll-x-contain border-t border-border bg-background px-2 py-1.5">
      {items.map((entry, position) => {
        const selected = position === index;
        return (
          <button
            key={entry.path}
            ref={selected ? current : undefined}
            type="button"
            role="option"
            aria-selected={selected}
            title={entry.name}
            onClick={() => onPick(position)}
            className={`relative aspect-square h-full shrink-0 cursor-pointer overflow-hidden rounded-md bg-muted outline-none transition-[box-shadow,opacity] duration-150 focus-visible:ring-2 focus-visible:ring-ring ${
              selected ? "ring-2 ring-foreground" : "opacity-70 hover:opacity-100"
            }`}
          >
            {entry.previewUrl ? (
              <img src={absolute(entry.previewUrl)} alt="" loading="lazy" decoding="async" draggable={false} className="size-full object-cover" />
            ) : (
              <span className="flex size-full items-center justify-center text-muted-foreground [&_svg]:size-5">{entry.kind === "audio" ? icons.music : null}</span>
            )}
            <span className="sr-only">{entry.name}</span>
          </button>
        );
      })}
    </div>
  );
}

function Notice({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "error" }) {
  return (
    <div role={tone === "error" ? "alert" : "status"} className={`flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center text-sm ${tone === "error" ? "text-destructive" : "text-muted-foreground"}`}>
      {children}
    </div>
  );
}

export function MediaViewer({ source, path, inline, options, onOpenInPanel, onUseBbPreview }: Props) {
  const data = useViewerData(source, path, { inline });
  const { item, siblings, index } = data;
  const kind = item?.kind ?? mediaKind(data.name) ?? "image";
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<StageHandle>(null);
  const scaleLabel = useRef<HTMLSpanElement>(null);
  const infoButton = useRef<HTMLButtonElement>(null);
  const infoId = useId();

  // Which candidate URL is playing, per item version.
  const itemKey = item ? `${item.id}|${item.version}` : "";
  const sources = useMemo(() => (item ? candidates(item) : []), [itemKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [attempt, setAttempt] = useState<{ key: string; index: number; failed: boolean }>({ key: "", index: 0, failed: false });
  const current = attempt.key === itemKey ? attempt : { key: itemKey, index: 0, failed: false };
  const candidate = sources[current.index] ?? null;
  const recovered = useRef<string | null>(null);

  const [loadedSize, setLoadedSize] = useState<{ src: string; size: Size } | null>(null);
  const [readySrc, setReadySrc] = useState<string | null>(null);
  const [upgraded, setUpgraded] = useState<{ key: string; url: string } | null>(null);
  const upgrade = useRef<string | null>(null);
  const [upgrading, setUpgrading] = useState<string | null>(null);
  const [rotation, setRotation] = useState(0);
  const [backdrop, setBackdrop] = useState<Backdrop>(readBackdrop);
  const [filmstrip, setFilmstrip] = useLocalFlag("media-viewer:filmstrip", false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [media, setMedia] = useState<HTMLMediaElement | null>(null);

  const display = upgraded?.key === itemKey ? upgraded.url : (candidate?.url ?? null);
  const showing = upgraded?.key === itemKey ? "Original" : (candidate?.label ?? "—");

  // Known dimensions first (zero layout shift), then whatever the element
  // reports. A preview's pixels are not the file's, so they only size the layout.
  const loaded = loadedSize?.src === display ? loadedSize.size : null;
  const width = item?.width ?? (showing === "Preview" ? null : loaded?.width);
  const height = item?.height ?? (showing === "Preview" ? null : loaded?.height);
  const natural = useMemo(() => (width && height ? { width, height } : null), [width, height]);
  const layoutSize = natural ?? loaded;
  const ready = readySrc !== null && readySrc === display;

  useEffect(() => {
    setRotation(0);
  }, [item?.id]);

  // Preview → original, decoded offscreen and swapped without moving the view.
  const startUpgrade = useCallback(() => {
    if (!item || item.kind !== "image" || candidate?.label !== "Preview") return;
    if (upgrade.current === itemKey) return;
    upgrade.current = itemKey;
    const key = itemKey;
    setUpgrading(key);
    const url = absolute(item.urls.original);
    const image = new Image();
    image.src = url;
    image.decode().then(
      () => {
        setUpgrading(null);
        setUpgraded({ key, url });
      },
      () => {
        // Let a later zoom or click try again.
        if (upgrade.current === key) upgrade.current = null;
        setUpgrading(null);
      },
    );
  }, [item, itemKey, candidate?.label]);

  // Stable for the stage: reading refs keeps the stage's effects from re-running.
  const upgradeCheck = useRef<(scale: number) => void>(() => undefined);
  upgradeCheck.current = (scale) => {
    if (!item?.previewMaxDim || !layoutSize || candidate?.label !== "Preview") return;
    // Without the file's size, assume the preview was downscaled: past 1:1 it runs out of pixels.
    const coverage = natural ? item.previewMaxDim / Math.max(natural.width, natural.height) : 1;
    if (scale * (window.devicePixelRatio || 1) > coverage * 1.05) startUpgrade();
  };
  const onScale = useCallback((scale: number) => upgradeCheck.current(scale), []);

  const [variantWaiting, setVariantWaiting] = useState(false);
  const [variantRetry, setVariantRetry] = useState(0);
  const isWaitableCompat = candidate?.label === "Converted for this browser";
  const isWaitablePreview = candidate?.label === "Preview" && Boolean(item && needsConversion(item.name));

  const advanceCandidate = useCallback(() => {
    setAttempt((previous) => {
      const base = previous.key === itemKey ? previous : { key: itemKey, index: 0, failed: false };
      return base.index + 1 < sources.length ? { ...base, index: base.index + 1 } : { ...base, failed: true };
    });
  }, [itemKey, sources.length]);

  useEffect(() => {
    setVariantWaiting(false);
    setVariantRetry(0);
  }, [itemKey, current.index]);

  // Once a background compat transcode or non-native preview finishes (or polling stops), retry once or advance.
  useEffect(() => {
    if (!variantWaiting || !item || item.pending) return;
    setVariantWaiting(false);
    const stillAvailable = isWaitableCompat ? Boolean(item.urls.compat) : isWaitablePreview ? Boolean(item.urls.preview) : false;
    if (stillAvailable) setVariantRetry((count) => count + 1);
    else advanceCandidate();
  }, [variantWaiting, item, isWaitableCompat, isWaitablePreview, advanceCandidate]);

  const fail = useCallback(async () => {
    if (!item) return;
    // Background compat transcodes and HEIC/TIFF previews return 503 while running so HTTP handlers stay sub-second;
    // check status once: wait while `pending`, or retry immediately if the job finished right before `pollStatus()`.
    if ((isWaitableCompat || isWaitablePreview) && variantRetry === 0) {
      const latest = await data.pollStatus();
      if (latest?.pending) {
        setVariantWaiting(true);
        return;
      }
      const stillAvailable = latest ? (isWaitableCompat ? Boolean(latest.urls.compat) : Boolean(latest.urls.preview)) : false;
      if (stillAvailable) {
        setVariantRetry(1);
        return;
      }
    }
    // A plugin reload forgets media handles; mint a new one once.
    if (recovered.current !== itemKey) {
      recovered.current = itemKey;
      if (await data.recover()) return;
    }
    advanceCandidate();
  }, [item, itemKey, isWaitableCompat, isWaitablePreview, variantRetry, data, advanceCandidate]);

  const onMediaElement = useCallback((element: HTMLMediaElement | null) => setMedia(element), []);

  // Fullscreen follows the document, including Escape.
  useEffect(() => {
    const update = () => setFullscreen(document.fullscreenElement === root.current);
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen?.().catch(() => toast.error("Full screen is not available here."));
  };

  const cycleBackdrop = () => {
    const next = BACKDROP_ORDER[(BACKDROP_ORDER.indexOf(backdrop) + 1) % BACKDROP_ORDER.length];
    setBackdrop(next);
    try {
      window.localStorage.setItem(BACKDROP_KEY, next);
    } catch {
      // Optional.
    }
  };

  const copy = () => {
    if (!item) return;
    const video = media instanceof HTMLVideoElement ? media : null;
    if (kind === "video" && video) {
      const at = video.currentTime;
      copyPixels(async () => canvasFrom(video, video.videoWidth, video.videoHeight)).then(
        () => toast.success(`Copied the frame at ${clock(at, true)}`),
        (error: unknown) => toast.error(`Could not copy the frame: ${error instanceof Error ? error.message : String(error)}`),
      );
      return;
    }
    if (kind !== "image") return;
    copyPixels(async () => {
      const image = new Image();
      image.src = absolute(item.urls.original);
      try {
        await image.decode();
      } catch {
        // Formats the browser cannot decode (HEIC, TIFF): copy what is on screen.
        image.src = display ?? absolute(item.urls.original);
        await image.decode();
      }
      return canvasFrom(image, image.naturalWidth, image.naturalHeight);
    }).then(
      () => toast.success("Copied the image"),
      (error: unknown) => toast.error(`Could not copy the image: ${error instanceof Error ? error.message : String(error)}`),
    );
  };

  const download = () => {
    if (!item) return;
    const link = document.createElement("a");
    link.href = absolute(item.urls.original);
    link.download = item.name;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const zoomable = kind !== "audio";
  const canStep = siblings.length > 1;
  const listing = !data.listed && !data.error;
  const fps = item?.fps ?? 30;

  const onKeyDown = (event: React.KeyboardEvent) => {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (target.closest("input, select, textarea, [contenteditable=true]")) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const shift = event.shiftKey;
    const jump = (seconds: number) => media && (media.currentTime = Math.min(media.duration || Infinity, Math.max(0, media.currentTime + seconds)));
    if (zoomable && (key === "+" || key === "=")) stage.current?.zoomBy(STEP);
    else if (zoomable && (key === "-" || key === "_")) stage.current?.zoomBy(1 / STEP);
    else if (zoomable && key === "0") stage.current?.fit();
    else if (zoomable && key === "1") {
      stage.current?.zoomTo(1);
      startUpgrade();
    } else if (zoomable && key === "r") setRotation((value) => (value + 90) % 360);
    else if (zoomable && key === "b") cycleBackdrop();
    else if (key === "ArrowLeft" && shift && media) jump(-JUMP_SECONDS);
    else if (key === "ArrowRight" && shift && media) jump(JUMP_SECONDS);
    else if (key === "ArrowLeft" && canStep) data.go(-1);
    else if (key === "ArrowRight" && canStep) data.go(1);
    else if (key === "j" && media) jump(-JUMP_SECONDS);
    else if (key === "k" && media) jump(JUMP_SECONDS);
    else if (key === " " && media) media.paused ? void media.play().catch(() => undefined) : media.pause();
    else if (key === "," && media && kind === "video") stepMedia(media, -1 / fps);
    else if (key === "." && media && kind === "video") stepMedia(media, 1 / fps);
    else if (key === "l" && media) media.loop = !media.loop;
    else if (key === "m" && media) media.muted = !media.muted;
    else if (key === "f") toggleFullscreen();
    else if (key === "c" && zoomable) copy();
    else if (key === "i" && item) setInfoOpen((open) => !open);
    else if (key === "Escape" && infoOpen) setInfoOpen(false);
    else return;
    event.preventDefault();
  };

  const stageLabel = `${data.name}. Drag to pan, pinch or Ctrl+scroll to zoom, double-click to toggle fit.`;
  const spriteInfo = item?.urls.sprite && item.spriteMeta ? { url: absolute(item.urls.sprite), meta: item.spriteMeta } : null;
  const transcoding = isWaitableCompat && !ready;
  const preparingPreview = isWaitablePreview && variantWaiting;

  let body: ReactNode;
  if (data.error) {
    body = (
      <Notice tone="error">
        <span>
          Could not open {data.name}: {data.error}
        </span>
        {onUseBbPreview ? (
          <button type="button" className="text-foreground underline underline-offset-2" onClick={onUseBbPreview}>
            Use BB's preview
          </button>
        ) : null}
      </Notice>
    );
  } else if (current.failed) {
    body = (
      <Notice tone="error">
        <span>{data.name} could not be loaded. The file may have moved, or this format may not play here.</span>
        {onUseBbPreview ? (
          <button type="button" className="text-foreground underline underline-offset-2" onClick={onUseBbPreview}>
            Use BB's preview
          </button>
        ) : null}
      </Notice>
    );
  } else if (kind === "audio") {
    body = (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-muted-foreground">
        {icons.music}
        <span className="max-w-full truncate text-sm text-foreground">{data.name}</span>
        {item && display ? (
          <MediaElement key={`${item.id}:${display}`} kind="audio" src={display} options={options} onElement={onMediaElement} onSize={() => undefined} onReady={() => setReadySrc(display)} onError={() => void fail()} />
        ) : (
          <Spinner className="size-4" />
        )}
      </div>
    );
  } else {
    body = (
      <PanZoomStage
        ref={stage}
        natural={layoutSize}
        rotation={rotation}
        inline={inline}
        backdrop={backdrop}
        label={stageLabel}
        scaleLabel={scaleLabel}
        onScale={onScale}
        overlay={
          !item || (!layoutSize && !ready) || transcoding || preparingPreview ? (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs text-muted-foreground" role="status">
              <Spinner className="size-4" />
              {transcoding ? <span className="rounded bg-background/80 px-2 py-1">Transcoding for browser playback…</span> : null}
              {preparingPreview ? <span className="rounded bg-background/80 px-2 py-1">Preparing preview…</span> : null}
            </div>
          ) : null
        }
      >
        {item && display ? (
          kind === "image" ? (
            variantWaiting ? (
              <div className="absolute inset-0 bg-muted motion-safe:animate-pulse" />
            ) : (
              <>
                {!ready && upgraded?.key !== itemKey ? <div className="absolute inset-0 bg-muted motion-safe:animate-pulse" /> : null}
                <img
                  key={`${item.id}:${variantRetry}`}
                  src={display}
                  alt={item.name}
                  draggable={false}
                  decoding="async"
                  className={`relative block size-full select-none ${layoutSize ? "max-w-none" : "object-scale-down"}`}
                  onLoad={(event) => {
                    const element = event.currentTarget;
                    setLoadedSize({ src: display, size: { width: element.naturalWidth, height: element.naturalHeight } });
                    setReadySrc(display);
                  }}
                  onError={() => void fail()}
                />
              </>
            )
          ) : variantWaiting ? null : (
            <MediaElement
              key={`${item.id}:${display}:${variantRetry}`}
              kind="video"
              src={display}
              poster={item.urls.poster ? absolute(item.urls.poster) : undefined}
              options={options}
              onElement={onMediaElement}
              onSize={(size) => setLoadedSize({ src: display, size })}
              onReady={() => setReadySrc(display)}
              onError={() => void fail()}
            />
          )
        ) : null}
      </PanZoomStage>
    );
  }

  const showControls = (kind === "video" || kind === "audio") && media && !current.failed && !data.error;

  return (
    <div ref={root} className="flex h-full min-h-0 flex-col bg-background text-foreground" onKeyDown={onKeyDown}>
      <div className="@container relative flex min-h-9 shrink-0 flex-wrap items-center gap-0.5 border-b border-border px-1.5 py-1">
        {canStep || listing ? (
          <div className="flex shrink-0 items-center" aria-busy={listing}>
            <ToolButton label="Previous file" shortcut="ArrowLeft" icon={icons.prev} disabled={!canStep} onClick={() => data.go(-1)} />
            <span className="min-w-[5ch] text-center text-xs text-muted-foreground tabular-nums" aria-live="polite">
              {canStep ? `${index + 1} / ${siblings.length}` : "–"}
            </span>
            <ToolButton label="Next file" shortcut="ArrowRight" icon={icons.next} disabled={!canStep} onClick={() => data.go(1)} />
          </div>
        ) : null}
        {/* Never narrower than a readable name: below that the row wraps instead of overlapping the buttons. */}
        <div className="flex min-w-20 flex-1 items-center gap-2 overflow-hidden px-1 text-xs">
          <span className="truncate" title={data.name}>
            {data.name}
          </span>
          {natural && zoomable ? (
            <span className="shrink-0 text-muted-foreground tabular-nums @max-2xl:hidden">
              {natural.width} × {natural.height}
            </span>
          ) : null}
          {candidate?.label === "Preview" && kind === "image" ? (
            <button
              type="button"
              onClick={startUpgrade}
              title={upgraded?.key === itemKey ? "Showing the full-resolution original" : "Showing a fast preview. Click to load the original."}
              className="shrink-0 cursor-pointer rounded-full border border-border px-1.5 py-px text-[10px] font-medium text-muted-foreground transition-colors duration-150 hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {upgraded?.key === itemKey ? "Original" : upgrading === itemKey ? "Loading original…" : "Preview"}
            </button>
          ) : null}
        </div>
        {zoomable ? (
          <>
            <ToolButton label="Zoom out" shortcut="-" icon={icons.zoomOut} onClick={() => stage.current?.zoomBy(1 / STEP, true)} />
            <span ref={scaleLabel} className="w-10 shrink-0 text-center text-xs text-muted-foreground tabular-nums">
              100%
            </span>
            <ToolButton label="Zoom in" shortcut="+" icon={icons.zoomIn} onClick={() => stage.current?.zoomBy(STEP, true)} />
            <TextButton label="Fit to view" shortcut="0" className="@max-xl:hidden" onClick={() => stage.current?.fit(true)}>
              Fit
            </TextButton>
            <TextButton
              label="Actual size"
              shortcut="1"
              className="@max-xl:hidden"
              onClick={() => {
                stage.current?.zoomTo(1, true);
                startUpgrade();
              }}
            >
              100%
            </TextButton>
            <ToolButton label="Rotate 90°" shortcut="R" icon={icons.rotate} onClick={() => setRotation((value) => (value + 90) % 360)} />
            <ToolButton label={`Background: ${BACKDROP_NAMES[backdrop]}`} shortcut="B" icon={icons.background} onClick={cycleBackdrop} />
          </>
        ) : null}
        {canStep ? <ToolButton label={filmstrip ? "Hide filmstrip" : "Show filmstrip"} icon={icons.filmstrip} pressed={filmstrip} onClick={() => setFilmstrip(!filmstrip)} /> : null}
        {zoomable ? <ToolButton label={kind === "video" ? "Copy frame" : "Copy image"} shortcut="C" icon={icons.copy} disabled={!item} onClick={copy} /> : null}
        <ToolButton label="Download" icon={icons.download} disabled={!item} onClick={download} />
        <ToolButton ref={infoButton} label="Info" shortcut="I" icon={icons.info} disabled={!item} pressed={infoOpen} expanded={infoOpen} controls={infoOpen ? infoId : undefined} onClick={() => setInfoOpen((open) => !open)} />
        <ToolButton label={fullscreen ? "Exit full screen" : "Full screen"} shortcut="F" icon={fullscreen ? icons.minimize : icons.maximize} onClick={toggleFullscreen} />
        {onOpenInPanel && item?.target ? <ToolButton label="Open in side panel" icon={icons.panel} onClick={() => onOpenInPanel(item.target!)} /> : null}
        {infoOpen && item ? <InfoPopover id={infoId} item={item} natural={natural} showing={showing} anchor={infoButton} onClose={() => setInfoOpen(false)} /> : null}
      </div>
      {body}
      {canStep && filmstrip ? <Filmstrip items={siblings} index={index} onPick={data.goTo} /> : null}
      {showControls ? (
        <VideoControls media={media} isVideo={kind === "video"} fps={fps} durationHint={item?.durationSec ?? null} sprite={kind === "video" ? spriteInfo : null} />
      ) : null}
    </div>
  );
}
