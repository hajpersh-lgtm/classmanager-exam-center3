'use strict';
/*
 * Packaging security for the release ZIP.
 *
 * `tools/package-release.mjs` must never ship a local secret, key material, a
 * credential store, a database dump, a backup, a log or anything reached through
 * a symlink — while still shipping the application source and the committed
 * `*.example` templates an operator needs. `.gitignore` is not the boundary, so
 * this is checked against the archive the tool really produces.
 *
 * Every fixture is built in the OS temp directory from placeholder values: no
 * real credential appears here, and the test asserts that no placeholder from a
 * forbidden file ever reaches the archive or the packager's output.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readZip } = require('./support/zip-read');

const PACKAGER = path.join(__dirname, '..', 'tools', 'package-release.mjs');
const VERSION = '9.9.9';
const RELEASE = 'xdars-' + VERSION;
const STANDALONE = 'Xdars_v' + VERSION + '.html';

// Two distinct markers: one for the templates that must ship, one for every
// file that must not. Seeing the second one anywhere is a failure.
const TEMPLATE = 'PLACEHOLDER-TEMPLATE-VALUE';
const SECRET = 'PLACEHOLDER-FORBIDDEN-VALUE';

// Files that must never appear in the package, with why they exist in the tree.
const FORBIDDEN = [
  '.env', // local secrets
  '.env.production',
  'backend/.env.local',
  'id_rsa', // private key and credential material
  'deploy/tls/server.key',
  'deploy/tls/ca.pem',
  'deploy/tls/client.p12',
  'credentials.json',
  'secrets.yml',
  '.npmrc',
  'ops/db-2026-12-15.sql', // dumps, backups, logs, temporary files
  'ops/site-backup.tar.gz',
  'ops/debug.log',
  'ops/scratch.tmp',
  'ops/local.sqlite3',
  'backups/old.sql',
];

// Files that must appear, byte for byte.
const REQUIRED = {
  'README.md': '# fixture readme\n',
  'index.html': '<!doctype html>\n<title>fixture</title>\n',
  'src/app.js': "module.exports = 'app';\n",
  'backend/src/server.js': "module.exports = 'server';\n",
  'deploy/cpanel/run.sh': '#!/bin/sh\necho run\n',
  'docs/RELEASE-NOTES.md': '# notes\n',
};

// Committed templates are documentation and stay.
const TEMPLATES = {
  '.env.example': 'NATIONAL_CODE_HMAC_KEY=' + TEMPLATE + '\n',
  '.env.production.example': 'NATIONAL_CODE_ENC_KEY=' + TEMPLATE + '\n',
  'backend/.env.example': 'DATABASE_URL=' + TEMPLATE + '\n',
};

function write(root, rel, body) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

/* Builds the fixture project and returns its root. `base` is its parent, i.e.
 * the directory outside the package root. */
function makeFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xdars-package-'));
  const root = path.join(base, 'project');
  fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
  // The real packager, copied in: the test exercises the shipped tool, not a
  // re-implementation of it.
  fs.copyFileSync(PACKAGER, path.join(root, 'tools', 'package-release.mjs'));

  write(root, 'package.json', JSON.stringify({ name: 'xdars-fixture', version: VERSION }) + '\n');
  write(root, 'src/core/version.js', "window.CM = {};\nCM.VERSION = '" + VERSION + "';\n");
  write(root, 'dist/' + STANDALONE, '<!doctype html>\n<title>fixture standalone</title>\n');

  Object.keys(REQUIRED).forEach((rel) => write(root, rel, REQUIRED[rel]));
  Object.keys(TEMPLATES).forEach((rel) => write(root, rel, TEMPLATES[rel]));

  write(root, '.env', 'NATIONAL_CODE_HMAC_KEY=' + SECRET + '-env\n');
  write(root, '.env.production', 'NATIONAL_CODE_HMAC_KEY=' + SECRET + '-production\n');
  write(root, 'backend/.env.local', 'DATABASE_URL=' + SECRET + '-local\n');
  write(root, 'id_rsa', SECRET + '-private-key\n');
  write(root, 'deploy/tls/server.key', SECRET + '-key\n');
  write(root, 'deploy/tls/ca.pem', SECRET + '-pem\n');
  write(root, 'deploy/tls/client.p12', SECRET + '-p12\n');
  write(root, 'credentials.json', '{ "token": "' + SECRET + '-credentials" }\n');
  write(root, 'secrets.yml', 'token: ' + SECRET + '-secrets\n');
  write(root, '.npmrc', '//registry.npmjs.org/:_authToken=' + SECRET + '-npm\n');
  write(root, 'ops/db-2026-12-15.sql', '-- ' + SECRET + '-dump\n');
  write(root, 'ops/site-backup.tar.gz', SECRET + '-archive\n');
  write(root, 'ops/debug.log', SECRET + '-log\n');
  write(root, 'ops/scratch.tmp', SECRET + '-tmp\n');
  write(root, 'ops/local.sqlite3', SECRET + '-sqlite\n');
  write(root, 'backups/old.sql', SECRET + '-backup-dir\n');

  return { base, root, zip: path.join(root, 'dist', RELEASE + '.zip') };
}

