#!/bin/sh
# Self-hosted Arrflix: runs the same Worker code in workerd (Cloudflare's open-source runtime),
# with D1/KV stored as local SQLite files under /data. No Cloudflare account needed.
set -eu
cd /app/apps/api

# Pass configuration from the container environment to the Worker (.dev.vars is read by wrangler).
: > .dev.vars
for name in OWNER_EMAIL OWNER_PROFILE_NAME OWNER_LOGIN_CODE TMDB_API_KEY \
  DEBRID_PROVIDER DEBRID_CLEANUP_TTL_HOURS TORBOX_API_KEY REALDEBRID_API_KEY PREMIUMIZE_API_KEY ALLDEBRID_API_KEY \
  OPENSUBTITLES_API_KEY SUBDL_API_KEY RESEND_API_KEY EMAIL_FROM ALLOWED_ORIGIN \
  JELLYFIN_URL JELLYFIN_API_KEY OVERSEERR_URL OVERSEERR_API_KEY ALLOW_MEMBER_REQUESTS \
  RADARR_URL RADARR_API_KEY RADARR_QUALITY_PROFILE_ID RADARR_ROOT_FOLDER \
  SONARR_URL SONARR_API_KEY SONARR_QUALITY_PROFILE_ID SONARR_ROOT_FOLDER; do
  eval "value=\${$name:-}"
  if [ -n "$value" ]; then printf '%s=%s\n' "$name" "$value" >> .dev.vars; fi
done

if [ -z "${OWNER_EMAIL:-}" ] || [ -z "${TMDB_API_KEY:-}" ]; then
  echo "OWNER_EMAIL and TMDB_API_KEY are required (see .env.example)." >&2
  exit 1
fi

npx wrangler d1 migrations apply arrflix-db --local --persist-to /data

# The Worker listens on loopback only. docker/proxy.mjs owns the public port: it sets the client IP
# that sign-in rate limits use and refuses /__scheduled, so only this container can run the cleanup.
# Debrid cleanup normally runs on a Cloudflare cron; trigger it every 6 hours here.
( while sleep 21600; do wget -q -O /dev/null "http://127.0.0.1:8788/__scheduled?cron=0+*/6+*+*+*" || true; done ) &

npx wrangler dev --ip 127.0.0.1 --port 8788 --persist-to /data --test-scheduled --show-interactive-dev-session=false &
worker=$!
node /app/docker/proxy.mjs &
proxy=$!
trap 'kill "$worker" "$proxy" 2>/dev/null; exit 0' INT TERM
# Exit (so Docker restarts the container) if either process stops.
while kill -0 "$worker" 2>/dev/null && kill -0 "$proxy" 2>/dev/null; do sleep 5; done
kill "$worker" "$proxy" 2>/dev/null || true
exit 1
