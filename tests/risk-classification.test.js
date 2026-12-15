'use strict';
/*
 * Release-risk classification (tools/classify-risk.mjs).
 *
 * Every case builds a unified diff the way `git diff --no-color` prints it and
 * asks the classifier for a verdict. The rules under test are the ones a deploy
 * gate depends on: Default Deny, High Risk for backend / API / authentication /
 * database / exam computation, High Risk for a mixed change, for a rename, for
 * a deletion, for an unknown path, for a published release artifact (the
 * standalone HTML, the release ZIP and the SHA-256 manifest are always High
 * Risk), and for a diff that cannot be trusted.
 *
 * Nothing here reads this repository's history, a network or a host: the git
 * case builds its own throwaway repository and is skipped where git is absent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const TOOL = path.join(root, 'tools', 'classify-risk.mjs');
const WORKFLOW = path.join(root, '.github', 'workflows', 'risk.yml');

let modulePromise;
const load = () => (modulePromise ??= import('../tools/classify-risk.mjs'));

/* --------------------------------------------------------------- fixtures */

const hunk = (removed, added) => [
  `@@ -1,${removed.length} +1,${added.length} @@`,
  ...removed.map((line) => `-${line}`),
  ...added.map((line) => `+${line}`),
];

const modify = (filePath, { removed = ['old line'], added = ['new line'] } = {}) =>
  [
    `diff --git a/${filePath} b/${filePath}`,
    'index 1111111..2222222 100644',
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    ...hunk(removed, added),
  ].join('\n') + '\n';

const create = (filePath, { added = ['new line'] } = {}) =>
  [
    `diff --git a/${filePath} b/${filePath}`,
    'new file mode 100644',
    'index 0000000..2222222',
    '--- /dev/null',
    `+++ b/${filePath}`,
    ...hunk([], added),
  ].join('\n') + '\n';

const remove = (filePath, { removed = ['old line'] } = {}) =>
  [
    `diff --git a/${filePath} b/${filePath}`,
    'deleted file mode 100644',
    'index 1111111..0000000',
    `--- a/${filePath}`,
    '+++ /dev/null',
    ...hunk(removed, []),
  ].join('\n') + '\n';

const rename = (from, to) =>
  [
    `diff --git a/${from} b/${to}`,
    'similarity index 100%',
    `rename from ${from}`,
    `rename to ${to}`,
  ].join('\n') + '\n';

const copy = (from, to) =>
  [
    `diff --git a/${from} b/${to}`,
    'similarity index 100%',
    `copy from ${from}`,
    `copy to ${to}`,
  ].join('\n') + '\n';

const binary = (filePath) =>
  [
    `diff --git a/${filePath} b/${filePath}`,
    'index 1111111..2222222 100644',
    `Binary files a/${filePath} and b/${filePath} differ`,
  ].join('\n') + '\n';

const modeOnly = (filePath) =>
  [`diff --git a/${filePath} b/${filePath}`, 'old mode 100644', 'new mode 100755'].join('\n') + '\n';

const CSS_DIFF = () => modify('src/styles/app.css', { removed: ['  color: #111111;'], added: ['  color: #222222;'] });
const TEXT_DIFF = () =>
  modify('src/i18n/fa.js', { removed: ["  loginTitle: 'ورود',"], added: ["  loginTitle: 'ورود به سامانه',"] });
const BACKEND_DIFF = () => modify('backend/src/main.ts', { removed: ['const a = 1;'], added: ['const a = 2;'] });

const diff = (...parts) => parts.join('');

/* ------------------------------------------------------- parsing + verdicts */

test('parseDiff reads the path and status of modified, added, deleted and renamed files', async () => {
  const { parseDiff } = await load();
  const files = parseDiff(
    diff(modify('src/styles/app.css'), create('src/styles/extra.css'), remove('src/styles/old.css'), rename('src/a.css', 'src/b.css')),
  );
  assert.equal(files.length, 4);
  assert.deepEqual(files.map((file) => file.status), ['M', 'A', 'D', 'R']);
  assert.equal(files[0].path, 'src/styles/app.css');
  assert.equal(files[1].path, 'src/styles/extra.css');
  assert.equal(files[2].path, 'src/styles/old.css');
  assert.equal(files[3].path, 'src/b.css');
});

