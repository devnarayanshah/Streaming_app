#!/bin/sh
set -eu

# The dev image runs as root only long enough to fix shared volume ownership
# and install dependencies as bun, then drops to bun for the worker process.
HLS_ROOT="${HLS_ROOT:-/hls}"
mkdir -p "$HLS_ROOT"
chown bun:bun "$HLS_ROOT"

mkdir -p /app/node_modules /home/bun/.bun/install/cache
chown bun:bun /app/node_modules /home/bun/.bun/install/cache

# The dev image ships no node_modules: they live in the worker_modules
# volume. Install them when the volume is empty or when package files change.
marker=/app/node_modules/.install-stamp
needs_install=0

if [ ! -d /app/node_modules ] || [ -z "$(ls -A /app/node_modules 2>/dev/null)" ]; then
  needs_install=1
elif [ ! -f "$marker" ]; then
  needs_install=1
elif [ /app/package.json -nt "$marker" ] || [ /app/bun.lock -nt "$marker" ]; then
  needs_install=1
fi

if [ "$needs_install" = 1 ]; then
  echo "Installing worker dependencies into /app/node_modules..."
  su-exec bun bun install --frozen-lockfile
  touch "$marker"
  chown bun:bun "$marker"
fi

exec su-exec bun "$@"
