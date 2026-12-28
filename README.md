# Streaming App

A self-hosted live streaming platform (Twitch/YouTube shape). The control
plane, ingest, session-scoped HLS playback, and the Phase 2 FFmpeg transcoder
worker are in place; the watch page is next.

The app is:

- **`client/`** — Next.js 16 web app and player (App Router, Turbopack, Tailwind CSS 4)
- **`server/`** — Elysia.js API on Bun (control plane: streams, lifecycle, auth hook, signed lifecycle hooks, reconciler, playback info, worker leases)
- **`media/`** — MediaMTX config + custom image for RTMP/SRT ingest, built-in fMP4 HLS passthrough, and signed lifecycle event shipping
- **`worker/`** — Bun FFmpeg worker: consumes `stream:jobs`, probes sources, builds the H.264/AAC ladder, publishes the master playlist/output binding, and sweeps old HLS output
- **`origin/`** — Bun HLS origin resolving `/hls/<sessionId>/...` through Redis and serving files from the shared HLS volume
- **Postgres 17** — durable state
- **Redis 7** — session-to-media mappings, outbox/transcode stream, worker leases/fencing, output bindings, and viewer presence

Next.js and Elysia stay out of the media path — they do not ingest, transcode, or serve
video segments.

Start with [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the system design,
[docs/PRODUCTION.md](docs/PRODUCTION.md) for the end-to-end production build
plan (codecs included), and [docs/LIVE-PIPELINE.md](docs/LIVE-PIPELINE.md) for
the codec/FFmpeg/HLS details.

Everything runs in Docker Compose. The `dev` profile gives you hot reload,
healthchecks, and a small image that installs dependencies into a volume. The
`prod` profile builds hardened standalone images. The two use separate host
ports, so you can run either one — or both at once.

> **Status:** Phase 1 media ingest/playback, signed lifecycle hooks with
> webhook dedupe, and the Phase 2 FFmpeg worker (lease/fencing, preflight, HLS
> ladder, output binding, sweeper) are implemented and tested, including
> real-FFmpeg integration tests. The
> frontend is still the Create Next App screen; the Next.js watch page with
> `hls.js` is next. See [Roadmap](#roadmap) and
> [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Contents

- [Quick start](#quick-start)
- [Services and ports](#services-and-ports)
- [Environment variables](#environment-variables)
- [Project structure](#project-structure)
- [Development workflow](#development-workflow)
- [API](#api)
- [Database and Redis](#database-and-redis)
- [How the dev images work](#how-the-dev-images-work)
- [Troubleshooting](#troubleshooting)
- [Streaming architecture](#streaming-architecture)
- [CI/CD](#cicd)
- [Roadmap](#roadmap)
- [Production](#production)

---

## Quick start

### Prerequisites

- Docker Engine with Compose v2
- `openssl` (to generate secrets)
- Optional: Bun, if you want to run a service outside Docker

### 1. Configure the environment

```bash
cp .env.example .env
```

Generate six secrets and put them in `.env`:

```bash
openssl rand -hex 32   # POSTGRES_PASSWORD
openssl rand -hex 32   # REDIS_PASSWORD
openssl rand -hex 32   # MEDIA_HOOK_SECRET
openssl rand -hex 32   # MEDIA_EVENT_SECRET
openssl rand -hex 32   # WORKER_HOOK_SECRET
openssl rand -hex 32   # PLAYBACK_TOKEN_SECRET
```

Set `UID` and `GID` to your host user so bind-mounted files stay editable:

```bash
id -u   # UID
id -g   # GID
```

`NEXT_PUBLIC_API_URL` defaults to `http://localhost:8000`, which is correct for
local development.

### 2. Start an environment

```bash
make dev        # development stack, detached
make dev-fg     # development stack, foreground logs
make prod       # production stack, detached
make prod-fg    # production stack, foreground logs
```

`make dev` is shorthand for `docker compose --profile dev up -d --build`. The
first start installs `client/node_modules`, `server/node_modules`, and
`worker/node_modules` into volumes (about 10–30 seconds). Later starts reuse
them.

| Environment | Frontend | API | Origin | RTMP ingest | SRT ingest |
|---|---|---|---|---|---|
| dev | http://localhost:3000 | http://localhost:8000 | http://localhost:8080 | `rtmp://localhost:1935/live` | `srt://localhost:8890` |
| prod | http://localhost:3001 | http://localhost:8001 | http://localhost:8081 | `rtmp://localhost:1936/live` | `srt://localhost:8891` |

Dev and prod use different host ports, so `make dev` and `make prod` can run at
the same time. Postgres (`127.0.0.1:5432`) and Redis (`127.0.0.1:6379`) are
shared by both; each profile also has its own `media`/`worker`/`origin` set and
HLS volume (`hls_dev` / `hls_prod`). The worker has no host port.

### 3. Stop it

```bash
make stop          # stop the app containers, keep Postgres/Redis running
make dev-down      # stop just the dev profile
make prod-down     # stop just the prod profile
make down          # stop everything, keep data
make clean         # stop everything and delete volumes (DB + deps)
make validate      # shell syntax + Compose config (placeholder env if unset)
```

> The app services are behind Compose profiles, so a bare `docker compose up`
> only starts Postgres and Redis. Pass `--profile dev` or `--profile prod`
> (or use the `make` targets) for local work.

---

## Services and ports

| Service | Image / build | Port (host) | Profile | Notes |
|---|---|---|---|---|
| `frontend-dev` | `client/Dockerfile` → `development` | `127.0.0.1:3000` | `dev` | Turbopack HMR, bind-mounted source |
| `backend-dev` | `server/Dockerfile` → `development` | `127.0.0.1:8000` | `dev` | `bun --watch` |
| `media-dev` | `media/Dockerfile` → `production` | `127.0.0.1:1935` TCP (RTMP), `127.0.0.1:8890` UDP (SRT) | `dev` | MediaMTX 1.23 + signed event shipper; built-in HLS into `hls_dev`; API/metrics stay internal |
| `origin-dev` | `origin/Dockerfile` | `127.0.0.1:8080` | `dev` | Bun HLS origin, bind-mounted source, reads `hls_dev` |
| `worker-dev` | `worker/Dockerfile` → `development` | — | `dev` | Bun + FFmpeg, reads `hls_dev`/writes worker output, bind-mounted source |
| `postgres` | `postgres:17-alpine` | `127.0.0.1:5432` | all | Named volume `postgres_data` |
| `redis` | `redis:7-alpine` | `127.0.0.1:6379` | all | Password + AOF, volume `redis_data` |
| `frontend-prod` | `client/Dockerfile` → `production` | `127.0.0.1:3001` | `prod` | Next standalone |
| `backend-prod` | `server/Dockerfile` → `production` | `127.0.0.1:8001` | `prod` | Production deps only, scoped to `MEDIA_NODE_ID=media-prod` |
| `media-prod` | `media/Dockerfile` → `production` | `127.0.0.1:1936` TCP (RTMP), `127.0.0.1:8891` UDP (SRT) | `prod` | Read-only rootfs, MediaMTX 1.23 + signed event shipper, `hls_prod` |
| `origin-prod` | `origin/Dockerfile` | `127.0.0.1:8081` | `prod` | Read-only rootfs, `hls_prod` |
| `worker-prod` | `worker/Dockerfile` → `production` | — | `prod` | Read-only rootfs, FFmpeg included, writes `hls_prod` |

All host ports are bound to loopback only. Containers talk to each other over
the Compose networks (`app-network` for frontend/backend/media/worker, `data-network`
for Postgres/Redis/origin/worker). MediaMTX's RTSP (8554), API (9997), metrics (9998),
and HLS listener (8888) are never host-mapped; the origin is the only HLS
listener viewers use. Dev and prod use different host ports, so both profiles
can run side by side. App services and Postgres/Redis set
`no-new-privileges:true`; the Redis healthcheck passes the password through
`REDISCLI_AUTH` rather than the `redis-cli` command line.

The data network is deliberately **not** `internal: true`. Docker does not
publish ports for containers attached only to an internal network, which made
the Postgres/Redis host mappings silently disappear. Isolation still comes from
the loopback-only port bindings and from keeping the frontend off
`data-network`.

---

## Environment variables

All variables live in the root `.env` (Compose loads it automatically). See
[`.env.example`](.env.example).

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `POSTGRES_DB` | yes | — | Database name |
| `POSTGRES_USER` | yes | — | Database user |
| `POSTGRES_PASSWORD` | yes | — | Database password |
| `REDIS_PASSWORD` | yes | — | Redis `requirepass` value |
| `MEDIA_HOOK_SECRET` | yes | — | Shared secret appended to MediaMTX's auth-hook URL; the hook also requires a private-network peer |
| `MEDIA_EVENT_SECRET` | yes | — | Shared HMAC secret for signed MediaMTX lifecycle events (min 32 chars) |
| `MEDIA_EVENT_REPLAY_WINDOW_MS` | no | `60000` | Signed hook timestamp replay window (1000–300000 ms) |
| `MEDIA_EVENT_TIMEOUT_SECONDS` | no | `3` | MediaMTX shipper per-attempt `wget` timeout in seconds |
| `WORKER_HOOK_SECRET` | yes | — | Shared secret sent in `x-worker-secret` for internal worker lease/heartbeat/release routes |
| `PLAYBACK_TOKEN_SECRET` | yes | — | Shared HMAC secret for signed playback tokens (API mints, origin verifies; min 32 chars) |
| `PLAYBACK_TOKEN_TTL_MS` | no | `120000` | Playback token lifetime (10000–3600000 ms) |
| `PLAYBACK_COOKIE_SAMESITE` | no | `lax` | Origin playback-cookie `SameSite` (`lax`, `strict`, or `none`) |
| `PLAYBACK_COOKIE_SECURE` | no | `false` | Adds `Secure` to the playback cookie; required when `SameSite=none` |
| `NEXT_PUBLIC_API_URL` | no | `http://localhost:8000` | API URL used by the browser in dev |
| `PROD_NEXT_PUBLIC_API_URL` | no | `http://localhost:8001` | API URL baked into the prod frontend build |
| `DEV_FRONTEND_PORT` | no | `3000` | Host port for the dev frontend |
| `DEV_BACKEND_PORT` | no | `8000` | Host port for the dev API |
| `DEV_ORIGIN_PORT` | no | `8080` | Host port for the dev HLS origin |
| `DEV_MEDIA_RTMP_PORT` | no | `1935` | Host port for dev RTMP ingest |
| `DEV_MEDIA_SRT_PORT` | no | `8890` | Host port for dev SRT ingest (UDP) |
| `PROD_FRONTEND_PORT` | no | `3001` | Host port for the prod frontend |
| `PROD_BACKEND_PORT` | no | `8001` | Host port for the prod API |
| `PROD_ORIGIN_PORT` | no | `8081` | Host port for the prod HLS origin |
| `PROD_MEDIA_RTMP_PORT` | no | `1936` | Host port for prod RTMP ingest |
| `PROD_MEDIA_SRT_PORT` | no | `8891` | Host port for prod SRT ingest (UDP) |
| `POSTGRES_PORT` | no | `5432` | Host port for Postgres |
| `REDIS_PORT` | no | `6379` | Host port for Redis |
| `PUBLIC_INGEST_RTMP_URL` | no | `rtmp://localhost:1935` | Public dev RTMP base returned to creators |
| `PUBLIC_INGEST_SRT_URL` | no | `srt://localhost:8890` | Public dev SRT base returned to creators |
| `PUBLIC_HLS_BASE_URL` | no | `http://localhost:8080/hls` | Public dev HLS base; playback URLs append `/<sessionId>/master.m3u8` (worker) or `/index.m3u8` (Phase 1 fallback) |
| `PROD_PUBLIC_INGEST_RTMP_URL` | no | `rtmp://localhost:1936` | Public prod RTMP base |
| `PROD_PUBLIC_INGEST_SRT_URL` | no | `srt://localhost:8891` | Public prod SRT base |
| `PROD_PUBLIC_HLS_BASE_URL` | no | `http://localhost:8081/hls` | Public prod HLS base |
| `RECONCILER_INTERVAL_MS` | no | `2000` | Reconciler poll interval for both profiles |
| `RECONNECT_GRACE_MS` | no | `15000` | Time a live session waits in `ending` for an encoder reconnect before finalizing |
| `INGEST_IDLE_TIMEOUT_MS` | no | `30000` | Time a ready `live`/`degraded` session may go without a change in MediaMTX inbound bytes before the reconciler kicks the publisher and finalizes `ingest_idle` |
| `OUTBOX_POLL_INTERVAL_MS` | no | `1000` | Outbox dispatcher poll interval |
| `WORKER_LEASE_TTL_MS` | no | `15000` | Redis worker lease TTL refreshed by heartbeats |
| `WORKER_LEASE_GRACE_MS` | no | `30000` | Extra time the reconciler waits after a worker lease disappears before marking a live session `degraded` |
| `RUN_RETENTION_CLEANUP` | no | `true` | Enables the backend's bounded Postgres retention cleanup scheduler |
| `RETENTION_CLEANUP_INTERVAL_MS` | no | `3600000` | Delay between retention cleanup ticks (hourly by default) |
| `WEBHOOK_EVENT_RETENTION_MS` | no | `2592000000` | Delete processed `webhook_events` older than 30 days |
| `OUTBOX_RETENTION_MS` | no | `604800000` | Delete terminal (`published_at`/`failed_at`) `outbox` rows older than 7 days |
| `FFMPEG_PATH` / `FFPROBE_PATH` | no | `ffmpeg` / `ffprobe` | Worker binaries inside the container |
| `HLS_SEGMENT_DURATION_SECONDS` / `HLS_PLAYLIST_SIZE` / `HLS_RETENTION_SEGMENTS` | no | `2` / `30` / `10` | Worker segment length, live playlist window, and extra segments kept on disk |
| `SWEEPER_INTERVAL_MS` / `ATTEMPT_RETENTION_MS` / `SESSION_RETENTION_MS` / `TEMP_FILE_MAX_AGE_MS` | no | `15000` / `300000` / `1800000` / `600000` | Worker output cleanup schedule and retention windows |
| `MIN_FREE_DISK_BYTES` | no | `1073741824` | Worker disk watermark (1 GiB); triggers aggressive sweeps and gates new encoder runs |
| `ENCODER_MAX_RESTARTS` / `ENCODER_RESTART_BACKOFF_MS` / `ENCODER_RESTART_MAX_BACKOFF_MS` / `HEALTHY_RUN_MS` | no | `5` / `1000` / `15000` / `60000` | FFmpeg supervisor restart/backoff policy |
| `PROBE_TIMEOUT_MS` / `PROBE_ATTEMPTS` / `PLAYLIST_POLL_INTERVAL_MS` / `PROGRESS_LOG_INTERVAL_MS` | no | `10000` / `5` / `1000` / `10000` | Preflight and progress polling |
| `CONSUMER_BLOCK_MS` / `RECLAIM_MIN_IDLE_MS` / `OUTPUT_TTL_SECONDS` | no | `5000` / `60000` / `604800` | Stream consumer blocking/reclaim and `hls:output:<sessionId>` TTL (refreshed by the worker every third of the TTL while it holds the lease) |
| `CORS_ORIGINS` / `PROD_CORS_ORIGINS` | no | `http://localhost:3000` / `3001` | Origin allowlists for API + HLS origin |
| `UID` | no | `1000` | Host user id for dev bind mounts |
| `GID` | no | `1000` | Host group id for dev bind mounts |

If you change `PROD_BACKEND_PORT`, also set `PROD_NEXT_PUBLIC_API_URL` to the
matching URL before rebuilding the prod frontend.

Inside Compose, the backend also receives `DATABASE_URL`, `REDIS_URL`,
`PORT`, `HOST`, `MEDIA_API_URL` (`http://media-dev:9997` or
`http://media-prod:9997`), `MEDIA_NODE_ID` (`media-dev` / `media-prod`),
`MEDIA_EVENT_SECRET`, `MEDIA_EVENT_REPLAY_WINDOW_MS`, `RUN_RECONCILER=true`,
`RUN_OUTBOX_DISPATCHER=true`, `INGEST_IDLE_TIMEOUT_MS`, `WORKER_LEASE_TTL_MS`,
`WORKER_LEASE_GRACE_MS`, `RUN_RETENTION_CLEANUP`,
`RETENTION_CLEANUP_INTERVAL_MS`, `WEBHOOK_EVENT_RETENTION_MS`,
`OUTBOX_RETENTION_MS`, `PLAYBACK_TOKEN_SECRET`, and
`PLAYBACK_TOKEN_TTL_MS`. The media services receive
`MEDIA_EVENT_URL` (`http://backend-dev:8000/internal/hooks/ingest` or the prod
equivalent) and `MEDIA_EVENT_SECRET`. The origin receives
`REDIS_URL`, `HLS_ROOT=/hls`, `PLAYBACK_TOKEN_SECRET`,
`PLAYBACK_COOKIE_SAMESITE`, `PLAYBACK_COOKIE_SECURE`, and
`CORS_ORIGINS`. The worker receives `REDIS_URL`, `WORKER_API_URL`,
`WORKER_HOOK_SECRET`, `WORKER_ID` (`worker-dev` / `worker-prod`),
`HLS_ROOT=/hls`, `MEDIA_RTSP_BASE_URL` (`rtsp://media-dev:8554` or
`rtsp://media-prod:8554`), and the tuning variables from `x-worker-tuning`.
The frontend receives `INTERNAL_API_URL` for
container-to-container calls. Running a service outside Compose requires the
additional variables listed in `server/.env.example`, `origin/.env.example`,
and `worker/.env.example`.

> `NEXT_PUBLIC_*` variables are inlined at **build time**. Changing
> `NEXT_PUBLIC_API_URL` or `PROD_NEXT_PUBLIC_API_URL` requires rebuilding the
> frontend image.

---

## Project structure

```
Streaming_app/
├── docker-compose.yml          # dev + prod profiles, Postgres, Redis
├── Makefile                    # make dev / make prod shortcuts
├── .env.example                # copy to .env
├── docs/
│   ├── ARCHITECTURE.md         # system design, scaling, edge cases
│   ├── PRODUCTION.md           # codec policy, topology, contracts, build order
│   └── LIVE-PIPELINE.md        # codec/FFmpeg/HLS/player plan
├── client/                     # Next.js web app + player
│   ├── Dockerfile              # development / builder / production stages
│   ├── docker-entrypoint.dev.sh# installs deps into the dev volume
│   ├── app/                    # Next.js App Router
│   │   ├── layout.tsx
│   │   ├── page.tsx
│   │   └── globals.css
│   ├── next.config.ts          # standalone output, Turbopack, Tailwind
│   └── package.json
├── server/                     # Elysia.js control-plane API
│   ├── Dockerfile              # development / production stages
│   ├── docker-entrypoint.dev.sh# installs deps into the dev volume
│   ├── migrations/             # drizzle-kit SQL migrations
│   ├── src/
│   │   ├── index.ts            # bootstrap: config, DB, Redis, reconciler
│   │   ├── app.ts              # Elysia app + route mounts + CORS/errors
│   │   ├── config/             # Zod env parsing
│   │   ├── db/                 # Drizzle schema/client
│   │   ├── channels/           # channels, key hashing/rotation, ingest URLs
│   │   ├── streams/            # stream/session lifecycle + HTTP routes
│   │   ├── playback/           # playback URL resolution + HTTP routes
│   │   ├── ingest/             # MediaMTX auth hook, signed lifecycle events, per-node reconciler
│   │   ├── media/              # MediaMTX API client + Redis session store
│   │   ├── outbox/             # transcode.start payloads, dispatcher, Redis Stream publisher
│   │   ├── workers/            # worker lease/fencing store, hooks, private routes
│   │   ├── redis/              # ioredis client
│   │   ├── http/               # validation, errors, secret comparison, bounded body/private-peer helpers
│   │   ├── scripts/            # db:migrate, db:seed, fake-worker
│   │   └── system/             # /health, /ready
│   ├── test/                   # bun:test suites (separate from src)
│   └── package.json
├── media/
│   ├── Dockerfile              # MediaMTX 1.23 + openssl/wget + signed event shipper
│   ├── ship-event.sh           # generates event UUIDs, signs HMAC, POSTs lifecycle hooks
│   └── mediamtx.yml            # RTMP/SRT, auth hook, fMP4 HLS, ready/not_ready/unpublish hooks
├── origin/                     # Bun HLS origin (session-scoped paths + Redis lookup)
│   ├── src/                    # config, handler, hls validation, mapping cache, server
│   ├── test/                   # bun:test suites
│   ├── Dockerfile
│   └── package.json
└── worker/                     # FFmpeg transcoder worker (Phase 2)
    ├── Dockerfile              # development / production stages (Bun + FFmpeg)
    ├── docker-entrypoint.sh    # fixes /hls ownership, drops to bun
    ├── docker-entrypoint.dev.sh# installs deps into the dev volume, drops to bun
    ├── src/
    │   ├── index.ts            # lifecycle, config, Redis consumers, sweeper, shutdown
    │   ├── consumer.ts         # stream:jobs consumer group/pending reclaim
    │   ├── job-runner.ts       # lease, probe, ladder, supervisor call, cleanup
    │   ├── lease.ts            # worker API client + lease keeper/heartbeat
    │   ├── bindings.ts         # session/output key validation + Lua bindings
    │   ├── sweeper.ts          # retention, temp/orphan cleanup, disk watermark
    │   ├── config.ts           # Zod env parsing
    │   └── media/              # ffprobe, FFmpeg args/supervisor/progress, playlists, files
    ├── test/                   # bun:test suites (including real FFmpeg integration)
    └── package.json
```

---

## Development workflow

### Logs

```bash
docker compose --profile dev logs -f frontend-dev
docker compose --profile dev logs -f backend-dev
docker compose --profile dev logs -f worker-dev
```

### Shells

```bash
docker compose --profile dev exec frontend-dev sh
docker compose --profile dev exec backend-dev sh
docker compose --profile dev exec worker-dev sh
```

### Hot reload

- **Frontend:** source is bind-mounted at `/app`; Turbopack handles HMR.
- **Backend:** `bun run --watch src/index.ts` restarts on file changes.
- **Worker:** source is bind-mounted read-only at `/app`; `bun run --watch src/index.ts` restarts on changes.

### After changing `package.json` / `bun.lock`

None of the dev images bake dependencies in. Their entrypoints install them
into the `frontend_modules` / `backend_modules` / `worker_modules` volumes and
reinstall when `package.json` or `bun.lock` is newer than the last install.
Restart the service to trigger it:

```bash
docker compose --profile dev restart frontend-dev
docker compose --profile dev restart backend-dev
docker compose --profile dev restart worker-dev
```

### Rebuild after Dockerfile changes

```bash
make dev        # rebuilds the dev images
make prod       # rebuilds the prod images
```

### Run a service without Docker (optional)

```bash
cd client && bun install && bun run dev
cd server && bun install && bun run dev
cd origin && bun install && bun run dev
cd worker && bun install && bun run start
```

You will need Postgres/Redis running and `DATABASE_URL` / `REDIS_URL` (plus the
media/origin/worker variables in their `.env.example` files) exported. MediaMTX
runs from the built custom image so its path hooks can ship signed events:

```bash
docker build -t streamingapp-media ./media
docker run --rm --network host \
  -e MTX_AUTHHTTPADDRESS="http://127.0.0.1:8000/internal/mediamtx/auth?secret=<secret>" \
  -e MEDIA_EVENT_URL="http://127.0.0.1:8000/internal/hooks/ingest" \
  -e MEDIA_EVENT_SECRET="<event-secret>" \
  streamingapp-media
```

---

## API

The backend is an Elysia app on Bun. Validation uses Zod; errors use a
consistent JSON shape. The production server passes the 16 KiB body cap to
Bun as `maxRequestBodySize` in addition to the app-level body checks. Request
bodies are read with a strict `Content-Length` check (malformed values return
`400`, oversized declared or chunked bodies return `413`) and fatal UTF-8
decoding. The API and origin apply `x-content-type-options: nosniff`,
`x-frame-options: DENY`, and `referrer-policy: no-referrer` to success, error,
validation, preflight, and early-rejection responses. `CORS_ORIGINS` in both
services accepts only bare `http`/`https` origins with no path, query,
fragment, or embedded credentials; values are canonicalized to their URL
origin.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Liveness (`{"status":"ok"}`, no DB dependency) |
| `GET` | `/ready` | Readiness (checks Postgres) |
| `POST` | `/api/streams` | Create/update the bootstrap channel's stream; returns `streamId`, `channelId`, `title`, `watchPath`, `createdAt` |
| `GET` | `/api/streams/:id` | Stream status (`offline`, `live`, etc.), approximate `viewerCount` (`null` if presence lookup fails), active session, renditions |
| `GET` | `/api/streams/:id/playback` | `{"status":"offline"}` or a live session's `url` (worker `master.m3u8` when the output binding is active, otherwise `index.m3u8`), `expiresAt` ISO timestamp, and session-bound `token` |
| `POST` | `/api/streams/:id/viewers/heartbeat` | Body `{"viewerId":"<uuid>"}`; records a viewer heartbeat while the stream is live/degraded and returns `{"ok":true,"viewerCount":N}` |
| `POST` | `/internal/mediamtx/auth?secret=...` | MediaMTX auth hook (shared secret + private-network peer, publish key validation, private-IP rules) |
| `POST` | `/internal/hooks/ingest` | Signed lifecycle events from MediaMTX (`x-event-timestamp` + `x-event-signature`, idempotent by `eventId`) |
| `POST` | `/internal/workers/lease` | Acquire/renew an idempotent worker lease for a session/attempt; returns a fencing token |
| `POST` | `/internal/workers/heartbeat` | Renew a worker lease; stale fencing tokens return `409 lease_lost` |
| `POST` | `/internal/workers/release` | Release a worker lease; stale fencing tokens return `409 lease_lost` |
| `POST` | `/internal/workers/status` | Worker reports a terminal failure; fences the current lease owner and moves a live/degraded session to `degraded` with a bounded reason |

Worker routes require the `x-worker-secret` header (`WORKER_HOOK_SECRET`) and a
private-network peer (strict IPv4/IPv6 parsing covers loopback, RFC1918,
link-local, ULA, link-local IPv6, and IPv4-mapped forms); they are not meant to
be exposed publicly. The acquire
endpoint keys leases by `worker:lease:<sessionId>` with a monotonic
`worker:fence:<sessionId>` counter in Redis and updates a
`worker:lease-seen:<sessionId>` activity timestamp atomically in the same Lua
scripts. Acquire rejects missing/inactive sessions, attempt mismatches, and
conflicting workers; it re-checks session state after taking the Redis lease
and releases the lease before rejecting if finalization, key revocation, or an
attempt change committed concurrently. The lease TTL is
`WORKER_LEASE_TTL_MS`. The non-mutating status check verifies the exact
owner/attempt/fence without extending the TTL,
then conditionally updates `live|degraded -> degraded` with a bounded error code
(`preflight_rejected`, `probe_failed`, or `transcoder_failed`). The reconciler
also inspects each live session's lease and marks `live -> degraded` with
`worker_lease_expired` once a previously seen lease has been absent for
`WORKER_LEASE_TTL_MS + WORKER_LEASE_GRACE_MS`, or `worker_lease_missing` when
no lease was ever seen and the session has been live for
`WORKER_LEASE_GRACE_MS` since its last event/start. Already degraded sessions
and non-live states are left untouched, and a lease only counts when its
attempt matches the session attempt. Nothing in a lease response or
transcode payload reveals the stream key — workers resolve the internal ingest
path from `hls:session:<sessionId>` in Redis.

Signed ingest hooks require `x-event-timestamp` (Unix seconds) and
`x-event-signature` (hex HMAC-SHA256 over `<timestamp>.<raw body>` using
`MEDIA_EVENT_SECRET`) from a private peer. The signature is verified over the
exact raw body before the replay window (`MEDIA_EVENT_REPLAY_WINDOW_MS`);
duplicates and ignored valid events return `202 {"ok":true}`, bad or stale
signatures return `401` (`invalid_timestamp`, `invalid_signature`, or
`stale_timestamp`), malformed payloads/paths return `400`, oversized bodies
return `413`, and processing failures return `503`. Event IDs are generated by
`media/ship-event.sh` because MediaMTX hooks have none. `webhook_events.payload`
stores only sanitized metadata (`type`, `at`, `path_hash`, `channel_id`,
`session_id`, `outcome`) and never the raw path or stream key. The event
resolves the channel through the key hash, finds the active session, and
requires its Redis media binding to match the event path before changing
lifecycle state.

Viewer presence is approximate and never written to Postgres. The player sends
a UUID viewer ID to `POST /api/streams/:id/viewers/heartbeat` every 15 seconds
(TTL 30 seconds). Heartbeats are accepted only while the active session is
`live` or `degraded`; otherwise the endpoint returns `409 stream_not_live`
(`404 stream_not_found` for an unknown stream, `400 invalid_request` for
invalid input, `503 presence_unavailable` when Redis fails). Each heartbeat
runs an atomic Lua update on the Redis sorted set
`presence:viewers:<streamId>`: expired members are pruned, the viewer is
scored with its expiry timestamp, the set is capped at 100,000 viewers per
stream (evicting least-recently-seen entries), and the key TTL is 60 seconds.
`GET /api/streams/:id` returns the active count via `ZCOUNT` as `viewerCount`
(`0` while offline/ending, `null` if presence cannot be read); failure logs
contain only the stream ID and error name, never the viewer ID. Counts are
best-effort, can be spoofed by clients, and must not be used for
authorization.

Playback access is signed. `GET /api/streams/:id/playback` returns a
short-lived token (`v1.<payload>.<hmac>`, HMAC-SHA256 over the session UUID and
expiry using `PLAYBACK_TOKEN_SECRET`). The player exchanges it with the origin
at `POST /hls/<sessionId>/token` in a JSON body `{"token":"..."}`; the origin
verifies the signature, expiry, and session match, then sets an `HttpOnly`
cookie scoped to `Path=/hls/<sessionId>` (`SameSite` and `Secure` are
configurable). Every playlist/segment request requires a valid session cookie
or receives `403` with `no-store` before Redis or disk is touched; missing or
ended session mappings still return `404`. Tokens are never accepted in URLs
or logged. The token lifetime defaults to 120 seconds; after expiry the client
calls the playback API again and re-exchanges. Cross-origin players must send
credentials (`hls.js` `xhrSetup` with `withCredentials = true`, native
`crossOrigin="use-credentials"`); use `PLAYBACK_COOKIE_SAMESITE=none` with
`PLAYBACK_COOKIE_SECURE=true` when frontend and origin are cross-site. With a
CDN in front, forward the cookie without putting it in cache keys or logs (or
enforce equivalent signed-cookie validation at the CDN). Authenticated origin
segment responses use `private` cache headers (`max-age=300` for Phase 1,
`max-age=31536000, immutable` for worker output) while playlists and errors
stay `no-store`, so browsers may cache segments without shared caches storing
cookie-gated media. The origin also sends the baseline security headers on
every media, preflight, health, and error response.

The stream API is keyed to the seeded bootstrap channel for now; there is no
auth or channel/stream CRUD yet. Stream keys are created, rotated, or revoked
with the seed script (see below). Rotation prints the raw key once with the
RTMP/SRT URLs; revocation prints neither:

```bash
cd server && bun run db:seed -- --rotate
# stream key (shown once): sk_live_...
# RTMP: rtmp://localhost:1935/live/sk_live_...
# SRT:  srt://localhost:8890?streamid=publish:live/sk_live_...
cd server && bun run db:seed -- --revoke
# revokes the active key; no new key is issued
```

Rotation/revocation revokes the key and ends the channel's active session
(`offline`, `error=stream_key_revoked`) in one Postgres transaction. The seed
CLI then asks MediaMTX's control API (`MEDIA_API_URL`) to kick matching RTMP/SRT
publishers, deletes the session worker lease and Redis media/output bindings,
and clears progress state best-effort. If MediaMTX
or Redis is unreachable, the CLI prints a warning and exits non-zero; the
reconciler retries binding cleanup via `bindings_deleted_at` and its per-node
MediaMTX sweep kicks any path left unbound by the revoked session after
rechecking current channel/session/binding ownership. When MediaMTX runs in
Compose, run the seed command inside `backend-dev`/`backend-prod` (or point
both `REDIS_URL` and `MEDIA_API_URL` at the reachable services).

Example request flow:

```bash
curl http://localhost:8000/health
curl -X POST http://localhost:8000/api/streams \
  -H 'content-type: application/json' -d '{"title":"My stream"}'
curl http://localhost:8000/api/streams/<STREAM_ID>/playback
```

The live response includes a short-lived `token`. HLS requests need the
origin-issued cookie exchange (the cookie file holds a bearer token, so keep
it private and delete it when done):

```bash
PLAYBACK=$(curl -sS http://localhost:8000/api/streams/<STREAM_ID>/playback)
TOKEN=$(printf '%s' "$PLAYBACK" | jq -r .token)
SESSION_ID=$(printf '%s' "$PLAYBACK" | jq -r '.url' | awk -F/ '{print $(NF-1)}')
curl -sS -o /dev/null -c /tmp/hls-cookies \
  -H 'content-type: application/json' -H 'origin: http://localhost:3000' \
  -d "{\"token\":\"$TOKEN\"}" \
  "http://localhost:8080/hls/$SESSION_ID/token"
curl -i -b /tmp/hls-cookies "http://localhost:8080/hls/$SESSION_ID/index.m3u8"
rm -f /tmp/hls-cookies
```

The server reads `PORT` (default `8000`), `HOST` (default `0.0.0.0`), and the
env vars shown in `server/.env.example`. Publish validation enforces one active
session per channel, rejects bad/revoked keys (including a key revoked under
the channel lock before session creation) with 401, returns 409 for a duplicate
publisher, and binds `hls:session:<sessionId>` in Redis with a 7-day TTL. The
reconciler refreshes that TTL on every pass for active sessions with a valid
binding via a non-creating Redis `EXPIRE`, so streams longer than 7 days stay
addressable without racing cleanup into a resurrected key; refresh failures are
logged with only the session ID and error name. After
binding it re-checks that the session is still active; if a concurrent
revocation ended it, the binding is removed and the publish is rejected with
401. Rotating or revoking a key while a publisher is live ends that session
`offline` with `stream_key_revoked`, kicks its RTMP/SRT connection, deletes
the session worker lease, clears progress state best-effort, and removes the
media and output Redis bindings. The reconciler additionally sweeps MediaMTX
paths on its node that are not bound to an active session, rechecking current
channel/session/binding ownership before kicking, so a publish auth hook that
finished just after the revocation kick cannot leave an orphaned publisher
running. Ownership lookup failures skip the path and log only a bounded error
name; kick failures log only `{kicked, failed}` counts, never the path or key.
If a publisher reconnects while the channel's previous session is `ending`
within `RECONNECT_GRACE_MS`, the API locks the active session row `FOR UPDATE`
and refreshes `ending_at` only while it is still `ending` with the same
timestamp; a concurrent lifecycle event that resumes or finalizes the session
wins instead of leaving a stale `ending_at` on a `live`/`offline` row. A fresh
session is created only after the grace window expires.

The reconciler also tracks MediaMTX path `inboundBytes` (falling back to the
deprecated `bytesReceived`) for ready `live` and `degraded` sessions. It stores
`{bytes, advancedAt}` in Redis `ingest:progress:<sessionId>` with a 24h TTL
refreshed on each observation through an atomic Lua script; any byte-counter
change, including a reset to 0, updates `advancedAt`. If a known counter has
not changed for `INGEST_IDLE_TIMEOUT_MS`, the reconciler first kicks matching
MediaMTX RTMP/SRT publishers and only then finalizes the session `errored` with
`ingest_idle`. A kick exception or non-zero kick failure count keeps the
session active so the kick is retried on the next tick; missing byte counts or
progress-store read errors
never guess idle and are logged with bounded metadata only (session ID plus
error name/counts, never the media path or key). Binding cleanup removes the
progress key best-effort; a clear failure is logged without blocking
`bindings_deleted_at`, while a failed cleanup marker update keeps cleanup
pending for retry. The reconciler lists MediaMTX paths with paginated
`/v3/paths/list` calls (`page=0..`, 1000 per page, stopping at `pageCount` or a
short page and capped at 100 pages) on every tick, including ticks with no
active sessions; malformed responses fail with a generic
error that never echoes a path or key. If MediaMTX is unreachable while active
sessions exist, the tick fails so they are left untouched for retry; with no
active sessions it logs `failed to list MediaMTX paths` with only the error
name and returns after pending binding cleanup. While a tick is running, its Redis
compare-and-expire lease is refreshed every third of the lease TTL without
overlapping refreshes; a refresh error is retried, and a lost lease stops
refreshing and skips release so the next tick must reacquire it.

When a signed lifecycle event moves a session `ingesting -> live` (the
per-node reconciler remains the fallback for missed hooks), it inserts a
`transcode.start` outbox row in the same Postgres transaction; the event ID is
deduplicated in `webhook_events`. The outbox payload contains only IDs,
attempt, and ingest node — never the stream key.
An outbox dispatcher claims pending rows with `FOR UPDATE SKIP LOCKED` and
publishes them to the Redis Stream `stream:jobs`; delivery is at-least-once
and workers deduplicate via their session/attempt lease. Each publish applies
approximate `MAXLEN ~ 100000` retention so the stream stays bounded.
Transient publish or validation failures retry with exponential backoff (`1s`
base, `60s` cap, `10`
attempts); permanent `invalid_payload` failures and exhausted rows are
dead-lettered (`failed_at`) and skipped so they cannot block later jobs.
Resuming an `ending` session does not enqueue a second job.

A bounded retention cleanup scheduler runs in the backend (hourly by default,
disabled with `RUN_RETENTION_CLEANUP=false`). It deletes processed
`webhook_events` older than `WEBHOOK_EVENT_RETENTION_MS` (default 30 days) and
terminal `outbox` rows whose `published_at` or `failed_at` is older than
`OUTBOX_RETENTION_MS` (default 7 days). Each table is drained independently in
batches of 1,000 rows claimed with `FOR UPDATE SKIP LOCKED`, capped at 50
batches per table per tick; pending outbox rows and unprocessed webhook events
are never deleted. One table's failure logs only its step name and error name
without skipping the other table, and shutdown stops the scheduler and waits
for an in-flight tick.

A fake worker exercises the full contract locally:

```bash
# inside the backend dev container:
bun run worker:fake

# or from the repo root on the host with the server env exported:
cd server
bun run worker:fake
# optional: WORKER_API_URL=http://localhost:8000 WORKER_ID=fake-worker \
#   WORKER_LEASE_TTL_MS=15000 FAKE_WORK_MS=3000 bun run worker:fake
```

It consumes `stream:jobs` through consumer group `workers`, acquires a lease,
heartbeats while doing simulated work, checks the Redis ingest binding without
logging its value, releases the lease, and ACKs the stream entry.

The real worker (`worker/`, Compose `worker-dev` / `worker-prod`) consumes the
same stream and writes actual HLS:

- Resolves the internal `live/<streamKey>` path from `hls:session:<sessionId>`
  (never logged or persisted in payloads) and probes the RTSP source with
  `ffprobe` before encoding.
- Caps the ladder to the source resolution and frame rate (4 renditions max:
  1080p60, 720p60, 480p30, 360p30; H.264 High + AAC-LC, fMP4 segments), rejects
  audio-only sources, and synthesizes silent stereo audio for video-only ones.
- Writes each encoder run to `/hls/<sessionId>/<run>/<variant>/` and atomically
  publishes `/hls/<sessionId>/master.m3u8` referencing only ready variants.
  Variant playlists are validated strictly before publishing: every segment
  needs exactly one preceding `#EXTINF` with a comma and a positive finite
  duration, and `#EXT-X-TARGETDURATION` must be a positive decimal integer.
- Publishes `hls:output:<sessionId>` = `worker/<sessionId>/<run>` through a Lua
  CAS against the current lease owner/attempt/fence after a fresh heartbeat
  renewal; the origin serves worker paths only when that binding validates.
  While the worker holds the lease it refreshes the binding TTL every third of
  `OUTPUT_TTL_SECONDS` (including the previous run's binding while a restarted
  run has not published yet), aborting `lease_lost` if the CAS rejects the
  refresh. Transient failures and skipped lease renewals retry with short
  bounded backoff (`1s` base, doubling, capped at `30s` or the refresh
  interval); a successful refresh restores the normal cadence.
- Restarts failed FFmpeg processes in a new run directory with bounded
  exponential backoff, releases the lease and clears an owned output binding on
  permanent failure, and uses a periodic sweeper to remove expired segments,
  old runs, inactive session dirs, and stale temp files while enforcing
  `MIN_FREE_DISK_BYTES`. Terminal preflight, probe, and encoder failures report
  a bounded reason to `/internal/workers/status` before releasing the lease so
  the live session becomes `degraded`; shutdown, session-end, and lease-loss
  aborts never report, and a failed report still ACKs and releases normally.
- Leaves jobs pending rather than ACKing on `lease_conflict`, bad/missing
  worker credentials, or validation errors; only terminal session/attempt
  rejections are acknowledged. Aborts before creating a run when shutdown or
  an abort arrives during disk checks/setup. The default `WORKER_ID` is
  sanitized and clamped to the server's 128-character worker-id pattern.

---

## Database and Redis

Both services are also published on loopback (`127.0.0.1:5432` and
`127.0.0.1:6379`), so host tools can connect directly.

### Postgres

```bash
docker compose --profile dev exec postgres \
  sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

Schema lives in `server/src/db/schema.ts`, with Drizzle-generated SQL under
`server/migrations/`. Migrations are a deploy step, not run on app startup:

```bash
cd server
export DATABASE_URL=postgresql://elyia_user:<password>@localhost:5432/elyia
bun run db:migrate
bun run db:seed            # idempotent bootstrap channel + key
bun run db:seed -- --rotate  # rotate key, terminate publisher, print new key once
bun run db:seed -- --revoke  # revoke active key and terminate publisher
```

`db:seed --rotate/--revoke` uses `REDIS_URL` and `MEDIA_API_URL` to delete
playback bindings and kick the publisher through MediaMTX's control API. Run it
inside the backend container when those services are only on the Compose
network; a failed kick or binding cleanup exits non-zero and leaves binding
cleanup to the reconciler.

Tables so far: `channels`, `stream_keys` (SHA-256 hashes, no raw keys),
`streams`, `stream_sessions` (status, ingest/media node, error, timestamps,
plus `ending_at` for reconnect grace, `last_event_at` for stale-event
ordering, and `bindings_deleted_at` for binding cleanup retries), `outbox`
(atomically written `transcode.start` jobs, with `next_attempt_at` retry
scheduling and `failed_at` dead-letter marker), `webhook_events` (signed hook
dedupe/audit with sanitized payloads and no raw path/stream key), and
`recordings` for later phases. `webhook_events(processed_at)` is indexed for
retention cleanup, and the partial index
`stream_sessions_pending_cleanup_idx` on `(ingest_node, ended_at)` backs the
reconciler's pending binding-cleanup query for terminal sessions with
`bindings_deleted_at` null. Session status moves `ingesting -> live` via signed
lifecycle hooks or the per-node reconciler fallback, `live|degraded ->
degraded` via a lease-fenced
worker terminal-failure report, and `live|degraded -> ending -> live` resumes
within the grace window or is finalized `offline|errored` after it; the Redis
mapping is removed when a
session finalizes, and failures deleting the worker lease or media/output
bindings are retried on later reconcile passes (even with no active sessions or
MediaMTX down) until all deletions succeed. Cleanup deletes
`worker:lease:<sessionId>` before the bindings so a late worker publish/refresh
CAS cannot recreate them. The worker output binding `hls:output:<sessionId>`
is removed when the session has no active worker.

### Redis

```bash
docker compose --profile dev exec redis \
  sh -c 'redis-cli -a "$REDIS_PASSWORD" ping'
```

Live Redis state: `hls:session:<sessionId>` (internal ingest path, 7-day TTL
refreshed by the reconciler for active valid bindings),
`hls:output:<sessionId>` (`worker/<sessionId>/<run>` output binding, TTL
refreshed by the lease-owning worker every third of `OUTPUT_TTL_SECONDS`,
with short bounded retries on transient failures),
`ingest:progress:<sessionId>` (MediaMTX inbound byte counter and last
advancement timestamp for idle-publisher detection, 24h refreshed TTL),
`reconciler:stream-sessions:<mediaNodeId>` (compare-and-expire reconciler lock,
refreshed during long ticks), `stream:jobs` (transcode command stream consumed
by group `workers`, approximate `MAXLEN ~ 100000`),
`worker:lease:<sessionId>` / `worker:fence:<sessionId>` (worker ownership TTL
and monotonic fencing counter), and `worker:lease-seen:<sessionId>` (last
lease acquire/renew/release timestamp for reconciler crash detection, 1h TTL).

### Reset data

`down -v` removes the named volumes:

```bash
docker compose --profile dev down -v
```

This deletes the database, Redis data, `node_modules`, and `.next` cache.

---

## How the dev images work

The dev images are intentionally small. They ship the Bun runtime and an
entrypoint, **not** `node_modules`. On startup each entrypoint:

1. Checks whether dependencies are already installed.
2. Reinstalls into the mounted volume when it is empty or `package.json` /
   `bun.lock` is newer than the last install.
3. Starts the dev server (`next dev`, `bun run --watch`, or the worker's watch
   process).

Bun's download cache lives in the separate `frontend_bun_cache`,
`backend_bun_cache`, and `worker_bun_cache` volumes, so reinstalls do not
re-download packages after the first time. The frontend/backend volumes are
mode `0777` in the image so any `UID`/`GID` passed by Compose can write to
them. The worker entrypoint runs briefly as root to take ownership of the
shared `/hls` volume (MediaMTX writes there as root), then uses `su-exec` to
drop to the unprivileged `bun` user before installing dependencies and starting
the worker; the worker module/cache volumes are owned by `bun`.

Production images are separate and only contain what they need
(`.next/standalone` for the frontend, production dependencies for the backend,
and Bun + production dependencies + FFmpeg for the worker). The production
worker's read-only rootfs still gets a writable `/hls` volume and `/tmp`
tmpfs.

---

## Troubleshooting

### `address already in use` on an app or ingest port

Another server is already running. Find and stop it:

```bash
ss -ltnup | grep -E ':3000|:3001|:8000|:8001|:1935|:1936|:8080|:8081'
```

Or change the host ports in `.env` (`DEV_FRONTEND_PORT`, `DEV_BACKEND_PORT`,
`DEV_ORIGIN_PORT`, `DEV_MEDIA_RTMP_PORT`, `DEV_MEDIA_SRT_PORT`, and the `PROD_*`
equivalents) and restart. If you change `PROD_BACKEND_PORT`, also update
`PROD_NEXT_PUBLIC_API_URL` and rebuild prod. If you change an ingest or origin
port, update the matching `PUBLIC_*`/`PROD_PUBLIC_*` URLs as well.

### Live status stays `offline` or playback returns 404

- Check MediaMTX logs: `docker compose --profile dev logs media-dev`.
- Check the backend logs for auth-hook/signed-event/reconciler errors:
  `docker compose --profile dev logs backend-dev`.
- Check MediaMTX signed hooks: `media-dev`/`media-prod` must receive the same
  `MEDIA_EVENT_SECRET` as the backend, and `MEDIA_EVENT_URL` must point at the
  matching backend. A wrong secret or missing header returns `401`, and
  timestamps older than `MEDIA_EVENT_REPLAY_WINDOW_MS` return
  `stale_timestamp`; the reconciler still repairs missed hooks.
- The reconciler only polls the `MEDIA_NODE_ID` matching the backend service;
  if you run the backend outside Compose, set `MEDIA_NODE_ID=media-dev` and
  `MEDIA_API_URL=http://localhost:9997` (or the container name).
- MediaMTX's first HLS playlist appears a couple of seconds after publish; the
  session flips to `live` when the path is available, so a very early origin
  request can briefly return 404.
- Worker logs are in `docker compose --profile dev logs -f worker-dev` (use
  `worker-prod` for prod). Check the source RTSP URL (`rtsp://media-dev:8554`),
  `MEDIA_HOOK_SECRET`/`WORKER_HOOK_SECRET`, and Redis lease/output keys.
  Playback uses `master.m3u8` once `hls:output:<sessionId>` is published;
  otherwise it falls back to MediaMTX's `index.m3u8`.
- The HLS volume is shared between `media-*`, `worker-*`, and `origin-*`.
  Switching profiles or recreating only one of them can leave an old/orphaned
  path; restart them together after `make clean` if needed.
- If the worker cannot write `/hls`, check that the volume was created writable
  and that the container entrypoint ran as root (it drops to `bun` before
  starting the worker).

### Permission errors in `node_modules` or `.next`

The dev containers run as `${UID}:${GID}`. Make sure `.env` matches your host
user:

```bash
id -u   # UID
id -g   # GID
```

### Dependencies look stale or a package is missing

Restart the service so its entrypoint reinstalls:

```bash
docker compose --profile dev restart frontend-dev
docker compose --profile dev restart backend-dev
```

If that does not help, recreate the dependency volumes:

```bash
make clean          # stop everything and delete all volumes
make dev
```

### Database authentication fails after changing credentials

Postgres only applies `POSTGRES_*` on first initialisation. Wipe the volume:

```bash
make clean
make dev
```

### The frontend is slow to start the first time

Expected. The first boot installs packages into the volume. The healthcheck
allows 120 seconds for this.

---

## Streaming architecture

Full design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Production build
plan, codec policy, and topology: [docs/PRODUCTION.md](docs/PRODUCTION.md).
Media/codec details: [docs/LIVE-PIPELINE.md](docs/LIVE-PIPELINE.md). Short
version:

- **Next.js (`client/`)** — web app and player (`hls.js`, native HLS on Safari).
- **Elysia (`server/`)** — control plane: stream creation, keys, lifecycle,
  playback info. Never in the video path.
- **MediaMTX (`media/`)** — ingest from OBS over RTMP/SRT, built-in fMP4 HLS
  passthrough in Phase 1, auth HTTP hook, internal API/metrics, and a custom
  image whose `ship-event.sh` signs and delivers `ready`/`not_ready`/`unpublish`
  lifecycle events.
- **Origin (`origin/`)** — Bun service resolving `/hls/<sessionId>/...`
  through Redis and serving the shared HLS volume with CORS/range/cache rules.
  Always sends `Vary: Origin`; when an output lookup fails it falls back to the
  Phase 1 media binding and returns 503 only if both lookup paths fail.
  Exchanges API-minted playback tokens for `HttpOnly` session-path cookies and
  rejects unauthorized media requests with `403`. Its Redis-outage fallback
  cache is bounded and LRU; authenticated segment responses are `private`.
  CDN in front in production.
  Segments never go through the API; the stream key never appears in playback
  URLs and the token never appears in URLs or logs.
- **FFmpeg worker (`worker/`)** — one supervised encoder per live session,
  reads the stream over RTSP with `ffprobe` preflight, writes the capped HLS
  ladder (fMP4, 2s segments) into per-run directories on the same local disk as
  its origin, publishes and periodically refreshes `hls:output:<sessionId>`,
  and sweeps old output.
- **Postgres** — durable state (channels, streams, sessions, keys, sanitized
  webhook events, outbox).
- **Redis** — live state, `stream:jobs` transcode command stream, worker
  leases/fencing counters, output bindings, presence, pub/sub.

Two rules drive the design:

1. **Keep existing media independent of the control plane.** If the API or
   Postgres is down, active playback and media processes keep running; if
   Redis drops briefly, the origin falls back to a bounded local LRU mapping cache.
   New publishes/reconnects and new transcode jobs wait for the control plane.
   Signed lifecycle hooks drive `ingesting -> live -> ending -> offline` with
   webhook dedupe and a reconnect grace window, while the per-node reconciler
   remains the safety net for missed hooks under a Redis lease. The first
   `ingesting -> live` writes an outbox row that the dispatcher hands off to
   Redis Streams. The Phase 2 FFmpeg worker is implemented.
2. **Separate services by failure domain and scaling axis.** API is stateless,
   workers are CPU/GPU-bound, MediaMTX is network-bound, origin is
   disk/egress-bound. Worker and origin scale together as a media node because
   they share local disk.

**Why HLS and not WebRTC:** segments are cacheable files, so a CDN absorbs
viewer traffic; WebRTC is a per-viewer SFU connection with TURN/SFU ops,
simulcast transcoding, and no CDN caching. We use WebRTC only if sub-second
interaction becomes a product requirement — see
[docs/ARCHITECTURE.md §Why we are not using WebRTC for playback](docs/ARCHITECTURE.md#why-we-are-not-using-webrtc-for-playback).

Codec choices, the ABR ladder, a reference FFmpeg command, HLS/player rules,
local OBS/FFmpeg testing, and the edge-case checklist are in
[docs/LIVE-PIPELINE.md](docs/LIVE-PIPELINE.md). Scaling out (ingest/media
nodes, placement, CDN origin routing) and how to modify common parts (ladder,
codecs, queue, storage, LL-HLS) are in
[docs/PRODUCTION.md §13](docs/PRODUCTION.md#13-scaling-out-and-modifying-the-system).

---

## CI/CD

One GitHub Actions workflow lives in `.github/workflows/ci.yml`. It runs on
every push, pull request, and manual dispatch:

- **Validate** — `make validate` runs shell script syntax (`sh -n`) and
  `docker compose --profile dev --profile prod config --quiet` (using
  placeholder values for unset required env vars); all other jobs depend on it
- **Client** — install, `bun run lint`, `bun run typecheck`, `bun run build`
- **Server** — install, `bun run typecheck`, `bun test`, start the API with
  smoke-test env and check `/health`
- **Origin** — install, `bun run typecheck`, `bun test`
- **Worker** — install FFmpeg, install, `bun run typecheck`, `bun test`
  (including real-FFmpeg integration tests)
- **Docker** — build all five `production` images (frontend, server, origin, worker, media; no push)

There is no registry push or deploy step yet; the Docker job only proves the
Dockerfiles still build.

Run the same checks before pushing:

```bash
make validate
cd client && bun run lint && bun run typecheck && bun run build
cd server && bun run typecheck && bun test
cd origin && bun run typecheck && bun test
cd worker && bun run typecheck && bun test
```

---

## Roadmap

**Done**

- [x] Next.js + Tailwind frontend scaffold
- [x] Elysia API scaffold with `/health`, `/ready`, Zod validation
- [x] Docker Compose dev stack with hot reload and healthchecks
- [x] Production profile with hardened standalone images
- [x] Selectable dev/prod environments with separate ports and `make` shortcuts
- [x] Postgres schema/migrations: channels, stream keys, streams, sessions
- [x] Seeded/persisted bootstrap channel stream key + RTMP/SRT ingest URLs (SHA-256 at rest, rotate/revoke supported, active publisher terminated and bindings cleaned)
- [x] `POST /api/streams`, `GET /api/streams/:id`, playback info, and MediaMTX auth hook
- [x] Redis session mapping + per-node reconciler (`ingesting -> live -> offline|errored`) with compare-and-expire lease
- [x] Signed lifecycle hooks (HMAC/timestamp, `webhook_events` dedupe, event shipper, custom media image; reconciler safety net)
- [x] MediaMTX 1.23 in Compose (RTMP/SRT, built-in fMP4 HLS passthrough, auth hook, internal API/metrics)
- [x] Session-scoped HLS origin (Redis lookup, CORS, HEAD/range, cache headers, bounded LRU outage cache, `private` authenticated segment caching)
- [x] End-to-end RTMP and SRT verification in dev and prod profiles
- [x] GitHub Actions CI for lint, typecheck, tests, build, and Docker image builds
- [x] Architecture, production, and live-pipeline design docs

**Phase 1 — finish live source to browser**

- [x] MediaMTX in Compose (RTMP, SRT, built-in HLS passthrough, auth hook, metrics)
- [x] Seeded/persisted channel stream key + ingest URLs (keys survive API restart)
- [x] Stream API + playback info + MediaMTX auth hook
- [x] Live/offline status via reconciler, reconnect grace window (`ending`), and outbox-backed `transcode.start` jobs
- [x] Worker lease/fencing HTTP contract + Redis Streams consumer tested with a fake worker
- [x] Synthetic FFmpeg RTMP/SRT publisher verification
- [ ] Next.js `/watch/[id]` page with hls.js (ABR, retries, muted autoplay, stats overlay)
- [ ] OBS acceptance pass (valid/invalid key, disconnect/reconnect)

**Phase 2 — transcode ladder and ABR**

- [x] `worker/` service with ffprobe preflight, FFmpeg supervisor, per-attempt dirs, leases
- [x] 3–4 rendition HLS ladder, fMP4, worker-generated master, atomic writes, sweeper
- [x] Signed ingest hook shipper + webhook dedupe (custom Alpine media image; reconciler remains fallback)
- [x] Lease-fenced worker failure reporting marks live sessions `degraded` with bounded error codes
- [x] Reconciler detects crashed workers via missing/expired leases and marks live sessions `degraded` (`worker_lease_missing` / `worker_lease_expired`)
- [ ] Caddy/nginx origin option alongside/replacing the Bun origin for TLS/CDN features
- [ ] Quality selector, long-run soak test, FFmpeg crash recovery

**Phase 3 — lifecycle and persistence**

- [x] Postgres schema and migrations (channels, streams, sessions, keys; later-phase tables scaffolded)
- [x] Phase 1 session state machine with reconciler and idempotent transitions
- [x] Reconnect grace window, outbox dispatcher, and worker lease/fencing contract (fake worker)
- [x] Signed ingest hooks + webhook dedupe
- [x] Viewer presence/count via Redis heartbeat (`GET /api/streams/:id` `viewerCount`; no DB writes per viewer)
- [x] Bounded Postgres retention cleanup for processed `webhook_events` and terminal `outbox` rows (hourly scheduler, skip-locked batches, independent table failures)

**Phase 4 — interactivity and low latency**

- [ ] LL-HLS packager path (or WebRTC if sub-second is a requirement)
- [ ] Chat over WebSocket + Redis pub/sub
- [x] Signed playback tokens and HttpOnly origin cookie exchange/verification (player integration pending)
- [ ] Continuous recording upload to MinIO/S3

**Later**

- [ ] Auth, profiles, stream key UI, moderation
- [ ] VOD, thumbnails, clips
- [ ] Catalog, search, watch history, recommendations
- [ ] Subtitles, audio tracks, watch parties
- [ ] GPU workers, CDN, autoscaling, observability, backups, load tests

---

## Production

The `prod` profile builds hardened, standalone images and runs on different
host ports from dev:

```bash
make prod
# frontend: http://localhost:3001
# API:      http://localhost:8001
# origin:   http://localhost:8081
# RTMP/SRT: rtmp://localhost:1936, srt://localhost:8891
```

Before exposing it publicly:

- Set `PROD_NEXT_PUBLIC_API_URL`, `PROD_PUBLIC_INGEST_*`, and
  `PROD_PUBLIC_HLS_BASE_URL` to the public HTTPS/RTMP/SRT URLs and rebuild the
  frontend.
- Put a reverse proxy with TLS in front of the API and origin; do not expose
  Postgres, Redis, MediaMTX's internal RTSP/API/metrics/HLS ports, or the raw
  origin unless the CDN needs it.
- Use real secrets (all six: Postgres, Redis, media hook, media event secret,
  worker hook, and playback token secret) and Docker secrets instead of plain
  env vars.
- Remove host port mappings for Postgres and Redis; separate dev and prod
  databases/volumes.
- Sweep old MediaMTX `/hls/live` files on the media/origin node (the worker
  sweeper handles worker session dirs and enforces disk watermarks), and add
  monitoring/cleanup for orphaned Phase 1 output.
- Add backups, monitoring, and centralized log collection.

See the code comments in `docker-compose.yml` and the Dockerfiles for the
current workarounds.

---

## Contributing

1. Create a branch.
2. Run the dev stack with `make dev`.
3. Keep changes consistent with the existing structure and style.
4. Run `bun run lint` in `client/` before opening a PR.