test('a stylesheet-only change is Low Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(CSS_DIFF());
  assert.equal(result.classification, 'low');
  assert.equal(result.files[0].rule, 'styles');
  assert.deepEqual(result.reasons, []);
});

test('a translation catalogue is High Risk: there is no text allowlist', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(TEXT_DIFF());
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'unknown-path');
});

test('a translation JSON catalogue is not allowlisted either, until it is validated structurally', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(modify('src/i18n/fa.json', { removed: ['"a": "ب"'], added: ['"a": "پ"'] }));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'unknown-path');
});

test('the same text change outside the allowlist is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(
    modify('src/ui/server.js', { removed: ["  title: 'ورود',"], added: ["  title: 'ورود به سامانه',"] }),
  );
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'ui');
});

test('a translation catalogue that gains code is High Risk too', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(
    modify('src/i18n/fa.js', { added: ["  redirect: () => window.location.assign('/x'),"] }),
  );
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'unknown-path');
});

test('a stylesheet that gains behaviour is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(
    modify('src/styles/app.css', { added: ['  background: url(javascript:alert(1));'] }),
  );
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'allowlist-guard');
});

test('documentation is Low Risk even when it is documentation about auth, the API or a migration', async () => {
  const { classifyDiff } = await load();
  for (const file of ['docs/DEPLOYMENT-CPANEL.md', 'docs/MIGRATION.md', 'docs/API-CONTRACTS.md', 'README.md']) {
    const result = classifyDiff(modify(file));
    assert.equal(result.classification, 'low', file);
    assert.equal(result.files[0].rule, 'docs', file);
  }
});

test('a Markdown file outside the documentation paths is not allowlisted', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(modify('backend/docs/notes.md'));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'backend');
});

test('a backend change is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(BACKEND_DIFF());
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'backend');
});

test('an authentication change is High Risk', async () => {
  const { classifyDiff } = await load();
  for (const file of ['backend/src/modules/auth/auth.service.ts', 'src/ui/auth-screen.js']) {
    const result = classifyDiff(modify(file));
    assert.equal(result.classification, 'high', file);
    assert.equal(result.files[0].rule, 'auth');
  }
});

test('a migration is High Risk', async () => {
  const { classifyDiff } = await load();
  const inFolder = classifyDiff(modify('backend/src/database/migrations/1700000000000-init.ts'));
  assert.equal(inFolder.classification, 'high');
  assert.equal(inFolder.files[0].rule, 'database');

  const sqlFile = classifyDiff(create('db/init.sql', { added: ['select 1;'] }));
  assert.equal(sqlFile.classification, 'high');
  assert.equal(sqlFile.files[0].rule, 'database');
});

test('an API change is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(modify('backend/src/modules/exams/exams.controller.ts'));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'api');
});

test('an authentication change is High Risk', async () => {
  const { classifyDiff } = await load();
  const service = classifyDiff(modify('backend/src/modules/auth/auth.service.ts'));
  assert.equal(service.classification, 'high');
  assert.equal(service.files[0].rule, 'auth');

  const screen = classifyDiff(modify('src/ui/auth-screen.js'));
  assert.equal(screen.classification, 'high');
  assert.equal(screen.files[0].rule, 'auth');
});

test('a backend change is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(BACKEND_DIFF());
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'backend');
});

test('a change to the shared exam engine is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(modify('src/core/scoring.js'));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'exam-engine');
});

test('a mixed stylesheet and backend change is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(diff(BACKEND_DIFF(), CSS_DIFF()));
  assert.equal(result.classification, 'high');
  assert.deepEqual(result.counts, { files: 2, low: 1, high: 1 });
  assert.deepEqual(result.reasons, ['backend']);
});

test('a rename is High Risk even when both paths are allowlisted', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(rename('src/styles/app.css', 'src/styles/old.css'));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'renamed');
});

test('a deletion is High Risk even when the deleted file is a stylesheet', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(remove('src/styles/legacy.css'));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'deleted');
});

