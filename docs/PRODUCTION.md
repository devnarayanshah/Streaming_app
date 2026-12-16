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
- Codec strings must be correct in the master playlist (`CODECS="avc1.640028,mp4a.40.2"`,
  etc.). Players use them for capability selection.

We do not build codecs. We use FFmpeg's `libx264` / `h264_nvenc` / `libx265` /
`libsvtav1` and the browser's decoders.

## 2. End-to-end flows

### Publish

1. Creator calls `POST /api/streams` (no auth yet; later behind a session).
   API creates a stream row and a stream key (store only a hash), and returns
   ingest URLs (`rtmp://.../live/<key>`, `srt://...?streamid=live/<key>`) plus
   a playback URL.
2. OBS connects to the ingest node. MediaMTX calls the API's HTTP auth hook
   with `action=publish`, `path`, `protocol`, IP, and credentials/key.
3. API validates the key, rejects duplicates for the same path, checks stream
   limits, and records the ingest node. MediaMTX accepts the publish.
4. MediaMTX runs its `runOnReady` hook (a tiny curl/event shipper) to POST a
   signed event to the API. The API stores the event ID (dedupe), creates a
   `stream_session` in `ingesting`, and enqueues a transcode job on Redis
   Streams.
5. A worker claims the job, starts a supervised FFmpeg process reading from
   the ingest node, and writes the HLS ladder to the origin path assigned to
   this session. It reports heartbeats and moves the session to `live` once
   the master playlist and at least one variant are playable.
6. On disconnect, MediaMTX fires `runOnNotReady` / `runOnUnpublish`. The API
   moves the session to `ending`, waits a short grace window for reconnects,
   then stops the worker, marks `offline`, and finalizes any recording.

### Playback

1. Viewer opens `/watch/<stream>`. Next.js calls the API for playback info.
2. API returns the HLS URL (plus a signed token/cookie later) and current
   status. Playback then goes straight to the CDN/origin — no API in the data
   path.
3. `hls.js` fetches `master.m3u8`, picks a rendition from bandwidth/resolution/
   codec, fetches segments, and runs ABR. Safari/iOS uses native HLS.
4. Player sends optional QoS/analytics heartbeats (startup time, rebuffer,
   rendition switches) to the API/analytics endpoint. Viewer presence is
   tracked separately in Redis.
5. Playback continues if the API/DB/Redis goes down; only token refresh or
   chat needs the control plane.

### End-of-stream and VOD

1. Grace window expires; worker is stopped and drained.
2. Live segment window is cleaned up after a retention delay (so in-flight
   viewers and CDN cache fills finish).
3. If recording is enabled, the session's segments/playlist are finalized to
   object storage (S3/R2/MinIO) under `recordings/<channel>/<session>/...`, a
   `recordings` row is created, and a thumbnail is generated.
4. Lifecycle policy handles retention. Never serve a VOD row before the object
   write is complete.

### Chat (later, but design it now)

- WebSocket gateway (can start in Elysia, split into its own service when
  connection count grows).
- Redis Pub/Sub (or Streams) fans messages across gateway nodes; clients only
  need pub/sub, no sticky sessions. History is written to Postgres
  (partitioned by channel/day; move to ScyllaDB/Cassandra only at Twitch
  scale). Rate limits per user/IP; slow consumers are dropped, never allowed
  to block the room.

### Viewer counts

- Client heartbeat (e.g., every 15–30s) with a viewer/session ID.
- Redis keys with TTL per stream; approximate count via cardinality structure
  (HyperLogLog or sliding sets) rather than a DB write per viewer. Display
  approximate counts; exact numbers are not worth a database load.

## 3. Component choices (what to use)

