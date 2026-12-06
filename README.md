# Media viewer for bb

Opens images, videos and audio in bb's right panel with zoom, pan and
playback controls, and shows them inline in chat with a `::media` directive.

- Drag to pan; pinch, or Ctrl or Cmd and scroll, to zoom at the pointer.
  Double-click toggles between Fit and a close-up. Rotate, and switch the
  background between checkerboard, dark and light.
- Large images open as a fast preview and switch to the original when you
  zoom in.
- Video: a seek bar with loaded ranges and hover thumbnails, frame stepping
  at the real frame rate, 5-second jumps, loop, volume, speed from 0.25× to
  2×, full screen and copy frame.
- Previous, next and a thumbnail filmstrip step through every media file in
  the same folder.
- Works on the desktop app, the web client and touch screens, and for files
  on any connected machine.

Images: png, jpg, jpeg, webp, gif, avif, bmp, ico, svg, heic, heif, tif,
tiff. Video: mp4, m4v, mov, webm, mkv, avi, ogv. Audio: mp3, m4a, aac, wav,
ogg, oga, opus, flac.

## Use

Matching files open in the viewer wherever bb opens a file in the right
panel: file links, the file picker and `bb thread open`. To use bb's own
preview for a file type, pick it under Settings → File openers, or use
"Open with" on a file.

Agents can show media inline by writing a directive on its own line:

```text
::media{file="/absolute/path/to/shot.png"}
::media{file="screens/home.png" source="thread-storage" height="400" caption="Home, after the fix"}
::media{file="/tmp/run.mp4" start="12.5" loop="true" muted="true"}
```

The bundled `media-viewer` skill tells agents how to present media.

### Keys

| Key | Action |
| --- | --- |
| `+` `-` `0` `1` | Zoom in, zoom out, fit, actual size |
| `R` / `B` | Rotate 90° / change background |
| `←` `→` | Previous / next file |
| Space | Play or pause |
| `,` `.` | Previous / next frame |
| `J` `K`, Shift+`←` `→` | Back / forward 5 seconds |
| `L` / `M` | Loop / mute |
| `C` / `I` / `F` | Copy image or frame / details / full screen |

## How it works

- `server.ts` resolves the file first and lists its folder separately, so
  the first view never waits on a directory listing. It hands the app
  opaque media handles; the `/media` route serves only those handles and an
  allowlisted variant (`original`, `preview`, `poster`, `faststart`,
  `sprite`, `compat`), never a path.
- `host.ts` runs on the machine that holds a remote file. It returns an
  image's size and a downscaled preview, or a video's metadata and poster,
  in one round trip, and answers "unchanged" with no payload when the bb
  server already has the current version.
- Remote videos up to 150 MB are copied to the bb server in the background.
  The `original` URL always serves the file's exact bytes, from the relay
  until the copy lands and from local disk after; a fast-start remux gets
  its own URL so byte offsets never change under a playing video.
- Artifacts live in a size- and age-capped cache in the plugin's storage
  directory, indexed in its SQLite database.

Settings: cache size, cache lifetime, the largest video to copy, preview
size and quality, and whether previews are made on the file's machine.

## Build

```sh
npm install
npm run typecheck
npm test
bb plugin build .
bb plugin install .
```

`ffmpeg`, `ffprobe`, `sips` (macOS) and ImageMagick are optional; the
viewer uses whichever are installed and falls back to the original file
when none are.