test('an unknown path is High Risk (Default Deny)', async () => {
  const { classifyDiff } = await load();
  for (const file of ['scripts/release.sh', 'index.html', 'tools/classify-risk.mjs']) {
    const result = classifyDiff(modify(file));
    assert.equal(result.classification, 'high', `${file} must be High Risk`);
    assert.equal(result.files[0].rule, 'unknown-path', `${file} must be unknown-path`);
  }
});

/* ------------------------------------------------ published release artifacts */

test('a published release artifact is High Risk, and the reason names it', async () => {
  const { classifyDiff } = await load();
  const cases = [
    [
      'dist/Xdars_v3.0.0.html',
      modify('dist/Xdars_v3.0.0.html', { removed: ['<p>a</p>'], added: ['<p>b</p>'] }),
    ],
    ['dist/xdars-3.0.0.zip', binary('dist/xdars-3.0.0.zip')],
    [
      'docs/RELEASE-3.0.0-SHA256SUMS',
      modify('docs/RELEASE-3.0.0-SHA256SUMS', { removed: ['aa  dist/x'], added: ['bb  dist/x'] }),
    ],
  ];
  for (const [file, diffText] of cases) {
    const result = classifyDiff(diffText);
    assert.equal(result.classification, 'high', `${file} must be High Risk`);
    assert.equal(result.files[0].rule, 'release-artifact', `${file} must be named as a release artifact`);
    assert.deepEqual(result.reasons, ['release-artifact'], `${file} reports the artifact reason`);
  }
});

test('recognising a release artifact never lowers the class of anything in dist/', async () => {
  const { classifyDiff } = await load();
  for (const file of [
    'dist/notes.md',
    'dist/app.css',
    'dist/Xdars_v3.0.0.html',
    'dist/nested/xdars-3.0.0.zip',
    'dist/xdars-3.0.0-SHA256SUMS',
  ]) {
    const result = classifyDiff(modify(file));
    assert.equal(result.classification, 'high', `${file} must be High Risk`);
    assert.equal(result.files[0].rule, 'release-artifact', `${file} must be named as a release artifact`);
  }

  // Adding, deleting, copying or renaming an artifact keeps its own High Risk
  // reason: the artifact rule only names a modification, it never excuses one.
  assert.equal(classifyDiff(create('dist/new.html')).classification, 'high');
  assert.equal(classifyDiff(remove('dist/Xdars_v3.0.0.html')).files[0].rule, 'deleted');
  assert.equal(classifyDiff(copy('dist/Xdars_v3.0.0.html', 'dist/copy.html')).files[0].rule, 'copied');
  assert.equal(classifyDiff(rename('dist/a.html', 'dist/b.html')).files[0].rule, 'renamed');
});

/* ------------------------------------------------ independent test suites */

const INDEPENDENT_TEST = 'tests/release-readiness.test.js';

test('an exact independent test suite is Low Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(
    modify(INDEPENDENT_TEST, { removed: ['assert.equal(a, 1);'], added: ['assert.equal(a, 2);'] }),
  );
  assert.equal(result.classification, 'low');
  assert.equal(result.files[0].rule, 'independent-test');
  assert.deepEqual(result.reasons, []);
});

test('the independent-test allowlist is exact: no other test path is lowered', async () => {
  const { classifyDiff } = await load();
  for (const file of [
    'tests/other.test.js',
    'tests/risk-classification.test.js',
    'tests/support/harness.test.js',
    'tests/release-readiness.test.js.bak',
    'tests/Release-Readiness.test.js',
  ]) {
    const result = classifyDiff(modify(file));
    assert.equal(result.classification, 'high', `${file} must be High Risk`);
    assert.equal(result.files[0].rule, 'unknown-path', `${file} must be unknown-path`);
  }
});

test('the independent-test allowlist cannot lower an executable, release or pipeline path', async () => {
  const { classifyDiff } = await load();
  for (const file of [
    'deploy/cpanel/agent/apply-release.mjs',
    'tools/classify-risk.mjs',
    '.github/workflows/risk.yml',
    'package.json',
    'backend/src/main.ts',
    'src/core/grading.js',
  ]) {
    const result = classifyDiff(modify(file));
    assert.equal(result.classification, 'high', `${file} must be High Risk`);
    assert.notEqual(result.files[0].rule, 'independent-test', `${file} must not use the test rule`);
  }
});

