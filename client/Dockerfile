# syntax=docker/dockerfile:1

# Alpine keeps the Bun runtime layer small; all stages share it.
FROM oven/bun:1-alpine AS base
WORKDIR /app
# Let the unprivileged bun user own the workspace so no recursive chown is
# needed later (a chown over node_modules doubles that layer in the image).
RUN chown bun:bun /app

# Build dependencies for the production builder. The dev image intentionally
# does not use this stage; it installs into the node_modules volume instead.
# The cache mount stays out of the image and out of the layer.
FROM base AS deps
COPY --chown=bun:bun package.json bun.lock ./
USER bun
RUN --mount=type=cache,target=/home/bun/.bun/install/cache,uid=1000,gid=1000 \
    bun install --frozen-lockfile

FROM base AS development
ENV NODE_ENV=development \
    NEXT_TELEMETRY_DISABLED=1
COPY --chown=bun:bun package.json bun.lock ./
COPY --chmod=755 docker-entrypoint.dev.sh /usr/local/bin/docker-entrypoint.dev.sh
# Dependencies are installed into the mounted volume at startup instead of
# being baked into the image. 0777 lets any ${UID}:${GID} the host passes in
# write to the volumes Docker creates from these directories.
RUN mkdir -p /app/node_modules /app/.next /home/bun/.bun/install/cache \
    && chmod -R 0777 /app/node_modules /app/.next /home/bun/.bun/install/cache
USER bun
EXPOSE 3000
ENTRYPOINT ["docker-entrypoint.dev.sh"]
CMD ["bun", "run", "dev"]

FROM deps AS builder
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1
ARG NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}
COPY --chown=bun:bun . .
RUN bun run build

FROM node:22-alpine AS production
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1

RUN addgroup -S -g 1001 nextjs \
    && adduser -S -D -H -u 1001 -G nextjs nextjs \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

# standalone contains server.js plus the trimmed node_modules it needs.
COPY --from=builder --chown=nextjs:nextjs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nextjs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nextjs /app/public ./public

# Pre-create the cache mount point with the runtime user's ownership, otherwise
# Docker initialises the named volume as root and Next cannot write to it.
RUN mkdir -p /app/.next/cache && chown nextjs:nextjs /app/.next/cache

USER nextjs
EXPOSE 3000
CMD ["node", "server.js"]
