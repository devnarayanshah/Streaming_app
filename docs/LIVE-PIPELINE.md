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
  HLS ladder. Co-located with the origin on the same node/disk.
- **Origin (`origin/`, new)** — nginx/Caddy serving HLS files. CDN in front
  in production.

**Phase split:** Phase 1 uses MediaMTX's built-in HLS output as a
source-quality passthrough (H.264/AAC from OBS, no transcode). Phase 2 adds the
worker ladder and switches playback to the worker-generated manifests. Do not
run both HLS outputs on the same path; give them separate session paths during
the transition. **Never expose MediaMTX's HLS URL directly if its path contains
the stream key** — viewers would see the ingest credential. Put a proxy/origin
in front with a public session path that rewrites to MediaMTX internally (or
hide the key another way) even in Phase 1.

## Protocols

| Direction | Protocol | Notes |
|---|---|---|
| OBS → ingest | **RTMP** | Default, works everywhere. Port 1935. H.264 + AAC. Prefer RTMPS (TLS) when exposed publicly. |
| OBS → ingest | **SRT** | Better on lossy networks, supports HEVC/AV1 later, can be encrypted with a passphrase. MediaMTX listens on UDP 8890. Same stream key via `streamid`. |
| Ingest → worker | **RTSP (TCP) or SRT pull** | Internal read from MediaMTX on the private network. Do not pull RTMP or HLS for transcoding: RTMP is publish-oriented, and HLS adds segment latency and unnecessary remuxing. |
| Worker → player | **HLS (fMP4/CMAF)** | Start here. Universal via `hls.js`; native on Safari/iOS. |
| Low-latency later | **LL-HLS**, maybe **WebRTC** | LL-HLS first (2–5s). WebRTC only if sub-second interactivity is a requirement. FFmpeg's HLS muxer does not emit spec-compliant LL-HLS; that phase needs a packager/remux path (MediaMTX/OvenMediaEngine or a dedicated packager). |

Worker reads from MediaMTX also hit the auth hook (`action=read`). Allow reads
only from the private worker network or with an internal credential; never
open unauthenticated reads to the public.

## Codecs and output settings

- **Video out:** H.264 High profile, 8-bit 4:2:0 (`yuv420p`). This is the only
  codec combination that plays everywhere in browsers today. HEVC/AV1 output
  only after capability detection and fallback exist.
- **Audio out:** AAC-LC, 48 kHz, stereo, 128 kbps. Normalize loudness to about
  -14 LUFS with a true-peak ceiling around -1.5 dBTP. Downmix 5.1 to stereo.
- **Segments:** fMP4/CMAF, 2s segments, 2s GOP. Two seconds is the default
  latency/request-volume tradeoff; 4s is cheaper, 1s is lower latency but more
  requests. Pick with measurements.
- **GOP:** keyint = 2 × fps (120 at 60fps, 60 at 30fps), `sc_threshold=0`, plus
  `-force_key_frames "expr:gte(t,n_forced*2)"` so segment cuts are deterministic
  even with timestamp jitter. Every rendition must have keyframes on the same
  timestamp boundaries or ABR switching will stutter.
- **Renditions:** cap at the source resolution and frame rate. Never upscale.
- **Preflight:** the worker runs `ffprobe` before encoding: video/audio stream
  presence, codec, pixel format/bit depth, resolution, rotation, fps, audio
  channels/layout, and HDR metadata. It builds the FFmpeg args from that, caps
  the ladder, and rejects unsupported input with a clear error. Audio-only or
  video-only sources are rejected in the first version (define support later).
- **Sync:** `aresample=async=1:first_pts=0` on audio and constant-frame-rate
  output. Never rely on source timestamps alone for multi-hour streams.

Example ladder for a 1080p60 source:

