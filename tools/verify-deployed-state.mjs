#!/usr/bin/env node
/*
 * Workflow-side verification of the deployed baseline.
 *
 * The publish workflow learns which commit is live from
 * `<staging>/deployed.json`, a file inside the FTP chroot. The FTP account can
 * rewrite it, so the file proves nothing on its own: a JSON parse, a SHA shape
 * or "is it an ancestor of the release" would all accept a hand-written file.
 *
 * The agent therefore signs its deployment state with an Ed25519 key that never
 * leaves the agent root (outside the chroot), and this tool accepts a baseline
 * only when
 *
 *   1. the signature verifies with the trusted public key the workflow holds
 *      (repository variable STATE_SIGNING_PUBLIC_KEY, never read from the host),
 *   2. the payload is complete and self-consistent (format, sequence, chain),
 *   3. the state matches the newest publish run in which the publish **job**
 *      really ran and succeeded, as GitHub Actions records it — that is what
 *      turns a replayed old state into "no baseline" instead of a trusted one.
 *
 * The run anchor is job-level on purpose. A workflow run can conclude `success`
 * while its only job was skipped: that happens on a run that is not on `main`
 * and on a dispatch without the deploy confirmation, and neither published
 * anything. Counting such a run as a deployment would invalidate the state the
 * host really wrote. The job and workflow names are read from
 * `.github/workflows/publish.yml` instead of being guessed here, and a run whose
 * job outcome cannot be confirmed (the API did not answer, or returned no jobs)
 * is never treated as a deployment: the baseline is refused instead.
 *
 * Anything else — a forged, truncated, unsigned, replayed or inconsistent
 * state, or a history that cannot be confirmed — becomes `baseline: null`, and
 * the migration gate then treats the release as High Risk. A bad file can never
 * make a release look low risk.
 *
 * The same file is what proves a publish *happened*. The workflow's trigger is
 * `<staging>/incoming/<commit>/report.json`, which sits in the same writable
 * chroot, so it is matched to this commit and this run and then treated as a
 * claim, never as evidence: `--published` accepts that claim only when the
 * agent's signed state records this run's `applied`/`noop` result, this commit
 * as the deployed one and this run as the run that deployed it. A report
 * written by anyone with FTP access, without the host having applied anything,
 * fails that proof and the publish is not announced.
 *
 * Usage:
 *   node tools/verify-deployed-state.mjs --preflight --state deployed.json \
 *     --state-status present --public-key state-public-key.pem
 *   node tools/verify-deployed-state.mjs --state deployed.json \
 *     --state-status present --public-key state-public-key.pem \
 *     --runs publish-runs.json --current-run "$GITHUB_RUN_ID" \
 *     --environment production
 *   node tools/verify-deployed-state.mjs --preflight --state-status absent \
 *     --public-key state-public-key.pem
 *
 * `--state-status` is how the caller states what it observed while reading
 * `<staging>/deployed.json`: `present` (the bytes are in `--state`), `absent`
 * (a successful listing of the staging root did not list the file — the only
 * documented bootstrap) or `unreadable` (the read failed; refused, never
 * bootstrapped).
 *   node tools/verify-deployed-state.mjs --published --state deployed.json \
 *     --public-key state-public-key.pem --expected-commit "$GITHUB_SHA" \
 *     --expected-run "$GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT" --environment production
 *   node tools/verify-deployed-state.mjs --gate --baseline "$sha" --problem "" \
 *     --migrations-changed 0 --migration-preapproved false --environment production
 *   node tools/verify-deployed-state.mjs --gate --baseline "$sha" --problem "" \
 *     --migrations-changed 1 --migration-preapproved true --migration-evidence ok \
 *     --environment production
 *
 * `--migration-evidence` is `ok` only when tools/verify-migration-report.mjs
 * accepted the host's signed migration report for this commit and the artifact
 * digest this dispatch approved. A migration-bearing release needs both the
 * attestation and that evidence; the attestation alone no longer opens the gate.
 *
 * Every mode prints one JSON object on stdout. The verify mode exits 0 when a
 * baseline was authenticated, 1 when no baseline could be authenticated (the
 * release continues and the migration gate treats it as High Risk), and 2 when
 * the pre-flight refused the release — a missing, malformed or wrong key, or a
 * state the key cannot authenticate — which stops the workflow before anything
 * is uploaded. The published mode exits 0 only when the signed state proves
 * this exact commit and run; the gate mode exits 0 when the release may proceed
 * and 1 when it is blocked. The preflight mode exits 0 when the trusted key is
 * usable and the host's existing state authenticates with it (or the host has
 * no state yet), and 1 when the release must stop before anything is uploaded.
 * Exit 3 is an internal error: the caller reads it as "no baseline", never as a
 * verdict.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifySignedState } from '../deploy/cpanel/agent/apply-release.mjs';
import { normalizeProblem } from './resolve-migration-baseline.mjs';

const SHA_RE = /^[0-9a-f]{40}$/;

/** The trusted public key, from the workflow's repository variable. */
export function loadPublicKey(pem) {
  const text = typeof pem === 'string' ? pem.trim() : '';
  if (text === '') {
    return { key: null, problem: 'no trusted signing key is configured (set the STATE_SIGNING_PUBLIC_KEY repository variable)' };
  }
  // `crypto.createPublicKey` happily derives the public half of a private key,
  // so pasting the wrong half into the variable would still verify every
  // signature. Refuse private material instead of accepting it: the private
  // state key belongs on the host, never in a repository variable.
  if (/PRIVATE KEY/.test(text)) {
    return { key: null, problem: 'the trusted signing key is private key material; install only the public half in the STATE_SIGNING_PUBLIC_KEY repository variable' };
  }
  try {
    const key = crypto.createPublicKey(text);
    if (key.asymmetricKeyType !== 'ed25519') {
      return { key: null, problem: `the trusted signing key is ${key.asymmetricKeyType}; an Ed25519 public key is required` };
    }
    return { key, problem: null };
  } catch (error) {
    // The error message names the parser's problem, never the key's bytes.
    return { key: null, problem: `the trusted signing key is not a valid PEM public key: ${error.message}` };
  }
}

