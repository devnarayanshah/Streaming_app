# Live pipeline

Concrete plan for Phases 1–2: getting OBS → ingest → HLS → browser player
working, then adding a transcode ladder and ABR. System-level design lives in
[ARCHITECTURE.md](ARCHITECTURE.md); the end-to-end production build plan
(including codec policy) lives in [PRODUCTION.md](PRODUCTION.md).

Stack roles:

- **Next.js (`client/`)** — the web app and the video player (`hls.js`).
- **Elysia (`server/`)** — control-plane API: streams, stream keys, lifecycle,
  playback info. Not in the media path.
- **MediaMTX (`media/`, new)** — ingest server: accepts RTMP/SRT, terminates
  the publisher connection, exposes hooks and metrics.
- **FFmpeg worker (`worker/`, new)** — transcodes each live session into an
  HLS ladder.
- **Origin (`origin/`, new)** — nginx/Caddy serving HLS files. CDN in front
  in production.

## Protocols

| Direction | Protocol | Notes |
|---|---|---|
| OBS → ingest | **RTMP** | Default, works everywhere. Port 1935. H.264 + AAC. |
| OBS → ingest | **SRT** | Better on lossy networks, supports HEVC/AV1 later. MediaMTX listens on UDP 8890. Same stream key via `streamid`. |
| Ingest → player | **HLS (fMP4/CMAF)** | Start here. Universal via `hls.js`; native on Safari/iOS. |
| Low-latency later | **LL-HLS**, maybe **WebRTC** | LL-HLS first (2–5s). WebRTC only if sub-second interactivity is a requirement. |

## Codecs and output settings

- **Video out:** H.264 High profile, 8-bit 4:2:0 (`yuv420p`). This is the only
  codec combination that plays everywhere in browsers today. HEVC/AV1 output
  only after capability detection and fallback exist.
- **Audio out:** AAC-LC, 48 kHz, stereo, 128 kbps. Normalize loudness to about
  -14 LUFS with a true-peak ceiling around -1.5 dBTP.
- **Segments:** fMP4/CMAF, 2s segments, 2s GOP. Two seconds is the default
  latency/request-volume tradeoff; 4s is cheaper, 1s is lower latency but more
  requests. Pick with measurements.
- **GOP:** keyint = 2 × fps (120 at 60fps, 60 at 30fps), `sc_threshold=0`.
  Every rendition must have keyframes on the same segment boundaries or ABR
  switching will stutter.
- **Renditions:** cap at the source resolution and frame rate. Never upscale.

Example ladder for a 1080p60 source:

| Rendition | Resolution | FPS | Video | Audio | Total (approx) |
|---|---|---|---|---|---|
| 1080p60 | 1920×1080 | 60 | 6000k | 128k | ~6.1 Mbps |
| 720p60 | 1280×720 | 60 | 3000k | 128k | ~3.1 Mbps |
| 480p30 | 854×480 | 30 | 1500k | 128k | ~1.6 Mbps |
| 360p30 | 640×360 | 30 | 800k | 128k | ~0.9 Mbps |

If the source is 720p30, the ladder stops at 720p30 and below.

## FFmpeg reference command

Example for a 1080p60 source with three renditions. Treat this as a starting
point to benchmark, not a magic incantation.

```bash
ffmpeg -hide_banner -loglevel warning \
  -fflags +genpts -rw_timeout 10000000 \
  -i rtmp://mediamtx:1935/live/$STREAM_KEY \
  -filter_complex "
    [0:v]split=3[v0][v1][v2];
    [v0]fps=60,scale=1920:1080:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p[v0out];
    [v1]fps=60,scale=1280:720:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p[v1out];
    [v2]fps=30,scale=854:480:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p[v2out]" \
  -map "[v0out]" -c:v:0 libx264 -preset veryfast -tune zerolatency \
    -profile:v:0 high -b:v:0 6000k -maxrate:v:0 6600k -bufsize:v:0 12000k \
    -g 120 -keyint_min 120 -sc_threshold 0 \
  -map "[v1out]" -c:v:1 libx264 -preset veryfast -tune zerolatency \
    -profile:v:1 high -b:v:1 3000k -maxrate:v:1 3300k -bufsize:v:1 6000k \
    -g 120 -keyint_min 120 -sc_threshold 0 \
  -map "[v2out]" -c:v:2 libx264 -preset veryfast -tune zerolatency \
    -profile:v:2 high -b:v:2 1500k -maxrate:v:2 1650k -bufsize:v:2 3000k \
    -g 60 -keyint_min 60 -sc_threshold 0 \
  -map 0:a:0? -c:a aac -b:a 128k -ac 2 -ar 48000 \
  -f hls \
  -hls_time 2 -hls_list_size 30 \
  -hls_flags independent_segments+temp_file+delete_segments \
  -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4 \
  -master_pl_name master.m3u8 \
  -var_stream_map "v:0,a:0 v:1,a:0 v:2,a:0" \
  /hls/$SESSION/%v/index.m3u8
```

