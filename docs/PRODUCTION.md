# Production design and implementation

End-to-end "how we build and run this" companion to
[ARCHITECTURE.md](ARCHITECTURE.md) and [LIVE-PIPELINE.md](LIVE-PIPELINE.md).
The first two explain the shape and the media details; this one picks concrete
tools, contracts, topology, and build order.

## 1. Codec policy

Yes, we use codecs — you cannot stream video without them. OBS already sends
compressed video (usually H.264 + AAC); FFmpeg decodes that source and encodes
the delivery renditions; the browser decodes those. Three separate decisions:

1. **What creators may send (ingest codecs)**
2. **What we encode and serve (delivery codecs)**
3. **What the player can decode (capability fallback)**

### Ingest

| Protocol | Video | Audio | Notes |
|---|---|---|---|
| RTMP | H.264 | AAC-LC | Default, works with every OBS install |
| SRT | H.264, HEVC, AV1 | AAC, Opus | Accept when the source supports it; still transcode to delivery codecs |
| WebRTC/WHIP | H.264, VP8, VP9, AV1 | Opus | Later, for browser publishers or sub-second use cases |

We never require a specific ingest codec beyond H.264/AAC for RTMP. Anything
else is detected with `ffprobe` and either normalized or rejected with a clear
error.

### Delivery

| Codec | Container | Support | Use |
|---|---|---|---|
| **H.264 High 8-bit + AAC-LC** | fMP4/CMAF in HLS | Universal: every browser, phone, TV, hardware decoder | **Always ship this ladder.** Baseline. |
| HEVC (`hvc1`) + AAC | fMP4/CMAF in HLS | Safari/iOS/Apple, many modern devices; licensing/patent considerations | Optional higher-quality/bandwidth rendition later, gated by capability detection, always with H.264 fallback |
| AV1 + AAC/Opus | fMP4/CMAF in HLS/DASH | Desktop Chrome/Firefox/Edge; hardware decode not universal | VOD or later; encoding cost is high (SVT-AV1), not the default live ladder |
| VP9/Opus | WebRTC only | WebRTC-capable browsers | Only if we add WebRTC playback |

Rules that stay true regardless of codec:

- Delivery is **H.264 High + AAC-LC, 8-bit 4:2:0, `yuv420p`, 48 kHz stereo** in
  Phase 1–3. Do not ship HEVC-only or AV1-only; you will lose viewers and make
  support impossible.
- Audio **AAC-LC 128 kbps**, loudness normalized toward **-14 LUFS** with a
  true-peak ceiling (about -1.5 dBTP). Downmix 5.1 to stereo.
- **CMAF/fMP4** segments shared between HLS and DASH manifests. Add DASH later
  from the same segments; do not re-encode for it.
- **HLS primary**, DASH optional later. MPEG-TS only if an old device needs it.
- H.264 **High profile**, level 4.1/4.2 as appropriate, 2s GOP aligned across
  every rendition, 2s segments (4s if measurements favor it).
- HDR/10-bit ingest is out of scope until we have tone-mapping, HDR-capable
  players, and a product decision. Tone-map to SDR H.264 or reject.
- Codec strings must be correct in the master playlist and derived from the
  actual stream (`CODECS="avc1.640028,mp4a.40.2"` for 1080p30 High level 4.0;
  1080p60 is typically `avc1.64002a`, level 4.2). Players use them for
  capability selection.

We do not build codecs. We use FFmpeg's `libx264` / `h264_nvenc` / `libx265` /
`libsvtav1` and the browser's decoders.

**Licensing is a real production decision.** FFmpeg builds with `libx264` are
GPL, and H.264/AAC have patent-licensing pools. A self-hosted internal install
is one thing; shipping Docker images or a product is another. Before public
distribution, review the FFmpeg build flags, encoder licenses (hardware encoders
are often easier), and H.264/AAC patent obligations with legal input. Do not
assume x264 is free for every distribution model.

## 2. End-to-end flows

### Domain model first

Keep these separate so the contracts do not drift:

- **Channel** — the creator/account (auth comes later). Owns persistent stream
  key(s).
- **Stream** — the channel's broadcast metadata (title, watch page). One
  channel normally has one active stream at a time.
- **Stream session** — one ingest run, created when a publisher actually goes
  live. Owns the HLS path (`/hls/<session>/...`).

A stream key belongs to a channel and is stable until rotated. Do not mint a
new key on every `POST /api/streams`; show it once when created/rotated and
store only its hash. Phase 1 has no auth, so `bun run db:seed` creates one
bootstrap channel/key in Postgres, `--rotate` replaces the hash and prints the
new key once, and `--revoke` revokes without issuing a replacement. Rotation
and revocation lock the channel row, revoke active keys, end any active session
as `offline` with `error=stream_key_revoked`, then terminate matching MediaMTX
RTMP/SRT publishers, delete the session worker lease, delete the session's
Redis media/output bindings (lease first, so a late worker binding refresh
cannot recreate them), and clear progress state best-effort. Publish auth takes
the same channel lock for its active-key recheck and verifies session activity
again after writing the Redis binding; the reconciler's per-node orphan sweep
also kicks MediaMTX paths not bound to an active session after rechecking
current ownership, covering a publish hook that raced a revocation kick. The
CLI warns and exits non-zero if the kick or binding cleanup fails; binding
cleanup is retried by the reconciler via `bindings_deleted_at`, and an
authenticated API for these actions is later work. In-memory keys that vanish
on API restart are not used.

### Publish

**Phase 1 (implemented)** uses MediaMTX's built-in fMP4 HLS as a
source-quality passthrough. It validates the full lifecycle without a worker:

1. Channel has a stream key and ingest URLs
   (`rtmp://.../live/<key>`, `srt://...?streamid=publish:live/<key>`). Phase 1
   seeds a bootstrap channel/key with `bun run db:seed --rotate`; later key
   creation/rotation is an authenticated API.
2. OBS connects to MediaMTX. MediaMTX calls the API auth hook
   (`POST /internal/mediamtx/auth?secret=<MEDIA_HOOK_SECRET>`) with
   `action=publish`, `path`, `protocol`, IP, and credentials/key. Reads, API,
   and metrics are allowed only from private IP ranges; playback/pprof/ui are
   denied.
3. The API hashes the key, looks up an active channel key, rejects a second
   active session for the channel (`409`), and creates a `stream_sessions` row
   in `ingesting`. Session creation passes the active key ID and re-checks
   under the channel-row lock that the key is still active, so a concurrent
   rotation/revocation cannot race a publish. If the channel's active session
   is `ending` and still inside `RECONNECT_GRACE_MS`, the API locks that session
   row `FOR UPDATE` and resumes it (refreshing `ending_at` only while the row
   is still `ending` with the locked timestamp, so a concurrent lifecycle
   transition wins) instead of returning `409`. It stores
   `hls:session:<sessionId> -> live/<key>` in Redis with a 7-day TTL and then
   re-checks that the session is still active; if revocation won the race, it
   deletes the new binding and rejects with `401`. The reconciler refreshes
   that TTL for active sessions with a valid binding via a non-creating Redis
   `EXPIRE` (so long streams stay addressable and refresh cannot recreate a
   cleaned key) and logs failures with only session ID and error name. If the
   Redis write fails a brand-new session is finalized `errored` and the publish
   gets `503` (a resumed session is not aborted mid-reconnect).
4. MediaMTX accepts the publish and writes built-in fMP4 HLS to the shared
   `/hls` volume. The custom media image (`media/Dockerfile`, production stage)
   wraps the pinned MediaMTX 1.23.0 binary in Alpine with `openssl`, BusyBox
   `wget`, and `ship-event.sh`. Its path hooks map `runOnAvailable` -> `ready`,
   `runOnUnavailable` -> `not_ready`, and `runOnOffline` -> `unpublish`; the
   shipper creates a unique event ID, timestamps the payload, signs it with
   HMAC-SHA256, and POSTs it to `POST /internal/hooks/ingest`. The API verifies
   the signature over the exact raw body and the replay window
   (`MEDIA_EVENT_REPLAY_WINDOW_MS`), deduplicates the event ID in
   `webhook_events`, resolves the channel via the key hash plus active session,
   and requires the Redis media binding to match the event path before changing
   lifecycle state. In one transaction it moves `ingesting -> live` (inserting
   a `transcode.start` outbox row only on the first transition) or
   `live|degraded -> ending`; `last_event_at` rejects stale/out-of-order events,
   and `ready` within the reconnect grace resumes `ending -> live` without
   enqueueing another job. Each API node still runs a reconciler scoped to its
   `MEDIA_NODE_ID` under a Redis compare-and-expire lease as a safety net for
   missed hooks, startup-grace expiry, idle-publisher timeout, and
   finalization/binding cleanup and orphaned-publisher sweep. The reconciler
   refreshes the lease every third of its TTL during a running tick without
   overlapping refreshes; a lost lease stops refreshes and is reacquired on
   the next tick. Path polling uses paginated `/v3/paths/list` calls (1000 per
   page, stopping at `pageCount` or a short page, capped at 100 pages) on every
   tick, including ticks with no active sessions; malformed responses fail
   without echoing paths or keys. MediaMTX paths not bound to an active
   session on this node are rechecked against current channel/session/binding
   state and orphaned publishers are kicked, closing the race where a publish
   auth hook finishes after a revocation kick; uncertain ownership skips the
   path and logs only an error name, and kick failures log only
   `{kicked, failed}` counts, never paths or keys. If MediaMTX is unreachable
   while active sessions exist, the tick fails and sessions wait for the next
   tick rather than flapping offline; with no active sessions it logs
   `failed to list MediaMTX paths` with only the error name and returns after
   pending binding cleanup. Ready `live|degraded` sessions
   with a known `inboundBytes`/`bytesReceived` are tracked in
   `ingest:progress:<sessionId>` and kicked/finalized as `errored`
   (`ingest_idle`) after `INGEST_IDLE_TIMEOUT_MS` without byte progress; see
   the idle-publisher contract below.
5. The outbox dispatcher claims due pending rows with `FOR UPDATE SKIP LOCKED`
   and publishes each job to the Redis Stream `stream:jobs` (`jobId`, `topic`,
   `payload`, `enqueuedAt`) with safe error codes recorded on failed attempts,
   exponential backoff for transient failures, and a `failed_at` dead-letter
   marker for permanent/exhausted rows (excluded from future claims).
   The payload is `{"version":1,"sessionId","streamId","channelId","attempt",
   "ingestNode"}` and never contains the stream key. Delivery is at-least-once;
   the worker lease below makes duplicate delivery safe. The fake worker
   (`bun run worker:fake`) consumes the stream group `workers`, acquires a
   lease, heartbeats during simulated work, resolves the ingest binding from
   Redis without logging it, releases the lease, and ACKs. The API also runs an
   hourly bounded Postgres retention cleanup for processed webhook events and
   terminal outbox rows; see the retention contract below.
