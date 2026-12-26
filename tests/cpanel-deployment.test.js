'use strict';
/*
 * cPanel/LiteSpeed deployment assets.
 *
 * Static checks read the shipped files and run the shell scripts' syntax check.
 * The build test runs deploy/cpanel/build.sh against a stub node/npm in a
 * throwaway tree, from a foreign working directory with the npm settings a
 * cPanel nodevenv exports — the situation that produced
 * "ENOENT .../nodevenv/<app>/<version>/lib/package.json" on the host.
 * Nothing here connects to a host, a database or Passenger.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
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
  assert.match(build, /tools\/build-frontend\.mjs/);
  assert.match(build, /npm ci/i, 'installs must stay lockfile-pinned: never swap npm ci for npm install');
  assert.equal(/run_npm [^\n]*\binstall\b/.test(build), false, 'npm install must never replace npm ci');
  assert.match(build, /--include=dev/, 'the build needs tsc/terser even when NODE_ENV=production is exported');
  assert.match(build, /prune --omit=dev/);
  assert.equal(/(exec|\$NODE_BIN)[^\n]*run-migrations/.test(build), false, 'a build must not run migrations');
  const syntax = spawnSync('sh', ['-n', path.join(root, 'deploy/cpanel/build.sh')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test('the cPanel build never depends on the caller\'s directory or npm environment', () => {
  const build = read('deploy/cpanel/build.sh');
  // Project root from the script's own location, not $PWD.
  assert.match(build, /APP_ROOT=\$\(CDPATH= cd -- "\$\(dirname -- "\$0"\)\/\.\.\/\.\." && pwd\)/);
  // npm that ships next to the running node, called directly.
  assert.match(build, /lib",\s*"node_modules",\s*"npm",\s*"bin",\s*"npm-cli\.js"/);
  assert.match(build, /CMEC_NODE_BIN/);
  assert.match(build, /CMEC_NPM_CLI/);
  // The nodevenv settings that redirect npm to the virtualenv are dropped.
  for (const name of ['npm_config_prefix', 'npm_config_global', 'npm_config_local_prefix']) {
    assert.ok(build.includes('-u ' + name), 'the build must unset ' + name);
  }
  // ... and every command names the project explicitly.
  assert.match(build, /--prefix "\$project"/);
  assert.match(build, /--location=project/);
});

test('the cPanel build keeps the runtime files src/core and deploy/csp.js in the release', () => {
  const build = read('deploy/cpanel/build.sh');
  for (const module of ['util', 'scoring', 'schema', 'taxonomy', 'grading', 'game-engine', 'html5-package', 'html5-prompt']) {
    assert.ok(
      build.includes('src/core/$module.js') || build.includes(module + '.js'),
      'the build must check src/core/' + module + '.js'
    );
  }
  assert.ok(build.includes('deploy/csp.js'), 'the build must check deploy/csp.js');
  assert.match(build, /backend\/dist\/database\/run-migrations\.js/);
  assert.match(build, /require_file public\/index\.html/);
  assert.match(build, /app_asset=\$\(sed -n/);
  assert.match(build, /public\/assets\/\$app_asset/);
  assert.doesNotMatch(build, /require_file public\/assets\/app\.js/);
  assert.match(build, /require_file backend\/dist\/main\.js/);
});

/*
 * Builds a throwaway project tree whose deploy/cpanel/build.sh is the real one
 * and whose node/npm are stubs that record what they were asked to do.
 */
function makeBuildSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-cpanel-build-'));
  const project = path.join(dir, 'xdars');
  const bin = path.join(dir, 'bin');
  const npmCli = path.join(dir, 'npm-cli.js');
  const log = path.join(dir, 'calls.log');
  const frontendBuild = path.join(dir, 'frontend.build');

  fs.mkdirSync(path.join(project, 'deploy', 'cpanel'), { recursive: true });
  fs.mkdirSync(path.join(project, 'src', 'core'), { recursive: true });
  fs.mkdirSync(path.join(project, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(project, 'backend', 'package.json'), '{"name":"stub-backend"}\n');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(frontendBuild, { recursive: true });
  fs.writeFileSync(path.join(project, 'deploy', 'cpanel', 'build.sh'), read('deploy/cpanel/build.sh'));
  fs.chmodSync(path.join(project, 'deploy', 'cpanel', 'build.sh'), 0o755);
  fs.writeFileSync(path.join(project, 'deploy', 'csp.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(project, 'deploy', 'cpanel', 'server.js'), '// stub\n');
  for (const module of ['util', 'scoring', 'schema', 'taxonomy', 'grading', 'game-engine', 'html5-package', 'html5-prompt']) {
    fs.writeFileSync(path.join(project, 'src', 'core', module + '.js'), '// stub\n');
  }
  fs.writeFileSync(npmCli, '// stub npm cli\n');
  fs.writeFileSync(log, '');

  // A node stub: answers the version and npm-cli probes, runs the frontend
  // build, and records every npm call with the directory and project it got.
  fs.writeFileSync(
    path.join(bin, 'node'),
    [
      '#!/bin/sh',
      'log=${FAKE_LOG:?}',
      'if [ "$1" = "-e" ] || [ "$1" = "-p" ]; then printf "%s" "$FAKE_NPM_CLI"; exit 0; fi',
      'if [ "$1" = "--version" ]; then printf "%s\\n" "${FAKE_NODE_VERSION:-v24.0.0-stub}"; exit 0; fi',
      'if [ "$1" = "tools/build-frontend.mjs" ]; then',
      '  printf "frontend\\t%s\\n" "$PWD" >> "$log"',
      '  mkdir -p public/assets public/src/styles public/src/assets',
      '  app_asset=app.0123456789abcdef.js',
      '  katex_asset=katex.abcdef0123456789.js',
      '  printf "<html><body><script src=\\"/assets/%s\\"></script></body></html>\\n" "$app_asset" > public/index.html',
      '  printf "/* deferred */ \x27/assets/%s\x27" "$katex_asset" > "public/assets/$app_asset"',
      '  printf "/* katex */" > "public/assets/$katex_asset"',
      "  cat > public/.htaccess <<'EOF'",
      '  <IfModule mod_headers.c>',
      '      <FilesMatch "\\.[a-f0-9]{16}\\.(js|css)$">',
      '          Header set Cache-Control "no-cache"',
      '          Header set Cache-Control "public, max-age=31536000, immutable"',
      '      </FilesMatch>',
      '  </IfModule>',
      'EOF',
      '  exit 0',
      'fi',
      'if [ "$1" = "$FAKE_NPM_CLI" ]; then',
      '  shift',
      '  project=""',
      '  prev=""',
      '  for arg in "$@"; do',
      '    if [ "$prev" = "--prefix" ]; then project=$arg; fi',
      '    prev=$arg',
      '  done',
      '  printf "npm\\t%s\\t%s\\t%s\\n" "$PWD" "$project" "$*" >> "$log"',
      '  case "$1" in',
      '    ci) mkdir -p "$project/node_modules/@nestjs/core" "$project/node_modules/typeorm" "$project/node_modules/typescript" ;;',
      '    run) if [ "${FAKE_SKIP_DIST:-}" != "1" ]; then mkdir -p "$project/dist/database"; printf "// main\\n" > "$project/dist/main.js"; printf "// migrate\\n" > "$project/dist/database/run-migrations.js"; fi ;;',
      '    prune) rm -rf "$project/node_modules/typescript" ;;',
      '  esac',
      '  exit 0',
      'fi',
      'exit 0',
      ''
    ].join('\n')
  );
  fs.chmodSync(path.join(bin, 'node'), 0o755);

  return { dir, project, bin, npmCli, log };
}

test('the cPanel build runs from a foreign cwd with a nodevenv environment exported', () => {
  const sandbox = makeBuildSandbox();
  const result = spawnSync('sh', [path.join(sandbox.project, 'deploy', 'cpanel', 'build.sh')], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: sandbox.bin + ':/usr/bin:/bin',
      // Resolve the disposable Node stub directly; do not depend on host PATH semantics.
      CMEC_NODE_BIN: path.join(sandbox.bin, 'node'),
      FAKE_LOG: sandbox.log,
      FAKE_NPM_CLI: sandbox.npmCli,
      // What cPanel's Node.js Selector leaves in the environment.
      npm_config_prefix: '/home/xdars/nodevenv/xdars-node-test/24',
      npm_config_global: 'true',
      NODE_ENV: 'production'
    }
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);

  const calls = fs.readFileSync(sandbox.log, 'utf8').trim().split('\n');
  // The `npm --version` probe is not a build step.
  const npmCalls = calls.filter((line) => line.startsWith('npm\t') && !line.includes('\t--version'));
  assert.equal(npmCalls.length, 4, 'expected ci, ci, build and prune:\n' + calls.join('\n'));

  for (const line of npmCalls) {
    const [, cwd, project, args] = line.split('\t');
    assert.equal(cwd, project, 'npm must run inside the project it installs: ' + line);
    assert.ok(project === sandbox.project || project === path.join(sandbox.project, 'backend'), 'unexpected project: ' + project);
    assert.ok(args.includes('--location=project'), 'a global npm setting must not win: ' + line);
  }
  const [rootCi, backendCi, backendBuild, backendPrune] = npmCalls.map((line) => line.split('\t'));
  assert.equal(rootCi[2], sandbox.project);
  assert.ok(rootCi[3].startsWith('ci '), rootCi[3]);
  assert.ok(rootCi[3].includes('--include=dev'), rootCi[3]);
  assert.equal(backendCi[2], path.join(sandbox.project, 'backend'));
  assert.ok(backendBuild[3].includes('run build'), backendBuild[3]);
  assert.ok(backendPrune[3].includes('prune --omit=dev'), backendPrune[3]);

  const frontend = calls.find((line) => line.startsWith('frontend\t'));
  assert.ok(frontend, 'the frontend build must run');
  assert.equal(frontend.split('\t')[1], sandbox.project, 'the frontend build must run in the project root');

  // The stub created them; the real script checks them, so a release that
  // loses src/core or deploy/csp.js cannot pass the build.
  assert.ok(fs.existsSync(path.join(sandbox.project, 'public', 'index.html')));
  assert.ok(fs.existsSync(path.join(sandbox.project, 'backend', 'dist', 'main.js')));
  assert.equal(fs.existsSync(path.join(sandbox.project, 'node_modules')), false, 'build-only dependencies must not stay');
});

test('the cPanel build refuses a Node.js older than 22 before doing any work', () => {
  const build = read('deploy/cpanel/build.sh');
  // The guard reads the version the resolved binary actually reports, so a
  // stale nodevenv is caught instead of producing a confusing tsc error later.
  assert.match(build, /NODE_VERSION=\$\("\$NODE_BIN" --version/);
  assert.match(build, /-lt 22/);
  assert.match(build, /Node\.js 22 or newer/);

  const sandbox = makeBuildSandbox();
  const result = spawnSync('sh', [path.join(sandbox.project, 'deploy', 'cpanel', 'build.sh')], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: sandbox.bin + ':/usr/bin:/bin',
      // Resolve the disposable Node stub directly; do not depend on host PATH semantics.
      CMEC_NODE_BIN: path.join(sandbox.bin, 'node'),
      FAKE_LOG: sandbox.log,
      FAKE_NPM_CLI: sandbox.npmCli,
      FAKE_NODE_VERSION: 'v20.11.1',
      npm_config_prefix: '/home/xdars/nodevenv/xdars-node-test/20'
    }
  });
  assert.notEqual(result.status, 0, 'Node.js 20 must be refused');
  assert.match(result.stderr, /Node\.js v20\.11\.1 is too old/);
  assert.match(result.stderr, /22 or newer/);
  assert.equal(fs.readFileSync(sandbox.log, 'utf8').trim(), '', 'nothing may be installed or built before the version guard');
  assert.equal(fs.existsSync(path.join(sandbox.project, 'node_modules')), false);
});