| Component | Choice | Why / notes |
|---|---|---|
| Web app | Next.js 16, React 19, Tailwind | Existing. Watch page is a client component. |
| Player | `hls.js` + native HLS fallback | Mature ABR, error recovery, worker support. Native on Safari/iOS. |
| API | Elysia.js on Bun | Existing. Keep it stateless; no video bytes through it. |
| Validation | Elysia TypeBox schemas | Request/response contracts at the edge. |
| DB | Postgres 17 | Existing. Durable control-plane state only. |
| DB access | Drizzle ORM + `drizzle-kit` migrations (or plain SQL) | Explicit schema, SQL control, runs as a deploy step not app startup. |
| Cache/queue/live state | Redis 7 | Existing. Redis Streams for jobs with consumer groups + XAUTOCLAIM. |
| Redis memory policy | `noeviction` for queue/presence; separate instance or logical DB with `volatile-lru` for cache | Never let Redis evict queued jobs. |
| Ingest | MediaMTX | Existing choice. RTMP/SRT/HLS/WebRTC, HTTP auth hook, hooks, Prometheus. Pin the image version. |
| Transcode | FFmpeg workers in `worker/` (TypeScript/Bun to start) | `libx264` CPU first; `h264_nvenc` GPU when benchmarked. Supervisor per session, process groups, retries, `-progress pipe:1` metrics. |
| Queue consumer | Redis Streams consumer group in worker | One consumer per worker; ack after job completion; pending-entry reclaim on crash; DLQ stream after max retries. |
| Origin | Caddy (simpler config/TLS) or nginx (battle-tested) | Static HLS only. CORS, cache headers, no autoindex, internal network. |
| CDN | Cloudflare / Bunny / CloudFront / Fastly | Pick at launch; keep origin vendor-neutral. Signed cookies/URLs for private streams. |
| Object storage | S3-compatible: Cloudflare R2 / S3 / MinIO (local) | VOD, recordings, thumbnails. Not in the live hot path. |
| Hot storage | Local NVMe on origin | Live segments/playlists. Bounded retention window. |
| Realtime | Elysia WebSocket ↔ Redis Pub/Sub | Split to own service when connections grow. |
| Metrics | Prometheus + Grafana | MediaMTX metrics, FFmpeg progress, API/worker, nginx, node/cAdvisor. |
| Logs | Structured JSON → Loki or similar | `stream_id`, `session_id`, `request_id`; redact keys/tokens. |
| Traces | OpenTelemetry → Tempo/Jaeger | API, worker, queue spans. |
| Errors | Sentry or equivalent | Frontend + backend. |
| CI/CD | Existing GitHub Actions | Add integration/soak tests and image publishing when a deploy target exists. |
| Deploy | Docker Compose on one node → role-split nodes with Compose/systemd or Nomad; Kubernetes later | Do not start with Kubernetes. |
| Secrets | Docker secrets / SOPS / cloud secret manager | Not in git, not in images. |
| Image scanning | Trivy/Grype + SBOM | Add to CI before public deployment. |

## 4. Production topology

### Single node (first deploy)

One VM with NVMe and (optionally) a GPU, running Compose:

```
CDN ──(origin pull)──► Caddy/nginx :80/443 ── local NVMe /hls
                              ▲
OBS ─► MediaMTX :1935/8890 ──► FFmpeg workers ── writes /hls
                              │
                              └─ hooks ─► Elysia API ─► Postgres, Redis
Viewers ──► CDN ──► origin
```

TLS at Caddy or cloud LB; ingest ports exposed only as needed; API on
loopback or behind LB; Postgres/Redis on private container network; origin not
public (CDN pulls from it through an authenticated/firewalled path).

This is enough for a real small deployment; scaling out is splitting these
roles onto separate nodes, not rewriting them.

### Multi-node (scale-out)

```
                       ┌──────────── control plane ────────────┐
                       │  API x N (stateless, behind LB)       │
                       │  Postgres primary + replica + pooler  │
                       │  Redis (cache / queue / presence)     │
                       │  WebSocket x N ◄─ Redis pub/sub       │
                       └───────────────┬───────────────────────┘
                                       │ placement, hooks, jobs
             ┌─────────────────────────┼─────────────────────────┐
             ▼                         ▼                         ▼
      Ingest nodes (MediaMTX)    Worker nodes (CPU/GPU)      Origin nodes (NVMe)
      RTMP/SRT/WebRTC            FFmpeg per stream           nginx/Caddy, /hls
      x N, health-checked        x N, queue-depth scaled     x N, per-session placement
             │                         │                         │
             └──── private network ────┴─────────────────────────┘
                                                               │
                                                          CDN edge ─► viewers
```

