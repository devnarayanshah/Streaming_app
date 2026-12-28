# Live pipeline

Concrete plan for Phases 1–2: getting OBS → ingest → HLS → browser player
working, then adding a transcode ladder and ABR. System-level design lives in
[ARCHITECTURE.md](ARCHITECTURE.md); the end-to-end production build plan
(including codec policy) lives in [PRODUCTION.md](PRODUCTION.md).

Stack roles:

- **Next.js (`client/`)** — the web app and the video player (`hls.js`).
- **Elysia (`server/`)** — control-plane API: streams, stream keys, lifecycle
  (including reconnect grace, the outbox -> `stream:jobs` dispatcher, playback
  source selection, output-binding cleanup, and bounded Postgres retention
  cleanup), and worker lease/fencing hooks. Not in the media path.
- **MediaMTX (`media/`)** — ingest server: accepts RTMP/SRT, terminates the
  publisher connection, calls the API auth hook, writes built-in fMP4 HLS in
  Phase 1, and exposes internal API/metrics/RTSP used by the reconciler and
  worker. Its custom image (`media/Dockerfile`) adds `openssl`/`wget` and
  `ship-event.sh`, which signs and delivers `ready`/`not_ready`/`unpublish`
  lifecycle events to the API; the per-node reconciler remains the safety net.
- **FFmpeg worker (`worker/`)** — consumes transcode jobs, preflights each live
  session, transcodes it into a capped HLS ladder, publishes the master/output
  binding, and sweeps old output. Co-located with the origin on the same
  node/disk.
- **Origin (`origin/`)** — Bun service: resolves `/hls/<sessionId>/...`
  through Redis and serves files from the shared HLS volume with CORS,
  HEAD/range, path validation, and cache headers. nginx/Caddy can replace or
  front it later. CDN in front in production.

**Phase split:** MediaMTX's built-in HLS output remains the source-quality
passthrough (H.264/AAC from OBS, no transcode) at `/hls/live/<stream_key>/`.
The worker writes its ladder under a session-scoped path,
`/hls/<sessionId>/<run>/<variant>/...`, with a generated `master.m3u8`. The
origin serves worker output once `hls:output:<sessionId>` binds a valid run,
otherwise it serves the Phase 1 `index.m3u8` lookup. **Never expose MediaMTX's
HLS URL directly if its path contains the stream key** — viewers would see the
ingest credential. Viewers request only `/hls/<sessionId>/...`; the origin
resolves the internal `live/<key>` path in Redis, and the key never leaves the
private network.

## Protocols

| Direction | Protocol | Notes |
|---|---|---|
| OBS → ingest | **RTMP** | Default, works everywhere. Port 1935. H.264 + AAC. Prefer RTMPS (TLS) when exposed publicly. |
| OBS → ingest | **SRT** | Better on lossy networks, supports HEVC/AV1 later, can be encrypted with a passphrase. MediaMTX listens on UDP 8890. Same stream key via `streamid`. |
| Ingest → worker | **RTSP (TCP) or SRT pull** | Internal read from MediaMTX on the private network. Do not pull RTMP or HLS for transcoding: RTMP is publish-oriented, and HLS adds segment latency and unnecessary remuxing. |
| Worker → player | **HLS (fMP4/CMAF)** | Start here. Universal via `hls.js`; native on Safari/iOS. |
| Low-latency later | **LL-HLS**, maybe **WebRTC** | LL-HLS first (2–5s). WebRTC only if sub-second interactivity is a requirement. FFmpeg's HLS muxer does not emit spec-compliant LL-HLS; that phase needs a packager/remux path (MediaMTX/OvenMediaEngine or a dedicated packager). |

Worker reads from MediaMTX also hit the auth hook (`action=read`). The Phase 1
auth hook requires a private-network peer plus its query secret, allows reads,
API, and metrics only from private IP ranges, and denies playback/pprof/UI;
keep MediaMTX's RTSP/API/metrics ports off the public network and never open
unauthenticated reads to the public.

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
  the ladder, and rejects unsupported input with a clear error. It rejects
  audio-only input, HDR metadata, anything above 8-bit, and interlaced input;
  rotated sources are normalized to display dimensions. Video-only sources are
  supported by synthesizing silent stereo AAC (`anullsrc`) so every rendition
  still has an audio stream.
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
This is tested for syntax but is still a starting point to benchmark, not a
magic incantation. The implemented worker builds equivalent args from the probe
result in `worker/src/media/ffmpeg-args.ts`, using a numbered run directory
`<run>/<variant>/` and adding `-rtsp_transport tcp -timeout` (the RTSP I/O
timeout) for RTSP reads.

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
  -hls_segment_filename "/hls/$SESSION/$RUN/%v/seg_%06d.m4s" \
  -var_stream_map "v:0,a:0 v:1,a:1 v:2,a:2" \
  /hls/$SESSION/$RUN/%v/index.m3u8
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
- **Init filename:** with `var_stream_map`, FFmpeg may suffix the init file per
  variant even if `init.mp4` is requested. Read the generated variant playlists
  with `ffprobe`/parser; do not hardcode the init filename.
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

