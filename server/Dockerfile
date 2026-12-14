FROM oven/bun:1 AS base
WORKDIR /app

FROM base AS deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM deps AS development
ENV NODE_ENV=development
USER bun
EXPOSE 8000
CMD [ "bun", "run", "dev" ]

FROM deps AS builder
COPY . .
RUN bun install --frozen-lockfile --production

FROM oven/bun:1 AS production
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8000 \
    HOST=0.0.0.0

RUN mkdir -p /app && chown bun:bun /app

COPY --from=builder --chown=bun:bun \
    /app/node_modules ./node_modules

COPY --from=builder --chown=bun:bun \
    /app/package.json ./package.json

COPY --from=builder --chown=bun:bun \
    /app/src ./src

USER bun

EXPOSE 8000

CMD ["bun", "run", "start"]