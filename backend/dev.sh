#!/bin/sh
# Development entry point: compile once, then keep tsc watching and restart the
# server from the compiled output whenever a file changes.
set -e
npx tsc -p tsconfig.json
npx tsc -p tsconfig.json --watch --preserveWatchOutput &
exec node --watch dist/main.js