6. The origin service serves the session through a public session ID only;
   `GET /api/streams/:id/playback` returns
   `<PUBLIC_HLS_BASE_URL>/<sessionId>/index.m3u8` once `live`. The stream key
   never appears in a playback URL.
7. On disconnect, MediaMTX removes the path and fires the signed
   `not_ready`/`unpublish` hooks (the reconciler catches missed hooks). The API
   moves a live or degraded session to `ending`, sets `ending_at`, and keeps
   the Redis mapping for the reconnect grace window. If the path returns in
   time, a signed `ready` hook (or the reconciler fallback) resumes
   `ending -> live` with the same session/attempt. Otherwise the reconciler
   finalizes `offline`, deletes the Redis media/output mappings and progress
   state (retrying failed media/output deletions or cleanup marker updates on
   later passes via `bindings_deleted_at`; progress clear failures are logged
   without blocking the marker), and the origin returns `404` for that session.
   Reconnects after grace create a new session.

**Worker lease contract (implemented in the API and consumed by `worker/`):**

- Redis keys: `worker:lease:<sessionId>` (hash with `owner`, `attempt`,
  `fence`; TTL `WORKER_LEASE_TTL_MS`), `worker:fence:<sessionId>`
  (monotonic counter), and `worker:lease-seen:<sessionId>` (last successful
  acquire/renew/release timestamp, 1h TTL). Lua scripts make
  acquire/renew/release and the activity-marker update atomic.
- `POST /internal/workers/lease` with `{sessionId, attempt, workerId}`:
  idempotent for the same worker/attempt, returns `{fence, ttlMs}`; rejects
  missing/non-active sessions (`404 session_not_found`, `409
  session_not_active`), attempt mismatch (`409 attempt_mismatch`), and another
  owner (`409 lease_conflict`). After the Redis acquire it re-checks the
  session and releases the acquired lease before rejecting if finalization,
  key revocation, or an attempt change committed concurrently. A new owner
  increments the fencing counter.
- `POST /internal/workers/heartbeat` with
  `{sessionId, attempt, workerId, fence}` refreshes the TTL; stale tokens or
  expired leases return `409 lease_lost`.
- Session finalization (reconciler cleanup) and stream-key rotation/revocation
  delete `worker:lease:<sessionId>` before deleting Redis media/output
  bindings, so a late worker publish/refresh Lua CAS cannot recreate cleaned
  bindings; a failed lease deletion keeps cleanup pending for retry and is
  logged with bounded metadata.
- The worker refreshes its `hls:output:<sessionId>` binding TTL every third of
  `OUTPUT_TTL_SECONDS` while it owns the lease (including the prior run's
  binding during a restart before the new run publishes), aborting
  `lease_lost` if the Lua ownership CAS rejects the refresh. Transient refresh
  failures log bounded metadata and retry with short bounded backoff (`1s`
  base, doubling, capped at `30s` or the normal refresh interval); skipped
  lease renewals also retry on that schedule, and a successful refresh
  restores the normal cadence.
- `POST /internal/workers/release` with the same token deletes the lease;
  stale tokens return `409 lease_lost`.
- `POST /internal/workers/status` with the same token plus
  `{status: "degraded", reason}` verifies the exact owner/attempt/fence without
  extending the TTL, rejects non-live/inactive sessions, and conditionally
  updates `live|degraded -> degraded` with a bounded error reason
  (`preflight_rejected`, `probe_failed`, or `transcoder_failed`).
- All four routes require the `x-worker-secret` header matching
  `WORKER_HOOK_SECRET` and reject public/malformed peer addresses (strict
  IPv4/IPv6 parsing of private ranges). Errors and logs never
  include the stream key or media path. The worker ACKs only terminal
  session/attempt acquire rejections and leaves conflicts, credential errors,
  and validation failures pending for retry. Terminal worker failures report
  degradation only while the worker still holds the lease; shutdown,
  session-end, and lease-loss aborts never report, and report failures are
  logged without blocking ACK/release.
- Crash detection: the reconciler inspects each active session's lease through
  a non-mutating read of `worker:lease:<sessionId>` and
  `worker:lease-seen:<sessionId>`; an active lease only counts when its
  `attempt` matches the session attempt. For a `live` session with an absent
  lease, it marks `live -> degraded` only once the lease has been gone for
  `WORKER_LEASE_TTL_MS + WORKER_LEASE_GRACE_MS` since `lastSeenAt`
  (`worker_lease_expired`), or once `WORKER_LEASE_GRACE_MS` has elapsed since
  `max(lastEventAt, startedAt)` when no lease was ever seen
  (`worker_lease_missing`). Already `degraded` sessions and
  `ingesting`/`transcoding`/`ending` sessions are not lease-checked; a missing
  media path still takes precedence and moves a live/degraded session to
  `ending`. Active leases and leases still inside the grace window leave the
  session unchanged.

**Idle-publisher timeout contract (implemented in the reconciler):**

- Redis key `ingest:progress:<sessionId>` is a hash with `bytes` and
  `advancedAt` (24h TTL refreshed on every observation); a Lua script updates
  it atomically. Any counter change, including a reset to 0, counts as
  activity.
- The reconciler observes only ready `live`/`degraded` sessions whose bound
  MediaMTX path reports `inboundBytes` (fallback `bytesReceived`).
- When the counter has been unchanged for `INGEST_IDLE_TIMEOUT_MS` (default
  `30000`, server-only, range `1000..3600000`), the reconciler kicks matching
  RTMP/SRT publishers via the MediaMTX control API and finalizes the session
  `errored` with `ingest_idle` only after the kick succeeds (including zero
  matches). A kick exception or `failed > 0` leaves the session active and
  retries next tick.
- Missing byte counts or progress-store failures never trigger idle
  finalization. Logs include only the session ID and bounded metadata (error
  name or match/failure counts), never path or key.
- Binding cleanup clears the progress key; a clear failure is logged without
  blocking `bindings_deleted_at`, while a failed cleanup marker update keeps
  cleanup pending for retry.

**Retention cleanup contract (implemented in the API):**

- `RUN_RETENTION_CLEANUP` (default `true`) starts a scheduler that waits
  `RETENTION_CLEANUP_INTERVAL_MS` (default `3600000`, range `1000..86400000`)
  before its first tick and between ticks, so startup and migrations are not
  contended. Shutdown clears the timer and waits for an in-flight tick.
- Processed `webhook_events` (`processed_at` not null and older than
  `WEBHOOK_EVENT_RETENTION_MS`, default 30 days, range
  `60000..31536000000`) and terminal `outbox` rows (`published_at` or
  `failed_at` older than `OUTBOX_RETENTION_MS`, default 7 days, same range)
  are deleted in batches of 1,000 rows, at most 50 batches per table per tick.
  Rows are claimed with `FOR UPDATE SKIP LOCKED`; pending outbox rows and
  unprocessed webhook events are never selected. Full batches continue until
  a short batch or the batch cap, leaving any remainder for the next tick.
- Each table runs independently: a failure or malformed delete count in one
  logs only `{step, name}` (never raw errors or row data) and still processes
  the other table. Unexpected scheduler errors log only the error name, and
  deletion totals are logged only when nonzero.

**Phase 2 target (worker + reliable events):**

1. Signed event delivery is implemented in Phase 1: `media/ship-event.sh` is
   wired to MediaMTX's `runOnAvailable`, `runOnUnavailable`, and
   `runOnOffline` hooks, generates the UUID event ID, signs the payload
   (HMAC + timestamp), and POSTs it to the API. MediaMTX's raw hooks provide
   no event ID or retry queue, so the shipper is ours. The API deduplicates
   the event in `webhook_events`, moves lifecycle state, and inserts an outbox
   row for the transcode job in the same transaction. An outbox dispatcher
   pushes the job to Redis Streams and retries if Redis is down; the
   reconciler remains the fallback for missed hooks.
2. A worker claims the job with the implemented lease/fencing API, runs
   `ffprobe` on the source, then starts a supervised FFmpeg process reading the
   ingest node over RTSP/SRT (private network). It writes the HLS ladder to local NVMe on
   its own node, using a per-attempt directory (`/hls/<session>/<attempt>/`),
   and serves it through the origin co-located on that same node (Caddy/nginx
   can replace or front the Bun origin when needed). It generates the master
   playlist atomically, adds variants as they become playable, and reports
   heartbeats + `-progress` stats. Session becomes `live` once the master and
   at least one variant are playable.
3. On disconnect, MediaMTX fires the signed `not_ready` / `unpublish` hooks
   (with reconciler fallback). The API moves the session to `ending`, waits a
   short grace window for encoder reconnects, then tells the worker to
   stop/drain and marks `offline` after VOD finalization (if recording). If
   FFmpeg dies mid-stream, the supervisor retries in a new attempt directory
   and atomically swaps the session master; it never overwrites a live
   playlist in place.

### Playback

1. Viewer opens `/watch/<stream>`. Next.js calls the API for playback info.
2. Before any session exists the API returns `status: "offline"` — there is no
   playback URL at stream creation. Once live, it returns the session-specific
   HLS URL, its expiry, and a short-lived session-bound token signed with
   `PLAYBACK_TOKEN_SECRET`. The player exchanges the token with the origin
   (`POST /hls/<sessionId>/token`) for an `HttpOnly` cookie scoped to
   `/hls/<sessionId>`; afterward playback goes straight to the CDN/origin — no
   API in the data path. Tokens are sent in a POST body, never in playback
   URLs or logs.
3. `hls.js` fetches the master playlist (`index.m3u8` from MediaMTX in Phase
   1, `master.m3u8` from the worker in Phase 2), picks a rendition from
   bandwidth/resolution/codec, fetches segments, and runs ABR. Safari/iOS uses
   native HLS. Every media request must carry a valid, unexpired cookie for
   that session; the Bun origin rejects missing/invalid cookies with `403`
   (`no-store`) before touching Redis or disk. On expiry the client re-calls
   `/api/streams/:id/playback` and exchanges the new token, refreshing without
   a page reload. On a persistent stall (e.g. worker attempt switch), the
   player reloads playback info/master with backoff instead of waiting forever.
   Authenticated segment responses are `private` (`max-age=300` Phase 1,
   `max-age=31536000, immutable` worker output) and playlists/errors are
   `no-store`, so shared caches do not store cookie-gated media while browsers
   may cache segments. If the origin briefly loses Redis it keeps serving an
   active session from a bounded LRU local mapping cache instead of returning
   503 mid-playback.
