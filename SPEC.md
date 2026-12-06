# Media Viewer Plugin `v0.2.0` — Performance & Architecture Spec

Target platform: **BB `v0.51.0`** (`@get-bb/plugin-sdk` `0.6.216`).
Repository: `/Users/dhiyaan/Code/bb-plugin-media-viewer` (plugin ID: `media-viewer`).

---

## 1. Empirically Measured `v0.1.0` Baseline & Root Causes

Measured live on `doji` (`host_8jxkez6x78`, BB server on `127.0.0.1:38886`) and enrolled remote hosts `Macbook` (`host_qcyijn78t3`) & `dahj.cs.purdue.edu` (`host_wqpzt8xzjh`) on 2026-12-05 (Macbook ↔ doji Tailscale RTT: ~54 ms; BB Connect relay RTT: ~460–485 ms).

### Measured Baseline Numbers (`v0.1.0` via BB `/api/v1/hosts/:id/files/...`)

| Scenario | File | Measured Server-Side Latency | Root Cause |
|---|---|---|---|
| Remote folder listing (blocking `resolve`) | `/Users/dhiyaan/Downloads` (Macbook) | **486 ms** (`458 ms` for `/Users/dhiyaan/Code`, `484 ms` for `dahj:/tmp`) | `server.ts` awaits `bb.sdk.hosts.directory()` synchronously before returning the target file URL |
| Remote PNG full load (1st / 2nd load) | `Screenshot...png` (2.66 MB, Macbook) | **1,937 ms** / **1,977 ms** | Raw lossless PNG proxied over `bb connect` relay on **every** view; BB returns `cache-control: private, no-cache`, zero server cache |
| Local PNG full load | `grail-pack-1600.png` (1.78 MB, doji) | **102 ms** | Raw PNG served uncached (`private, no-cache`) |
| Remote MP4 Range `0-65535` (header) | `215-spin-small.mp4` (5.82 MB, Macbook) | **468 ms** (`594 ms` on 10 MB MP4) | Cross-host `bb connect` relay round-trip |
| Remote MP4 Range `moov` at 99.5% | `215-spin-small.mp4` (offset 6,068,704) | **916 ms** | `moov` atom at **99.5%** of file (`215-spin-small.mp4`, `216-spin-candidate-small.mp4`, `IMG_6964.mov` at 99.8%) + non-zero remote range takes 2 relay RTTs |
| Remote MP4 seek to 25% / 75% / 95% | `215-spin-small.mp4` (256 KB ranges) | **942 ms** / **968 ms** / **948 ms** | Every seek hits `bb connect` relay (~950 ms per range) with zero server-side caching |
| Remote MP4 full download | `215-spin-small.mp4` (5.82 MB, Macbook) | **3,616 ms** (1.68 MB/s) | Relay throughput cap; repeated on cache miss |
| Local `doji` MP4 Range 0% / 75% | `dryrun.mp4` (8.0 MB, doji) | **17 ms** (cold) / **6.5 ms** (warm) | Local disk `206 Partial Content` is **~145x faster** than remote relay! |
| Video first frame end-to-end (remote MP4 w/ end `moov`) | `215-spin-small.mp4` | **~2,800–3,800 ms** | `hosts.directory` (460 ms) + `0-` range (470 ms) + `moov` end range (920 ms) + first GOP range (940 ms) + browser RTT |
| Video scrubbing UX (`app.tsx:278`) | Any remote video | **Multi-second freezes / stalls** | `<input type="range" onChange={(e) => (video.currentTime = ...)} />` fires 60 Hz unthrottled seeks, launching competing ~950 ms Range requests; hardcoded `1/30` frame step even on 60 fps videos |
| Browser compatibility | `IMG_6964.mov` (HEVC Main 10 `yuv420p10le`) | Fails on non-HEVC10 engines | No on-demand H.264 compatibility transcode fallback |

