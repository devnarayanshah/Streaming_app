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
- **Live playback does not depend on the control plane.** If the API, Postgres,
  or Redis goes down, viewers already watching keep watching and ingest keeps
  writing segments. The control plane is eventually consistent and can repair
  itself.
- Ingest, transcoding, origin/CDN, and the API scale independently.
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
| Packaging | **HLS with CMAF/fMP4 segments** | Universal browser support via hls.js, simple CDN caching, easy ABR | Low-latency: LL-HLS first, WebRTC only if sub-second is a product requirement |
| Delivery | **nginx/Caddy origin + CDN** | Segments are static files; never serve them through Next.js or Elysia | Multi-CDN or edge compute later |
| Player | **hls.js, native HLS fallback on Safari/iOS** | Works everywhere with the same manifests | Native/webview apps later |
| Control plane | **Elysia API + Postgres + Redis** | Postgres is the source of truth; Redis handles hot state, queues, pub/sub | Postgres read replicas, Redis Sentinel/Cluster at scale |
| Queue | **Redis Streams with consumer groups** | Already have Redis; enough for transcode jobs and lifecycle events | Throughput/retention needs outgrow Redis: NATS JetStream or SQS |
| Hot segment storage | **Local SSD on the origin/transcode host** | Low latency, high IOPS, no object-store round trip per segment | DVR/VOD: finalize to S3/MinIO |
| VOD/recording storage | **Object storage (MinIO locally, S3 in prod)** | Cheap, durable, lifecycle policies; metadata in Postgres | Storage work is deferred |
| DB access | **Migrations + typed query layer (Drizzle or SQL)** | Schema changes are explicit; no ORM magic on hot paths | Pick at implementation time; not an architectural blocker |

## System shape

```mermaid
flowchart LR
  OBS[OBS / encoder] -->|RTMP / SRT| ING[MediaMTX ingest]
  ING -->|HTTP hooks| API[Elysia API]
  API --> PG[(Postgres)]
  API --> REDIS[(Redis)]
  API -. enqueue .-> Q[[Redis Streams]]
  Q -. job .-> W[FFmpeg worker]
  ING -->|raw stream| W
  W -->|HLS files, atomic rename| HOT[(Origin disk)]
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

1. Creator creates a stream via the API and gets a stream key plus ingest URLs
   (RTMP/SRT). Auth is deferred, so the first version can use a generated key
   without accounts.
2. OBS publishes to MediaMTX with that key. MediaMTX calls the API auth hook
   to accept or reject the publish.
3. On publish, MediaMTX sends a signed webhook with an event ID. The API
   deduplicates it, creates a `stream_session` in state `ingesting`, and
   enqueues a transcode job on Redis Streams.
4. The worker starts FFmpeg for that session, reads the source from MediaMTX,
   encodes the rendition ladder, and writes HLS playlists/segments to the hot
   volume using temp files + atomic rename.
5. The API exposes the playback URL/token. The player fetches the master
   playlist and segments from the origin (through the CDN in prod) and runs
   ABR.
6. On unpublish, MediaMTX sends another webhook. The API enters an `ending`
   state with a short grace window (to survive encoder reconnects), then marks
   the session `offline` and stops the worker. A periodic reconciler compares
   MediaMTX's live paths, worker heartbeats, and DB state to fix missed
   events.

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
  Run it with cgroups/limits and restart it independently.
- **Media** is network/stream-bound and has its own lifecycle. Restarting the
  API must not drop live publishers.
- **Origin** is disk/egress-bound. It should be a dumb static file server, not
  an application server.

Do not put transcoding in `server/`, and do not serve video segments through
`client/` or `server/`.

## Data model (initial)

Keep durable state in Postgres and hot/ephemeral state in Redis. Never store
segments or manifests in the database.

| Table | Purpose | Notes |
|---|---|---|
| `channels` | Channel identity and metadata | Owner/user link added with auth later |
| `stream_keys` | Ingest credentials | Store a hash, not the raw key; support revoke + rotation |
| `streams` | Logical stream (creator's broadcast) | Title, status summary, timestamps |
| `stream_sessions` | One ingest run | Codec/resolution/fps source info, ingest node, status, error, timestamps |
| `webhook_events` | Dedupe/audit of MediaMTX hooks | `event_id` primary key; also an outbox for side effects |
| `recordings` | VOD metadata (later) | Object storage keys, duration, status |

Redis keys (examples, namespaced):

- `live:session:{id}` — live state cache with TTL
- `stream:jobs` — Redis Stream of transcode/lifecycle jobs
- `presence:viewers:{stream_id}` — approximate viewer tracking
- `ratelimit:{scope}:{id}` — counters

## Initial API surface

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/streams` | Create a stream, return stream key and ingest URLs |
| `GET` | `/api/streams/:id` | Stream status, live session, available renditions |
| `GET` | `/api/streams/:id/playback` | Playback info and URL/token |
| `POST` | `/api/hooks/mediamtx` | Ingest publish/unpublish events (HMAC verified, idempotent) |
| `POST` | `/api/hooks/worker` | Worker health/status updates |
| `GET` | `/health` | Liveness/readiness |
| `GET` | `/metrics` | Prometheus metrics |

