# syntax=docker/dockerfile:1

# Alpine keeps the Bun runtime layer small.
FROM oven/bun:1-alpine AS base
WORKDIR /app
RUN chown bun:bun /app

# Dev image ships no node_modules: the entrypoint installs them into the
# backend_modules volume on first start (and when package files change).
FROM base AS development
ENV NODE_ENV=development
COPY --chown=bun:bun package.json bun.lock ./
COPY --chmod=755 docker-entrypoint.dev.sh /usr/local/bin/docker-entrypoint.dev.sh
# 0777 lets the image work with any ${UID}:${GID} the host passes in, while
# still running as an unprivileged user. Docker copies these modes into the
# named volumes when it creates them.
RUN mkdir -p /app/node_modules /home/bun/.bun/install/cache \
    && chmod -R 0777 /app/node_modules /home/bun/.bun/install/cache
USER bun
EXPOSE 8000
ENTRYPOINT ["docker-entrypoint.dev.sh"]
CMD ["bun", "run", "dev"]

FROM base AS production
ENV NODE_ENV=production \
    PORT=8000 \
    HOST=0.0.0.0

# Production install only: no devDependencies, and the Bun install cache lives
# in a BuildKit cache mount instead of a layer.
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production

COPY --chown=bun:bun src ./src
COPY --chown=bun:bun migrations ./migrations

USER bun
EXPOSE 8000
CMD ["bun", "run", "start"]
