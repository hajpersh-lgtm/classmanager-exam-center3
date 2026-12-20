'use strict';
/*
 * Startup / migration separation.
 *
 * A container start, restart or recreation must never apply pending database
 * migrations. Migrations are an explicit, separately approved operator step
 * (`node dist/database/run-migrations.js`). These tests are static: they read
 * the shipped files and never connect to a database or run a migration.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('the container entrypoint never applies migrations', () => {
  const start = read('deploy/start.sh');
  assert.equal(/run-migrations/.test(start), false, 'deploy/start.sh must not invoke the migration runner');
  assert.equal(/npm run migrate/.test(start), false, 'deploy/start.sh must not invoke npm run migrate');
  assert.match(start, /node \/app\/backend\/dist\/main\.js/, 'the API must still be started');
  assert.match(start, /nginx -g 'daemon off;'/, 'nginx must still be started');
});

test('the entrypoint keeps its signal handling and valid shell syntax', () => {
  const start = read('deploy/start.sh');
  assert.match(start, /trap 'kill -TERM "\$api_pid" "\$nginx_pid"/, 'SIGTERM must reach both processes');
  assert.match(start, /wait -n "\$api_pid" "\$nginx_pid"/, 'the container must stop when either process exits');

  const result = spawnSync('bash', ['-n', path.join(root, 'deploy/start.sh')], { encoding: 'utf8' });
  assert.equal(result.error, undefined, 'bash must be available to parse the entrypoint');
  assert.equal(result.status, 0, result.stderr);
});

test('the production image starts only the entrypoint', () => {
  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /CMD \["\/usr\/local\/bin\/cmec-start"\]/);
  assert.equal(/run-migrations/.test(dockerfile), false, 'the image must not run migrations at startup');
  assert.match(
    dockerfile,
    /HEALTHCHECK[\s\S]*\/api\/v1\/health\/ready/,
    'the readiness health check must stay in place'
  );
});

test('the explicit migration runner is still available', () => {
  const pkg = JSON.parse(read('backend/package.json'));
  assert.equal(pkg.scripts.migrate, 'node dist/database/run-migrations.js');
  assert.equal(fs.existsSync(path.join(root, 'backend/src/database/run-migrations.ts')), true);
  assert.match(
    read('Dockerfile'),
    /COPY --from=build \/app\/backend\/dist \.\/backend\/dist/,
    'the compiled runner must ship in the image'
  );
});

test('no application startup path invokes the migration runner', () => {
  const allowed = new Set([
    'backend/package.json', // the documented explicit command, never a startup hook
    'backend/src/database/run-migrations.ts', // the runner itself calls dataSource.runMigrations
    'deploy/cpanel/migrate.sh', // the legacy cPanel one-shot operator command; never a startup path
    'deploy/cpanel/migration-runner.mjs', // the separately approved artifact runner; never an application startup path
    // These two only assert that the compiled runner exists in the release
    // (the cPanel build's runtime-tree check) and in CI. Neither executes it.
    'deploy/cpanel/build.sh',
    '.github/workflows/ci.yml',
    // The release packager lists the compiled runner among the files a release
    // must contain; it never spawns it.
    'tools/package-cpanel-release.mjs'
  ]);
  const skipDirs = new Set(['node_modules', '.git', 'dist', 'docs', 'tests', 'backend/dist', 'test']);
  const offenders = [];

  // Strip comments: mentioning the runner in documentation is fine, invoking it is not.
  const stripComments = (text) =>
    text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (rel === 'CHANGELOG.md') continue;
      if (!/\.(js|mjs|cjs|ts|json|sh|ya?ml|Dockerfile)$/.test(entry.name) && entry.name !== 'Dockerfile') continue;
      if (fs.statSync(abs).size > 1024 * 1024) continue;
      const code = stripComments(fs.readFileSync(abs, 'utf8'));
      if (/run-migrations|runMigrations\s*\(|npm run migrate/.test(code) && !allowed.has(rel)) {
        offenders.push(rel);
      }
    }
  }

  walk(root);
  assert.deepEqual(offenders, [], 'only the explicit runner command may invoke the migration runner');
});

test('TypeORM never migrates or synchronizes on its own', () => {
  const appModule = read('backend/src/app.module.ts');
  assert.match(appModule, /migrationsRun:\s*false/);
  assert.match(appModule, /synchronize:\s*false/);
  assert.equal(/migrationsRun:\s*true/.test(appModule), false);
  assert.match(read('backend/src/database/data-source.ts'), /synchronize:\s*false/);
});

test('startup still fails safely when required configuration is missing', () => {
  const main = read('backend/src/main.ts');
  assert.match(main, /assertConfig\(\)/, 'the API must validate configuration before listening');
  const config = read('backend/src/config.ts');
  assert.match(config, /DATABASE_URL is not configured/);
  assert.match(config, /NATIONAL_CODE_HMAC_KEY/);
  assert.match(config, /NATIONAL_CODE_ENC_KEY/);
});

test('no committed compose file applies migrations on startup', () => {
  const composeFiles = fs.readdirSync(root).filter((name) => /^docker-compose.*\.ya?ml$/.test(name));
  for (const file of composeFiles) {
    assert.equal(/run-migrations/.test(read(file)), false, `${file} must not apply migrations on startup`);
  }
});
