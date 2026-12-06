// bb-plugin-media-viewer frontend: replaces BB's preview for media files in
// the right panel and renders the `::media{file="..."}` directive inline.
import { useMemo, useState } from "react";
import { definePluginApp, useBbNavigate, type PluginFileOpenerProps, type PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { AUDIO_EXTENSIONS, IMAGE_EXTENSIONS, mediaKind, VIDEO_EXTENSIONS } from "./media.ts";
import type { MediaSource } from "./server.ts";
import { MediaViewer, type InlineOptions } from "./ui/MediaViewer.tsx";

const DEFAULT_HEIGHT = 520;
const AUDIO_HEIGHT = 168;

function PanelViewer({ path, source, Original }: PluginFileOpenerProps) {
  const [useOriginal, setUseOriginal] = useState(false);
  const mediaSource = useMemo<MediaSource>(
    () => ({
      kind: source.kind,
      threadId: source.threadId,
      environmentId: source.environmentId,
      projectId: source.projectId,
      hostId: source.experimental_hostId ?? null,
    }),
    [source.kind, source.threadId, source.environmentId, source.projectId, source.experimental_hostId],
  );
  if (useOriginal) return <Original />;
  return <MediaViewer source={mediaSource} path={path} inline={false} onUseBbPreview={() => setUseOriginal(true)} />;
}

const flag = (value: string | undefined) => value !== undefined && ["", "true", "1", "yes"].includes(value.trim().toLowerCase());

function InlineViewer({ attributes, message }: PluginMessageDirectiveProps) {
  const navigate = useBbNavigate();
  const file = (attributes.file ?? "").trim();
  const requested = attributes.source?.trim();
  const kind: MediaSource["kind"] = file.startsWith("/") ? "host" : requested === "thread-storage" ? "thread-storage" : "workspace";
  const mediaSource = useMemo<MediaSource | null>(
    () => (file ? { kind, threadId: message.threadId, environmentId: null, projectId: null, hostId: null } : null),
    [file, kind, message.threadId],
  );
  const start = Number(attributes.start);
  const options = useMemo<InlineOptions>(
    () => ({
      start: Number.isFinite(start) && start > 0 ? start : null,
      loop: flag(attributes.loop),
      muted: flag(attributes.muted),
      autoplay: flag(attributes.autoplay),
    }),
    [start, attributes.loop, attributes.muted, attributes.autoplay],
  );
  const caption = attributes.caption?.trim();
  // The file's type is known from its name, so the box has its final height before anything loads.
  const height = mediaKind(file) === "audio" ? AUDIO_HEIGHT : Math.min(1600, Math.max(200, Number(attributes.height) || DEFAULT_HEIGHT));

  if (!file) {
    return (
      <p className="my-2 text-sm text-destructive" role="alert">
        The media directive needs a file, like ::media{"{"}file="/path/to/shot.png"{"}"}.
      </p>
    );
  }
  return (
    <figure className="my-2">
      <div className="overflow-hidden rounded-lg border border-border" style={{ height }}>
        <MediaViewer
          source={mediaSource}
          path={file}
          inline
          options={options}
          onOpenInPanel={(target) => navigate.experimental_openFilePreview({ target, location: null })}
        />
      </div>
      {caption ? <figcaption className="mt-1.5 text-xs text-muted-foreground">{caption}</figcaption> : null}
    </figure>
  );
}

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "media",
    title: "Media viewer",
    extensions: [...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS],
    component: PanelViewer,
  });
  app.slots.messageDirective({ id: "media", component: InlineViewer });
});