Key multi-node rules:

- **Ingest placement:** creators are routed to an ingest node (DNS/anycast or
  a placement table that returns the ingest host at stream creation). Publish
  auth validates the key and rejects collisions. On ingest node failure, the
  encoder reconnects and gets another node; the API moves the session.
- **Transcode workers:** consume jobs from Redis Streams, read from the
  assigned ingest node over the private network, and write to a specific
  origin node. Scale by queue depth; admission control when workers saturate.
- **Origin affinity:** live segments live on one origin's local NVMe. The
  playback URL points at that origin (through the CDN). Store
  `session → origin` in Postgres/Redis. If an origin dies, the session is
  restarted on another origin with a new session path and playback info is
  updated; players reload. Do not try to share local disk between workers and
  origins over NFS for the hot path.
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
  status        text not null,          -- ingesting | transcoding | live | degraded | ending | offline | errored
  ingest_node   text,
  origin_node   text,
  source        jsonb,                  -- codec, width, height, fps, bitrate
  renditions    jsonb,                  -- available variants
  error         text,
  viewer_peak   integer,
  started_at    timestamptz not null default now(),
  ended_at      timestamptz
);

create index stream_sessions_channel_started_idx
  on stream_sessions (channel_id, started_at desc);
create unique index stream_sessions_one_active_idx
  on stream_sessions (channel_id) where ended_at is null;

create table webhook_events (
  event_id     text primary key,
  type         text not null,
  payload      jsonb not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz
);

create table recordings (
  id           uuid primary key default gen_random_uuid(),
  session_id   uuid not null references stream_sessions(id),
  object_key   text not null,
  duration_s   integer,
  status       text not null,           -- recording | ready | failed
  created_at   timestamptz not null default now()
);
```

Rules: UTC timestamps; no segments/manifests/blobs in Postgres; keys hashed at
rest; migrations are explicit and forward-only (expand/contract).

### API contracts (initial)

```
POST /api/streams
  body: { "title": "..." }
  201:  { "streamId": "...", "streamKey": "...",   // key shown once
          "ingest": { "rtmp": "rtmp://host:1935/live/<key>",
                      "srt":  "srt://host:8890?streamid=live/<key>" },
          "playback": { "hls": "/hls/<session>/master.m3u8" } }

GET /api/streams/:id
  200:  { "id": "...", "status": "offline|live|degraded",
          "session": { "id": "...", "status": "live",
                       "renditions": [{ "name": "720p", "bitrate": 3100000 }] },
          "viewers": 42 }

GET /api/streams/:id/playback
  200:  { "url": "https://cdn.../hls/<session>/master.m3u8",
          "expiresAt": "..." }        // token/cookie added with playback auth

POST /internal/mediamtx/auth            // called by MediaMTX
  body: { user, password, token, ip, action, path, protocol, id, query }
  200 allow / 401 deny

POST /internal/hooks/ingest             // signed, idempotent (event_id)
  body: { eventId, type: "ready"|"not_ready"|"unpublish", path, at, ... }
  202:  { "ok": true }
