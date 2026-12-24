# syntax=docker/dockerfile:1

FROM oven/bun:1-alpine AS base
WORKDIR /app
RUN chown bun:bun /app

FROM base AS deps
COPY --chown=bun:bun package.json bun.lock ./
USER bun
RUN --mount=type=cache,target=/home/bun/.bun/install/cache,uid=1000,gid=1000 \
    bun install --frozen-lockfile --production

FROM base AS production
ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json ./
COPY --chown=bun:bun src ./src

USER bun
EXPOSE 8080
CMD ["bun", "run", "start"]
