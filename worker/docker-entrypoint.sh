#!/bin/sh
set -eu

# The shared HLS volume is created/written by root MediaMTX. Take ownership of
# its root so the unprivileged worker can create session directories, then
# drop privileges for the actual process.
HLS_ROOT="${HLS_ROOT:-/hls}"
mkdir -p "$HLS_ROOT"
chown bun:bun "$HLS_ROOT"

exec su-exec bun "$@"