4. Player sends optional QoS/analytics heartbeats (startup time, rebuffer,
   rendition switches) to the API/analytics endpoint. Viewer presence uses a
   separate heartbeat with a random viewer UUID while the session is
   `live`/`degraded`; the API stores it only in Redis and returns an
   approximate `viewerCount` from stream status.
5. Existing playback and active FFmpeg workers continue if the API/DB/Redis
   goes down. **Starting a new stream, starting a new worker, or reconnecting a
   publisher needs the control plane** (auth hook/outbox/queue). That is the
   honest data-plane guarantee; if publish must survive an API outage, add an
   explicit local validation/cache mode later.

### End-of-stream and VOD

1. Grace window expires; worker is stopped and drained; lease is released.
2. Live segment window is cleaned up after a retention delay (so in-flight
   viewers and CDN cache fills finish). Session/attempt directories and orphan
   FFmpeg processes are swept by the worker/reconciler.
3. **Recording must happen during the stream, not from the live window.** The
   hot window only keeps ~60s and is evicted. If recording is enabled, the
   worker uploads each finalized segment/init and rolling playlist
   continuously to object storage (S3/R2/MinIO) under
   `recordings/<channel>/<session>/...`, or FFmpeg writes an archive output;
   at end it finalizes the VOD manifest, marks the `recordings` row `ready`,
   and generates a thumbnail. Upload retries use idempotent object keys.
4. Lifecycle policy handles retention. Never serve a VOD row before the final
   manifest/object write is complete.

### Chat (later, but design it now)

- WebSocket gateway (can start in Elysia, split into its own service when
  connection count grows).
- Redis Pub/Sub (or Streams) fans messages across gateway nodes; clients only
  need pub/sub, no sticky sessions. History is written to Postgres
  (partitioned by channel/day; move to ScyllaDB/Cassandra only at Twitch
  scale). Rate limits per user/IP; slow consumers are dropped, never allowed
  to block the room.

### Viewer counts

- Implemented as a client heartbeat: the player generates a random UUID
  `viewerId` per viewing session and sends
  `POST /api/streams/:id/viewers/heartbeat` every 15 seconds while playback is
  active. Heartbeats for unknown streams return `404`, non-live sessions return
  `409 stream_not_live`, invalid bodies return `400`, and Redis failures return
  `503 presence_unavailable`.
- Redis key `presence:viewers:<streamId>` is a sorted set of viewer UUIDs
  scored by their expiry timestamp. An atomic Lua touch prunes expired members,
  refreshes the caller's 30-second expiry, caps the set at 100,000 viewers per
  stream (evicting the least-recently-seen entries), and sets a 60-second key
  TTL. There are no Postgres writes per viewer or per heartbeat;
  `viewer_peak` remains unused for now.
- `GET /api/streams/:id` returns `viewerCount`: `0` while offline/ending, the
  count of unexpired scores via `ZCOUNT` for `live`/`degraded`, or `null` when
  presence cannot be read. Display approximate counts only; they are
  best-effort and spoofable, so never use them for authorization. Logs include
  only stream ID and error name, never viewer IDs.

## 3. Component choices (what to use)

| Component | Choice | Why / notes |
|---|---|---|
| Web app | Next.js 16, React 19, Tailwind | Existing. Watch page is a client component. |
| Player | `hls.js` + native HLS fallback | Mature ABR, error recovery, worker support. Native on Safari/iOS. |
| API | Elysia.js on Bun | Existing. Keep it stateless; no video bytes through it. |
| Validation | Zod schemas | Request/response contracts at the edge. |
| DB | Postgres 17 | Existing. Durable control-plane state only. |
| DB access | Drizzle ORM + `drizzle-kit` migrations (or plain SQL) | Explicit schema, SQL control, runs as a deploy step not app startup. |
| Cache/queue/live state | Redis 7 | Existing. Redis Streams for jobs with consumer groups + XAUTOCLAIM. |
| Redis memory policy | `noeviction` on the queue/state instance; explicit TTLs for cache keys (or a second cache Redis instance) | `maxmemory-policy` is per Redis instance, not per logical DB. Never let Redis evict queued jobs. |
| Ingest | MediaMTX | Existing choice. RTMP/SRT/HLS/WebRTC, HTTP auth hook, hooks, Prometheus. Pin the image version. |
| Transcode | FFmpeg workers in `worker/` (TypeScript/Bun to start) | `libx264` CPU first; `h264_nvenc` GPU when benchmarked. Reads RTSP/SRT from MediaMTX, writes local NVMe on the same node as its origin. Supervisor per session, process groups, retries, `-progress pipe:1` metrics. |
| Queue consumer | Redis Streams consumer group in worker + job lease/fencing token | One consumer per worker; message is a "start session" command, acked once the worker owns a valid lease. Long-running sessions renew a lease/heartbeat and are tracked in Postgres; lease expiry + reconciler re-enqueues. Pending-entry reclaim on crash; DLQ after max retries. Do not leave a multi-hour job pending until completion. |
| Origin | Bun origin service in `origin/` for Phase 1; Caddy/nginx later if TLS/egress features need it | Static HLS only: session-ID lookup in Redis, path/range/CORS/cache headers, no autoindex. Co-located with MediaMTX (Phase 1) or the worker (Phase 2) on local disk; no NFS on the hot path. |
| Media node | FFmpeg worker + origin on the same host with local NVMe | One placement unit: the worker writes segments and the local origin serves them. Ingest nodes can be separate because worker input is a network stream. |
| CDN | Cloudflare / Bunny / CloudFront / Fastly | Pick at launch; keep origin vendor-neutral. Signed cookies/URLs for private streams. |
| Object storage | S3-compatible: Cloudflare R2 / S3 / MinIO (local) | VOD, recordings, thumbnails. Not in the live hot path. |
| Hot storage | Local NVMe on origin | Live segments/playlists. Bounded retention window. |
| Realtime | Elysia WebSocket ↔ Redis Pub/Sub | Split to own service when connections grow. |
| Metrics | Prometheus + Grafana | MediaMTX metrics, FFmpeg progress, API/worker, nginx, node/cAdvisor. |
| Logs | Structured JSON → Loki or similar | `stream_id`, `session_id`, `request_id`; redact keys/tokens. |
| Traces | OpenTelemetry → Tempo/Jaeger | API, worker, queue spans. |
| Errors | Sentry or equivalent | Frontend + backend. |
| CI/CD | Existing GitHub Actions (shell/Compose validation, lint, typecheck, unit/FFmpeg tests, server smoke test, Docker image builds) | Add integration/soak tests and image publishing when a deploy target exists. |
| Deploy | Docker Compose on one node → role-split nodes with Compose/systemd or Nomad; Kubernetes later | Do not start with Kubernetes. |
| Secrets | Docker secrets / SOPS / cloud secret manager | Not in git, not in images. |
| Image scanning | Trivy/Grype + SBOM | Add to CI before public deployment. |

### Queue vs Pub/Sub vs leases vs outbox

These solve different problems; do not substitute one for another:

| Mechanism | Use it for | Not for |
|---|---|---|
| Postgres outbox | Recording a side effect (e.g. start transcode) in the same transaction as the state change; retryable dispatch | Delivering high-volume messages; a dispatcher claims rows and retries |
| Redis Streams consumer group | Durable job commands (`transcode.start`, `session.stop`, later VOD/thumbnail jobs), pending-entry tracking, ACK, `XAUTOCLAIM`, replay | Ephemeral fanout; owning a multi-hour session by itself |
| Worker lease + fencing token (Redis TTL and/or Postgres) | Ownership/heartbeat of a long-running session or attempt; stops stale workers writing to a new attempt | Job delivery or retry policy |
| Redis Pub/Sub | Ephemeral fanout: chat across WebSocket nodes, live/offline events, cache invalidation, UI nudges | Anything that must survive a consumer disconnect or be retried |
| Worker service (`worker/`) | Executor that consumes jobs, checks/holds a lease, runs FFmpeg, uploads VOD | Not a queue or broker itself |

**Why Redis Streams now, not BullMQ or RabbitMQ:**

- Redis is already in the stack. Streams works with standard Redis clients and
  Bun, adds no new service, and fits the queue port for a future swap.
- Live transcode jobs are long-running sessions (minutes to hours). The queue
  message is only a **start command**; ownership lives in a lease + Postgres
  session state + reconciler, not in a queue lock held for hours. That avoids
  the classic long-job trap (visibility timeout/redelivery spawning a second
  FFmpeg).
- **BullMQ** is attractive for short jobs: retries/backoff, delayed/repeatable
  jobs, flows, concurrency/rate limits, and dashboards (Bull Board). It is
  Node-oriented (verify current Bun compatibility), and its lock/stalled-job
  model needs lock renewal for long jobs. If we later want a batteries-included
  queue for thumbnails/VOD packaging/notifications, add it behind the `Queue`
  port as a separate job stream or switch the adapter; keep session leases as
  the source of truth for FFmpeg ownership.
- **RabbitMQ** is a good broker (ACK/requeue, dead-letter exchanges, per-message
  TTL, quorum queues, multi-language clients, management UI) but adds
  Erlang/another service to run and secure. Choose it when you need
  multi-language consumers, complex routing, very high job throughput, or
  broker isolation from Redis. At the scale of this platform, job starts are
  not the bottleneck — media nodes and viewer egress are.
- **Never use Pub/Sub for jobs.** It is fire-and-forget: no persistence, no
  ACK, no retry, no backpressure. A worker that is offline or restarting misses
  the message. Use Pub/Sub for chat/live notifications only; chat history
  lives in Postgres, and stream lifecycle lives in Postgres + leases.

## 4. Production topology

### Single node (first deploy)

One VM with NVMe and (optionally) a GPU, running Compose:

```
CDN ──(origin pull)──► origin service :80/443 ── local NVMe/volume /hls
                              ▲
OBS ─► MediaMTX :1935/8890 ──┼─(Phase 1: built-in fMP4 HLS writes /hls)
                              │  (Phase 2: RTSP/SRT private) ─► FFmpeg workers
                              └─ auth hook + signed hooks/fallback poll ─► Elysia API ─► Postgres, Redis
Viewers ──► CDN ──► origin
```

Phase 1 runs MediaMTX + origin on one node/volume with no worker or CDN
required for local use while keeping the same session-exposing API contract.
The FFmpeg worker is implemented; the watch page and optional Caddy/nginx
replacement remain.

