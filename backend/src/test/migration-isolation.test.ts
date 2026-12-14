import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MIGRATIONS } from '../database/migrations';
import { registeredMigrations } from '../modules/backup/backup-restore-forward';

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
 * replay creates it — so the staging schema always answers first. That covers
 * the object each statement creates *and* the table it attaches to
 * (`CREATE INDEX … ON <table>`, `CREATE TRIGGER … ON <table>`,
 * `DROP TRIGGER … ON <table>`), because a table missing from staging would
 * resolve to the live one.
 *
 * It also refuses, rather than silently skipping, anything the extraction
 * cannot follow: a schema-qualified reference, a quoted target identifier, a
 * bare `CREATE EXTENSION`, `CREATE SCHEMA`, `GRANT` or `REVOKE`. A proof that
 * ignored such a statement would keep reporting success while the statement
 * escaped it. Finally it proves the registry lists exactly the migration files
 * that exist, so no migration can be silently omitted from a restore's replay.
 *
 * Run from the compiled output, the sources are one directory up.
 */

const SOURCE_DIR = path.resolve(__dirname, '../../src/database/migrations');
const SKIP_FILES = new Set(['index.ts', 'optional-extension.ts']);
const RESERVED = new Set([
  'set',
  'if',
  'only',
  'table',
  'exists',
  'values',
  'on',
  'do',
  'nothing',
  'conflict',
  'or',
  'from',
  'where'
]);

/** A DDL/DML keyword followed directly by a quoted identifier. */
const QUOTED_TARGET =
  /\b(?:CREATE\s+(?:TABLE|(?:UNIQUE\s+)?INDEX|(?:CONSTRAINT\s+)?TRIGGER|SEQUENCE|TYPE)|ALTER\s+(?:TABLE|SEQUENCE|TYPE)|DROP\s+(?:TABLE|INDEX|TRIGGER|SEQUENCE|TYPE)|INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?"/i;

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
  kind:
    | 'create-table'
    | 'create-index'
    | 'create-function'
    | 'create-type'
    | 'create-sequence'
    | 'alter-table'
    | 'alter-type'
    | 'alter-sequence'
    | 'drop-table'
    | 'drop-index'
    | 'drop-function'
    | 'drop-type'
    | 'reference'
    | 'dml';
  name: string;
  text: string;
}

const IF_EXISTS = String.raw`(?:IF\s+(?:NOT\s+)?EXISTS\s+)?`;
const IDENT = '([a-z_][a-z0-9_]*)';

function upBody(source: string): string {
  const start = source.indexOf('async up');
  if (start < 0) throw new Error('migration has no up()');
  const end = source.indexOf('async down');
  return source.slice(start, end > start ? end : undefined);
}

