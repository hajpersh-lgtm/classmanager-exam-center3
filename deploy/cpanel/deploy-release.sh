#!/bin/sh
# Atomic cPanel release switch with health-check rollback.
# Called by the explicitly approved GitHub Actions publishing workflow.
set -eu

die() { printf 'publish failed: %s\n' "$*" >&2; exit 1; }

SHA=${1:-}
ARCHIVE=${2:-}
case "$SHA" in
  *[!0-9a-f]*|'') die "invalid commit SHA" ;;
esac
[ "${#SHA}" -eq 40 ] || die "expected a full 40-character commit SHA"

APP_HOME=${CMEC_DEPLOY_HOME:-"$HOME/xdars"}
INCOMING="$APP_HOME/incoming"
RELEASES="$APP_HOME/releases"
CURRENT="$APP_HOME/current"
EXPECTED_ARCHIVE="$INCOMING/$SHA.tar.gz"
[ "$ARCHIVE" = "$EXPECTED_ARCHIVE" ] || die "archive must be the expected file inside $INCOMING"
[ -f "$ARCHIVE" ] || die "release archive is missing: $ARCHIVE"
[ -L "$CURRENT" ] || die "$CURRENT must be a symlink before publishing; configure cPanel to use $CURRENT"
OLD_TARGET=$(readlink "$CURRENT")
[ -n "$OLD_TARGET" ] || die "cannot read the current release symlink"

NODE_BIN=${CMEC_NODE_BIN:-"$HOME/nodevenv/xdars/24/bin/node"}
[ -x "$NODE_BIN" ] || die "Node.js 24 was not found at $NODE_BIN; set CMEC_NODE_BIN to the cPanel Node.js binary"
export CMEC_NODE_BIN="$NODE_BIN"

mkdir -p "$RELEASES" "$APP_HOME/tmp"
WORK="$RELEASES/.build-$SHA-$$"
RELEASE="$RELEASES/$SHA"
[ ! -e "$RELEASE" ] || die "release $SHA already exists"
mkdir "$WORK"

switched=0
cleanup() {
  status=$?
  if [ "$switched" -eq 1 ]; then
    printf 'health check failed; restoring previous release %s\n' "$OLD_TARGET" >&2
    rollback_link="$APP_HOME/current.rollback.$$"
    rm -f "$rollback_link"
    ln -s "$OLD_TARGET" "$rollback_link"
    mv -Tf "$rollback_link" "$CURRENT"
    touch "$APP_HOME/tmp/restart.txt"
  fi
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT HUP INT TERM

tar -tzf "$ARCHIVE" >/dev/null || die "release archive is invalid"
tar -xzf "$ARCHIVE" -C "$WORK"
[ -f "$WORK/deploy/cpanel/build.sh" ] || die "release archive does not contain the cPanel build script"

printf 'Building release %s with %s\n' "$SHA" "$NODE_BIN"
sh "$WORK/deploy/cpanel/build.sh"

[ -f "$WORK/public/index.html" ] || die "built frontend is missing"
[ -f "$WORK/backend/dist/main.js" ] || die "built API is missing"
[ -d "$WORK/backend/node_modules/@nestjs/core" ] || die "production API dependencies are missing"

mv "$WORK" "$RELEASE"
WORK="$RELEASE"
next_link="$APP_HOME/current.next.$$"
rm -f "$next_link"
ln -s "$RELEASE" "$next_link"
mv -Tf "$next_link" "$CURRENT"
switched=1
touch "$APP_HOME/tmp/restart.txt"

printf 'Waiting for production readiness after release %s\n' "$SHA"
healthy=0
attempt=0
while [ "$attempt" -lt 30 ]; do
  if curl -fsS --max-time 8 https://exam.xdars.ir/api/v1/health/ready >/dev/null 2>&1; then
    healthy=1
    break
  fi
  attempt=$((attempt + 1))
  sleep 2
done
[ "$healthy" -eq 1 ] || die "production health check did not pass within 60 seconds"

printf '%s\n' "$SHA" > "$APP_HOME/.deployed-sha.next"
mv "$APP_HOME/.deployed-sha.next" "$APP_HOME/.deployed-sha"
switched=0
trap - EXIT HUP INT TERM
rm -f "$ARCHIVE"
printf 'Published %s successfully; previous release retained at %s\n' "$SHA" "$OLD_TARGET"