TLS at Caddy or cloud LB; ingest ports exposed only as needed (RTMPS/SRT);
API on loopback or behind LB; Postgres/Redis on private container network;
origin not public (CDN pulls from it through an authenticated/firewalled path).
On one node, worker and origin trivially share local NVMe.

This is enough for a real small deployment; scaling out is splitting these
roles onto separate nodes, not rewriting them. The one coupling that must
stay intact is **worker and origin on the same local disk**.

### Multi-node (scale-out)

```
                    ┌──────────── control plane ────────────┐
                    │  API x N (stateless, behind LB)       │
                    │  Postgres primary + replica + pooler  │
                    │  Redis (queue / presence / cache)     │
                    │  WebSocket x N ◄─ Redis pub/sub       │
                    └───────────────┬───────────────────────┘
                                    │ placement, hooks, jobs
          ┌─────────────────────────┼──────────────────────────┐
          ▼                         ▼                          ▼
   Ingest nodes (MediaMTX)    Media nodes (x N)           Media nodes (x N)
   RTMP/SRT/RTSP              FFmpeg workers (CPU/GPU)    FFmpeg workers
   x N, health-checked        + origin service            + origin service
                              + local NVMe /hls           + local NVMe /hls
          │                         ▲                          ▲
          └─── RTSP/SRT private ────┴──────────────────────────┘
                                                               │
                                                          CDN edge ─► viewers
```

Key multi-node rules:

- **Ingest placement:** creators are routed to an ingest node through a
  regional L4 load balancer/anycast VIP or DNS failover; a placement table
  returns the ingest host at stream creation. Publish auth validates the key
  and rejects collisions. OBS reconnects to its configured hostname, so it
  cannot instantly follow DNS changes on its own; either the VIP/LB routes it
  to a live node or the creator gets a new ingest host. On node failure the
  session ends or restarts via the signed hooks/reconciler on whichever node
  the publisher reaches.
- **Media nodes (worker + origin):** consume jobs from Redis Streams, read
  from the assigned ingest node over the private network (RTSP/SRT), and write
  to local NVMe served by the origin on the **same node**. Each node registers
  its capacity (CPU/GPU/disk/active streams) and heartbeats; a session is
  placed only on a node with free capacity. Scale by adding media nodes;
  admission control rejects/delays jobs when all nodes are saturated. Never
  schedule a worker job to write to another node's origin over NFS.
- **Origin affinity + CDN routing:** live segments live on one media node's
  local NVMe. The playback URL points at that node's origin through a
  node-specific CDN hostname or CDN rule (CDN cannot pull a session from an
  arbitrary node). Store `session → media node` in Postgres/Redis. If the node
  dies, the session is restarted on another media node with a new
  session/attempt path and playback info is updated; players reload and old
  paths are retained briefly. Do not try to share local disk between workers
  and origins over NFS for the hot path.
- **Control plane placement state** is in Postgres/Redis; workers and origins
  are disposable.
- **Drains:** workers stop claiming new jobs and finish current sessions;
  ingest nodes stop new publishes; API rolls behind the LB. No big-bang
  restarts.

## 5. Data model and contracts

### Postgres (initial schema sketch)

```sql
create table channels (
  id          uuid primary key default gen_random_uuid(),
  slug        text unique not null,
  title       text not null,
  created_at  timestamptz not null default now()
);

create table stream_keys (
  id          uuid primary key default gen_random_uuid(),
  channel_id  uuid not null references channels(id) on delete cascade,
  key_hash    text unique not null,
  created_at  timestamptz not null default now(),
  revoked_at  timestamptz
);

create table streams (
  id          uuid primary key default gen_random_uuid(),
  channel_id  uuid not null references channels(id) on delete cascade,
  title       text not null default '',
  created_at  timestamptz not null default now()
);

create table stream_sessions (
  id            uuid primary key default gen_random_uuid(),
  stream_id     uuid not null references streams(id) on delete cascade,
  channel_id    uuid not null references channels(id) on delete cascade,
  status        text not null check (status in
                  ('ingesting','transcoding','live','degraded','ending','offline','errored')),
  ingest_node   text,
  media_node    text,                   -- worker + origin host
  attempt       integer not null default 1,
  source        jsonb,                  -- codec, width, height, fps, bitrate
  renditions    jsonb,                  -- available variants + paths
  error         text,
  viewer_peak   integer,
  started_at    timestamptz not null default now(),
  ending_at     timestamptz,            -- disconnect time; grace window origin
  last_event_at timestamptz,            -- latest applied signed hook event; rejects stale/out-of-order events
  ended_at      timestamptz,
  bindings_deleted_at timestamptz       -- Redis media/output cleanup completed
);

create index stream_sessions_channel_started_idx
  on stream_sessions (channel_id, started_at desc);
create unique index stream_sessions_one_active_idx
  on stream_sessions (channel_id)
  where status in ('ingesting','transcoding','live','degraded','ending');
create index stream_sessions_pending_cleanup_idx
  on stream_sessions (ingest_node, ended_at)
  where status in ('offline','errored') and bindings_deleted_at is null;

create table webhook_events (
  event_id     text primary key,
  type         text not null,
  payload      jsonb not null,          -- sanitized metadata only: type, at, path_hash, channel_id, session_id, outcome; never raw path/key
  received_at  timestamptz not null default now(),
  processed_at timestamptz
);

create index webhook_events_received_idx on webhook_events (received_at);
create index webhook_events_processed_idx on webhook_events (processed_at);
-- hourly retention cleanup deletes processed events older than 30 days by default

create table outbox (
  id            bigserial primary key,
  topic         text not null,          -- e.g. transcode.start, session.end
  payload       jsonb not null,
  created_at    timestamptz not null default now(),
  published_at  timestamptz,
  attempts      integer not null default 0,
  last_error    text,
  next_attempt_at timestamptz not null default now(),
  failed_at     timestamptz             -- dead-lettered after permanent/exhausted failure
);

create index outbox_pending_idx
  on outbox (next_attempt_at, created_at)
  where published_at is null and failed_at is null;
-- hourly retention cleanup deletes terminal rows older than 7 days by default

create table recordings (
  id           uuid primary key default gen_random_uuid(),
  session_id   uuid not null unique references stream_sessions(id),
  object_key   text not null,
  duration_s   integer check (duration_s >= 0),
  status       text not null check (status in ('recording','ready','failed')),
  created_at   timestamptz not null default now()
);
```

Rules: UTC timestamps; no segments/manifests/blobs in Postgres; keys hashed at
rest; migrations are explicit and forward-only (expand/contract). `ended_at`
is set whenever status becomes `offline`/`errored`; active states are enforced
by the partial unique index. Worker leases live in Redis/Postgres with a
fencing token renewed by heartbeat — long-running jobs are never protected
by a queue message staying pending for hours.

### API contracts (initial)

The production server caps request bodies at 16 KiB via Bun's
`maxRequestBodySize` in addition to the app-level body reads, which require a
single decimal `Content-Length` (malformed values return `400`, oversized
declared or chunked bodies return `413`) and decode as fatal UTF-8. The API and
origin add `x-content-type-options: nosniff`, `x-frame-options: DENY`, and
`referrer-policy: no-referrer` to success, error, validation, preflight, and
early-rejection responses; `CORS_ORIGINS` accepts only bare HTTP(S) origins
(no path, query, fragment, or credentials) canonicalized to the URL origin.

```
POST /api/streams
  body: { "title": "..." }             // optional, trimmed, max 140 chars
  201:  { "streamId": "...", "channelId": "...", "title": "...",
          "watchPath": "/watch/<streamId>", "createdAt": "<ISO-8601>" }
  // Upserts the channel's single stream; no key and no playback URL here:
  // key belongs to the channel, playback URL exists only once live.

POST /api/channels/:id/stream-key      // not exposed yet; Phase 1 seeded
  201:  { "keyId": "...", "streamKey": "...",       // shown once
          "ingest": { "rtmps": "rtmps://host:1936/live/<key>",
                      "rtmp":  "rtmp://host:1935/live/<key>",
                      "srt":   "srt://host:8890?streamid=publish:live/<key>" } }
  // rotate/revoke revoke active keys, end the active session
  // (error=stream_key_revoked), kick matching MediaMTX publishers, and delete
  // the worker lease plus Redis media/output bindings (clearing progress
  // best-effort); Phase 1 exposes this via `db:seed --rotate/--revoke`
  // SRT stream IDs require the publish: prefix in MediaMTX

GET /api/streams/:id
  200:  { "id": "...", "channelId": "...", "title": "...",
          "status": "offline|live|degraded",
          "viewerCount": 42,            // approximate; 0 offline, null if lookup fails
          "session": null | {
            "id": "...", "status": "ingesting|transcoding|live|degraded|ending",
            "attempt": 1, "startedAt": "<ISO-8601>",
            "renditions": [{ "name": "720p", "bitrate": 3100000 }] } }

POST /api/streams/:id/viewers/heartbeat
  body: { "viewerId": "<uuid>" }        // random UUID per viewing session
  200:  { "ok": true, "viewerCount": 42 }
  400:  invalid body/UUID
  404:  stream_not_found
  409:  stream_not_live                 // active session is not live/degraded
  503:  presence_unavailable            // Redis lookup/update failed

GET /api/streams/:id/playback
  200:  { "status": "offline" }
  or
  200:  { "status": "live",
          "url": "https://cdn.../hls/<session>/index.m3u8",  // Phase 1 MediaMTX master; Phase 2 master.m3u8
          "expiresAt": "<ISO-8601>",  // PLAYBACK_TOKEN_TTL_MS from now (default 120s)
          "token": "v1.<base64url(payload)>.<base64url(hmac)>" }
  // token payload is {"sid":"<session uuid>","exp":<unix seconds>}; HMAC-SHA256
  // over "v1.<payload>" with PLAYBACK_TOKEN_SECRET; never logged or put in URLs

POST /hls/<sessionId>/token              // on the origin, not the API
  body: { "token": "<v1 token>" }         // JSON, max 4 KiB, allowed/missing Origin
  204:  Set-Cookie: hls_playback=<token>; Path=/hls/<sessionId>; Max-Age=<secs>;
                    HttpOnly; SameSite=Lax|Strict|None[; Secure]
  400:  invalid body
  403:  invalid/expired/wrong-session token, or disallowed browser Origin
  404:  playback auth not configured / malformed session path
  405:  non-POST (Allow: POST, OPTIONS)
  413:  body over 4 KiB
  // subsequent GET/HEAD /hls/<sessionId>/... require this cookie; missing or
  // invalid cookies return 403 no-store before any Redis/file lookup

GET /health                            // liveness, no DB dependency
  200:  { "status": "ok" }
GET /ready                             // readiness, checks Postgres
  200:  { "status": "ok" } / 503

POST /internal/mediamtx/auth?secret=<MEDIA_HOOK_SECRET>   // called by MediaMTX
  body: { action, path, protocol, id, user, password, token, ip, query, ... }
  200:  { "ok": true }             // publish with valid active key, or private read/api/metrics
  400:  invalid payload
  401:  invalid_stream_key         // malformed path, unknown/revoked key
  403:  forbidden                  // bad secret, public read/api/metrics, playback/pprof/ui
  409:  publish_conflict           // active session outside reconnect grace
  503:  media_store_unavailable    // Redis binding failed for a new session
  // active `ending` sessions inside RECONNECT_GRACE_MS are resumed (200)

POST /internal/hooks/ingest             // x-event-timestamp + x-event-signature (HMAC-SHA256), private peer
  headers: x-event-timestamp: <Unix seconds>
           x-event-signature: hex(HMAC-SHA256(MEDIA_EVENT_SECRET, "<timestamp>.<raw body>"))
  body: { eventId: uuid, type: "ready"|"not_ready"|"unpublish", path: "live/<key>", at: <ISO-8601> }
  202:  { "ok": true }             // accepted, duplicate, or ignored; eventId generated by our event shipper
  400:  invalid_request            // malformed JSON/payload/path (raw body max 16 KiB)
  401:  invalid_timestamp | invalid_signature | stale_timestamp
  413:  payload_too_large
  503:  event_unavailable          // processing failed; shipper retries

POST /internal/workers/lease            // x-worker-secret + private peer
  body: { sessionId, attempt, workerId }
  200:  { "ok": true, "lease": { sessionId, attempt, workerId, fence, ttlMs } }
  404:  session_not_found
  409:  session_not_active | attempt_mismatch | lease_conflict
  503:  lease_unavailable

POST /internal/workers/heartbeat        // x-worker-secret + private peer
  body: { sessionId, attempt, workerId, fence }
  200:  { "ok": true, "lease": { sessionId, attempt, workerId, fence, ttlMs } }
  409:  lease_lost

POST /internal/workers/release          // x-worker-secret + private peer
  body: { sessionId, attempt, workerId, fence }
  200:  { "ok": true }
  409:  lease_lost

POST /internal/workers/status           // x-worker-secret + private peer
  body: { sessionId, attempt, workerId, fence, status: "degraded",
          reason: "preflight_rejected"|"probe_failed"|"transcoder_failed" }
  200:  { "ok": true }
  404:  session_not_found
  409:  session_not_active | attempt_mismatch | lease_lost
  503:  status_unavailable
```

