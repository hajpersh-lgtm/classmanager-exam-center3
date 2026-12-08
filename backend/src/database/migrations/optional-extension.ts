import { QueryRunner } from 'typeorm';

/**
 * Installs a PostgreSQL extension only when the server can actually provide it,
 * and never lets the attempt break the migration's transaction.
 *
 * Two independent things can make `CREATE EXTENSION` fail on a shared host:
 *
 *  - the extension is not installed on the server at all — PostgreSQL answers
 *    `extension "…" is not available`, which is what the TNTcloud host reported
 *    for `pgcrypto`; or
 *  - the role may not create it (a trusted extension still needs `CREATE` on the
 *    database, a non-trusted one needs a superuser).
 *
 * Either failure aborts the surrounding transaction, so a plain `try/catch` is
 * not enough: every later statement would answer "current transaction is
 * aborted". The probe below asks `pg_available_extensions` first and wraps the
 * attempt in a `SAVEPOINT`, so a missing extension or a missing privilege costs
 * the optional feature, never the migration.
 *
 * Callers must treat the result as a hint about an optimization only: nothing in
 * the schema may depend on the extension for correctness.
 */
export async function ensureOptionalExtension(q: QueryRunner, name: string): Promise<boolean> {
  const available = await q.query('SELECT 1 FROM pg_available_extensions WHERE name = $1', [name]);
  if (!available.length) return false;

  const savepoint = 'cmec_optional_extension';
  let inTransaction = true;
  try {
    await q.query(`SAVEPOINT ${savepoint}`);
  } catch {
    // Not inside a transaction block (autocommit): a failing statement rolls
    // itself back, so no savepoint is needed.
    inTransaction = false;
  }
  try {
    await q.query(`CREATE EXTENSION IF NOT EXISTS "${name}"`);
    if (inTransaction) await q.query(`RELEASE SAVEPOINT ${savepoint}`);
  } catch {
    if (inTransaction) await q.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
  }
  const installed = await q.query('SELECT 1 FROM pg_extension WHERE extname = $1', [name]);
  return installed.length > 0;
}
