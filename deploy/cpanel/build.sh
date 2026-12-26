#!/bin/sh
# Production build for a cPanel / LiteSpeed host (no Docker, no nginx).
#
# Produces the tree a Passenger application needs:
#   public/index.html + fingerprinted public/assets/*   the page this process serves
#   backend/dist/main.js                       the compiled NestJS API
#   backend/node_modules                       production dependencies only
#
# Run it on the host (or locally and upload the result) from any directory:
#   /home/<CPANEL_USER>/xdars/deploy/cpanel/build.sh
#
# Do not run the npm steps by hand in a cPanel Terminal. cPanel's Node.js
# Selector activates a CloudLinux "nodevenv" whose environment and working
# directory decide what npm treats as the project, which produces exactly the
# failures this script exists to avoid (see docs/DEPLOYMENT-CPANEL.md §4).
set -eu

# npm extracts every dependency file with the mode stored in its tarball masked
# by this process's umask. sharp's native binding ships as 0644, so a hardened
# umask 077 installs it 0600, and a Passenger process owned by another user then
# cannot dlopen it ("Permission denied"). 022 is the mode the published package
# expects; the check after the prune proves the binding really loads.
umask 022

APP_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd) || {
  echo "cannot resolve the project root from $0" >&2
  exit 1
}
BACKEND_DIR=$APP_ROOT/backend
[ -d "$BACKEND_DIR" ] || {
  echo "build failed: $BACKEND_DIR is missing; this is not a complete checkout of the project" >&2
  exit 1
}

say() { printf '==> %s\n' "$*"; }
die() { printf 'build failed: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Why nothing below trusts $PWD or the shell's npm settings
#
# npm resolves "the project" from the current directory plus the npm_config_*
# variables it inherits. A cPanel nodevenv exports npm_config_prefix (and
# sometimes npm_config_global), so a command started in the wrong place reads
# the virtualenv instead of the repository:
#
#   npm install   in ~/nodevenv/<app>/<version>/lib
#     -> ENOENT: .../nodevenv/<app>/<version>/lib/package.json
#   npm ci        in any directory that has no lockfile
#     -> EUSAGE: npm ci can only install with an existing package-lock.json
#   npm ci        with npm_config_global=true inherited
#     -> ECIGLOBAL: `npm ci` does not work for global packages
#
# So: the root comes from this file's own location, npm is the one that ships
# next to the running node (called directly, never through a shim), the
# inherited npm settings are dropped, and every command names the project
# explicitly (--prefix <dir> --location=project). The result is identical from
# any cwd.
# ---------------------------------------------------------------------------

NODE_BIN=${CMEC_NODE_BIN:-}
if [ -z "$NODE_BIN" ]; then
  NODE_BIN=$(command -v node 2>/dev/null || true)
fi
[ -n "$NODE_BIN" ] || die "node is not on PATH. Activate the cPanel application's Node.js environment first, or set CMEC_NODE_BIN."
NODE_BIN=$(CDPATH= cd -- "$(dirname -- "$NODE_BIN")" && pwd)/$(basename -- "$NODE_BIN")

# The project targets Node.js 22 or newer (24 on the cPanel host). An older
# node fails later with a confusing tsc/terser error, so it is refused here
# with the version that was actually found.
NODE_VERSION=$("$NODE_BIN" --version 2>/dev/null || true)
case "$NODE_VERSION" in
  v*) ;;
  *) die "cannot read the Node.js version from $NODE_BIN (got '${NODE_VERSION:-no output}'). The build needs Node.js 22 or newer; activate the application's Node.js version and retry." ;;
esac
NODE_MAJOR=${NODE_VERSION#v}
NODE_MAJOR=${NODE_MAJOR%%.*}
case "$NODE_MAJOR" in
  ''|*[!0-9]*) die "cannot parse the Node.js major version from '$NODE_VERSION'. The build needs Node.js 22 or newer." ;;
esac
if [ "$NODE_MAJOR" -lt 22 ]; then
  die "Node.js $NODE_VERSION is too old: the build needs Node.js 22 or newer (Node.js 24 on the cPanel host). Activate a newer Node.js version in cPanel's Node.js Selector, or point CMEC_NODE_BIN at one."
fi

# The npm CLI that belongs to that node: <node dir>/../lib/node_modules/npm.
NPM_CLI=${CMEC_NPM_CLI:-}
if [ -z "$NPM_CLI" ]; then
  NPM_CLI=$("$NODE_BIN" -e 'process.stdout.write(require("path").join(require("path").dirname(process.execPath),"..","lib","node_modules","npm","bin","npm-cli.js"))' 2>/dev/null || true)
fi
if [ -z "$NPM_CLI" ] || [ ! -f "$NPM_CLI" ]; then
  NPM_CLI=$(command -v npm 2>/dev/null || true)
fi
[ -n "$NPM_CLI" ] && [ -f "$NPM_CLI" ] || die "no npm CLI found next to $NODE_BIN. Set CMEC_NPM_CLI to the npm-cli.js of this Node.js version."