Outbox jobs use topic `transcode.start` and the keyless JSON payload
`{"version":1,"sessionId","streamId","channelId","attempt","ingestNode"}`;
the dispatcher claims due pending rows (`published_at`/`failed_at` null and
`next_attempt_at <= now()`), publishes them to Redis Stream `stream:jobs`
(each publish applies approximate `MAXLEN ~ 100000` retention), and
marks `published_at` (or records a safe `last_error` code and schedules a retry
with exponential backoff: `1s` base, `60s` cap, `OUTBOX_MAX_ATTEMPTS=10`).
Permanent `invalid_payload` failures and exhausted rows set `failed_at` and are
excluded from future claims so they cannot block later jobs; lag and
dead-letter counts should be alerted. Delivery is at-least-once and worker
leases deduplicate by session/attempt. Finalized sessions whose worker lease
or Redis media/output binding deletion failed, or whose cleanup marker update
failed, remain eligible for retry via `bindings_deleted_at`, backed by the
partial index `stream_sessions_pending_cleanup_idx` and independent of active
sessions or MediaMTX availability; cleanup deletes the worker lease before the
bindings so a late worker refresh cannot recreate them and clears progress
state best-effort (clear failures are logged without blocking the cleanup
marker).
The reconciler's orphan sweep also kicks MediaMTX paths not bound to an active
session on its node after rechecking current channel/session/binding
ownership, closing the race where a publish auth hook finishes after a
revocation kick.

MediaMTX's built-in hooks do not carry an event ID, so the event shipper adds
`eventId`, timestamp, and HMAC signature. The signature is verified over the
exact raw body before the timestamp replay window is checked; malformed or
invalid signatures return `401` with `invalid_timestamp`, `invalid_signature`,
or `stale_timestamp` (oversized bodies return `413` before processing). Valid
events are deduplicated by `eventId` in `webhook_events`; duplicate and
ignored events still return `202 {"ok":true}`. The stored payload is sanitized
(`type`, `at`, `path_hash`, `channel_id`, `session_id`, `outcome`) and never
contains the raw path or stream key. Before changing state the service
resolves the path's key hash to a channel (including revoked keys), finds the
active session, and requires the session's Redis media binding to equal the
event path. Auth hook and hook endpoints live on the private network and
require a shared secret/HMAC + replay window; never expose them publicly.

## 6. Scaling and capacity

Numbers to plan with (replace with measured values on real hardware):

| Resource | Rough number | Implication |
|---|---|---|
| One 1080p60 4-rendition ladder | ~11 Mbps produced total, ~2–3 Mbps average per viewer | Viewer egress is the CDN's job |
| 1 Gbps of origin/CDN egress | ~300–500 viewers at 2–3 Mbps | A handful of viewers fills a small VPS link; CDN mandatory |
| CPU transcode | ~4–6 cores per 1080p60 4-rendition ladder (`libx264 veryfast`; benchmark on the target CPU) | 16 cores ≈ 3–4 streams with headroom |
| GPU transcode | Each 4-rendition stream uses 4 NVENC sessions; consumer cards enforce low session limits, datacenter cards vary. Plan a few streams per card and benchmark (roughly 2–8 streams for a 1080p60 ladder, not 20+) | Use when CPU cost or density justifies it; verify session limits/driver licensing |
| Live hot storage | ~80 MB per stream for a 60s window of all renditions | 100 streams ≈ 8 GB NVMe; watch disk I/O and watermarks; worker and origin share this disk |
| VOD storage | ~5 GB/hour per stream for all renditions | Object storage, lifecycle policies; upload continuously during the stream |
| HTTP requests | HLS: ~1 playlist + 1 segment request per viewer every 2s; LL-HLS multiplies this (parts every 0.5–1s) | Origin serves only cache misses; CDN absorbs the rest |
| Control-plane DB | Catalog/status only, well under 100 QPS at this stage | Do not write per viewer or per segment |
| Latency budget | HLS ≈ 8–12s glass-to-glass with 2–3 segment buffer; LL-HLS ≈ 2–4s; WebRTC <1s | Decide the product target before picking segmentation |

Start-up target: first frame within ~4s on a good connection for 2s HLS
segments. Glass-to-glass latency and time-to-first-frame are different
numbers; do not promise both under 2s with ordinary HLS.

Scaling triggers: worker CPU/GPU > 70% or queue age > 5s → add media nodes
(worker+origin); origin egress/disk > 70% → add media nodes or CDN capacity;
API p95 > 200ms or DB connections near max → scale API/PgBouncer; Redis memory
> 70% → separate or scale Redis. Media nodes scale as a unit because worker
and origin share local disk.

Admission control: cap concurrent streams per worker node and per account
(later); when saturated, drop lower renditions before killing streams; reject
new publishes with a clear error rather than degrading everyone.

## 7. Reliability and operations

- **Reconciler loop** (every 5–15s): compare MediaMTX live paths (via its API
  on the private network with auth), active sessions in Postgres, worker
  leases/heartbeats, and origin playlists. Fix missing sessions, end stale ones
  after timeout, re-enqueue failed jobs from outbox/DB, clean orphan attempt
  directories. Reconciler must be safe to run concurrently on multiple API
  instances (compare-and-set / advisory locks). The current implementation
  refreshes its Redis lease during long ticks and paginates MediaMTX path
  listings (1000 per page, capped at 100 pages).
- **Idempotency:** every webhook, job, and state transition has an ID and is
  safe to retry; use compare-and-set transitions, not read-modify-write.
- **Outbox:** side effects from DB changes go through the `outbox` table and a
  dispatcher with retries and dead-lettering; never assume "commit then publish"
  succeeded. Claim due rows atomically (`FOR UPDATE SKIP LOCKED`), schedule
  transient retries via `next_attempt_at`, and stop claiming permanently failed
  or exhausted rows so they cannot cause head-of-line blocking. Keep jobs
  idempotent by session/attempt. Outbox lag and dead-letter counts are metrics
  and alerts.
- **Leases/fencing:** a worker owns a session only while its lease key is valid
  and renewed by heartbeat. Before spawning/restarting FFmpeg it verifies the
  fencing token so a stale worker cannot write to a new attempt. On lease
  acquire rejection, only terminal session/attempt errors ACK the stream entry;
  conflicts, bad credentials, and validation failures stay pending for retry.
  Before reporting a terminal session degradation the worker verifies the
  current lease owner/attempt/fence without extending its TTL, so a stale
  worker cannot overwrite newer lifecycle state. Reconciler reclaims expired
  leases and retries binding cleanup until complete.
- **FFmpeg attempt recovery:** supervisor restarts into a new attempt directory
  with backoff and max retries; worker updates the master atomically and
  records the attempt. Terminal preflight, probe, or encoder failures report a
  bounded reason through the lease-checked status endpoint and mark the session
  `degraded`; report failures still ACK and release normally, and shutdown/
  session-end/lease-loss aborts never report. Input timeouts ensure FFmpeg exits
  when the publisher vanishes instead of hanging.
- **Backpressure:** bounded queues; worker refuses new sessions when saturated
  (retry with delay / DLQ after max retries); never grow unbounded memory for
  jobs. The API trims `stream:jobs` with approximate `MAXLEN ~ 100000`
  retention.
- **Graceful shutdown:** API stops accepting HTTP connections, drains
  in-flight requests, stops reconciler/outbox/retention loops, and closes
  Redis/Postgres;
  origin stops accepting connections, drains in-flight responses, and closes
  Redis; worker stops claiming jobs, aborts the active job with reason
  `shutdown` (leaving its stream entry pending for reclaim), stops FFmpeg via
  the process group, waits for the sweeper tick, releases its lease, and closes
  both Redis clients. All three paths are idempotent, run every cleanup step
  even when one fails (logging only error names), set exit code 1 on cleanup
  failure, force-exit after a 20s shutdown deadline, and force-exit immediately
  on a second signal. Ingest keeps streams until encoders reconnect elsewhere.
  VOD upload/finalization is not implemented yet.