### Benchmark Reference of Local Media Tools (Measured)
- **Macbook**: `sips -Z 1920 -s format jpeg -s formatOptions 82`: **108 ms** (`2,599 KB PNG → 284 KB JPEG`); `ffmpeg -q:v 4`: **159 ms** (`293 KB JPEG`); `ffmpeg -c copy -movflags +faststart` (5.8 MB): **53 ms**; `ffmpeg` poster frame: **53 ms** (`47 KB`). Note: Homebrew `ffmpeg` on Macbook lacks `libwebp` encoder (`Unknown encoder 'libwebp'`), while `magick` supports WebP (`723 ms`, `109 KB`).
- **doji**: `ffmpeg -q:v 4`: **174 ms** (`1,735 KB PNG → 187 KB JPEG`); `ffmpeg -c:v libwebp -q:v 80`: **399 ms** (`93 KB WebP`); `magick`: **321 ms** (`103 KB WebP`); `ffmpeg -c copy -movflags +faststart` (8.0 MB): **116 ms**; `ffmpeg` poster: **169 ms** (`82 KB`).

---

## 2. Target Performance Goals

| Metric | `v0.1.0` Baseline | `v0.2.0` Target |
|---|---|---|
| RPC `resolvePrimary` (target media ready to load) | ~486 ms (blocked on `hosts.directory`) | **< 20 ms** local / **< 150 ms** remote (zero `hosts.directory` wait) |
| Remote 2.6 MB PNG — first view (preview) | ~2,450 ms | **< 750 ms** (host-compressed ~150–280 KB preview) |
| Remote 2.6 MB PNG — warm / repeat / prefetched | ~2,450 ms | **< 25 ms** server (**0 ms** browser `immutable` cache) |
| Local `doji` PNG — warm | ~102 ms | **< 15 ms** |
| Remote MP4 first frame (warm / faststart cached) | ~2,800–3,800 ms | **< 100 ms** server (poster immediate, `moov` at byte 32) |
| Remote MP4 seek to 25% / 75% / 95% (once cached on `doji`) | **942 / 968 / 948 ms** | **< 15 ms** server (**60–150x faster**) |
| Video scrubber drag | 60 Hz seek storm & stalls | **RAF-coalesced single-in-flight seek** (`fastSeek` while dragging, exact seek on release) + buffered range bar + hover sprite preview |

---

## 3. Target Architecture

### Module Structure (Clean, Testable, Zero Bloat)

```
bb-plugin-media-viewer/
├── package.json            # SDK 0.6.216, bb.server, bb.app, bb.host, scripts (typecheck, test, build)
├── tsconfig.json
├── vitest.config.ts
├── media.ts                # Shared extension tables, MIME lookup, pure helpers (server + app + host)
├── host-contract.ts        # Shared Zod RPC contract between server.ts and host.ts
├── host.ts                 # bb.host worker: fast local stat, MP4 moov check, host-side image preview & video probe/poster
├── mp4.ts                  # Pure-JS MP4/MOV atom parser (detects moov-after-mdat in <0.2ms, zero deps)
├── range.ts                # Pure RFC 9110 HTTP Range header parser & 206/416 header builder
├── cache.ts                # Disk-backed LRU cache (bb.storage.experimental_directory + SQLite index, TTL, size cap, atomic writes, in-flight dedup)
├── transcode.ts            # Capability probing & safe child_process wrappers (ffmpeg/ffprobe/sips/magick) with timeouts & graceful degradation
├── server.ts               # BB plugin backend: settings, non-blocking RPCs, secure handle registry, HTTP /media route, background ingest/eviction
├── app.tsx                 # BB plugin frontend entry (fileOpener + ::media messageDirective)
├── ui/
│   ├── MediaViewer.tsx     # Main viewer layout, keyboard shortcuts, filmstrip, adjacent prefetch, abort/teardown
│   ├── PanZoomStage.tsx    # 120fps ref-driven pan/zoom + rotation + background modes + progressive preview→original upgrade
│   ├── VideoControls.tsx   # Custom scrub bar (buffered ranges, hover sprite/timestamp, RAF-coalesced fastSeek, fps step, loop, volume, speed, frame copy)
│   ├── InfoPopover.tsx     # Compact metadata popover (dimensions, size, codec, fps, host, cache state)
│   └── hooks.ts            # Two-phase RPC resolution, token auto-refresh, prefetch cache, AbortController helpers
├── skills/media-viewer/SKILL.md
└── tests/
    ├── range.test.ts       # Range parsing, single/suffix/open-ended/unsatisfiable/malformed/If-Range
    ├── mp4.test.ts         # MP4/MOV atom inspection (faststart vs end-moov, 64-bit largesize, truncated)
    ├── cache.test.ts       # SQLite LRU eviction, TTL expiry, atomic writes, orphan cleanup, concurrent dedup
    ├── server.test.ts      # FakePluginHost tests: path traversal rejection, opaque handle security, non-blocking resolve, HTTP 206/304/416, fallback without ffmpeg
    └── host.test.ts        # createHostEntryHarness tests: inspectAndPreview, probeVideo, missing tools fallback
```

