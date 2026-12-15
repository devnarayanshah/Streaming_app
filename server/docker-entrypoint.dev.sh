#!/bin/sh
set -eu

# The dev image ships no node_modules: they live in the backend_modules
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
  echo "Installing dependencies into /app/node_modules..."
  bun install --frozen-lockfile
  touch "$marker"
fi

exec "$@"
