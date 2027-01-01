'use strict';
/*
 * The pre-flight validation of the release state signing key.
 *
 * STATE_SIGNING_PUBLIC_KEY is the workflow's only way to authenticate the
 * host: it decides the migration baseline before anything is uploaded, and it
 * is the only thing that can prove a publish afterwards. A wrong or missing key
 * used to be discovered at the very end of a run — after the package had been
 * uploaded and applied — when the final proof could not authenticate the signed
 * state. These cases pin the verdict that closes that window
 * (tools/verify-deployed-state.mjs --preflight, the step publish.yml runs
 * before the build):
 *
 *   - a missing, malformed, non-Ed25519 or private key refuses the release;
 *   - a host state the configured key cannot authenticate (wrong key, broken
 *     signature, foreign document) refuses the release, and no attestation can
 *     overrule it;
 *   - the genuine first release (no signed state on the host yet) passes as an
 *     explicit bootstrap, and the migration gate still demands the operator's
 *     attestation for it;
 *   - a state that authenticates but is stale, or names the wrong run or
 *     commit, is refused where it must be: the preflight proves only the key,
 *     the baseline check proves freshness, and the publication proof proves the
 *     applied/noop result for this exact run and commit.
 *
 * Every key and state here is generated on the fly; nothing touches a host, a
 * network or a secret.
 *
 *   node --test tests/release-preflight-state-key.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const TOOL = path.join(root, 'tools', 'verify-deployed-state.mjs');
const loadVerify = () => import(pathToFileURL(TOOL).href);
const loadAgent = () => import(pathToFileURL(path.join(root, 'deploy', 'cpanel', 'agent', 'apply-release.mjs')).href);

const COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'b'.repeat(40);
const WORKFLOW_RUN_A = '1000/1';
const WORKFLOW_RUN_B = '1000/2';

const newKeyPair = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, publicKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
};

// The replay anchor is job-level, so the fixtures carry the real workflow and
// job names — read from publish.yml, never invented here.
const publishWorkflowText = fs.readFileSync(path.join(root, '.github', 'workflows', 'publish.yml'), 'utf8');
const PUBLISH_WORKFLOW_NAME = /^name:[ \t]*(.+?)[ \t]*$/m.exec(publishWorkflowText)[1];
const PUBLISH_JOB_NAME = /^ {4}name:[ \t]*(.+?)[ \t]*$/m.exec(publishWorkflowText)[1];

/** A publish run as `gh run list` plus its job outcomes would report it. */
const publishRun = (overrides = {}) => ({
  workflowName: PUBLISH_WORKFLOW_NAME,
  headBranch: 'main',
  event: 'workflow_dispatch',
  status: 'completed',
  conclusion: 'success',
  createdAt: '2026-01-01T00:00:00Z',
  jobs: [{ name: PUBLISH_JOB_NAME, conclusion: 'success' }],
  ...overrides,
});

const PUBLISH_RUN_A = publishRun({ databaseId: 1000, headSha: COMMIT });
const PUBLISH_RUN_B = publishRun({ databaseId: 2000, headSha: OTHER_COMMIT, createdAt: '2026-02-01T00:00:00Z' });

/** A well-formed signed payload; `overrides` build the broken variants. */
function statePayload(overrides = {}) {
  return {
    sequence: 1,
    stateId: 'a'.repeat(32),
    issuedAt: '2026-01-01T00:00:00.000Z',
    agent: '/home/xdars/xdars-deploy-agent',
    environment: 'production',
    deployedSha: COMMIT,
    deployedAt: '2026-01-01T00:00:00.000Z',
    deployedSequence: 1,
    deployedRun: WORKFLOW_RUN_A,
    previousDeployedSha: null,
    previousDeployedSequence: 0,
    lastResult: 'applied',
    lastCommit: COMMIT,
    lastRunId: '1-1',
    lastWorkflowRun: WORKFLOW_RUN_A,
    ...overrides,
  };
}

/** Signs one payload into the document the agent mirrors as deployed.json. */
async function signedState(overrides = {}, privateKey) {
  const { signDeployedState } = await loadAgent();
  return JSON.parse(JSON.stringify(signDeployedState(statePayload(overrides), privateKey)));
}

/* ------------------------------------------------------------ the key itself */

test('a missing state signing key refuses the preflight', async () => {
  const { verifyPreflight } = await loadVerify();
  const key = newKeyPair();
  const document = await signedState({}, key.privateKey);

  for (const publicKeyPem of ['', '   ', '\n']) {
    const verdict = verifyPreflight({ document, publicKeyPem, stateText: JSON.stringify(document) });
    assert.equal(verdict.ok, false, JSON.stringify(publicKeyPem));
    assert.equal(verdict.keyOk, false);
    assert.equal(verdict.bootstrap, false, 'a missing key is never a bootstrap');
    assert.match(verdict.problem, /STATE_SIGNING_PUBLIC_KEY/, 'the reason names the variable to fix');
  }
});

