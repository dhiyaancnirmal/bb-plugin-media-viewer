// Playback controls for one <video> or <audio> element.
//
// The scrub bar is pointer-driven: the playhead follows the pointer every
// frame through direct DOM writes, while real seeks are coalesced so at most
// one is in flight (fastSeek to the nearest keyframe while dragging, one
// exact seek on release). Hover shows the time and, once the server has
// made one, a thumbnail from the video's sprite sheet.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { clock } from "../media.ts";
import { icons, Spinner, ToolButton } from "./primitives.tsx";

export const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
const SPRITE_SCALE = 1;

type SpriteMeta = { cols: number; count: number; thumbWidth: number; thumbHeight: number };

type Props = {
  media: HTMLMediaElement;
  isVideo: boolean;
  fps: number;
  durationHint: number | null;
  sprite: { url: string; meta: SpriteMeta } | null;
};

type Coarse = { paused: boolean; muted: boolean; volume: number; rate: number; loop: boolean; duration: number; buffered: Array<[number, number]> };

function readCoarse(media: HTMLMediaElement, hint: number | null): Coarse {
  const buffered: Array<[number, number]> = [];
  for (let index = 0; index < media.buffered.length; index++) buffered.push([media.buffered.start(index), media.buffered.end(index)]);
  const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : (hint ?? 0);
  return { paused: media.paused, muted: media.muted, volume: media.volume, rate: media.playbackRate, loop: media.loop, duration, buffered };
}

/** Pause, then step by `seconds` without leaving the file. */
export function stepMedia(media: HTMLMediaElement, seconds: number): void {
  media.pause();
  const end = Number.isFinite(media.duration) ? media.duration : Infinity;
  media.currentTime = Math.min(end, Math.max(0, media.currentTime + seconds));
}