test('the allowed test file mixed with a backend change keeps the whole diff High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(diff(modify(INDEPENDENT_TEST), BACKEND_DIFF()));
  assert.equal(result.classification, 'high');
  assert.deepEqual(result.counts, { files: 2, low: 1, high: 1 });
  assert.deepEqual(result.reasons, ['backend']);
});

test('only a modification of the allowed test file is Low Risk, never an addition, deletion or rename', async () => {
  const { classifyDiff } = await load();
  assert.equal(classifyDiff(create(INDEPENDENT_TEST)).files[0].rule, 'unknown-path');
  assert.equal(classifyDiff(remove(INDEPENDENT_TEST)).files[0].rule, 'deleted');
  assert.equal(classifyDiff(rename(INDEPENDENT_TEST, 'tests/renamed.test.js')).files[0].rule, 'renamed');
});

test('a dependency or pipeline change is High Risk', async () => {
  const { classifyDiff } = await load();
  assert.equal(classifyDiff(modify('package.json')).files[0].rule, 'dependency');
  assert.equal(classifyDiff(modify('.github/workflows/ci.yml')).files[0].rule, 'pipeline');
});

test('a binary change is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(binary('src/styles/app.css'));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'binary');
});

test('a mode-only change is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(modeOnly('src/styles/app.css'));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'no-content-change');
});

test('an empty diff is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff('');
  assert.equal(result.classification, 'high');
  assert.deepEqual(result.reasons, ['untrusted-diff']);
  assert.deepEqual(result.counts, { files: 0, low: 0, high: 0 });
});

test('text that is not a diff at all is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff('looks low risk to me\n');
  assert.equal(result.classification, 'high');
  assert.deepEqual(result.reasons, ['untrusted-diff']);
});

test('a diff truncated after a hunk header is High Risk', async () => {
  const { classifyDiff } = await load();
  const truncated = [
    'diff --git a/src/styles/app.css b/src/styles/app.css',
    '@@ -1 +1 @@',
    '-a { color: red; }',
    '+a { color: blue; }',
  ].join('\n');
  const result = classifyDiff(truncated);
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'untrusted-diff');
});

test('a hunk with no changed line is High Risk', async () => {
  const { classifyDiff } = await load();
  const contextOnly = [
    'diff --git a/src/styles/app.css b/src/styles/app.css',
    '--- a/src/styles/app.css',
    '+++ b/src/styles/app.css',
    '@@ -1,2 +1,2 @@',
    ' body {',
    ' }',
  ].join('\n') + '\n';
  const result = classifyDiff(contextOnly);
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'untrusted-diff');
});

test('a diff that points outside the repository is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(modify('../outside/app.css'));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'untrusted-diff');
});

test('an absolute path is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(modify('/etc/passwd'));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'untrusted-diff');
});

test('a backslash traversal is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(modify('..\\..\\src\\styles\\app.css'));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'untrusted-diff');
});

test('a path with spaces is parsed and classified by its real path', async () => {
  const { classifyDiff } = await load();
  const allowed = classifyDiff(modify('src/styles/dark theme.css'));
  assert.equal(allowed.classification, 'low');
  assert.equal(allowed.files[0].path, 'src/styles/dark theme.css');

  const ui = classifyDiff(modify('src/ui/new screen.js'));
  assert.equal(ui.classification, 'high');
  assert.equal(ui.files[0].path, 'src/ui/new screen.js');
  assert.equal(ui.files[0].rule, 'ui');
});

test('a git-quoted path with escaped characters is High Risk, never guessed', async () => {
  const { classifyDiff } = await load();
  const quoted = [
    'diff --git "a/src/styles/caf\\303\\251.css" "b/src/styles/caf\\303\\251.css"',
    '--- "a/src/styles/caf\\303\\251.css"',
    '+++ "b/src/styles/caf\\303\\251.css"',
    '@@ -1,1 +1,1 @@',
    '-a { color: red; }',
    '+a { color: blue; }',
  ].join('\n') + '\n';
  const result = classifyDiff(quoted);
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'unknown-path');
});

