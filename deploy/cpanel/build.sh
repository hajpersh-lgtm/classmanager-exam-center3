#!/bin/sh
# Production build for a cPanel / LiteSpeed host (no Docker, no nginx).
#
# Produces the two artifacts a Passenger application needs:
#   public/index.html + public/assets/app.js   the page this process serves
#   backend/dist/main.js                       the compiled NestJS API
#   backend/node_modules                       production dependencies only
#
# Run it on the host (or locally and upload the result) from any directory.
set -eu

APP_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$APP_ROOT"

echo "==> building the page (public/)"
npm ci --no-audit --no-fund
node tools/build-frontend.mjs

echo "==> building the API (backend/dist/)"
cd "$APP_ROOT/backend"
npm ci --no-audit --no-fund
npm run build
npm prune --omit=dev

test -f "$APP_ROOT/public/index.html" || { echo "missing public/index.html" >&2; exit 1; }
test -f "$APP_ROOT/backend/dist/main.js" || { echo "missing backend/dist/main.js" >&2; exit 1; }

echo "==> done: public/index.html and backend/dist/main.js are ready"
echo "    start the cPanel application with deploy/cpanel/server.js"