function statementsIn(body: string): Statement[] {
  const found: Statement[] = [];
  const push = (at: number, kind: Statement['kind'], name: string, text: string) => {
    const lowered = name.toLowerCase();
    if (!lowered || RESERVED.has(lowered)) return;
    found.push({ at, kind, name: lowered, text: text.replace(/\s+/g, ' ').slice(0, 120) });
  };

  const simple: Array<[RegExp, Statement['kind']]> = [
    [new RegExp(String.raw`\bCREATE\s+TABLE\s+${IF_EXISTS}${IDENT}`, 'gi'), 'create-table'],
    [new RegExp(String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+${IF_EXISTS}${IDENT}`, 'gi'), 'create-index'],
    [new RegExp(String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+${IDENT}`, 'gi'), 'create-function'],
    [new RegExp(String.raw`\bCREATE\s+TYPE\s+${IDENT}`, 'gi'), 'create-type'],
    [new RegExp(String.raw`\bCREATE\s+SEQUENCE\s+${IF_EXISTS}${IDENT}`, 'gi'), 'create-sequence'],
    [new RegExp(String.raw`\bALTER\s+TABLE\s+${IF_EXISTS}${IDENT}`, 'gi'), 'alter-table'],
    [new RegExp(String.raw`\bALTER\s+TYPE\s+${IDENT}`, 'gi'), 'alter-type'],
    [new RegExp(String.raw`\bALTER\s+SEQUENCE\s+${IF_EXISTS}${IDENT}`, 'gi'), 'alter-sequence'],
    [new RegExp(String.raw`\bDROP\s+TABLE\s+${IF_EXISTS}${IDENT}`, 'gi'), 'drop-table'],
    [new RegExp(String.raw`\bDROP\s+INDEX\s+${IF_EXISTS}${IDENT}`, 'gi'), 'drop-index'],
    [new RegExp(String.raw`\bDROP\s+FUNCTION\s+${IF_EXISTS}${IDENT}`, 'gi'), 'drop-function'],
    [new RegExp(String.raw`\bDROP\s+TYPE\s+${IF_EXISTS}${IDENT}`, 'gi'), 'drop-type'],
    [new RegExp(String.raw`\bINSERT\s+INTO\s+${IDENT}`, 'gi'), 'dml'],
    [new RegExp(String.raw`\bUPDATE\s+${IDENT}`, 'gi'), 'dml'],
    [new RegExp(String.raw`\bDELETE\s+FROM\s+${IDENT}`, 'gi'), 'dml'],
    [new RegExp(String.raw`\bTRUNCATE\s+(?:TABLE\s+)?${IDENT}`, 'gi'), 'dml']
  ];
  for (const [pattern, kind] of simple) {
    for (let match = pattern.exec(body); match; match = pattern.exec(body)) push(match.index, kind, match[1], match[0]);
  }

  // Statements that name a table they attach to. The table is resolved through
  // search_path exactly like the object being created, so it must exist in
  // staging too — an index or trigger on a live-only table would land on the
  // live schema.
  const attached: RegExp[] = [
    new RegExp(String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+${IF_EXISTS}[a-z_][a-z0-9_]*[^;]{0,200}?\bON\s+(?:ONLY\s+)?${IDENT}`, 'gi'),
    new RegExp(
      String.raw`\bCREATE\s+(?:CONSTRAINT\s+)?TRIGGER\s+[a-z_][a-z0-9_]*[\s\S]{0,200}?\bON\s+(?:ONLY\s+)?${IDENT}`,
      'gi'
    ),
    new RegExp(String.raw`\bDROP\s+TRIGGER\s+${IF_EXISTS}[a-z_][a-z0-9_]*\s+ON\s+(?:ONLY\s+)?${IDENT}`, 'gi')
  ];
  for (const pattern of attached) {
    for (let match = pattern.exec(body); match; match = pattern.exec(body)) {
      push(match.index, 'reference', match[1], match[0]);
    }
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
  const functions = new Set<string>();
  const types = new Set<string>();
  const sequences = new Set<string>();
  const violations: string[] = [];

  for (const file of files) {
    const body = withoutComments(upBody(fs.readFileSync(path.join(SOURCE_DIR, file), 'utf8')));

    // No statement may name a schema, install an extension directly, create a
    // schema, or change privileges: those escape search_path isolation.
    for (const [pattern, reason] of [
      [/\bpublic\s*\./i, 'names the live schema explicitly'],
      [/\bCREATE\s+EXTENSION\b/i, 'installs an extension directly (use ensureOptionalExtension)'],
      [/\bCREATE\s+SCHEMA\b/i, 'creates a schema'],
      [/\b(?:GRANT|REVOKE)\b/i, 'changes privileges'],
      [QUOTED_TARGET, 'quotes a DDL/DML target, which this proof cannot follow']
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
        case 'create-function':
          functions.add(statement.name);
          break;
        case 'create-type':
          types.add(statement.name);
          break;
        case 'create-sequence':
          sequences.add(statement.name);
          break;
        case 'drop-index':
          if (!indexes.has(statement.name)) {
            violations.push(
              `${file}: ${statement.text} — index ${statement.name} is not created earlier in the replay, so it would resolve to a live index`
            );
          }
          break;
        case 'drop-function':
          if (!functions.has(statement.name)) {
            violations.push(
              `${file}: ${statement.text} — function ${statement.name} is not created earlier in the replay, so it would resolve to a live function`
            );
          }
          break;
        case 'alter-type':
        case 'drop-type':
          if (!types.has(statement.name)) {
            violations.push(
              `${file}: ${statement.text} — type ${statement.name} is not created earlier in the replay, so it would resolve to a live type`
            );
          }
          break;
        case 'alter-sequence':
          if (!sequences.has(statement.name)) {
            violations.push(
              `${file}: ${statement.text} — sequence ${statement.name} is not created earlier in the replay, so it would resolve to a live sequence`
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
          // `alter-table`, `reference` (the table an index or trigger attaches
          // to) and DML all resolve a table through search_path.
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
