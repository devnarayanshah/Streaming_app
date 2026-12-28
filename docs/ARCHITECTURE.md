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
- **Existing live playback does not depend on the control plane.** If the API
  or Postgres goes down, viewers already watching keep watching and active
  media processes keep running. A short Redis outage is bridged by the
  origin's bounded in-memory LRU mapping cache; longer outages stop new
  authorization and reconciliation. Starting a new stream, a new worker, or an
  encoder reconnect needs the control plane (auth hook/outbox/queue). The
  control plane is eventually consistent and repairs itself.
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
| Delivery | **Static origin service + CDN** | Segments are static files; never serve them through Next.js or Elysia. Phase 1 uses the small Bun origin in `origin/`; nginx/Caddy can replace it when richer TLS/egress features are needed | Multi-CDN or edge compute later |
| Player | **hls.js, native HLS fallback on Safari/iOS** | Works everywhere with the same manifests | Native/webview apps later |
| Control plane | **Elysia API + Postgres + Redis** | Postgres is the source of truth; Redis handles hot state, queues, pub/sub | Postgres read replicas, Redis Sentinel/Cluster at scale |
| Queue | **Redis Streams with consumer groups + worker leases/fencing** | Already have Redis; enough for transcode job starts and lifecycle events. Long-running jobs use leases/heartbeats, not pending-until-finished messages. Redis Pub/Sub is ephemeral fanout (chat/live events) only; not a job queue | Short-job workflows wanting built-in retries/dashboards: BullMQ behind the Queue port; multi-language/complex routing or broker isolation: RabbitMQ/NATS/SQS |
| Hot segment storage | **Local NVMe shared by ingest/worker and origin on the same media node** | Low latency, high IOPS, no object-store round trip per segment; MediaMTX (Phase 1) or FFmpeg (Phase 2) writes locally and the local origin serves it | DVR/VOD: upload segments continuously to S3/MinIO |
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
  ING -->|HTTP auth hook| API[Elysia API]
  API -. poll paths .-> ING
  API --> PG[(Postgres)]
  API --> REDIS[(Redis)]
  API -. enqueue .-> Q[[Redis Streams]]
  Q -. job .-> W[FFmpeg worker, Phase 2]
  ING -->|RTSP/SRT, private| W
  ING -->|Phase 1: built-in fMP4 HLS| HOT[(Origin disk on same node)]
  W -->|Phase 2: HLS files, atomic rename| HOT
  HOT --> ORIGIN[Origin service]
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

**Phase 1 (implemented)** uses MediaMTX's built-in fMP4 HLS passthrough
(source quality) so ingest, keys, lifecycle, origin, and playback APIs can be
tested before the transcode ladder exists. Phase 2 switches playback to the
worker ladder; never run both HLS outputs on one path.

1. A channel owns a persistent stream key (hashed at rest, shown once,
   rotatable/revocable). Phase 1 seeds a bootstrap channel/key with
   `bun run db:seed`; auth comes later. Rotating or revoking ends the channel's
   active session in the same Postgres transaction (`offline`,
   `error=stream_key_revoked`), then kicks matching MediaMTX RTMP/SRT
   publishers and cleans the session's worker lease, Redis media/output
   bindings, and best-effort progress state. The reconciler also kicks any
   MediaMTX path not bound to an active session on its node, closing the
   narrow race where a publish auth hook returns just after the revocation
   kick. A stream is the
   channel's broadcast metadata; a stream session is one actual ingest run.
2. OBS publishes to MediaMTX (`rtmp://.../live/<key>` or
   `srt://...?streamid=publish:live/<key>`). MediaMTX calls the API auth hook
   (`POST /internal/mediamtx/auth?secret=...`) for `action=publish`; reads,
   API, and metrics are allowed only from private addresses and
   playback/pprof/ui are denied.
