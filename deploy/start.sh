#!/usr/bin/env bash
# Starts the API and the same-origin nginx front end in one container.
# If either process exits, the container stops instead of serving a half-dead app.
set -euo pipefail

node /app/backend/dist/main.js &
api_pid=$!

nginx -g 'daemon off;' &
nginx_pid=$!

trap 'kill -TERM "$api_pid" "$nginx_pid" 2>/dev/null || true' INT TERM

status=0
wait -n "$api_pid" "$nginx_pid" || status=$?

kill -TERM "$api_pid" "$nginx_pid" 2>/dev/null || true
wait 2>/dev/null || true

exit "$status"
