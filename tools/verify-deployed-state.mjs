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
 * Usage:
 *   node tools/verify-deployed-state.mjs --state deployed.json \
 *     --public-key state-public-key.pem --runs publish-runs.json \
 *     --current-run "$GITHUB_RUN_ID" --environment production
 *   node tools/verify-deployed-state.mjs --gate --baseline "$sha" --problem "" \
 *     --migrations-changed 0 --migration-preapproved false --environment production
 *
 * Both modes print one JSON object on stdout. The verify mode exits 0 when a
 * baseline was authenticated and 1 otherwise; the gate mode exits 0 when the
 * release may proceed and 1 when it is blocked.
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
  try {
    const key = crypto.createPublicKey(text);
    if (key.asymmetricKeyType !== 'ed25519') {
      return { key: null, problem: `the trusted signing key is ${key.asymmetricKeyType}; an Ed25519 public key is required` };
    }
    return { key, problem: null };
  } catch (error) {
    return { key: null, problem: `the trusted signing key is not a valid PEM public key: ${error.message}` };
  }
}

/** The workflow definition this tool anchors its replay check to. */
const WORKFLOW_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows', 'publish.yml');

/**
 * The workflow and job names the replay anchor depends on, read from the
 * workflow file itself so a rename there cannot silently leave this tool
 * watching a job that no longer exists. `name:` at the top of the file names
 * the workflow; the single `name:` at job indentation names the publish job
 * (step names sit one level deeper, so they never match).
 */
export function readPublishContract(file = WORKFLOW_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { workflowName: null, jobName: null, problem: `the publish workflow definition could not be read (${error.code || error.message})` };
  }
  const workflow = text.match(/^name:[ \t]*(.+?)[ \t]*$/m);
  if (!workflow) {
    return { workflowName: null, jobName: null, problem: 'the publish workflow has no top-level name' };
  }
  const jobNames = [...text.matchAll(/^ {4}name:[ \t]*(.+?)[ \t]*$/gm)].map((match) => match[1]);
  if (jobNames.length !== 1) {
    return {
      workflowName: workflow[1],
      jobName: null,
      problem: `the publish workflow must have exactly one job-level name to anchor on, but ${jobNames.length} were found`,
    };
  }
  return { workflowName: workflow[1], jobName: jobNames[0], problem: null };
}

const NOT_A_DEPLOYMENT = 'not-a-deployment';
const DEPLOYMENT = 'deployment';
const UNCONFIRMED = 'unconfirmed';

/**
 * What one run in the history is worth as a replay anchor.
 *
 * `not-a-deployment`: the run cannot have published anything — another branch,
 * a dispatch without the confirmation (its job is skipped), a failed or
 * cancelled job, or a run that has not finished. It neither proves nor
 * disproves the signed state, so it is ignored.
 *
 * `deployment`: the publish job itself ran and succeeded on `main`.
 *
 * `unconfirmed`: the run looks like it could be a deployment but GitHub did not
 * let us see its job outcome. That is not evidence of anything, and it is not
 * allowed to become evidence: the caller fails closed.
 */
function classifyRun(run, contract) {
  if (!run || typeof run !== 'object') return UNCONFIRMED;
  if (run.workflowName !== contract.workflowName) {
    // A run listed under the workflow file but carrying another name is not
    // this workflow at all; a run with no name cannot be checked.
    return typeof run.workflowName === 'string' ? NOT_A_DEPLOYMENT : UNCONFIRMED;
  }
  if (run.headBranch !== 'main') return NOT_A_DEPLOYMENT;
  if (run.event !== 'workflow_dispatch') return NOT_A_DEPLOYMENT;
  if (run.status !== 'completed') return NOT_A_DEPLOYMENT;
  if (run.conclusion !== 'success') return NOT_A_DEPLOYMENT;
  if (!Array.isArray(run.jobs)) return UNCONFIRMED;
  const job = run.jobs.find((entry) => entry && entry.name === contract.jobName);
  if (!job) return UNCONFIRMED;
  return job.conclusion === 'success' ? DEPLOYMENT : NOT_A_DEPLOYMENT;
}

/**
 * Binds the signed state to GitHub's own record of this workflow. The newest
 * run in which the publish job really ran and succeeded is the deployment the
 * repository itself believes is live; a signed state that names any other
 * commit, or that was issued by any other run, is an old or forged state and is
 * refused.
 */
