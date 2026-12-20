'use strict';
/*
 * The deployed-baseline decision behind the publish migration gate.
 *
 * Run 50107851916 refused a release whose deployed baseline was authenticated:
 * the workflow built `BASELINE_PROBLEM` with `tr '\n' ' '`, so a successful
 * verification (an empty problem) arrived as a single space, `evaluateGate`
 * tested it for truthiness, and a valid baseline became "unknown ( )".
 *
 * The decision now lives in `tools/resolve-migration-baseline.mjs`, so these
 * cases pin it directly: an authenticated ancestor with no migration change
 * passes, a migration change needs the attestation, an unknown or untrusted
 * baseline is refused with a precise reason, a baseline missing from the
 * checkout is fetched and then diffed, and a failed fetch or diff stays closed.
 * The whitespace case is pinned on both the resolver and the gate.
 *
 * The integration cases build their own throwaway repositories, so nothing here
 * reads this repository's history, a network or a host.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const TOOL = path.join(root, 'tools', 'resolve-migration-baseline.mjs');
const GATE_TOOL = path.join(root, 'tools', 'verify-deployed-state.mjs');
const WORKFLOW = path.join(root, '.github', 'workflows', 'publish.yml');

let resolverPromise;
const loadResolver = () => (resolverPromise ??= import('../tools/resolve-migration-baseline.mjs'));
let verifyPromise;
const loadVerify = () => (verifyPromise ??= import('../tools/verify-deployed-state.mjs'));

/** The baseline the failed run authenticated, and the release it was gating. */
const BASELINE = 'c8dfad7e34721d9a35498477339f3bd08f44061b';
const RELEASE = '9a4fb4141bef3b369c045dc153573d2d69bf98e5';

/* --------------------------------------------------------------- fake git */

const ok = { status: 0, stdout: '', stderr: '' };
const isCatFile = (args) => args[0] === 'cat-file';
const isFetch = (args) => args[0] === 'fetch';
const isAncestor = (args) => args[0] === 'merge-base';
const isShallowProbe = (args) => args[0] === 'rev-parse';
const isDiff = (args) => args[0] === 'diff';

/** A git stand-in: the first matching handler answers, and every call is kept. */
function fakeGit(handlers) {
  const calls = [];
  const runGit = (args) => {
    calls.push(args.join(' '));
    for (const [matches, reply] of handlers) {
      if (matches(args)) return typeof reply === 'function' ? reply(args, calls) : reply;
    }
    return { status: 1, stdout: '', stderr: `unexpected git call: ${args.join(' ')}` };
  };
  runGit.calls = calls;
  return runGit;
}

const noEmptyParens = (text) => assert.doesNotMatch(text, /\(\s*\)/, `the message must never render an empty reason: ${text}`);

/* ------------------------------------------------------------ gate cases */

test('an authenticated ancestor with no migration change passes the gate', async () => {
  const { resolveMigrationBaseline } = await loadResolver();
  const { evaluateGate } = await loadVerify();
  const runGit = fakeGit([
    [isCatFile, ok],
    [isAncestor, ok],
    [isDiff, ok],
  ]);

  const verdict = resolveMigrationBaseline({ baseline: BASELINE, problem: '', releaseSha: RELEASE, runGit });
  assert.equal(verdict.baselineKnown, true);
  assert.equal(verdict.baseline, BASELINE);
  assert.equal(verdict.problem, '');
  assert.equal(verdict.migrationsChanged, false);
  assert.equal(verdict.migrationDiff, '');
  // The diff is limited to the migration directories, as the shell step did.
  const diffCall = runGit.calls.find((call) => call.startsWith('diff '));
  assert.match(diffCall, /-- backend\/src\/database\/migrations backend\/dist\/database\/migrations$/);

  const gate = evaluateGate({
    baseline: verdict.baseline,
    problem: verdict.problem,
    migrationsChanged: verdict.migrationsChanged,
    migrationPreapproved: false,
    environment: 'production',
  });
  assert.equal(gate.allowed, true, gate.reason);
  assert.equal(gate.highRisk, false);
  assert.match(gate.reason, new RegExp(BASELINE));
  noEmptyParens(gate.reason);
});