test('a key that is not a real Ed25519 public key refuses the preflight', async () => {
  const { verifyPreflight } = await loadVerify();
  const key = newKeyPair();
  const document = await signedState({}, key.privateKey);

  // Not PEM at all.
  const garbage = verifyPreflight({ document, publicKeyPem: 'not a pem key', stateText: JSON.stringify(document) });
  assert.equal(garbage.ok, false);
  assert.match(garbage.problem, /not a valid PEM public key/);

  // A real PEM key of the wrong type.
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsa = verifyPreflight({
    document,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    stateText: JSON.stringify(document),
  });
  assert.equal(rsa.ok, false);
  assert.match(rsa.problem, /an Ed25519 public key is required/);

  // The wrong half of the key: createPublicKey would accept it, the preflight
  // must not, because the private state key belongs on the host.
  const privateHalf = verifyPreflight({
    document,
    publicKeyPem: key.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    stateText: JSON.stringify(document),
  });
  assert.equal(privateHalf.ok, false);
  assert.match(privateHalf.problem, /private key material/);
});

test('the preflight verdict never echoes the key', async () => {
  const { verifyPreflight } = await loadVerify();
  const key = newKeyPair();
  const document = await signedState({}, key.privateKey);
  // A unique marker inside the configured key: it must not appear anywhere in
  // the verdict, which the workflow prints verbatim as its reason.
  const marker = `CMEC-PREFLIGHT-SECRET-${Date.now()}`;
  const pem = `${key.publicKeyPem}\n${marker}\n`;
  const verdict = verifyPreflight({ document, publicKeyPem: pem, stateText: JSON.stringify(document) });
  assert.equal(verdict.ok, true, verdict.problem);
  assert.doesNotMatch(JSON.stringify(verdict), new RegExp(marker), 'the verdict never contains key material');

  const refused = verifyPreflight({ document: null, publicKeyPem: `${marker} not a key`, stateText: `${marker} not json` });
  assert.equal(refused.ok, false);
  assert.doesNotMatch(JSON.stringify(refused), new RegExp(marker), 'a refusal never contains key material either');
});

/* ---------------------------------------- the state the host already has */

test('a key that does not match the already-deployed state stops the release', async () => {
  const { verifyPreflight } = await loadVerify();
  const hostKey = newKeyPair();
  const configuredKey = newKeyPair();
  const document = await signedState({}, hostKey.privateKey);

  const verdict = verifyPreflight({
    document,
    publicKeyPem: configuredKey.publicKeyPem,
    stateText: JSON.stringify(document),
  });
  assert.equal(verdict.ok, false, 'a mismatched key must stop the release before the upload');
  assert.equal(verdict.keyOk, true, 'the key itself is a real Ed25519 key');
  assert.equal(verdict.statePresent, true);
  assert.equal(verdict.stateTrusted, false);
  assert.equal(verdict.baseline, null);
  assert.match(verdict.problem, /does not authenticate with the configured STATE_SIGNING_PUBLIC_KEY/);
  assert.match(verdict.problem, /different key/, 'the reason says the state was signed by another key');

  // The matching key accepts the very same document.
  const rightKey = verifyPreflight({ document, publicKeyPem: hostKey.publicKeyPem, stateText: JSON.stringify(document) });
  assert.equal(rightKey.ok, true, rightKey.problem);
  assert.equal(rightKey.baseline, COMMIT);
});