/** The workflow definition this tool anchors its replay check to. */
const WORKFLOW_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows', 'publish.yml');

/** Read the publish and owner-validation job names from the workflow source. */
export function readPublishContract(file = WORKFLOW_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { workflowName: null, jobName: null, validationJobName: null, problem: `the publish workflow definition could not be read (${error.code || error.message})` };
  }
  const workflow = text.match(/^name:[ \t]*(.+?)[ \t]*$/m);
  if (!workflow) {
    return { workflowName: null, jobName: null, validationJobName: null, problem: 'the publish workflow has no top-level name' };
  }
  const jobNames = [...text.matchAll(/^ {4}name:[ \t]*(.+?)[ \t]*$/gm)].map((match) => match[1]);
  if (jobNames.length !== 1) {
    return {
      workflowName: workflow[1],
      jobName: null,
      validationJobName: null,
      problem: `the publish workflow must have exactly one job-level name to anchor on, but ${jobNames.length} were found`,
    };
  }
  if (!/^ {2}validate_dispatch:[ \t]*$/m.test(text)) {
    return {
      workflowName: workflow[1],
      jobName: jobNames[0],
      validationJobName: null,
      problem: 'the publish workflow has no validate_dispatch job to prove owner authorization',
    };
  }
  return { workflowName: workflow[1], jobName: jobNames[0], validationJobName: 'validate_dispatch', problem: null };
}

const NOT_A_DEPLOYMENT = 'not-a-deployment';
const DEPLOYMENT = 'deployment';
const UNCONFIRMED = 'unconfirmed';

const RECOVERABLE_PUBLISH_STEPS = [
  'Checkout the exact approved commit',
  'Wait for successful CI on this exact commit',
  'Require the FTPS credentials',
  'Require the release provenance signing key',
  'Configure the FTPS client',
  'Read and verify the deployed baseline',
  'Build the cPanel release',
  'Package and sign the release manifest',
  'Assert the package answers the release health probes',
  'Verify the package is production-eligible before upload',
  'Read the host migration report over FTPS',
  'Refuse an unreviewed migration change and report the risk',
  'Upload the release over explicit FTPS',
];