test('a migration change since the deployed baseline blocks until it is attested', async () => {
  const { resolveMigrationBaseline } = await loadResolver();
  const { evaluateGate } = await loadVerify();
  const changed = 'A\tbackend/src/database/migrations/2026-02-01-extra.js\nM\tbackend/dist/database/migrations/index.js\n';
  const runGit = fakeGit([
    [isCatFile, ok],
    [isAncestor, ok],
    [isDiff, { status: 0, stdout: changed, stderr: '' }],
  ]);

  const verdict = resolveMigrationBaseline({ baseline: BASELINE, problem: '', releaseSha: RELEASE, runGit });
  assert.equal(verdict.baselineKnown, true, verdict.problem);
  assert.equal(verdict.migrationsChanged, true);
  assert.equal(verdict.migrationDiff, changed.trim());

  const blocked = evaluateGate({
    baseline: verdict.baseline,
    problem: verdict.problem,
    migrationsChanged: verdict.migrationsChanged,
    migrationPreapproved: false,
    environment: 'production',
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.highRisk, true);
  assert.match(blocked.reason, /changes database migration files/);
  assert.match(blocked.reason, /migration_preapproved checked/);
  noEmptyParens(blocked.reason);
});

test('a whitespace-only problem is not a problem', async () => {
  const { resolveMigrationBaseline } = await loadResolver();
  const { evaluateGate } = await loadVerify();

  // The exact value run 50107851916 produced: a successful verification whose
  // empty problem went through `tr '\n' ' '`.
  for (const problem of [' ', '  ', '\n', ' \n\t ']) {
    const verdict = resolveMigrationBaseline({
      baseline: BASELINE,
      problem,
      releaseSha: RELEASE,
      runGit: fakeGit([
        [isCatFile, ok],
        [isAncestor, ok],
        [isDiff, ok],
      ]),
    });
    assert.equal(verdict.baselineKnown, true, JSON.stringify(problem));
    assert.equal(verdict.problem, '', JSON.stringify(problem));

    const gate = evaluateGate({
      baseline: BASELINE,
      problem,
      migrationsChanged: false,
      migrationPreapproved: false,
      environment: 'production',
    });
    assert.equal(gate.allowed, true, `a whitespace problem must not close the gate: ${gate.reason}`);
    noEmptyParens(gate.reason);
  }

  // And a genuinely unknown baseline still states a reason, never "( )".
  const blocked = evaluateGate({
    baseline: '',
    problem: '   ',
    migrationsChanged: false,
    migrationPreapproved: false,
    environment: 'production',
  });
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /no authenticated baseline/);
  noEmptyParens(blocked.reason);
});

test('an unknown or untrusted baseline is refused with a precise reason', async () => {
  const { resolveMigrationBaseline } = await loadResolver();
  const { evaluateGate } = await loadVerify();

  const cases = [
    [{ baseline: '', problem: '' }, /no authenticated deployed baseline is known/],
    [{ baseline: '', problem: 'the host baseline is not authentic: signature does not verify' }, /not authentic: signature does not verify/],
    [{ baseline: '', problem: 'the host baseline cannot be trusted: the signed state names another commit' }, /cannot be trusted: the signed state names another commit/],
    [{ baseline: 'not-a-sha', problem: '' }, /not a full 40-character lowercase commit SHA/],
  ];

  for (const [input, expected] of cases) {
    const verdict = resolveMigrationBaseline({ ...input, releaseSha: RELEASE, runGit: fakeGit([]) });
    assert.equal(verdict.baselineKnown, false, JSON.stringify(input));
    assert.equal(verdict.baseline, null);
    assert.notEqual(verdict.problem, '', 'a refusal always carries a reason');
    assert.match(verdict.problem, expected);
    noEmptyParens(verdict.problem);

    const gate = evaluateGate({
      baseline: verdict.baseline,
      problem: verdict.problem,
      migrationsChanged: verdict.migrationsChanged,
      migrationPreapproved: false,
      environment: 'production',
    });
    assert.equal(gate.allowed, false);
    assert.equal(gate.highRisk, true);
    assert.match(gate.reason, expected);
    noEmptyParens(gate.reason);
  }
});