- **Phase 1 (MediaMTX built-in passthrough):** MediaMTX writes under
  `/hls/live/<stream_key>/` with `index.m3u8` as the entry playlist plus
  variant/audio playlists and hash-prefixed fMP4 init/segment files. The origin
  is the only public surface and maps `/hls/<session_id>/<file>` to that
  directory. The API reconciler refreshes the binding's 7-day TTL for active
  valid bindings with a non-creating `EXPIRE`, so streams longer than 7 days
  stay addressable without racing cleanup into a resurrected key. On end, the
  Redis mapping is deleted so the session returns 404,
  even though MediaMTX leaves root-owned files behind on the volume until a
  separate cleanup removes them. New sessions use a new session ID; MediaMTX
  overwrites playlists and writes new hash-prefixed init files, so old files
  cannot corrupt a new stream. The worker sweeper does not touch the Phase 1
  `/hls/live` tree.
- **Phase 2 (worker output, implemented):** session directory is unique per
  `stream_session`; the worker writes `/hls/<session_id>/master.m3u8`
  referencing `<run>/<variant>/index.m3u8`. Run directories are numbered from
  `1` (up to `999999`), and each variant directory holds `index.m3u8`,
  `init.mp4`, and `seg_%06d.m4s`. Never reuse paths across sessions; it makes
  CDN caching and cleanup safe.
- **Run directory per FFmpeg run:** FFmpeg is not resumed; a restart is a new
  encoding run. The worker writes to `/hls/<session_id>/<run>/<variant>/...`,
  waits until variant playlists/init/segments are playable, renews its lease,
  atomically writes the session master, and then publishes
  `hls:output:<session_id> = worker/<session_id>/<run>` via a Lua CAS against
  the current lease owner/attempt/fence. While it keeps the lease the worker
  refreshes that binding's TTL every third of `OUTPUT_TTL_SECONDS` (also
  keeping the previous run's binding alive while a restarted run has not
  published yet); a rejected refresh aborts `lease_lost`, and transient
  failures log a bounded warning and retry with short bounded backoff (`1s`
  base, doubling, capped at `30s` or the refresh interval). Skipped refreshes
  when lease renewal is unavailable retry on the same backoff schedule, and a
  successful refresh restores the normal refresh cadence.
  Session finalization and key revocation delete `worker:lease:<session_id>`
  before removing Redis bindings, so a late worker publish/refresh CAS cannot
  recreate a cleaned binding; a lease deletion failure keeps cleanup pending
  for retry. Overwriting `index.m3u8` in place on
  restart resets media sequence/segments under existing viewers and causes
  stalls/404s. Players will rebuffer briefly across a run switch. Existing
  hls.js sessions keep polling the old variant playlist until they hit an
  error/stall; the player must detect a stalled run and reload playback
  info/master to move to the new run. If an encoder fails permanently, the
  worker releases the lease and deletes the output binding only if it still
  owns that exact `worker/<session_id>/<run>` value.
- **Origin run scoping:** the origin serves nested worker files
  (`<run>/<variant>/<file>`) only when the run matches the validated
  `hls:output:<session_id>` binding or is still referenced by the current
  `master.m3u8` during the brief master-swap/binding-CAS transition. Stale
  run files are 404 even if they remain on disk.
- Write files atomically (temp + rename). A viewer must never see a truncated
  playlist.
- Master playlist must include `BANDWIDTH`, `RESOLUTION`, `FRAME-RATE`, and
  `CODECS` for each variant so the player can pick sensibly. Add `AVERAGE-BANDWIDTH`
  when measured/known. The worker includes both and lists only variants whose
  playlist/init/segments are ready.
- `#EXT-X-INDEPENDENT-SEGMENTS` in the playlist; clean segment boundaries;
  `#EXT-X-MAP` points at the variant's init file.
- Live playlist window: ~30 segments (60s at 2s segments). Keep a few extra
  segments on disk beyond `hls_list_size` (e.g. 5–10) so in-flight requests do
  not 404 when a segment ages out. The worker sweeper deletes beyond that margin
  and removes the whole session directory after a retention delay when ended.
- Start viewers at the live edge: `liveSyncDurationCount` 2–3 segments. Two
  gives lower latency; three is safer on shaky networks.