Auth, chat, and catalog endpoints come later.

## Lifecycle and consistency

`stream_sessions.status` is a small state machine:

```
created → ingesting → transcoding → live → ending → offline
                  ↘ degraded ↗
                  ↘ errored
```

Rules:

- Every transition is idempotent and validated (no `ending → live` without a
  new session).
- External side effects (enqueue job, update cache, send event) go through an
  outbox or are safely retryable. Do not rely on "DB commit then publish"
  without reconciliation.
- Webhooks carry an event ID; duplicates are ignored.
- Heartbeats from MediaMTX/worker plus a reaper handle missed events and
  crashed processes.
- Player requests should not need the API once they have a valid playlist URL
  and token. Token refresh is the only control-plane dependency during
  playback.

## Scaling and capacity

Rough numbers to guide decisions, to be replaced by measurements on real
hardware:

- **Viewer egress:** 1 Gbps ≈ 300–500 viewers at 2–3 Mbps average. Anything
  beyond a handful of viewers needs a CDN. Origin should only serve cache
  misses.
- **Transcode:** a 4-rendition 1080p ladder on CPU (`libx264 -preset
  veryfast`) is roughly 3–5 cores per stream on a modern server, so a
  16-core box handles ~3–4 streams with headroom. GPUs (NVENC) do many more
  per card; benchmark before buying. Use admission control based on measured
  capacity.
- **Ingest:** MediaMTX is lightweight; one node handles many streams, bounded
  mostly by bandwidth and the transcode workers behind it.
- **API/DB:** catalog and status traffic is tiny compared to media. Avoid
  per-segment or per-viewer DB writes. Viewer presence belongs in Redis with
  bounded memory (hyperloglogs or heartbeats).
- **Redis:** single instance is fine for dev/small prod; split cache vs
  queue/presence logically. Move to Sentinel/Cluster before it becomes a
  single point of failure you cannot lose.
- **Postgres:** primary + connection pooler; read replicas when catalog reads
  dominate. Do not shard early.
- **Admission control:** when workers are saturated, prefer shedding low
  renditions or queuing new streams over letting every stream degrade.

### Failure domains

| Failure | Expected behavior |
|---|---|
| API down | Existing playback and ingest keep running; new stream creation fails; reconcile when back |
| Postgres down | Control plane degrades; media path unaffected |
| Redis down | Queue/presence impacted; media path unaffected; workers finish current jobs |
| FFmpeg crash | Supervisor restarts with backoff; session marked `degraded`; alert |
| Origin disk full | Stop accepting new segments before 100%; evict old window; alert |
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
  downmix to stereo AAC, pick the default track.
- Timestamp gaps/jumps, clock skew: `genpts`, CFR output, NTP on hosts.
- Long keyframe intervals: force a 2s GOP so ABR renditions align.
- Bitrate spikes/network loss: SRT with latency buffer, monitor dropped frames,
  reject or degrade cleanly.
- Idle publisher (connected, no data): heartbeat/stale timeout ends the session.

### Transcode and packaging

- FFmpeg crash/OOM/GPU failure: supervisor restarts with backoff and max
  retries; mark degraded if it gives up.
- CPU/GPU overload: admission control, queueing, drop lower renditions before
  killing streams.
- Disk full: segment retention window, watermark cleanup, stop before 100%.
- Zombie processes: process groups, timeouts, cgroup memory/CPU limits.
- A/V drift on multi-hour streams: `aresample=async=1`, soak test for hours.
- Partial playlist/segment writes: write temp + atomic rename; never let a
  player read a half-written playlist.
- Source smaller than the top ladder: cap renditions at source; never upscale
  by default.
- Portrait/mobile sources: preserve aspect ratio; letterbox only by product
  choice.
- Audio loudness: normalize to a target (e.g. -14 LUFS) with true-peak limit.
- Segment duration edge: consistent segment duration, correct
  `EXT-X-TARGETDURATION`, bounded live playlist window.
- DVR eviction vs in-flight viewers: keep a few extra segments beyond the
  playlist window so requests already issued still succeed.

### Delivery and playback

- Playlist caching: short TTL, versioned session paths; LL-HLS blocking reload
  semantics if we add LL-HLS.
- Segment 404/race during start/end: retry, keep window, return proper 404
  after eviction.
- CORS/preflight, correct `Content-Type` for `.m3u8`/`.m4s`, range requests,
  TLS.
- Token expiry mid-playback: refresh flow or grace period; clean 403 handling.
- Hotlinking: signed URLs/cookies at the CDN; origin not public.
- Autoplay policies: start muted, show unmute control, handle `play()`
  rejection.
- Codec/device support: H.264/AAC baseline; capability-detect HEVC/AV1 later.
- ABR startup on slow links: sane initial rendition and fast start.
- Rebuffer/network switch: backoff retry, switch down, recover without reload.
- Live edge drift/background tab: nudge playback rate, seek to live edge on
  large drift, resume cleanly.
- Long sessions: player cleanup on unmount, bounded buffers, no memory leaks.