function attemptNumberOf(run) {
  const value = Number(run && (run.attempt ?? run.runAttempt ?? run.run_attempt ?? 1));
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function workflowRunPair(run) {
  const id = run && run.databaseId;
  const attempt = attemptNumberOf(run);
  if (!/^[1-9][0-9]*$/.test(String(id ?? '')) || attempt === null) return null;
  return `${id}/${attempt}`;
}

function compareRunOrder(left, right) {
  const idDifference = Number(left.databaseId) - Number(right.databaseId);
  if (idDifference !== 0) return idDifference;
  return (attemptNumberOf(left) ?? 0) - (attemptNumberOf(right) ?? 0);
}

/**
 * A failed/cancelled workflow attempt may still have published: the host cron
 * can apply an uploaded package after Actions timed out waiting for its report.
 * It counts only when the signed deployment pointer names this exact attempt
 * and commit, and GitHub independently proves owner authorization, exact-commit
 * CI, package validation and successful FTPS upload. Later failed attempts may
 * change lastResult without changing the signed deployedRun/deployedSha pair.
 */
function signedDeployedAttemptMatches(run, payload) {
  const pair = workflowRunPair(run);
  return Boolean(
    pair &&
    payload &&
    payload.deployedRun === pair &&
    payload.deployedSha === run.headSha
  );
}

/** Classify an individual workflow-run attempt, including prior attempts. */
function classifyRun(run, contract, payload) {
  if (!run || typeof run !== 'object') return UNCONFIRMED;
  if (run.workflowName !== contract.workflowName) {
    return typeof run.workflowName === 'string' ? NOT_A_DEPLOYMENT : UNCONFIRMED;
  }
  if (run.headBranch !== 'main') return NOT_A_DEPLOYMENT;
  if (run.event !== 'workflow_dispatch') return NOT_A_DEPLOYMENT;
  if (run.status !== 'completed') return NOT_A_DEPLOYMENT;

  if (run.conclusion === 'success') {
    if (!Array.isArray(run.jobs)) return UNCONFIRMED;
    const job = run.jobs.find((entry) => entry && entry.name === contract.jobName);
    if (!job) return UNCONFIRMED;
    return job.conclusion === 'success' ? DEPLOYMENT : NOT_A_DEPLOYMENT;
  }

  if (!['failure', 'cancelled'].includes(run.conclusion)) return NOT_A_DEPLOYMENT;
  if (!signedDeployedAttemptMatches(run, payload)) return NOT_A_DEPLOYMENT;
  if (!Array.isArray(run.jobs)) return UNCONFIRMED;

  const validationJob = run.jobs.find((entry) => entry && entry.name === contract.validationJobName);
  const publishJob = run.jobs.find((entry) => entry && entry.name === contract.jobName);
  if (!validationJob || !publishJob) return UNCONFIRMED;
  if (validationJob.conclusion !== 'success') return NOT_A_DEPLOYMENT;
  if (publishJob.conclusion === 'success') return DEPLOYMENT;
  if (!['failure', 'cancelled'].includes(publishJob.conclusion)) return NOT_A_DEPLOYMENT;
  if (!Array.isArray(publishJob.steps)) return UNCONFIRMED;

  const steps = new Map(
    publishJob.steps
      .filter((step) => step && typeof step.name === 'string')
      .map((step) => [step.name, step.conclusion])
  );
  for (const requiredStep of RECOVERABLE_PUBLISH_STEPS) {
    if (!steps.has(requiredStep)) return UNCONFIRMED;
    if (steps.get(requiredStep) !== 'success') return NOT_A_DEPLOYMENT;
  }
  return DEPLOYMENT;
}

/**
 * Binds the signed host state to GitHub's publish-attempt history. A failed
 * Actions attempt is recognized as a deployment only when the host's signed
 * deployedRun/deployedSha pair and the same attempt's owner-gated successful
 * upload steps corroborate it. A matching SHA by itself is never sufficient.
 */
export function runHistoryProblem(payload, runs, currentRunId, contract = readPublishContract(), currentRunAttempt = null) {
  if (contract.problem) return contract.problem;
  if (!Array.isArray(runs)) {
    return 'the publish run history could not be read, so a replayed state cannot be ruled out';
  }
  const currentPair = currentRunAttempt === null || currentRunAttempt === undefined
    ? null
    : `${currentRunId}/${currentRunAttempt}`;
  const others = runs.filter((run) => {
    if (!run || typeof run.headSha !== 'string' || !SHA_RE.test(run.headSha)) return false;
    if (String(run.databaseId) !== String(currentRunId)) return true;
    return currentPair !== null && workflowRunPair(run) !== currentPair;
  });
  const deployments = others
    .filter((run) => classifyRun(run, contract, payload) === DEPLOYMENT)
    .sort((a, b) => compareRunOrder(b, a));
  const unconfirmed = others.filter((run) => classifyRun(run, contract, payload) === UNCONFIRMED);

  if (deployments.length === 0) {
    if (unconfirmed.length > 0) {
      return `the outcome of publish job "${contract.jobName}" could not be confirmed for ${unconfirmed.length} run(s), so a newer deployment cannot be ruled out`;
    }
    return 'no earlier confirmed publish attempt is recorded for this repository, so the signed state cannot be matched to one';
  }
  const newest = deployments[0];
  const newerUnconfirmed = unconfirmed.filter((run) => compareRunOrder(run, newest) > 0);
  if (newerUnconfirmed.length > 0) {
    newerUnconfirmed.sort((a, b) => compareRunOrder(b, a));
    return `publish run ${workflowRunPair(newerUnconfirmed[0]) ?? newerUnconfirmed[0].databaseId} is newer than the newest confirmed deployment (${workflowRunPair(newest) ?? newest.databaseId}) but its publish job outcome could not be confirmed, so a replayed state cannot be ruled out`;
  }
  if (newest.headSha !== payload.deployedSha) {
    return `the signed state names ${payload.deployedSha}, but the newest successful publish run deployed ${newest.headSha}`;
  }
  const recorded = typeof payload.deployedRun === 'string' ? payload.deployedRun : '';
  const newestPair = workflowRunPair(newest);
  if (recorded !== newestPair) {
    return `the signed state was issued by publish attempt ${recorded || '(none)'}, but the newest confirmed publish attempt is ${newestPair || '(unknown)'}`;
  }
  return null;
}

/** The environments a release host may state, matching the agent's own list. */
export const RELEASE_ENVIRONMENTS = ['production', 'staging'];

/** The report results that mean "this run published something". */
export const PUBLISHED_RESULTS = ['applied', 'noop'];

/** `<run id>/<attempt>`, the shape both the manifest and the state carry. */
const RUN_PAIR_RE = /^\d+\/\d+$/;

/**
 * Pre-flight validation of the state signing key, before anything is uploaded.
 *
 * `STATE_SIGNING_PUBLIC_KEY` is the workflow's only way to authenticate the
 * host: it decides the migration baseline before the upload, and it is the only
 * thing that can prove a publish afterwards. A wrong or missing key used to be
 * discovered at the very end of a run — after the package had been uploaded and
 * applied — when the publication proof could not authenticate the signed
 * state. This verdict closes that window: it is computed BEFORE the build and
 * the upload, and the workflow must fail on `ok: false` before a single byte
 * reaches the host.
 *
 * What blocks the release, and nothing can overrule it (least of all the
 * migration attestation, which states that migrations were applied by hand and
 * says nothing about this key):
 *
 *   - the variable is missing, is not a PEM public key, is private key
 *     material, or is not Ed25519;
 *   - the host already has a state document that cannot be authenticated with
 *     this key — the wrong key is configured, or the state was not written by
 *     the agent. Both must be explained by an operator before a release.
 *
 * What does not block it:
 *
 *   - the host genuinely has no state document (`stateStatus: 'absent'`), and
 *     the caller proved that with a successful listing of the staging root.
 *     That is the documented, explicit path for the genuine first release:
 *     nothing has ever been deployed. It is not a bypass — the baseline stays
 *     unknown and the migration gate still requires the operator's explicit
 *     attestation.
 *
 * What an unstated read outcome does: nothing. A read that failed (connection,
 * timeout, permission denied, partial bytes) is NOT a first install, and the
 * workflow used to make the two indistinguishable by pre-creating an empty
 * `deployed.json` and swallowing lftp's exit status with `|| true`. The caller
 * therefore states the outcome it observed:
 *
 *   `present`     the file was read; its bytes are authenticated below
 *   `absent`      a successful listing of the staging root did not list it
 *   `unreadable`  anything else — refused, never bootstrapped
 *
 * With no status stated, a parsed document is still its own evidence (direct
 * callers pass one), but a missing document is refused instead of being read
 * as a first install.
 *
 * `stateText` is the raw bytes the workflow read from `<staging>/deployed.json`
 * (an existing file that is empty is ambiguous and blocks; a non-empty file
 * that is not JSON is a document this key cannot authenticate, so it blocks).
 * Callers that already parsed the document may omit it.
 *
 * The verdict never contains the key itself, only pass/fail and a reason.
 */
export const STATE_READ_STATUSES = ['present', 'absent', 'unreadable'];

export function verifyPreflight({ document, publicKeyPem, stateText, stateStatus, now = Date.now() } = {}) {
  const empty = {
    ok: false,
    problem: null,
    keyOk: false,
    statePresent: false,
    stateTrusted: false,
    bootstrap: false,
    baseline: null,
    keyId: null,
    sequence: null,
  };
  const status = stateStatus === undefined || stateStatus === null ? null : String(stateStatus);
  if (status !== null && !STATE_READ_STATUSES.includes(status)) {
    return { ...empty, problem: `the state read outcome "${status}" is not one of ${STATE_READ_STATUSES.join(', ')}` };
  }
  const { key, problem } = loadPublicKey(publicKeyPem);
  if (!key) return { ...empty, problem };
  const ready = { ...empty, keyOk: true };

  // A failed read says nothing about whether the host has a state, so it can
  // never become a first-install bootstrap: the release stops here.
  if (status === 'unreadable') {
    return {
      ...ready,
      problem:
        'the host state (deployed.json) could not be read, so it cannot be treated as a first install; nothing may be uploaded until the read succeeds',
    };
  }
  // The explicit, documented bootstrap: a successful listing proved the file
  // does not exist on the host.
  if (status === 'absent') {
    return { ...ready, bootstrap: true, ok: true };
  }
  if (status === 'present') {
    if (typeof stateText !== 'string') {
      return {
        ...ready,
        statePresent: true,
        problem:
          'the host state (deployed.json) was reported present but its bytes were not provided, so it cannot be authenticated; nothing may be uploaded until it is explained',
      };
    }
    if (stateText.trim() === '') {
      // An existing but empty document is not "no state yet": the file is
      // there, so something wrote it, and only an operator can explain it.
      return {
        ...ready,
        statePresent: true,
        problem:
          'the host has a deployed state document (deployed.json) that is empty; an existing but empty file is not a first install, so nothing may be uploaded until it is explained',
      };
    }
    if (document === null || document === undefined) {
      return {
        ...ready,
        statePresent: true,
        problem:
          'the host has a deployed state document (deployed.json) that is not JSON, so it cannot be authenticated with the trusted key; nothing may be uploaded until it is explained',
      };
    }
  }
  // No status stated: a parsed document is its own evidence, a missing one is
  // ambiguous and is refused rather than read as a first install.
  if (status === null && (document === null || document === undefined)) {
    return {
      ...ready,
      problem:
        'the host state could not be read and the read outcome was not stated, so it cannot be treated as a first install; state the read as absent to bootstrap a genuine first release',
    };
  }
  const verified = verifySignedState(document, key, { now });
  if (!verified.ok) {
    return {
      ...ready,
      statePresent: true,
      problem: `the host's deployed state does not authenticate with the configured STATE_SIGNING_PUBLIC_KEY: ${verified.reason}. Either the repository variable holds the wrong public key, or the state on the host was not written by the agent; nothing may be uploaded until this is resolved`,
    };
  }
  return {
    ...ready,
    statePresent: true,
    stateTrusted: true,
    ok: true,
    baseline: verified.baseline,
    keyId: document.keyId,
    sequence: verified.payload.sequence,
  };
}

/** A state signed for another environment is not a proof for this one. */
function environmentProblem(payload, expectedEnvironment) {
  if (!expectedEnvironment) return null;
  const expected = String(expectedEnvironment).trim().toLowerCase();
  const actual = payload.environment ? String(payload.environment) : '';
  if (actual !== expected) {
    return `the host state belongs to "${actual || 'an unnamed environment'}", not "${expected}"`;
  }
  return null;
}

/**
 * The publication proof: the verdict the publish workflow needs *after* the
 * host agent's report says `applied`.
 *
 * `report.json` is written inside the FTP staging root, so the FTP account —
 * the same account the workflow uploads through — could write a report that
 * names this commit and this run without the host having applied anything.
 * A report therefore starts the proof, it never finishes one. The only
 * authenticated record of what the host published is the agent's signed state
 * (`deployed.json`, mirrored with its Ed25519 signature; the key lives outside
 * the FTP chroot), and this function accepts the report's claim only when that
 * state:
 *
 *   1. verifies with the trusted public key (STATE_SIGNING_PUBLIC_KEY),
 *   2. was written for the environment the workflow is publishing to,
 *   3. records this exact run's result as `applied` or `noop`,
 *   4. names this exact commit as the last release **and** as the deployed one,
 *   5. names this exact workflow run as the run that deployed it.
 *
 * Anything else — no key, no state, a forged or replayed state, a state for
 * another environment, another commit, or another run — is `ok: false` with a
 * reason, and the workflow must fail the publish rather than announce it. This
 * is deliberately stricter than `verifyBaseline`: that function decides what
 * the *previous* release was, this one decides whether *this* release happened.
 */
export function verifyPublishedProof({
  document,
  publicKeyPem,
  expectedCommit,
  expectedRun,
  expectedEnvironment = '',
  now = Date.now(),
} = {}) {
  const empty = {
    ok: false,
    problem: null,
    deployedSha: null,
    deployedRun: null,
    lastCommit: null,
    lastResult: null,
    sequence: null,
    stateId: null,
    keyId: null,
  };
  if (typeof expectedCommit !== 'string' || !SHA_RE.test(expectedCommit)) {
    throw new TypeError(`expectedCommit must be a full 40-character lowercase commit SHA (got ${JSON.stringify(expectedCommit)})`);
  }
  if (typeof expectedRun !== 'string' || !RUN_PAIR_RE.test(expectedRun)) {
    throw new TypeError(`expectedRun must be a "<run id>/<attempt>" pair (got ${JSON.stringify(expectedRun)})`);
  }
  const { key, problem } = loadPublicKey(publicKeyPem);
  if (!key) return { ...empty, problem };
  if (document === null || document === undefined) {
    return { ...empty, problem: 'no signed deployment state was found on the host (deployed.json is missing, empty or not JSON)' };
  }
  const verified = verifySignedState(document, key, { now });
  if (!verified.ok) return { ...empty, problem: `the signed host state is not authentic: ${verified.reason}` };
  const payload = verified.payload;
  const info = {
    sequence: payload.sequence,
    stateId: payload.stateId,
    deployedSha: payload.deployedSha,
    deployedRun: payload.deployedRun,
    lastCommit: payload.lastCommit,
    lastResult: payload.lastResult,
    keyId: document.keyId,
  };
  const environment = environmentProblem(payload, expectedEnvironment);
  if (environment) return { ...empty, ...info, problem: `the signed host state cannot prove this publish: ${environment}` };
  if (!PUBLISHED_RESULTS.includes(payload.lastResult)) {
    return {
      ...empty,
      ...info,
      problem: `the signed state's last release result is "${payload.lastResult}", not a publish, so nothing proves this run applied ${expectedCommit}`,
    };
  }
  if (payload.lastCommit !== expectedCommit) {
    return {
      ...empty,
      ...info,
      problem: `the signed state's last release was ${payload.lastCommit ?? 'not named'}, not ${expectedCommit}`,
    };
  }
  if (payload.deployedSha !== expectedCommit) {
    return {
      ...empty,
      ...info,
      problem: `the signed state says ${payload.deployedSha ?? 'nothing'} is deployed, not ${expectedCommit}`,
    };
  }
  if (payload.deployedRun !== expectedRun) {
    return {
      ...empty,
      ...info,
      problem: `the signed state names publish run ${payload.deployedRun ?? '(none)'} for ${expectedCommit}, not this run (${expectedRun})`,
    };
  }
  return { ...empty, ...info, ok: true };
}

/**
 * The full verdict: signature, schema, chain and run-history binding.
 * `baseline` is the only value the workflow may use, and it is non-null only
 * when every check passed.
 */
export function verifyBaseline({ document, publicKeyPem, runs, currentRunId, currentRunAttempt = null, contract, expectedEnvironment = '', now = Date.now() }) {
  const empty = { ok: false, baseline: null, problem: null, reason: null, sequence: null, stateId: null, deployedSha: null, deployedRun: null, keyId: null };
  const { key, problem } = loadPublicKey(publicKeyPem);
  if (!key) return { ...empty, problem };
  if (document === null || document === undefined) {
    return { ...empty, problem: 'no signed deployment state was found on the host (deployed.json is missing, empty or not JSON)' };
  }
  const verified = verifySignedState(document, key, { now });
  if (!verified.ok) return { ...empty, problem: `the host baseline is not authentic: ${verified.reason}` };
  const payload = verified.payload;
  // R11: when the caller states which host it is talking to, a state signed for
  // the other environment is not a baseline for this one, even though its
  // signature is valid. A legacy state without the field is accepted only when
  // no expectation is stated.
  if (expectedEnvironment) {
    const expected = String(expectedEnvironment).trim().toLowerCase();
    const actual = payload.environment ? String(payload.environment) : '';
    if (actual !== expected) {
      return {
        ...empty,
        problem: `the host state belongs to "${actual || 'an unnamed environment'}", not "${expected}"`,
      };
    }
  }
  const info = {
    sequence: payload.sequence,
    stateId: payload.stateId,
    deployedSha: payload.deployedSha,
    deployedRun: payload.deployedRun,
    keyId: document.keyId,
  };
  if (!verified.baseline) return { ...empty, ...info, reason: verified.reason, problem: verified.reason };
  const history = runHistoryProblem(payload, runs, currentRunId, contract, currentRunAttempt);
  if (history) return { ...empty, ...info, problem: `the host baseline cannot be trusted: ${history}` };
  return { ...empty, ...info, ok: true, baseline: verified.baseline };
}

/**
 * The migration gate. A release may proceed without the migration attestation
 * only when the baseline is authenticated **and** no migration file changed
 * since it. Everything else is High Risk and needs the operator's attestation.
 *
 * `environment` is the environment the caller is gating for. It never opens the
 * gate by itself — it can only close it: a stated value that is empty or not a
 * release environment is refused instead of being ignored, so a workflow copied
 * from production to staging cannot silently keep gating as production. When it
 * is not stated (`null`), the decision is exactly the one above.
 */
export function evaluateGate({ baseline, problem, migrationsChanged, migrationPreapproved, migrationEvidence = null, environment = null }) {
  if (environment !== null) {
    const stated = String(environment).trim().toLowerCase();
    if (!RELEASE_ENVIRONMENTS.includes(stated)) {
      return {
        allowed: false,
        highRisk: true,
        reason: `the gate was asked to evaluate "${stated || '(empty)'}", which is not a release environment (production or staging)`,
      };
    }
  }
  // Both inputs arrive through shell variables. A successful verification
  // leaves `problem` empty, and an empty shell variable written with `tr '\n' ' '`
  // arrives as a single space — which must not be read as a problem. Only a
  // stated, non-whitespace reason closes the gate, and a stated reason is
  // always printed, so the message can never be "unknown ( )".
  const statedProblem = normalizeProblem(problem);
  const baselineSha = typeof baseline === 'string' ? baseline.trim() : '';
  const baselineKnown = SHA_RE.test(baselineSha) && statedProblem === '';
  const preapproved = migrationPreapproved === true || migrationPreapproved === 'true';
  // The attestation is the owner's statement; the evidence is the host's signed
  // report that the approved migration artifact was applied to this commit's
  // database. An attestation alone is exactly the gap this gate closes: it used
  // to be a checkbox with nothing behind it.
  const evidence = migrationEvidence === null || migrationEvidence === undefined ? null : String(migrationEvidence).trim().toLowerCase();
  const evidenceOk = evidence === 'ok';
  if (baselineKnown && !migrationsChanged) {
    return { allowed: true, highRisk: false, reason: `no migration file changed since the authenticated deployed commit ${baselineSha}` };
  }
  if (preapproved && evidenceOk) {
    return {
      allowed: true,
      highRisk: true,
      reason: migrationsChanged
        ? 'migration files changed since the deployed commit; a verified host migration report proves the approved artifact was applied'
        : `the deployed baseline is unknown (${statedProblem || 'no authenticated baseline'}); a verified host migration report proves the approved artifact was applied`,
    };
  }
  if (preapproved) {
    return {
      allowed: false,
      highRisk: true,
      reason: `the operator attested that the database was migrated, but no verified host migration report proves it (evidence: ${evidence || 'missing'}). Build the migration artifact from this commit, run it on the host after the backup, and rerun this dispatch.`,
    };
  }
  if (!baselineKnown) {
    return {
      allowed: false,
      highRisk: true,
      reason: `the deployed baseline is unknown (${statedProblem || 'no authenticated baseline'}), so this release cannot be shown to be migration-free. Verify migrations by hand, then rerun with migration_preapproved checked.`,
    };
  }
  return {
    allowed: false,
    highRisk: true,
    reason: `this release changes database migration files since deployed commit ${baselineSha}. Back up production, apply them by hand, then rerun with migration_preapproved checked.`,
  };
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const [name, inline] = arg.slice(2).split('=');
    if (inline !== undefined) {
      args[name] = inline;
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args[name] = next;
      index += 1;
    } else {
      args[name] = true;
    }
  }
  return args;
}

