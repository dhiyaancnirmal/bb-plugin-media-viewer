## What you get

- **Zoom, pan and rotate in the right panel.** Images, videos and audio files open in a viewer instead of bb's fit-to-panel preview. Drag to pan, pinch or Ctrl/Cmd-scroll to zoom at the pointer, double-click to switch between Fit and a close-up, rotate in 90° steps, and switch the background between checkerboard, dark and light. Pixels stay sharp above 200%.
- **Fast on every machine.** Large screenshots open as a small preview made on the machine that holds them, then switch to the full-resolution original when you zoom in. Videos from other machines are copied to the bb server in the background, so seeking is a local disk read instead of a round trip across the relay.
- **Video you can inspect.** A seek bar that shows what has loaded and previews frames on hover, stepping one frame at a time at the video's real frame rate, 5-second jumps, loop, volume, speed from 0.25× to 2×, full screen, and copying the current frame. Videos the browser cannot play, such as 10-bit HEVC or MKV, are converted on demand when ffmpeg is installed.
- **Every file in the folder.** Previous and next, the arrow keys, or a thumbnail filmstrip step through the other images, videos and audio in the same folder, in name order. The next and previous files load in the background.
- **Media inline in chat.** Agents can write `::media{file="/path/to/shot.png"}` in a reply to show the same viewer in the message, with an optional caption, start time, loop, mute and autoplay, and a button that opens the file in the right panel.

## How it works

The viewer takes over wherever bb opens a matching file in the right panel: file links, the file picker and `bb thread open`. It shows the file straight away and lists the folder afterwards, so a slow machine never delays the first view. Previews, video posters, fast-start copies, hover thumbnails and converted videos are cached on the bb server's disk (1 GB and 72 hours by default, both adjustable in the plugin's settings). Files are served only through short-lived handles the viewer receives from bb, never by path.

To keep bb's own preview for a file type, choose it under Settings, File openers, or use Open with on a file.

The plugin ships a `media-viewer` skill that tells agents to put the files they want to show in one folder and open the first one in the right panel.

## Supported files

- Images: png, jpg, jpeg, webp, gif, avif, bmp, ico, svg, heic, heif, tif, tiff
- Video: mp4, m4v, mov, webm, mkv, avi, ogv
- Audio: mp3, m4a, aac, wav, ogg, oga, opus, flac

HEIC and TIFF images need `sips` (macOS), `ffmpeg` or ImageMagick on the machine that holds them or on the bb server. Posters, frame thumbnails, fast-start copies and conversions need `ffmpeg`; without it the viewer still plays everything the browser supports.