test('a copy is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(copy('src/styles/app.css', 'src/styles/app-copy.css'));
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].status, 'C');
  assert.equal(result.files[0].rule, 'copied');
});

test('a header with no hunk and no mode change is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(`diff --git a/src/styles/app.css b/src/styles/app.css\n`);
  assert.equal(result.classification, 'high');
  assert.equal(result.files[0].rule, 'no-content-change');
});

test('a diff made of control characters only is High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff('\u0000\u0001not a diff\u0002');
  assert.equal(result.classification, 'high');
  assert.deepEqual(result.reasons, ['untrusted-diff']);
});

test('three files mixing two Low Risk kinds with one High Risk file are High Risk', async () => {
  const { classifyDiff } = await load();
  const result = classifyDiff(
    diff(CSS_DIFF(), modify('docs/DEPLOYMENT-CPANEL.md'), modify('src/core/grading.js')),
  );
  assert.equal(result.classification, 'high');
  assert.deepEqual(result.counts, { files: 3, low: 2, high: 1 });
  assert.deepEqual(result.reasons, ['exam-engine']);
});

test('the result states that a GitHub label is not an input', async () => {
  const { classifyDiff, LABEL_NOTE } = await load();
  assert.deepEqual(classifyDiff(CSS_DIFF()).notes, [LABEL_NOTE]);
  assert.match(LABEL_NOTE, /label/i);
});

/* --------------------------------------------------------------------- CLI */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdars-risk-'));
const diffFile = (name, text) => {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, text);
  return file;
};
const runCli = (args, options = {}) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', ...options });

test('CLI: a style-only diff exits 0 and reports LOW', () => {
  const result = runCli(['--diff-file', diffFile('low.diff', CSS_DIFF())]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Release risk: LOW/);
  assert.match(result.stdout, /\[styles\]/);
});

test('CLI: a backend diff exits 2 and reports HIGH', () => {
  const result = runCli(['--diff-file', diffFile('high.diff', BACKEND_DIFF())]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stdout, /Release risk: HIGH/);
  assert.match(result.stdout, /\[backend\]/);
});

test('CLI: --json prints the machine-readable result and nothing else', () => {
  const result = runCli(['--diff-file', diffFile('json.diff', diff(CSS_DIFF(), BACKEND_DIFF())), '--json']);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, '');
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.classification, 'high');
  assert.deepEqual(parsed.counts, { files: 2, low: 1, high: 1 });
  assert.deepEqual(parsed.files.map((file) => file.classification), ['low', 'high']);
});

test('CLI: a diff on stdin is classified', () => {
  const result = runCli(['--diff-file', '-'], { input: CSS_DIFF() });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Release risk: LOW/);
});

test('CLI: a missing diff file exits 1 and classifies nothing', () => {
  const result = runCli(['--diff-file', path.join(tmpDir, 'does-not-exist.diff')]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /classify-risk: /);
});

test('CLI: no arguments exits 1', () => {
  const result = runCli([]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no diff given/);
});

test('CLI: a GitHub label is refused as an input', () => {
  const file = diffFile('label.diff', CSS_DIFF());
  for (const args of [['--label', 'low-risk'], ['--risk-label=low'], ['--diff-file', file, '--label', 'low-risk']]) {
    const result = runCli(args);
    assert.equal(result.status, 1, `expected a refusal for ${args.join(' ')}`);
    assert.equal(result.stdout, '', 'a refused run must not print a classification');
    assert.match(result.stderr, /label is not an input/);
  }
});

test('CLI: reading the diff from stdin', () => {
  const result = runCli(['--diff-file', '-'], { input: CSS_DIFF() });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Release risk: LOW/);
});

