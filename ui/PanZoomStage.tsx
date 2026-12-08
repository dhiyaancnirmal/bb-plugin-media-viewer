// Zoom, pan and rotate for one image or video frame. Gestures write the
// transform straight to the DOM (no React render per pointer or wheel event),
// so pan and pinch track the pointer at the display's refresh rate.
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { prefersReducedMotion } from "./hooks.ts";

export type Size = { width: number; height: number };
export type Backdrop = "checker" | "dark" | "light";
type View = { scale: number; x: number; y: number; fitted: boolean };

export type StageHandle = {
  zoomBy(factor: number, animate?: boolean): void;
  zoomTo(scale: number, animate?: boolean): void;
  fit(animate?: boolean): void;
  scale(): number;
};

const MAX_SCALE = 32;
const EASE = "transform 200ms cubic-bezier(0.2, 0, 0, 1)";

const BACKDROPS: Record<Backdrop, string> = {
  checker: "bg-background bg-[repeating-conic-gradient(var(--color-muted)_0%_25%,transparent_0%_50%)] bg-[length:16px_16px]",
  dark: "bg-neutral-950",
  light: "bg-white",
};

type Props = {
  natural: Size | null;
  /** Clockwise quarter turns, in degrees: 0, 90, 180 or 270. */
  rotation: number;
  /** Inline in chat: plain scrolling passes through until the user zooms in. */
  inline: boolean;
  backdrop: Backdrop;
  label: string;
  /** Receives the live zoom percentage without a React render. */
  scaleLabel: RefObject<HTMLElement | null>;
  /** Called on every applied view, cheap: for preview→original upgrades. */
  onScale?: (scale: number) => void;
  children: ReactNode;
  overlay?: ReactNode;
};