### 3.1 Supported Formats (`media.ts`)
- **Images**: `png`, `jpg`, `jpeg`, `webp`, `gif`, `avif`, `bmp`, `ico`, `svg`, plus `heic`, `heif`, `tif`, `tiff` (served via preview conversion to JPEG/WebP when tools exist, with fallback error message otherwise).
- **Video**: `mp4`, `m4v`, `mov`, `webm`, plus `mkv`, `avi`, `ogv` (playable via on-demand `compat` H.264/AAC transcode when `ffmpeg` is available).
- **Audio**: `mp3`, `m4a`, `aac`, `wav`, `ogg`, `oga`, `opus`, `flac`.
- Note: SVG, animated GIF, ICO, and small images (< 256 KB) skip lossy preview generation and serve `original` directly (preserving transparency/animation/vectors).

### 3.2 Security & Path Confinement Invariants
1. **Strict path validation** in `locate()` (same or stricter than `v0.1.0`):
   - Reject null bytes (`\0`), control chars, `..` segments, Windows drive prefixes on relative paths, and paths escaping their root after `path.posix.normalize`.
2. **Opaque server-issued media handles (Zero Path Injection on HTTP)**:
   - The HTTP route `GET /media` & `HEAD /media` (mounted with `{ auth: "local" }`) accepts ONLY:
     - `id`: opaque server-generated handle (`crypto.randomBytes(16).toString("base64url")`) mapped in a bounded server-side LRU registry (`max 4,096 entries`) created **exclusively** after `locate()` succeeds inside an authenticated RPC call.
     - `variant`: strict allowlist `"original" | "preview" | "faststart" | "poster" | "sprite" | "compat"`.
     - `v`: optional cache-buster version tag (`mtimeMs-sizeBytes` or content tag).
   - Never accept raw filesystem paths, `hostId`, or `upstreamUrl` from HTTP query strings.
   - All child processes (`ffmpeg`, `ffprobe`, `sips`, `magick`) MUST use `execFile`/`spawn` with explicit argument arrays (`shell: false`), `--` or `file:` prefixing where applicable, strict timeouts (e.g., 15s for preview/poster/faststart, 90s for compat transcode), and `AbortSignal` cleanup.
   - Every response sets `X-Content-Type-Options: nosniff`; SVG responses additionally set `Content-Security-Policy: sandbox`.

