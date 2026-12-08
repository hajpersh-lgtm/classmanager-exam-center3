'use strict';
/*
 * cPanel/LiteSpeed deployment assets.
 *
 * Static checks only: they read the shipped files and run the shell scripts'
 * syntax check. Nothing here connects to a host, a database or Passenger.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('the cPanel entrypoint starts the API and never migrates', () => {
  const server = read('deploy/cpanel/server.js');
  assert.match(server, /require\(path\.join\(appRoot, 'backend', 'dist', 'main\.js'\)\)/);
  assert.match(server, /CMEC_STATIC_ROOT/);
  assert.match(server, /CMEC_REPO_ROOT/);
  assert.equal(/run-migrations/.test(server), false, 'the startup file must not apply migrations');
  assert.equal(/nginx/.test(server), false, 'the cPanel path must not need nginx');
  const syntax = spawnSync('node', ['--check', path.join(root, 'deploy/cpanel/server.js')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test('the cPanel build produces both artifacts and keeps production dependencies only', () => {
  const build = read('deploy/cpanel/build.sh');
  assert.match(build, /node tools\/build-frontend\.mjs/);
  assert.match(build, /npm run build/);
  assert.match(build, /npm prune --omit=dev/);
  assert.equal(/run-migrations/.test(build), false, 'a build must not migrate');
  const syntax = spawnSync('sh', ['-n', path.join(root, 'deploy/cpanel/build.sh')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test('the migration script refuses to run without an explicit confirmation', () => {
  const migrate = read('deploy/cpanel/migrate.sh');
  assert.match(migrate, /run-migrations\.js/);
  const syntax = spawnSync('sh', ['-n', path.join(root, 'deploy/cpanel/migrate.sh')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);

  const refused = spawnSync('sh', [path.join(root, 'deploy/cpanel/migrate.sh')], { encoding: 'utf8' });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /--yes/);
  assert.match(refused.stderr, /backup/i);
});

test('the cPanel scripts are executable', () => {
  for (const file of ['deploy/cpanel/build.sh', 'deploy/cpanel/migrate.sh', 'deploy/cpanel/server.js']) {
    const mode = fs.statSync(path.join(root, file)).mode;
    assert.ok(mode & 0o111, file + ' must be executable');
  }
});

test('serving the page in-process stays opt-in, so the image is unchanged', () => {
  const main = read('backend/src/main.ts');
  assert.match(main, /if \(config\.staticRoot\) \{\s*installStaticFrontend/);
  const config = read('backend/src/config.ts');
  assert.match(config, /process\.env\.CMEC_STATIC_ROOT \? path\.resolve\(process\.env\.CMEC_STATIC_ROOT\) : ''/);
  // A Passenger application hands over a socket path; a normal process a number.
  assert.match(main, /!\//);
  assert.match(main, /\^\\d\+\$/);
});

test('the cPanel runbook documents the required decisions', () => {
  const doc = read('docs/DEPLOYMENT-CPANEL.md');
  for (const needle of [
    'exam.xdars.ir',
    'deploy/cpanel/server.js',
    'deploy/cpanel/build.sh',
    'deploy/cpanel/migrate.sh',
    'NATIONAL_CODE_HMAC_KEY',
    'NATIONAL_CODE_ENC_KEY',
    'DATABASE_URL',
    'APP_ORIGIN',
    'TRUST_PROXY',
    'pg_dump',
    'What must still be verified on the host'
  ]) {
    assert.ok(doc.includes(needle), 'the runbook must cover ' + needle);
  }
  // Only placeholder credentials may appear: never a real database password.
  const connectionStrings = doc.match(/postgres:\/\/[^:\s]+:[^@\s]+@/g) || [];
  for (const url of connectionStrings) {
    assert.match(url, /:(PASSWORD|<[^>]+>)@/, 'the runbook may only show placeholder credentials: ' + url);
  }
});
