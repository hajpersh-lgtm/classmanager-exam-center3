#!/bin/sh
# One-shot database migration for a cPanel / LiteSpeed host.
#
# The application never migrates at startup. This script is the only migration
# entry point on the host and it runs the official runner
# (backend/dist/database/run-migrations.js) exactly once per release, after the
# backup and the pre-flight checks in docs/MIGRATION.md §1.3–1.4.
#
#   export DATABASE_URL='postgres://USER:PASSWORD@HOST:5432/DATABASE'
#   deploy/cpanel/migrate.sh --yes
#
# Re-running is safe: applied migrations are recorded in the `migrations` table.
set -eu

if [ "${1:-}" != "--yes" ]; then
  cat >&2 <<'USAGE'
usage: deploy/cpanel/migrate.sh --yes

Refusing to migrate without an explicit confirmation.
Before running this, on the release being deployed:
  1. take a backup           (docs/MIGRATION.md §1.4, step 2)
  2. verify the dump opens    (pg_restore --list <dump>)
  3. run the pre-flight SQL   (docs/MIGRATION.md §1.3, stage A)
USAGE
  exit 2
fi

APP_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$APP_ROOT/backend"

if [ ! -f dist/database/run-migrations.js ]; then
  echo "backend/dist/database/run-migrations.js is missing; run deploy/cpanel/build.sh first." >&2
  exit 2
fi

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set in this shell. Export the direct (non-pooled) database URL first." >&2
  exit 2
fi

echo "==> applying pending migrations (records are kept in the migrations table)"
# The runner itself now refuses a non-temporary target without this explicit
# confirmation. `--yes` above is the operator's decision, so it is translated
# here instead of asking for the same answer twice.
CMEC_MIGRATE_CONFIRM=yes
export CMEC_MIGRATE_CONFIRM
exec node dist/database/run-migrations.js
