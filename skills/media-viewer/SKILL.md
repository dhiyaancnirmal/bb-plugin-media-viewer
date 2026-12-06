---
name: media-viewer
description: Show images, screenshots, videos and audio to the user in BB's right panel or inline in chat, with zoom, pan, frame-accurate playback and instant seeking. Use whenever you present visual results or ask for visual feedback.
---

# Media viewer

The Media viewer plugin opens image, video and audio files in BB's right
panel with zoom, pan and playback controls. It also renders a `::media`
directive inline in your reply.

- Images: png, jpg, jpeg, webp, gif, avif, bmp, ico, svg, plus heic, heif,
  tif and tiff (shown through a converted preview when the machine has
  `sips`, `ffmpeg` or ImageMagick).
- Video: mp4, m4v, mov, webm, plus mkv, avi and ogv (converted for the
  browser on demand when `ffmpeg` is installed).
- Audio: mp3, m4a, aac, wav, ogg, oga, opus, flac.

## Show media in the right panel

Put the files you want to show in one folder in this thread's storage, then
open the first one:

```sh
dir="$BB_THREAD_STORAGE/media/login-review"
mkdir -p "$dir"
cp /path/to/before.png "$dir/01-before.png"
cp /path/to/after.png "$dir/02-after.png"
bb thread open "$BB_THREAD_ID" "$dir/01-before.png" --json
```

The viewer steps through every image, video and audio file in that folder,
in name order, so number the files in the order you want them seen. A
folder holding only the files you mean to show keeps the set clean.

`bb thread open` accepts only paths in this thread's workspace or
`$BB_THREAD_STORAGE`. Copy files from anywhere else, including another
thread's storage, into your own storage first. Fetch files from another
machine before copying them.

## Show media inline in chat

Write the directive on its own line in your reply, not in a code block:

```text
::media{file="/absolute/path/to/shot.png"}
::media{file="screens/home.png" source="thread-storage" height="400" caption="Home, after the fix"}
::media{file="/tmp/run.mp4" start="12.5" loop="true" muted="true" autoplay="true"}
```

- An absolute `file` is read on the machine this thread runs on.
- A relative `file` is read from the thread's workspace, or from its
  storage with `source="thread-storage"`.
- `height` sets the viewer height in pixels, from 200 to 1600 (default 520).
- `caption` adds a line of text under the viewer.
- `start` opens a video or audio file at that many seconds.
- `loop`, `muted` and `autoplay` take `true`. Browsers only autoplay muted
  video, so the viewer mutes it if needed.

The inline viewer has the same controls and a button that opens the file in
the right panel.

## Controls

- Drag to pan. Pinch, or Ctrl or Cmd and scroll, to zoom at the pointer.
  Double-click toggles between Fit and a close-up.
- Large images open as a fast preview and switch to the full-resolution
  original when you zoom past it, press `1`, or click the Preview pill.
- Keys: `+` and `-` zoom, `0` fits, `1` shows actual size, `R` rotates 90°,
  `B` changes the background (checkerboard, dark, light), `C` copies the
  image or current video frame, `I` shows file details, `F` toggles full
  screen, and the arrow keys change file.
- Video and audio: Space plays or pauses, `,` and `.` step one frame at the
  video's real frame rate, `J` and `K` (or Shift and an arrow) jump 5
  seconds, `L` loops and `M` mutes. The seek bar shows what has loaded and
  previews frames on hover; speed runs from 0.25× to 2×.
- The filmstrip button shows thumbnails of every file in the folder.

Opening a file the viewer cannot decode shows an error. In the right panel
it offers BB's own preview instead.
