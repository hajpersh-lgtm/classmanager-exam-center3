import 'reflect-metadata';
import { buildDataSource } from './data-source';
import { config } from '../config';
import { rotateCredentialSecrets } from '../modules/content-studio/content-studio-credential-rotation';

/**
 * Re-encrypts stored Content Studio provider credentials onto the active key.
 *
 *   npm run rotate-content-studio-credentials -- [--dry-run] [--limit N] [--yes]
 *
 * `--limit N` must be exactly one positive whole number; a missing, repeated,
 * empty, zero, negative, fractional, non-numeric or oversized value is rejected
 * before the database connection is opened.
 *
 * `--dry-run` reports what would change and writes nothing. A database that is
 * not a throwaway `*_test`/`*_ci` database additionally needs `--yes` (or
 * `CMEC_ROTATE_CONFIRM=yes`), so a mistyped command on a real host cannot
 * rewrite production credentials. The command is idempotent: running it again
 * after a completed or interrupted run finishes the remaining rows and changes
 * nothing else. It never prints a secret, a key or ciphertext — only counts,
 * versions and record ids that could not be read.
 */
/** Largest row budget the tool accepts; a typo cannot turn into a full-table run. */
const MAX_LIMIT = 100_000;

/** A command-line problem: reported without a stack trace and without touching the database. */
class UsageError extends Error {}

/**
 * Reads `--limit N`, which must be exactly one positive whole number.
 *
 * An absent flag means "no limit". Anything else is rejected before the
 * DataSource is built: a missing value (`--limit` at the end, or another flag
 * such as `--yes` in its place), a repeated flag, `--limit=N`, zero, a
 * negative, a fraction, text, and anything above MAX_LIMIT. Silently falling
 * back to "unlimited" on a malformed value is exactly the failure this guards.
 */
function parseLimit(args: string[]): number | undefined {
  const attached = args.find((arg) => arg.startsWith('--limit') && arg !== '--limit');
  if (attached) {
    throw new UsageError(`"${attached}" is not supported; write --limit N with the value as a separate argument.`);
  }
  const positions: number[] = [];
  args.forEach((arg, index) => {
    if (arg === '--limit') positions.push(index);
  });
  if (!positions.length) return undefined;
  if (positions.length > 1) throw new UsageError('--limit may be given only once.');
  const raw = args[positions[0] + 1];
  if (raw === undefined) {
    throw new UsageError('--limit needs a positive whole number, for example --limit 10.');
  }
  if (!/^[0-9]+$/.test(raw)) {
    throw new UsageError(`--limit must be a positive whole number, but got "${raw}".`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new UsageError('--limit must be a positive whole number greater than zero.');
  }
  if (value > MAX_LIMIT) {
    throw new UsageError(`--limit must not exceed ${MAX_LIMIT}.`);
  }
  return value;
}

function targetDatabaseName(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname.replace(/^\//, '') || '';
  } catch {
    return '';
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  // Parsed first, on purpose: an invalid budget must be rejected before the
  // DataSource exists, so a mistyped command cannot connect, read or write.
  let limit: number | undefined;
  try {
    limit = parseLimit(args);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`Invalid --limit: ${error.message}`);
    console.error('Usage: npm run rotate-content-studio-credentials -- [--dry-run] [--limit N] [--yes]');
    process.exit(2);
  }
  const dryRun = args.includes('--dry-run');
  const confirmed = args.includes('--yes') || String(process.env.CMEC_ROTATE_CONFIRM || '').trim() === 'yes';
  const database = targetDatabaseName(config.databaseUrl);
  if (!dryRun && !/_(test|ci)$/.test(database) && !confirmed) {
    console.error(
      [
        'Refusing to rewrite credentials without an explicit confirmation.',
        `The target database "${database || '(unknown)'}" is not a throwaway *_test or *_ci database.`,
        '  - Run once with --dry-run to see what would change.',
        '  - Then re-run with --yes after taking and verifying a backup (docs/CONTENT-STUDIO-CREDENTIAL-KEYS.md).'
      ].join('\n')
    );
    process.exit(2);
  }

  const dataSource = buildDataSource();
  await dataSource.initialize();
  try {
    const report = await rotateCredentialSecrets(dataSource, { dryRun, limit });
    console.log(JSON.stringify(report, null, 2));
    if (report.failed > 0) {
      // A row that no configured key can read is left untouched; the operator
      // must restore the missing key version before the rotation can finish.
      process.exitCode = 1;
    }
  } finally {
    await dataSource.destroy();
  }
}

main().catch((error) => {
  // Configuration and key-ring errors are already written without secrets.
  console.error('Credential key rotation failed:', error && error.message ? error.message : 'unknown error');
  process.exit(1);
});