export const PanZoomStage = forwardRef<StageHandle, Props>(function PanZoomStage(
  { natural, rotation, inline, backdrop, label, scaleLabel, onScale, children, overlay },
  ref,
) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const view = useRef<View>({ scale: 1, x: 0, y: 0, fitted: true });
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const turned = rotation % 180 !== 0;

  /** The content's on-screen box at scale 1, after rotation. */
  const box = useCallback((): Size | null => {
    if (!natural?.width || !natural.height) return null;
    return turned ? { width: natural.height, height: natural.width } : natural;
  }, [natural, turned]);

  const fitScale = useCallback(() => {
    const element = viewport.current;
    const size = box();
    if (!element || !size) return 1;
    return Math.min(1, element.clientWidth / size.width, element.clientHeight / size.height);
  }, [box]);

  const clampScale = useCallback((scale: number) => Math.min(MAX_SCALE, Math.max(Math.min(fitScale(), 1) / 2, scale)), [fitScale]);

  // Centre content smaller than the viewport; otherwise keep its edges from leaving gaps.
  const settle = useCallback(
    (next: View): View => {
      const element = viewport.current;
      const size = box();
      if (!element || !size) return next;
      const place = (offset: number, length: number, room: number) =>
        length <= room ? (room - length) / 2 : Math.min(0, Math.max(room - length, offset));
      return { ...next, x: place(next.x, size.width * next.scale, element.clientWidth), y: place(next.y, size.height * next.scale, element.clientHeight) };
    },
    [box],
  );

  const write = useCallback(
    (next: View, animate = false) => {
      view.current = next;
      const element = content.current;
      const size = box();
      if (!element || !size || !natural) return;
      const { scale, x, y } = next;
      element.style.transition = animate && !prefersReducedMotion() ? EASE : "none";
      // Rotate about the centre, then place the rotated box's top-left at (x, y).
      element.style.transform =
        `translate3d(${x + (size.width * scale) / 2}px, ${y + (size.height * scale) / 2}px, 0) ` +
        `rotate(${rotation}deg) scale(${scale}) translate(${-natural.width / 2}px, ${-natural.height / 2}px)`;
      element.style.imageRendering = scale > 2 ? "pixelated" : "";
      if (viewport.current) viewport.current.style.touchAction = inline && next.fitted ? "pan-y" : "none";
      if (scaleLabel.current) scaleLabel.current.textContent = `${Math.round(scale * 100)}%`;
      onScale?.(scale);
    },
    [box, natural, rotation, inline, scaleLabel, onScale],
  );

  const interacting = useCallback(() => {
    if (content.current) content.current.style.willChange = "transform";
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      if (content.current) content.current.style.willChange = "";
    }, 160);
  }, []);

  const fit = useCallback((animate = false) => write(settle({ scale: fitScale(), x: 0, y: 0, fitted: true }), animate), [write, settle, fitScale]);

  const zoomAt = useCallback(
    (scale: number, at?: { x: number; y: number }, animate = false, from: View = view.current) => {
      const element = viewport.current;
      if (!element) return;
      const point = at ?? { x: element.clientWidth / 2, y: element.clientHeight / 2 };
      const next = clampScale(scale);
      const ratio = next / from.scale;
      write(settle({ scale: next, x: point.x - (point.x - from.x) * ratio, y: point.y - (point.y - from.y) * ratio, fitted: false }), animate);
    },
    [clampScale, write, settle],
  );

  useImperativeHandle(
    ref,
    () => ({
      zoomBy: (factor, animate) => zoomAt(view.current.scale * factor, undefined, animate),
      zoomTo: (scale, animate) => zoomAt(scale, undefined, animate),
      fit: (animate) => fit(animate),
      scale: () => view.current.scale,
    }),
    [zoomAt, fit],
  );

  // Fit before paint whenever the content's size or rotation changes; clear transform while loading progressively.
  useLayoutEffect(() => {
    if (natural) {
      fit();
    } else if (content.current) {
      content.current.style.transition = "none";
      content.current.style.transform = "";
      content.current.style.imageRendering = "";
    }
  }, [natural, rotation, fit]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(() => (view.current.fitted ? fit() : write(settle(view.current))));
    observer.observe(element);
    return () => observer.disconnect();
  }, [fit, write, settle]);

  // Trackpad pinch arrives as ctrl+wheel. Plain wheel pans (inline: only once zoomed, and only while it can move).
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
      const box = element.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        interacting();
        const delta = Math.max(-50, Math.min(50, event.deltaY * unit));
        zoomAt(view.current.scale * Math.exp(-delta * 0.01), { x: event.clientX - box.left, y: event.clientY - box.top });
        return;
      }
      if (inline && view.current.fitted) return;
      const from = view.current;
      const next = settle({ ...from, x: from.x - event.deltaX * unit, y: from.y - event.deltaY * unit });
      // Inline, a wheel the image cannot absorb (already at that edge) scrolls the chat.
      if (inline && next.x === from.x && next.y === from.y) return;
      event.preventDefault();
      interacting();
      write(next);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [zoomAt, write, settle, inline, interacting]);

  // Drag pans; two pointers pinch.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ view: View; mid: { x: number; y: number }; distance: number; count: number } | null>(null);
  const measure = () => {
    const points = [...pointers.current.values()];
    const rect = viewport.current!.getBoundingClientRect();
    const mid = {
      x: points.reduce((sum, point) => sum + point.x, 0) / points.length - rect.left,
      y: points.reduce((sum, point) => sum + point.y, 0) / points.length - rect.top,
    };
    const distance = points.length > 1 ? Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y) : 0;
    return { mid, distance, count: points.length };
  };
  const begin = () => {
    gesture.current = { view: view.current, ...measure() };
  };

  return (
    <div
      ref={viewport}
      tabIndex={0}
      role="img"
      aria-label={label}
      aria-roledescription="zoomable media"
      className={`relative min-h-0 flex-1 cursor-grab select-none overflow-hidden outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing ${BACKDROPS[backdrop]}`}
      style={{ touchAction: inline ? "pan-y" : "none" }}
      onPointerDown={(event) => {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        interacting();
        begin();
      }}
      onPointerMove={(event) => {
        if (!pointers.current.has(event.pointerId)) return;
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        const start = gesture.current;
        if (!start) return;
        interacting();
        const now = measure();
        if (start.count > 1 && now.count > 1 && start.distance > 0) {
          const scale = clampScale((start.view.scale * now.distance) / start.distance);
          const ratio = scale / start.view.scale;
          write(settle({ scale, x: now.mid.x - (start.mid.x - start.view.x) * ratio, y: now.mid.y - (start.mid.y - start.view.y) * ratio, fitted: false }));
        } else {
          write(settle({ ...start.view, x: start.view.x + now.mid.x - start.mid.x, y: start.view.y + now.mid.y - start.mid.y }));
        }
      }}
      onPointerUp={(event) => {
        pointers.current.delete(event.pointerId);
        if (pointers.current.size) begin();
        else gesture.current = null;
      }}
      onPointerCancel={(event) => {
        pointers.current.delete(event.pointerId);
        if (!pointers.current.size) gesture.current = null;
      }}
      onDoubleClick={(event) => {
        if (!view.current.fitted) return fit(true);
        const rect = viewport.current!.getBoundingClientRect();
        const fitted = fitScale();
        zoomAt(fitted < 1 ? 1 : fitted * 2.5, { x: event.clientX - rect.left, y: event.clientY - rect.top }, true);
      }}
    >
      <div
        ref={content}
        className={natural ? "absolute left-0 top-0" : "absolute inset-0 size-full"}
        style={
          natural
            ? { width: natural.width, height: natural.height, transformOrigin: "0 0" }
            : { transformOrigin: "0 0" }
        }
      >
        {children}
      </div>
      {overlay}
    </div>
  );
});