### Control plane

- Duplicate/out-of-order/missed webhooks: event IDs, idempotent transitions,
  reconciler.
- Start/stop races: state machine + compare-and-set, not read-modify-write.
- API/DB/Redis outage during stream start: retryable jobs, outbox, reconcile.
- Viewers joining before all renditions exist: master lists what is ready and
  updates as variants appear.
- Viewer counts: approximate, bounded memory, never a DB write per heartbeat.
- Rate limits and abuse: per-key/per-IP limits at API and ingest; cap stream
  duration/resolution per account later.
- UTC everywhere; no local-time logic in stream lifecycle.

### Security and operations

- Stream keys hashed at rest, rotate/revoke, never logged.
- Webhook HMAC verification and replay protection.
- Signed playback URLs/cookies; CORS allowlist; CSP.
- Separate hostnames/ports for ingest, API, and origin; do not expose MediaMTX
  control API publicly.
- Least-privilege containers, read-only root where possible, pinned images,
  lockfiles, no secrets in git.
- Backups and restore drills for Postgres and object storage; test the restore,
  not just the backup.

## Observability and SLOs

Initial targets (measure first, then set these as alerts):

| SL | Target |
|---|---|
| Live latency (HLS) | 6–15s in phase 1; 2–5s with LL-HLS |
| Time to first frame | < 2s on a good connection |
| Rebuffer ratio | < 1% |
| API p95 (status/catalog) | < 200ms |
| Ingest success (valid key) | > 99% |
| Stream recovery after brief disconnect | within grace window, no new viewer disruption |

Minimum instrumentation:

- MediaMTX Prometheus metrics plus publish/unpublish events.
- FFmpeg `-progress pipe:1` parsed by the worker: speed, fps, bitrate, drops,
  frame counters.
- API metrics/traces via OpenTelemetry; structured JSON logs with `stream_id`,
  `session_id`, `request_id` — never stream keys or tokens.
- Alerts: live session producing no new segment, worker restart loop, disk
  > 80%, queue age/lag, API 5xx rate, DB/Redis down.
- Avoid high-cardinality Prometheus labels (no `viewer_id`/`stream_id` labels;
  use logs/traces for those).

## Testing strategy

- **Unit:** state transitions, webhook verification/dedupe, playlist/master
  generation, token signing.
- **Integration:** start MediaMTX + worker + origin, publish a synthetic
  stream with `ffmpeg -f lavfi`, assert playlists exist, segments are
  decodable with `ffprobe`, and rendition switches work.
- **Soak:** 2h+ synthetic stream; watch RSS, disk, segment duration drift, A/V
  sync.
- **Failure injection:** kill FFmpeg, drop publisher, fill a small tmpfs disk,
  stop Redis/API mid-stream, verify player recovery and DB reconciliation.
- **Load:** multiple concurrent synthetic publishers, viewers against origin
  and CDN; measure CPU/GPU per stream before capacity planning.

## Delivery phases

**Phase 1 — live source to browser**
MediaMTX (RTMP/SRT/HLS) in Compose, a temporary stream key, a watch page with
hls.js, and a way to see live/offline status. Success: OBS publishes, two
browsers watch with source quality, reconnect works.

**Phase 2 — transcode ladder and ABR**
Worker service, FFmpeg ladder, HLS fMP4 with atomic writes, origin server with
CORS/cache headers, quality selector, admission limits. Success: ABR switches
cleanly, long stream stays in sync, killing FFmpeg recovers.

**Phase 3 — lifecycle and persistence**
Postgres schema + migrations, stream state machine, signed/idempotent hooks,
heartbeats + reconciler, API endpoints, basic viewer count.

**Phase 4 — interactivity and low latency**
LL-HLS (or WebRTC if sub-second is required), chat over WebSocket/Redis
pub/sub, playback tokens, basic analytics. Recording/VOD to object storage when
storage work starts.

**Phase 5 — accounts, scale, hardening**
Auth, stream key management UI, moderation, CDN signing, GPU workers, metrics
dashboards/alerts, backups, load tests, multi-node deploy.

## Things we are not doing yet

- Kubernetes or service mesh for a single-node stack.
- WebRTC SFU as the default broadcast path (it is for sub-second/interactive
  use cases; HLS/LL-HLS is the default one-to-many path).
- Serving segments through the API or Next.js.
- Storing video segments in Postgres/Redis.
- Per-viewer DB writes.
- Building auth, moderation, or recommendations before live playback works.
- Treating Redis as the source of truth for stream lifecycle.

## Decisions to settle with measurements

- MediaMTX vs OvenMediaEngine (benchmark LL-HLS/WebRTC needs).
- CPU vs GPU transcode economics on the actual host.
- Segment duration: 2s vs 4s vs 6s (latency vs request volume/stability).
- LL-HLS vs WebRTC for the low-latency feature.
- Queue choice at higher throughput (Redis Streams first).
- CDN vendor (keep origin vendor-neutral and use standard signed-URL hooks).
- DB query layer/migrations (Drizzle vs plain SQL) when Phase 3 starts.