- Sweeper (implemented in `worker/src/sweeper.ts`) scans active sessions from
  `hls:session:*`, `hls:output:*`, and `worker:lease:*`, removes old runs,
  segments past playlist window + retention, stale temp files, and inactive
  session directories; when free disk drops below `MIN_FREE_DISK_BYTES` it runs
  an aggressive sweep and `ensureDiskSpace` gates new encoder runs.

## Origin and CDN

Implemented origin (`origin/`) behavior:

- Resolve `/hls/<sessionId>/...` from Redis. First check
  `hls:output:<sessionId>`: when it validates as `worker/<sessionId>/<run>`,
  serve the worker path `/hls/<sessionId>/<run>/<variant>/<file>` (master
  `master.m3u8` or a worker variant path, scoped to the bound run or the run
  referenced by current `master.m3u8` during a swap). If the output lookup
  returns no valid binding, or the output lookup itself fails, fall back to
  `hls:session:<sessionId>` and serve the Phase 1 flat file from
  `/<mediaPath>/<file>` (return 503 only if both lookup paths fail). Validate
  the session ID is a UUID, the run/variant segments are safe numeric
  directories, and file names are safe with allowed media extensions (no
  traversal, no dotfiles); return 404 for unknown/ended sessions and bad paths.
- Health checks are `GET`/`HEAD` only (`405` with `Allow` for other methods);
  `/health` returns `{"status":"ok"}` without a DB dependency.
- `Content-Type: application/vnd.apple.mpegurl` for `.m3u8`,
  `video/iso.segment` for `.m4s`, `video/mp4` for `.mp4`, and `video/mp2t`
  for `.ts`.
- Only `GET`, `HEAD`, `OPTIONS` for media, plus `POST` on
  `/hls/<sessionId>/token` for playback-cookie exchange; no autoindex, no
  directory listing; serve only the `/hls` root.
- CORS: allow configured origins (`CORS_ORIGINS`; `http://localhost:3000` in
  dev, `http://localhost:3001` in prod), `GET`/`HEAD`/`POST`/`OPTIONS`, and the
  `Range`/`Content-Type` headers. Configured origins must be bare HTTP(S)
  origins (no path, query, fragment, or credentials) and are canonicalized to
  the URL origin. Reject/omit CORS for unknown origins;
  credentials are enabled only for allowlisted origins. Every response sends
  `Vary: Origin`, including disallowed/no-Origin requests and cacheable
  segments, because CORS headers depend on the request origin, and carries the
  baseline security headers (`x-content-type-options: nosniff`,
  `x-frame-options: DENY`, `referrer-policy: no-referrer`) on media, preflight,
  health, and error responses.
- Playback auth: `/api/streams/:id/playback` returns a short-lived
  session-bound HMAC token (`PLAYBACK_TOKEN_SECRET`, TTL
  `PLAYBACK_TOKEN_TTL_MS`, default 120s). `POST /hls/<sessionId>/token` accepts
  a JSON body (max 4 KiB), validates signature, expiry, and session match, and
  sets `hls_playback=<token>; Path=/hls/<sessionId>; Max-Age=...; HttpOnly;
  SameSite=Lax|Strict|None[; Secure]`. Media GET/HEAD requests require a valid
  cookie for that session and get `403` `no-store` otherwise, before Redis/disk
  access. Token/expiry errors are generic and never echo the token; tokens are
  never accepted in URL queries or logged. After expiry the player re-calls the
  playback API and repeats the exchange. Cross-origin players must send
  credentials (hls.js `withCredentials`, native `crossOrigin="use-credentials"`);
  use `SameSite=None` with `Secure` when frontend and origin are cross-site.
- Ranges: single byte range (`206` with `Content-Range`, `Accept-Ranges`),
  which players use for init/segment requests; malformed ranges return 416.
- Caching: playlists send `no-cache, no-store, must-revalidate` and errors send
  `no-store`. Worker output segments/init files are session/run-scoped and sent
  with `max-age=31536000, immutable`; Phase 1 MediaMTX segments stay
  `max-age=300` because those paths are reused across sessions. With playback
  auth configured (required in production), segment responses use `private`
  with those max-ages so shared caches do not store cookie-gated media while
  browser-private caching still works; without playback auth the helper falls
  back to `public`.
- Redis outage resilience: the origin checks Redis on every request while it is
  healthy, but if Redis is unreachable it keeps serving previously valid
  session and output mappings from bounded in-memory LRU caches (stale window 5
  minutes; lookups and stale-window hits update recency without extending the
  stale window). Ended sessions still stop immediately once Redis is reachable,
  and sessions never seen before still fail with 503.