### 3.3 Non-Blocking Two-Phase RPC Contract (`server.ts`)
Split `v0.1.0`'s blocking `resolve` into clean, fast methods:
1. **`resolvePrimary({ source, path })`**:
   - Resolves `locate(source, path)` — **NEVER calls `bb.sdk.hosts.directory`!**
   - Checks local disk cache & probes metadata fast:
     - If **local on server** (`hostId === primaryHostId` and absolute path known): `fs.stat` (< 1 ms) + pure-JS `isMp4MoovAtEnd()` (< 0.2 ms) + cache lookup. If local MP4/MOV ≤ `maxIngestMb` has `moov` at end and `ffmpeg` is available, triggers faststart remux (for ≤ 50 MB local files, await up to 400 ms so first response is already `faststart`, otherwise return `original` while remux completes).
     - If **remote host** and `hostWorkerEnabled` setting is true and absolute path known:
       - Check `doji` cache first (keyed by `hostId + filePath` — validate freshness with quick stat or serve cached with background revalidation if mtime check is fast; wait: to avoid stale files after an agent overwrites a screenshot at the same path, always verify `mtimeMs + sizeBytes` via a fast stat/head or host RPC! Note: `fs.stat` on host worker or `HEAD` on loopback is 1 RTT — wait: if we combine `stat` + `preview` in ONE `host.call("inspectAndPreview", { path, knownVersion })` call, on cache hit where `knownVersion === currentVersion`, the host returns `{ unchanged: true }` in 1 RTT with **0 bytes** of image payload, and on cache miss/change it returns the new `{ width, height, previewBase64 }` in that SAME single RTT! That gives 100% freshness + 1 RTT max!).
       - Even faster for repeat opens within a short window (e.g. 2 seconds, like stepping back and forth in a folder): skip remote stat revalidation for 2s (`freshTtlMs = 2000`), giving **< 5 ms** instant response when flipping between images!
     - Registers the opaque `mediaId` handle and returns immediately:
       ```ts
       {
         item: {
           id: string,
           name: string,
           kind: "image" | "video" | "audio",
           version: string,          // e.g. `${mtimeMs}-${sizeBytes}` or etag hash
           sizeBytes: number | null,
           width: number | null,
           height: number | null,
           durationSec: number | null,
           fps: number | null,
           codec: string | null,
           moovAtEnd: boolean | null,
           hostLabel: string | null,
           isLocalHost: boolean,
           cacheState: "hit" | "warming" | "pass-through",
           urls: {
             original: string,
             preview: string | null,   // WebP/JPEG preview for large/convertible images
             faststart: string | null, // Set ONLY when faststart artifact is ready or local-remuxable
             poster: string | null,    // Video first-frame JPEG/WebP
             sprite: string | null,    // Hover-scrub thumbnail sprite sheet
             compat: string | null,    // On-demand H.264 transcode URL (if ffmpeg available)
           },
           previewMaxDim: number | null,
           spriteMeta: { cols: number; count: number; thumbWidth: number; thumbHeight: number } | null,
           target: Target | null,
           folderKey: string | null,   // Passed to listSiblings
         }
       }
       ```
     - For remote videos not yet in `doji` cache (and ≤ `maxIngestMb`), kicks off a **non-blocking background raw ingest** immediately on `resolvePrimary` so by the time the user watches the first 2 seconds or clicks to seek, the video is already on `doji` local SSD!
2. **`listSiblings({ source, path })`**:
   - Calls `bb.sdk.hosts.directory` (cached in-memory for 5s per `hostId:dir`) and returns the sorted list of sibling media files `{ items: SiblingStub[], index: number }` (lightweight stubs with `{ id, name, kind, target, previewUrl, originalUrl }` — never probes/transcodes every file in a 200-file Downloads folder!).
3. **`prefetch({ ids })`**:
   - Lightweight fire-and-forget RPC accepting up to 2 adjacent `mediaId`s (`index + 1`, `index - 1`). Warms their preview / poster / raw video cache in the background at low concurrency (max 2 concurrent background jobs) so pressing `ArrowRight` is instantaneous!
4. **`probeSprite({ id })`** (or `status({ id })`):
   - Allows the frontend to check whether background `sprite` or `faststart` finished without blocking initial playback.
5. **`clearCache()`** & **`cacheStats()`**:
   - Inspects cache bytes/entries/hit-rate and allows clearing the disk cache cleanly.

### 3.4 Byte-Layout Immutability & Dedicated HTTP Streaming Route (`GET` & `HEAD` `/media`)
**CRITICAL INVARIANT**: Under a given `(id, variant, v)` URL, byte offsets MUST NEVER change!
- `variant=original`: ALWAYS serves the exact original file bytes.
  - If local on `doji`: streams directly from disk via `fs.createReadStream({ start, end })`.
  - If remote and cached in `doji` raw cache: streams directly from `doji` cache file via `fs.createReadStream({ start, end })` (**~6 ms**!).
  - If remote and NOT yet cached: proxies the request (including `Range` header!) to `${bb.server.loopbackBaseUrl}${upstreamUrl}` (streaming body straight through without buffering) AND triggers deduplicated background raw ingest (for files ≤ `maxIngestMb`). Once raw ingest atomically finishes, subsequent `Range` requests on the SAME `variant=original` URL seamlessly serve from `doji` local SSD with 100% identical byte offsets!
