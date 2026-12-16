# Streaming App

A self-hosted live streaming platform (Twitch/YouTube shape), currently in the
scaffold phase.

The app is:

- **`client/`** — Next.js 16 web app and player (App Router, Turbopack, Tailwind CSS 4)
- **`server/`** — Elysia.js API on Bun (control plane: streams, lifecycle, playback info)
- **Postgres 17** — durable state
- **Redis 7** — live state, queues, pub/sub (wired up next)

The media path adds dedicated pieces as we build it: MediaMTX for RTMP/SRT
ingest, an FFmpeg worker for transcoding, and an origin server for HLS.
Next.js and Elysia stay out of the media path — they do not ingest, transcode,
or serve video segments.

Start with [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the system design,
[docs/PRODUCTION.md](docs/PRODUCTION.md) for the end-to-end production build
plan (codecs included), and [docs/LIVE-PIPELINE.md](docs/LIVE-PIPELINE.md) for
the codec/FFmpeg/HLS details.

Everything runs in Docker Compose. The `dev` profile gives you hot reload,
healthchecks, and a small image that installs dependencies into a volume. The
`prod` profile builds hardened standalone images. The two use separate host
ports, so you can run either one — or both at once.

> **Status:** early scaffold. The frontend is still the Create Next App screen
> and the API only exposes `/` and `/health`. See [Roadmap](#roadmap) and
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

Generate two secrets and put them in `.env`:

```bash
openssl rand -hex 32   # POSTGRES_PASSWORD
openssl rand -hex 32   # REDIS_PASSWORD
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
first start installs `client/node_modules` and `server/node_modules` into
volumes (about 10–30 seconds). Later starts reuse them.

| Environment | Frontend | API |
|---|---|---|
| dev | http://localhost:3000 | http://localhost:8000 |
| prod | http://localhost:3001 | http://localhost:8001 |

Dev and prod use different host ports, so `make dev` and `make prod` can run at
the same time. Postgres (`127.0.0.1:5432`) and Redis (`127.0.0.1:6379`) are
shared by both.

### 3. Stop it

```bash
make stop          # stop the app containers, keep Postgres/Redis running
make dev-down      # stop just the dev profile
make prod-down     # stop just the prod profile
make down          # stop everything, keep data
make clean         # stop everything and delete volumes (DB + deps)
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
| `postgres` | `postgres:17-alpine` | `127.0.0.1:5432` | all | Named volume `postgres_data` |
| `redis` | `redis:7-alpine` | `127.0.0.1:6379` | all | Password + AOF, volume `redis_data` |
| `frontend-prod` | `client/Dockerfile` → `production` | `127.0.0.1:3001` | `prod` | Next standalone |
| `backend-prod` | `server/Dockerfile` → `production` | `127.0.0.1:8001` | `prod` | Production deps only |

All host ports are bound to loopback only. Containers talk to each other over
the Compose networks (`app-network`, plus `data-network` for Postgres/Redis;
only the backend joins `data-network`). Dev and prod use different host ports,
so both profiles can run side by side.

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
| `NEXT_PUBLIC_API_URL` | no | `http://localhost:8000` | API URL used by the browser in dev |
| `PROD_NEXT_PUBLIC_API_URL` | no | `http://localhost:8001` | API URL baked into the prod frontend build |
| `DEV_FRONTEND_PORT` | no | `3000` | Host port for the dev frontend |
| `DEV_BACKEND_PORT` | no | `8000` | Host port for the dev API |
| `PROD_FRONTEND_PORT` | no | `3001` | Host port for the prod frontend |
| `PROD_BACKEND_PORT` | no | `8001` | Host port for the prod API |
| `POSTGRES_PORT` | no | `5432` | Host port for Postgres |
| `REDIS_PORT` | no | `6379` | Host port for Redis |
| `UID` | no | `1000` | Host user id for dev bind mounts |
| `GID` | no | `1000` | Host group id for dev bind mounts |

If you change `PROD_BACKEND_PORT`, also set `PROD_NEXT_PUBLIC_API_URL` to the
matching URL before rebuilding the prod frontend.

Inside Compose, the backend also receives `DATABASE_URL`, `REDIS_URL`,
`PORT`, and `HOST`; the frontend receives `INTERNAL_API_URL` for
container-to-container calls.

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
│   ├── src/index.ts            # Elysia entrypoint
│   └── package.json
├── media/                      # (planned) MediaMTX ingest config
├── worker/                     # (planned) FFmpeg transcoder worker
└── origin/                     # (planned) nginx/Caddy HLS origin
```

---

## Development workflow

### Logs

```bash
docker compose --profile dev logs -f frontend-dev
docker compose --profile dev logs -f backend-dev
```

### Shells

```bash
docker compose --profile dev exec frontend-dev sh
docker compose --profile dev exec backend-dev sh
```

### Hot reload

- **Frontend:** source is bind-mounted at `/app`; Turbopack handles HMR.
- **Backend:** `bun run --watch src/index.ts` restarts on file changes.

### After changing `package.json` / `bun.lock`

Neither dev image bakes dependencies in. Both entrypoints install them into
the `frontend_modules` / `backend_modules` volumes and reinstall when
`package.json` or `bun.lock` is newer than the last install. Restart the
service to trigger it:

```bash
docker compose --profile dev restart frontend-dev
docker compose --profile dev restart backend-dev
```

### Rebuild after Dockerfile changes

```bash
make dev        # rebuilds both dev images
make prod       # rebuilds both prod images
```

### Run a service without Docker (optional)

```bash
cd client && bun install && bun run dev
cd server && bun install && bun run dev
```

You will need Postgres/Redis running and `DATABASE_URL` / `REDIS_URL` exported.

---

## API

The backend is an Elysia app on Bun.

| Method | Path | Response |
|---|---|---|
| `GET` | `/` | `Hello Elysia` |
| `GET` | `/health` | `{"status":"ok"}` |

The server reads `PORT` (default `8000`) and `HOST` (default `0.0.0.0`).

Example:

```bash
curl http://localhost:8000/health
```

---

## Database and Redis

Both services are also published on loopback (`127.0.0.1:5432` and
`127.0.0.1:6379`), so host tools can connect directly.

### Postgres

```bash
docker compose --profile dev exec postgres \
  sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

There is no schema or migration tool yet. Add one before modelling users,
media, and playback state.

### Redis

```bash
docker compose --profile dev exec redis \
  sh -c 'redis-cli -a "$REDIS_PASSWORD" ping'
```

### Reset data

`down -v` removes the named volumes:

```bash
docker compose --profile dev down -v
```

This deletes the database, Redis data, `node_modules`, and `.next` cache.

---

## How the dev images work

Both dev images are intentionally small (around 175 MB). They ship the Bun
runtime and an entrypoint, **not** `node_modules`. On startup each entrypoint:

1. Checks whether dependencies are already installed.
2. Reinstalls into the mounted volume when it is empty or `package.json` /
   `bun.lock` is newer than the last install.
3. Starts the dev server (`next dev` or `bun run --watch`).

Bun's download cache lives in the separate `frontend_bun_cache` and
`backend_bun_cache` volumes, so reinstalls do not re-download packages after
the first time. The volume directories are mode `0777` in the image, so any
`UID`/`GID` passed by Compose can write to them.

Production images are separate and only contain what they need
(`.next/standalone` for the frontend, production dependencies for the backend).

---

## Troubleshooting

### `address already in use` on port 3000, 3001, 8000, or 8001

Another server is already running. Find and stop it:

```bash
ss -ltnp | grep -E ':3000|:3001|:8000|:8001'
```

Or change the host ports in `.env` (`DEV_FRONTEND_PORT`, `DEV_BACKEND_PORT`,
`PROD_FRONTEND_PORT`, `PROD_BACKEND_PORT`) and restart. If you change
`PROD_BACKEND_PORT`, also update `PROD_NEXT_PUBLIC_API_URL` and rebuild prod.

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
- **MediaMTX** — ingest from OBS over RTMP/SRT, hooks on publish/unpublish.
- **FFmpeg worker** — one supervised encoder per live session, reads the
  stream over RTSP/SRT and writes an HLS ladder (fMP4, 2s segments) to local
  disk.
- **Origin + CDN** — nginx/Caddy co-located with the worker serves the HLS
  files from that local disk; a CDN sits in front in production. Segments
  never go through the API.
- **Postgres** — durable state (channels, streams, sessions, keys, webhooks,
  outbox).
- **Redis** — live state, transcode job stream with leases, presence, pub/sub.

Two rules drive the design:

1. **Keep existing media independent of the control plane.** If the API,
   Postgres, or Redis is down, active playback and FFmpeg workers keep
   running; new publishes/reconnects and new transcode jobs wait for the
   control plane. Stream lifecycle is repaired by hooks + leases + a
   reconciler.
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

- **Client** — install, `bun run lint`, `bun run typecheck`, `bun run build`
- **Server** — install, `bun run typecheck`, start the API and check `/health`
- **Docker** — build both `production` images (no push)

There is no registry push or deploy step yet; the Docker job only proves the
Dockerfiles still build.

Run the same checks before pushing:

```bash
cd client && bun run lint && bun run typecheck && bun run build
cd server && bun run typecheck
```

---

## Roadmap

**Done**

- [x] Next.js + Tailwind frontend scaffold
- [x] Elysia API scaffold with `/health`
- [x] Docker Compose dev stack with hot reload and healthchecks
- [x] Production profile with hardened standalone images
- [x] Selectable dev/prod environments with separate ports and `make` shortcuts
- [x] Postgres and Redis containers with persistence
- [x] GitHub Actions CI for lint, typecheck, build, and Docker image builds
- [x] Architecture, production, and live-pipeline design docs

**Phase 1 — live source to browser**

- [ ] MediaMTX in Compose (RTMP, SRT, built-in HLS passthrough, HTTP hooks, metrics)
- [ ] Seeded/persisted channel stream key + ingest URLs (keys survive API restart)
- [ ] `POST /api/streams`, playback info, and MediaMTX auth hook against Elysia
- [ ] Next.js watch page with hls.js (ABR, retries, muted autoplay)
- [ ] Signed hook shipper + live/offline status from publish/unpublish hooks
- [ ] Test with OBS and synthetic FFmpeg publishers

**Phase 2 — transcode ladder and ABR**

- [ ] `worker/` service with ffprobe preflight, FFmpeg supervisor, per-attempt dirs, leases
- [ ] 3–4 rendition HLS ladder, fMP4, worker-generated master, atomic writes, sweeper
- [ ] Origin server (nginx/Caddy) co-located with worker, CORS and cache headers
- [ ] Quality selector, long-run soak test, FFmpeg crash recovery

**Phase 3 — lifecycle and persistence**

- [ ] Postgres schema and migrations (channels, streams, sessions, keys, webhook events, outbox)
- [ ] Stream state machine with idempotent hooks, leases, reconciler
- [ ] Viewer status/counts via Redis (no DB writes per viewer)

**Phase 4 — interactivity and low latency**

- [ ] LL-HLS packager path (or WebRTC if sub-second is a requirement)
- [ ] Chat over WebSocket + Redis pub/sub
- [ ] Signed playback cookies/tokens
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
```

Before exposing it publicly:

- Add CORS (or proxy the API behind the same origin).
- Set `PROD_NEXT_PUBLIC_API_URL` to the public HTTPS URL and rebuild.
- Remove host port mappings for Postgres and Redis.
- Add a reverse proxy with TLS (Caddy, Traefik, or nginx).
- Use real secrets and Docker secrets instead of plain env vars.
- Separate dev and prod databases/volumes.
- Add backups, monitoring, and centralized log collection.

See the code comments in `docker-compose.yml` and the Dockerfiles for the
current workarounds.

---

## Contributing

1. Create a branch.
2. Run the dev stack with `make dev`.
3. Keep changes consistent with the existing structure and style.
4. Run `bun run lint` in `client/` before opening a PR.