Notes:

- `-map 0:a:0?` allows no-audio sources. With `var_stream_map`, add a silent
  `anullsrc` audio input if the source has no audio, otherwise the audio group
  mapping fails.
- This example duplicates the AAC track per rendition. Fine for MVP; a shared
  `EXT-X-MEDIA` audio group is a later optimization.
- `-tune zerolatency` trades compression efficiency for latency. Benchmark
  without it if quality matters more than a second.
- `temp_file` makes FFmpeg write playlists/segments to temp names and rename
  them, so viewers never read a partial file.
- Add `-progress pipe:1` when the worker needs live stats (speed, fps, drops,
  bitrate) for metrics and logs.
- GPU path: replace `libx264` with `h264_nvenc` (or `h264_qsv`/`h264_vaapi`),
  adjust `-preset`/`-rc`/`-b:v` flags, and benchmark quality and concurrent
  sessions per card.

## HLS output rules

- Session directory is unique per `stream_session`, e.g.
  `/hls/<session_id>/master.m3u8`. Never reuse paths across sessions; it makes
  CDN caching and cleanup safe.
- Write files atomically (temp + rename). A viewer must never see a truncated
  playlist.
- Master playlist must include `BANDWIDTH`, `RESOLUTION`, `FRAME-RATE`, and
  `CODECS` for each variant so the player can pick sensibly.
- `#EXT-X-INDEPENDENT-SEGMENTS` in the playlist; clean segment boundaries.
- Live playlist window: ~30 segments (60s at 2s segments). Keep a few extra
  segments on disk beyond `hls_list_size` so in-flight requests do not 404
  when a segment ages out.
- Start viewers at the live edge: `liveSyncDurationCount` around 3 segments.
- Only add variants to the master once their first segment is ready; publish
  the master after at least one variant is playable, then update it as the
  other renditions come up.

## Origin and CDN

Origin (nginx/Caddy) rules:

- `Content-Type: application/vnd.apple.mpegurl` for `.m3u8`; `video/mp4` (or
  `video/iso.segment`) for `.m4s`/`.mp4`.
- CORS: allow the Next.js origin(s), `GET`/`HEAD`/`OPTIONS`, `Range` header.
  In dev, `http://localhost:3000` (or `3001` for prod profile).
- Caching: playlists short (`Cache-Control: no-cache` or `max-age=1`);
  segments immutable (`public, max-age=31536000, immutable`) because paths are
  session-scoped.
- In production, origin is not public: CDN pulls from it, with signed
  URLs/cookies for private streams. Keep the origin vendor-neutral.

## Player (Next.js)

- `hls.js` in a client component (`"use client"` + `useEffect`). Check
  `Hls.isSupported()`, otherwise fall back to native HLS (`video.canPlayType`),
  which covers Safari/iOS.
- Suggested starting config:

```ts
const hls = new Hls({
  enableWorker: true,
  lowLatencyMode: false,        // true for LL-HLS later
  liveSyncDurationCount: 3,
  maxBufferLength: 30,
  backBufferLength: 30,
});
```

- Autoplay is blocked unless muted: start muted, show an unmute control.
- Handle fatal errors: retry manifest/level/fragment loading with backoff,
  call `recoverMediaError()` once, then show a reconnect UI.
- Quality selector: `hls.levels` for manual selection, `hls.currentLevel = -1`
  for auto.
- Nudge latency drift: adjust `playbackRate` slightly or seek to the live edge
  if drift gets large.