test('a baseline outside the checkout is fetched from origin, then diffed', async () => {
  const { resolveMigrationBaseline } = await loadResolver();
  let present = false;
  const runGit = fakeGit([
    [isCatFile, () => (present ? ok : { status: 1, stdout: '', stderr: 'fatal: Not a valid object name' })],
    [isFetch, () => {
      present = true;
      return ok;
    }],
    [isAncestor, ok],
    [isDiff, { status: 0, stdout: 'A\tbackend/src/database/migrations/002-extra.js\n', stderr: '' }],
  ]);

  const verdict = resolveMigrationBaseline({ baseline: BASELINE, problem: '', releaseSha: RELEASE, runGit });
  assert.equal(runGit.calls.some((call) => call === `fetch --no-tags origin ${BASELINE}`), true, runGit.calls.join(' | '));
  assert.equal(verdict.baselineKnown, true, verdict.problem);
  assert.equal(verdict.migrationsChanged, true);
  assert.match(verdict.migrationDiff, /002-extra\.js/);
});

test('a baseline that cannot be fetched is refused, not guessed', async () => {
  const { resolveMigrationBaseline } = await loadResolver();
  const { evaluateGate } = await loadVerify();
  const runGit = fakeGit([
    [isCatFile, { status: 1, stdout: '', stderr: 'fatal: Not a valid object name' }],
    [isFetch, { status: 128, stdout: '', stderr: 'fatal: could not read from remote repository' }],
  ]);

  const verdict = resolveMigrationBaseline({ baseline: BASELINE, problem: '', releaseSha: RELEASE, runGit });
  assert.equal(verdict.baselineKnown, false);
  assert.equal(verdict.migrationsChanged, false);
  assert.match(verdict.problem, /not present in this checkout and could not be fetched from origin/);

  const gate = evaluateGate({
    baseline: verdict.baseline,
    problem: verdict.problem,
    migrationsChanged: verdict.migrationsChanged,
    migrationPreapproved: false,
    environment: 'production',
  });
  assert.equal(gate.allowed, false);
  assert.match(gate.reason, /could not be fetched from origin/);
});

test('a failed migration diff keeps the gate closed', async () => {
  const { resolveMigrationBaseline } = await loadResolver();
  const { evaluateGate } = await loadVerify();
  const runGit = fakeGit([
    [isCatFile, ok],
    [isAncestor, ok],
    [isDiff, { status: 128, stdout: '', stderr: 'fatal: simulated git diff failure' }],
  ]);

  const verdict = resolveMigrationBaseline({ baseline: BASELINE, problem: '', releaseSha: RELEASE, runGit });
  assert.equal(verdict.baselineKnown, false, 'an uncomputable diff is not an empty diff');
  assert.equal(verdict.migrationsChanged, false);
  assert.match(verdict.problem, /migration diff .* failed/i);
  assert.match(verdict.problem, /simulated git diff failure/);

  const gate = evaluateGate({
    baseline: verdict.baseline,
    problem: verdict.problem,
    migrationsChanged: verdict.migrationsChanged,
    migrationPreapproved: false,
    environment: 'production',
  });
  assert.equal(gate.allowed, false);
  assert.match(gate.reason, /migration diff .* failed/i);
});

test('a baseline that is not an ancestor of the release is refused', async () => {
  const { resolveMigrationBaseline } = await loadResolver();
  const runGit = fakeGit([
    [isCatFile, ok],
    [isAncestor, { status: 1, stdout: '', stderr: '' }],
    [isShallowProbe, { status: 0, stdout: 'false\n', stderr: '' }],
  ]);

  const verdict = resolveMigrationBaseline({ baseline: BASELINE, problem: '', releaseSha: RELEASE, runGit });
  assert.equal(verdict.baselineKnown, false);
  assert.match(verdict.problem, new RegExp(`not an ancestor of ${RELEASE}`));
  assert.equal(runGit.calls.some((call) => call.startsWith('diff ')), false, 'no diff is computed from an unrelated baseline');
});

