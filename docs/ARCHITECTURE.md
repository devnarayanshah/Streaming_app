# Architecture

Target design for a self-hosted live streaming platform (Twitch/YouTube shape).
Current stack: Next.js 16 (`client/`), Elysia on Bun (`server/`), Postgres 17,
Redis 7, Docker Compose.

This is the system-level design. For concrete tooling, codec policy, topology,
and build order see [PRODUCTION.md](PRODUCTION.md). Codec, FFmpeg, HLS, and
player details for the first milestone are in [LIVE-PIPELINE.md](LIVE-PIPELINE.md).

## Goals

- A creator can publish from OBS over RTMP or SRT and go live.
- A viewer can watch in the browser with adaptive bitrate, fast startup, and
  recovery from network hiccups.
- **Existing live playback does not depend on the control plane.** If the API,
  Postgres, or Redis goes down, viewers already watching keep watching and
  active FFmpeg workers keep writing segments. Starting a new stream, a new
  worker, or an encoder reconnect needs the control plane (auth hook/outbox/
  queue). The control plane is eventually consistent and repairs itself.
- Ingest, media nodes (worker + origin), CDN, and the API scale independently.
  Worker and origin scale as one unit because they share local disk.
- One Docker Compose stack is enough for dev and a small single-node deploy.
  Multi-node is a deployment change, not a rewrite.
- Prefer boring, measurable components. Every scaling decision has a number
  behind it before we add infrastructure.

## Non-goals for now

Accounts, OAuth, payments, chat, moderation, recommendations, mobile apps,
DRM, VOD/clips, multi-region.

We design around them (stream keys, sessions, signed playback URLs, ownership
columns) so they can be added without changing the media path, but we do not
build them in the first milestone.

## Core decisions