- In production, origin is not public: CDN pulls from it, with signed
  cookies/URLs for private streams. Because authenticated origin responses are
  `private`, shared caches will not store them by default: either configure the
  CDN to validate equivalent signed cookies and cache segments explicitly with
  a token-free key, or pass media through uncached. Never put the `hls_playback`
  cookie/token in cache keys or logs. Keep the origin vendor-neutral so it can
  be replaced/fronted by nginx or Caddy when TLS/edge features need it.
- Origin and media process must share the same node/local disk. If the origin
  is on a different host, do not paper over it with NFS for the hot path;
  either co-locate them or push segments to an object store/CDN upload path.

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

## Worker configuration

`worker/src/config.ts` validates the environment with Zod before startup. The
root [`.env.example`](../.env.example) and [`worker/.env.example`](../worker/.env.example)
list every variable; Compose shares tuning defaults through the
`x-worker-tuning` anchor.

| Variable | Default | Purpose |
|---|---|---|
| `REDIS_URL` | required | Redis connection shared by command/blocking clients and sweeper |
| `WORKER_API_URL` / `WORKER_HOOK_SECRET` | `http://localhost:8000` / required 32+ chars | Worker lease/heartbeat/release API and shared secret |
| `WORKER_ID` | `worker-<hostname>-<pid>` | Consumer name / lease owner (Compose sets `worker-dev` / `worker-prod`) |
| `HLS_ROOT` / `MEDIA_RTSP_BASE_URL` | `/hls` / `rtsp://localhost:8554` | Shared output root and private MediaMTX RTSP base |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Encoder/probe binaries installed in the worker image |
| `WORKER_LEASE_TTL_MS` | `15000` | Lease TTL refreshed by heartbeats; renew before publishing master |
| `HLS_SEGMENT_DURATION_SECONDS` / `HLS_PLAYLIST_SIZE` | `2` / `30` | fMP4 segment / live playlist window |
| `HLS_RETENTION_SEGMENTS` | `10` | Extra segments kept beyond the playlist before sweeping |
| `SWEEPER_INTERVAL_MS` / `ATTEMPT_RETENTION_MS` / `SESSION_RETENTION_MS` / `TEMP_FILE_MAX_AGE_MS` | `15000` / `300000` / `1800000` / `600000` | Cleanup cadence and retention windows for runs, sessions, temp files |
| `MIN_FREE_DISK_BYTES` | `1073741824` | Disk watermark for aggressive sweeps and gating new encoder runs |
| `ENCODER_MAX_RESTARTS` / `ENCODER_RESTART_BACKOFF_MS` / `ENCODER_RESTART_MAX_BACKOFF_MS` / `HEALTHY_RUN_MS` | `5` / `1000` / `15000` / `60000` | FFmpeg restart/backoff policy; healthy-run reset |
| `PROBE_TIMEOUT_MS` / `PROBE_ATTEMPTS` | `10000` / `5` | `ffprobe` preflight limits |
| `PLAYLIST_POLL_INTERVAL_MS` / `PROGRESS_LOG_INTERVAL_MS` | `1000` / `10000` | Variant readiness polling and FFmpeg progress logging |
| `CONSUMER_BLOCK_MS` / `RECLAIM_MIN_IDLE_MS` / `OUTPUT_TTL_SECONDS` | `5000` / `60000` / `604800` | Stream consumer blocking/reclaim and output-binding TTL |

The Compose services are `worker-dev` and `worker-prod`: both attach to
`app-network` and `data-network`, share the profile's HLS volume with MediaMTX
and the origin, and expose no host port. The production worker uses a
read-only rootfs, no-new-privileges, a `/tmp` tmpfs, and a 2 GiB memory limit.
Both images install `ffmpeg` and `su-exec`; the root entrypoint creates/chowns
`/hls` and then drops to `bun` with `su-exec`.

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

SRT later: `srt://localhost:8890?streamid=publish:live/<STREAM_KEY>`.

Get the session-scoped playback URL from the API (never use the raw MediaMTX
path with the stream key):

```bash
curl http://localhost:8000/api/streams/<STREAM_ID>/playback
# {"status":"live","url":"http://localhost:8080/hls/<SESSION_ID>/master.m3u8",
#  "expiresAt":"<ISO-8601>","token":"v1.<payload>.<hmac>"}
# Falls back to .../<SESSION_ID>/index.m3u8 until the worker publishes hls:output.
```

Exchange the token for an `HttpOnly`, session-path-scoped cookie before fetching
media (never put tokens in URLs):