test('the gate never assumes the migration attestation', async () => {
  const { evaluateGate } = await loadVerify();
  const base = { baseline: BASELINE, problem: '', migrationsChanged: false, environment: 'production' };

  // Without the attestation, both the changed-migrations and the unknown-baseline
  // cases stay closed; only the operator's explicit `true` opens them.
  assert.equal(evaluateGate({ ...base, migrationsChanged: true }).allowed, false);
  const unknown = evaluateGate({ ...base, baseline: '', problem: 'no authenticated deployed baseline is known' });
  assert.equal(unknown.allowed, false);
  assert.match(unknown.reason, /migration_preapproved checked/);
  assert.equal(evaluateGate({ ...base, migrationsChanged: true, migrationPreapproved: 'true' }).allowed, false, 'the checkbox alone is not host evidence');
  assert.equal(evaluateGate({
    ...base,
    migrationsChanged: true,
    migrationPreapproved: 'true',
    migrationEvidence: 'ok',
  }).allowed, true, 'the explicit attestation and verified host report open the high-risk gate');
  assert.equal(evaluateGate({ ...base, migrationsChanged: false, migrationPreapproved: 'false' }).allowed, true);
});

/* ------------------------------------------------------------------- CLI */

test('the gate CLI accepts the whitespace problem the shell used to send', () => {
  const args = ['--gate', '--baseline', BASELINE, '--problem', ' ', '--migrations-changed', '0', '--migration-preapproved', 'false', '--environment', 'production'];
  const allowed = spawnSync(process.execPath, [GATE_TOOL, ...args], { encoding: 'utf8' });
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.equal(JSON.parse(allowed.stdout).allowed, true);

  const blocked = spawnSync(
    process.execPath,
    [GATE_TOOL, '--gate', '--baseline', '', '--problem', '   ', '--migrations-changed', '0', '--migration-preapproved', 'false', '--environment', 'production'],
    { encoding: 'utf8' },
  );
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
  const verdict = JSON.parse(blocked.stdout);
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /no authenticated baseline/);
  noEmptyParens(verdict.reason);
});

/* ---------------------------------------------------- real git integration */

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Baseline Test',
  GIT_AUTHOR_EMAIL: 'baseline@example.test',
  GIT_COMMITTER_NAME: 'Baseline Test',
  GIT_COMMITTER_EMAIL: 'baseline@example.test',
};

const gitAvailable = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const gitTest = { skip: gitAvailable ? false : 'git is not available' };