3. On a valid key, the API creates a `stream_sessions` row in `ingesting`,
   rejects a second active session for the same channel, and stores
   `hls:session:<sessionId> -> live/<key>` in Redis with a TTL. It passes the
   active key ID into session creation and re-checks it under the channel-row
   lock, serializing publish with rotation/revocation. After writing the Redis
   binding it verifies the session is still active and removes the binding and
   rejects with `401` if revocation won the race. The reconciler refreshes the
   `hls:session` TTL for active sessions with a valid binding via a non-creating
   Redis `EXPIRE`, so streams longer than 7 days stay addressable and a refresh
   racing cleanup cannot recreate a deleted key; refresh failures log only the
   session ID and error name. If the channel's active
   session is `ending` and its disconnect is still inside
   `RECONNECT_GRACE_MS`, the API locks the active session row `FOR UPDATE` and
   resumes that same session instead of rejecting the reconnect, refreshing
   `ending_at` only while the row is still `ending` with the locked timestamp;
   a concurrent `markSessionLive` or finalization wins instead of leaving a
   stale `ending_at`. Only brand-new sessions are aborted if the Redis
   binding cannot be stored. MediaMTX writes its built-in HLS files under
   `/hls/live/<key>/` on the node's local volume.
4. MediaMTX's custom image (`media/Dockerfile`, production stage) wraps the
   pinned 1.23.0 `/mediamtx` binary in Alpine with `openssl`, BusyBox `wget`,
   and `ship-event.sh`. Its path hooks map `runOnAvailable` -> `ready`,
   `runOnUnavailable` -> `not_ready`, and `runOnOffline` -> `unpublish`; the
   shipper creates a unique event ID, timestamps the payload, signs it with
   HMAC-SHA256, and POSTs it to `POST /internal/hooks/ingest`. The API verifies
   the HMAC over the exact raw body and timestamp replay window, deduplicates
   the event ID in `webhook_events`, resolves the channel through the key hash
   plus active session and verifies the Redis media binding matches the event
   path, then transactionally moves `ingesting -> live` (inserting one
   `transcode.start` outbox row on the first transition) or `live|degraded ->
   ending`. `last_event_at` rejects stale/out-of-order events, and `ready`
   inside the reconnect grace resumes `ending -> live` without another job.
   The per-node reconciler remains as a safety net for missed hooks, startup
   grace expiry, idle-publisher timeout, and finalization/binding cleanup:
   under a Redis compare-and-expire lease refreshed every third of its TTL
   during a running tick it polls MediaMTX `/v3/paths/list` (1000 items per
   page, stopping at `pageCount` or a short page and capped at 100 pages), and
   if MediaMTX is temporarily unreachable it leaves active sessions alone and
   tries again next tick. A lost reconciler lease stops refreshes and is left
   for the next tick to reacquire; malformed MediaMTX responses fail with a
   generic error that does not echo paths or keys. For ready
   `live`/`degraded` sessions it reads
   path `inboundBytes` (falling back to deprecated `bytesReceived`) and updates
   `ingest:progress:<sessionId>`; if the byte count is unchanged for
   `INGEST_IDLE_TIMEOUT_MS`, it kicks matching RTMP/SRT publishers and only
   then finalizes the session `errored` with `ingest_idle` (a kick exception
   or non-zero failure count leaves the session active for retry next tick).
   Missing byte counts or progress-store read errors are logged with bounded
   metadata and never trigger idle finalization. Paths in MediaMTX that are not
   bound by an active session on this node are re-checked against current
   channel/session/binding state and orphaned publishers are kicked (skipping
   or logging bounded errors when ownership cannot be verified; the path is
   never logged). The reconciler also extends
   active valid bindings' TTL with a non-creating `EXPIRE` (failures are logged
   with bounded metadata and do not stop reconciliation). Finalized sessions whose
   binding cleanup previously failed are retried even when there are no active
   sessions or MediaMTX is unavailable (the pending-cleanup query is backed by a
   partial index on `stream_sessions`); cleanup deletes
   `worker:lease:<sessionId>` before the
   bindings so a late worker publish/refresh CAS cannot recreate them. A
   failed lease deletion, binding deletion, or cleanup marker update keeps
   cleanup pending and is retried on later passes (marked with
   `bindings_deleted_at` only after the lease and both bindings are deleted);
   progress state is cleared during cleanup, and a clear failure is logged
   without blocking the cleanup marker.
