#base image
FROM oven/bun:1 AS base
WORKDIR /app

# install dependencies
FROM base AS deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# development
FROM deps AS development

# set environment mode
ENV NODE_ENV=development

RUN mkdir -p /app/.next && chown -R bun:bun /app
USER bun
EXPOSE 3000
CMD [ "bun", "run", "dev", "hostname", "0.0.0.0" ]

FROM deps AS builder

ARG NEXT_PUBLIC_APP_URL
ENV NODE_ENV=production
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_APP_URL}
COPY . .
RUN bun run build

#prod
FROM node:22-alpine AS production
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0

RUN addgroup -S -g 1001 nextjs && \
    adduser -S -D -H -u 1001 -G nextjs nextjs

COPY --from=builder --chown=nextjs:nextjs \
    /app/.next/standalone /

COPY --from=builder --chown=nextjs:nextjs \
    /app/.next/static ./.next/static

COPY --from=builder --chown=nextjs:nextjs \
    /app/public ./public

USER nextjs

EXPOSE 3000

CMD [ "node", "server.js" ]