| Rendition | Resolution | FPS | Video | Audio | Total (approx) |
|---|---|---|---|---|---|
| 1080p60 | 1920×1080 | 60 | 6000k | 128k | ~6.1 Mbps |
| 720p60 | 1280×720 | 60 | 3000k | 128k | ~3.1 Mbps |
| 480p30 | 854×480 | 30 | 1500k | 128k | ~1.6 Mbps |
| 360p30 | 640×360 | 30 | 800k | 128k | ~0.9 Mbps |

If the source is 720p30, the ladder stops at 720p30 and below.

## FFmpeg reference command

Example for a 1080p60 source with three renditions (1080p60, 720p60, 480p30).
This is tested for syntax but still a starting point to benchmark, not a magic
incantation.

```bash
ffmpeg -hide_banner -loglevel warning -nostats \
  -fflags +genpts \
  -rtsp_transport tcp -i rtsp://mediamtx:8554/live/$STREAM_KEY \
  -filter_complex "
    [0:v]split=3[v0][v1][v2];
    [v0]fps=60,scale=1920:1080:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p[v0out];
    [v1]fps=60,scale=1280:720:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p[v1out];
    [v2]fps=30,scale=854:480:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p[v2out];
    [0:a]aresample=async=1:first_pts=0,loudnorm=I=-14:TP=-1.5:LRA=11,asplit=3[a0][a1][a2]" \
  -map "[v0out]" -c:v:0 libx264 -preset veryfast \
    -profile:v:0 high -b:v:0 6000k -maxrate:v:0 6600k -bufsize:v:0 12000k \
    -g 120 -keyint_min 120 -sc_threshold 0 \
    -force_key_frames:v:0 "expr:gte(t,n_forced*2)" \
  -map "[v1out]" -c:v:1 libx264 -preset veryfast \
    -profile:v:1 high -b:v:1 3000k -maxrate:v:1 3300k -bufsize:v:1 6000k \
    -g 120 -keyint_min 120 -sc_threshold 0 \
    -force_key_frames:v:1 "expr:gte(t,n_forced*2)" \
  -map "[v2out]" -c:v:2 libx264 -preset veryfast \
    -profile:v:2 high -b:v:2 1500k -maxrate:v:2 1650k -bufsize:v:2 3000k \
    -g 60 -keyint_min 60 -sc_threshold 0 \
    -force_key_frames:v:2 "expr:gte(t,n_forced*2)" \
  -map "[a0]" -map "[a1]" -map "[a2]" \
  -c:a:0 aac -b:a:0 128k -ac:a:0 2 -ar:a:0 48000 \
  -c:a:1 aac -b:a:1 128k -ac:a:1 2 -ar:a:1 48000 \
  -c:a:2 aac -b:a:2 128k -ac:a:2 2 -ar:a:2 48000 \
  -progress pipe:1 \
  -f hls \
  -hls_time 2 -hls_list_size 30 \
  -hls_flags independent_segments+temp_file \
  -hls_segment_type fmp4 \
  -hls_fmp4_init_filename init.mp4 \
  -hls_segment_filename "/hls/$SESSION/$ATTEMPT/%v/seg_%06d.m4s" \
  -var_stream_map "v:0,a:0 v:1,a:1 v:2,a:2" \
  /hls/$SESSION/$ATTEMPT/%v/index.m3u8
```

Notes:

- **Each rendition needs its own audio output stream.** FFmpeg rejects reusing
  one `a:0` in multiple variant definitions (`Same elementary stream found more
  than once...`). `asplit` is cheap; three AAC encodes are negligible next to
  video. A shared `EXT-X-MEDIA` audio group is a later optimization.
- **No silent audio source:** if `ffprobe` finds no audio, the worker adds a
  silent `anullsrc` input instead of `[0:a]`, before `asplit`. Do not use a
  conditional map for this; build the command from the probe result.
