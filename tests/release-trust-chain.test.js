'use strict';
/*
 * The release trust chain, as the workflows actually write it.
 *
 * Two questions, both answered from the shipped files:
 *
 *   1. Can a third party change the code a workflow runs without a commit
 *      here? Only if an action is referenced by a mutable tag, so every
 *      `uses:` must be a full 40-character commit SHA.
 *   2. Can the publish workflow announce a release it did not verify? The
 *      host's `report.json` is written inside the FTP staging root, so it is
 *      matched to this commit and run and then proved against the agent's
 *      Ed25519-signed state — the proof step must exist, must run after the
 *      report, and must fail the run when the proof is missing.
 *
 * These are text assertions on purpose: a workflow is a program, and the
 * question is what the file says, not what a parser could be coaxed into.
 *
 *   node --test tests/release-trust-chain.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const WORKFLOW_DIR = path.join(root, '.github', 'workflows');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const workflowFiles = () =>
  fs
    .readdirSync(WORKFLOW_DIR)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();

/** Every `uses:` value in one workflow, with the comment that follows it. */
function actionUses(text) {
  const found = [];
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trim();
    // A `uses:` inside a comment is documentation, not an action.
    if (trimmed.startsWith('#')) return;
    const match = /^(?:-\s+)?uses:[ \t]*(\S*)[ \t]*(#.*)?$/.exec(trimmed);
    if (!match) return;
    found.push({ value: match[1], comment: (match[2] || '').trim(), line: index + 1 });
  });
  return found;
}

/** The lines of one `- name:` step, up to the next step of the same list. */
function stepBlock(text, name) {
  const start = text.indexOf(`- name: ${name}`);
  if (start === -1) throw new Error(`the publish workflow has no step named "${name}"`);
  const rest = text.slice(start + 1);
  const next = rest.search(/\n {6}- /);
  return next === -1 ? text.slice(start) : text.slice(start, start + 1 + next);
}

/* --------------------------------------------------- pinned actions */