test('a broken signature stops the release', async () => {
  const { verifyPreflight } = await loadVerify();
  const key = newKeyPair();
  const document = await signedState({}, key.privateKey);
  // Edited after signing: the signature no longer covers the payload.
  document.payload.deployedSha = OTHER_COMMIT;

  const verdict = verifyPreflight({
    document,
    publicKeyPem: key.publicKeyPem,
    stateText: JSON.stringify(document),
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.statePresent, true);
  assert.match(verdict.problem, /does not authenticate/);
  assert.match(verdict.problem, /the signature does not match the payload/);
});

test('a deployed state document that is not JSON stops the release', async () => {
  const { verifyPreflight } = await loadVerify();
  const key = newKeyPair();
  const verdict = verifyPreflight({
    document: null,
    publicKeyPem: key.publicKeyPem,
    stateText: 'this is not a signed state\n',
    stateStatus: 'present',
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.keyOk, true);
  assert.match(verdict.problem, /not JSON/);
});

test('an unsigned or foreign document stops the release', async () => {
  const { verifyPreflight } = await loadVerify();
  const key = newKeyPair();

  // A legacy plain mirror — JSON, but no signed envelope at all.
  const legacy = verifyPreflight({
    document: { format: 1, deployedSha: COMMIT },
    publicKeyPem: key.publicKeyPem,
    stateText: '{"format":1,"deployedSha":"' + COMMIT + '"}',
  });
  assert.equal(legacy.ok, false);
  assert.match(legacy.problem, /does not authenticate/);

  // A signed envelope from another environment is authentic, but it is not
  // this host's state; the preflight only proves the key here, and the
  // baseline check is what refuses the other environment.
  const staging = await signedState({ environment: 'staging' }, key.privateKey);
  const stagingVerdict = verifyPreflight({
    document: staging,
    publicKeyPem: key.publicKeyPem,
    stateText: JSON.stringify(staging),
  });
  assert.equal(stagingVerdict.ok, true, 'the signature and the key match; the environment is the baseline step\'s question');
  const { verifyBaseline } = await loadVerify();
  const baseline = verifyBaseline({
    document: staging,
    publicKeyPem: key.publicKeyPem,
    runs: [PUBLISH_RUN_A],
    currentRunId: '9999',
    expectedEnvironment: 'production',
  });
  assert.equal(baseline.ok, false);
  assert.match(baseline.problem, /belongs to "staging"/);
});

/* -------------------------------------------------------- the bootstrap path */

test('the genuine first release passes with an explicit bootstrap verdict', async () => {
  const { verifyPreflight } = await loadVerify();
  const key = newKeyPair();

  // No state document at all: the mirror the agent writes does not exist yet,
  // and the caller proved that with a successful listing of the staging root.
  const noFile = verifyPreflight({ document: null, publicKeyPem: key.publicKeyPem, stateStatus: 'absent' });
  assert.equal(noFile.ok, true);
  assert.equal(noFile.bootstrap, true, 'an absent state the caller proved is the documented first-release path');
  assert.equal(noFile.baseline, null);

  // The same verdict when the raw bytes were never handed over.
  const parsed = verifyPreflight({ document: null, publicKeyPem: key.publicKeyPem, stateStatus: 'absent' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.bootstrap, true);

  // A trusted state that records no deployed commit yet (the host rejected or
  // dry-ran a package before the first real release) authenticates the key and
  // still names no baseline.
  const document = await signedState(
    { deployedSha: null, deployedAt: null, deployedSequence: 0, deployedRun: null, lastResult: 'rejected', lastCommit: null, lastWorkflowRun: null },
    key.privateKey,
  );
  const first = verifyPreflight({ document, publicKeyPem: key.publicKeyPem, stateText: JSON.stringify(document) });
  assert.equal(first.ok, true, first.problem);
  assert.equal(first.bootstrap, false, 'a state exists, so this is not the empty-host bootstrap');
  assert.equal(first.stateTrusted, true);
  assert.equal(first.baseline, null, 'no commit is deployed yet, so the baseline stays unknown');
});

/* ------------------------------- an unreadable read is never a first install */

/*
 * The defect these pin: the workflow pre-created an empty deployed.json and ran
 * lftp with `|| true`, so a connection failure, a timeout, a permission denial
 * or a partially written body all arrived here looking exactly like a host that
 * has no state yet — a first-install bootstrap. The caller now states what it
 * observed, and only a proved absence can bootstrap.
 */

test('an unreadable state read is refused and never becomes a bootstrap', async () => {
  const { verifyPreflight, evaluateGate } = await loadVerify();
  const key = newKeyPair();

  const verdict = verifyPreflight({ document: null, publicKeyPem: key.publicKeyPem, stateStatus: 'unreadable' });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.keyOk, true, 'the key is fine; the read is what failed');
  assert.equal(verdict.bootstrap, false, 'a failed read says nothing about the host, so it is never a first install');
  assert.match(verdict.problem, /could not be read/);

  // The migration attestation is not an input to this verdict, and the gate it
  // feeds still stays closed on an unknown baseline.
  const gate = evaluateGate({
    baseline: null,
    problem: verdict.problem,
    migrationsChanged: false,
    migrationPreapproved: false,
    environment: 'production',
  });
  assert.equal(gate.allowed, false);

  // An outcome that is not one of the three is a refusal, not a guess.
  const junk = verifyPreflight({ document: null, publicKeyPem: key.publicKeyPem, stateStatus: 'partial' });
  assert.equal(junk.ok, false);
  assert.match(junk.problem, /not one of/);
});

test('an existing but empty state document is not a first install', async () => {
  const { verifyPreflight } = await loadVerify();
  const key = newKeyPair();

  for (const stateText of ['', '   ', '\n']) {
    const verdict = verifyPreflight({ document: null, publicKeyPem: key.publicKeyPem, stateText, stateStatus: 'present' });
    assert.equal(verdict.ok, false, JSON.stringify(stateText));
    assert.equal(verdict.bootstrap, false);
    assert.equal(verdict.statePresent, true);
    assert.match(verdict.problem, /empty/);
  }

  // A present state whose bytes were never handed over cannot be authenticated.
  const noBytes = verifyPreflight({ document: null, publicKeyPem: key.publicKeyPem, stateStatus: 'present' });
  assert.equal(noBytes.ok, false);
  assert.match(noBytes.problem, /bytes were not provided/);
});

test('an unstated read outcome is refused instead of bootstrapped', async () => {
  const { verifyPreflight } = await loadVerify();
  const key = newKeyPair();

  const unstated = verifyPreflight({ document: null, publicKeyPem: key.publicKeyPem });
  assert.equal(unstated.ok, false, 'no document and nothing said about the read is ambiguous, not a first install');
  assert.equal(unstated.bootstrap, false);
  assert.match(unstated.problem, /read outcome was not stated/);

  // A parsed document is its own evidence, so direct callers keep working.
  const document = await signedState({}, key.privateKey);
  const parsed = verifyPreflight({ document, publicKeyPem: key.publicKeyPem });
  assert.equal(parsed.ok, true, parsed.problem);
  assert.equal(parsed.baseline, COMMIT);
});

test('a bootstrap is not a bypass: the migration gate still demands the attestation', async () => {
  const { verifyPreflight, evaluateGate } = await loadVerify();
  const key = newKeyPair();
  const bootstrap = verifyPreflight({ document: null, publicKeyPem: key.publicKeyPem, stateStatus: 'absent' });
  assert.equal(bootstrap.ok, true);

  // The workflow feeds the preflight's "no state" outcome into the same gate
  // as an unverifiable baseline: without the operator's explicit input it
  // stays closed.
  const gate = evaluateGate({
    baseline: null,
    problem: 'no signed deployment state was found on the host (deployed.json is missing, empty or not JSON)',
    migrationsChanged: false,
    migrationPreapproved: false,
    environment: 'production',
  });
  assert.equal(gate.allowed, false);
  assert.match(gate.reason, /migration_preapproved checked/);
});

/* ------------------------------- staleness and identity are not the preflight */

test('a stale state document authenticates the key but never becomes a baseline', async () => {
  const { verifyPreflight, verifyBaseline } = await loadVerify();
  const key = newKeyPair();

  // An old, validly signed state: the key is right, so the preflight passes —
  // blocking on it would block the wrong thing. What it must never do is
  // become a trusted baseline, and that is the baseline check's job: a newer
  // successful publish run means this state is a replay.
  const stale = await signedState({}, key.privateKey);
  const preflight = verifyPreflight({ document: stale, publicKeyPem: key.publicKeyPem, stateText: JSON.stringify(stale) });
  assert.equal(preflight.ok, true, 'the key is correct; staleness is decided against the run history');
  assert.equal(preflight.baseline, COMMIT);

  const baseline = verifyBaseline({
    document: stale,
    publicKeyPem: key.publicKeyPem,
    runs: [PUBLISH_RUN_A, PUBLISH_RUN_B],
    currentRunId: '3000',
  });
  assert.equal(baseline.ok, false);
  assert.equal(baseline.baseline, null, 'a replayed state is never a baseline');
  assert.match(baseline.problem, /the newest successful publish run deployed/);
});

test('a failed Actions attempt is a baseline only when the exact signed applied attempt and owner-gated upload steps agree', async () => {
  const { verifyBaseline } = await loadVerify();
  const key = newKeyPair();
  const deployedRun = '3000/2';
  const document = await signedState({
    deployedRun,
    lastWorkflowRun: deployedRun,
    lastCommit: COMMIT,
    deployedSha: COMMIT,
  }, key.privateKey);

  const steps = [
    { name: 'Checkout the exact approved commit', conclusion: 'success' },
    { name: 'Wait for successful CI on this exact commit', conclusion: 'success' },
    { name: 'Verify the package is production-eligible before upload', conclusion: 'success' },
    { name: 'Upload the release over explicit FTPS', conclusion: 'success' },
    { name: 'Wait for the host agent to apply and verify the release', conclusion: 'failure' },
  ];
  const failedAppliedAttempt = publishRun({
    databaseId: 3000,
    headSha: COMMIT,
    attempt: 2,
    conclusion: 'failure',
    jobs: [
      { name: 'validate_dispatch', conclusion: 'success' },
      { name: PUBLISH_JOB_NAME, conclusion: 'failure', steps },
    ],
  });
  const currentRetryAttempt = publishRun({
    databaseId: 3000,
    headSha: COMMIT,
    attempt: 3,
    conclusion: 'failure',
    jobs: [
      { name: 'validate_dispatch', conclusion: 'success' },
      { name: PUBLISH_JOB_NAME, conclusion: 'failure', steps: [] },
    ],
  });

  const baseline = verifyBaseline({
    document,
    publicKeyPem: key.publicKeyPem,
    runs: [PUBLISH_RUN_A, failedAppliedAttempt, currentRetryAttempt],
    currentRunId: '3000',
    currentRunAttempt: 3,
  });
  assert.equal(baseline.ok, true, baseline.problem);
  assert.equal(baseline.baseline, COMMIT);
  assert.equal(baseline.deployedRun, deployedRun);
});

test('a later failed host-agent run does not erase the signed deployed attempt', async () => {
  const { verifyBaseline } = await loadVerify();
  const key = newKeyPair();
  const deployedRun = '3000/2';
  const document = await signedState({
    deployedRun,
    lastWorkflowRun: '3000/3',
    lastCommit: OTHER_COMMIT,
    lastResult: 'failed',
    deployedSha: COMMIT,
  }, key.privateKey);
  const deployedAttempt = publishRun({
    databaseId: 3000,
    headSha: COMMIT,
    attempt: 2,
    conclusion: 'failure',
    jobs: [
      { name: 'validate_dispatch', conclusion: 'success' },
      { name: PUBLISH_JOB_NAME, conclusion: 'failure', steps: [
        { name: 'Checkout the exact approved commit', conclusion: 'success' },
        { name: 'Wait for successful CI on this exact commit', conclusion: 'success' },
        { name: 'Verify the package is production-eligible before upload', conclusion: 'success' },
        { name: 'Upload the release over explicit FTPS', conclusion: 'success' },
      ] },
    ],
  });
  const baseline = verifyBaseline({
    document,
    publicKeyPem: key.publicKeyPem,
    runs: [deployedAttempt],
    currentRunId: '4000',
    currentRunAttempt: 1,
  });
  assert.equal(baseline.ok, true, baseline.problem);
  assert.equal(baseline.baseline, COMMIT);
  assert.equal(baseline.deployedRun, deployedRun);
});

test('a failed attempt without the successful owner-validation job is not a deployment', async () => {
  const { verifyBaseline } = await loadVerify();
  const key = newKeyPair();
  const deployedRun = '3000/2';
  const document = await signedState({
    deployedRun,
    lastWorkflowRun: deployedRun,
    lastCommit: COMMIT,
    deployedSha: COMMIT,
  }, key.privateKey);
  const run = publishRun({
    databaseId: 3000,
    headSha: COMMIT,
    attempt: 2,
    conclusion: 'failure',
    jobs: [
      { name: PUBLISH_JOB_NAME, conclusion: 'failure', steps: [
        { name: 'Checkout the exact approved commit', conclusion: 'success' },
        { name: 'Wait for successful CI on this exact commit', conclusion: 'success' },
        { name: 'Verify the package is production-eligible before upload', conclusion: 'success' },
        { name: 'Upload the release over explicit FTPS', conclusion: 'success' },
      ] },
    ],
  });
  const baseline = verifyBaseline({
    document, publicKeyPem: key.publicKeyPem, runs: [run],
    currentRunId: '9999', currentRunAttempt: 1,
  });
  assert.equal(baseline.ok, false);
  assert.equal(baseline.baseline, null);
  assert.match(baseline.problem, /outcome of publish job .* could not be confirmed/);
});

test('a signed failed attempt still cannot anchor the baseline when FTPS upload did not succeed', async () => {
  const { verifyBaseline } = await loadVerify();
  const key = newKeyPair();
  const deployedRun = '3000/2';
  const document = await signedState({
    deployedRun,
    lastWorkflowRun: deployedRun,
    lastCommit: COMMIT,
    deployedSha: COMMIT,
  }, key.privateKey);
  const run = publishRun({
    databaseId: 3000,
    headSha: COMMIT,
    attempt: 2,
    conclusion: 'failure',
    jobs: [
      { name: 'validate_dispatch', conclusion: 'success' },
      { name: PUBLISH_JOB_NAME, conclusion: 'failure', steps: [
        { name: 'Checkout the exact approved commit', conclusion: 'success' },
        { name: 'Wait for successful CI on this exact commit', conclusion: 'success' },
        { name: 'Verify the package is production-eligible before upload', conclusion: 'success' },
        { name: 'Upload the release over explicit FTPS', conclusion: 'failure' },
      ] },
    ],
  });
  const baseline = verifyBaseline({
    document, publicKeyPem: key.publicKeyPem, runs: [run],
    currentRunId: '9999', currentRunAttempt: 1,
  });
  assert.equal(baseline.ok, false);
  assert.equal(baseline.baseline, null);
  assert.match(baseline.problem, /no earlier confirmed publish attempt/);
});

test('a failed run for the same commit but a different attempt cannot impersonate the signed deployment attempt', async () => {
  const { verifyBaseline } = await loadVerify();
  const key = newKeyPair();
  const document = await signedState({
    deployedRun: '3000/2',
    lastWorkflowRun: '3000/9',
    lastCommit: COMMIT,
    deployedSha: COMMIT,
  }, key.privateKey);
  const run = publishRun({
    databaseId: 3000,
    headSha: COMMIT,
    attempt: 9,
    conclusion: 'failure',
    jobs: [
      { name: 'validate_dispatch', conclusion: 'success' },
      { name: PUBLISH_JOB_NAME, conclusion: 'failure', steps: [
        { name: 'Checkout the exact approved commit', conclusion: 'success' },
        { name: 'Wait for successful CI on this exact commit', conclusion: 'success' },
        { name: 'Verify the package is production-eligible before upload', conclusion: 'success' },
        { name: 'Upload the release over explicit FTPS', conclusion: 'success' },
      ] },
    ],
  });
  const baseline = verifyBaseline({
    document, publicKeyPem: key.publicKeyPem, runs: [run],
    currentRunId: '9999', currentRunAttempt: 1,
  });
  assert.equal(baseline.ok, false);
  assert.equal(baseline.baseline, null);
  assert.match(baseline.problem, /no earlier confirmed publish attempt/);
});

test('the proof accepts exactly an applied or noop result for this run and commit', async () => {
  const { verifyPublishedProof } = await loadVerify();
  const key = newKeyPair();

  const applied = await signedState({}, key.privateKey);
  const appliedProof = verifyPublishedProof({
    document: applied,
    publicKeyPem: key.publicKeyPem,
    expectedCommit: COMMIT,
    expectedRun: WORKFLOW_RUN_A,
    expectedEnvironment: 'production',
  });
  assert.equal(appliedProof.ok, true, appliedProof.problem);
  assert.equal(appliedProof.lastResult, 'applied');
  assert.equal(appliedProof.deployedSha, COMMIT);
  assert.equal(appliedProof.deployedRun, WORKFLOW_RUN_A);

  // A no-op: the same commit was already live and healthy, so the agent
  // changed nothing — the state records the run that confirmed it.
  const noop = await signedState({ lastResult: 'noop' }, key.privateKey);
  const noopProof = verifyPublishedProof({
    document: noop,
    publicKeyPem: key.publicKeyPem,
    expectedCommit: COMMIT,
    expectedRun: WORKFLOW_RUN_A,
    expectedEnvironment: 'production',
  });
  assert.equal(noopProof.ok, true, noopProof.problem);
  assert.equal(noopProof.lastResult, 'noop');

  // A wrong run for the same commit and result is a replay, not a proof.
  const wrongRun = await signedState({ deployedRun: WORKFLOW_RUN_B }, key.privateKey);
  const wrongRunProof = verifyPublishedProof({
    document: wrongRun,
    publicKeyPem: key.publicKeyPem,
    expectedCommit: COMMIT,
    expectedRun: WORKFLOW_RUN_A,
    expectedEnvironment: 'production',
  });
  assert.equal(wrongRunProof.ok, false);
  assert.match(wrongRunProof.problem, /not this run/);

  // A wrong commit is not this release.
  const wrongCommit = await signedState({ deployedSha: OTHER_COMMIT, lastCommit: OTHER_COMMIT }, key.privateKey);
  const wrongCommitProof = verifyPublishedProof({
    document: wrongCommit,
    publicKeyPem: key.publicKeyPem,
    expectedCommit: COMMIT,
    expectedRun: WORKFLOW_RUN_A,
    expectedEnvironment: 'production',
  });
  assert.equal(wrongCommitProof.ok, false);
  assert.match(wrongCommitProof.problem, new RegExp(`last release was ${OTHER_COMMIT}, not ${COMMIT}`));

  // A result that is not a publish proves nothing.
  const dryRun = await signedState({ lastResult: 'dry_run' }, key.privateKey);
  const dryRunProof = verifyPublishedProof({
    document: dryRun,
    publicKeyPem: key.publicKeyPem,
    expectedCommit: COMMIT,
    expectedRun: WORKFLOW_RUN_A,
    expectedEnvironment: 'production',
  });
  assert.equal(dryRunProof.ok, false);
  assert.match(dryRunProof.problem, /not a publish/);
});

/* ------------------------------------------------------------------- the CLI */

/** Writes a scratch file and returns its path. */
function scratch(name, contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-preflight-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, contents);
  return file;
}

/** Runs the shipped preflight CLI exactly the way publish.yml runs it. */
function runPreflight({ stateText, publicKeyPem, extraArgs = [] }) {
  const stateFile = scratch('preflight-state.json', stateText);
  const keyFile = scratch('state-public-key.pem', publicKeyPem);
  const result = spawnSync(process.execPath, [TOOL, '--preflight', '--state', stateFile, '--public-key', keyFile, ...extraArgs], {
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, verdict: result.stdout ? JSON.parse(result.stdout) : null };
}

test('the CLI refuses a missing key and no attestation can open it', async () => {
  const key = newKeyPair();
  const document = await signedState({}, key.privateKey);
  const stateText = `${JSON.stringify(document)}\n`;

  // The variable is empty: the run must stop before anything is uploaded.
  const missing = runPreflight({ stateText, publicKeyPem: '\n' });
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.equal(missing.verdict.ok, false);
  assert.match(missing.verdict.problem, /no trusted signing key is configured/);

  // Even with the migration attestation on the command line, the preflight
  // refuses: the attestation is not an input this verdict has.
  const attested = runPreflight({ stateText, publicKeyPem: '\n', extraArgs: ['--migration-preapproved', 'true'] });
  assert.equal(attested.status, 1, attested.stdout + attested.stderr);
  assert.equal(attested.verdict.ok, false, 'migration_preapproved cannot bypass the key checks');
  assert.match(attested.verdict.problem, /no trusted signing key is configured/);
});

test('the CLI refuses a wrong key and a broken signature', async () => {
  const hostKey = newKeyPair();
  const configuredKey = newKeyPair();
  const document = await signedState({}, hostKey.privateKey);

  const wrongKey = runPreflight({ stateText: `${JSON.stringify(document)}\n`, publicKeyPem: configuredKey.publicKeyPem });
  assert.equal(wrongKey.status, 1, wrongKey.stdout + wrongKey.stderr);
  assert.match(wrongKey.verdict.problem, /different key/);

  const broken = JSON.parse(JSON.stringify(document));
  broken.payload.deployedSha = OTHER_COMMIT;
  const brokenSignature = runPreflight({ stateText: `${JSON.stringify(broken)}\n`, publicKeyPem: hostKey.publicKeyPem });
  assert.equal(brokenSignature.status, 1, brokenSignature.stdout + brokenSignature.stderr);
  assert.match(brokenSignature.verdict.problem, /the signature does not match the payload/);
});

test('the CLI passes a trusted state and the first-release bootstrap', async () => {
  const key = newKeyPair();
  const document = await signedState({}, key.privateKey);

  const trusted = runPreflight({ stateText: `${JSON.stringify(document)}\n`, publicKeyPem: key.publicKeyPem });
  assert.equal(trusted.status, 0, trusted.stdout + trusted.stderr);
  assert.equal(trusted.verdict.ok, true);
  assert.equal(trusted.verdict.bootstrap, false);
  assert.equal(trusted.verdict.baseline, COMMIT);

  // The genuine first release: a successful listing proved the staging root has
  // no deployed.json, which the caller states explicitly.
  const bootstrap = runPreflight({
    stateText: '',
    publicKeyPem: key.publicKeyPem,
    extraArgs: ['--state-status', 'absent'],
  });
  assert.equal(bootstrap.status, 0, bootstrap.stdout + bootstrap.stderr);
  assert.equal(bootstrap.verdict.ok, true);
  assert.equal(bootstrap.verdict.bootstrap, true);
  assert.equal(bootstrap.verdict.baseline, null);

  // A non-JSON document the host does have is not a bootstrap.
  const garbage = runPreflight({
    stateText: 'not json\n',
    publicKeyPem: key.publicKeyPem,
    extraArgs: ['--state-status', 'present'],
  });
  assert.equal(garbage.status, 1, garbage.stdout + garbage.stderr);
  assert.match(garbage.verdict.problem, /not JSON/);
});

test('the CLI never reads a failed read or an empty file as a first install', () => {
  const key = newKeyPair();

  // The shape the workflow used to produce on any FTPS failure: an empty file
  // and no statement about the read.
  const unstated = runPreflight({ stateText: '', publicKeyPem: key.publicKeyPem });
  assert.equal(unstated.status, 1, unstated.stdout + unstated.stderr);
  assert.equal(unstated.verdict.ok, false);
  assert.equal(unstated.verdict.bootstrap, false);

  const unreadable = runPreflight({
    stateText: '',
    publicKeyPem: key.publicKeyPem,
    extraArgs: ['--state-status', 'unreadable'],
  });
  assert.equal(unreadable.status, 1, unreadable.stdout + unreadable.stderr);
  assert.match(unreadable.verdict.problem, /could not be read/);

  const emptyPresent = runPreflight({
    stateText: '',
    publicKeyPem: key.publicKeyPem,
    extraArgs: ['--state-status', 'present'],
  });
  assert.equal(emptyPresent.status, 1, emptyPresent.stdout + emptyPresent.stderr);
  assert.match(emptyPresent.verdict.problem, /empty/);
});

/* --------------------------- the exit codes the workflow branches on */

/*
 * The publish workflow folds the pre-flight into the invocation that reads the
 * deployed baseline, so the exit codes are the contract its shell branches on:
 *
 *   0  a baseline was authenticated — the release continues;
 *   1  no baseline (missing, replayed, stale, untrusted) — the release
 *      continues and the migration gate treats it as High Risk;
 *   2  pre-flight refused (missing/wrong key, or a state the key cannot
 *      authenticate) — the run stops before anything is built or uploaded.
 */

/** Runs the shipped verify CLI exactly the way publish.yml runs it. */
function runVerify({ stateText, publicKeyPem, runs = [PUBLISH_RUN_A], extraArgs = [] }) {
  const stateFile = scratch('deployed.json', stateText);
  const keyFile = scratch('state-public-key.pem', publicKeyPem);
  const runsFile = scratch('publish-runs.json', `${JSON.stringify(runs)}\n`);
  const result = spawnSync(
    process.execPath,
    [
      TOOL,
      '--state',
      stateFile,
      '--public-key',
      keyFile,
      '--runs',
      runsFile,
      '--current-run',
      '9999',
      '--environment',
      'production',
      ...extraArgs,
    ],
    { encoding: 'utf8' },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, verdict: result.stdout ? JSON.parse(result.stdout) : null };
}

test('the verify CLI separates a pre-flight refusal (exit 2) from no baseline (exit 1)', async () => {
  const key = newKeyPair();
  const document = await signedState({}, key.privateKey);

  // A missing key stops the release before anything is uploaded (exit 2)...
  const missing = runVerify({ stateText: `${JSON.stringify(document)}\n`, publicKeyPem: '\n' });
  assert.equal(missing.status, 2, missing.stdout + missing.stderr);
  assert.equal(missing.verdict.ok, false);
  assert.match(missing.verdict.problem, /no trusted signing key is configured/);

  // ...and so does a key that cannot authenticate the state the host has.
  const wrongKey = runVerify({ stateText: `${JSON.stringify(document)}\n`, publicKeyPem: newKeyPair().publicKeyPem });
  assert.equal(wrongKey.status, 2, wrongKey.stdout + wrongKey.stderr);
  assert.match(wrongKey.verdict.problem, /different key/);

  // A genuine first release is not a refusal: the caller proved the host has no
  // state, so there is no baseline (exit 1) and the migration gate takes it
  // from there.
  const bootstrap = runVerify({ stateText: '', publicKeyPem: key.publicKeyPem, extraArgs: ['--state-status', 'absent'] });
  assert.equal(bootstrap.status, 1, bootstrap.stdout + bootstrap.stderr);
  assert.equal(bootstrap.verdict.baseline, null);
  assert.match(bootstrap.verdict.problem, /no signed deployment state was found/);

  // The old fail-open shape — an empty state file with nothing said about the
  // read — used to continue as "no baseline" (exit 1). It is now a pre-flight
  // refusal (exit 2), so the release stops before anything is uploaded.
  const ambiguous = runVerify({ stateText: '', publicKeyPem: key.publicKeyPem });
  assert.equal(ambiguous.status, 2, ambiguous.stdout + ambiguous.stderr);
  assert.equal(ambiguous.verdict.bootstrap, false);

  // A failed read is the same refusal.
  const unreadable = runVerify({ stateText: '', publicKeyPem: key.publicKeyPem, extraArgs: ['--state-status', 'unreadable'] });
  assert.equal(unreadable.status, 2, unreadable.stdout + unreadable.stderr);
  assert.match(unreadable.verdict.problem, /could not be read/);

  // A stale but validly signed state authenticates the key, so it is not a
  // refusal either: it simply yields no baseline.
  const stale = runVerify({
    stateText: `${JSON.stringify(document)}\n`,
    publicKeyPem: key.publicKeyPem,
    runs: [PUBLISH_RUN_A, PUBLISH_RUN_B],
  });
  assert.equal(stale.status, 1, stale.stdout + stale.stderr);
  assert.equal(stale.verdict.baseline, null);
  assert.match(stale.verdict.problem, /newest successful publish run deployed/);

  // A trusted state that matches the run history is a baseline (exit 0).
  const trusted = runVerify({ stateText: `${JSON.stringify(document)}\n`, publicKeyPem: key.publicKeyPem });
  assert.equal(trusted.status, 0, trusted.stdout + trusted.stderr);
  assert.equal(trusted.verdict.baseline, COMMIT);
});