- `variant=faststart`: ALWAYS serves the faststart-remuxed MP4 from `doji` cache (`ffmpeg -c copy -movflags +faststart`). Only advertised in `urls.faststart` once ready (or for local files that remux on first request).
- `variant=preview`: Serves the compressed JPEG/WebP preview from `doji` cache (or generates on-demand via host worker / local tools, falling back to `original` cleanly if tools fail or file is small/SVG/GIF).
- `variant=poster`: Serves the video first-frame JPEG/WebP (generated via host worker or `doji` `ffmpeg`).
- `variant=sprite`: Serves the 12-frame hover-scrub sprite JPEG (generated via fast keyframe-seeking `ffmpeg` once video is local/cached; returns `202` or `404` while unavailable so UI degrades cleanly to timestamp-only hover).
- `variant=compat`: On-demand H.264 (`libx264 -preset veryfast -crf 23 -pix_fmt yuv420p`) + AAC + `+faststart` transcode cached on `doji` SSD for codecs the browser fails to decode (e.g. HEVC 10-bit `.mov`, `.mkv`). Deduplicated via `inFlight` map.

**HTTP Range & Caching Semantics (`range.ts`)**:
- Support `HEAD` and `GET`.
- Always send `Accept-Ranges: bytes`, `ETag: "<strong-or-version-etag>"`, `X-Content-Type-Options: nosniff`.
- When `v` query parameter is present and non-empty: `Cache-Control: private, max-age=31536000, immutable`. Otherwise `Cache-Control: private, max-age=60`.
- Honor `If-None-Match` → `304 Not Modified`.
- Honor `Range: bytes=start-end`, `bytes=start-`, `bytes=-suffix` (single range; multi-range falls back to full `200` per RFC 9110).
- Honor `If-Range`: if `If-Range` doesn't match current `ETag`, ignore `Range` and return full `200`.
- Out-of-bounds range → `416 Range Not Satisfiable` with `Content-Range: bytes */<totalSize>`.
- Always clean up `fs.ReadStream` on `request.signal` abort to prevent FD leaks!

### 3.5 Disk-Backed LRU Cache (`cache.ts`)
- Files stored under `path.join(bb.storage.experimental_directory(), "cache")` with sharded filenames (`<sha256-prefix>/<hash>.<ext>`).
- Metadata stored in `bb.storage.database()` (`media_cache` table created via append-only `bb.storage.migrate()`).
- Atomic writes: write to `<target>.tmp-<random>`, rename into place, upsert SQLite row.
- Startup recovery: remove stale `*.tmp-*` files and reconcile missing/orphaned files.
- Eviction: when total bytes exceed `cacheMaxMb` (default `1024` MB) or entries exceed `cacheTtlHours` (default `72` h), delete least-recently-accessed entries (both file and SQLite row) in batches + periodic `PRAGMA incremental_vacuum(64)`.
- Concurrency: in-memory `inFlight` promise map keyed by `(cacheKey, variant)` so duplicate concurrent requests share one download/transcode; global background semaphore (max 2 concurrent background ingest/transcode jobs) so background work never starves foreground streaming.

### 3.6 Host Worker (`host.ts` + `host-contract.ts`)
- Registered via `package.json` `"bb": { ..., "host": "./host.ts" }`.
- Uses `experimental_defineHostEntry` from `@get-bb/plugin-sdk/host` (note: run `bb plugin types` after adding `bb.host` to keep SDK dependency placement exact).
- Two read-only, `experimental_retryable: true` methods:
  1. `inspectAndPreview({ path, knownVersion, maxDim, quality, wantPreview })`:
     - `fs.stat(path)` → compute `version = "${mtimeMs}-${sizeBytes}"`.
     - If `knownVersion && knownVersion === version` → return `{ unchanged: true, version, sizeBytes, mtimeMs }` immediately!
     - Otherwise read dimensions + (if `wantPreview` and size > 256 KB and convertible raster format) generate preview locally using fastest available tool (`sips` on macOS ~100ms, `ffmpeg -q:v 4` ~160ms, or `magick` WebP) into `context.experimental_paths.tempDir`, read bytes (cap at 3 MiB), delete temp file, return base64 + mime + natural `{ width, height }`.
  2. `probeVideo({ path, knownVersion, wantPoster })`:
     - `fs.stat(path)` → compute `version`.
     - Pure-JS `isMp4MoovAtEnd()` reading first 128 bytes.
     - `ffprobe` (if installed, 5s timeout) for `{ width, height, durationSec, fps, codec }`.
     - If `wantPoster` and `ffmpeg` installed: extract frame 0 JPEG (`scale='min(960,iw)':-2 -q:v 4`, ~50ms, ~45 KB) and return base64!
