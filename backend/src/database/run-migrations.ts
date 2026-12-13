import 'reflect-metadata';
import { buildDataSource } from './data-source';
import { config } from '../config';

/**
 * The Unix-socket directory a socket-only URL names, or `null`.
 *
 * TNTcloud reaches PostgreSQL over the Unix socket only, and libpq expresses
 * that as an empty host plus `?host=%2Fvar%2Frun%2Fpostgresql`. The parser
 * percent-decodes the parameter, so the value is the absolute path
 * `/var/run/postgresql`. Anything that is not an absolute path is not a socket
 * directory — the driver would read it as a TCP host name — so it is refused
 * instead of guessed at.
 */
function socketDirectory(parsed: URL): string | null {
  const value = parsed.searchParams.get('host');
  if (value === null) return null;
  if (!value.startsWith('/') || /[\0\r\n\t]/.test(value)) return null;
  return value;
}

/**
 * A host that exists only so the standard parser can read the socket form.
 *
 * Node's WHATWG `URL` throws on `postgresql://user:password@/database` —
 * userinfo with an empty host — although libpq, and therefore the `pg` driver,
 * accept exactly that as the documented Unix-socket URL (the TNTcloud host uses
 * it, `docs/DEPLOYMENT-CPANEL.md` §7.3). The placeholder is never connected to:
 * `emptyHost` records that the real host was empty, so only an absolute `host`
 * parameter can make such a target usable.
 */
const SOCKET_PLACEHOLDER_HOST = 'cmec-unix-socket.invalid';

/** `scheme://[userinfo@]/database…` — the shape `URL` refuses to parse. */
const EMPTY_HOST_URL = /^((?:postgres|postgresql):\/\/)((?:[^@/?#]*@)?)\/(?=[^/])/i;

function parseUrl(value: string): { parsed: URL; emptyHost: boolean } | null {
  try {
    return { parsed: new URL(value), emptyHost: false };
  } catch {
    const replaced = value.replace(EMPTY_HOST_URL, `$1$2${SOCKET_PLACEHOLDER_HOST}/`);
    // Only the empty-host shape is retried; anything else stays unparseable.
    if (replaced === value) return null;
    try {
      return { parsed: new URL(replaced), emptyHost: true };
    } catch {
      return null;
    }
  }
}

/**
 * The parsed target of `DATABASE_URL`, or `null` when it cannot be trusted.
 *
 * The gate never guesses: a value that is not an absolute `postgres://` /
 * `postgresql://` URL with a reachable server (a TCP host, or the absolute
 * socket directory the socket form names in `host`) and a database name is
 * rejected instead of being treated as a throwaway database.
 */
function parseTarget(url: string): { database: string } | null {
  const value = String(url || '').trim();
  if (!value) return null;
  const read = parseUrl(value);
  if (!read) return null;
  const { parsed, emptyHost } = read;
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') return null;
  if ((emptyHost || !parsed.hostname) && !socketDirectory(parsed)) return null;
  const database = parsed.pathname.replace(/^\//, '');
  // An empty name would make the driver fall back to the user name, so it is
  // not a database the gate can reason about.
  if (!database) return null;
  return { database };
}

/**
 * A throwaway database name: `*_test` or `*_ci`, exact suffix, with at least
 * one character before the underscore. `_test` alone, `test`, `mydb_test2`,
 * `MYDB_TEST` (PostgreSQL would fold an unquoted identifier to lower case, so
 * the target is not the one the name claims) and anything the parser could not
 * read all fail closed.
 */
const TEMPORARY_DATABASE = /^[A-Za-z0-9_]+_(test|ci)$/;

function isTemporaryDatabase(url: string): boolean {
  const target = parseTarget(url);
  return target !== null && TEMPORARY_DATABASE.test(target.database);
}

/**
 * R10-L4 / R11 — the raw runner used to apply every pending migration as soon
 * as `DATABASE_URL` was exported, so a shell pointed at production migrated it
 * with no confirmation.
 *
 * The rule is now one line, with no environment escape hatch: only a database
 * whose *name* proves it is disposable skips the confirmation. Neither
 * `NODE_ENV=development` nor `CMEC_ENV=development|test` can turn a real
 * database into a temporary one — that was the R10 loophole, and a development
 * shell pointed at production is exactly the mistake this gate exists for.
 *
 * `CMEC_MIGRATE_CONFIRM=yes` is the operator's explicit decision; the cPanel
 * one-shot script sets it from its own `--yes`.
 */
function confirmationRequired(url: string): boolean {
  return !isTemporaryDatabase(url);
}

/** `npm run migrate` — applies every pending migration, in order. */
async function main() {
  if (!config.databaseUrl) {
    console.error('DATABASE_URL is not configured. See backend/.env.example.');
    process.exit(1);
  }
  if (config.deploymentEnvInvalid) {
    console.error(`CMEC_ENV="${config.deploymentEnvInvalid}" is not a known environment. Use production, staging, development or test.`);
    process.exit(2);
  }
  // Every check below runs before a connection is built or opened.
  const target = parseTarget(config.databaseUrl);
  if (!target) {
    console.error(
      [
        'Refusing to connect: DATABASE_URL is not a usable PostgreSQL URL.',
        'Expected postgres://user:password@host:5432/database, or the socket form',
        'postgresql://user:password@/database?host=%2Fvar%2Frun%2Fpostgresql&port=5432',
        '(a TCP host or an absolute socket directory, and a database name, are required).',
        'See docs/MIGRATION.md §1.3–1.4.'
      ].join('\n')
    );
    process.exit(2);
  }
  if (confirmationRequired(config.databaseUrl) && String(process.env.CMEC_MIGRATE_CONFIRM || '').trim() !== 'yes') {
    console.error(
      [
        'Refusing to apply migrations without an explicit confirmation.',
        `The target database "${target.database}" is not a throwaway *_test or *_ci database,`,
        'and no environment value makes it one.',
        '  - On a cPanel host run: deploy/cpanel/migrate.sh --yes (it sets the confirmation for you).',
        '  - Otherwise set CMEC_MIGRATE_CONFIRM=yes after taking and verifying a backup.',
        'See docs/MIGRATION.md §1.3–1.4.'
      ].join('\n')
    );
    process.exit(2);
  }
  const dataSource = buildDataSource();
  await dataSource.initialize();
  try {
    const applied = await dataSource.runMigrations({ transaction: 'each' });
    console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'Database is up to date.');
  } finally {
    await dataSource.destroy();
  }
}

main().catch((error) => {
  console.error('Migration failed:', error.message);
  process.exit(1);
});
