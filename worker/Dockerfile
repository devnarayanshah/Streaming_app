# syntax=docker/dockerfile:1

FROM oven/bun:1-alpine AS base
RUN apk add --no-cache ca-certificates ffmpeg su-exec \
    && rm -rf /var/cache/apk/*
WORKDIR /app
RUN chown bun:bun /app

# Dev image ships no node_modules: the entrypoint installs them into the
# worker_modules volume on first start (and when package files change).
FROM base AS development
ENV NODE_ENV=development
COPY --chown=bun:bun package.json bun.lock ./
COPY --chmod=755 docker-entrypoint.dev.sh /usr/local/bin/docker-entrypoint.dev.sh
RUN mkdir -p /app/node_modules /home/bun/.bun/install/cache /hls \
    && chown bun:bun /app/node_modules /home/bun/.bun/install/cache
USER root
ENTRYPOINT ["docker-entrypoint.dev.sh"]
CMD ["bun", "run", "dev"]

FROM base AS deps
COPY --chown=bun:bun package.json bun.lock ./
USER bun
RUN --mount=type=cache,target=/home/bun/.bun/install/cache,uid=1000,gid=1000 \
    bun install --frozen-lockfile --production

FROM base AS production
ENV NODE_ENV=production

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json bun.lock ./
COPY --chown=bun:bun src ./src
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# The entrypoint fixes ownership of the shared /hls volume (created and
# written by root MediaMTX) before dropping to the unprivileged bun user.
USER root
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["bun", "run", "start"]
