import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MIGRATIONS } from '../database/migrations';

/**
 * Migration registry consistency.
 *
 * The application (TypeOrmModule) and `npm run migrate` used to keep two hand
 * written lists, and the HTML5 migration (1700000000700) was missing from the
 * application one. Both now read `MIGRATIONS`; these tests keep it that way.
 */
const compiledDir = path.join(__dirname, '..', 'database', 'migrations');
const repoRoot = path.resolve(__dirname, '../../..');

function migrationFiles(): string[] {
  return fs
    .readdirSync(compiledDir)
    .filter((name) => /^\d{13}-.+\.js$/.test(name))
    .sort();
}

function classOf(file: string): any {
  const exported = require(path.join(compiledDir, file));
  const classes = Object.values(exported) as any[];
  assert.equal(classes.length, 1, `${file} must export exactly one migration class`);
  return classes[0];
}

test('every migration file is registered exactly once, in timestamp order', () => {
  const files = migrationFiles();
  assert.ok(files.length >= 8, 'the migration directory must be found');

  const registered = MIGRATIONS.map((migration: any) => migration.name);
  assert.equal(new Set(registered).size, registered.length, 'no migration is registered twice');

  let previousIndex = -1;
  for (const file of files) {
    const migration = classOf(file);
    assert.equal(new migration().name, migration.name, `${file} keeps its recorded migration name`);
    const index = registered.indexOf(migration.name);
    assert.notEqual(index, -1, `${file} (${migration.name}) is missing from MIGRATIONS`);
    assert.ok(index > previousIndex, `${file} is out of order in MIGRATIONS`);
    previousIndex = index;
  }
  assert.equal(registered.length, files.length, 'MIGRATIONS contains no migration without a file');
});

test('no migration requires a contrib extension or superuser rights', () => {
  // A shared cPanel host ships PostgreSQL without every contrib package and
  // never grants superuser. `gen_random_uuid()` is core since PostgreSQL 13, so
  // no migration may ask for `pgcrypto`; an optional extension goes through
  // `ensureOptionalExtension()`, which survives a missing extension or a missing
  // privilege instead of aborting the migration.
  for (const file of migrationFiles()) {
    // Statements only: the comments explain this very rule and name the extensions.
    const source = fs
      .readFileSync(path.join(compiledDir, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    assert.equal(/CREATE EXTENSION/i.test(source), false, `${file} must not run CREATE EXTENSION directly; use ensureOptionalExtension()`);
    assert.equal(
      /pgcrypto|uuid-ossp|uuid_generate/i.test(source),
      false,
      `${file} must not depend on a contrib extension for UUIDs`
    );
    assert.equal(
      /\bSUPERUSER\b|ALTER SYSTEM|CREATE ROLE|CREATE USER\b/i.test(source),
      false,
      `${file} must not need superuser rights`
    );
  }
});

test('the application and the migration runner share one registry', () => {
  for (const relative of ['backend/src/app.module.ts', 'backend/src/database/data-source.ts']) {
    const source = fs.readFileSync(path.join(repoRoot, relative), 'utf8');
    assert.match(source, /migrations:\s*MIGRATIONS/, `${relative} must use the shared registry`);
    assert.equal(
      /from '\.\/(?:database\/)?migrations\/\d{13}-/.test(source),
      false,
      `${relative} must not import individual migrations`
    );
  }
});