5. The outbox dispatcher claims due pending rows with `FOR UPDATE SKIP LOCKED`
   and publishes each job to the Redis Stream `stream:jobs` (approximate
   `MAXLEN ~ 100000` retention) with a payload that includes IDs/attempt/ingest
   node but never the stream key. Transient
   publish failures retry with exponential backoff (`1s` base, `60s` cap, `10`
   attempts) via `next_attempt_at`; permanent `invalid_payload` failures and
   exhausted rows are dead-lettered via `failed_at` and skipped so they cannot
   block later jobs. Worker hooks
   (`/internal/workers/lease|heartbeat|release|status`, shared secret +
   private peer with strict IPv4/IPv6 parsing) guard per-session Redis leases
   and fencing tokens; a terminal preflight/probe/encoder failure verifies the
   current lease fence without extending its TTL and conditionally marks the
   session `degraded` with a bounded reason. The worker refreshes its
   `hls:output:<sessionId>` binding TTL every third of `OUTPUT_TTL_SECONDS`
   while it owns the lease (including the prior run's binding while a
   restarted run has not published), aborting `lease_lost` if the ownership CAS
   rejects the refresh; transient failures and skipped lease renewals retry
   with short bounded backoff instead of waiting a full refresh interval. A
   worker resolves the internal path from `hls:session:<sessionId>` and a fake
   worker exercises the full job/lease/ACK loop.
6. The origin service (`origin/`) serves `/hls/<sessionId>/<file>` by reading
   the Redis mapping and then the shared HLS volume. The viewer URL is
   `<PUBLIC_HLS_BASE_URL>/<sessionId>/index.m3u8`; it never contains the stream
   key. The origin validates the session UUID and file name, supports GET,
   HEAD, OPTIONS, CORS allowlist, and single byte ranges, and sets no-store
   headers on playlists/errors. Segment caching is short for Phase 1 and long
   immutable for worker output; in the configured cookie-auth mode segments are
   `private` so shared caches do not retain session-gated media (the helper
   falls back to `public` only without playback auth). It always sends
   `Vary: Origin` because CORS headers depend on Origin; worker paths are
   served only for the validated output binding's run (or the run referenced by
   current `master.m3u8` during a swap), and output lookup failures fall back
   to the Phase 1 media binding instead of returning 503 prematurely. It
   caches the last valid mapping for a bounded stale window so a brief Redis
   blip does not interrupt active playback, while still re-checking Redis on
   every request when healthy. The cache is a bounded LRU: successful lookups
   and stale-window hits both update recency, but stale-window hits never
   extend the stale window. When `PLAYBACK_TOKEN_SECRET` is configured
   (required),
   the origin exchanges a valid API-minted token at
   `POST /hls/<sessionId>/token` for an `HttpOnly` cookie scoped to
   `/hls/<sessionId>` (`SameSite` configurable, optional `Secure`), and rejects
   media requests without a valid session cookie with `403` (`no-store`) before
   any Redis/disk lookup. Tokens bind the session UUID and expiry and are never
   accepted in URLs or logged. Every origin response carries
   `x-content-type-options: nosniff`, `x-frame-options: DENY`, and
   `referrer-policy: no-referrer`; `CORS_ORIGINS` accepts only bare HTTP(S)
   origins canonicalized to their URL origin.
7. Once the API reports `live`, `/api/streams/:id/playback` returns that
   session-scoped URL with an ISO `expiresAt` and a short-lived signed `token`.
   The player exchanges the token for the origin cookie, then fetches playlists
   and segments from the origin/CDN with no API in the data path; on expiry it
   re-fetches playback info and exchanges a fresh token. On unpublish, MediaMTX
   drops the path and fires the signed `not_ready`/`unpublish` hooks (the
   reconciler catches missed hooks); the API moves the live session to
   `ending`, sets `ending_at`, and keeps the Redis mapping for the grace window.
   If the encoder does not reconnect, the reconciler marks the session `offline`
   and deletes the Redis mapping, after which the origin returns 404 for that
   session.