export function VideoControls({ media, isVideo, fps, durationHint, sprite }: Props) {
  const [coarse, setCoarse] = useState(() => readCoarse(media, durationHint));
  const [waiting, setWaiting] = useState(false);
  const track = useRef<HTMLDivElement>(null);
  const playhead = useRef<HTMLDivElement>(null);
  const played = useRef<HTMLDivElement>(null);
  const timeLabel = useRef<HTMLSpanElement>(null);
  const hover = useRef<HTMLDivElement>(null);
  const hoverTime = useRef<HTMLSpanElement>(null);
  const hoverThumb = useRef<HTMLDivElement>(null);
  const scrub = useRef<{ session: number; wasPlaying: boolean; target: number; pointerId: number } | null>(null);
  /** The release waiting for its exact seek to land before resuming playback. */
  const release = useRef<{ session: number; resumes: boolean; cancel: () => void } | null>(null);
  const sessions = useRef(0);
  const seek = useRef<{ inFlight: boolean; queued: number | null; frame: number | null; watchdog: ReturnType<typeof setTimeout> | null }>({
    inFlight: false,
    queued: null,
    frame: null,
    watchdog: null,
  });
  const speedId = useId();

  const duration = coarse.duration;

  // Coarse state: a handful of events per second at most.
  useEffect(() => {
    const update = () => setCoarse(readCoarse(media, durationHint));
    const events = ["play", "pause", "durationchange", "loadedmetadata", "ratechange", "volumechange", "progress", "emptied"];
    for (const name of events) media.addEventListener(name, update);
    update();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const startWaiting = () => {
      if (timer) clearTimeout(timer);
      // Only show the spinner if the stall is noticeable: local seeks finish in ~10 ms.
      timer = setTimeout(() => setWaiting(true), 250);
    };
    const stopWaiting = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      setWaiting(false);
    };
    media.addEventListener("waiting", startWaiting);
    for (const name of ["playing", "seeked", "canplay", "pause", "emptied"]) media.addEventListener(name, stopWaiting);
    return () => {
      for (const name of events) media.removeEventListener(name, update);
      media.removeEventListener("waiting", startWaiting);
      for (const name of ["playing", "seeked", "canplay", "pause", "emptied"]) media.removeEventListener(name, stopWaiting);
      if (timer) clearTimeout(timer);
    };
  }, [media, durationHint]);

  const paint = useCallback(
    (time: number) => {
      const fraction = duration > 0 ? Math.min(1, Math.max(0, time / duration)) : 0;
      if (playhead.current) playhead.current.style.transform = `translateX(${fraction * (track.current?.clientWidth ?? 0)}px)`;
      if (played.current) played.current.style.transform = `scaleX(${fraction})`;
      if (timeLabel.current) timeLabel.current.textContent = clock(time, isVideo && media.paused);
      track.current?.setAttribute("aria-valuenow", time.toFixed(2));
      track.current?.setAttribute("aria-valuetext", `${clock(time)} of ${clock(duration)}`);
    },
    [duration, isVideo, media],
  );

  // Playhead: smooth while playing, exact when paused, frozen to the pointer while scrubbing.
  useEffect(() => {
    let frame = 0;
    const tick = () => {
      if (!scrub.current) paint(media.currentTime);
      if (!media.paused) frame = requestAnimationFrame(tick);
    };
    const kick = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(tick);
    };
    const events = ["play", "seeked", "timeupdate", "loadedmetadata", "pause"];
    for (const name of events) media.addEventListener(name, kick);
    const observer = new ResizeObserver(kick);
    if (track.current) observer.observe(track.current);
    kick();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      for (const name of events) media.removeEventListener(name, kick);
    };
  }, [media, paint]);

  // Coalesced seeking: the newest target wins and only one seek runs at a time.
  const issue = useCallback(() => {
    const state = seek.current;
    state.frame = null;
    if (state.inFlight || state.queued === null) return;
    const target = state.queued;
    state.queued = null;
    state.inFlight = true;
    const done = () => {
      media.removeEventListener("seeked", done);
      if (state.watchdog) clearTimeout(state.watchdog);
      state.inFlight = false;
      if (state.queued !== null && state.frame === null) state.frame = requestAnimationFrame(issue);
    };
    media.addEventListener("seeked", done);
    // A seek that never reports back must not wedge the queue.
    state.watchdog = setTimeout(done, 1500);
    if (scrub.current && typeof (media as HTMLMediaElement & { fastSeek?: (time: number) => void }).fastSeek === "function") {
      (media as HTMLMediaElement & { fastSeek: (time: number) => void }).fastSeek(target);
    } else {
      media.currentTime = target;
    }
  }, [media]);

  const requestSeek = useCallback(
    (time: number) => {
      const state = seek.current;
      state.queued = time;
      if (state.frame === null && !state.inFlight) state.frame = requestAnimationFrame(issue);
    },
    [issue],
  );

  useEffect(
    () => () => {
      const state = seek.current;
      if (state.frame !== null) cancelAnimationFrame(state.frame);
      if (state.watchdog) clearTimeout(state.watchdog);
      release.current?.cancel();
      release.current = null;
    },
    [media],
  );

  const timeAt = (clientX: number) => {
    const rect = track.current!.getBoundingClientRect();
    return (Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) || 0) * duration;
  };

  const showHover = (clientX: number) => {
    const element = hover.current;
    const bar = track.current;
    if (!element || !bar || duration <= 0) return;
    const rect = bar.getBoundingClientRect();
    const time = timeAt(clientX);
    const width = element.offsetWidth;
    // Keep the pill inside the track so it is never clipped by the panel edge.
    const left = Math.min(rect.width - width / 2, Math.max(width / 2, clientX - rect.left));
    element.style.transform = `translateX(${left - width / 2}px)`;
    element.style.opacity = "1";
    if (hoverTime.current) hoverTime.current.textContent = clock(time);
    if (sprite && hoverThumb.current) {
      const { cols, count, thumbWidth, thumbHeight } = sprite.meta;
      const index = Math.min(count - 1, Math.floor((time / duration) * count));
      hoverThumb.current.style.backgroundPosition = `${-(index % cols) * thumbWidth * SPRITE_SCALE}px ${-Math.floor(index / cols) * thumbHeight * SPRITE_SCALE}px`;
    }
  };
  const hideHover = () => {
    if (hover.current && !scrub.current) hover.current.style.opacity = "0";
  };

  const endScrub = (commit: boolean) => {
    const active = scrub.current;
    if (!active) return;
    scrub.current = null;
    const state = seek.current;
    state.queued = null;
    if (state.frame !== null) cancelAnimationFrame(state.frame);
    state.frame = null;
    hideHover();
    release.current?.cancel();
    release.current = null;
    if (!commit || (Math.abs(media.currentTime - active.target) < 0.01 && !media.seeking)) {
      // Nothing left to seek (cancelled, or released where it already is): no `seeked` will come.
      if (active.wasPlaying) void media.play().catch(() => undefined);
      return;
    }
    // One exact seek to the release point, then resume if it was playing —
    // unless a newer scrub or this element's teardown got there first.
    const target = media;
    const resume = () => {
      if (release.current?.session !== active.session) return;
      release.current.cancel();
      release.current = null;
      if (active.wasPlaying && !scrub.current) void target.play().catch(() => undefined);
    };
    const timer = setTimeout(resume, 2000);
    target.addEventListener("seeked", resume);
    release.current = {
      session: active.session,
      resumes: active.wasPlaying,
      cancel: () => {
        clearTimeout(timer);
        target.removeEventListener("seeked", resume);
      },
    };
    target.currentTime = active.target;
    paint(active.target);
  };

  const togglePlay = () => (media.paused ? void media.play().catch(() => undefined) : media.pause());
  const frame = 1 / (fps > 0 ? fps : 30);
  const volumeLevel = coarse.muted ? 0 : coarse.volume;

  return (
    <div className="flex min-h-10 shrink-0 items-center gap-1 border-t border-border bg-background px-2 py-1">
      <ToolButton label={coarse.paused ? "Play" : "Pause"} shortcut="Space" icon={coarse.paused ? icons.play : icons.pause} onClick={togglePlay} />
      {isVideo ? (
        <>
          <ToolButton label="Previous frame" shortcut="," icon={icons.frameBack} onClick={() => stepMedia(media, -frame)} />
          <ToolButton label="Next frame" shortcut="." icon={icons.frameForward} onClick={() => stepMedia(media, frame)} />
        </>
      ) : null}
      <span className="shrink-0 px-1 text-xs text-muted-foreground tabular-nums">
        <span ref={timeLabel} className="inline-block min-w-[4.5ch] text-right text-foreground">
          0:00
        </span>
        <span aria-hidden> / </span>
        {clock(duration)}
      </span>

      <div
        ref={track}
        role="slider"
        tabIndex={0}
        aria-label="Seek"
        aria-valuemin={0}
        aria-valuemax={Number(duration.toFixed(2))}
        className="group relative mx-1 flex h-7 min-w-16 flex-1 cursor-pointer touch-none items-center outline-none focus-visible:rounded-sm focus-visible:ring-1 focus-visible:ring-ring"
        onPointerDown={(event) => {
          if (event.pointerType === "mouse" && event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          const target = timeAt(event.clientX);
          // A new scrub supersedes a release still waiting on its seek, and inherits its intent to resume.
          const pending = release.current;
          release.current?.cancel();
          release.current = null;
          scrub.current = { session: ++sessions.current, wasPlaying: !media.paused || Boolean(pending?.resumes), target, pointerId: event.pointerId };
          media.pause();
          paint(target);
          showHover(event.clientX);
          requestSeek(target);
        }}
        onPointerMove={(event) => {
          showHover(event.clientX);
          const active = scrub.current;
          if (!active || active.pointerId !== event.pointerId) return;
          active.target = timeAt(event.clientX);
          paint(active.target);
          requestSeek(active.target);
        }}
        onPointerUp={() => endScrub(true)}
        onPointerCancel={() => endScrub(false)}
        onLostPointerCapture={() => endScrub(true)}
        onPointerLeave={hideHover}
        onKeyDown={(event) => {
          const jump = event.key === "ArrowLeft" ? -5 : event.key === "ArrowRight" ? 5 : null;
          if (jump !== null) media.currentTime = Math.min(duration, Math.max(0, media.currentTime + jump));
          else if (event.key === "Home") media.currentTime = 0;
          else if (event.key === "End") media.currentTime = duration;
          else return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <div className="relative h-1 w-full overflow-hidden rounded-full bg-muted transition-[height] duration-150 ease-out group-hover:h-1.5 motion-reduce:transition-none">
          {coarse.buffered.map(([start, end]) =>
            duration > 0 ? (
              <div
                key={`${start}-${end}`}
                className="absolute inset-y-0 bg-muted-foreground/30"
                style={{ left: `${(start / duration) * 100}%`, width: `${((end - start) / duration) * 100}%` }}
              />
            ) : null,
          )}
          <div ref={played} className="absolute inset-0 origin-left bg-foreground" style={{ transform: "scaleX(0)" }} />
        </div>
        <div ref={playhead} className="pointer-events-none absolute left-0 top-1/2 -ml-1.5 -mt-1.5 size-3 rounded-full bg-foreground shadow-sm ring-2 ring-background" />
        {waiting ? (
          <div className="pointer-events-none absolute -top-0.5 right-0 text-muted-foreground" role="status" aria-label="Buffering">
            <Spinner className="size-3.5" />
          </div>
        ) : null}
        <div
          ref={hover}
          aria-hidden
          className="pointer-events-none absolute bottom-full left-0 mb-2 flex flex-col items-center gap-1 opacity-0 transition-opacity duration-100 motion-reduce:transition-none"
        >
          {sprite && isVideo ? (
            <div
              ref={hoverThumb}
              className="overflow-hidden rounded-md border border-border bg-muted bg-no-repeat shadow-md"
              style={{
                width: sprite.meta.thumbWidth * SPRITE_SCALE,
                height: sprite.meta.thumbHeight * SPRITE_SCALE,
                backgroundImage: `url("${sprite.url.replace(/[\\"\r\n\f]/g, (ch) => `\\${ch.codePointAt(0)!.toString(16)} `)}")`,
                backgroundSize: `${sprite.meta.cols * sprite.meta.thumbWidth * SPRITE_SCALE}px auto`,
              }}
            />
          ) : null}
          <span ref={hoverTime} className="rounded bg-foreground px-1.5 py-0.5 text-[11px] font-medium text-background tabular-nums shadow-sm">
            0:00
          </span>
        </div>
      </div>

      <ToolButton label={coarse.loop ? "Stop looping" : "Loop"} shortcut="L" icon={icons.loop} pressed={coarse.loop} onClick={() => (media.loop = !media.loop)} />
      <div className="group/volume flex shrink-0 items-center">
        <ToolButton
          label={coarse.muted ? "Unmute" : "Mute"}
          shortcut="M"
          icon={volumeLevel === 0 ? icons.soundOff : icons.soundOn}
          onClick={() => {
            media.muted = !media.muted;
            if (!media.muted && media.volume === 0) media.volume = 1;
          }}
        />
        <input
          type="range"
          aria-label="Volume"
          min={0}
          max={1}
          step={0.05}
          value={volumeLevel}
          onChange={(event) => {
            const value = Number(event.currentTarget.value);
            media.volume = value;
            media.muted = value === 0;
          }}
          className="h-7 w-16 cursor-pointer accent-foreground"
        />
      </div>
      <label htmlFor={speedId} className="sr-only">
        Playback speed
      </label>
      <select
        id={speedId}
        value={coarse.rate}
        onChange={(event) => (media.playbackRate = Number(event.currentTarget.value))}
        className="h-7 shrink-0 cursor-pointer rounded-md bg-transparent px-1 text-xs text-muted-foreground tabular-nums hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {SPEEDS.map((speed) => (
          <option key={speed} value={speed}>
            {speed}×
          </option>
        ))}
      </select>
    </div>
  );
}
