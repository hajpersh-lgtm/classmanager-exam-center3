#!/usr/bin/env bash
# Starts the API and the same-origin nginx front end in one container.
# If either process exits, the container stops instead of serving a half-dead app.
#
# Database migrations are deliberately NOT applied here. This script runs on
# every container start, restart and recreation, so applying pending migrations
# from it would change the schema without an explicit operator decision.
# Migrations are a separate, one-shot operation; see docs/DEPLOYMENT.md and
# docs/MIGRATION.md for the operator workflow.
#
# Startup still fails safely when required configuration is missing: the API
# process validates DATABASE_URL and the production secrets before listening
# (backend/src/config.ts assertConfig), and if it exits this script stops the
# container instead of serving without an API.
set -euo pipefail

# Node.js 24 is the image's runtime (the Dockerfile asserts it at build time as
# well). Asserting it here makes the running container verifiable: a base image
# that slipped back to another major refuses to serve instead of half-working.
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" != "24" ]; then
  echo "This image requires Node.js 24, found $(node --version)." >&2
  exit 1
fi
echo "runtime: node $(node --version), uid $(id -u)"

# Render the page CSP before anything listens. The template carries one
# placeholder for the connect-src directive; deploy/csp.js validates
# CMEC_API_ORIGIN (https origin only, no wildcard, no path) and CMEC_API_BASE,
# refuses to start when the API base the page carries is not covered by that
# allowlist, and writes the final nginx config. A configuration error therefore
# stops the container instead of serving a page whose CSP blocks its own API.
NGINX_TEMPLATE="${CMEC_NGINX_TEMPLATE:-/etc/nginx/conf.d/default.conf.template}"
NGINX_CONF="${CMEC_NGINX_CONF:-/etc/nginx/conf.d/default.conf}"
node /app/deploy/csp.js render-nginx "$NGINX_TEMPLATE" "$NGINX_CONF" /app/public/index.html
nginx -t -q

# The hosting platform injects PORT for the public entry point (3000, where
# nginx listens). The API must always use the internal port nginx proxies to
# (deploy/nginx.conf: proxy_pass http://127.0.0.1:4000), otherwise a
# platform-provided PORT=3000 makes it collide with nginx: EADDRINUSE 0.0.0.0:3000.
API_PORT=4000
PORT="$API_PORT" node /app/backend/dist/main.js &
api_pid=$!

nginx -g 'daemon off;' &
nginx_pid=$!

trap 'kill -TERM "$api_pid" "$nginx_pid" 2>/dev/null || true' INT TERM

status=0
wait -n "$api_pid" "$nginx_pid" || status=$?

kill -TERM "$api_pid" "$nginx_pid" 2>/dev/null || true
wait 2>/dev/null || true

exit "$status"