```

Auth hook and hook endpoints live on the private network and require a shared
secret/HMAC; never expose them publicly.

## 6. Scaling and capacity

Numbers to plan with (replace with measured values on real hardware):

| Resource | Rough number | Implication |
|---|---|---|
| One 1080p60 4-rendition ladder | ~11 Mbps produced total, ~2–3 Mbps average per viewer | Viewer egress is the CDN's job |
| 1 Gbps of origin/CDN egress | ~300–500 viewers at 2–3 Mbps | A handful of viewers fills a small VPS link; CDN mandatory |
| CPU transcode | ~4–6 cores per 1080p ladder (`libx264 veryfast`, benchmark it) | 16 cores ≈ 3–4 streams with headroom |
| GPU transcode | 10–20+ streams per modern datacenter GPU (check NVENC session limits) | Use when CPU cost or density justifies it |
| Live hot storage | ~80 MB per stream for a 60s window of all renditions | 100 streams ≈ 8 GB NVMe; watch disk I/O and watermarks |
| VOD storage | ~5 GB/hour per stream for all renditions | Object storage, lifecycle policies |
| HTTP requests | HLS: ~1 playlist + 1 segment request per viewer every 2s; LL-HLS multiplies this | Origin serves only cache misses; CDN absorbs the rest |
| Control-plane DB | Catalog/status only, well under 100 QPS at this stage | Do not write per viewer or per segment |
| Latency budget | HLS ≈ 8–12s glass-to-glass with 3-segment buffer; LL-HLS ≈ 2–4s; WebRTC <1s | Decide the product target before picking segmentation |

Scaling triggers: worker CPU/GPU > 70% or queue age > 5s → add workers; origin
egress/disk > 70% → add origin or CDN capacity; API p95 > 200ms or DB
connections near max → scale API/PgBouncer; Redis memory > 70% → separate or
scale Redis.

Admission control: cap concurrent streams per worker node and per account
(later); when saturated, drop lower renditions before killing streams; reject
new publishes with a clear error rather than degrading everyone.

## 7. Reliability and operations

- **Reconciler loop** (every 5–15s): compare MediaMTX live paths, active
  sessions in Postgres, worker heartbeats, and origin playlists. Fix missing
  sessions, end stale ones after timeout, re-enqueue failed jobs.
- **Idempotency:** every webhook, job, and state transition has an ID and is
  safe to retry; use compare-and-set transitions, not read-modify-write.
- **Outbox:** side effects from DB changes go through an outbox or are
  retryable; never assume "commit then publish" succeeded.
- **Backpressure:** bounded queues; worker rejects/acks-with-delay; never
  grow unbounded memory for jobs.
- **Graceful shutdown:** API drains HTTP; worker stops claiming and finishes or
  cleanly kills/restarts FFmpeg; origin drains; ingest keeps streams until
  encoders reconnect elsewhere.
- **Runbooks to write:** stream stuck in `ingesting`; worker crash-loop; FFmpeg
  restart loop; disk > 80%; origin down; CDN purge; Postgres/Redis down; key
  rotation; certificate expiry.
- **Backups:** Postgres PITR (pgBackRest/WAL-G) + regular restore drills;
  object storage versioning/replication; configs in git; test restore, not
  just backup.

## 8. Security and abuse

- Stream keys: high entropy, hashed at rest, shown once, rotatable/revocable;
  rotation terminates active sessions. Redact keys from logs and nginx/MediaMTX
  access logs; prefer headers/query tokens over path-embedded secrets or strip
  logs at the edge.
- Ingest auth via the HTTP hook; per-account stream limits, max
  bitrate/resolution/duration later; rate-limit auth failures.
- Playback auth later: short-lived signed URLs/cookies validated by the CDN,
  with refresh/grace; keep the token out of cache keys (CDN signed cookies or
  path-compatible token schemes).
- Network separation: ingest hostnames/ports separated from API and origin;
  MediaMTX control API and metrics on private ports; Postgres/Redis on private
  Docker networks; origin reachable only by CDN/edge.
- HMAC-verify hooks and reject replay; validate all inputs; never trust
  webhook payload paths without checking ownership.
- Container hardening (already partly in place): non-root, read-only root
  where possible, `no-new-privileges`, tmpfs, resource limits; pin image tags;
  scan images; keep lockfiles; no secrets in images/git.
- WAF/DDoS in front of the web/API; CDN protection for media; CSP/CORS/CORS
  credentials configured explicitly.
- Moderation later: report/takedown flow, blocklist, stream kill switch, chat
  filters.

## 9. Observability

- **Metrics:** ingest bitrate/fps/dropped frames/reconnects, MediaMTX path
  state, FFmpeg speed/fps/drop counters/restarts, session state counts, queue
  depth/age/pending, segment write latency, disk usage/evictions, origin
  request/error rates, CDN hit ratio (if available), API p50/p95/p99, 5xx rate,
  viewer count/startup time/rebuffer (from player telemetry), Postgres/Redis
  health.
- **Logs:** JSON, structured, correlation IDs (`request_id`, `stream_id`,
  `session_id`, `event_id`); no keys/tokens/PII; log sampling for high-volume
  paths; retention policy.
- **Traces:** OpenTelemetry spans across API → queue → worker → origin; include
  session/stream IDs in attributes, not labels.
- **Alerts:** live session with no new segment for 10s; worker crash loop;
  queue age > threshold; disk > 80%; ingest node down; origin 5xx spike; DB/Redis
  down; certificate expiry; CDN error rate.
- **Synthetic canary:** run a tiny ffmpeg publisher and viewer probe in one
  region to catch pipeline failures before users do.

## 10. Testing and release gates

- Unit: state machine transitions, hook verification/dedupe, playlist
  generation, token signing, key hashing/rotation.
- Integration: Compose/testcontainers with MediaMTX + worker + origin; publish
  synthetic ffmpeg stream; assert master/variant playlists, ffprobe segments,
  rendition switch, CORS headers.
- Failure tests: kill -9 FFmpeg, drop publisher, fill tmpfs disk, stop Redis,
  stop API mid-stream, restart worker; assert recovery and reconciliation.
- Soak: 2–6h synthetic stream; check A/V sync, RSS, disk, segment duration.
- Load: N concurrent synthetic publishers, M viewers against origin/CDN; k6 for
  API; measure cores/GPU per stream.
- Player: Playwright in headless Chrome with hls.js, plus manual Safari/iOS
  check for native HLS.
- Security: image scan, dependency audit, secret scan, permission checks.

## 11. Build order (with files)

**Phase 1 — live source to browser (do this next)**
- `media/mediamtx.yml` + `media` service in Compose (RTMP, SRT, HLS in dev,
  auth HTTP hook, hooks calling the API, metrics). Pin image version.
- `server/`: `POST /api/streams`, `GET /api/streams/:id`, MediaMTX auth hook,
  ingest hook endpoint, CORS, basic in-memory or Postgres storage.
- `client/`: `/watch/[id]` Next.js page + `HlsPlayer` client component with
  `hls.js`, native fallback, muted autoplay, retry/error UI, stats overlay.
- Test with OBS and synthetic `ffmpeg -f lavfi` publish.

**Phase 2 — transcode ladder and ABR**
- `worker/` package + Dockerfile: queue consumer, FFmpeg supervisor,
  `-progress` parser, graceful shutdown, resource limits, GPU profile.
- HLS ladder, atomic writes, master playlist, session paths.
- `origin/`: Caddy/nginx config, CORS, cache headers, internal-only; playback
  URL wired through the API.
- Client quality selector; soak and failure tests.

**Phase 3 — lifecycle and persistence**
- Drizzle/Postgres schema + migrations, state machine, outbox/reconciler,
  idempotent hooks, Redis Streams jobs, presence viewer counts.

**Phase 4 — interactivity and low latency**
- LL-HLS (MediaMTX/OvenMediaEngine) or WebRTC for sub-second; chat WebSocket +
  Redis Pub/Sub; signed playback tokens; recordings/VOD to S3/R2/MinIO.

**Phase 5 — scale and production hardening**
- Multi-node roles, CDN, GPU workers, PgBouncer/replica, Redis HA, monitoring
  dashboards/alerts, backups/restore drills, load tests, security scanning.

## 12. Things not to do

- No video bytes through Next.js or Elysia (except serving the tiny player
  page and API metadata).
- No segments/manifests in Postgres or Redis.
- No transcoding inside the API or ingest process.
- No WebRTC SFU as the default one-to-many path; HLS/LL-HLS is the default.
- No HEVC-only or AV1-only delivery; always ship H.264/AAC fallback.
- No per-viewer or per-segment DB writes.
- No Redis as the source of truth for stream lifecycle; no unbounded Redis
  memory policy on queue data.
- No NFS/shared filesystem for the live hot path; use origin affinity.
- No Kubernetes/microservices before single-node Compose + CDN is exhausted.
- No auth/moderation/recommendations before live playback works; keep the hooks
  in the design but do not build them first.
