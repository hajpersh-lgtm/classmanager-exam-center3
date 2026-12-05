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