function pack(root) {
  return spawnSync(process.execPath, [path.join(root, 'tools', 'package-release.mjs')], {
    cwd: root,
    encoding: 'utf8',
  });
}

/* Packages the fixture and hands back the archive's entries by path inside the
 * release, i.e. without the leading `xdars-<version>/`. */
function packageFixture(fn) {
  const project = makeFixture();
  try {
    const result = pack(project.root);
    assert.equal(result.status, 0, 'the packager succeeds on the fixture: ' + result.stderr);
    const entries = new Map(
      readZip(fs.readFileSync(project.zip)).map((entry) => [
        entry.name.replace(new RegExp('^' + RELEASE + '/'), ''),
        entry.data,
      ]),
    );
    return fn({ project, entries, output: result.stdout + result.stderr });
  } finally {
    fs.rmSync(project.base, { recursive: true, force: true });
  }
}

test('no environment file, key, credential, dump, backup or log reaches the ZIP', () => {
  packageFixture(({ entries, output }) => {
    for (const rel of FORBIDDEN) {
      assert.equal(entries.has(rel), false, `${rel} must not be packaged`);
    }
    // A file could also arrive under another directory: check every basename.
    const basenames = [...entries.keys()].map((name) => path.posix.basename(name));
    for (const rel of FORBIDDEN) {
      assert.equal(
        basenames.includes(path.posix.basename(rel)),
        false,
        `${path.posix.basename(rel)} must not be packaged under any path`,
      );
    }
    // The content of an excluded file is never read, so its marker can appear in
    // neither the archive nor the packager's output.
    for (const [name, data] of entries) {
      assert.equal(data.includes(SECRET), false, `${name} carries the content of an excluded file`);
    }
    assert.equal(output.includes(SECRET), false, 'the packager never prints excluded content');
    // What was excluded is still reported by name, so an operator can see it.
    assert.match(output, /Excluded \d+ local-only path\(s\)/, 'the packager reports what it excluded');
    assert.match(output, /\.env \(an environment file that carries local secrets\)/);
  });
});

test('the committed templates and the legitimate source files still ship', () => {
  packageFixture(({ entries }) => {
    for (const [rel, body] of Object.entries(TEMPLATES)) {
      assert.equal(entries.has(rel), true, `${rel} is documentation and must be packaged`);
      assert.equal(entries.get(rel).toString('utf8'), body, `${rel} is packaged unchanged`);
    }
    for (const [rel, body] of Object.entries(REQUIRED)) {
      assert.equal(entries.has(rel), true, `${rel} must be packaged`);
      assert.equal(entries.get(rel).toString('utf8'), body, `${rel} is packaged unchanged`);
    }
    assert.equal(entries.has('package.json'), true);
    assert.equal(entries.has('src/core/version.js'), true);

    // Exactly one executable HTML, and it is the standalone build, byte for byte.
    const html = [...entries.keys()].filter((name) => /(^|\/)Xdars_v[^/]*\.html$/i.test(name));
    assert.deepEqual(html, [STANDALONE]);
    assert.equal(
      entries.get(STANDALONE).toString('utf8'),
      '<!doctype html>\n<title>fixture standalone</title>\n',
      'the packaged HTML is the standalone build',
    );

    // No entry may be absolute or climb out of the release directory.
    for (const name of entries.keys()) {
      assert.equal(name.startsWith('/'), false, `${name} is not absolute`);
      assert.equal(name.split('/').includes('..'), false, `${name} does not traverse`);
    }
  });
});