8. A bounded retention cleanup scheduler in the API runs hourly by default
   (`RUN_RETENTION_CLEANUP`, `RETENTION_CLEANUP_INTERVAL_MS`). It deletes
   processed `webhook_events` older than `WEBHOOK_EVENT_RETENTION_MS`
   (default 30 days) and terminal `outbox` rows whose `published_at` or
   `failed_at` is older than `OUTBOX_RETENTION_MS` (default 7 days), in
   `FOR UPDATE SKIP LOCKED` batches of 1,000 rows capped at 50 batches per
   table per tick. Pending outbox rows and unprocessed webhook events are
   never deleted. Each table fails independently, logging only the step and
   error names, and shutdown stops the scheduler and waits for an in-flight
   tick.

**Phase 2 target** replaces MediaMTX's built-in HLS with the FFmpeg worker
ladder; signed event delivery is already implemented:

1. The MediaMTX event shipper (custom media image) generates the event ID,
   signs the payload (HMAC + timestamp), and POSTs it to the API. The API
   deduplicates events in `webhook_events`, moves lifecycle state, and writes
   a transcode job to the outbox row in the same transaction; a dispatcher
   pushes it to Redis Streams. The reconciler remains the fallback for missed
   hooks.
2. A worker claims the job with a lease/fencing token, probes the source with
   `ffprobe`, then starts FFmpeg reading from MediaMTX over RTSP/SRT on the
   private network. It encodes the rendition ladder into a per-attempt
   directory on local NVMe and atomically updates a worker-generated master
   playlist. The origin on the **same node** serves those files.
3. On disconnect the API enters `ending` with a short grace window for encoder
   reconnects, then stops the worker, releases the lease, finalizes recording
   uploads, and marks `offline`. If FFmpeg crashes, the supervisor restarts in
   a new attempt directory and swaps the master atomically instead of
   overwriting a live playlist. The reconciler compares MediaMTX paths, worker
   leases/heartbeats, playlists, and DB state to fix missed events.

## Services in the repo

Target layout (new services are added as we reach them, not all at once):

```
client/    Next.js web app and player
server/    Elysia control-plane API (stream lifecycle, keys, playback info, auth hook, signed ingest hooks, reconciler)
worker/    FFmpeg transcoder worker + supervisor (Phase 2)
media/     MediaMTX configuration + custom ingest image with signed event shipper
origin/    Bun HLS origin service (Phase 1; can be replaced/extended by nginx/Caddy later)
docs/      Architecture and streaming docs
```

Why separate deployables:

- **API** is stateless and I/O-light (the outbox dispatcher, reconciler, and
  bounded retention cleanup run inside `server/` for now). Scale behind a
  load balancer; outbox and retention claims use `FOR UPDATE SKIP LOCKED` and
  the reconciler uses a Redis lock.
- **Worker** is CPU/GPU-bound and crashy by nature (FFmpeg, weird inputs).
  Run it with cgroups/limits and restart it independently. It reads media over
  the network (RTSP/SRT) but writes segments to local disk.
- **Media** is network/stream-bound and has its own lifecycle. Restarting the
  API must not drop live publishers (though new publishes/reconnects need the
  auth hook).
- **Origin** is disk/egress-bound. It should be a small static file server,
  not an application server; Phase 1's Bun service only resolves a session
  mapping and streams files. **Media ingest/worker + origin form one placement
  unit on a node sharing local disk**; do not split them across hosts with NFS
  for the hot path.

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
| `stream_sessions` | One ingest run | Codec/resolution/fps source info, ingest/media node, attempt, status, error, timestamps; `ending_at` marks the disconnect grace window; `last_event_at` rejects stale/out-of-order signed hook events; one active per channel; partial index on `(ingest_node, ended_at)` for pending binding cleanup |
| `webhook_events` | Dedupe/audit of signed ingest hooks | `event_id` primary key; `payload` stores sanitized metadata (`type`, `at`, `path_hash`, `channel_id`, `session_id`, `outcome`) and never the raw path/stream key; `processed_at` is indexed and the hourly cleanup deletes processed rows older than `WEBHOOK_EVENT_RETENTION_MS` (default 30 days) in `FOR UPDATE SKIP LOCKED` batches, never unprocessed rows; event shipper supplies event IDs because MediaMTX does not |
| `outbox` | Reliable side effects (e.g. enqueue transcode job) | Written in the same transaction as `ingesting -> live`; dispatcher claims with `FOR UPDATE SKIP LOCKED` and retries to Redis; hourly cleanup deletes terminal rows whose `published_at` or `failed_at` is older than `OUTBOX_RETENTION_MS` (default 7 days) |
| `recordings` | VOD metadata (later) | Unique per session; object storage keys, duration, status |