test('the cPanel build fails loudly when the API was not compiled', () => {
  const sandbox = makeBuildSandbox();
  const result = spawnSync('sh', [path.join(sandbox.project, 'deploy', 'cpanel', 'build.sh')], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: sandbox.bin + ':/usr/bin:/bin',
      // Resolve the disposable Node stub directly; do not depend on host PATH semantics.
      CMEC_NODE_BIN: path.join(sandbox.bin, 'node'),
      FAKE_LOG: sandbox.log,
      FAKE_NPM_CLI: sandbox.npmCli,
      FAKE_SKIP_DIST: '1',
      npm_config_prefix: '/home/xdars/nodevenv/xdars-node-test/24'
    }
  });
  assert.notEqual(result.status, 0, 'a build without backend/dist/main.js must fail');
  assert.match(result.stderr, /backend\/dist\/main\.js/);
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

test('the production environment example lists every required variable', () => {
  const example = read('.env.production.example');
  for (const name of [
    'NODE_ENV',
    'PORT',
    'DATABASE_URL',
    'APP_ORIGIN',
    'ACCESS_TOKEN_MINUTES',
    'REFRESH_TOKEN_DAYS',
    'TRUST_PROXY',
    'COOKIE_SAMESITE',
    'SUPER_ADMIN_BOOTSTRAP_SECRET',
    'NATIONAL_CODE_HMAC_KEY',
    'NATIONAL_CODE_ENC_KEY',
    'GAME_CONTENT_TOKEN_CLEANUP_MINUTES',
    'CMEC_REPO_ROOT',
    'CMEC_STATIC_ROOT',
    'AI_PROVIDER',
    'AI_MODEL',
    'AI_API_KEY',
    'AI_TIMEOUT_MS',
    'AI_PROVIDER_SETTINGS',
    'AI_DAILY_REQUEST_LIMIT'
  ]) {
    assert.match(example, new RegExp('^#?\\s*' + name + '=', 'm'), '.env.production.example must list ' + name);
  }
  // CMEC_STATIC_ROOT is set by the Passenger startup file; the example says so.
  assert.match(example, /deploy\/cpanel\/server\.js sets both CMEC_REPO_ROOT and CMEC_STATIC_ROOT/);
  assert.match(example, /CMEC_STATIC_ROOT=\/home\/<CPANEL_USER>\/xdars\/public/);
  // Only placeholder credentials: never a real database password.
  for (const line of example.match(/^\s*[A-Z0-9_]+=(.+)$/gm) || []) {
    const value = line.split('=')[1];
    if (/postgres(ql)?:\/\//.test(value)) {
      const credentials = (/^postgres(ql)?:\/\/([^@/]+)@/.exec(value) || [])[2] || '';
      const placeholder =
        credentials === 'USER:PASSWORD' ||
        credentials === 'user:pass' ||
        /\*{3,}/.test(credentials) ||
        /^<[^>]+>$/.test(credentials);
      assert.ok(placeholder, 'the example may only show placeholder credentials: ' + line);
    }
  }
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
    'nodevenv',
    'npm ci',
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


test('production publishing is manual, CI-gated, FTPS-only, and never runs migrations', () => {
  const workflow = read('.github/workflows/publish.yml');
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /confirm_production_deploy/);
  assert.match(workflow, /migration_preapproved/);
  assert.ok(workflow.includes('node tools/wait-for-successful-ci.mjs'), 'publish waits for exact-commit CI instead of failing on a timing race');
  assert.equal(/^\s+(push|pull_request):/m.test(workflow), false, 'production must never deploy on push or pull request');
  assert.equal(/run-migrations\.js|migrate\.sh/.test(workflow), false, 'the publish workflow must never execute migrations');
  assert.match(workflow, /group: xdars-production-publish/, 'one publish at a time');

  // The migration gate is a diff of the migration files against the deployed
  // commit, never a count of every migration the package happens to carry. The
  // diff, the ancestry check and the fetch live in the tested baseline resolver.
  const baselineTool = read('tools/resolve-migration-baseline.mjs');
  assert.match(workflow, /node tools\/resolve-migration-baseline\.mjs/, 'the gate uses the tested baseline resolver');
  assert.match(baselineTool, /backend\/src\/database\/migrations/, 'the migration gate diffs the migration files');
  assert.match(workflow, /BASELINE_UNKNOWN/, 'an unknown baseline is reported and treated as High Risk');
  assert.match(baselineTool, /--is-ancestor/, 'the baseline must be an ancestor of the published commit');
  assert.equal(
    /manifest\.migrations\s*[!=]==?\s*["']?0/.test(workflow),
    false,
    'the gate must not count every migration in the package',
  );

  // A dry run validates a package; it is never a successful publish, and only a
  // report for this exact commit and this exact workflow run is trusted.
  assert.match(workflow, /EXPECTED_WORKFLOW_RUN/, 'the report must be matched to the current workflow run');
  assert.match(workflow, /r\.commit===process\.argv\[2\]&&r\.workflowRun===process\.argv\[3\]/, 'commit and run id must both match');
  assert.match(workflow, /rm -f report\.json/, 'a stale report is removed before the upload');
  assert.match(workflow, /dry_run\)/, 'a dry-run result is handled explicitly');
  assert.match(workflow, /deployed\.json/, 'the baseline is read from the agent mirror, not from its state inside the agent root');

  // The host has no SSH: the only remote transport is the chrooted FTPS account.
  assert.equal(/(^|\n)\s*(ssh|scp)\s/.test(workflow), false, 'the publish workflow must not run ssh or scp');
  assert.equal(/StrictHostKeyChecking|ssh-agent|ssh-keyscan|ssh_private_key/i.test(workflow), false, 'no SSH transport may come back');
  assert.match(workflow, /secrets\.FTP_SERVER/);
  assert.match(workflow, /secrets\.FTP_USERNAME/);
  assert.match(workflow, /secrets\.FTP_PASSWORD/);
  assert.match(workflow, /secrets\.FTP_PORT/);
  assert.match(workflow, /set ftp:ssl-force true/, 'explicit FTPS is mandatory');
  assert.match(workflow, /set ssl:verify-certificate true/, 'the FTP certificate must be verified');
  assert.match(workflow, /LFTP_PASSWORD/, 'the password travels through the environment, never the command line');
  assert.equal(/password[^\n]*ftp:\/\//i.test(workflow), false, 'no credential may appear inside a URL');

  // The symlink-era script is gone: it would rewrite `current`, which this host forbids.
  assert.equal(fs.existsSync(path.join(root, 'deploy/cpanel/deploy-release.sh')), false, 'the symlink-based release script must not come back');

  const agent = read('deploy/cpanel/agent/apply-release.mjs');
  const syntax = spawnSync('node', ['--check', path.join(root, 'deploy/cpanel/agent/apply-release.mjs')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  assert.match(agent, /health\/ready/);
  assert.match(agent, /tmp', 'restart\.txt'|restart\.txt/);
  assert.match(agent, /rolled_back/);
  assert.match(agent, /nodevenv\/xdars\/24\/bin\/node/, 'the runbook command must name the cPanel Node.js binary');
  assert.match(agent, /xdars-deploy-agent/, 'the agent is installed outside the FTP chroot');
  assert.match(agent, /agentContainmentProblem/, 'the agent refuses to run from inside the FTP staging root');
  assert.equal(/run-migrations\.js|migrate\.sh/.test(agent), false, 'the agent must never run migrations');
  assert.equal(/\bcurrent\b\s*(symlink|link)/i.test(agent), false, 'the agent must not depend on a `current` symlink');

  const doc = read('docs/APPROVED-PUBLISHING.md');
  assert.match(doc, /FTP_SERVER/);
  assert.match(doc, /FTP_PASSWORD/);
  assert.match(doc, /never deploys by itself/);
  assert.match(doc, /apply-release\.mjs/);
  assert.equal(/CPANEL_SSH_PRIVATE_KEY/.test(doc), false, 'the runbook must not require an SSH key');
});