```bash
PLAYBACK=$(curl -sS http://localhost:8000/api/streams/<STREAM_ID>/playback)
TOKEN=$(printf '%s' "$PLAYBACK" | jq -r .token)
SESSION_ID=$(printf '%s' "$PLAYBACK" | jq -r '.url' | awk -F/ '{print $(NF-1)}')
curl -sS -o /dev/null -c /tmp/hls-cookies \
  -H 'content-type: application/json' -H 'origin: http://localhost:3000' \
  -d "{\"token\":\"$TOKEN\"}" "http://localhost:8080/hls/$SESSION_ID/token"
curl -i -b /tmp/hls-cookies "http://localhost:8080/hls/$SESSION_ID/master.m3u8"
```

Check the Phase 2 worker output (or Phase 1 fallback). Every origin media
request needs the cookie from the exchange above; pass `-b /tmp/hls-cookies`:

```bash
# master.m3u8 lists <run>/<variant>/index.m3u8 when the worker is active
curl -i -b /tmp/hls-cookies http://localhost:8080/hls/<SESSION_ID>/master.m3u8
curl -sS -b /tmp/hls-cookies http://localhost:8080/hls/<SESSION_ID>/1/0/index.m3u8
curl -sS -b /tmp/hls-cookies http://localhost:8080/hls/<SESSION_ID>/1/0/init.mp4

# Phase 1 passthrough entry playlist and variant playlists
curl -i -b /tmp/hls-cookies http://localhost:8080/hls/<SESSION_ID>/index.m3u8
curl -sS -b /tmp/hls-cookies http://localhost:8080/hls/<SESSION_ID>/video1_stream.m3u8
COOKIE=$(awk '$6 == "hls_playback" {print $7}' /tmp/hls-cookies)
ffprobe -v error -headers "Cookie: hls_playback=$COOKIE" -show_streams \
  http://localhost:8080/hls/<SESSION_ID>/video1_stream.m3u8
```

Delete `/tmp/hls-cookies` when done; it contains a bearer token.

Playlist/variant names in Phase 1 come from `index.m3u8` and vary by source
(e.g. `video1_stream.m3u8`, `audio2_stream.m3u8`), so read them rather than
assuming fixed names. In Phase 2 the entry playlist is the worker-generated
`master.m3u8` with explicit renditions/ABR; variant indexes are `0..n-1` in
ladder order and run directories start at `1`.

Test at least: 30fps and 60fps sources, 720p and 1080p, no audio, mono audio,
portrait video, encoder reconnect, and a long (2h+) run.

Exercise the transcode job and worker lease contract without FFmpeg by running
the fake worker alongside the API with the outbox dispatcher enabled:

```bash
cd server
bun run worker:fake   # uses REDIS_URL, WORKER_HOOK_SECRET, WORKER_API_URL
```

When a session transitions `ingesting -> live`, the signed lifecycle hook (in
the same Postgres transaction) or the reconciler fallback inserts a
`transcode.start` outbox row; the dispatcher publishes it to `stream:jobs`. The
outbox retries transient failures with exponential backoff (`1s` base, `60s`
cap, `OUTBOX_MAX_ATTEMPTS=10`) via `next_attempt_at`; permanent
`invalid_payload` errors and rows that exhaust attempts are dead-lettered via
`failed_at` and excluded from pending selection so a bad row cannot block
later jobs. Reconciler binding cleanup (media + output) is deferred-retried
with `bindings_deleted_at`, including when there are no active sessions or
MediaMTX is down, and marked cleaned only after both deletions succeed; a
failed cleanup marker update keeps it pending for retry. Progress state is
cleared too, and clear failures are logged without blocking the marker.
The fake worker consumes group `workers`, acquires `/internal/workers/lease`,
heartbeats every `WORKER_LEASE_TTL_MS / 3` (capped at 2s), resolves the
session's internal binding from `hls:session:<sessionId>` without logging it,
simulates `FAKE_WORK_MS` of work, releases the lease, and ACKs. A second worker
gets `409 lease_conflict`; stale heartbeat/release tokens get `409 lease_lost`.
Set `WORKER_ID`, `WORKER_LEASE_TTL_MS`, `FAKE_WORK_MS`, and `FAKE_BLOCK_MS` to
tune the smoke run. The lease endpoints require `x-worker-secret` and a private
peer address (strict IPv4/IPv6 parsing; malformed/spoofed values are rejected),
so keep the API and worker on the private network. On the API side, the
reconciler uses `WORKER_LEASE_GRACE_MS` (default `30000`, server-only) to detect
a crashed worker: a `live` session whose previously seen lease has been absent
for `WORKER_LEASE_TTL_MS + WORKER_LEASE_GRACE_MS` becomes `degraded` with
`worker_lease_expired`; one that never acquired a lease becomes `degraded` with
`worker_lease_missing` after `WORKER_LEASE_GRACE_MS` since its last event or
start. Lease inspection is non-mutating and ignores leases for stale attempts;
`degraded`, `ending`, `ingesting`, and `transcoding` sessions are not
lease-checked.