- Respects `context.signal` & `context.lifecycle.signal`: kills spawned child processes immediately on abort/dispose!
- Server ALWAYS wraps `host.call(...)` in try/catch with a short timeout (e.g. 6s) and transparently falls back to `bb.server.loopbackBaseUrl` if the host worker is unavailable, offline, or errors.

### 3.7 Plugin Settings (`bb.settings.define`)
- `cacheMaxMb`: number (default `1024`, min `64`, max `16384`) — Disk cache cap in MB.
- `cacheTtlHours`: number (default `72`, min `1`, max `720`) — Cache entry TTL in hours.
- `maxIngestMb`: number (default `150`, min `10`, max `2048`) — Max remote video size to auto-cache on server for instant seeking.
- `previewMaxDim`: number (default `1920`, min `640`, max `4096`) — Max width/height of fast image previews before full-res zoom upgrade.
- `previewQuality`: number (default `82`, min `50`, max `95`) — Preview compression quality.
- `hostWorkerEnabled`: boolean (default `true`) — Generate image previews & video posters on the source machine to minimize cross-host transfer.

---

## 4. Frontend UX & Polish Requirements (`app.tsx` + `ui/*`)

Apply Emil Kowalski & Jakub Krehel UI craft principles (crisp feedback, physical responsiveness, restrained motion, zero layout shift, accessible keyboard & touch ergonomics):

1. **Zero Layout Shift (CLS = 0)**:
   - Use known `{ width, height }` from `resolvePrimary` immediately to compute fitted viewport geometry before bytes finish loading.
   - Show subtle, calm loading shimmer/skeleton or instant poster frame — never jump toolbar or canvas size.
2. **Progressive Image Viewing**:
   - Load `urls.preview ?? urls.original` first.
   - When zoomed beyond preview resolution (`scale * dpr > previewMaxDim / naturalMaxDim * 1.05`) OR user clicks `100%` / `Full`, asynchronously fetch `urls.original` into an offscreen `new Image()`, await `img.decode()`, and swap cleanly with **zero flash & zero pan/zoom reset**.
   - Subtle status pill in toolbar when viewing `Preview` vs `Original` (clickable to force original immediately).
3. **120fps Pan, Zoom, Rotate & Background Modes**:
   - Update CSS `transform: translate3d(x, y, 0) scale(s) rotate(r)` directly via ref during active drag/pinch (`will-change: transform` only while interacting), committing React state smoothly on animation frame / gesture end so the toolbar & controls never thrash!
   - Smooth double-click zoom toggle at cursor (respecting `prefers-reduced-motion`).
   - Crisp `image-rendering: pixelated` when `scale > 2`.
   - `R` / toolbar button to rotate images 90° clockwise.
   - Background toggle cycle (`Checkerboard` / `Dark` / `Light`) for inspecting transparent UI screenshots & dark/light assets.
