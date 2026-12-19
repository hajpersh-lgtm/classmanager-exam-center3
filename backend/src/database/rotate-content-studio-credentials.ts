import 'reflect-metadata';
import { buildDataSource } from './data-source';
import { config } from '../config';
import { rotateCredentialSecrets } from '../modules/content-studio/content-studio-credential-rotation';

/**
 * Re-encrypts stored Content Studio provider credentials onto the active key.
 *
 *   npm run rotate-content-studio-credentials -- [--dry-run] [--limit N] [--yes]
 *
 * `--dry-run` reports what would change and writes nothing. A database that is
 * not a throwaway `*_test`/`*_ci` database additionally needs `--yes` (or
 * `CMEC_ROTATE_CONFIRM=yes`), so a mistyped command on a real host cannot
 * rewrite production credentials. The command is idempotent: running it again
 * after a completed or interrupted run finishes the remaining rows and changes
 * nothing else. It never prints a secret, a key or ciphertext — only counts,
 * versions and record ids that could not be read.
 */
function argumentValue(args: string[], name: string): number | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = Number(args[index + 1]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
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
    const report = await rotateCredentialSecrets(dataSource, {
      dryRun,
      limit: argumentValue(args, '--limit')
    });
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