- Destroy the `Hls` instance on unmount; clean up listeners.
- Show a small debug overlay (latency, current rendition, dropped frames,
  rebuffer count) while building — it makes bugs obvious.

## Local testing

Publish a synthetic stream without OBS:

```bash
ffmpeg -re -f lavfi -i testsrc2=size=1920x1080:rate=60 \
  -f lavfi -i sine=frequency=1000:sample_rate=48000 \
  -c:v libx264 -preset veryfast -pix_fmt yuv420p \
  -b:v 6000k -maxrate 6000k -bufsize 12000k \
  -g 120 -keyint_min 120 -sc_threshold 0 \
  -c:a aac -b:a 128k -ac 2 \
  -f flv rtmp://localhost:1935/live/<STREAM_KEY>
```

OBS settings:

- Service: Custom
- Server: `rtmp://localhost:1935/live`
- Stream key: `<STREAM_KEY>`
- Output: 1080p60 (or 720p30), CBR around 6000 kbps, keyframe interval 2s
- Encoder: x264 or NVENC, profile high
- Audio: AAC, 48 kHz, stereo, 128–160 kbps

SRT later: `srt://localhost:8890?streamid=live/<STREAM_KEY>`.

Check the output:

```bash
# master playlist exists and lists the renditions
curl -i http://localhost:8080/hls/<SESSION_ID>/master.m3u8

# variants and segments are decodable
ffprobe -v error -show_streams http://localhost:8080/hls/<SESSION_ID>/0/index.m3u8
ffprobe -v error -show_format http://localhost:8080/hls/<SESSION_ID>/master.m3u8
```

Test at least: 30fps and 60fps sources, 720p and 1080p, no audio, mono audio,
portrait video, encoder reconnect, and a long (2h+) run.

## Edge-case checklist

### Ingest

- [ ] Second publisher with the same key is rejected or takes over cleanly
      (pick one; never two sources on one path).
- [ ] Encoder reconnect within the grace window keeps the same session.
- [ ] Invalid/revoked key rejected at the auth hook; rotation kills the active
      session.
- [ ] No audio / mono / 5.1 / multiple audio tracks handled.
- [ ] VFR, interlaced, rotated, odd dimensions, 10-bit/HDR either normalized or
      rejected with a clear error.
- [ ] Stream idle with no frames hits the stale-session timeout.
- [ ] SRT loss/jitter behaves better than RTMP on a bad network.

### Transcode and packaging

- [ ] FFmpeg killed with `SIGKILL`: supervisor restarts with backoff; gives up
      cleanly after max retries; session marked degraded/errored.
- [ ] Worker restart/resume does not leave orphan FFmpeg processes.
- [ ] Disk watermark stops new segments before 100%; old window is evicted.
- [ ] Source below top rendition is capped, not upscaled.
- [ ] Multi-hour stream keeps A/V sync and stable memory.
- [ ] Master/variant playlists are never observed half-written.
- [ ] All renditions have aligned keyframes/GOPs.

### Delivery and playback

- [ ] CORS works from the Next.js origin; wrong origins are rejected in prod.
- [ ] Playlist cache headers are short; segments are immutable and long-lived.
- [ ] Segment 404 for an evicted segment returns a clean error and player
      recovers.
- [ ] Autoplay starts muted and unmutes on click.
- [ ] Safari/iOS uses native HLS and plays.
- [ ] ABR switches down on throttled network and back up when it improves.
- [ ] Backgrounding the tab and returning does not leave the player stuck.
- [ ] Unmounting the player destroys hls.js and stops network requests.
- [ ] Token expiry (when tokens land) refreshes without a full page reload.

## Acceptance criteria

**Phase 1**

- OBS publishes with a valid key; invalid keys are rejected.
- Live source plays in Chrome, Firefox, and Safari within ~3s.
- Encoder disconnect/reconnect recovers without restarting the server.
- No leftover FFmpeg/worker processes after a stream ends.

**Phase 2**

- 3–4 rendition ladder with a valid master playlist and ABR switching.
- Quality selector works (auto + manual).
- `kill -9` on FFmpeg mid-stream recovers automatically.
- 2h soak test passes with no A/V drift and stable memory/disk.
- Disk watermark evicts old segments; playlists stay valid.
- Origin serves correct CORS and cache headers.