The same reconciler enforces the idle-publisher timeout with
`INGEST_IDLE_TIMEOUT_MS` (default `30000`, server-only, range
`1000..3600000`). For ready `live`/`degraded` sessions it reads MediaMTX path
`inboundBytes` (falling back to deprecated `bytesReceived`) and atomically
updates `ingest:progress:<sessionId>` in Redis (hash `bytes`/`advancedAt`, 24h
TTL refreshed each observation). Any byte-counter change, including a reset to
0, refreshes `advancedAt`. Once the counter has not changed for the timeout,
the reconciler kicks matching RTMP/SRT publishers and finalizes the session
`errored` with `ingest_idle` only if the kick succeeds (including zero
matches). A kick exception or `failed > 0` leaves the session active and
retries next tick. Missing byte counts or progress-store read errors are
logged with bounded metadata only (session ID plus error name or counts, never
the path/key) and never guess idle. Binding cleanup removes the progress key
best-effort without blocking `bindings_deleted_at`.

Run the real FFmpeg worker (Compose `worker-dev`/`worker-prod`, or from
`worker/` with `worker/.env.example` values exported):

```bash
cd worker
bun install
bun run start                 # or: bun run dev
bun run typecheck && bun test # includes real-FFmpeg integration tests
```

Worker behavior in `worker/src/`:

- `index.ts` wires Redis command/blocking clients, the sweeper, and the
  `stream:jobs` consumer (`consumer.ts`): group `workers`, own-pending drain on
  startup, blocked reads for new entries, and `XAUTOCLAIM` reclaim of stale
  entries across cursor pages. `shutdown.ts` coordinates idempotent
  SIGINT/SIGTERM shutdown: it aborts the active job, stops claiming and the
  sweeper, closes both Redis clients, continues cleanup after a failed step,
  and force-exits after the 20s deadline or on a second signal.
- `job-runner.ts` looks up `hls:session:<sessionId>` without logging its value,
  validates the internal media path, acquires/renews/releases the lease via
  `lease.ts`, probes the RTSP URL with retries, builds and encodes the ladder,
  and maps outcomes: shutdown/transient failures leave the stream entry pending,
  terminal/owned outcomes ACK it. Lease acquire rejections ACK only terminal
  `session_not_found`/`session_not_active`/`attempt_mismatch`; `lease_conflict`,
  bad/missing credentials, validation failures, and unknown rejections remain
  pending for reclaim. Terminal preflight, probe, and encoder failures report a
  bounded reason (`preflight_rejected`, `probe_failed`, `transcoder_failed`) via
  `POST /internal/workers/status` while the lease is still held so the API can
  move a `live|degraded` session to `degraded`; shutdown, session-end, and
  lease-loss aborts skip the report, and a rejected/unavailable report still
  ACKs and releases normally. Raw stderr/argv is redacted before logs.
- `media/` contains `probe.ts`, `ladder.ts` (capped H.264 High/AAC-LC ladder,
  level/codec/bitrate derivation), `ffmpeg-args.ts`, `encoder.ts` (process
  groups, progress parsing, restart/backoff, healthy-run reset, fresh-lease
  publish, abort-before-run checks during disk/setup), atomic playlist/file
  helpers, and strict variant-playlist validation (one `#EXTINF` with a comma
  and positive finite duration per media segment, no dangling/duplicate
  `#EXTINF`, and a positive decimal integer `#EXT-X-TARGETDURATION`).
- `config.ts` sanitizes and clamps the default `WORKER_ID`
  (`worker-<hostname>-<pid>`) to the API's 128-character pattern.
- `bindings.ts` implements session/output key validation and the Lua CAS for
  publishing/deleting `hls:output:<sessionId>`; `sweeper.ts` enforces retention
  and disk watermarks.
- The origin serves `master.m3u8`/worker paths only when the output binding
  validates; otherwise playback remains on the Phase 1 `index.m3u8` path.

## Edge-case checklist

### Ingest

- [x] Second publisher with the same key is rejected or takes over cleanly
      (Phase 1 rejects with `409 publish_conflict`; never two active sessions
      per channel).
- [x] Encoder reconnect within the grace window keeps the same session
      (`RECONNECT_GRACE_MS`; signed `ready` hook resumes directly, with
      auth-hook and reconciler fallbacks; stale/out-of-order events are
      ignored via `last_event_at`).