- **No `-tune zerolatency`:** for 2s HLS segments it mostly sacrifices
  compression efficiency (no B-frames/lookahead) without buying meaningful
  latency. Benchmark normal `veryfast` first. For clean ABR switching add
  closed-GOP/forced-IDR options (`-forced-idr 1`,
  `-x264-params open-gop=0:scenecut=0`) once verified in CI.
- **Quality tuning:** preset, capped-CRF vs CBR, top-rung passthrough, ladder
  bitrates, HEVC/AV1 fallback, VMAF measurement, and the latency upgrade path
  are covered in [PRODUCTION.md §14](PRODUCTION.md#14-quality-latency-and-compression).
- **`temp_file`** makes FFmpeg write playlists/segments under temporary names
  and rename them, so viewers never read a partial file. It does not clean up
  old segments.
- **No `delete_segments`:** it deletes segments the moment they leave the
  playlist, so in-flight viewers and CDN fills can hit 404s. A worker sweeper
  removes segments older than the playlist window plus a retention margin.
- **Init filename:** with `var_stream_map`, FFmpeg suffixes the init file per
  variant (`init_0.mp4`, `init_1.mp4`, ...) even if `init.mp4` is requested.
  Read the generated variant playlists with `ffprobe`/parser; do not hardcode
  `init.mp4`.
- **Master playlist:** do not rely on `-master_pl_name` in production. FFmpeg
  writes it immediately (before variants are playable) and omits `FRAME-RATE`.
  The worker generates `/hls/$SESSION/master.m3u8` atomically with `BANDWIDTH`,
  `AVERAGE-BANDWIDTH`, `RESOLUTION`, `FRAME-RATE`, and accurate `CODECS`, and
  adds variants only once their first segment is ready. Keep FFmpeg's auto
  master off (omit `-master_pl_name`).
- **Codec strings:** derive from the actual stream, not a fixed example.
  1080p30 High is typically `avc1.640028` (level 4.0); 1080p60 typically
  `avc1.64002a` (level 4.2). Audio is `mp4a.40.2`.
- **Loudness:** single-pass `loudnorm` can add CPU/latency and pumps on some
  sources. Measure it; alternatives are a simpler gain + limiter, or
  `dynaudnorm` if speech normalization matters more than exact LUFS.
- **`-progress pipe:1`** gives the worker live stats (speed, fps, drops,
  bitrate) for metrics and logs. Do not log the full argv: it contains the
  stream key.
- **GPU path:** replace `libx264` with `h264_nvenc` (or `h264_qsv`/`h264_vaapi`),
  adjust `-preset`/`-rc`/`-b:v`/keyframe flags, and benchmark quality and
  session-count limits (each rendition is one encoder session).
- **Authoring license:** FFmpeg builds with `libx264` are GPL; H.264/AAC also
  have patent-licensing considerations. If the product is distributed rather
  than self-hosted internally, review the encoder/FFmpeg build licensing (hardware
  encoders, LGPL builds, or commercial licenses). See PRODUCTION.md.

## HLS output rules

- Session directory is unique per `stream_session`, e.g.
  `/hls/<session_id>/master.m3u8`. Never reuse paths across sessions; it makes
  CDN caching and cleanup safe.
- **Attempt directory per FFmpeg run:** FFmpeg is not resumed; a restart is a
  new encoding run. Write to `/hls/<session_id>/<attempt>/<variant>/...` and
  atomically swap the session master to the new attempt's variant playlists.
  Overwriting `index.m3u8` in place on restart resets media sequence/segments
  under existing viewers and causes stalls/404s. Players will rebuffer briefly
  across an attempt switch. Existing hls.js sessions keep polling the old
  variant playlist until they hit an error/stall; the player must detect a
  stalled attempt and reload playback info/master (or use an appended
  `EXT-X-DISCONTINUITY` scheme) to move to the new attempt.
- Write files atomically (temp + rename). A viewer must never see a truncated
  playlist.
- Master playlist must include `BANDWIDTH`, `RESOLUTION`, `FRAME-RATE`, and
  `CODECS` for each variant so the player can pick sensibly. Add `AVERAGE-BANDWIDTH`
  when measured/known.
- `#EXT-X-INDEPENDENT-SEGMENTS` in the playlist; clean segment boundaries;
  `#EXT-X-MAP` points at the variant's init file.
- Live playlist window: ~30 segments (60s at 2s segments). Keep a few extra
  segments on disk beyond `hls_list_size` (e.g. 5–10) so in-flight requests do
  not 404 when a segment ages out. The worker sweeper deletes beyond that margin
  and removes the whole session directory after a retention delay when ended.
- Start viewers at the live edge: `liveSyncDurationCount` 2–3 segments. Two
  gives lower latency; three is safer on shaky networks.
- Sweeper must also remove orphaned attempt directories after worker crashes.

## Origin and CDN

Origin (nginx/Caddy) rules:

- `Content-Type: application/vnd.apple.mpegurl` for `.m3u8`; `video/mp4` (or
  `video/iso.segment`) for `.m4s`/`.mp4`.
- Only `GET`, `HEAD`, `OPTIONS`; no autoindex, no directory listing, no access
  to dotfiles; serve only the `/hls` root.
- CORS: allow the Next.js origin(s), `GET`/`HEAD`/`OPTIONS`, `Range` header.
  In dev, `http://localhost:3000` (or `3001` for prod profile). If signed
  cookies are used for playback later, add `Access-Control-Allow-Credentials`
  and avoid wildcard origins.
- Caching: playlists short (`Cache-Control: no-cache` or `max-age=1`); master
  playlist `no-cache`; segments immutable (`public, max-age=31536000, immutable`)
  because paths are session/attempt-scoped.
- In production, origin is not public: CDN pulls from it, with signed
  cookies/URLs for private streams. Prefer signed cookies (or configure the CDN
  to exclude a query token from the cache key) so segments stay cacheable and
  the token does not leak into logs. Keep the origin vendor-neutral.
- Origin and worker must share the same node/local disk. If the origin is on a
  different host, do not paper over it with NFS for the hot path; either
  co-locate them or push segments to an object store/CDN upload path.

## Player (Next.js)

- `hls.js` in a client component (`"use client"` + `useEffect`). Check
  `Hls.isSupported()`, otherwise fall back to native HLS (`video.canPlayType`),
  which covers Safari/iOS. Native fallback needs `controls`, `playsInline`, and
  should not pretend to have a custom quality selector (iOS native HLS manages
  quality itself).
- Suggested starting config:

```ts
const hls = new Hls({
  enableWorker: true,
  lowLatencyMode: false,        // true only with real LL-HLS packaging
  liveSyncDurationCount: 2,     // 3 for more safety on poor networks
  maxBufferLength: 30,
  backBufferLength: 30,
});
```

- Autoplay is blocked unless muted: start muted, show an unmute control, and
  handle `video.play()` rejection.
- Handle fatal errors: retry manifest/level/fragment loading with backoff,
  call `recoverMediaError()` once, then show a reconnect UI. A 404 on an old
  segment should trigger a playlist reload rather than a hard fail. Detect a
  persistently stalled/unchanged live playlist after a worker attempt switch
  and reload `/playback` info/master rather than waiting forever.
- Quality selector: `hls.levels` for manual selection, `hls.currentLevel = -1`
  for auto.
- Nudge latency drift: adjust `playbackRate` slightly or seek to the live edge
  if drift gets large; use `hls.maxLiveSyncPlaybackRate` and related built-ins
  where possible. Handle `visibilitychange` returning from a background tab.
- Destroy the `Hls` instance on unmount; clean up listeners.
- Show a small debug overlay (latency, current rendition, dropped frames,
  rebuffer count) while building — it makes bugs obvious.
- **Real-time latency on iOS:** native HLS ignores hls.js config. Label
  glass-to-glass and start-up targets with that in mind.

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

For Phase 1, note that MediaMTX serves its built-in HLS passthrough; for
Phase 2 the path above is the worker output.

Test at least: 30fps and 60fps sources, 720p and 1080p, no audio, mono audio,
portrait video, encoder reconnect, and a long (2h+) run.

## Edge-case checklist

### Ingest

- [ ] Second publisher with the same key is rejected or takes over cleanly
      (pick one; never two sources on one path).
- [ ] Encoder reconnect within the grace window keeps the same session.
- [ ] Invalid/revoked key rejected at the auth hook; rotation kills the active
      session.
- [ ] No audio / mono / 5.1 / multiple audio tracks handled; audio-only or
      video-only source rejected with a clear error.
- [ ] VFR, interlaced, rotated, odd dimensions, 10-bit/HDR either normalized or
      rejected with a clear error.
- [ ] Stream idle with no frames hits the stale-session timeout.
- [ ] SRT loss/jitter behaves better than RTMP on a bad network.
- [ ] Worker read from MediaMTX (`action=read`) is authorized internally; public
      reads are not.
- [ ] API restart does not lose stream keys (Phase 1 in-memory keys are
      dev-only).
- [ ] RTMPS/SRT port exposure and TLS/passphrase tested from outside the LAN.

### Transcode and packaging

- [ ] FFmpeg killed with `SIGKILL`: supervisor restarts in a new attempt
      directory, updates master atomically, and viewers recover.
- [ ] Worker restart/resume does not leave orphan FFmpeg processes or orphan
      attempt directories.
- [ ] Disk watermark stops new segments before 100%; old window is evicted by
      the sweeper without 404s for in-flight viewers.
- [ ] Source below top rendition is capped, not upscaled.
- [ ] Multi-hour stream keeps A/V sync and stable memory.
- [ ] Master/variant playlists are never observed half-written.
- [ ] All renditions have aligned keyframes/GOPs.
- [ ] Master playlist is valid with `FRAME-RATE` and accurate `CODECS`;
      variants appear only when playable.
- [ ] First frame after publisher connects arrives within the startup target
      (wait for first keyframe; source GOP > 2s is detected or documented).

### Delivery and playback

- [ ] CORS works from the Next.js origin; wrong origins are rejected in prod.
- [ ] Playlist cache headers are short; segments are immutable and long-lived.
- [ ] Segment 404 for an evicted segment returns a clean error and player
      recovers.
- [ ] Autoplay starts muted and unmutes on click; `playsInline` on iOS.
- [ ] Safari/iOS uses native HLS and plays.
- [ ] ABR switches down on throttled network and back up when it improves.
- [ ] Backgrounding the tab and returning does not leave the player stuck.
- [ ] Unmounting the player destroys hls.js and stops network requests.
- [ ] Token expiry (when tokens land) refreshes without a full page reload.
- [ ] Signed playback cookies/URLs do not end up in CDN cache keys or logs.

## Acceptance criteria

**Phase 1**

- OBS publishes with a valid key; invalid keys are rejected.
- Live source plays in Chrome, Firefox, and Safari on a good connection:
  first frame within ~4s; glass-to-glass latency roughly ~6–12s (MediaMTX
  built-in HLS; tune its segment duration).
- Public playback URL does not expose the ingest stream key.
- Encoder disconnect/reconnect recovers without restarting the server.
- No leftover FFmpeg/worker processes after a stream ends (Phase 2+).
- API restart keeps stream keys valid.

**Phase 2**

- 3–4 rendition ladder with a valid master playlist (FRAME-RATE/CODECS) and
  ABR switching.
- Quality selector works (auto + manual).
- `kill -9` on FFmpeg mid-stream recovers via a new attempt and viewers
  recover.
- 2h soak test passes with no A/V drift and stable memory/disk.
- Disk watermark evicts old segments past the retention margin; playlists stay
  valid.
- Origin serves correct CORS and cache headers.