Redis keys (examples, namespaced):

- `hls:session:{session_id}` — maps a public session to MediaMTX's internal `live/<key>` path (7-day TTL refreshed by the reconciler for active valid bindings via non-creating `EXPIRE`; deleted when the session ends)
- `ingest:progress:{session_id}` — hash `{ bytes, advancedAt }` tracking MediaMTX path inbound bytes and last progress time (24h TTL refreshed per observation) for reconciler idle-publisher detection; any byte change, including reset to 0, updates `advancedAt`; cleared best-effort with session bindings
- `reconciler:stream-sessions:{media_node_id}` — compare-and-expire lease (refreshed every third of its TTL during a running tick) so one API replica per media node reconciles at a time
- `live:session:{id}` — live state cache with TTL (later)
- `stream:jobs` — Redis Stream of transcode command jobs (`transcode.start`, group `workers`, approximate `MAXLEN ~ 100000` retention); at-least-once delivery with ACK
- `worker:lease:{session_id}` — TTL lease hash (`owner`, `attempt`, `fence`) for the session's active worker
- `worker:fence:{session_id}` — monotonic fencing counter; each new lease owner gets a higher token
- `worker:lease-seen:{session_id}` — last successful acquire/renew/release timestamp (1h TTL) used by the reconciler to detect missing/expired worker leases without mutating the lease
- `presence:viewers:{stream_id}` — sorted set of viewer UUIDs scored by expiry timestamp (`VIEWER_PRESENCE_TTL_MS` = 30s); an atomic Lua heartbeat prunes expired entries, caps the set at 100,000 (evicts least-recently-seen), and sets a 60s key TTL; `GET /api/streams/:id` counts only unexpired scores via `ZCOUNT`
- `ratelimit:{scope}:{id}` — counters (later)

## Initial API surface

| Method | Path | Purpose | Status |
|---|---|---|---|
| `POST` | `/api/streams` | Create/update the channel's single stream; no key or playback URL in the response | implemented |
| `POST` | `/api/channels/:id/stream-key` | Create/rotate/revoke channel key and return ingest URLs once | planned behind auth; `db:seed --rotate` / `--revoke` for now |
| `GET` | `/api/streams/:id` | Stream status, approximate `viewerCount` (`null` if lookup fails), active session, available renditions | implemented |
| `GET` | `/api/streams/:id/playback` | `offline`, or live session URL + expiry + signed playback token | implemented |
| `POST` | `/api/streams/:id/viewers/heartbeat` | Record a viewer heartbeat (`viewerId` UUID) for a live/degraded session; returns the approximate count | implemented |
| `POST` | `/internal/mediamtx/auth` | MediaMTX auth hook for publish/read/playback/api/metrics/pprof | implemented |
| `POST` | `/internal/workers/lease` | Acquire/renew a session/attempt lease; returns fencing token | implemented |
| `POST` | `/internal/workers/heartbeat` | Renew lease TTL; stale fencing token returns `409 lease_lost` | implemented |
| `POST` | `/internal/workers/release` | Release lease; stale fencing token returns `409 lease_lost` | implemented |
| `POST` | `/internal/workers/status` | Lease-fenced worker degradation report with bounded reason | implemented |
| `POST` | `/internal/hooks/ingest` | Signed, timestamped, idempotent ingest events from the event shipper | implemented |
| `GET` | `/health` | Liveness (no database dependency) | implemented |
| `GET` | `/ready` | Readiness (database check) | implemented |
| `GET` | `/metrics` | Prometheus metrics | planned |