| Area | Decision | Why | Revisit when |
|---|---|---|---|
| Ingest media server | **MediaMTX** | Single Go binary, RTMP/SRT/WebRTC/HLS, HTTP hooks, Prometheus metrics, trivial Docker setup | LL-HLS/WebRTC at scale or multi-node ingest: evaluate OvenMediaEngine |
| Transcoding | **Separate FFmpeg worker service** | CPU/GPU isolation from API and ingest; scales on its own axis; a crash only affects one stream | GPU pool or per-title encoding later; same architecture |
| Packaging | **HLS with CMAF/fMP4 segments** | Universal browser support via hls.js, simple CDN caching, easy ABR | Low-latency: LL-HLS first (needs a real LL-HLS packager; FFmpeg's HLS muxer does not produce it), WebRTC only if sub-second is a product requirement |
| Delivery | **nginx/Caddy origin + CDN** | Segments are static files; never serve them through Next.js or Elysia | Multi-CDN or edge compute later |
| Player | **hls.js, native HLS fallback on Safari/iOS** | Works everywhere with the same manifests | Native/webview apps later |
| Control plane | **Elysia API + Postgres + Redis** | Postgres is the source of truth; Redis handles hot state, queues, pub/sub | Postgres read replicas, Redis Sentinel/Cluster at scale |
| Queue | **Redis Streams with consumer groups + worker leases/fencing** | Already have Redis; enough for transcode job starts and lifecycle events. Long-running jobs use leases/heartbeats, not pending-until-finished messages. Redis Pub/Sub is ephemeral fanout (chat/live events) only; not a job queue | Short-job workflows wanting built-in retries/dashboards: BullMQ behind the Queue port; multi-language/complex routing or broker isolation: RabbitMQ/NATS/SQS |
| Hot segment storage | **Local NVMe shared by worker and origin on the same media node** | Low latency, high IOPS, no object-store round trip per segment; FFmpeg writes locally and the local origin serves it | DVR/VOD: upload segments continuously to S3/MinIO |
| VOD/recording storage | **Object storage (MinIO locally, S3 in prod)** | Cheap, durable, lifecycle policies; metadata in Postgres | Storage work is deferred |
| DB access | **Migrations + typed query layer (Drizzle or SQL)** | Schema changes are explicit; no ORM magic on hot paths | Pick at implementation time; not an architectural blocker |

### Why we are not using WebRTC for playback

**Decision:** deliver live video over **HLS** (and later **LL-HLS**), not
WebRTC. WebRTC is for sub-second interactive use cases only, and would be
added as an optional hybrid tier beside HLS, never as the default one-to-many
path.

The reason is scale and operational cost, not a dislike of the protocol:

- HLS segments are static files. A CDN caches them and one origin fetch serves
  many viewers. WebRTC is a per-viewer media connection through an SFU, often
  with TURN; cost and connection state grow with the audience, and a CDN
  cannot cache it.
- Scaling WebRTC means a cluster of edge SFUs (plus cascading/TURN), a second
  media system to operate alongside the HLS origin and worker.
- UDP is blocked on some networks, so WebRTC needs TURN/TCP/TLS fallback.
- One-to-many ABR over WebRTC needs simulcast/SVC layers. OBS over RTMP/SRT
  does not provide those layers for free; the server has to produce them,
  adding CPU/GPU cost.
- WebRTC has its own codec path (H.264/VP8/VP9/AV1 + Opus) instead of the
  H.264/AAC baseline, and browser playback is heavier on mobile devices than
  native HLS/hardware pipelines.
- Ordinary HLS (~6–12s) or LL-HLS (~2–5s) covers normal broadcast latency.
  Paying WebRTC’s cost for viewers who do not need sub-second latency is a
  bad trade.

Revisit only if the product needs **sub-second** playback or two-way
interaction (auctions, live betting, co-streaming, watch parties). The hybrid
design and tradeoff table are in
[PRODUCTION.md §14](PRODUCTION.md#why-we-are-not-using-webrtc-for-playback).

## System shape

```mermaid
flowchart LR
  OBS[OBS / encoder] -->|RTMP / SRT| ING[MediaMTX ingest]
  ING -->|HTTP hooks| API[Elysia API]
  API --> PG[(Postgres)]
  API --> REDIS[(Redis)]
  API -. enqueue .-> Q[[Redis Streams]]
  Q -. job .-> W[FFmpeg worker]
  ING -->|RTSP/SRT, private| W
  W -->|HLS files, atomic rename| HOT[(Origin disk on same node)]
  HOT --> ORIGIN[nginx / Caddy]
  ORIGIN --> CDN[CDN in prod]
  CDN --> WEB[Next.js + hls.js]
  API --> WEB
  W -. recordings later .-> OBJ[(S3 / MinIO)]
```

Two planes, kept separate on purpose:

- **Data plane:** encoder → MediaMTX → FFmpeg worker → origin disk → CDN →
  player. It has to keep working when the control plane is down.
- **Control plane:** API, Postgres, Redis, dashboards, stream keys, lifecycle
  events, viewer counts, chat later. It is allowed to lag and reconcile.

### Live flow

Phase 1 uses MediaMTX's built-in HLS passthrough (source quality) so we can
test ingest, keys, hooks, and the player quickly. Phase 2 switches playback to
the worker ladder described below; never run both HLS outputs on one path.

1. A channel owns a persistent stream key (hashed at rest, shown once,
   rotatable). Phase 1 seeds a bootstrap channel/key; auth comes later. A
   stream is the channel's broadcast metadata; a stream session is one actual
   ingest run.
2. OBS publishes to MediaMTX with that key. MediaMTX calls the API auth hook
   (`action=publish`; also `read` for the worker) to accept or reject.
3. On publish, a small event shipper wired to MediaMTX's ready hook adds an
   event ID + HMAC/timestamp and calls the API (MediaMTX's raw hooks have no
   event ID or retry queue). The API deduplicates it, creates a
   `stream_session` in `ingesting`, and writes a transcode job to an outbox
   row in the same transaction; a dispatcher pushes it to Redis Streams.
4. A worker claims the job with a lease/fencing token, probes the source with
   `ffprobe`, then starts FFmpeg reading from MediaMTX over RTSP/SRT on the
   private network. It encodes the rendition ladder into a per-attempt
   directory on local NVMe and atomically updates a worker-generated master
   playlist. The origin on the **same node** serves those files.
5. The API resolves playback info: offline until a session is live, then the
   session master URL (plus signed cookie/token later). The player fetches
   playlists and segments from the origin/CDN and runs ABR.
6. On unpublish, the event shipper notifies the API. It enters `ending` with a
   short grace window for reconnects, then stops the worker, releases the
   lease, finalizes recording uploads, and marks `offline`. If FFmpeg crashes,
   the supervisor restarts in a new attempt directory and swaps the master
   atomically instead of overwriting a live playlist. A periodic reconciler
   compares MediaMTX paths, worker leases/heartbeats, playlists, and DB state
   to fix missed events.

## Services in the repo

Target layout (new services are added as we reach them, not all at once):

```
client/    Next.js web app and player
server/    Elysia control-plane API (stream lifecycle, keys, playback info)
worker/    FFmpeg transcoder worker + supervisor (Phase 2)
media/     MediaMTX configuration (Phase 1)
origin/    nginx or Caddy static HLS config (Phase 2)
docs/      Architecture and streaming docs
```

Why separate deployables:

- **API** is stateless and I/O-light. Scale behind a load balancer.
- **Worker** is CPU/GPU-bound and crashy by nature (FFmpeg, weird inputs).
  Run it with cgroups/limits and restart it independently. It reads media over
  the network (RTSP/SRT) but writes segments to local disk.
- **Media** is network/stream-bound and has its own lifecycle. Restarting the
  API must not drop live publishers (though new publishes/reconnects need the
  auth hook).
- **Origin** is disk/egress-bound. It should be a dumb static file server, not
  an application server. **Worker + origin form one placement unit (media
  node) sharing local NVMe**; do not split them across hosts with NFS for the
  hot path.

Do not put transcoding in `server/`, and do not serve video segments through
`client/` or `server/`.

## Data model (initial)

Keep durable state in Postgres and hot/ephemeral state in Redis. Never store
segments or manifests in the database.

| Table | Purpose | Notes |
|---|---|---|
| `channels` | Channel identity and metadata | Owns persistent stream keys; owner/user link added with auth later |
| `stream_keys` | Ingest credentials | Store a hash, not the raw key; support revoke + rotation; key shown once |
| `streams` | Logical stream (creator's broadcast) | Title, watch page, timestamps; does not mint a key per call |
| `stream_sessions` | One ingest run | Codec/resolution/fps source info, ingest/media node, attempt, status, error, timestamps; one active per channel |
| `webhook_events` | Dedupe/audit of signed hooks | `event_id` primary key; retention/purge policy; event shipper supplies event IDs because MediaMTX does not |
| `outbox` | Reliable side effects (e.g. enqueue transcode job) | Written in the same transaction as state changes; dispatcher retries to Redis |
| `recordings` | VOD metadata (later) | Unique per session; object storage keys, duration, status |

Redis keys (examples, namespaced):

- `live:session:{id}` — live state cache with TTL
- `stream:jobs` — Redis Stream of transcode/lifecycle jobs
- `presence:viewers:{stream_id}` — approximate viewer tracking
- `ratelimit:{scope}:{id}` — counters

## Initial API surface

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/streams` | Create/update stream metadata; no key or playback URL in the response |
| `POST` | `/api/channels/:id/stream-key` | Create/rotate channel key and return ingest URLs once (behind auth later; Phase 1 bootstrap) |
| `GET` | `/api/streams/:id` | Stream status, live session, available renditions |
| `GET` | `/api/streams/:id/playback` | `offline`, or live session URL/token/cookie info; resolved at watch time |
| `POST` | `/internal/mediamtx/auth` | MediaMTX auth hook for publish/read/playback/api/metrics/pprof |
| `POST` | `/internal/hooks/ingest` | Signed, timestamped, idempotent ingest events from the event shipper |
| `POST` | `/internal/hooks/worker` | Signed worker heartbeat/status/attempt events |
| `GET` | `/health` | Liveness/readiness |
| `GET` | `/metrics` | Prometheus metrics |

`/internal/*` endpoints live only on the private network with HMAC/shared
secret + replay window. MediaMTX's raw hooks have no event ID, so our event
shipper generates and signs one. Auth, chat, and catalog endpoints come later.

## Lifecycle and consistency

`stream_sessions.status` is a small state machine:

```
created → ingesting → transcoding → live → ending → offline
                  ↘ degraded ↗
                  ↘ errored
```

Rules:

- Every transition is idempotent and validated (no `ending → live` without a
  new session); use compare-and-set, not read-modify-write.
- External side effects (enqueue job, update cache, send event) go through the
  `outbox` table + dispatcher, or are safely retryable. Do not rely on "DB
  commit then publish" without reconciliation.
- Signed hook events carry an event ID + timestamp; duplicates and replays are
  ignored. The event shipper generates IDs since MediaMTX does not.
- Heartbeats/leases from workers plus a reconciler handle missed events,
  expired leases, and crashed processes. A long-running transcode job is a
  leased session, not an unacked Redis message held for hours.
- FFmpeg crashes restart in a new attempt directory with an atomic master swap;
  live playlists are never overwritten in place. Existing players do not
  automatically refetch the master on a stalled old attempt, so the player
  must detect persistent stalls and reload playback info/master (or use an
  appended discontinuity scheme).
- Recording uploads segments continuously during the stream; the evicted live
  window is never used to reconstruct VOD.
- Player requests should not need the API once they have a valid playlist URL
  and cookie/token. Token refresh is the only control-plane dependency during
  playback.

## Scaling and capacity

Rough numbers to guide decisions, to be replaced by measurements on real
hardware:

- **Viewer egress:** 1 Gbps ≈ 300–500 viewers at 2–3 Mbps average. Anything
  beyond a handful of viewers needs a CDN. Origin should only serve cache
  misses.
- **Transcode:** a 4-rendition 1080p60 ladder on CPU (`libx264 -preset
  veryfast`) is roughly 4–6 cores per stream on a modern server, so a
  16-core box handles ~3–4 streams with headroom. Each rendition is a separate
  GPU encoder session, so a 4-rendition ladder uses 4 NVENC sessions per
  stream; consumer-card session limits apply and real density is a few streams
  per card (benchmark before buying). Use admission control based on measured
  capacity.
- **Media nodes:** worker and origin scale together on one machine with local
  NVMe. Origin egress bandwidth and disk IOPS are the bound; a separate worker
  node writing to another origin over NFS is not supported in the hot path.
  Nodes register capacity/health in Redis/Postgres; the dispatcher places each
  session on a media node with room, and leases are scoped to that node.
- **CDN origin routing:** a single fixed origin hostname cannot pull a session
  from whichever media node owns it. Because playback info is resolved per
  session at watch time, point the session URL at a node-specific CDN hostname
  or use CDN rules that route by session path to the right origin. For a small
  cluster, a thin origin gateway that maps session prefix → healthy media node
  also works (CDN only reaches it on cache misses).
- **Ingest:** MediaMTX is lightweight; one node handles many streams, bounded
  mostly by bandwidth and the transcode workers behind it. Scale ingest
  separately via an L4 LB/anycast VIP or DNS failover; OBS reconnecting to a
  fixed hostname cannot instantly follow DNS changes on its own.
- **API/DB:** catalog and status traffic is tiny compared to media. Avoid
  per-segment or per-viewer DB writes. Viewer presence belongs in Redis with
  bounded memory (TTL buckets or sliding sets; HLL has no per-viewer expiry).
- **Redis:** single instance is fine for dev/small prod. `maxmemory-policy` is
  per instance, not per logical DB, so keep the queue/presence instance on
  `noeviction` with explicit TTLs for cache keys (or use a second cache
  instance). Move to Sentinel/Cluster before it becomes a single point of
  failure you cannot lose.
- **Postgres:** primary + connection pooler; read replicas when catalog reads
  dominate. Do not shard early.
- **Admission control:** when workers are saturated, prefer shedding low
  renditions or queuing new streams over letting every stream degrade.

### Failure domains

| Failure | Expected behavior |
|---|---|
| API down | Existing playback and active workers keep running; new publishes/reconnects fail auth, no new jobs start, playback info unavailable; reconcile when back |
| Postgres down | Control plane degrades; existing media path unaffected; new auth/state changes fail; reconcile when back |
| Redis down | Queue/presence impacted; workers finish current leased sessions; outbox holds new jobs until Redis returns |
| MediaMTX/ingest node down | Publishers drop and must reconnect to an available node; workers see input failure and retry/degrade |
| Worker/FFmpeg crash | Lease expires or supervisor restarts into a new attempt with backoff/master swap; session `degraded`; alert |
| Media node (worker+origin) down | Session ends/restarts on another media node with a new path; playback info updates; players reload |
| Origin disk full | Stop accepting new segments before 100%; sweeper evicts old window; alert |
| CDN issue | Fallback to origin or second CDN later; player retries |
| Encoder disconnect | Keep session in grace window; reconnect resumes; otherwise end cleanly |

## Edge cases to design and test for

This is not "all edge cases" — it is the list we know will bite us. Each one
should become an integration test or a runbook item as the feature lands.

### Ingest

- Reconnect mid-stream with the same key: keep the session over a short grace
  window; do not flap offline/online.
- Second publisher using the same key: reject by default (optionally allow
  takeover); never let two sources write the same path.
- Bad, revoked, or leaked key: reject at auth hook; support rotation that kills
  the active session.
- Unsupported codec/container, VFR, interlaced, rotated, odd dimensions,
  10-bit/HDR: inspect with ffprobe; normalize or reject with a clear error.
- Missing audio, 5.1 audio, multiple audio tracks: generate silent audio,
  downmix to stereo AAC, pick the default track. Audio-only/video-only sources
  rejected with a clear error in the first version.
- Timestamp gaps/jumps, clock skew: `genpts`, CFR output, `aresample=async=1`,
  NTP on hosts.
- Long keyframe intervals: force a 2s GOP/`force_key_frames` so ABR renditions
  align; document startup wait for first keyframe.
- Bitrate spikes/network loss: SRT with latency buffer, monitor dropped frames,
  reject or degrade cleanly.
- Idle publisher (connected, no data): heartbeat/stale timeout ends the session.
- Worker `action=read` auth allowed only on private network/internal credential.
- Server restart must not invalidate stream keys (no in-memory keys in prod).
- Phase 1 MediaMTX built-in HLS must not expose the ingest path containing the
  stream key to viewers; proxy/rewrite behind an origin with a public session
  path or hide the key. In Phase 2 playback paths are session-scoped and
  separate from ingest keys.
- RTMPS/SRT TLS/passphrase and port reachability from outside the LAN.

### Transcode and packaging

- FFmpeg crash/OOM/GPU failure: supervisor restarts in a **new attempt
  directory** with backoff/max retries and atomic master swap; overwriting the
  live playlist in place breaks viewers. Mark degraded if it gives up.
- FFmpeg rejected args (e.g. same audio stream reused across variants): test
  the real FFmpeg command in CI; each rendition needs its own audio output.
- Stale worker after lease loss/fencing: must refuse to write to a new attempt.
- CPU/GPU overload: admission control, queueing, drop lower renditions before
  killing streams. GPU session limits apply per rendition, not per stream.
- Disk full: segment retention window, sweeper cleanup, stop before 100%.
- Zombie processes: process groups, timeouts, cgroup memory/CPU limits; clean
  orphan processes and attempt dirs on worker restart.
- A/V drift on multi-hour streams: `aresample=async=1`, soak test for hours.
- Partial playlist/segment writes: write temp + atomic rename; never let a
  player read a half-written playlist. Do not rely on FFmpeg's `delete_segments`
  (causes 404s for in-flight viewers); use the worker sweeper.
- Master playlist correctness: worker-generated with `FRAME-RATE`/accurate
  `CODECS`, variants gated until playable (FFmpeg's master lacks FRAME-RATE
  and is written immediately).
- Source smaller than the top ladder: cap renditions at source; never upscale
  by default.
- Portrait/mobile sources: preserve aspect ratio; letterbox only by product
  choice.
- Audio loudness: normalize to a target (e.g. -14 LUFS) with true-peak limit;
  measure single-pass loudnorm latency/CPU.
- Segment duration edge: consistent segment duration, correct
  `EXT-X-TARGETDURATION`, bounded live playlist window.
- DVR eviction vs in-flight viewers: keep a few extra segments beyond the
  playlist window so requests already issued still succeed.
- VOD recording: upload segments continuously to object storage; never try to
  finalize from the evicted ~60s hot window.
- LL-HLS: FFmpeg's HLS muxer cannot produce spec-compliant LL-HLS; plan a
  packager/OvenMediaEngine/MediaMTX remux path for Phase 4. Ignore the
  `lowLatencyMode` flag until then.

### Delivery and playback

- Playlist caching: short TTL for playlists/master, immutable session/attempt
  segment paths; LL-HLS blocking reload semantics if we add LL-HLS.
- Segment 404/race during start/end: retry, keep window + retention margin,
  return proper 404 after eviction.
- CORS/preflight, correct `Content-Type` for `.m3u8`/`.m4s`, `playsInline` on
  iOS, TLS. Serve only GET/HEAD/OPTIONS, no autoindex/dotfiles.
- Token expiry mid-playback: refresh flow or grace period; clean 403 handling.
- Hotlinking: signed cookies/URLs at the CDN; token not in CDN cache key/logs;
  origin not public. Cookies cross-origin need credentials CORS + non-wildcard
  origin.
- Autoplay policies: start muted, show unmute control, handle `play()`
  rejection.
- Native Safari HLS ignores hls.js config; set realistic start latency and
  quality expectations for iOS.
- Codec/device support: H.264/AAC baseline; capability-detect HEVC/AV1 later.
- ABR startup on slow links: sane initial rendition and fast start.
- Rebuffer/network switch: backoff retry, switch down, recover without reload.
- Live edge drift/background tab: nudge playback rate, seek to live edge on
  large drift, resume cleanly.
- Long sessions: player cleanup on unmount, bounded buffers, no memory leaks.

### Control plane

- Duplicate/out-of-order/missed webhooks: event IDs, idempotent transitions,
  reconciler. MediaMTX itself sends no event ID; the event shipper creates it.
- Start/stop races: state machine + compare-and-set, not read-modify-write.
- API/DB/Redis outage during stream start: retryable jobs via outbox, reconcile.
- Long-running jobs: leases/fencing refreshed by heartbeat, not unacked Redis
  messages held for hours; duplicate/stale workers refused.
- Worker/node crash: lease expiry, new attempt/new media node, orphan cleanup.
- Viewers joining before all renditions exist: worker master lists only ready
  variants and updates atomically.
- Recording/VOD: continuous segment upload during the stream; never reconstruct
  from the evicted live window.
- Streaming keys survive API restarts; rotation/revocation kills active
  sessions. Key in ingest path/argv is redacted from logs.
- Multi-node scheduling: media node full/offline, session placement, lease
  reassignment, and CDN origin routing to the owning node.
- Viewer counts: approximate, bounded memory (TTL buckets/sliding sets),
  never a DB write per heartbeat.
- Rate limits and abuse: per-key/per-IP limits at API and ingest; cap stream
  duration/resolution per account later.
- UTC everywhere; no local-time logic in stream lifecycle.

### Security and operations

- Stream keys hashed at rest, rotate/revoke, never logged; redact MediaMTX/nginx
  access paths and never log FFmpeg argv. Prefer RTMPS/SRT for public ingest.
- Webhook HMAC verification, timestamp/replay window, ownership checks.
- Signed playback cookies/URLs; token not in CDN cache keys/logs; CORS
  allowlist with credentials rules if cookies are used; CSP.
- Separate hostnames/ports for ingest, API, and origin; do not expose MediaMTX
  control API/metrics without auth/private network; worker reads require
  internal auth.
- Origin serves only `/hls`, GET/HEAD/OPTIONS, no autoindex/dotfiles.
- Least-privilege containers, read-only root where possible, pinned images,
  lockfiles, no secrets in git; FFmpeg process isolation.
- Codec/FFmpeg licensing review (x264 GPL, H.264/AAC patent pools) before
  public distribution.
- Backups and restore drills for Postgres and object storage; test the restore,
  not just the backup.

## Observability and SLOs

Initial targets (measure first, then set these as alerts):

| SL | Target |
|---|---|
| Live latency (HLS) | ~8–12s glass-to-glass with 2–3 segment buffer; 2–5s with LL-HLS |
| Time to first frame | < 4s on a good connection (2s HLS segments) |
| Rebuffer ratio | < 1% |
| API p95 (status/catalog) | < 200ms |
| Ingest success (valid key) | > 99% |
| Stream recovery after brief disconnect | within grace window (FFmpeg attempt restart or reconnect) |

Minimum instrumentation:

- MediaMTX Prometheus metrics plus publish/unpublish events.
- FFmpeg `-progress pipe:1` parsed by the worker: speed, fps, bitrate, drops,
  frame counters, attempt restarts.
- API metrics/traces via OpenTelemetry; structured JSON logs with `stream_id`,
  `session_id`, `attempt`, `request_id` — never stream keys, tokens, or FFmpeg
  argv.
- Alerts: live session producing no new segment, worker/FFmpeg restart loop,
  outbox lag, lease conflicts, disk > 80%, queue age/lag, API 5xx rate,
  DB/Redis down, VOD upload failures.
- Avoid high-cardinality Prometheus labels (no `viewer_id`/`stream_id` labels;
  use logs/traces for those).

## Testing strategy

- **Unit:** state transitions, webhook verification/dedupe/replay, playlist/
  master generation, token signing, key hashing/rotation, ladder selection.
- **Integration:** start MediaMTX + worker + origin, publish a synthetic
  stream with `ffmpeg -f lavfi`, assert playlists exist, segments are
  decodable with `ffprobe`, auth allow/deny works, CORS/cache headers correct,
  and rendition switches work. Run the real FFmpeg reference command in CI.
- **Soak:** 2h+ synthetic stream; watch RSS, disk, segment duration drift, A/V
  sync, sweeper behavior.
- **Failure injection:** kill FFmpeg (new attempt/player recovery), drop
  publisher, fill a small tmpfs disk, expire a worker lease, stop Redis/API/
  Postgres mid-stream, kill MediaMTX; verify player recovery and DB
  reconciliation. Test VOD upload crash/restart and final manifest.
- **Load:** multiple concurrent synthetic publishers, viewers against origin
  and CDN; measure CPU/GPU per stream before capacity planning.
- **Player:** Playwright headless Chrome with hls.js (throttled ABR, reconnect,
  background tab) plus manual Safari/iOS native HLS check.

## Delivery phases

**Phase 1 — live source to browser**
MediaMTX (RTMP/SRT + built-in HLS passthrough) in Compose, a persisted
bootstrap channel/key, event-shipper hooks, a watch page with hls.js, and
live/offline status. Success: OBS publishes, two browsers watch with source
quality, reconnect works, keys survive API restart.

**Phase 2 — transcode ladder and ABR**
Worker service with ffprobe preflight, FFmpeg supervisor + attempt directories,
worker-generated master, HLS fMP4 with atomic writes and sweeper; origin
co-located with worker on local NVMe with CORS/cache headers; quality
selector; admission limits. Success: ABR switches cleanly, long stream stays
in sync, killing FFmpeg recovers via a new attempt.

**Phase 3 — lifecycle and persistence**
Full Postgres schema + migrations, stream state machine, signed/idempotent
hooks, outbox/dispatcher, leases/fencing, reconciler, API endpoints, basic
viewer count.

**Phase 4 — interactivity and low latency**
LL-HLS through a real packager/remux path (MediaMTX/OvenMediaEngine or
dedicated packager; not FFmpeg's HLS muxer) or WebRTC if sub-second is
required, chat over WebSocket/Redis pub/sub, signed playback cookies/tokens,
basic analytics. Recording/VOD with continuous segment upload to object
storage when storage work starts.

**Phase 5 — accounts, scale, hardening**
Auth, stream key management UI, moderation, CDN signing, GPU workers, metrics
dashboards/alerts, backups, load tests, multi-node split (ingest nodes + media
nodes), codec/FFmpeg license review before public distribution.

## Things we are not doing yet

- Kubernetes or service mesh for a single-node stack.
- WebRTC SFU as the default broadcast path (it is for sub-second/interactive
  use cases; HLS/LL-HLS is the default one-to-many path).
- Serving segments through the API or Next.js.
- Storing video segments in Postgres/Redis.
- Per-viewer DB writes.
- Building auth, moderation, or recommendations before live playback works.
- Treating Redis as the source of truth for stream lifecycle.
- Splitting worker and origin across hosts connected by NFS for the hot path;
  co-locate them as a media node instead.
- Using FFmpeg's HLS muxer for LL-HLS or relying on its master playlist in
  production.
- Using `delete_segments` or finalizing VOD from the live window.
- Holding Redis Streams jobs pending for hours without leases; in-memory
  stream keys outside local dev.
- Assuming logical Redis DBs can have different memory-eviction policies.

## Decisions to settle with measurements

- MediaMTX vs OvenMediaEngine (benchmark LL-HLS/WebRTC needs).
- CPU vs GPU transcode economics on the actual host, including GPU encoder
  session limits per rendition.
- Segment duration: 2s vs 4s vs 6s (latency vs request volume/stability).
- LL-HLS vs WebRTC for the low-latency feature.
- Queue choice at higher throughput (Redis Streams first).
- CDN vendor (keep origin vendor-neutral and use standard signed-URL hooks).
- DB query layer/migrations (Drizzle vs plain SQL) when Phase 3 starts.