test('a symlink to a file outside the package root is refused', () => {
  const project = makeFixture();
  try {
    write(project.base, 'outside/secret-outside.txt', SECRET + '-outside\n');
    fs.symlinkSync(path.join('..', 'outside', 'secret-outside.txt'), path.join(project.root, 'link-out.txt'));

    const result = pack(project.root);
    assert.notEqual(result.status, 0, 'the packager refuses a symlink instead of following it');
    assert.match(result.stderr, /symlink in the package tree: link-out\.txt/);
    assert.equal(fs.existsSync(project.zip), false, 'no archive is written when a symlink is found');
    assert.equal((result.stdout + result.stderr).includes(SECRET), false, 'the link target is never read');
  } finally {
    fs.rmSync(project.base, { recursive: true, force: true });
  }
});

test('a symlink to a directory outside the package root is refused', () => {
  const project = makeFixture();
  try {
    write(project.base, 'outside/nested/also-outside.txt', SECRET + '-outside-dir\n');
    fs.symlinkSync(path.join('..', '..', 'outside'), path.join(project.root, 'deploy', 'link-dir'), 'dir');

    const result = pack(project.root);
    assert.notEqual(result.status, 0, 'the packager refuses a directory symlink');
    assert.match(result.stderr, /symlink in the package tree: deploy\/link-dir/);
    assert.equal(fs.existsSync(project.zip), false, 'no archive is written when a symlink is found');
    assert.equal((result.stdout + result.stderr).includes(SECRET), false, 'the linked directory is never read');
  } finally {
    fs.rmSync(project.base, { recursive: true, force: true });
  }
});

/* `dist/` is never walked (it is on the skip list), so the standalone build is
 * read on its own. That path used to have no symlink check at all: a linked
 * `dist` or a linked HTML published an external file as the release artifact. */