- **Cleanup:** the API retention scheduler deletes processed webhook events
  and terminal outbox rows past their configured windows in bounded
  skip-locked batches; the worker sweeper removes old attempts/segments beyond
  the retention margin, expired sessions after a delay, and orphan FFmpeg
  processes on worker restart. Cleanup must be idempotent.
- **Runbooks to write:** stream stuck in `ingesting`; worker crash-loop; FFmpeg
  restart loop; disk > 80%; origin down; stale master/playlist; CDN purge;
  Postgres/Redis down; key leaked/rotated; certificate expiry; VOD upload
  backlog.
- **Backups:** Postgres PITR (pgBackRest/WAL-G) + regular restore drills;
  object storage versioning/replication; configs in git; test restore, not
  just backup.

## 8. Security and abuse

- Stream keys: high entropy (URL-safe), hashed at rest, shown once,
  rotatable/revocable; rotation terminates active sessions. Ingest URLs use
  the key in the path (`/live/<key>`) because OBS/RTMP expects it; that means
  it can appear in MediaMTX/nginx access logs and `ffmpeg` argv. Redact paths
  and never log full FFmpeg command lines; use private internal read paths,
  restrict log access, and avoid putting keys in API URLs/browser history.
- Ingest auth via the HTTP hook; per-account stream limits, max
  bitrate/resolution/duration later; rate-limit auth failures. Use RTMPS or
  SRT (optionally passphrase-encrypted) when ingest is exposed publicly.
- Worker reads from MediaMTX are authenticated (`action=read`) and limited to
  the private network; do not allow arbitrary public RTSP/HLS reads.
- Playback auth: the API mints short-lived, session-bound HMAC tokens; the
  Bun origin exchanges them for `HttpOnly` session-path cookies and verifies
  them on every media request (with expiry refresh by re-calling the playback
  API). Keep tokens/cookies out of URLs, CDN cache keys, and logs; configure
  `Access-Control-Allow-Credentials` with non-wildcard origins and use
  `SameSite=None; Secure` when frontend and origin are cross-site. Origin
  segment responses are `private` under cookie auth so shared caches do not
  store gated media; if a CDN fronts the origin, configure equivalent
  signed-cookie validation there and account for private caching, or forward
  cookies to the origin without caching on the cookie.
- HTTP hardening: strict `Content-Length` and UTF-8 body parsing, 16 KiB API /
  4 KiB token-exchange body caps, baseline security headers on every API and
  origin response, and CORS allowlists restricted to bare HTTP(S) origins
  canonicalized to the URL origin.
- Network separation: ingest hostnames/ports separated from API and origin;
  MediaMTX control API/metrics on private ports with auth/firewall; Postgres/
  Redis on private Docker networks; origin reachable only by CDN/edge. Serve
  only `/hls`, methods GET/HEAD/OPTIONS, no autoindex/dotfiles.
- HMAC-verify hooks with timestamp/replay window; validate all inputs; never
  trust webhook payload paths without checking ownership. Event shipper signs
  after MediaMTX invokes it; keep shipper credentials scoped.
- Container hardening: Compose sets `no-new-privileges:true` on the app
  services plus Postgres/Redis, and the Redis healthcheck passes the password
  through `REDISCLI_AUTH` rather than argv. Keep non-root, read-only rootfs
  where possible, tmpfs, resource limits, pinned image tags, image scanning,
  lockfiles, and no secrets in images/git. Worker process
  isolation/cgroup limits matter because FFmpeg parses untrusted media.
- **Codec/FFmpeg licensing:** review GPL implications of x264 in distributed
  images and H.264/AAC patent licensing before public launch (hardware
  encoders or commercial licensing where needed).
- WAF/DDoS in front of the web/API; CDN protection for media; CSP/CORS/CORS
  credentials configured explicitly.
- Moderation later: report/takedown flow, blocklist, stream kill switch, chat
  filters.

## 9. Observability

- **Metrics:** ingest bitrate/fps/dropped frames/reconnects, MediaMTX path
  state, FFmpeg speed/fps/drop counters/attempt restarts, session state counts,
  queue depth/age/pending, outbox lag, lease renew failures/conflicts,
  segment write/cleanup latency, disk usage/evictions, origin request/error
  rates, CDN hit ratio (if available), API p50/p95/p99, 5xx rate, viewer
  count/startup time/rebuffer (from player telemetry), VOD upload backlog,
  Postgres/Redis health.
- **Logs:** JSON, structured, correlation IDs (`request_id`, `stream_id`,
  `session_id`, `attempt`, `event_id`); no keys/tokens/PII and no FFmpeg argv;
  log sampling for high-volume paths; retention policy. Redact MediaMTX/nginx
  access paths or restrict access logs.
- **Traces:** OpenTelemetry spans across API → queue → worker → origin; include
  session/stream IDs in attributes, not labels.
- **Alerts:** live session with no new segment for 10s; worker crash loop;
  FFmpeg restart loop; outbox lag; lease conflicts; queue age > threshold;
  disk > 80%; ingest node down; origin 5xx spike; DB/Redis down; VOD upload
  failure; certificate expiry; CDN error rate.
- **Synthetic canary:** run a tiny ffmpeg publisher and viewer probe through
  the full pipeline (auth → ingest → worker → origin → HLS fetch) in one
  region to catch failures before users do.

## 10. Testing and release gates

- Unit: state machine transitions, hook verification/dedupe/replay, playlist
  generation, token signing, key hashing/rotation, ladder selection/capping
  from ffprobe output.
- Integration: Compose/testcontainers with MediaMTX + worker + origin; publish
  synthetic ffmpeg stream; assert master/variant playlists (`FRAME-RATE`,
  accurate `CODECS`), ffprobe segments, rendition switch, no-audio/portrait
  inputs, auth allow/deny including `action=read`, CORS/cache headers.
- **FFmpeg command test in CI:** build the exact reference args from a
  synthetic probe result, run on a short lavfi source, and assert exit 0 +
  parses with ffprobe. This catches the "same audio stream reused across
  variants" style errors before runtime.
- Failure tests: kill -9 FFmpeg mid-stream (new attempt + player recovery),
  drop publisher, fill tmpfs disk, stop Redis, stop API/Postgres mid-stream,
  restart worker, expire a worker lease, kill MediaMTX; assert recovery and
  reconciliation.
- VOD tests: continuous segment upload during a stream, worker crash mid-upload,
  final manifest correctness; never test VOD by reading the evicted hot window.
- Soak: 2–6h synthetic stream; check A/V sync, RSS, disk, segment duration,
  playlist window, sweeper behavior.
- Load: N concurrent synthetic publishers, M viewers against origin/CDN; k6 for
  API; measure cores/GPU per stream with actual ladder.
- Player: Playwright in headless Chrome with hls.js (throttled network ABR,
  reconnect, background tab), plus manual Safari/iOS check for native HLS.
- Security: image scan, dependency audit, secret scan, permission checks,
  log-redaction checks, origin CORS/method/dotfile checks.

## 11. Build order (with files)

**Phase 1 — live source to browser**
Implemented:
- `media/Dockerfile` + `media/mediamtx.yml` + `media-dev`/`media-prod` Compose
  services: custom production image copies the pinned `bluenviron/mediamtx:1.23.0`
  binary into Alpine with `openssl`, `ca-certificates`, and `ship-event.sh`
  (BusyBox `wget`); RTMP/SRT ingest, built-in fMP4 HLS passthrough to a shared
  `/hls` volume, auth HTTP hook, signed `runOnAvailable`/`runOnUnavailable`/
  `runOnOffline` lifecycle hooks, internal API/metrics, no WebRTC.
- `server/`: Postgres schema/migrations + bootstrap channel/key persisted in
  Postgres, `POST /api/streams`, `GET /api/streams/:id`,
  `POST /api/streams/:id/viewers/heartbeat` (Redis presence/count),
  `GET /api/streams/:id/playback` (short-lived signed playback token),
  MediaMTX auth hook with Redis session
  mapping, signed/idempotent `POST /internal/hooks/ingest` with
  `webhook_events` dedupe, sanitized payloads, `last_event_at` ordering, and
  Redis binding ownership checks, per-node path reconciler with Redis lease,
  media-binding TTL refresh, reconnect grace (`ending_at`), and idle-publisher
  timeout, transactional
  outbox dispatcher (`transcode.start` -> `stream:jobs`), worker lease/fencing
  hooks + private routes, fake worker consumer, bounded Postgres retention
  cleanup, strict body/`Content-Length` parsing, CORS/security headers, bare
  origin validation, `/health` + `/ready`.
- `origin/`: Bun HLS origin serving `/hls/<sessionId>/<file>` from the shared
  volume via Redis lookup, CORS, HEAD, single byte ranges, private authenticated cache headers, a
  bounded LRU mapping cache for short Redis outages, and signed-token to HttpOnly
  session-cookie exchange plus per-request cookie verification.
- Verified end to end with synthetic `ffmpeg -f lavfi` publishers over RTMP
  and SRT in dev and prod profiles: auth hook, live transition, playlist and
  segment delivery, wrong-key/duplicate denial, and offline cleanup. Also
  smoke-tested outbox -> Redis Streams -> fake worker lease/heartbeat/release
  and stale-fence/conflict rejection against local Postgres/Redis.

Remaining Phase 1:
- `client/`: `/watch/[id]` Next.js page + `HlsPlayer` client component with
  `hls.js`, native fallback, muted autoplay, retry/error UI, stats overlay.
- Manual OBS acceptance pass. MediaMTX built-in HLS is Phase 1 only; Phase 2
  replaces playback with worker manifests (signed lifecycle hooks are already
  implemented, with the reconciler as the safety net).

**Phase 2 — transcode ladder and ABR**
- `worker/` package + Dockerfile: queue consumer + lease/fencing, ffprobe
  preflight, FFmpeg supervisor with attempt directories, `-progress` parser,
  graceful shutdown, resource limits, GPU profile.
- HLS ladder, atomic writes, worker-generated master playlist, session/attempt
  paths, segment sweeper.
- `origin/`: extend/replace the Phase 1 Bun origin with Caddy/nginx if needed
  for CDN/TLS features; keep it co-located with the worker on local NVMe,
  worker-generated manifests, immutable session/attempt caching, sweeper, and
  playback URL wiring through the API.
- Client quality selector; FFmpeg-command CI test; soak and failure tests.