- [x] Invalid/revoked key rejected at the auth hook: malformed/unknown/revoked
      keys return `401`; publish passes the active key ID into session creation,
      which re-checks it under the channel lock, and binding verifies the
      session is still active afterwards (cleaning up and rejecting if
      revocation won the race). `db:seed --rotate/--revoke` revokes keys and
      ends the active session as `offline` (`stream_key_revoked`) in one
      transaction, then kicks matching MediaMTX RTMP/SRT publishers through the
      control API, deletes the worker lease and Redis media/output bindings, and
      clears progress state best-effort. Kick or binding-cleanup failures warn
      and exit non-zero; binding cleanup is retried by the reconciler via
      `bindings_deleted_at`, and a failed kick may require a manual MediaMTX
      kick.
- [ ] No audio (silent stereo fallback) and video-only sources are supported;
      audio-only is rejected. Still verify mono/5.1/multiple audio tracks on
      real sources.
- [ ] VFR, interlaced, rotated, odd dimensions, 10-bit/HDR either normalized or
      rejected with a clear error. Preflight rejects HDR/high-bit-depth and
      interlaced input, handles rotation, and FFmpeg normalizes frames to
      `yuv420p` at fixed output fps; real-source edge cases remain to test.
- [x] Idle publisher (connected, no new bytes) hits the stale-session timeout:
      the reconciler tracks `inboundBytes` per session in Redis and after
      `INGEST_IDLE_TIMEOUT_MS` without a byte-counter change kicks matching
      RTMP/SRT publishers and finalizes `errored` (`ingest_idle`), retrying
      when the kick fails and never guessing idle when counters are missing or
      progress observation fails (server unit tests).
- [ ] SRT loss/jitter behaves better than RTMP on a bad network.
- [ ] Worker read from MediaMTX (`action=read`) is authorized internally; public
      reads are not.
- [x] API restart does not lose stream keys (hashed keys persisted in
      Postgres; rotate/revoke via `bun run db:seed -- --rotate` or `--revoke`,
      which terminate matching active publishers and clean Redis bindings).
- [ ] RTMPS/SRT port exposure and TLS/passphrase tested from outside the LAN.
- [x] Signed lifecycle hooks (`POST /internal/hooks/ingest`) verify HMAC-SHA256
      over the exact raw body before the timestamp replay window, dedupe
      `eventId` in `webhook_events`, and return `202` for duplicate/ignored
      events, `401` for bad signatures/stale timestamps, `400` for malformed
      payloads/paths, `413` for oversized bodies, and `503` on processing
      failure (server unit tests).
- [x] Lifecycle events require the session's Redis media binding to match the
      event path, store only sanitized metadata (`path_hash`, never the raw
      path/stream key), and enqueue a single `transcode.start` on the first
      `ingesting -> live`; the short-lived MediaMTX shipper creates UUID event
      IDs, signs with `MEDIA_EVENT_SECRET`, retries briefly, and never logs
      URL/path/secret (server tests + media image mock-server smoke).
- [x] Bounded Postgres retention cleanup deletes processed `webhook_events`
      older than 30 days and terminal `outbox` rows older than 7 days by
      default in 1,000-row `FOR UPDATE SKIP LOCKED` batches (max 50 batches
      per table per tick); pending outbox rows and unprocessed events are
      kept, each table fails independently with bounded logs, and shutdown
      waits for an in-flight tick (server unit tests).

### Transcode and packaging

- [x] Worker lease/fencing contract rejects conflicting workers and stale
      tokens (worker only ACKs terminal session/attempt rejections); fake worker
      consumes `stream:jobs`, heartbeats, releases, and ACKs.
- [x] Abort during disk checks/output setup stops before starting an encoder
      run; default worker IDs are sanitized/clamped to the API pattern (worker
      unit tests).
- [x] Outbox transient failures back off exponentially without blocking due
      rows; permanent payload errors and exhausted retries dead-letter and are
      skipped. Reconciler binding deletion failures are retried until media and
      output bindings are both cleaned (server unit tests).
- [x] Real worker consumes `stream:jobs` with own-pending drain and
      `XAUTOCLAIM`, resolves `hls:session:<sessionId>` without logging the key,
      probes sources, and maps terminal/transient outcomes to ACK/pending.
- [x] Terminal preflight/probe/encoder failures report `degraded` with a
      bounded error code only while the worker still holds the lease; stale,
      shutdown, session-ended, and lease-lost outcomes do not report (server +
      worker tests).
- [x] Worker crash/lease-expiry detection: a dead worker that never reports is
      detected by the reconciler via the non-mutating lease marker and moves a
      live session to `degraded` (`worker_lease_expired` after TTL + grace, or
      `worker_lease_missing` when no lease was ever seen after grace); stale
      attempts are ignored and already degraded sessions are untouched.