Request bodies are capped at 16 KiB (`MAX_REQUEST_BODY_BYTES`; the production
server also passes this to Bun as `maxRequestBodySize`). `/internal/*` endpoints
live only on the private network. The auth hook requires a private-network peer
and the `MEDIA_HOOK_SECRET` query secret, and enforces publish key checks and
private-IP checks per action. The worker lease endpoints require the
`x-worker-secret` header (`WORKER_HOOK_SECRET`) and a private peer address;
acquire rejects missing/non-active sessions, attempt mismatches, and lease
conflicts, re-checks the session after acquiring and releases the lease before
rejecting if finalization, key revocation, or an attempt change won
concurrently, heartbeat/release reject stale fencing tokens as `lease_lost`,
and status reports require a live/degraded session, matching attempt, and the
current lease owner/attempt/fence before applying a bounded degradation reason.
Signed ingest hooks require the `x-event-timestamp` header (Unix seconds) and
`x-event-signature` header (hex HMAC-SHA256 over `<timestamp>.<raw body>` using
`MEDIA_EVENT_SECRET`) within `MEDIA_EVENT_REPLAY_WINDOW_MS`, plus a private
peer. The signature is verified before the replay window is checked; duplicates
and ignored valid events still return `202 {"ok":true}`. MediaMTX's raw hooks
have no event ID, so the event shipper generates a UUID. The hook resolves the
path's key hash to a channel and requires the active session's Redis media
binding to match the event path before changing lifecycle state. Viewer
heartbeats accept a UUID `viewerId` only for `live`/`degraded` sessions:
invalid input is `400`, unknown streams are `404`, non-live sessions are
`409 stream_not_live`, and Redis failures are `503 presence_unavailable` with
bounded logs (stream ID + error name, never the viewer ID). Each touch prunes
expired members, refreshes the viewer's 30s expiry score, caps the per-stream
set at 100,000, and sets a 60s key TTL; stream status reads the count without
mutating the set. Auth, chat, and catalog endpoints come later.

## Lifecycle and consistency

`stream_sessions.status` is a small state machine:

```
created → ingesting → transcoding → live → ending → offline
                  ↘ degraded ↗
                  ↘ errored
```

Rules:

- Every transition is idempotent and validated with compare-and-set, not
  read-modify-write. Phase 1 enforces `ingesting → live`, `live|degraded →
  ending`, `ending → live` only while `ending_at + RECONNECT_GRACE_MS` has not
  expired, and `active → offline|errored` with conditional SQL updates; the
  per-node reconciler runs under a Redis lock and cleans up the Redis session
  mapping after finalizing. Resuming an `ending` session keeps the same
  session/attempt and does not enqueue another transcode job. A worker's
  terminal preflight/probe/encoder failure may move `live|degraded → degraded`
  with a bounded error reason after checking the session/attempt and current
  lease fence; a lost fence, ending session, or shutdown never reports. Key
  rotation/revocation locks the channel row, revokes active `stream_keys`, ends
  any active session as `offline` with `stream_key_revoked`, and resets
  `bindings_deleted_at` so Redis cleanup can be retried; after commit the
  orchestration service kicks matching MediaMTX RTMP/SRT publishers through the
  control API, deletes the session worker lease, and then deletes the session
  media/output bindings so a late worker publish/refresh CAS cannot recreate
  them; progress state is cleared best-effort (failures are logged but do not
  keep binding cleanup pending). Publish auth
  takes the same channel lock for its active-key recheck and verifies session
  activity again after writing the Redis binding.
- Idle-publisher detection: for ready `live|degraded` sessions with a known
  MediaMTX `inboundBytes`/`bytesReceived`, the reconciler atomically updates
  `ingest:progress:<session_id>` (hash `bytes`/`advancedAt`, 24h refreshed TTL).
  Any counter change, including a reset to 0, refreshes `advancedAt`. Once the
  counter has been unchanged for `INGEST_IDLE_TIMEOUT_MS` (default `30000`,
  server-only, range `1000..3600000`), the reconciler kicks matching RTMP/SRT
  publishers first and finalizes the session `errored` with `ingest_idle` only
  when the kick succeeds (including zero matches). A kick exception or
  `failed > 0` leaves the session active and retries next tick. Missing byte
  counts and progress-store read errors never guess idle; failures log only
  bounded metadata (session ID, error name, or counts), never path or key.
  Binding cleanup clears the progress key; clear failures are logged without
  blocking `bindings_deleted_at`.
