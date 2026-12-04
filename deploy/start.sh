#!/usr/bin/env bash
# Starts the API and the same-origin nginx front end in one container.
# If either process exits, the container stops instead of serving a half-dead app.
set -euo pipefail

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
