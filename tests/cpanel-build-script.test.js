#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const scriptPath = path.join(__dirname, '..', 'deploy', 'cpanel', 'build.sh');
const script = fs.readFileSync(scriptPath, 'utf8');

test('cPanel build script has valid POSIX shell syntax', () => {
  const result = spawnSync('sh', ['-n', scriptPath], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('the cPanel build requires the generated LiteSpeed static cache policy', () => {
  assert.ok(script.includes('require_file public/.htaccess'));
  assert.match(script, /Header set Cache-Control "no-cache"/);
  assert.match(script, /Header set Cache-Control "public, max-age=31536000, immutable"/);
  assert.match(script, /fingerprinted deferred KaTeX vendor/);
  assert.match(script, /katex_asset=\$\(grep -oE/);
});

test('the cPanel build follows the fingerprinted app URL from public/index.html', () => {
  assert.ok(script.includes('app_asset=$(sed -n'), 'the build extracts the fingerprinted app asset');
  assert.ok(script.includes('$APP_ROOT/public/assets/$app_asset'), 'the referenced app asset must exist');
  assert.doesNotMatch(script, /require_file public\/assets\/app\.js/);
});

test('npm environment overrides are split across valid continued lines', () => {
  assert.match(
    script,
    /NPM_ENV_UNSET="-u npm_config_prefix[^\n]*\\\n-u npm_config_local_prefix[^\n]*\\\n-u NPM_CONFIG_PREFIX[^\n]*\\\n-u NPM_CONFIG_LOCAL_PREFIX/
  );
  assert.doesNotMatch(script, /NPM_CONFIG_GLOBALCONFIG\\\n-u NPM_CONFIG_LOCAL_PREFIX/);
});

test('run_npm keeps npm arguments separate from project options', () => {
  assert.match(
    script,
    /"\$NODE_BIN" "\$NPM_CLI" "\$@" --prefix "\$project" --location=project/
  );
  assert.doesNotMatch(
    script,
    /"\$NODE_BIN" "\$NPM_CLI" "\$@"--prefix/
  );
});

test('build root is derived from the script location, not the caller cwd', () => {
  assert.match(script, /dirname -- "\$0"\)\/\.\.\/\.\./);
  assert.doesNotMatch(script, /APP_ROOT=\$PWD/);
});