**Phase 3 — lifecycle and persistence**
- Most pieces are implemented in Phases 1–2: Drizzle/Postgres schema +
  migrations, state machine, outbox/dispatcher, reconciler, signed/idempotent
  hooks with webhook dedupe, Redis Streams jobs + leases/fencing, Redis viewer
  presence/counts, and bounded Postgres retention cleanup. Remaining:
  client-side heartbeat wiring.

**Phase 4 — interactivity and low latency**
- LL-HLS via a packager/remux that supports it (MediaMTX/OvenMediaEngine or
  dedicated packager; not FFmpeg's HLS muxer) or WebRTC for sub-second; chat
  WebSocket + Redis Pub/Sub; continuous recordings/VOD upload to S3/R2/MinIO.
  Signed playback tokens + origin cookie verification are implemented on the
  backend; player token refresh/exchange wiring remains.

**Phase 5 — scale and production hardening**
- Split ingest nodes and media nodes (worker+origin pairs), CDN, GPU workers,
  PgBouncer/replica, Redis HA, monitoring dashboards/alerts, backups/restore
  drills, load tests, security scanning, and codec/FFmpeg license review
  before public distribution.

## 12. Things not to do

- No video bytes through Next.js or Elysia (except serving the tiny player
  page and API metadata).
- No segments/manifests in Postgres or Redis.
- No transcoding inside the API or ingest process.
- No WebRTC SFU as the default one-to-many path; HLS/LL-HLS is the default.
- No HEVC-only or AV1-only delivery; always ship H.264/AAC fallback.
- No per-viewer or per-segment DB writes.
- No Redis as the source of truth for stream lifecycle; no unbounded Redis
  memory policy on queue data. Do not assume logical DBs can have different
  eviction policies.
- No NFS/shared filesystem for the live hot path; co-locate worker and origin
  as a media node.
- No separate worker node writing to another node's origin disk.
- No using FFmpeg's HLS muxer as the LL-HLS packager or its master playlist as
  the production master.
- No ack-after-hours queue jobs without leases; no finalizing VOD from the
  evicted live window.
- No Kubernetes/microservices before single-node Compose + CDN is exhausted.
- No auth/moderation/recommendations before live playback works; keep the hooks
  in the design but do not build them first.

## 13. Scaling out and modifying the system

The system scales by adding copies of three things — ingest nodes, media
(worker+origin) nodes, and CDN capacity — and changes at a few explicit seams
instead of rewiring services. The same code paths work on one node and on a
multi-node cluster; only placement, node addresses, and config change.

### What scales, and on what signal

| Layer | Scaling unit | Signal | Mechanism |
|---|---|---|---|
| API | stateless container | p95/requests | Replicas behind a load balancer; no session state in process memory |
| Postgres | primary + pooler (replica later) | connections/QPS/read load | PgBouncer, read replica for catalog, no per-viewer/per-segment writes |
| Redis | queue/state instance | memory/lag | explicit TTLs; separate cache instance if needed; Sentinel/Cluster later |
| Ingest | MediaMTX node | publish bandwidth/stream count | Add nodes behind an L4 LB/anycast VIP; health checks; auth hook validates placement |
| Media | worker + origin pair with local NVMe | queue depth, CPU/GPU, disk, origin egress | Add media nodes; dispatcher places sessions on a node with capacity; CDN routes to that node |
| Delivery | CDN | viewer egress | CDN absorbs viewer traffic; multi-CDN only if needed |
| VOD | object storage | stored bytes/requests | S3/R2/MinIO lifecycle policies, independent of live nodes |

**Scale path:**

1. **One node** — everything in Compose. Enough for dev and a small private
   deployment; the media node and control plane happen to share a host.
2. **Split roles** — move MediaMTX to ingest node(s), worker+origin to media
   node(s), API/Postgres/Redis to a control node. Same images, different env
   and placement records.
3. **CDN + origin routing** — CDN in front; viewer traffic never reaches the
   API or a public origin.
4. **Horizontal media nodes** — add nodes as queue depth/capacity grows.
   Optionally add a GPU media-node pool selected by transcode profile.
5. **Multi-region** — only after one region is saturated: regional ingest/media
   nodes with GeoDNS/anycast, CDN regional edges, and a deliberate decision
   about replicated vs per-region control planes, chat, and VOD storage.

### Scheduling and origin routing (the multi-node details)

- **Node registry:** each ingest/media node heartbeats into Redis and/or a
  `media_nodes` table: `node_id`, role/capabilities (CPU cores, GPU, max
  streams), origin hostname, active sessions, disk free, last heartbeat.
- **Session placement:** the outbox dispatcher/scheduler picks a healthy media
  node with capacity for the profile; the transcode job carries
  `session_id`, `attempt`, `node_id`, and `profile_version`. A lease is fenced
  to that owner. If the node dies, lease expiry lets the reconciler place a new
  attempt on another node and update playback info.
- **CDN origin routing:** a single fixed origin hostname cannot pull a session
  from whichever media node owns it. Because playback info is resolved per
  session at watch time, return a node-specific CDN hostname or use CDN routing
  rules keyed by session/attempt path. For a small cluster, a thin origin
  gateway that maps session prefix → healthy media node is fine (CDN only hits
  it on cache misses). Origin stays private either way.

### How to change common things

| Change | Where it lives | What else is affected |
|---|---|---|
| Ladder/bitrates/presets/segment duration | Versioned transcode profile config in `worker/` (schema-validated at startup) | Worker tests; `profile_version` recorded on session; player reads manifest |
| Add/remove a rendition | Profile + manifest generator | `ffprobe`/args tests, player quality list comes from `hls.levels`; no API change |
| Switch codec/encoder (e.g. NVENC) | Profile `encoder` field + node capabilities/placement | Same fMP4/CMAF outputs; benchmark/quality tests; no player change for H.264/AAC |
| Add ingest protocol (e.g. WHIP) | MediaMTX config, auth hook action, ingest URL builder | Worker still reads RTSP/SRT from MediaMTX; control plane mostly unchanged |
| LL-HLS | Add a packager/remux seam after encode; manifest writer + origin rules | Player config/flags and latency tests; keep HLS fallback; still same fMP4 encode |
| WebRTC | Separate media path (WHIP + SFU) alongside HLS | Do not fork the HLS worker; only add a new delivery service when sub-second is required |
| Swap job queue (Redis Streams → NATS/SQS) | `Queue` port used by API dispatcher + worker (`enqueue`, `claim`, `lease`, `ack`, `nack`) | Outbox stays in Postgres; add contract tests for the adapter |
| Change VOD storage | `Storage` port in worker (`put`, `finalize`, `delete`) | Local MinIO vs R2/S3 config; live origin unaffected |
| Add auth/accounts | API middleware + `channels.owner_id`; keys are already channel-scoped | Hooks and media services stay unchanged; key UI uses rotate/revoke endpoints |
| Add playback auth | API mints signed cookies/tokens; CDN validates | Player token refresh; origin still serves static files with CORS rules |
| Change DB/query layer | Repository modules + migrations; keep state machine pure | Domain tests; expand/contract migrations; no media changes |
| Redesign player/UI | Typed `PlaybackInfo` contract + isolated `useHlsPlayer` hook | Media pipeline unchanged; `hls.js` stays behind one component boundary |
| Add chat/analytics | Separate endpoints/service via Redis pub/sub; analytics ingest endpoint | Never touches media path; viewer presence uses Redis TTL buckets |

### Suggested module seams in code

```
server/src/
  channels/      channel + stream key domain, hashing/rotation
  streams/       stream metadata, sessions, state machine (pure transitions)
  playback/      playback info resolution (offline/live URL, token/config hints)
  hooks/         signed hook verification, dedupe, event handling
  outbox/        outbox writer + dispatcher
  queue/         Queue port + Redis Streams adapter
  reconciler/    periodic drift repair, lease reclamation
  auth/          middleware (later), shared internal HMAC auth

worker/src/
  lease/         lease renew, fencing checks, graceful release
  probe/         ffprobe preflight and capability normalization
  ladder/        pure selectLadder(probe, profile)
  ffmpeg/        pure buildFfmpegArgs(...), process-group supervisor
  playlist/      worker-generated master playlist, atomic writes
  uploader/      continuous VOD segment upload (Storage port)
  reaper/        segment/attempt/session cleanup, disk watermark

client/
  app/watch/[id]/           page + playback status
  components/player/        one HLS boundary (hls.js + native fallback)
  lib/api/                  typed API client
```

Add a shared contract package only when client/server/worker types start
drifting; do not build a framework up front.

### Rules that keep the codebase easy to modify

- **Pure logic first:** `selectLadder(probe, profile)`,
  `buildFfmpegArgs(source, profile, paths)`, `buildMasterPlaylist(...)`,
  `nextState(current, event)` are plain functions with unit tests. Route
  handlers and process code stay thin.
- **Ports/adapters only around volatile choices:** queue, object storage,
  packager, auth provider, clock/IDs. Do not abstract basic CRUD or invent a
  plugin system for everything.
- **Version the config and contracts:** transcode profile version in job and
  session records; event payload versions; API request/response schemas in
  Elysia/TypeBox; migrations expand/contract.
- **Validate config at startup:** profile schema, required env, paths, disk
  threshold. Fail fast instead of half-working in production.
- **Test each seam in CI:** real FFmpeg command test, state machine, playlist
  parser, queue/storage adapter contract tests, synthetic end-to-end publish →
  transcode → playback, failure injection (FFmpeg kill, lease expiry, Redis/API
  outage).
- **Observability before optimizations:** session/attempt/request IDs in logs
  and traces; metrics for queue age, restart loops, disk, rebuffer; synthetic
  canary so changes are measurable.
- **Keep deployables few:** stateless API, one worker/origin image per media
  node, one ingest image. Split a service when a failure or scaling axis
  actually demands it, not before. Kubernetes comes after Compose + CDN + a
  node registry are genuinely the bottleneck.

### Pitfalls to avoid while scaling

- CDN configured with one fixed origin while sessions live on many media
  nodes; route per-session or use a thin origin gateway.
- Holding state in API process memory or a local file; use Postgres/Redis and
  node-local disk only for the media node's segments.
- Per-viewer/per-segment DB writes; Redis pub/sub used as a durable queue;
  Redis logical DBs treated as independent eviction policies.
- NFS between worker and origin, or one shared disk across media nodes.
- Hardcoding the ladder/FFmpeg argv across files instead of one validated
  profile + pure arg builder.
- Adding Kubernetes/microservices before measuring single-node and simple
  multi-node limits.

## 14. Quality, latency, and compression

The current baseline is chosen for compatibility, operability, and cost — not
for maximum compression or minimum latency. That is the right default until
Phase 2 works, then improvements should be driven by measurements on real
content and hardware.

### Where the latency comes from (2s HLS baseline)

| Stage | Typical contribution | Lever |
|---|---|---|
| OBS capture/encode | 0.1–0.5s + wait for keyframe/GOP (up to 2s) | encoder/keyframe settings, low-latency tier with 1s GOP |
| Ingest/network | 0.1–0.5s RTMP; SRT buffer depends on RTT/loss | SRT with tuned latency, good network path |
| Probe/FFmpeg startup | ~0.2–1s until first IDR/segment | preflight `ffprobe`, warm worker, source GOP alignment |
| Segment/playlist wait | segment duration (2s) | 1s segments or LL-HLS partial segments |
| Player live-edge buffer | 2–3 segments (4–6s) + decode buffer | `liveSyncDurationCount` 1–2, drift/rate correction |
| CDN cache miss | one origin round trip | CDN edge caching, origin locality |

Total glass-to-glass is roughly **8–12s** with 2s segments and a 2–3 segment
buffer. Tuned classic HLS (1s segments, 1–2 segment buffer) lands around
**4–7s**; LL-HLS **2–5s**; WebRTC **0.3–1s**. Each step trades compression
efficiency, request volume, operational complexity, and device support.

### Compression and encoder quality

- **Stay on H.264 High 8-bit 4:2:0 + AAC-LC for the baseline.** It is the only
  combination that plays everywhere. Do not ship HEVC-only or AV1-only.
- **Preset/encoder choice is a real quality lever.** `veryfast` is the
  CPU-conscious default; `faster`/`medium` (or hardware NVENC `p4`/`p6`/`p7`
  on modern cards) can give meaningfully better compression at the same
  quality. Benchmark on the actual CPU/GPU, content, and target bitrates.
- **CBR-like vs capped CRF/VBV.** Fixed bitrates are predictable for ABR/CDN;
  capped quality mode (`-crf N -maxrate ... -bufsize ...`, no fixed `-b:v`)
  can look better on easy content and still cap spikes. Compare on real clips
  before choosing; keep `AVERAGE-BANDWIDTH` accurate either way.
- **Closed GOP + forced IDR** at segment boundaries keeps ABR switching clean:
  e.g. `-forced-idr 1` with `-x264-params open-gop=0:scenecut=0` (verify with
  your FFmpeg build and CI command test). Keep 2s IDR alignment across all
  renditions. Do not use `-tune zerolatency` for normal HLS; B-frames/lookahead
  buy quality for ~0.1s of latency.
- **Ladder tuning:** 3–4 rungs is usually enough; each extra rung costs
  encode CPU and makes QA harder. The sample ladder is a starting point — 720p60
  at 3000k is marginal for high-motion games, 480p/360p may be generous or
  tight depending on content. Tune from measurements; never upscale; cap at
  source resolution/fps.
- **Optional top-rung passthrough:** if OBS already sends conforming H.264 High
  8-bit yuv420p + AAC-LC with a strict 2s closed GOP, copying the top rendition
  and transcoding only lower rungs saves roughly 25–40% of encode CPU and avoids
  double compression. Caveats: source quality is now the top rung, IDR
  timestamps must align with lower rungs, and malformed/odd sources must fall
  back to full transcode. Make it a profile option, not the default until
  verified.
- **Audio:** AAC-LC 128k stereo 48 kHz is the universal baseline; don't drop
  below ~96–128k for music/game audio. Opus is for WebRTC only. Single-pass
  `loudnorm` can pump or add startup delay; compare with limiter/simple gain or
  `dynaudnorm` on real speech/music. Target about -14 LUFS, true peak around
  -1.5 dBTP.
- **HEVC** saves roughly 30–40% bitrate and is strongest on Apple/Safari, but
  Chrome/Edge/Firefox support is hardware/OS-dependent and licensing/patent
  burdens remain. Only add as an optional fMP4 variant with H.264 fallback and
  capability selection after testing on target devices.
- **AV1** saves roughly 30–50% vs H.264 with SVT-AV1 or hardware AV1, but live
  encode cost and decode support are uneven (Safari/older mobile especially).
  Treat it as a later optional high-efficiency rung/VOD experiment, not the
  default live ladder.
- **HDR/10-bit/4:4:4** stay out of the baseline: tone-map HDR to SDR or reject;
  4:2:0 8-bit is required for broad browser/hardware decode. Screen/text
  content suffers from 4:2:0 chroma blur — give it more bitrate or an AV1 rung
  later rather than changing subsampling.
- **Per-title encoding** is worthwhile for VOD (compute a ladder from each
  title's complexity), not for live Phase 2. Live can vary the profile from the
  `ffprobe` result (resolution/fps/audio) and later a channel content tag.

**Measure, don't guess:** build a small quality lab with representative clips
(high-motion game, IRL/camera, screen/text, low light, music) and compute VMAF
(`libvmaf`) plus human review at target bitrates/presets. Track rebuffer ratio,
startup time, and ABR switches from player telemetry. Compression changes
should show up as VMAF/quality or CPU/bandwidth savings, not just vibes.

### Latency upgrade path

1. **Baseline HLS (Phase 2):** 2s fMP4 segments, `liveSyncDurationCount` 2–3.
   ~8–12s glass-to-glass. Most compatible and cheapest.
2. **Tuned HLS:** 1s segments and `liveSyncDurationCount` 1–2 with live-edge
   drift correction. ~4–7s; more playlist/segment requests and more keyframes
   (slight compression/bandwidth overhead).
3. **LL-HLS (Phase 4):** 1s segments with 0.2–0.5s partial segments, blocking
   playlist reload/preload hints, HTTP/2 or HTTP/3. Needs a packager that emits
   the LL-HLS tags (MediaMTX/OvenMediaEngine/dedicated packager), CDN support
   for forwarding `_HLS_*` query parameters/blocking requests to origin, and
   fast origin/TTFB. Player uses hls.js `lowLatencyMode` / native Safari LL-HLS.
   ~2–5s. Flipping `lowLatencyMode: true` against non-LL-HLS manifests does
   nothing useful.
4. **WebRTC (only if needed):** <1s for auctions, real-time interaction, or
   watch-party style experiences. Requires SFU/simulcast (or SVC), Opus, and
   separate TURN/SFU infrastructure; much harder to scale and operate than CDN
   HLS. Keep HLS as the default one-to-many path.

### Why we are not using WebRTC for playback

**Decision:** HLS now, LL-HLS for low latency, no WebRTC for default
one-to-many playback. WebRTC is the right tool when the requirement is
**sub-second interaction**, not merely "live". Twitch’s public engineering
docs describe the same default shape: RTMP/WebRTC ingest at the edge,
transcoding, HLS playback, and a CDN/backbone — not WebRTC as the standard
viewer transport.

Decide by latency target:

| If the requirement is... | Use |
|---|---|
| Watch a broadcast with normal chat; 6–12s delay is fine | HLS + CDN |
| Low-latency broadcast, ~2–5s | LL-HLS + CDN (preferred upgrade) |
| Sub-second playback, auctions, live betting, co-streaming, watch parties, two-way interaction | WebRTC SFU (+ HLS fallback) |
| Browser-based publishing without OBS/RTMP | WHIP ingest to MediaMTX/SFU; still deliver HLS to viewers unless they need sub-second |

**Why WebRTC is not automatically better for live streaming:**

- **Scale/cost:** HLS segments are static files cached by a CDN; one origin
  fetch serves millions of viewers. WebRTC has a per-viewer connection through
  an SFU and often TURN relay; CPU, bandwidth, and connection state grow with
  viewers. Scaling means a cluster of edge SFUs/cascading, not just a bigger
  CDN contract.
- **No CDN caching:** WebRTC media is real-time per-connection. You cannot put
  Cloudflare/Bunny/Fastly in front of it the way you can with HLS segments.
- **Network/ops:** UDP may be blocked on corporate/mobile networks, requiring
  TURN/TCP/TLS fallback. SFU/TURN clusters, ICE, certificates, and monitoring
  are a separate operational surface from the HLS origin.
- **Quality behavior:** WebRTC adapts in real time with congestion control and
  jitter buffers; it prioritizes staying low-latency over buffering through
  hiccups. One-to-many quality/ABR at scale requires simulcast/SVC layers;
  OBS publishing over RTMP/SRT doesn't give you browser simulcast for free —
  the server must transcode/produce layers, adding CPU/GPU cost.
- **Device/battery:** HLS uses platform hardware pipelines (especially
  Safari/iOS); WebRTC in browsers is heavier and behaves differently across
  devices/background tabs.
- **Codecs are separate:** HLS keeps H.264/AAC; WebRTC usually uses
  H.264/VP8/VP9/AV1 + Opus. Adding WebRTC does not remove the H.264 baseline;
  it adds another delivery path.

**If we do add WebRTC, do it as a hybrid tier:**

1. Keep HLS/LL-HLS as the default playback path and fallback. `playback`
   returns capabilities: `{ hlsUrl, webrtc? }`; player chooses WebRTC only when
   the stream/product allows it and connection succeeds; otherwise falls back
   to HLS.
2. Use a real SFU (e.g. LiveKit/mediasoup/Janus/Pion; OvenMediaEngine if we
   also want its LL-HLS/WebRTC origin) with simulcast layers and TURN
   (coturn) for restricted networks. MediaMTX's built-in WebRTC/WHEP is fine
   for dev/small audiences, but not the production scale-out answer.
3. Publish flow: OBS RTMP/SRT → ingest → transcode/package to simultaneous
   HLS ladder + SFU simulcast layers (or OBS WHIP for browser publishers).
   Auth via short-lived join tokens; same session/lifecycle control plane.
4. Test UDP-blocked networks, mobile Safari/Chrome, SFU node failure, TURN
   fallback, and viewer fanout load before making it the default.

So: choose WebRTC only if sub-second is a real requirement. Otherwise LL-HLS
is the better balance of latency, quality, CDN scale, and maintainability for
this platform.

### Bottom line

- **Broad compatibility + easy ops:** current baseline is the right starting
  point.
- **Better quality per bit:** tune presets/encoders, capped quality mode,
  closed GOP, top-rung passthrough, and optional HEVC/AV1 variants with H.264
  fallback — after measuring VMAF and real playback.
- **Lower latency:** LL-HLS is the sensible upgrade for 2–5s; WebRTC only if
  sub-second is a product requirement.
- There is no universal "best"; pick latency target, device support, and CDN
  budget, then tune against measurements.
