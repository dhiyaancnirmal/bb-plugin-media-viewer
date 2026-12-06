// Compact file details anchored under the toolbar's Info button. Rendered in
// place (no portal) so it inherits the plugin's styles inside panel and chat.
import { useEffect, useRef, type RefObject } from "react";
import { clock, formatBytes } from "../media.ts";
import type { MediaItem } from "./hooks.ts";

const CACHE_TEXT: Record<MediaItem["cacheState"], string> = {
  hit: "Cached on server",
  warming: "Caching on server…",
  "pass-through": "Streaming from its machine",
};

type Props = {
  id: string;
  item: MediaItem;
  natural: { width: number; height: number } | null;
  showing: string;
  anchor: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
};

export function InfoPopover({ id, item, natural, showing, anchor, onClose }: Props) {
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    panel.current?.focus();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !anchor.current?.contains(target)) onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    const trigger = anchor.current;
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      // Return focus to the button that opened it, if focus was inside.
      if (panel.current?.contains(document.activeElement)) trigger?.focus();
    };
  }, [anchor, onClose]);

  const width = item.width ?? natural?.width ?? null;
  const height = item.height ?? natural?.height ?? null;
  const rows: Array<[string, string]> = [];
  if (item.kind !== "audio" && width && height) rows.push(["Dimensions", `${width} × ${height}`]);
  rows.push(["Size", formatBytes(item.sizeBytes)]);
  if (item.codec) rows.push(["Codec", item.codec.toUpperCase()]);
  if (item.fps) rows.push(["Frame rate", `${Number(item.fps.toFixed(3))} fps`]);
  if (item.durationSec) rows.push(["Duration", clock(item.durationSec, true)]);
  if (item.moovAtEnd !== null) rows.push(["Layout", item.moovAtEnd ? (item.urls.faststart ? "Index at end · fast copy ready" : "Index at end") : "Fast start"]);
  rows.push(["Machine", item.hostLabel ?? (item.isLocalHost ? "This server" : "Unknown")]);
  rows.push(["Cache", item.isLocalHost ? "Local file" : CACHE_TEXT[item.cacheState]]);
  rows.push(["Showing", showing]);

  return (
    <div
      id={id}
      ref={panel}
      role="dialog"
      aria-label={`Details for ${item.name}`}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
      className="absolute right-2 top-full z-20 mt-1 w-64 origin-top-right rounded-lg border border-border bg-background p-3 text-xs shadow-lg outline-none transition-[opacity,transform] duration-150 ease-out starting:scale-[0.97] starting:opacity-0 motion-reduce:transition-none"
    >
      <p className="mb-2 truncate font-medium text-foreground" title={item.name}>
        {item.name}
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="truncate text-right text-foreground tabular-nums" title={value}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