- Graceful shutdown is idempotent and bounded: API/origin stop accepting new
  connections and drain in-flight requests before closing dependencies; the
  API also stops its reconciler, outbox dispatcher, and retention scheduler
  (waiting for an in-flight cleanup tick), and the worker stops claiming,
  aborts the active job as pending for reclaim, stops FFmpeg by process group,
  and releases its lease. Every service runs all cleanup steps after a
  failure, sets exit code 1 on cleanup errors, and force-exits after 20s or
  immediately on a second signal.
- External side effects (enqueue job, update cache, send event) go through the
  `outbox` table + dispatcher, or are safely retryable. The `transcode.start`
  row is inserted in the same transaction as `ingesting → live`; do not rely on
  "DB commit then publish" without reconciliation. Delivery is at-least-once,
  and the Redis lease/fencing contract makes duplicate job delivery safe.
- Signed hook events carry a UUID event ID + timestamp; duplicates are
  deduplicated in `webhook_events`, replays outside the window are rejected
  after signature verification, and stale/out-of-order events are ignored
  using `last_event_at`. The event shipper generates IDs since MediaMTX does
  not. Lifecycle changes and the outbox row commit in one transaction with the
  dedupe insert.
- Heartbeats/leases from workers plus a reconciler handle missed events,
  expired leases, and crashed processes. A long-running transcode job is a
  leased session, not an unacked Redis message held for hours. The lease is
  held in Redis with a TTL and monotonically increasing fencing token; renew
  and release require the exact owner/attempt/token, and a stale token fails
  with `lease_lost`.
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
| API down | Existing playback keeps running (origin needs only Redis + disk); new publishes/reconnects fail auth, no new jobs start, playback info unavailable; reconcile when back |
| Postgres down | Control plane degrades; existing media path unaffected; new auth/state changes fail; reconcile when back |
| Redis down | Origin serves active playback from its bounded local LRU mapping cache; new auth bindings fail, reconciler pauses, queue/presence impacted; workers finish current leased sessions; outbox holds new jobs until Redis returns |
| MediaMTX/ingest node down | Publishers drop and must reconnect to an available node; workers see input failure and retry/degrade |
| Worker/FFmpeg crash | Supervisor restarts into a new attempt with backoff/master swap; a terminal failure report marks the session `degraded` while the lease is held; otherwise the reconciler sees the lease absent after TTL + grace and marks the live session `degraded`; alert |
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
- Bad, revoked, or leaked key: reject at auth hook; rotation/revocation ends
  the active session, kicks matching MediaMTX RTMP/SRT publishers via the
  control API, and cleans Redis bindings (retrying cleanup through
  `bindings_deleted_at`; the CLI warns/exits non-zero if a kick fails); the
  reconciler kicks any MediaMTX path left unbound on its node.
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
- Idle publisher (connected, no data): the reconciler tracks MediaMTX
  `inboundBytes` per session in Redis and ends a ready `live|degraded` session
  as `errored`/`ingest_idle` after `INGEST_IDLE_TIMEOUT_MS` without a byte
  change, kicking matching RTMP/SRT publishers first and retrying on kick
  failure; missing counters or progress-read errors do not guess idle.
- Worker `action=read` auth allowed only on private network/internal credential.
- Server restart must not invalidate stream keys (no in-memory keys in prod).
- Phase 1 MediaMTX built-in HLS must not expose the ingest path containing the
  stream key to viewers. The origin resolves `/hls/<sessionId>/...` through
  Redis to the internal path, so keys never appear in playback URLs. Phase 2
  playback paths are session-scoped and separate from ingest keys as well.
