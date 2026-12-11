#!/usr/bin/env node
/**
 * LOCAL-DEV PREVIEW CLEANUP — removes only the rows written by
 * `seed-admin-preview.mjs`.
 *
 * Every preview row uses the fixed UUID prefix `b0000000-0000-4000-8000-`, so
 * this deletes exactly those rows (children first) and never touches real
 * accounts, classes, students, exams or audit history.
 *
 * Usage (inside the api container, from /app/backend):
 *   PREVIEW_SEED_CONFIRM=yes node /app/tools/preview/cleanup-admin-preview.mjs
 */
import { createRequire } from 'node:module';
// Resolve `pg` from the backend install, since this file lives outside it.
const require = createRequire('/app/backend/package.json');
const { Client } = require('pg');

const PREFIX = 'b0000000-0000-4000-8000-';

if (process.env.PREVIEW_SEED_CONFIRM !== 'yes') {
  console.error('cleanup-admin-preview: refusing to run: set PREVIEW_SEED_CONFIRM=yes');
  process.exit(1);
}
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('cleanup-admin-preview: DATABASE_URL is not set');
  process.exit(1);
}
let parsed;
try {
  parsed = new URL(databaseUrl);
} catch {
  console.error('cleanup-admin-preview: DATABASE_URL is not a valid URL');
  process.exit(1);
}
const localHosts = new Set(['db', 'localhost', '127.0.0.1', 'postgres']);
if (!localHosts.has(parsed.hostname)) {
  console.error(`cleanup-admin-preview: refusing to run on non-local host "${parsed.hostname}"`);
  process.exit(1);
}

const tables = [
  ['published_results', 'id'],
  ['exam_attempts', 'id'],
  ['exam_assignments', 'id'],
  ['question_reports', 'id'],
  ['content_duplicates', 'id'],
  ['ai_usage_events', 'id'],
  ['audit_events', 'id'],
  ['student_enrollments', 'id'],
  ['students', 'id'],
  ['questions', 'id'],
  ['exams', 'id'],
  ['games', 'id'],
  ['classes', 'id'],
  ['workspaces', 'id'],
  ['users', 'id']
];

const client = new Client({ connectionString: databaseUrl });
await client.connect();
try {
  await client.query('BEGIN');
  let removed = 0;
  for (const [table, column] of tables) {
    const result = await client.query(`DELETE FROM ${table} WHERE ${column}::text LIKE $1`, [`${PREFIX}%`]);
    removed += result.rowCount || 0;
  }
  await client.query('COMMIT');
  console.log(`cleanup-admin-preview: removed ${removed} preview rows`);
} catch (error) {
  await client.query('ROLLBACK');
  console.error('cleanup-admin-preview: failed, rolled back —', error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