# Inherited cPanel/npm settings that make npm target the virtualenv or a global
# install. `--include=dev` is passed explicitly on installs, and NODE_ENV is
# pinned to development while building so an application-level
# NODE_ENV=production cannot silently skip tsc/terser.
NPM_ENV_UNSET="-u npm_config_prefix -u npm_config_global -u npm_config_globalconfig \
-u npm_config_local_prefix -u npm_config_production \
-u NPM_CONFIG_PREFIX -u NPM_CONFIG_GLOBAL -u NPM_CONFIG_GLOBALCONFIG \
-u NPM_CONFIG_LOCAL_PREFIX -u NPM_CONFIG_PRODUCTION"

run_npm() { # run_npm <project dir> <npm args...>
  project=$1
  shift
  (
    cd "$project" || exit 1
    # shellcheck disable=SC2086 # NPM_ENV_UNSET is a list of env flags, split on purpose.
    exec env $NPM_ENV_UNSET NODE_ENV=development "$NODE_BIN" "$NPM_CLI" "$@" --prefix "$project" --location=project
  )
}

say "project: $APP_ROOT"
say "node:    $("$NODE_BIN" --version 2>/dev/null || echo 'unknown') ($NODE_BIN)"
say "npm:     $("$NODE_BIN" "$NPM_CLI" --version 2>/dev/null || echo 'unknown') ($NPM_CLI)"

say "installing the frontend build dependency (project root)"
run_npm "$APP_ROOT" ci --include=dev --no-audit --no-fund

say "building the page (public/)"
( cd "$APP_ROOT" && exec "$NODE_BIN" tools/build-frontend.mjs )

# The root package exists only to build the page (terser); the served tree must
# not carry it. Removed rather than pruned so no empty scope directories stay.
say "removing the build-only dependencies (project root)"
rm -rf "$APP_ROOT/node_modules"

say "installing the API dependencies (backend/)"
run_npm "$BACKEND_DIR" ci --include=dev --no-audit --no-fund

say "compiling the API (backend/dist/)"
run_npm "$BACKEND_DIR" run build

say "removing the API's development dependencies"
run_npm "$BACKEND_DIR" prune --omit=dev

# sharp's native binding is a .node file loaded with dlopen: it needs read
# permission, never an exec bit. This loads it and encodes a real image on this
# host, and repairs only that file's read bits if the install lost them, so a
# broken binding fails the build here instead of the first photo upload.
say "checking the sharp native binding"
"$NODE_BIN" "$APP_ROOT/deploy/cpanel/verify-sharp-native.js" "$BACKEND_DIR"

# ---------------------------------------------------------------------------
# The runtime tree. src/core/* and deploy/csp.js are loaded at run time by
# backend/src/shared/engine.ts and backend/src/common/static-frontend.ts, so a
# release that ships only backend/dist fails at boot; a release that loses them
# to a copy step fails the same way. Checked here, before the host restarts.
# ---------------------------------------------------------------------------
say "checking the runtime tree"
missing=''
require_file() {
  [ -f "$APP_ROOT/$1" ] || missing="$missing $1"
}
require_dir() {
  [ -d "$APP_ROOT/$1" ] || missing="$missing $1/"
}

require_file public/index.html
require_file public/.htaccess
if ! grep -Fq 'Header set Cache-Control "no-cache"' "$APP_ROOT/public/.htaccess"; then
  die "public/.htaccess is missing the no-cache policy for un-fingerprinted static files"
fi
if ! grep -Fq 'Header set Cache-Control "public, max-age=31536000, immutable"' "$APP_ROOT/public/.htaccess"; then
  die "public/.htaccess is missing the immutable policy for fingerprinted assets"
fi
if ! grep -Fq 'FilesMatch "\.[a-f0-9]{16}\.' "$APP_ROOT/public/.htaccess"; then
  die "public/.htaccess is missing the fingerprinted-asset filename matcher"
fi
app_asset=$(sed -n 's#.*<script src="/assets/\(app\.[a-f0-9]\{16\}\.js\)"></script>.*#\1#p' "$APP_ROOT/public/index.html")
if [ -z "$app_asset" ] || [ ! -f "$APP_ROOT/public/assets/$app_asset" ]; then
  missing="$missing public/assets/<fingerprinted app bundle referenced by public/index.html>"
else
  katex_asset=$(grep -oE 'katex\\.[a-f0-9]{16}\\.js' "$APP_ROOT/public/assets/$app_asset" | head -n 1)
  if [ -z "$katex_asset" ] || [ ! -f "$APP_ROOT/public/assets/$katex_asset" ]; then
    missing="$missing public/assets/<fingerprinted deferred KaTeX vendor referenced by the app bundle>"
  fi
fi
require_dir public/src/styles
require_dir public/src/assets
require_file backend/dist/main.js
require_file backend/dist/database/run-migrations.js
require_file deploy/csp.js
require_file deploy/cpanel/server.js
for module in util scoring schema taxonomy grading game-engine html5-package html5-prompt; do
  require_file "src/core/$module.js"
done
require_dir backend/node_modules/@nestjs/core
require_dir backend/node_modules/typeorm

[ -z "$missing" ] || die "the build did not produce:$missing"

# Development-only packages must not survive the prune: the host keeps this
# tree, and a production application has no compiler to use them with.
[ ! -d "$BACKEND_DIR/node_modules/typescript" ] || die "backend/node_modules/typescript survived the prune; production dependencies are not clean"
[ ! -d "$APP_ROOT/node_modules" ] || die "the build-only node_modules at the project root is still present"

say "done: public/index.html and backend/dist/main.js are ready"
echo "    start the cPanel application with deploy/cpanel/server.js"