4. **Rock-Solid, Zero-Jank Video Scrubbing & Controls**:
   - Custom pointer-driven scrub bar replacing `<input type="range">`:
     - Shows **buffered time ranges** (`video.buffered`) clearly on the track.
     - Shows **hover timestamp pill** + **sprite thumbnail preview** (when `urls.sprite` is available) positioned cleanly within viewport bounds (never clipped!).
     - **RAF-coalesced single-in-flight seek**:
       - On pointer down: remember `wasPlaying`, pause video, start scrubbing.
       - On pointer move: update visual playhead immediately (60–120fps visual feedback!), and coalesce actual media seeks so at most **one** seek is in flight at a time — use `video.fastSeek(t)` when supported during drag for instant keyframe preview, queueing only the latest target `t` until `seeked` fires!
       - On pointer up: issue one exact `video.currentTime = finalTime` seek and resume playback if `wasPlaying`.
     - Subtle buffering spinner ONLY when `waiting` lasts > 250 ms (no flickering spinners on 10 ms local seeks!).
   - Accurate **frame stepping** (`,` / `.` and buttons) using probed `item.fps ?? 30`.
   - **Loop toggle** (`L`), **±5s jump** (`J`/`K` or `Shift+ArrowLeft`/`Shift+ArrowRight`), **Mute** (`M`) + compact volume slider, **Playback speed** (`0.25×`, `0.5×`, `0.75×`, `1×`, `1.25×`, `1.5×`, `2×`), **Fullscreen** (`F`), **Copy current image / video frame to clipboard** (`C`, with Sonner toast feedback), **Download**, and **Info popover** (`I`: dimensions, file size, codec, fps, host, cache status).
   - Automatic **compat fallback**: if `<video>` fires `onError` and `urls.compat` is available (and not yet tried), automatically switch to `urls.compat` with a clear `"Transcoding for browser playback…"` status before showing the error fallback (which retains `"Use BB's preview"` in panel mode).
5. **Fast Folder Stepping, Cancellation & Filmstrip**:
   - Rapid `ArrowLeft`/`ArrowRight` cancels stale `resolvePrimary` calls (`AbortController`/generation counter) and immediately tears down previous `<video>` (`pause()`, `removeAttribute("src")`, `load()`) so no zombie range downloads linger.
   - Automatic background prefetch of `index + 1` and `index - 1` (calls `prefetch` RPC + preloads preview image).
   - Optional collapsible **thumbnail filmstrip** toggle when folder has > 1 media item (lazy-loaded thumbnails with `loading="lazy"`), letting users jump directly to any item.
6. **Enhanced `::media` Inline Directive**:
   - Backward-compatible with `v0.1.0`: `::media{file="..."}`, `source="thread-storage"`, `height="400"`.
   - New optional attributes: `caption="..."`, `start="12.5"` (initial video timestamp), `loop="true"`, `muted="true"`, `autoplay="true"`.
   - Auto-recovers once if an HTTP media handle expires after a plugin reload (`410`/`404` → re-call `resolvePrimary`).

---

## 5. Testing & Verification Requirements

- `package.json` scripts:
  - `"typecheck": "tsc --noEmit"`
  - `"test": "vitest run"`
  - `"build": "bb plugin build ."`
- Unit & contract tests (using Vitest + `@get-bb/plugin-sdk/testing` + `@get-bb/plugin-sdk/testing/host`):
  1. `range.test.ts`: valid single ranges, open-ended, suffix, clamped end, `416` unsatisfiable, malformed headers, `If-Range` matching/mismatching.
  2. `mp4.test.ts`: faststart (`ftyp` + `moov` + `mdat`), end-moov (`ftyp` + `free` + `mdat` + `moov`), 64-bit largesize box, truncated/non-MP4 buffers.
  3. `cache.test.ts`: put/get/touch, LRU eviction under size cap, TTL expiration, atomic temp-file cleanup, concurrent in-flight deduplication.
  4. `server.test.ts`: path traversal rejection (`..`, absolute on relative, null byte), opaque handle enforcement (unregistered handle → 404, invalid variant → 400), non-blocking `resolvePrimary` (succeeds without `hosts.directory`), HTTP `206` / `304` / `416` streaming, graceful degradation when `ffmpeg` is missing and when host worker fails.
  5. `host.test.ts`: `inspectAndPreview` unchanged fast-path, stat + dimensions, `probeVideo` moov detection, graceful handling when external binaries are absent.
  6. `experimental_scanPublicSdkOnly` assertion ensuring zero private `@bb/*` imports.
- Ground-truth live verification on `doji` + `Macbook`:
  - `npm run typecheck`, `npm test`, `bb plugin build .` all green.
  - Installed & running on `doji` (`bb plugin list` shows `media-viewer` running with 0 errors).
  - Live before-vs-after timing benchmark on `215-spin-small.mp4`, `216-spin-candidate-small.mp4`, `IMG_6964.mov`, `dryrun.mp4`, and Macbook/doji high-res PNGs (TTFB, `206 Partial Content`, seeks at 25% / 75% / 95%, cold vs warm).
  - Visual verification of both right-panel opener and inline `::media` directive in BB.