test('a dist directory that is a symlink to an external directory is refused', () => {
  const project = makeFixture();
  try {
    const outside = path.join(project.base, 'outside-dist');
    write(project.base, 'outside-dist/' + STANDALONE, '<!doctype html>\n<title>' + SECRET + '-fake-standalone</title>\n');
    fs.rmSync(path.join(project.root, 'dist'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(project.root, 'dist'), 'dir');

    const result = pack(project.root);
    assert.notEqual(result.status, 0, 'a symlinked dist/ is refused instead of followed');
    assert.match(result.stderr, /dist\/ must be a real directory/);
    assert.equal(fs.existsSync(project.zip), false, 'no archive is written');
    assert.equal(
      fs.existsSync(path.join(outside, RELEASE + '.zip')),
      false,
      'no archive is written into the linked directory either',
    );
    assert.equal((result.stdout + result.stderr).includes(SECRET), false, 'the external HTML is never read');
  } finally {
    fs.rmSync(project.base, { recursive: true, force: true });
  }
});

test('a standalone HTML that is a symlink to an external file is refused', () => {
  const project = makeFixture();
  try {
    const outside = path.join(project.base, 'outside-standalone.html');
    fs.writeFileSync(outside, '<!doctype html>\n<title>' + SECRET + '-outside-standalone</title>\n');
    const artifact = path.join(project.root, 'dist', STANDALONE);
    fs.rmSync(artifact);
    fs.symlinkSync(outside, artifact);

    const result = pack(project.root);
    assert.notEqual(result.status, 0, 'a symlinked standalone build is refused instead of followed');
    assert.match(result.stderr, /standalone build must be a real regular file/);
    assert.equal(fs.existsSync(project.zip), false, 'no archive is written when the artifact is a symlink');
    assert.equal((result.stdout + result.stderr).includes(SECRET), false, 'the link target is never read');
  } finally {
    fs.rmSync(project.base, { recursive: true, force: true });
  }
});

/* The skip list names `.git`, `node_modules`, `dist`, `tmp`, `logs` and
 * `backups`. A link wearing one of those names used to be skipped silently
 * before the symlink check ran, so the link itself was never reported. */
test('a symlink named like an excluded directory is refused, not skipped', () => {
  for (const name of ['node_modules', '.git']) {
    const project = makeFixture();
    try {
      write(project.base, 'outside-hidden/payload.js', "module.exports = '" + SECRET + "';\n");
      fs.symlinkSync(path.join('..', 'outside-hidden'), path.join(project.root, name), 'dir');

      const result = pack(project.root);
      assert.notEqual(result.status, 0, `a symlink named ${name} is refused`);
      assert.match(result.stderr, new RegExp('symlink in the package tree: ' + name.replace(/\./g, '\\.')));
      assert.equal(fs.existsSync(project.zip), false, `no archive is written while ${name} is a symlink`);
      assert.equal((result.stdout + result.stderr).includes(SECRET), false, 'the linked directory is never read');

      // Only the link was wrong: removing it packages the same tree cleanly.
      fs.unlinkSync(path.join(project.root, name));
      assert.equal(pack(project.root).status, 0, `the fixture packages once the ${name} link is gone`);
    } finally {
      fs.rmSync(project.base, { recursive: true, force: true });
    }
  }
});

test('a symlink is refused even when it stays inside the package root', () => {
  const project = makeFixture();
  try {
    const link = path.join(project.root, 'link-inside.js');
    fs.symlinkSync(path.join('.', 'src', 'app.js'), link);

    const refused = pack(project.root);
    assert.notEqual(refused.status, 0, 'a symlink is never followed, inside the tree or not');
    assert.match(refused.stderr, /symlink in the package tree: link-inside\.js/);

    // Removing the link is enough: the failure was the link, nothing else.
    fs.unlinkSync(link);
    const accepted = pack(project.root);
    assert.equal(accepted.status, 0, 'the same tree packages cleanly once the symlink is gone');
    const names = readZip(fs.readFileSync(project.zip)).map((entry) => entry.name);
    assert.equal(names.includes(RELEASE + '/link-inside.js'), false);
    assert.equal(names.includes(RELEASE + '/src/app.js'), true);
  } finally {
    fs.rmSync(project.base, { recursive: true, force: true });
  }
});

/* `public/` is generated build output: `tools/build-frontend.mjs` writes the
 * minified production bundle there and `deploy/cpanel/build.sh` builds it on the
 * host. A developer who ran that build before packaging used to ship a second,
 * stale copy of the frontend inside the release ZIP — and the ZIP then described
 * the build directory instead of the commit. The packager skips it by rule. */
test('generated public/ build output never ships, even when the build ran first', () => {
  const project = makeFixture();
  try {
    write(project.root, 'public/index.html', '<!doctype html>\n<title>' + SECRET + '-built-page</title>\n');
    write(project.root, 'public/assets/app.js', "console.log('" + SECRET + "-bundle');\n");
    write(project.root, 'public/src/styles/app.css', 'body{color:red}\n');

    const result = pack(project.root);
    assert.equal(result.status, 0, 'the packager succeeds while a build directory is present: ' + result.stderr);

    const entries = readZip(fs.readFileSync(project.zip));
    const packaged = entries
      .map((entry) => entry.name.slice(RELEASE.length + 1))
      .filter((name) => name.split('/')[0] === 'public');
    assert.deepEqual(packaged, [], 'no generated public/ file reaches the archive');

    const names = entries.map((entry) => entry.name);
    assert.equal(names.includes(RELEASE + '/src/app.js'), true, 'the source the bundle is built from still ships');
    assert.equal(
      (result.stdout + result.stderr).includes(SECRET),
      false,
      'the excluded build output is never read, so its content cannot reach the output'
    );
  } finally {
    fs.rmSync(project.base, { recursive: true, force: true });
  }
});