export function runHistoryProblem(payload, runs, currentRunId, contract = readPublishContract()) {
  if (contract.problem) return contract.problem;
  if (!Array.isArray(runs)) {
    return 'the publish run history could not be read, so a replayed state cannot be ruled out';
  }
  const others = runs.filter(
    (run) => run && typeof run.headSha === 'string' && SHA_RE.test(run.headSha) && String(run.databaseId) !== String(currentRunId),
  );
  const deployments = others
    .filter((run) => classifyRun(run, contract) === DEPLOYMENT)
    .sort((a, b) => Number(b.databaseId) - Number(a.databaseId));
  const unconfirmed = others.filter((run) => classifyRun(run, contract) === UNCONFIRMED);

  if (deployments.length === 0) {
    if (unconfirmed.length > 0) {
      return `the outcome of publish job "${contract.jobName}" could not be confirmed for ${unconfirmed.length} run(s), so a newer deployment cannot be ruled out`;
    }
    return 'no earlier successful publish run is recorded for this repository, so the signed state cannot be matched to one';
  }
  const newest = deployments[0];
  const newerUnconfirmed = unconfirmed.filter((run) => Number(run.databaseId) > Number(newest.databaseId));
  if (newerUnconfirmed.length > 0) {
    return `publish run ${newerUnconfirmed[0].databaseId} is newer than the newest confirmed deployment (${newest.databaseId}) but its publish job outcome could not be confirmed, so a replayed state cannot be ruled out`;
  }
  if (newest.headSha !== payload.deployedSha) {
    return `the signed state names ${payload.deployedSha}, but the newest successful publish run deployed ${newest.headSha}`;
  }
  const recorded = typeof payload.deployedRun === 'string' ? payload.deployedRun.split('/')[0] : '';
  if (recorded !== String(newest.databaseId)) {
    return `the signed state was issued by publish run ${recorded || '(none)'}, but the newest successful publish run is ${newest.databaseId}`;
  }
  return null;
}

/**
 * The full verdict: signature, schema, chain and run-history binding.
 * `baseline` is the only value the workflow may use, and it is non-null only
 * when every check passed.
 */
export function verifyBaseline({ document, publicKeyPem, runs, currentRunId, contract, expectedEnvironment = '', now = Date.now() }) {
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
  const history = runHistoryProblem(payload, runs, currentRunId, contract);
  if (history) return { ...empty, ...info, problem: `the host baseline cannot be trusted: ${history}` };
  return { ...empty, ...info, ok: true, baseline: verified.baseline };
}

/** The environments a release host may state, matching the agent's own list. */
export const RELEASE_ENVIRONMENTS = ['production', 'staging'];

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
export function evaluateGate({ baseline, problem, migrationsChanged, migrationPreapproved, environment = null }) {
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
  if (baselineKnown && !migrationsChanged) {
    return { allowed: true, highRisk: false, reason: `no migration file changed since the authenticated deployed commit ${baselineSha}` };
  }
  if (preapproved) {
    return {
      allowed: true,
      highRisk: true,
      reason: migrationsChanged
        ? 'migration files changed since the deployed commit; the operator attested that production was backed up and migrated by hand'
        : `the deployed baseline is unknown (${statedProblem || 'no authenticated baseline'}); the operator attested that production was backed up and migrated by hand`,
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
    const runsText = readOrNull(args.runs);
    let runs = null;
    if (runsText !== null) {
      try {
        runs = JSON.parse(runsText);
      } catch {
        runs = null;
      }
    }
    const result = verifyBaseline({
      document,
      publicKeyPem: readOrNull(args['public-key']) ?? '',
      runs,
      currentRunId: typeof args['current-run'] === 'string' ? args['current-run'] : '',
      expectedEnvironment: typeof args.environment === 'string' ? args.environment : '',
      now: typeof args.now === 'string' && !Number.isNaN(Date.parse(args.now)) ? Date.parse(args.now) : Date.now(),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(result.baseline ? 0 : 1);
  } catch (error) {
    process.stderr.write(`verify-deployed-state: ${error && error.message ? error.message : String(error)}\n`);
    process.exit(2);
  }
}
