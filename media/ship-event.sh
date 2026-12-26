#!/bin/sh
# Signed lifecycle event shipper for MediaMTX path hooks.
#
# MediaMTX has no event IDs and only exposes the path (which contains the
# stream key) through MTX_PATH. This wrapper creates a unique event ID,
# timestamps the payload, signs "<timestamp>.<body>" with HMAC-SHA256, and
# POSTs it to the API with a short bounded retry loop. It never prints the
# URL, payload, path, or secret.
set -u

event_type="${1:-}"
case "$event_type" in
  ready|not_ready|unpublish) ;;
  *)
    echo "ship-event: unknown event type" >&2
    exit 1
    ;;
esac

path="${MTX_PATH:-}"
url="${MEDIA_EVENT_URL:-}"
secret="${MEDIA_EVENT_SECRET:-}"

if [ -z "$path" ] || [ -z "$url" ] || [ -z "$secret" ]; then
  echo "ship-event: missing MediaMTX path or event hook configuration" >&2
  exit 1
fi

# mediamtx.yml already restricts paths, but keep the shipper safe if it is
# invoked directly with unexpected input.
if ! printf '%s' "$path" | grep -Eq '^live/[A-Za-z0-9_-]{16,128}$'; then
  echo "ship-event: ignoring unsupported path" >&2
  exit 0
fi

event_id=""
if command -v uuidgen >/dev/null 2>&1; then
  event_id="$(uuidgen 2>/dev/null || true)"
fi
if [ -z "$event_id" ] && [ -r /proc/sys/kernel/random/uuid ]; then
  event_id="$(cat /proc/sys/kernel/random/uuid)"
fi
if [ -z "$event_id" ]; then
  echo "ship-event: unable to generate event id" >&2
  exit 1
fi

timestamp="$(date -u +%s)"
occurred_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
payload="$(printf '{"eventId":"%s","type":"%s","path":"%s","at":"%s"}' \
  "$event_id" "$event_type" "$path" "$occurred_at")"

signature="$(
  printf '%s.%s' "$timestamp" "$payload" \
    | openssl dgst -sha256 -hmac "$secret" -hex 2>/dev/null \
    | awk '{print $NF}'
)"
if [ -z "$signature" ]; then
  echo "ship-event: unable to sign event" >&2
  exit 1
fi

attempt=1
while [ "$attempt" -le 3 ]; do
  if wget -q -O /dev/null -T "${MEDIA_EVENT_TIMEOUT_SECONDS:-3}" \
    --header="content-type: application/json" \
    --header="x-event-timestamp: $timestamp" \
    --header="x-event-signature: $signature" \
    --post-data="$payload" "$url" >/dev/null 2>&1; then
    exit 0
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -le 3 ]; then
    sleep 1
  fi
done

echo "ship-event: delivery failed for $event_type event" >&2
exit 1
