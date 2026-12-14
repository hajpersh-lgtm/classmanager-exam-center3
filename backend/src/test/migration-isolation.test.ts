import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MIGRATIONS } from '../database/migrations';
import { migrationTimestamp, registeredMigrations } from '../modules/backup/backup-restore-forward';

/**
 * Migration isolation, proven statically.
 *
 * A forward restore replays the registry into an empty staging schema with the
 * live schema still in `public`. Every migration statement is unqualified, so
 * `search_path` decides its target: a name that exists in staging resolves
 * there, and only a name that does NOT exist there could reach a live object.
 *
 * This test walks every migration's `up()` in registry order and proves, for
 * every unqualified DDL/DML target, that an earlier statement of the same
 * replay creates it — so the staging schema always answers first. It also
 * refuses schema-qualified references, bare `CREATE EXTENSION`, `CREATE
 * SCHEMA`, `GRANT` and `REVOKE`, and it proves the registry lists exactly the
 * migration files that exist (no migration can be silently omitted from a
 * restore's replay).
 *
 * Run from the compiled output, the sources are one directory up.
 */

const SOURCE_DIR = path.resolve(__dirname, '../../src/database/migrations');
const SKIP_FILES = new Set(['index.ts', 'optional-extension.ts']);
const RESERVED = new Set([
  'set', 'if', 'only', 'table', 'exists', 'values', 'on', 'do', 'nothing', 'conflict', 'or', 'from', 'where'
]);

/** Comments explain DDL; they are not statements. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/** The timestamp a migration file name starts with (`1700000000000-Name.ts`). */
function fileTimestamp(name: string): number {
  const match = /^(\d{10,})/.exec(name);
  return match ? Number(match[1]) : 0;
}

interface Statement {
  at: number;
  kind: 'create-table' | 'create-index' | 'alter-table' | 'drop-table' | 'drop-index' | 'dml';
  name: string;
  text: string;
}

function upBody(source: string): string {
  const start = source.indexOf('async up');
  if (start < 0) throw new Error('migration has no up()');
  const end = source.indexOf('async down');
  return source.slice(start, end > start ? end : undefined);
}

function statementsIn(body: string): Statement[] {
  const found: Statement[] = [];
  const push = (match: RegExpExecArray, kind: Statement['kind'], name: string) => {
    const lowered = name.toLowerCase();
    if (!lowered || RESERVED.has(lowered)) return;
    found.push({ at: match.index, kind, name: lowered, text: match[0].replace(/\s+/g, ' ').slice(0, 120) });
  };

  const patterns: Array<[RegExp, Statement['kind']]> = [
    [/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)/gi, 'create-table'],
    [/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)/gi, 'create-index'],
    [/\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-z_][a-z0-9_]*)/gi, 'alter-table'],
    [/\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-z_][a-z0-9_]*)/gi, 'drop-table'],
    [/\bDROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?([a-z_][a-z0-9_]*)/gi, 'drop-index'],
    [/\bINSERT\s+INTO\s+([a-z_][a-z0-9_]*)/gi, 'dml'],
    [/\bUPDATE\s+([a-z_][a-z0-9_]*)/gi, 'dml'],
    [/\bDELETE\s+FROM\s+([a-z_][a-z0-9_]*)/gi, 'dml'],
    [/\bTRUNCATE\s+(?:TABLE\s+)?([a-z_][a-z0-9_]*)/gi, 'dml']
  ];
  for (const [pattern, kind] of patterns) {
    for (let match = pattern.exec(body); match; match = pattern.exec(body)) push(match, kind, match[1]);
  }
  return found.sort((a, b) => a.at - b.at);
}

test('every migration reference resolves inside the staging schema', (t) => {
  if (!fs.existsSync(SOURCE_DIR)) {
    t.skip(`migration sources are not available at ${SOURCE_DIR}`);
    return;
  }
  const files = fs
    .readdirSync(SOURCE_DIR)
    .filter((name) => name.endsWith('.ts') && !SKIP_FILES.has(name))
    .sort((a, b) => fileTimestamp(a) - fileTimestamp(b));
  assert.ok(files.length > 30, 'the migration sources are readable');

  const tables = new Set<string>();
  const indexes = new Set<string>();
  const violations: string[] = [];

  for (const file of files) {
    const body = withoutComments(upBody(fs.readFileSync(path.join(SOURCE_DIR, file), 'utf8')));

    // No statement may name a schema, install an extension directly, create a
    // schema, or change privileges: those escape search_path isolation.
    for (const [pattern, reason] of [
      [/\bpublic\s*\./i, 'names the live schema explicitly'],
      [/\bCREATE\s+EXTENSION\b/i, 'installs an extension directly (use ensureOptionalExtension)'],
      [/\bCREATE\s+SCHEMA\b/i, 'creates a schema'],
      [/\b(?:GRANT|REVOKE)\b/i, 'changes privileges']
    ] as Array<[RegExp, string]>) {
      if (pattern.test(body)) violations.push(`${file}: ${reason}`);
    }

    for (const statement of statementsIn(body)) {
      switch (statement.kind) {
        case 'create-table':
          tables.add(statement.name);
          break;
        case 'create-index':
          indexes.add(statement.name);
          break;
        case 'drop-index':
          if (!indexes.has(statement.name)) {
            violations.push(
              `${file}: ${statement.text} — index ${statement.name} is not created earlier in the replay, so it would resolve to a live index`
            );
          }
          break;
        case 'drop-table':
          if (!tables.has(statement.name)) {
            violations.push(
              `${file}: ${statement.text} — table ${statement.name} is not created earlier in the replay, so it would resolve to a live table`
            );
          }
          break;
        default:
          if (!tables.has(statement.name)) {
            violations.push(
              `${file}: ${statement.text} — ${statement.name} is not created earlier in the replay, so it would resolve to a live object`
            );
          }
      }
    }
  }

  assert.deepEqual(violations, [], `migrations that could reach the live schema:\n${violations.join('\n')}`);
});

test('the registry lists exactly the migration files that exist', (t) => {
  if (!fs.existsSync(SOURCE_DIR)) {
    t.skip('migration sources are not available');
    return;
  }
  const onDisk = fs
    .readdirSync(SOURCE_DIR)
    .filter((name) => name.endsWith('.ts') && !SKIP_FILES.has(name))
    .map((name) => fileTimestamp(name))
    .sort((a, b) => a - b);
  const registered = registeredMigrations(MIGRATIONS as any[]).map((step) => step.timestamp);
  assert.deepEqual(registered, onDisk, 'a registered migration and a migration file disagree, so a replay would be incomplete');
});