const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  const readOrNull = (file) => {
    if (typeof file !== 'string') return null;
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  };
  try {
    if (args.gate) {
      const result = evaluateGate({
        baseline: typeof args.baseline === 'string' ? args.baseline : '',
        problem: typeof args.problem === 'string' ? args.problem : '',
        migrationsChanged: String(args['migrations-changed'] ?? '0') === '1',
        migrationPreapproved: String(args['migration-preapproved'] ?? 'false'),
        // The verified host migration report, read by the caller: `ok` only when
        // tools/verify-migration-report.mjs accepted it for this commit and the
        // artifact digest this dispatch approved.
        migrationEvidence: typeof args['migration-evidence'] === 'string' ? args['migration-evidence'] : null,
        // `--environment` without a value is stated-but-empty, not unstated.
        environment: args.environment === true ? '' : (typeof args.environment === 'string' ? args.environment : null),
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exit(result.allowed ? 0 : 1);
    }
    const stateText = readOrNull(args.state);
    let document = null;
    if (stateText !== null) {
      try {
        document = JSON.parse(stateText);
      } catch {
        document = null;
      }
    }
    // The outcome of reading the state off the host, as the caller observed it.
    // When it is not stated, a `--state` path that cannot be read from disk is
    // itself an unreadable read — never an empty host.
    const statedStatus = typeof args['state-status'] === 'string' ? args['state-status'] : null;
    const stateStatus = statedStatus || (typeof args.state === 'string' && stateText === null ? 'unreadable' : null);
    if (args.preflight) {
      // The pre-upload verdict. It takes no attestation and no baseline: the
      // only question is whether the trusted key is real and authenticates the
      // state the host already has, so nothing here can be overruled later.
      const preflight = verifyPreflight({
        document,
        stateText,
        stateStatus,
        publicKeyPem: readOrNull(args['public-key']) ?? '',
        now: typeof args.now === 'string' && !Number.isNaN(Date.parse(args.now)) ? Date.parse(args.now) : Date.now(),
      });
      process.stdout.write(`${JSON.stringify(preflight)}\n`);
      process.exit(preflight.ok ? 0 : 1);
    }
    if (args.published) {
      // The post-publish proof. Anything unstated is refused rather than
      // guessed: an empty expected commit or run cannot prove anything.
      const proof = verifyPublishedProof({
        document,
        publicKeyPem: readOrNull(args['public-key']) ?? '',
        expectedCommit: typeof args['expected-commit'] === 'string' ? args['expected-commit'] : '',
        expectedRun: typeof args['expected-run'] === 'string' ? args['expected-run'] : '',
        expectedEnvironment: typeof args.environment === 'string' ? args.environment : '',
        now: typeof args.now === 'string' && !Number.isNaN(Date.parse(args.now)) ? Date.parse(args.now) : Date.now(),
      });
      process.stdout.write(`${JSON.stringify(proof)}\n`);
      process.exit(proof.ok ? 0 : 1);
    }
    const runsText = readOrNull(args.runs);
    let runs = null;
    if (runsText !== null) {
      try {
        runs = JSON.parse(runsText);
      } catch {
        runs = null;
      }
    }
    // The pre-flight comes first and is the one outcome the workflow may not
    // continue past (exit 2): a missing, malformed or wrong key, or a state the
    // key cannot authenticate, must stop the release before anything is
    // uploaded. Exit 1 below stays what it always was — "no baseline", which
    // the migration gate turns into High Risk instead of a refusal.
    const preflight = verifyPreflight({
      document,
      stateText,
      stateStatus,
      publicKeyPem: readOrNull(args['public-key']) ?? '',
      now: typeof args.now === 'string' && !Number.isNaN(Date.parse(args.now)) ? Date.parse(args.now) : Date.now(),
    });
    if (!preflight.ok) {
      process.stdout.write(`${JSON.stringify(preflight)}\n`);
      process.exit(2);
    }
    const result = verifyBaseline({
      document,
      publicKeyPem: readOrNull(args['public-key']) ?? '',
      runs,
      currentRunId: typeof args['current-run'] === 'string' ? args['current-run'] : '',
      currentRunAttempt: typeof args['current-run-attempt'] === 'string' && /^[1-9][0-9]*$/.test(args['current-run-attempt']) ? Number(args['current-run-attempt']) : null,
      expectedEnvironment: typeof args.environment === 'string' ? args.environment : '',
      now: typeof args.now === 'string' && !Number.isNaN(Date.parse(args.now)) ? Date.parse(args.now) : Date.now(),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(result.baseline ? 0 : 1);
  } catch (error) {
    process.stderr.write(`verify-deployed-state: ${error && error.message ? error.message : String(error)}\n`);
    // 3, not 2: exit 2 is the pre-flight refusal the workflow stops on. A
    // crash here keeps the old meaning of `|| true` downstream — "no
    // baseline", High Risk — instead of silently hard-stopping a release the
    // operator could have attested for.
    process.exit(3);
  }
}