function write(dir, relative, content) {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A throwaway origin repository with one deployed commit on `main`. */
function makeOrigin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-baseline-'));
  const env = { ...process.env, ...GIT_ENV };
  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', env });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const origin = path.join(dir, 'origin.git');
  git(dir, 'init', '-q', '--bare', origin);
  const seed = path.join(dir, 'seed');
  git(dir, 'clone', '-q', origin, seed);
  write(seed, 'backend/src/database/migrations/001-init.js', 'module.exports = {};\n');
  write(seed, 'src/app.js', 'console.log(1);\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'the deployed commit');
  const baseline = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  return { dir, origin, seed, git, env, baseline };
}

function runResolver(cwd, args) {
  const result = spawnSync(process.execPath, [TOOL, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  return { ...result, verdict: result.stdout ? JSON.parse(result.stdout) : null };
}

test('the resolver diffs a full checkout and reports a migration change', gitTest, () => {
  const repo = makeOrigin();
  const work = path.join(repo.dir, 'work');
  repo.git(repo.dir, 'clone', '-q', repo.origin, work);

  // No migration change: the release only touches application code.
  write(work, 'src/app.js', 'console.log(2);\n');
  repo.git(work, 'commit', '-qam', 'application change');
  const quietRelease = repo.git(work, 'rev-parse', 'HEAD');
  const quiet = runResolver(work, ['--baseline', repo.baseline, '--problem', ' ', '--release-sha', quietRelease]);
  assert.equal(quiet.status, 0, quiet.stdout + quiet.stderr);
  assert.equal(quiet.verdict.baselineKnown, true);
  assert.equal(quiet.verdict.migrationsChanged, false);
  assert.equal(quiet.verdict.migrationDiff, '');

  // A migration change is reported with the file that changed.
  write(work, 'backend/src/database/migrations/002-extra.js', 'module.exports = {};\n');
  repo.git(work, 'add', '-A');
  repo.git(work, 'commit', '-q', '-m', 'add a migration');
  const changedRelease = repo.git(work, 'rev-parse', 'HEAD');
  const changed = runResolver(work, ['--baseline', repo.baseline, '--problem', '', '--release-sha', changedRelease]);
  assert.equal(changed.status, 0, changed.stdout + changed.stderr);
  assert.equal(changed.verdict.baselineKnown, true);
  assert.equal(changed.verdict.migrationsChanged, true);
  assert.match(changed.verdict.migrationDiff, /002-extra\.js/);
});

test('the resolver recovers a baseline that the shallow checkout does not hold', gitTest, () => {
  const repo = makeOrigin();
  // One commit on top of the deployed baseline, so the release has history the
  // shallow checkout does not hold.
  write(repo.seed, 'backend/src/database/migrations/002-extra.js', 'module.exports = {};\n');
  repo.git(repo.seed, 'add', '-A');
  repo.git(repo.seed, 'commit', '-q', '-m', 'add a migration');
  repo.git(repo.seed, 'push', '-q', 'origin', 'HEAD:main');
  const release = repo.git(repo.seed, 'rev-parse', 'HEAD');

  const work = path.join(repo.dir, 'shallow');
  repo.git(repo.dir, 'init', '-q', work);
  repo.git(work, 'remote', 'add', 'origin', `file://${repo.origin}`);
  repo.git(work, 'fetch', '-q', '--depth', '1', 'origin', 'main');
  repo.git(work, 'reset', '-q', '--hard', 'FETCH_HEAD');

  const before = spawnSync('git', ['cat-file', '-e', `${repo.baseline}^{commit}`], {
    cwd: work,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV },
  });
  assert.notEqual(before.status, 0, 'the fixture starts without the baseline object');

  const result = runResolver(work, ['--baseline', repo.baseline, '--problem', '', '--release-sha', release]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.verdict.baselineKnown, true, result.verdict.problem);
  assert.equal(result.verdict.migrationsChanged, true);
  assert.match(result.verdict.migrationDiff, /002-extra\.js/, 'the diff is computed after the fetch, not guessed');
});

test('the resolver refuses a baseline no repository holds', gitTest, () => {
  const repo = makeOrigin();
  const work = path.join(repo.dir, 'work');
  repo.git(repo.dir, 'clone', '-q', repo.origin, work);
  const unknown = 'a'.repeat(40);

  const result = runResolver(work, ['--baseline', unknown, '--problem', '', '--release-sha', repo.baseline]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.verdict.baselineKnown, false);
  assert.match(result.verdict.problem, /not present in this checkout and could not be fetched from origin/);
  assert.equal(result.verdict.migrationsChanged, false);
});

/* ------------------------------------------------------------ wiring */

/** The `run:` body of one publish.yml step, dedented. */
function stepScript(text, stepName) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.notEqual(start, -1, `publish.yml has a "${stepName}" step`);
  let index = start;
  while (index < lines.length && !/^\s*run: \|$/.test(lines[index])) index += 1;
  assert.ok(index < lines.length, `the "${stepName}" step has a run block`);
  const indent = lines[index].search(/\S/) + 2;
  const body = [];
  for (index += 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() !== '' && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n') + '\n';
}

test('the publish gate step reads its verdict from the tested tool', () => {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  const gate = stepScript(text, 'Refuse an unreviewed migration change and report the risk');

  assert.match(gate, /node tools\/resolve-migration-baseline\.mjs/);
  assert.doesNotMatch(gate, /git cat-file -e/, 'the baseline decision is not made inline in shell');
  assert.doesNotMatch(gate, /git merge-base --is-ancestor/);
  // A verdict that could not be read is "no baseline", never "no change".
  assert.match(gate, /if \[ "\$baseline_unknown" != "0" \]; then/);

  // The whitespace that caused run 50107851916 must not come back.
  assert.doesNotMatch(text, /tr '\\n' ' '/);
  assert.doesNotMatch(text, /tr "\\n" " "/);
});

test('the baseline step states a problem only when the baseline is not authenticated', () => {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  const read = stepScript(text, 'Read and verify the deployed baseline');

  const elseIndex = read.indexOf('else');
  const writeIndex = read.indexOf('echo "BASELINE_PROBLEM=$problem"');
  assert.notEqual(elseIndex, -1, 'the step branches on an authenticated baseline');
  assert.ok(writeIndex > elseIndex, 'BASELINE_PROBLEM is written only when no baseline was authenticated');
  assert.equal(read.split('echo "BASELINE_PROBLEM=').length - 1, 1, 'the problem is written in exactly one place');
  assert.match(read, /problem="\$\{problem:-no authenticated deployed baseline is known\}"/);
});