test('every third-party action is pinned to a full commit SHA, never a tag', () => {
  const files = workflowFiles();
  assert.ok(files.length >= 7, `expected every workflow to be covered, found ${files.join(', ')}`);

  const problems = [];
  let checked = 0;
  for (const file of files) {
    for (const use of actionUses(read(path.join('.github', 'workflows', file)))) {
      // A local composite action lives in this repository and is already
      // pinned by the checkout it comes from.
      if (use.value.startsWith('./')) continue;
      checked += 1;
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?@[0-9a-f]{40}$/.test(use.value)) {
        problems.push(`${file}:${use.line} is not pinned to a 40-character commit SHA: ${use.value || '(empty uses)'}`);
        continue;
      }
      // The version comment is what makes a pin reviewable: without it a bump
      // is an opaque hash. A SHA is required, the comment is required with it.
      if (!/^#\s*v\d+\.\d+\.\d+/.test(use.comment)) {
        problems.push(`${file}:${use.line} must name the tag its SHA came from in a trailing "# vX.Y.Z" comment: ${use.value}`);
      }
    }
  }
  assert.ok(checked > 0, 'the scan must find the actions the workflows use');
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('no workflow references an action by a mutable tag or a moving branch', () => {
  for (const file of workflowFiles()) {
    const text = read(path.join('.github', 'workflows', file));
    for (const use of actionUses(text)) {
      assert.doesNotMatch(
        use.value,
        /@(?:v?\d+(?:\.\d+)*|main|master|latest|HEAD)$/,
        `${file}:${use.line} uses a mutable ref (${use.value})`,
      );
    }
  }
});

/* ------------------------------------- exact-commit CI before any secret */

test('publish waits for CI on the exact commit before it reads any deployment secret', () => {
  const text = read('.github/workflows/publish.yml');
  const wait = stepBlock(text, 'Wait for successful CI on this exact commit');

  assert.match(wait, /run: node tools\/wait-for-successful-ci\.mjs/, 'the wait is the tested tool, not inline shell');
  assert.match(wait, /CI_WAIT_TIMEOUT_SECONDS:/, 'the wait is bounded');
  // A gate that may fail is not a gate. `continue-on-error` and a trailing
  // `|| true` would both turn "CI did not pass" into a green step.
  assert.doesNotMatch(wait, /continue-on-error/, 'the CI wait must not be allowed to fail silently');
  assert.doesNotMatch(wait, /\|\|\s*(?:true|:|exit 0)/, 'the CI wait must not swallow a failure');

  // Nothing that reads a deployment credential may run before it.
  const waitAt = text.indexOf('node tools/wait-for-successful-ci.mjs');
  for (const secret of ['secrets.FTP_SERVER', 'secrets.FTP_USERNAME', 'secrets.FTP_PASSWORD', 'secrets.RELEASE_PROVENANCE_KEY']) {
    const at = text.indexOf(secret);
    assert.ok(at > waitAt, `${secret} is read before the exact-commit CI gate (${secret} at ${at}, wait at ${waitAt})`);
  }
});

test('the exact-commit CI gate refuses a run that did not pass for this SHA', () => {
  const tool = read('tools/wait-for-successful-ci.mjs');
  // The SHA is the workflow's own commit and nothing else.
  assert.match(tool, /process\.env\.GITHUB_SHA/, 'the gate waits for the commit the workflow is running for');
  assert.match(tool, /headSha === sha/, 'a run for another commit cannot authorize this publish');
  assert.match(tool, /event === "push"/, 'a pull-request run cannot authorize a publish');
  assert.match(tool, /ACTIVE_STATUSES/, 'a queued or in-progress run keeps the gate waiting');
  assert.match(tool, /completed without success/, 'a failed exact-commit run fails the gate');
  assert.match(tool, /Timed out waiting/, 'a run that never finishes fails the gate');
  assert.doesNotMatch(tool, /process\.exit\(0\)/, 'the gate must not exit successfully on its own');
});

/* ------------------------------------ the report is proved, not believed */

test('the host report is proved against the signed state before the release is announced', () => {
  const text = read('.github/workflows/publish.yml');
  const report = stepBlock(text, 'Wait for the host agent to apply and verify the release');
  const proof = stepBlock(text, 'Prove the published commit from the signed host state');

  // The report is still the trigger, and still bound to this commit and run.
  assert.match(report, /EXPECTED_WORKFLOW_RUN/, 'the report must name this workflow run');
  assert.match(report, /r\.commit===process\.argv\[2\]&&r\.workflowRun===process\.argv\[3\]/, 'commit and run id must both match');

  // The report is a file in the FTP staging root: it must not be the last word.
  assert.match(proof, /node tools\/verify-deployed-state\.mjs --published/, 'the publish is proved by the signed-state tool');
  assert.match(proof, /--expected-commit "\$GITHUB_SHA"/, 'the proof names the commit being published');
  assert.match(proof, /--expected-run "\$EXPECTED_WORKFLOW_RUN"/, 'the proof names the workflow run being published');
  assert.match(proof, /EXPECTED_WORKFLOW_RUN: \$\{\{ github\.run_id \}\}\/\$\{\{ github\.run_attempt \}\}/, 'the expected run is this run and attempt');
  assert.match(proof, /--environment production/, 'a staging state cannot prove a production publish');
  assert.match(proof, /state-public-key\.pem/, 'the proof verifies with the trusted state key, not a key from the host');
  assert.match(proof, /STATE_SIGNING_PUBLIC_KEY: \$\{\{ vars\.STATE_SIGNING_PUBLIC_KEY \}\}/, 'the key comes from the repository variable');
  assert.match(proof, /exit 1/, 'a missing proof fails the run');

  // And it may not be softened the way a report-only step could be.
  assert.doesNotMatch(proof, /continue-on-error/, 'the proof must not be allowed to fail silently');
  assert.doesNotMatch(proof, /--published[\s\S]{0,400}\|\|\s*true/, 'the proof must not be swallowed by `|| true`');

  // Ordering: the proof runs after the report and is the only place that
  // announces the release.
  const reportAt = text.indexOf('- name: Wait for the host agent to apply and verify the release');
  const proofAt = text.indexOf('- name: Prove the published commit from the signed host state');
  assert.ok(proofAt > reportAt, 'the proof must run after the report it checks');

  const notice = '::notice::Commit $GITHUB_SHA is proven live';
  assert.equal(text.split(notice).length - 1, 1, 'the "proven live" notice is printed exactly once');
  assert.ok(text.indexOf(notice) > proofAt, 'the notice belongs to the proof step, not to the report step');
  assert.equal(
    text.includes('was applied and passed its health check; it is live on exam.xdars.ir'),
    false,
    'the report step must not announce a release before the signed state proves it',
  );
});

test('the report alone cannot make the publish green', () => {
  const proofTool = read('tools/verify-deployed-state.mjs');
  // The proof refuses every way a forged or stale state can be shaped.
  assert.match(proofTool, /export function verifyPublishedProof/, 'the proof is a tested function, not inline workflow shell');
  assert.match(proofTool, /PUBLISHED_RESULTS = \['applied', 'noop'\]/, 'only a publish result can prove a publish');
  assert.match(proofTool, /payload\.lastCommit !== expectedCommit/, 'the state must name this commit as its last release');
  assert.match(proofTool, /payload\.deployedSha !== expectedCommit/, 'the state must name this commit as the deployed one');
  assert.match(proofTool, /payload\.deployedRun !== expectedRun/, 'the state must name this run as the one that deployed it');
  assert.match(proofTool, /environmentProblem/, 'a state signed for another environment is refused');
});

/* ------------------------- pre-flight state signing key validation */

test('baseline history fetches the exact signed deployment attempt and step evidence', () => {
  const workflow = read('.github/workflows/publish.yml');
  const baseline = stepBlock(workflow, 'Read and verify the deployed baseline');
  const verifier = read('tools/verify-deployed-state.mjs');

  assert.ok(workflow.includes('CURRENT_RUN_ATTEMPT: ${{ github.run_attempt }}'), 'the active attempt is passed separately from the run id');
  assert.ok(baseline.includes('actions/workflows/publish.yml/runs?per_page=100'), 'history includes run attempt numbers');
  assert.ok(baseline.includes('actions/runs/$target_id/attempts/$target_attempt/jobs?per_page=100'), 'the host-signed attempt is looked up by its exact attempt number');
  assert.ok(baseline.includes('steps: [.steps[]? | {name: .name, conclusion: .conclusion}]'), 'the history records per-step upload evidence');
  assert.ok(baseline.includes('--current-run-attempt "$CURRENT_RUN_ATTEMPT"'), 'only the active attempt is excluded from historical comparison');

  assert.ok(verifier.includes('function signedDeployedAttemptMatches'), 'a signed state must name the exact applied attempt');
  assert.ok(verifier.includes('payload.deployedRun === pair'), 'the host signature is bound to the exact run/attempt pair');
  assert.ok(verifier.includes('payload.deployedSha === run.headSha'), 'the signed deployed commit is bound to the same attempt SHA');
  assert.ok(verifier.includes('RECOVERABLE_PUBLISH_STEPS'), 'failed attempts require successful checkout, CI, package validation and FTPS upload steps');
});

test('the state signing key is pre-flighted before anything is uploaded or applied', () => {
  const text = read('.github/workflows/publish.yml');
  const baseline = stepBlock(text, 'Read and verify the deployed baseline');

  // The pre-flight is the tested tool, not inline shell: the same invocation
  // that reads the baseline first proves the key, and exit 2 — its refusal —
  // fails the run with a reason before anything is built or uploaded.
  assert.match(baseline, /node tools\/verify-deployed-state\.mjs/, 'the pre-flight is the tested verify tool');
  assert.match(baseline, /verify_status=\$\?/, 'the verdict is captured, not swallowed');
  assert.match(baseline, /if \[ "\$verify_status" -eq 2 \]/, 'a pre-flight refusal has its own outcome');
  assert.match(baseline, /::error::Release pre-flight refused/, 'a refused pre-flight fails the run with a reason');
  assert.doesNotMatch(baseline, /continue-on-error/, 'the pre-flight must not be allowed to fail silently');
  // The old shape swallowed every failure — a missing or wrong key included —
  // with one `|| true`, and the key problem surfaced only after the release.
  assert.doesNotMatch(
    baseline,
    /--environment production > "\$RUNNER_TEMP\/baseline\.json" \|\| true/,
    'a refused pre-flight must not fall through to `|| true`',
  );

  // The attestation that migrations were applied by hand says nothing about
  // this key: this step never reads it — neither the input nor the environment
  // variable the gate step gets — so it cannot bypass the key checks.
  assert.doesNotMatch(baseline, /inputs\.migration_preapproved/, 'the pre-flight never reads the attestation input');
  assert.doesNotMatch(baseline, /MIGRATION_PREAPPROVED/, 'the pre-flight never reads the attestation variable');

  // The key itself never reaches the log: naming the variable is fine, its
  // value is not.
  assert.doesNotMatch(baseline, /echo[^\n]*\$STATE_SIGNING_PUBLIC_KEY/, 'the key value must never be echoed');
  assert.match(baseline, /printf '%s\\n' "\$STATE_SIGNING_PUBLIC_KEY" >/, 'the key travels to the tool through a file');

  // Ordering: the step that pre-flights the key runs before the package is
  // built, before it is uploaded (and therefore before the host agent can
  // apply anything), and before the proof that needs the same key.
  const preflightAt = text.indexOf('- name: Read and verify the deployed baseline');
  assert.notEqual(preflightAt, -1, 'publish.yml has the baseline step that pre-flights the key');
  for (const step of [
    '- name: Build the cPanel release',
    '- name: Upload the release over explicit FTPS',
    '- name: Wait for the host agent to apply and verify the release',
    '- name: Prove the published commit from the signed host state',
  ]) {
    assert.ok(text.indexOf(step) > preflightAt, `${step} must run after the key pre-flight`);
  }
});