- [x] Capped H.264 High/AAC-LC ladder (1080p60/720p60/480p30/360p30 max),
      fMP4 segments, per-run dirs, worker-generated master with
      `FRAME-RATE`/accurate `CODECS`, and atomic playlist writes are implemented
      and covered by unit + real-FFmpeg integration tests (mono variant,
      multi-variant, video-only, portrait no-upscale).
- [x] Output binding `hls:output:<sessionId>` is published only after a fresh
      lease renewal via Lua CAS on owner/attempt/fence; stale ownership cannot
      overwrite or clear a newer worker's binding, and the lease-owning worker
      refreshes the binding TTL every third of `OUTPUT_TTL_SECONDS` (including
      the prior run while a restarted run has not published yet), retrying
      transient/skipped refreshes with bounded backoff instead of waiting a
      full interval. Finalization and key revocation delete
      `worker:lease:<sessionId>` before Redis bindings so a late worker
      publish/refresh CAS cannot recreate them.
- [x] Sweeper removes expired segments, old runs, inactive session dirs, and
      stale temp files, and enforces the disk watermark (unit-tested).
- [ ] FFmpeg killed with `SIGKILL`: supervisor restarts in a new run
      directory, updates master atomically, and viewers recover (supervisor
      restart/backoff is implemented and unit-tested; verify with a real kill
      end to end).
- [ ] Worker restart/resume does not leave orphan FFmpeg processes or orphan
      run directories (process-group cleanup and sweeper implemented; verify e2e).
- [ ] Disk watermark stops new segments before 100%; old window is evicted by
      the sweeper without 404s for in-flight viewers.
- [ ] Source below top rendition is capped, not upscaled (unit + portrait
      integration coverage exists; verify browser playback).
- [ ] Multi-hour stream keeps A/V sync and stable memory.
- [ ] Master/variant playlists are never observed half-written.
- [ ] All renditions have aligned keyframes/GOPs.
- [ ] Master playlist is valid with `FRAME-RATE` and accurate `CODECS`;
      variants appear only when playable (worker unit/integration coverage
      exists; verify in browser ABR).
- [ ] First frame after publisher connects arrives within the startup target
      (wait for first keyframe; source GOP > 2s is detected or documented).

### Delivery and playback

- [x] CORS works from the configured origins; wrong origins are rejected
      (origin unit tests). Every response includes `Vary: Origin`; output lookup
      failures fall back to the Phase 1 binding; nested worker files are limited
      to the bound run or the active master's run (origin unit tests).
- [x] Playlist cache headers are short (`no-cache, no-store, must-revalidate`);
      worker segments are immutable and long-lived (`max-age=31536000,
      immutable`); Phase 1 segments remain `max-age=300`; authenticated segment
      responses are `private` (origin unit tests).
- [ ] Segment 404 for an evicted segment returns a clean error and player
      recovers.
- [ ] Autoplay starts muted and unmutes on click; `playsInline` on iOS.
- [ ] Safari/iOS uses native HLS and plays.
- [ ] ABR switches down on throttled network and back up when it improves.
- [ ] Backgrounding the tab and returning does not leave the player stuck.
- [ ] Unmounting the player destroys hls.js and stops network requests.
- [x] Backend playback auth: API mints short-lived session tokens and the
      origin exchanges them for `HttpOnly` session-path cookies, rejecting
      missing/expired/wrong-session cookies with `403` before storage lookup.
- [ ] Token expiry refreshes in the player without a full page reload.
- [ ] Signed playback cookies/tokens do not end up in CDN cache keys or logs.

## Acceptance criteria

**Phase 1**

- OBS publishes with a valid key; invalid keys are rejected.
- Live source plays in Chrome, Firefox, and Safari on a good connection:
  first frame within ~4s; glass-to-glass latency roughly ~6–12s (MediaMTX
  built-in HLS; tune its segment duration).
- Public playback URL does not expose the ingest stream key
  (`/hls/<sessionId>/index.m3u8`; key only in Redis/internal path).
- Encoder disconnect/reconnect inside `RECONNECT_GRACE_MS` resumes the same
  session (`ending -> live`) without enqueueing a second transcode job; after
  the grace expires the old session finalizes `offline` and a reconnect creates
  a new session. Signed lifecycle hooks drive transitions (or the reconciler
  acts as fallback); the first `ingesting -> live` inserts a
  `transcode.start` outbox row in the same transaction, the dispatcher
  publishes it to Redis Streams, and the worker lease endpoints enforce
  session/attempt ownership with fencing tokens.
- No leftover FFmpeg/worker processes after a stream ends (Phase 2+).
- API restart keeps stream keys valid.
- Origin keeps serving active sessions through a brief Redis outage using its
  bounded LRU mapping cache, and returns 404 after the session mapping is deleted.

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