test('main() maps the class to an exit code and writes JSON only with --json', async () => {
  const { main, EXIT_LOW, EXIT_HIGH, EXIT_INPUT_ERROR } = await load();
  const file = diffFile('main.diff', CSS_DIFF());
  const capture = () => {
    const out = { stdout: '', stderr: '' };
    return {
      out,
      io: { stdout: { write: (chunk) => (out.stdout += chunk) }, stderr: { write: (chunk) => (out.stderr += chunk) } },
    };
  };

  const low = capture();
  assert.equal(main(['--diff-file', file, '--json'], low.io), EXIT_LOW);
  assert.equal(JSON.parse(low.out.stdout).classification, 'low');

  const high = capture();
  assert.equal(main(['--diff-file', diffFile('main-high.diff', BACKEND_DIFF())], high.io), EXIT_HIGH);
  assert.match(high.out.stdout, /Release risk: HIGH/);

  const broken = capture();
  assert.equal(main(['--diff-file', path.join(tmpDir, 'missing.diff')], broken.io), EXIT_INPUT_ERROR);
  assert.match(broken.out.stderr, /ENOENT|no such file/i);
});

test('git mode: --base recomputes the class from the real diff', { skip: spawnSync('git', ['--version']).status !== 0 ? 'git is not installed here' : false }, () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'xdars-risk-git-'));
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'risk@example.test']);
  git(['config', 'user.name', 'Risk Test']);

  fs.mkdirSync(path.join(repo, 'src', 'styles'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'styles', 'app.css'), 'body { color: #111111; }\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'style']);

  fs.writeFileSync(path.join(repo, 'src', 'styles', 'app.css'), 'body { color: #222222; }\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'restyle']);

  const low = runCli(['--base', 'HEAD~1'], { cwd: repo });
  assert.equal(low.status, 0, low.stderr);
  assert.match(low.stdout, /Release risk: LOW/);
  assert.match(low.stdout, /git diff HEAD~1\.\.\.HEAD/);

  fs.mkdirSync(path.join(repo, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'backend', 'main.ts'), 'export const started = true;\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'backend']);

  const high = runCli(['--base', 'HEAD~1'], { cwd: repo });
  assert.equal(high.status, 2, high.stderr);
  assert.match(high.stdout, /Release risk: HIGH/);
  assert.match(high.stdout, /\[backend\]/);
});

test('git mode: an unknown base is an input error, never a Low Risk verdict', () => {
  const result = runCli(['--base', 'no-such-ref']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  // Without git installed the same path reports the missing tool: either way an
  // unreadable diff is exit 1, never a Low Risk verdict.
  assert.match(result.stderr, /git (is not available|diff .* failed)/);
});

/* ---------------------------------------------------------------- workflow */

test('the pull request workflow classifies the real diff and never deploys', () => {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  assert.match(text, /on:\s*\n\s*pull_request:/, 'it must run on pull requests');
  assert.match(
    text,
    /permissions:\s*\n\s*contents:\s*read\s*\n\s*concurrency:/,
    'the only permission must be contents: read',
  );
  assert.equal(/pull-requests/.test(text), false, 'this phase holds no pull-request write permission');
  assert.equal(
    /GH_TOKEN|github\.token|api\.github\.com|gh api|issues\//.test(text),
    false,
    'no token may reach a script a pull request can change',
  );
  assert.match(text, /GITHUB_STEP_SUMMARY/, 'the verdict must reach the job summary');
  assert.match(text, /git diff[^\n]*BASE_SHA/, 'the class must come from the real diff');
  assert.match(text, /tools\/classify-risk\.mjs/, 'the workflow must use the shared classifier');
  assert.match(text, /label is not an input|cannot lower this class/i, 'the label rule must be stated');
  assert.equal(/workflow_dispatch/.test(text), false, 'the risk check is not manually dispatched');
  assert.equal(/secrets\./.test(text), false, 'the risk check reads no secret');
  assert.equal(/^\s*environment:/m.test(text), false, 'it must not use a deployment environment');
  assert.equal(/name:\s*Deploy/i.test(text), false, 'it must not deploy');
  assert.equal(/uses:\s+[^\n]*(deploy|ssh|rsync)/i.test(text), false, 'it must not ship anything');
});

test('the report script embedded in the workflow parses', () => {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  const block = /<<'NODE'\n([\s\S]*?)\n\s*NODE\n/.exec(text);
  assert.ok(block, 'the workflow must embed its report script in a NODE heredoc');
  const lines = block[1].split('\n');
  const indent = Math.min(...lines.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length));
  const script = lines.map((line) => line.slice(indent)).join('\n');
  const file = path.join(tmpDir, 'report.cjs');
  fs.writeFileSync(file, script);
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