- A publisher reconnect inside `RECONNECT_GRACE_MS` resumes the same
  session; a reconnect after the old session finalizes creates a new session.
  Signed hooks drive the transitions and the reconciler remains the fallback.
- Phase 1 MediaMTX leaves root-owned init files/playlists after a muxer closes;
  newly started sessions overwrite playlists and use new hash-prefixed init
  segments, so playback stays correct, but a disk sweeper is still needed
  before long-running multi-tenant use.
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
  and is written immediately). Variant playlists are validated strictly before
  publishing: each media segment requires exactly one preceding `#EXTINF` with
  a comma and positive finite duration, and `#EXT-X-TARGETDURATION` must be a
  positive decimal integer.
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
  segment paths; LL-HLS blocking reload semantics if we add LL-HLS. Phase 1
  serves playlists with `no-store` and segments with `max-age=300`; Phase 2
  session/attempt paths can use long immutable caching. With cookie playback
  auth (required in production), segment responses are `private` so shared
  caches do not store gated media; browser-private caching still applies.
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
- Worker/node crash: reconciler detects the expired/missing lease and degrades
  the live session; new attempt/new media node and orphan cleanup.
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
  Current `server/test/` and `origin/test/` suites cover config/env parsing,
  stream API validation, auth hook and private-IP rules, reconciler planning,
  origin path/range/CORS behavior, and Redis mapping fallback.
- **Integration:** start MediaMTX + origin (plus worker from Phase 2), publish
  a synthetic stream with `ffmpeg -f lavfi` over RTMP and SRT, assert playlists
  exist, segments are decodable with `ffprobe`, auth allow/deny works (wrong
  key, duplicate publisher), CORS/cache headers are correct, and rendition
  switches work. Run the real FFmpeg reference command in CI. The Phase 1
  RTMP/SRT flow has been verified manually end to end; automate it next.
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
Implemented: MediaMTX 1.23.0 (RTMP/SRT + built-in fMP4 HLS passthrough) in
Compose with a custom hook image, persisted bootstrap channel/key,
stream/playback API, auth hook, signed lifecycle hooks with webhook dedupe,
per-node path reconciler with reconnect grace and idle-publisher timeout,
outbox dispatcher to Redis Streams, worker lease/fencing contract with a fake
worker, and the session-scoped origin. Remaining: the watch page with hls.js
and an OBS acceptance pass. The reconciler remains the safety net for missed
hooks.
Success: OBS publishes, viewers watch source quality without the stream key
reaching them, keys survive API restart, and disconnect/reconnect updates
status while reusing the session inside grace.

**Phase 2 — transcode ladder and ABR**
Worker service with ffprobe preflight, FFmpeg supervisor + attempt directories,
worker-generated master, HLS fMP4 with atomic writes and sweeper; origin
co-located with worker on local NVMe with CORS/cache headers; quality
selector; admission limits. Success: ABR switches cleanly, long stream stays
in sync, killing FFmpeg recovers via a new attempt.

**Phase 3 — lifecycle and persistence**
Full Postgres schema + migrations, stream state machine, signed/idempotent
hooks, outbox/dispatcher, leases/fencing, reconciler, API endpoints, basic
viewer count. Outbox/dispatcher, Redis Streams job delivery, reconnect grace,
signed lifecycle hooks with webhook dedupe, the worker lease/fencing API
contract, the real worker consumer, viewer presence/counts, and bounded
Postgres retention cleanup are already in place from Phases 1–2; the watch
page and client-side heartbeat wiring remain.

**Phase 4 — interactivity and low latency**
LL-HLS through a real packager/remux path (MediaMTX/OvenMediaEngine or
dedicated packager; not FFmpeg's HLS muxer) or WebRTC if sub-second is
required, chat over WebSocket/Redis pub/sub, basic analytics, and recording/VOD
with continuous segment upload to object storage when storage work starts.
Signed playback tokens and origin cookie verification are implemented on the
backend; the watch page still needs to exchange/refresh tokens with credentials.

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
- DB query layer/migrations: Drizzle is in place; revisit only if a hot path needs raw SQL.
