#!/usr/bin/env node
/*
 * cPanel release agent for Xdars Exam Center.
 *
 * Why this file exists
 * --------------------
 * The host has no SSH. The only remote access is an explicit-FTPS account that
 * is chrooted to /home/xdars/xdars-deploy, so GitHub Actions can upload files
 * there but can never write to the application root /home/xdars/xdars. A cPanel
 * cron job, however, runs as the same Linux user that owns both directories, so
 * it can finish the job the FTP account cannot: validate an uploaded release and
 * apply it to the application root.
 *
 * Where the agent lives
 * ---------------------
 * The agent is installed OUTSIDE the FTP chroot, in its own directory:
 *
 *   /home/xdars/xdars-deploy-agent/apply-release.mjs   the program
 *   /home/xdars/xdars-deploy-agent/state-signing.key   Ed25519 key that signs the state (mode 600)
 *   /home/xdars/xdars-deploy-agent/state.json          signed deployment state (authoritative)
 *   /home/xdars/xdars-deploy-agent/reports/            one report per run
 *   /home/xdars/xdars-deploy-agent/work/               extraction and backup scratch
 *   /home/xdars/xdars-deploy-agent/lock                present only while a run is active
 *   /home/xdars/xdars-deploy-agent/agent.log           cron output
 *
 * The FTP account cannot read or write that directory, so it can never replace
 * the program that runs as the cPanel user. `agentContainmentProblem()` enforces
 * this: the agent refuses to start (exit 2) when its program or its agent root
 * is inside the staging root, or when the staging root is inside the agent root.
 *
 * The contract
 * ------------
 *   <staging>/incoming/<commit>/release.tar.gz   uploaded by the workflow
 *   <staging>/incoming/<commit>/manifest.json    uploaded LAST, by the workflow
 *   <staging>/incoming/<commit>/report.json      written here, read back over FTP
 *   <staging>/deployed.json                      signed copy of state.json for the workflow
 *   <agent root>/release-signing.pub             public half of the workflow's release key
 *
 * The FTP account can write everything under the staging root, `deployed.json`
 * included, so that file is never authoritative: the workflow only accepts a
 * baseline from it when its Ed25519 signature verifies with a public key it
 * already trusts. The private key lives in the agent root, outside the chroot.
 *
 * The same FTP account can write every package in `incoming/`, so the package
 * itself is never taken at its word either. A manifest (format 2) states a
 * channel and, for the production channel, carries a signed provenance block
 * naming the approved publish workflow, its run, the owner dispatch and the
 * exact manifest it signed. The signature is made with a key that exists only
 * as a GitHub Actions secret in that workflow's owner-gated publish job, so a
 * package staged by any other workflow — the staging dry run included — cannot
 * be signed and is refused before a single file is read. The public half is
 * installed here, outside the chroot, as `release-signing.pub`. An older,
 * unsigned (format 1) manifest is refused outright: there is no fallback.
 *
 * A release is applied only when its channel is production, its provenance
 * verifies with the installed key, its manifest is well formed, its commit is a
 * full 40-character SHA that matches its directory name, the archive checksum
 * matches, every archive member is a plain file or directory inside the allowed
 * release paths, and the extracted tree matches the manifest file-for-file.
 *
 * What it never does
 * ------------------
 *   - it never runs database migrations,
 *   - it never touches .env (a release containing one is refused),
 *   - it never deletes anything it did not itself deploy (it removes only paths
 *     recorded in the previous release manifest),
 *   - it never writes the signing key, or any private key material, into the
 *     staging root: only the public keyId and the signature are mirrored there,
 *   - it never follows a symbolic link: every path component from the
 *     application root down is checked before a backup, a write, a rename or a
 *     delete, and a link anywhere on the way stops the operation,
 *   - it never changes the application root path, the domain or any other
 *     cPanel application.
 *
 * Run it from cron, e.g. every five minutes:
 *
 *   /home/xdars/nodevenv/xdars/24/bin/node \
 *     /home/xdars/xdars-deploy-agent/apply-release.mjs >> \
 *     /home/xdars/xdars-deploy-agent/agent.log 2>&1
 *
 * Add --dry-run to validate the pending release and write a report without
 * touching the application root; that is the smoke test in the runbook. A
 * dry-run report is never a publish: it says `dry_run`, and the next real run
 * still applies the release.
 *
 * Exit codes: 0 = nothing to do or the release was applied, 1 = the release
 * failed (and was rolled back), 2 = the agent could not run (configuration).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Transform } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

/**
 * Manifest format 2 adds the release channel and, on the production channel, a
 * signed provenance block. Format 1 is the old unsigned manifest: it is never
 * production-eligible, so this agent refuses it instead of falling back to it.
 */
export const MANIFEST_FORMAT = 2;
export const MANIFEST_FILE = 'manifest.json';
export const REPORT_FILE = 'report.json';
export const ARCHIVE_FILE = 'release.tar.gz';
export const DEPLOYED_MIRROR_FILE = 'deployed.json';
export const RELEASE_MANIFEST_FILE = '.release-manifest.json';
export const DEPLOYED_SHA_FILE = '.deployed-sha';

/** The only channel this agent will ever apply. */
export const PRODUCTION_CHANNEL = 'production';
export const RELEASE_CHANNELS = [PRODUCTION_CHANNEL, 'staging'];

/**
 * The approved publishing workflow and the shape of its provenance statement.
 * The signing key exists only as a GitHub Actions secret in that workflow's
 * owner-gated publish job, so no other workflow (the staging dry run included)
 * can produce a package this agent accepts.
 */
export const PRODUCTION_WORKFLOW = '.github/workflows/publish.yml';

/**
 * The agent's own version, reported by `apply-release.mjs --version`.
 *
 * The host has no SSH, so an operator cannot diff the installed file against
 * `main`: the only reliable question to ask the host is "which contract do you
 * implement?". `2.0.0` is the first build that understands manifest format 2
 * (release provenance) and signed state format 2, so a publish is only safe
 * once the installed agent reports at least this version. See
 * docs/HOST-AGENT-UPGRADE-CHECKLIST.md.
 *
 * `2.1.0` keeps that contract and fixes how a release is proven live:
 *   - the probe URL is built with `URL`, so a trailing slash in
 *     CMEC_HEALTH_BASE_URL can no longer turn into `//health/ready` (a path the
 *     API answers with its own 404);
 *   - the target is probed BEFORE a single file is replaced, so a wrong health
 *     URL costs one refused run instead of a full apply and a rollback;
 *   - the post-restart probe backs off, and tells "the API says there is no such
 *     route" apart from "the host answered for an application that is not
 *     serving yet";
 *   - a production release must prove `deployedCommit`, and the report carries
 *     the URL, the status, the answer class and any startup error it saw;
 *   - a rollback proves the PREVIOUS commit is serving again, and a rollback
 *     that could not finish — or that finished but could not prove the previous
 *     commit is serving — is reported as critical with its backup kept;
 *   - a re-uploaded commit is a no-op only when the tree really is that
 *     release, so a run interrupted mid-apply is re-applied, not certified;
 *   - `--diagnose` answers, read-only, whether the process answering the health
 *     URL is the tree in the application root.
 */
export const AGENT_VERSION = '2.2.0';
export const PROVENANCE_FORMAT = 1;
export const PROVENANCE_SCHEMA = 'cmec-release-provenance/1';
export const PROVENANCE_ALGORITHM = 'ed25519';
export const PROVENANCE_PUBLIC_KEY_FILE = 'release-signing.pub';
export const DEFAULT_RELEASE_REPOSITORY = 'hajpersh-lgtm/classmanager-exam-center3';
export const DEFAULT_RELEASE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/* ---------------------------------------------------------------- arguments */

/*
 * The command line is a safety boundary, not a convenience.
 *
 * The build installed on the host before 2.0.0 has no argument handling at all:
 * `--version` is silently ignored and the process falls through into a full
 * release run. 2.0.0 answers the flags below, and it refuses everything else
 * instead of ignoring it. That matters because an ignored flag is worse than a
 * rejected one: `--dryrun` (a typo) would otherwise be a real release, and a
 * mistyped `--version` would otherwise take the lock and start publishing.
 *
 * Only one mode may be given at a time. `--version` and `--preflight` are
 * answered before `config()`, so they read no environment variable, take no
 * lock, write no file, and reach no network.
 */
export const AGENT_USAGE = `usage:
  node apply-release.mjs              apply the pending production release (cron)
  node apply-release.mjs --dry-run    validate a pending package and report; apply nothing
  node apply-release.mjs --preflight  read-only upgrade readiness report; apply nothing
  node apply-release.mjs --diagnose   read-only agent, release, Passenger and health report
  node apply-release.mjs --version    print the contract this build implements
  node apply-release.mjs --help       print this text

Use one mode at a time. An unknown argument is a configuration error (exit 2):
a flag this agent silently ignored could turn a dry run into a real release.
`;

export const AGENT_MODES = ['--version', '--preflight', '--diagnose', '--dry-run', '--help'];

/**
 * Parses the agent's own arguments. Pure: no environment, no file system.
 * Returns { ok, errors, mode, version, preflight, diagnose, dryRun, help }.
 */
export function parseAgentArguments(argv = []) {
  const errors = [];
  const modes = [];
  for (const argument of argv) {
    if (typeof argument !== 'string') {
      errors.push('an argument is not a string');
      continue;
    }
    if (argument === '-h') modes.push('--help');
    else if (AGENT_MODES.includes(argument)) modes.push(argument);
    else errors.push(`unknown argument ${JSON.stringify(argument)}`);
  }
  const unique = [...new Set(modes)];
  if (unique.length > 1) errors.push(`use one mode at a time, not ${unique.join(' + ')}`);
  const mode = errors.length === 0 && unique.length === 1 ? unique[0] : null;
  return {
    ok: errors.length === 0,
    errors,
    mode,
    version: mode === '--version',
    preflight: mode === '--preflight',
    diagnose: mode === '--diagnose',
    dryRun: mode === '--dry-run',
    help: mode === '--help',
  };
}

/** Release paths: the only tree a manifest may write into. */
const ALLOWED_ROOTS = ['public/', 'backend/dist/', 'backend/node_modules/', 'src/core/'];
const ALLOWED_FILES = new Set(['backend/package.json', 'deploy/csp.js', 'deploy/cpanel/server.js']);

/** Files that belong to the host, never to a release. */
const FORBIDDEN_NAMES = new Set(['.env', '.env.local', '.env.production', '.env.production.local']);

/** Files the agent insists on seeing after extraction. */
const REQUIRED_FILES = [
  'public/index.html',
  'backend/dist/main.js',
  'deploy/cpanel/server.js',
  'src/core/grading.js',
];

/** Results that finish a release directory for one workflow run. */
const TERMINAL_RESULTS = new Set(['applied', 'noop', 'rejected', 'rolled_back', 'failed', 'superseded']);

/** Results that prove the release is actually serving. */
const PUBLISHED_RESULTS = new Set(['applied', 'noop']);

const SHA_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const SAFE_PATH_RE = /^[A-Za-z0-9._@+/-]+$/;

/**
 * Signed deployment state: format, key file and the results it may record.
 * Format 2 is the signed envelope; the old plain `{ format: 1, deployedSha }`
 * mirror is a different document and is refused.
 */
export const STATE_FORMAT = 2;
export const STATE_ALGORITHM = 'ed25519';
export const STATE_FILE = 'state.json';
export const STATE_KEY_FILE = 'state-signing.key';

const STATE_RESULTS = new Set([...TERMINAL_RESULTS, 'dry_run']);
const STATE_ID_RE = /^[0-9a-f]{32}$/;
const RUN_PAIR_RE = /^\d+\/\d+$/;
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/* ------------------------------------------------------------------ helpers */

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readFileOrNull(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function writeFileAtomic(target, contents, mode = 0o644) {
  const tmp = `${target}.cmec-tmp-${process.pid}`;
  fs.writeFileSync(tmp, contents, { mode });
  fs.renameSync(tmp, target);
}

function writeJsonAtomic(target, value) {
  writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
}

/** Writes `raw` back, or removes the file when there was nothing before. */
function restoreFile(target, raw) {
  if (raw === null) fs.rmSync(target, { force: true });
  else writeFileAtomic(target, raw);
}

/** True when `rel` is a release path this agent is willing to write. */
export function isAllowedReleasePath(rel) {
  if (ALLOWED_FILES.has(rel)) return true;
  return ALLOWED_ROOTS.some((root) => rel.startsWith(root) && rel.length > root.length);
}

/** Path safety for one manifest entry. Returns an error string or null. */
export function pathProblem(rel) {
  if (typeof rel !== 'string' || rel === '') return 'path is empty';
  if (rel.length > 512) return 'path is too long';
  if (rel.includes('\0') || rel.includes('\\')) return 'path contains a forbidden character';
  if (rel.startsWith('/')) return 'path is absolute';
  if (rel.includes('//')) return 'path contains an empty segment';
  if (!SAFE_PATH_RE.test(rel)) return 'path contains characters a release may not use';
  const segments = rel.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return 'path contains a traversal segment';
    if (FORBIDDEN_NAMES.has(segment)) return 'path is a host configuration file';
    if (segment.startsWith('.env')) return 'path is a host configuration file';
    if (segment.startsWith('.cmec-')) return 'path uses a reserved agent prefix';
  }
  if (!isAllowedReleasePath(rel)) return 'path is outside the release paths';
  return null;
}

/* ------------------------------------------------ signed deployment state */

/*
 * The workflow learns the deployed commit from <staging>/deployed.json, which
 * lives inside the FTP chroot and can therefore be rewritten by the FTP
 * account. A JSON-parse or SHA-format check proves nothing about who wrote it,
 * so the agent signs the state with an Ed25519 key kept in the agent root and
 * the workflow accepts a baseline only when that signature verifies with the
 * public key it already trusts.
 *
 * The signed document is
 *
 *   { format, algorithm, keyId, payload, signature }
 *
 * where `signature` is the Ed25519 signature (base64) over the canonical JSON
 * of `payload`, and `keyId` is the sha256 of the signing key's public half, so
 * a state signed by any other key is refused even if it is well formed. The
 * payload carries the monotonic `sequence`, a random `stateId`, the issuing
 * `issuedAt`, the commit and the publish run that deployed it, and the previous
 * deployed commit — enough to spot a replayed or ambiguous state.
 */

/** Deterministic JSON: keys sorted at every level, no whitespace. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/** Stable id for a signing key: sha256 over its DER (SPKI) encoding. */
export function keyIdOf(publicKey) {
  return crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

/** Signs one state payload into the document written to disk. */
export function signDeployedState(payload, privateKey) {
  const signature = crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKey);
  return {
    format: STATE_FORMAT,
    algorithm: STATE_ALGORITHM,
    keyId: keyIdOf(crypto.createPublicKey(privateKey)),
    payload,
    signature: signature.toString('base64'),
  };
}

const isSha = (value) => typeof value === 'string' && SHA_RE.test(value);
const isTime = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isDigest = (value) => typeof value === 'string' && DIGEST_RE.test(value);

/* ------------------------------------------------- release provenance */

/*
 * Why a signature and not a manifest field
 * ----------------------------------------
 * The manifest sits in the FTP chroot, so `workflow`, `workflowRun` and even an
 * `ownerApproved: true` field inside it prove nothing: whoever can upload a
 * package can write any of them. What a staging dry-run upload cannot do is
 * sign, because the signing key exists only as a GitHub Actions secret in the
 * owner-gated publish job of the approved workflow.
 *
 * The signed statement is
 *
 *   { format, algorithm, keyId, payload, signature }
 *
 * where `signature` is the Ed25519 signature (base64) over the canonical JSON of
 * `payload`, and `payload.manifestDigest` is the sha256 of the canonical JSON of
 * the manifest with the provenance block removed. The digest is what binds the
 * signature to the archive, the file list, the commit and the run id: changing
 * any of them changes the digest, and the signature no longer verifies.
 */

/** Digest of a manifest's body: everything the provenance signature covers. */
export function manifestDigest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
  const body = { ...manifest };
  delete body.provenance;
  return crypto.createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

/** The channel a manifest claims, or null when it claims none this agent knows. */
export function channelOf(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
  return typeof manifest.channel === 'string' && RELEASE_CHANNELS.includes(manifest.channel) ? manifest.channel : null;
}

/**
 * Verifies a production package's provenance with the trusted release key.
 * Returns { ok, errors, payload } and never throws on bad input: any problem
 * means the package is not production-eligible, which is a rejection, not a
 * crash.
 */
export function verifyReleaseProvenance(
  manifest,
  { publicKey = null, repository = DEFAULT_RELEASE_REPOSITORY, now = Date.now(), maxAgeMs = DEFAULT_RELEASE_MAX_AGE_MS } = {},
) {
  const provenance = manifest && typeof manifest === 'object' ? manifest.provenance : null;
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) {
    return {
      ok: false,
      payload: null,
      errors: ['the release has no provenance: only a package signed by the approved publish workflow is production-eligible'],
    };
  }

  const errors = [];
  if (provenance.format !== PROVENANCE_FORMAT) {
    errors.push(`unsupported provenance format ${JSON.stringify(provenance.format)}`);
  }
  if (provenance.algorithm !== PROVENANCE_ALGORITHM) {
    errors.push(`unsupported provenance algorithm ${JSON.stringify(provenance.algorithm)}`);
  }
  const payload = provenance.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, payload: null, errors: [...errors, 'the provenance payload is missing'] };
  }

  if (!publicKey) {
    return {
      ok: false,
      payload: null,
      errors: [
        ...errors,
        `this host has no trusted release signing key (expected ${PROVENANCE_PUBLIC_KEY_FILE} in the agent root); no production release can be verified until it is installed`,
      ],
    };
  }

  if (provenance.keyId !== keyIdOf(publicKey)) {
    errors.push('the provenance was signed by a different key than the one this host trusts');
  }
  if (typeof provenance.signature !== 'string' || provenance.signature === '') {
    errors.push('the provenance signature is missing');
  }
  if (errors.length === 0) {
    let verified = false;
    try {
      verified = crypto.verify(
        null,
        Buffer.from(canonicalJson(payload), 'utf8'),
        publicKey,
        Buffer.from(provenance.signature, 'base64'),
      );
    } catch {
      verified = false;
    }
    if (!verified) errors.push('the provenance signature does not match its payload');
  }

  const expected = (label, actual, wanted) => {
    if (actual !== wanted) errors.push(`${label} is ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`);
  };
  const owner = typeof repository === 'string' ? repository.split('/')[0] : null;
  const archiveSha256 = manifest.archive && typeof manifest.archive === 'object' ? manifest.archive.sha256 : null;

  expected('the provenance schema', payload.schema, PROVENANCE_SCHEMA);
  expected('the provenance channel', payload.channel, PRODUCTION_CHANNEL);
  expected('the provenance repository', payload.repository, repository);
  expected('the provenance repository owner', payload.repositoryOwner, owner);
  expected('the provenance workflow', payload.workflow, PRODUCTION_WORKFLOW);
  expected('the provenance event', payload.event, 'workflow_dispatch');
  expected('the provenance ref', payload.ref, 'refs/heads/main');
  expected('the provenance actor', payload.actor, owner);
  expected('the provenance triggering actor', payload.triggeringActor, owner);
  expected('the provenance commit', payload.commit, manifest.commit);
  expected('the provenance workflow run', payload.workflowRun, manifest.workflowRun);
  expected('the provenance run id and attempt', `${payload.runId}/${payload.runAttempt}`, payload.workflowRun);
  expected('the provenance archive digest', payload.archiveSha256, archiveSha256);
  expected('the provenance manifest digest', payload.manifestDigest, manifestDigest(manifest));

  if (!isDigest(payload.manifestDigest)) errors.push('the provenance manifest digest is not a sha256 digest');
  if (!isTime(payload.issuedAt)) {
    errors.push('the provenance issuedAt is not a timestamp');
  } else {
    const age = now - Date.parse(payload.issuedAt);
    if (age < -FUTURE_SKEW_MS) errors.push('the provenance issuedAt is in the future');
    else if (Number.isFinite(maxAgeMs) && maxAgeMs > 0 && age > maxAgeMs) {
      errors.push(
        `the provenance is older than ${Math.round(maxAgeMs / 3600000)} hours; re-run the approved publish workflow instead of applying a replayed package`,
      );
    }
  }

  return { ok: errors.length === 0, errors, payload };
}

/**
 * Loads the public half of the workflow's release signing key. A missing file is
 * not fatal — the agent still validates and refuses packages — but every
 * production release is then rejected until the key is installed.
 */
export function loadReleasePublicKey(keyFile) {
  let pem;
  try {
    pem = fs.readFileSync(keyFile);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  // The trust anchor is public by definition. `crypto.createPublicKey` happily
  // derives the public half of a private key, so installing the wrong half would
  // leave the release signing secret on the host and still verify every package.
  // Refuse the file instead of accepting secret material the host must not have.
  if (/PRIVATE KEY/.test(pem.toString('utf8'))) {
    throw new Error(
      `the release signing public key ${keyFile} contains a private key; install only the public half and keep the private key on the trusted machine`,
    );
  }
  const key = crypto.createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`the release signing public key ${keyFile} is ${key.asymmetricKeyType}; an Ed25519 key is required`);
  }
  return key;
}

/**
 * Schema and chain checks on a payload whose signature already verified. A
 * valid signature over an incomplete or self-contradicting payload is still
 * refused: a state that cannot be read the same way twice is not a baseline.
 */
export function statePayloadProblems(payload, now = Date.now()) {
  const problems = [];
  if (!isCount(payload.sequence) || payload.sequence < 1) problems.push('sequence is not a positive integer');
  if (!isTime(payload.issuedAt)) problems.push('issuedAt is not a timestamp');
  else if (Date.parse(payload.issuedAt) - now > FUTURE_SKEW_MS) problems.push('issuedAt is in the future');
  if (typeof payload.stateId !== 'string' || !STATE_ID_RE.test(payload.stateId)) problems.push('stateId is not a 128-bit hex id');
  if (typeof payload.lastResult !== 'string' || !STATE_RESULTS.has(payload.lastResult)) problems.push('lastResult is not a known result');
  // Absent on a state written before R11 (accepted for compatibility); when
  // present it must name a real environment, so two hosts can never be confused.
  if (payload.environment !== undefined && !RELEASE_ENVIRONMENTS.includes(payload.environment)) {
    problems.push('environment is not a known release environment');
  }
  if (payload.lastCommit !== null && !isSha(payload.lastCommit)) problems.push('lastCommit is not a full 40-character SHA');
  if (payload.lastWorkflowRun !== null && typeof payload.lastWorkflowRun !== 'string') problems.push('lastWorkflowRun is not a run pair');
  if (payload.deployedSha === null) {
    if (payload.deployedSequence !== 0) problems.push('deployedSequence must be 0 when no commit is deployed');
    if (payload.deployedRun !== null) problems.push('deployedRun must be null when no commit is deployed');
  } else if (!isSha(payload.deployedSha)) {
    problems.push('deployedSha is not a full 40-character SHA');
  } else {
    if (!isCount(payload.deployedSequence) || payload.deployedSequence < 1) problems.push('deployedSequence is not a sequence number');
    else if (isCount(payload.sequence) && payload.deployedSequence > payload.sequence) problems.push('deployedSequence is newer than sequence');
    if (!isTime(payload.deployedAt)) problems.push('deployedAt is not a timestamp');
    if (payload.deployedRun !== null && (typeof payload.deployedRun !== 'string' || !RUN_PAIR_RE.test(payload.deployedRun))) {
      problems.push('deployedRun is not a <run id>/<attempt> pair');
    }
  }
  if (payload.previousDeployedSha !== null && !isSha(payload.previousDeployedSha)) {
    problems.push('previousDeployedSha is not a full 40-character SHA');
  }
  if (!isCount(payload.previousDeployedSequence)) {
    problems.push('previousDeployedSequence is not a sequence number');
  } else {
    if (isCount(payload.deployedSequence) && payload.previousDeployedSequence > payload.deployedSequence) {
      problems.push('previousDeployedSequence is newer than deployedSequence');
    }
    if ((payload.previousDeployedSequence === 0) !== (payload.previousDeployedSha === null)) {
      problems.push('previousDeployedSha and previousDeployedSequence disagree');
    }
  }
  return problems;
}

/**
 * Verifies a signed state document with a trusted public key.
 * Returns { ok, baseline, reason, payload } and never throws on bad input:
 * `ok: false` means "not a baseline", which the workflow treats as High Risk.
 */
export function verifySignedState(document, publicKey, { now = Date.now() } = {}) {
  const fail = (reason) => ({ ok: false, baseline: null, reason, payload: null });
  if (!document || typeof document !== 'object' || Array.isArray(document)) return fail('the signed state is not an object');
  if (document.format !== STATE_FORMAT) return fail(`unsupported state format ${JSON.stringify(document.format)}`);
  if (document.algorithm !== STATE_ALGORITHM) return fail(`unsupported state algorithm ${JSON.stringify(document.algorithm)}`);
  if (document.keyId !== keyIdOf(publicKey)) return fail('the state was signed by a different key');
  if (typeof document.signature !== 'string' || document.signature === '') return fail('the signature is missing');
  const payload = document.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail('the payload is missing');
  let verified = false;
  try {
    verified = crypto.verify(
      null,
      Buffer.from(canonicalJson(payload), 'utf8'),
      publicKey,
      Buffer.from(document.signature, 'base64'),
    );
  } catch {
    verified = false;
  }
  if (!verified) return fail('the signature does not match the payload');
  const problems = statePayloadProblems(payload, now);
  if (problems.length > 0) return fail(`the signed state is inconsistent: ${problems.join('; ')}`);
  if (payload.deployedSha === null) {
    return { ok: true, baseline: null, reason: 'the signed state records no deployed commit yet', payload };
  }
  return { ok: true, baseline: payload.deployedSha, reason: null, payload };
}

/**
 * Loads the agent's Ed25519 signing key. It must be a regular file outside the
 * FTP chroot, readable only by its owner, so the FTP account can neither read
 * the key nor write the state that is signed with it.
 */
export function loadStateKey(keyFile, stagingRoot) {
  let real;
  try {
    real = fs.realpathSync(keyFile);
  } catch {
    throw new Error(`the state signing key ${keyFile} is missing; generate one as described in docs/FTPS-CRON-RELEASE.md`);
  }
  if (isInside(canonical(stagingRoot), real)) {
    throw new Error(`the state signing key ${real} is inside the FTP staging root; keep it outside the FTP chroot`);
  }
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Error(`the state signing key ${real} is not a regular file`);
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`the state signing key ${real} is accessible by group or other (mode ${(stat.mode & 0o777).toString(8)}); chmod 600 it`);
  }
  let key;
  try {
    key = crypto.createPrivateKey(fs.readFileSync(real));
  } catch (error) {
    throw new Error(`the state signing key ${real} could not be read: ${error.message}`);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`the state signing key ${real} is ${key.asymmetricKeyType}; an Ed25519 key is required`);
  }
  return { keyFile: real, key, publicKey: crypto.createPublicKey(key) };
}

/* --------------------------------------------------- agent / FTP separation */

function canonical(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The agent must not live inside the FTP chroot: an FTP account that could
 * rewrite the program running as the cPanel user would defeat the whole point of
 * validating the package on the host. Returns a message when the layout is
 * unsafe, or null.
 */
export function agentContainmentProblem(agentRoot, stagingRoot, selfPath = fileURLToPath(import.meta.url)) {
  const agent = canonical(agentRoot);
  const staging = canonical(stagingRoot);
  const program = canonical(selfPath);
  if (isInside(staging, program)) {
    return `the agent program ${program} is inside the FTP staging root ${staging}; the FTP account could rewrite it. Install it outside the FTP chroot (default /home/xdars/xdars-deploy-agent).`;
  }
  if (isInside(staging, agent)) {
    return `the agent root ${agent} is inside the FTP staging root ${staging}; state, reports and the lock would be writable over FTP. Point CMEC_AGENT_ROOT outside the FTP chroot (default /home/xdars/xdars-deploy-agent).`;
  }
  if (isInside(agent, staging)) {
    return `the FTP staging root ${staging} is inside the agent root ${agent}; the upload area must stay a separate directory.`;
  }
  return null;
}

/* --------------------------------------------------------------- preflight */

/*
 * Upgrade readiness, answered read-only.
 *
 * Everything an operator has to check by hand before a first publish — the
 * application root is the right directory, the agent is outside the FTP chroot,
 * the two keys are installed with the right type and mode, no release path is a
 * symbolic link, the environment and health URL are stated, the existing state
 * verifies — is a pure function of the filesystem and the environment. Keeping
 * it here, as `preflightReport`, means the same checks the host runs can be run
 * against a throwaway directory in the test suite: no host, no network, no cron.
 *
 * It takes no lock, writes no file, starts nothing and probes no URL, so it is
 * safe to run before an upgrade, after one, and while cron is enabled.
 */

/** The roots this agent uses, from the environment, with the same defaults. */
export function rootsFromEnv(env = process.env) {
  return {
    appRoot: env.CMEC_APP_ROOT || '/home/xdars/xdars',
    stagingRoot: env.CMEC_STAGING_ROOT || '/home/xdars/xdars-deploy',
    agentRoot: env.CMEC_AGENT_ROOT || '/home/xdars/xdars-deploy-agent',
  };
}

/** Every component of `rel` under `root` that is a symbolic link. */
function symlinkComponents(root, rel) {
  const found = [];
  let current = root;
  for (const segment of rel.split('/').filter(Boolean)) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      // A missing component cannot hide a link below it.
      return found;
    }
    if (stat.isSymbolicLink()) found.push(path.relative(root, current));
  }
  return found;
}

/**
 * Read-only readiness report. Returns
 * { ok, agent, environment, roots, checks, problems, at } and never throws.
 * `ok` is false when a blocking check failed; advisory checks are reported but
 * do not block (a missing `incoming/` directory, an absent state).
 */
export function preflightReport(options = {}) {
  const roots = rootsFromEnv({});
  const appRoot = options.appRoot ?? roots.appRoot;
  const stagingRoot = options.stagingRoot ?? roots.stagingRoot;
  const agentRoot = options.agentRoot ?? roots.agentRoot;
  const environment = options.environment ?? '';
  const healthBaseUrl = options.healthBaseUrl ?? '';
  const stateKeyFile = options.stateKeyFile ?? path.join(agentRoot, STATE_KEY_FILE);
  const releasePublicKeyFile = options.releasePublicKeyFile ?? path.join(agentRoot, PROVENANCE_PUBLIC_KEY_FILE);
  const selfPath = options.selfPath ?? fileURLToPath(import.meta.url);
  const now = options.now ?? Date.now();

  const checks = [];
  const problems = [];
  const add = (id, ok, detail, blocking = true) => {
    checks.push({ id, ok, detail });
    if (!ok && blocking) problems.push(`${id}: ${detail}`);
  };

  const serverJs = path.join(appRoot, 'deploy', 'cpanel', 'server.js');
  const appRootOk = fs.existsSync(serverJs);
  add(
    'app-root',
    appRootOk,
    appRootOk
      ? `${appRoot} looks like the application root`
      : `${appRoot} does not look like the Xdars application root (deploy/cpanel/server.js is missing)`,
  );

  const containment = agentContainmentProblem(agentRoot, stagingRoot, selfPath);
  add(
    'containment',
    containment === null,
    containment ?? `the agent root ${agentRoot} is outside the FTP staging root ${stagingRoot}`,
  );

  const environmentOk = RELEASE_ENVIRONMENTS.includes(environment);
  add(
    'environment',
    environmentOk,
    environmentOk
      ? `CMEC_ENV=${environment}`
      : `CMEC_ENV is ${environment ? JSON.stringify(environment) : 'not set'}; a real release must state production or staging`,
  );

  let statePublicKey = null;
  try {
    const stateKey = loadStateKey(stateKeyFile, stagingRoot);
    statePublicKey = stateKey.publicKey;
    add('state-key', true, `${stateKey.keyFile} is an Ed25519 key outside the FTP chroot, mode 600`);
  } catch (error) {
    add('state-key', false, error.message);
  }

  try {
    const releasePublicKey = loadReleasePublicKey(releasePublicKeyFile);
    add(
      'release-public-key',
      releasePublicKey !== null,
      releasePublicKey
        ? `${releasePublicKeyFile} is an Ed25519 public key`
        : `${releasePublicKeyFile} is missing; every production package is rejected until it is installed`,
    );
  } catch (error) {
    add('release-public-key', false, error.message);
  }

  const incomingDir = path.join(stagingRoot, 'incoming');
  let incomingOk = false;
  let incomingDetail = `${incomingDir} is missing; the publish workflow creates it on the first upload`;
  try {
    incomingOk = fs.statSync(incomingDir).isDirectory();
    incomingDetail = incomingOk ? `${incomingDir} exists` : `${incomingDir} is not a directory`;
    if (incomingOk) {
      try {
        fs.accessSync(incomingDir, fs.constants.R_OK | fs.constants.W_OK);
      } catch {
        incomingOk = false;
        incomingDetail = `${incomingDir} is not readable and writable by this user`;
      }
    }
  } catch {
    // keep the "missing" detail
  }
  add('staging-incoming', incomingOk, incomingDetail, false);

  const links = [];
  for (const rel of [...ALLOWED_ROOTS, ...ALLOWED_FILES]) {
    for (const link of symlinkComponents(appRoot, rel.endsWith('/') ? rel.slice(0, -1) : rel)) links.push(link);
  }
  const uniqueLinks = [...new Set(links)];
  add(
    'release-paths',
    uniqueLinks.length === 0,
    uniqueLinks.length === 0
      ? 'no release path is a symbolic link'
      : `symbolic link on a release path: ${uniqueLinks.join(', ')}; the agent refuses to follow it`,
  );

  let healthOk = false;
  let healthDetail = 'CMEC_HEALTH_BASE_URL is not set; a real release refuses to run without it';
  try {
    // Resolved the way the probe resolves it, so `--preflight` shows the exact
    // URLs a release would ask and refuses a value that cannot describe a base.
    const readyUrl = healthUrl(healthBaseUrl, 'health/ready');
    healthOk = true;
    healthDetail = `CMEC_HEALTH_BASE_URL=${healthBaseUrl} (the probe asks ${readyUrl})`;
  } catch (error) {
    healthDetail = error.message;
  }
  add('health-url', healthOk, healthDetail);

  const statePath = path.join(agentRoot, STATE_FILE);
  if (!fs.existsSync(statePath)) {
    add('state', true, `no ${STATE_FILE} yet; the state chain starts at sequence 1`, false);
  } else if (!statePublicKey) {
    add('state', false, `${STATE_FILE} cannot be verified without the state signing key`, false);
  } else {
    let detail = `${STATE_FILE} could not be read`;
    let ok = false;
    try {
      const verified = verifySignedState(readJson(statePath), statePublicKey, { now });
      ok = verified.ok;
      detail = verified.ok
        ? `${STATE_FILE} verifies; baseline ${verified.baseline ?? 'none'}`
        : `${STATE_FILE} is not trusted (${verified.reason}); the agent would restart the chain`;
    } catch (error) {
      detail = `${STATE_FILE} could not be read: ${error.message}`;
    }
    add('state', ok, detail, false);
  }

  let programSha256 = null;
  try {
    programSha256 = sha256File(selfPath);
  } catch {
    programSha256 = null;
  }
  add(
    'program',
    programSha256 !== null,
    programSha256 ? `${selfPath} sha256 ${programSha256}` : `${selfPath} could not be read`,
    false,
  );

  return {
    ok: problems.length === 0,
    agent: agentIdentity(),
    environment: environment || null,
    roots: { appRoot, stagingRoot, agentRoot },
    checks,
    problems,
    at: new Date(now).toISOString(),
  };
}

/* ------------------------------------------------------------- diagnostics */

/**
 * One read-only answer to "what does this host think it is running?".
 *
 * It takes no lock, writes no file, touches no restart marker and applies
 * nothing, so it is safe to run while a release is pending or while Passenger is
 * serving. It exists because the earlier rollbacks could not answer their own
 * central question from their reports: is the process that answers the health
 * URL the one that runs the tree in the application root?
 *
 * Returns `{ agent, at, roots, startup, lock, state, appRootMarker, releases,
 * health, verdict }`. `verdict.ok` is false when something it read contradicts
 * something else it read; `verdict.problems` says what.
 */
export async function diagnoseReport(options = {}) {
  const roots = rootsFromEnv({});
  const appRoot = options.appRoot ?? roots.appRoot;
  const stagingRoot = options.stagingRoot ?? roots.stagingRoot;
  const agentRoot = options.agentRoot ?? roots.agentRoot;
  const healthBaseUrl = String(options.healthBaseUrl ?? '').trim();
  const stateKeyFile = options.stateKeyFile ?? path.join(agentRoot, STATE_KEY_FILE);
  const timeoutMs = options.timeoutMs ?? 5000;
  const intervalMs = options.intervalMs ?? 500;
  const now = options.now ?? Date.now();

  const problems = [];
  const startupFile = path.join(appRoot, 'deploy', 'cpanel', 'server.js');
  const startupPresent = fs.existsSync(startupFile);
  if (!startupPresent) {
    problems.push(`${startupFile} is missing: ${appRoot} is not the application root Passenger starts`);
  }

  // cPanel names this host's startup file `<app root>/current/deploy/cpanel/
  // server.js`. When `current` exists, where it really points is the fact that
  // decides whether the tree the agent writes is the tree Passenger runs.
  let current = null;
  try {
    const resolvedRoot = fs.realpathSync(appRoot);
    const currentPath = path.join(appRoot, 'current');
    const resolvedCurrent = fs.realpathSync(currentPath);
    current = { path: currentPath, resolvesTo: resolvedCurrent, isThisRoot: resolvedCurrent === resolvedRoot };
    if (!current.isThisRoot) {
      problems.push(
        `${currentPath} resolves to ${resolvedCurrent}, not ${resolvedRoot}: Passenger may be running a tree this agent never writes`,
      );
    }
  } catch {
    current = null; // no `current` entry: the startup file is directly in the root
  }

  const lockPath = path.join(agentRoot, 'lock');
  let lockContents = null;
  try {
    lockContents = fs.readFileSync(lockPath, 'utf8');
  } catch {
    lockContents = null;
  }
  const lockPid = lockContents === null ? null : lockOwnerPid(lockContents);

  const statePath = path.join(agentRoot, STATE_FILE);
  let state = { present: false };
  if (fs.existsSync(statePath)) {
    try {
      const stateKey = loadStateKey(stateKeyFile, stagingRoot);
      const verified = verifySignedState(readJson(statePath), stateKey.publicKey, { now });
      state = verified.ok
        ? {
            present: true,
            trusted: true,
            sequence: verified.payload.sequence ?? null,
            environment: verified.payload.environment ?? null,
            deployedSha: verified.payload.deployedSha ?? null,
            lastResult: verified.payload.lastResult ?? null,
            lastCommit: verified.payload.lastCommit ?? null,
          }
        : { present: true, trusted: false, reason: verified.reason };
    } catch (error) {
      state = { present: true, trusted: false, reason: error.message };
    }
  }

  const incomingDir = path.join(stagingRoot, 'incoming');
  const releases = [];
  try {
    for (const entry of fs.readdirSync(incomingDir, { withFileTypes: true }).slice(0, 20)) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(incomingDir, entry.name);
      let manifest = null;
      try {
        manifest = readJson(path.join(dir, MANIFEST_FILE));
      } catch {
        manifest = null;
      }
      let result = null;
      try {
        result = readJson(path.join(dir, REPORT_FILE)).result ?? null;
      } catch {
        result = null;
      }
      releases.push({
        directory: entry.name,
        commit: manifest && typeof manifest.commit === 'string' ? manifest.commit : null,
        channel: manifest ? channelOf(manifest) : null,
        archive: fs.existsSync(path.join(dir, ARCHIVE_FILE)),
        report: result,
      });
    }
  } catch {
    // No staging directory yet: there is nothing to list.
  }

  const appRootMarker = deployedCommitOf(appRoot);
  let health = { probed: false, reason: 'CMEC_HEALTH_BASE_URL is not set, so Passenger and the API were not asked' };
  if (healthBaseUrl !== '') {
    const target = await probeTarget(healthBaseUrl, { timeoutMs, intervalMs });
    let reported = null;
    let lastBody = null;
    try {
      const liveUrl = healthUrl(healthBaseUrl, 'health');
      const answer = await readAnswer(await fetch(liveUrl, { signal: AbortSignal.timeout(8000) }));
      lastBody = answer.body || null;
      const parsed = JSON.parse(answer.text);
      reported = parsed && typeof parsed.deployedCommit === 'string' ? parsed.deployedCommit : null;
    } catch (error) {
      reported = null;
      lastBody = error && error.message ? error.message : null;
    }
    health = {
      probed: true,
      url: target.url,
      target,
      deployedCommit: reported,
      matchesAppRootMarker: appRootMarker !== null && reported === appRootMarker,
      lastBody,
    };
    if (!target.ok) {
      problems.push(`the health target is not this API: ${target.error}`);
    } else if (reported === null) {
      problems.push('the API answered but did not report deployedCommit, so the process answering cannot be identified');
    } else if (appRootMarker !== null && reported !== appRootMarker) {
      problems.push(
        `the API reports ${reported} while ${appRoot}/.deployed-sha says ${appRootMarker}: the process answering is not the tree on disk`,
      );
    }
    if (state.trusted === true && state.deployedSha && reported && state.deployedSha !== reported) {
      problems.push(`the signed state says ${state.deployedSha} is deployed, the API reports ${reported}`);
    }
  }

  return {
    agent: { ...agentIdentity(), program: fileURLToPath(import.meta.url) },
    at: new Date(now).toISOString(),
    roots: { appRoot, stagingRoot, agentRoot },
    startup: {
      file: startupFile,
      present: startupPresent,
      compiledApi: fs.existsSync(path.join(appRoot, 'backend', 'dist', 'main.js')),
      current,
    },
    lock: {
      path: lockPath,
      present: lockContents !== null,
      ownerPid: lockPid,
      ownerState: lockPid === null ? null : processState(lockPid),
    },
    state,
    appRootMarker,
    releases,
    health,
    verdict: { ok: problems.length === 0, problems },
  };
}

/* --------------------------------------------------- symlink-safe targets */

function realAppRoot(appRoot) {
  const root = fs.realpathSync(appRoot);
  if (!fs.statSync(root).isDirectory()) throw new Error(`${appRoot} is not a directory`);
  return root;
}

function assertInside(root, target) {
  const rel = path.relative(root, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${target} resolves outside the application root ${root}`);
  }
}

/**
 * Resolves one release path inside the application root, walking every
 * component from the root down.
 *
 * The walk is the security boundary. A symbolic link anywhere on the way — a
 * parent directory, an intermediate directory, or the target itself — stops the
 * operation instead of letting a backup, write, rename or delete follow the link
 * out of the tree. The caller must still have validated `rel` with pathProblem();
 * this re-checks it so a tampered previous manifest cannot widen the paths.
 *
 * Returns { root, path, exists }: the real application root, the absolute target
 * path, and whether every component of it already exists.
 */
export function resolveTarget(appRoot, rel) {
  const problem = pathProblem(rel);
  if (problem) throw new Error(`${rel}: ${problem}`);
  const root = realAppRoot(appRoot);
  const segments = rel.split('/');
  let current = root;
  let exists = true;
  for (let index = 0; index < segments.length; index += 1) {
    const next = path.join(current, segments[index]);
    const stat = exists ? lstatOrNull(next) : null;
    if (!stat) {
      exists = false;
      continue;
    }
    const walked = segments.slice(0, index + 1).join('/');
    if (stat.isSymbolicLink()) {
      throw new Error(`${rel}: ${walked} is a symbolic link; refusing to follow it`);
    }
    if (index < segments.length - 1 && !stat.isDirectory()) {
      throw new Error(`${rel}: ${walked} is not a directory`);
    }
    current = next;
  }
  const target = path.join(root, ...segments);
  assertInside(root, target);
  if (exists) {
    const real = fs.realpathSync(target);
    assertInside(root, real);
    if (real !== target) throw new Error(`${rel}: resolves to ${real}, which is outside the application root`);
  }
  return { root, path: target, exists };
}

/**
 * Creates the missing parent directories of `rel` one level at a time, checking
 * each one right after it is created, so a link that appears mid-way is caught
 * instead of being written through.
 */
export function ensureParents(appRoot, rel) {
  const { root } = resolveTarget(appRoot, rel);
  const segments = rel.split('/').slice(0, -1);
  let current = root;
  for (const segment of segments) {
    const next = path.join(current, segment);
    let stat = lstatOrNull(next);
    if (!stat) {
      fs.mkdirSync(next);
      stat = fs.lstatSync(next);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`${rel}: ${segment} is a symbolic link; refusing to create a directory through it`);
    }
    if (!stat.isDirectory()) throw new Error(`${rel}: ${segment} is not a directory`);
    current = next;
  }
  return current;
}

/* -------------------------------------------------------- manifest checks */

/**
 * Validates a manifest against its own directory name.
 *
 * `options.provenance` carries what a production package has to prove:
 * `{ publicKey, repository, maxAgeMs }`. `options.allowStaging` is set only for
 * a `--dry-run` validation, which may inspect a staging package but never
 * applies one. Everything else is refused, whatever its archive looks like.
 *
 * Returns { ok, errors, manifest } — never throws on bad input.
 */
export function validateManifest(manifest, directoryName, options = {}) {
  const { provenance = null, allowStaging = false, now = Date.now() } = options;
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['manifest is not an object'], manifest: null };
  }
  if (manifest.format !== MANIFEST_FORMAT) {
    errors.push(
      `unsupported manifest format ${JSON.stringify(manifest.format)} (this agent applies only format ${MANIFEST_FORMAT}; an older, unsigned manifest is never production-eligible)`,
    );
  }

  const channel = channelOf(manifest);
  if (!channel) {
    errors.push(`channel must be ${RELEASE_CHANNELS.join(' or ')}`);
  } else if (channel === PRODUCTION_CHANNEL) {
    const verdict = verifyReleaseProvenance(manifest, { ...(provenance || {}), now });
    for (const problem of verdict.errors) errors.push(problem);
  } else {
    if (!allowStaging) {
      errors.push('this package is not a production release: only a package signed by the approved publish workflow is ever applied');
    }
    if (manifest.provenance !== undefined) {
      errors.push('a staging package must not carry production provenance');
    }
  }

  if (typeof manifest.commit !== 'string' || !SHA_RE.test(manifest.commit)) {
    errors.push('commit is not a full 40-character lowercase SHA');
  } else if (manifest.commit !== directoryName) {
    errors.push('commit does not match the directory the release was uploaded to');
  }

  const archive = manifest.archive;
  if (!archive || typeof archive !== 'object') {
    errors.push('archive metadata is missing');
  } else {
    if (archive.name !== ARCHIVE_FILE) errors.push(`archive name must be ${ARCHIVE_FILE}`);
    if (typeof archive.sha256 !== 'string' || !DIGEST_RE.test(archive.sha256)) errors.push('archive sha256 is not a sha256 digest');
    if (!Number.isInteger(archive.size) || archive.size <= 0) errors.push('archive size is missing');
  }

  const files = Array.isArray(manifest.files) ? manifest.files : null;
  if (!files || files.length === 0) {
    errors.push('file list is empty');
  } else {
    const seen = new Set();
    for (const entry of files) {
      if (!entry || typeof entry !== 'object') {
        errors.push('file entry is not an object');
        continue;
      }
      const problem = pathProblem(entry.path);
      if (problem) errors.push(`${String(entry.path)}: ${problem}`);
      if (typeof entry.sha256 !== 'string' || !DIGEST_RE.test(entry.sha256)) {
        errors.push(`${String(entry.path)}: sha256 is not a digest`);
      }
      if (!Number.isInteger(entry.size) || entry.size < 0) {
        errors.push(`${String(entry.path)}: size is missing`);
      }
      if (typeof entry.path === 'string') {
        if (seen.has(entry.path)) errors.push(`${entry.path}: listed twice`);
        seen.add(entry.path);
      }
    }
    for (const required of REQUIRED_FILES) {
      if (!seen.has(required)) errors.push(`required file is missing from the release: ${required}`);
    }
    if (Number.isInteger(manifest.fileCount) && manifest.fileCount !== files.length) {
      errors.push('fileCount does not match the file list');
    }
  }

  return { ok: errors.length === 0, errors, manifest };
}

/* ---------------------------------------------------------- archive checks */

const MAX_EXPANDED_ARCHIVE_BYTES = 1024 * 1024 * 1024;

export async function gunzipArchive(gzipFile, tarFile, maxExpandedBytes = MAX_EXPANDED_ARCHIVE_BYTES) {
  if (!Number.isSafeInteger(maxExpandedBytes) || maxExpandedBytes <= 0 || maxExpandedBytes > MAX_EXPANDED_ARCHIVE_BYTES) {
    throw new Error('the decompressed archive limit is invalid');
  }
  let expandedBytes = 0;
  const limit = new Transform({
    transform(chunk, encoding, callback) {
      expandedBytes += chunk.length;
      if (expandedBytes > maxExpandedBytes) {
        callback(new Error(`decompressed archive exceeds the ${maxExpandedBytes}-byte safety limit`));
        return;
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      fs.createReadStream(gzipFile),
      createGunzip(),
      limit,
      fs.createWriteStream(tarFile, { flags: 'wx', mode: 0o600 }),
    );
  } catch (error) {
    fs.rmSync(tarFile, { force: true });
    throw new Error(`gzip decompression failed: ${error.message}`);
  }
  return expandedBytes;
}

function archiveExpansionLimit(manifest) {
  const declaredBytes = manifest.files.reduce((total, entry) => total + entry.size, 0);
  if (!Number.isSafeInteger(declaredBytes) || declaredBytes > MAX_EXPANDED_ARCHIVE_BYTES) {
    throw new Error('declared release content exceeds the archive safety limit');
  }
  const metadataAllowance = Math.min(64 * 1024 * 1024, Math.max(16 * 1024 * 1024, manifest.files.length * 1024));
  return Math.min(MAX_EXPANDED_ARCHIVE_BYTES, declaredBytes + metadataAllowance);
}

function runTar(tarBin, args) {
  const result = spawnSync(tarBin, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw new Error(`tar could not run: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`tar failed (${result.status}): ${(result.stderr || '').trim().slice(0, 400)}`);
  return result.stdout;
}

export function inspectArchive(tarFile, tarBin = 'tar') {
  const names = runTar(tarBin, ['-tf', tarFile]).split('\n').filter((line) => line !== '');
  const verbose = runTar(tarBin, ['-tvf', tarFile]).split('\n').filter((line) => line !== '');
  if (names.length !== verbose.length) throw new Error('archive listing is inconsistent');
  const entries = [];
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    const type = verbose[index][0];
    const isDirectory = name.endsWith('/');
    if (type !== '-' && type !== 'd') {
      throw new Error(`archive contains a ${type === 'l' ? 'symbolic link' : 'special file'}: ${name}`);
    }
    if (isDirectory) continue;
    const rel = name.replace(/^\.\//, '');
    const problem = pathProblem(rel);
    if (problem) throw new Error(`archive entry ${rel}: ${problem}`);
    entries.push(rel);
  }
  return entries;
}

/** Walks an extracted tree, refusing links and anything that escapes it. */
function walkExtracted(dir) {
  const files = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`extracted tree contains a symbolic link: ${absolute}`);
      if (entry.isDirectory()) {
        stack.push(absolute);
        continue;
      }
      if (!entry.isFile()) throw new Error(`extracted tree contains a special file: ${absolute}`);
      files.push(path.relative(dir, absolute).split(path.sep).join('/'));
    }
  }
  return files.sort();
}

/* ---------------------------------------------------------------- applying */

function backupTargets(appRoot, paths, backupDir) {
  const backedUp = [];
  for (const rel of paths) {
    // Resolving first means a symbolic link anywhere on the path is refused
    // before a single byte is copied out of the application root.
    const { path: source, exists } = resolveTarget(appRoot, rel);
    if (!exists) continue;
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink()) throw new Error(`${rel}: the application root path is a symbolic link; refusing to back up through it`);
    if (!stat.isFile()) continue;
    const target = path.join(backupDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    backedUp.push(rel);
  }
  return backedUp;
}

function putFile(appRoot, rel, source, mode) {
  const parent = ensureParents(appRoot, rel);
  const { path: target } = resolveTarget(appRoot, rel);
  const existing = lstatOrNull(target);
  if (existing && existing.isSymbolicLink()) throw new Error(`${rel}: refusing to replace a symbolic link`);
  if (existing && !existing.isFile()) throw new Error(`${rel}: the target is not a regular file`);
  if (!fs.lstatSync(parent).isDirectory()) throw new Error(`${rel}: parent is not a directory`);
  const tmp = path.join(parent, `.cmec-new-${process.pid}`);
  try {
    fs.copyFileSync(source, tmp);
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function removeFile(appRoot, rel) {
  const { path: target, exists } = resolveTarget(appRoot, rel);
  if (!exists) return false;
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) throw new Error(`${rel}: refusing to delete a symbolic link`);
  if (!stat.isFile()) throw new Error(`${rel}: refusing to delete something that is not a regular file`);
  fs.unlinkSync(target);
  return true;
}

/* ---------------------------------------------------------- health probing */

/*
 * Why the probe is built this way
 * -------------------------------
 * A release is proven live by asking the running API, so the probe itself has
 * to be trustworthy. Three things made it untrustworthy:
 *
 *   1. the URL was string-concatenated. `CMEC_HEALTH_BASE_URL` is typed by hand
 *      on a host nobody can SSH into, and one trailing slash produced
 *      `<base>//health/ready` — a path the API answers with its own 404. Every
 *      attempt in the window then failed identically, and the report said only
 *      "readiness answered 404";
 *   2. nothing said WHO answered. A 404 from the API (route missing: the URL is
 *      wrong) and a 404 from the web server or the document root (Passenger is
 *      not serving the application yet) are different facts, and only one of
 *      them can be fixed by waiting;
 *   3. the probe ran only after every file had been replaced, so a wrong URL was
 *      discovered at the most expensive moment — 11k files copied, then rolled
 *      back. `probeTarget()` asks the same question before anything is written.
 */

/** How much of an answer is kept as evidence. Never a whole error page. */
export const PROBE_BODY_LIMIT = 400;
/** The longest a single backoff step may reach. */
const PROBE_MAX_INTERVAL_MS = 15000;

/**
 * The URL one probe asks, built from the configured base and a route.
 *
 * Throws on a value that cannot describe an API base at all, so the caller
 * reports a configuration problem instead of probing a guess.
 */
export function healthUrl(baseUrl, route) {
  const raw = String(baseUrl ?? '').trim();
  if (raw === '') throw new Error('CMEC_HEALTH_BASE_URL is not set; there is no target environment to probe');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`CMEC_HEALTH_BASE_URL=${JSON.stringify(raw)} is not an absolute URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`CMEC_HEALTH_BASE_URL=${JSON.stringify(raw)} is not an http(s) URL`);
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error(`CMEC_HEALTH_BASE_URL=${JSON.stringify(raw)} must not carry a query or a fragment`);
  }
  const basePath = url.pathname.replace(/\/+$/, '');
  if (/\/health(\/(ready|live|db))?$/.test(basePath)) {
    throw new Error(
      `CMEC_HEALTH_BASE_URL=${JSON.stringify(raw)} already names a health endpoint; state the API base instead, e.g. https://exam.xdars.ir/api/v1`,
    );
  }
  const suffix = String(route ?? '').replace(/^\/+/, '');
  return `${url.origin}${basePath}/${suffix}`;
}

/**
 * What one answer proves, from a release's point of view.
 *
 *  - `ok`                the API answered with its own JSON document;
 *  - `api-route-missing` the API is up and does not serve this route: the URL is
 *                        wrong or the release does not register it. Waiting
 *                        cannot change that;
 *  - `not-the-api`       something that is not the API answered (the web server,
 *                        the document root, the page). The application may still
 *                        be starting, so this is worth retrying;
 *  - `not-serving`       the web server answered for an application that is not
 *                        running (502/503/500 without a JSON body);
 *  - `api-error`         the API itself answered 5xx.
 */
export function classifyProbeAnswer(status, contentType = '', body = '') {
  const json = /json/i.test(String(contentType)) || /^[\s]*[{[]/.test(String(body));
  if (status === 404) return json ? 'api-route-missing' : 'not-the-api';
  if (status >= 500) return json ? 'api-error' : 'not-serving';
  if (status >= 200 && status < 300) return json ? 'ok' : 'not-the-api';
  return json ? 'api' : 'not-the-api';
}

/** Reads one answer into the shape the classifier and the report use. */
async function readAnswer(response) {
  let text = '';
  try {
    text = String(await response.text());
  } catch {
    text = '';
  }
  const contentType = response.headers && response.headers.get ? response.headers.get('content-type') || '' : '';
  return {
    status: response.status,
    ok: response.ok === true,
    contentType,
    text: text.slice(0, PROBE_BODY_LIMIT),
    body: text.replace(/\s+/g, ' ').trim().slice(0, PROBE_BODY_LIMIT),
    class: classifyProbeAnswer(response.status, contentType, text),
  };
}

/** One line that says what the probe saw, without a stack trace or a secret. */
function probeProblem(url, answer) {
  const why =
    answer.class === 'api-route-missing'
      ? 'the API is up but does not serve this route, so CMEC_HEALTH_BASE_URL or the release is wrong'
      : answer.class === 'not-the-api'
        ? 'the answer did not come from the API (no JSON body: the web server or the document root answered)'
        : answer.class === 'not-serving'
          ? 'the web server answered for an application that is not serving'
          : answer.class === 'api-error'
            ? 'the API answered with an error'
            : 'the API answered';
  const body = answer.body ? `: ${answer.body.slice(0, 160)}` : '';
  return `GET ${url} answered ${answer.status} — ${why}${body}`;
}

/**
 * The startup error a failing answer carried, when it carried one.
 *
 * A web server that answered for an application that could not start puts the
 * reason in the body ("Web application could not be started ..."), and that is
 * the one thing an operator needs from a rolled-back release. It is recorded as
 * evidence, truncated, and never in place of the status code.
 */
function startupSnippetOf(health) {
  if (!health || typeof health !== 'object') return null;
  const body = typeof health.lastBody === 'string' ? health.lastBody.trim() : '';
  if (body === '') return null;
  if (health.lastClass !== 'not-serving' && health.lastClass !== 'api-error') return null;
  return body.slice(0, PROBE_BODY_LIMIT);
}

/**
 * Proves the release that was just applied is the one serving.
 *
 * Waits with exponential backoff, because a Passenger restart is lazy: the first
 * request after `tmp/restart.txt` starts a new worker, and the previous one may
 * still answer for a moment. A JSON 404 ends the wait at once — the API is up
 * and the route does not exist, which no amount of waiting will fix.
 *
 * Returns `{ ok, deployedCommit, note, error, attempts, waitedMs, url,
 * lastStatus, lastClass, lastBody }`; the evidence fields are what the report
 * shows when a release is rolled back.
 */
async function probeHealth(baseUrl, commit, timeoutMs, intervalMs, requireCommit) {
  const evidence = { attempts: 0, waitedMs: 0, url: null, lastStatus: null, lastClass: null, lastBody: null };
  const started = Date.now();
  const finish = (value) => ({ ...value, ...evidence, waitedMs: Date.now() - started });

  let readyUrl;
  let liveUrl;
  try {
    readyUrl = healthUrl(baseUrl, 'health/ready');
    liveUrl = healthUrl(baseUrl, 'health');
  } catch (error) {
    // Fail closed: without an explicit, usable target the probe would have to
    // guess, and guessing here means certifying the wrong environment.
    return finish({ ok: false, error: error.message });
  }
  evidence.url = readyUrl;

  const deadline = started + Math.max(0, Number(timeoutMs) || 0);
  const floor = Math.max(25, Number(intervalMs) || 1000);
  let delay = floor;
  let detail = 'no attempt made';
  for (;;) {
    evidence.attempts += 1;
    try {
      const ready = await readAnswer(await fetch(readyUrl, { signal: AbortSignal.timeout(8000) }));
      evidence.lastStatus = ready.status;
      evidence.lastClass = ready.class;
      evidence.lastBody = ready.body || null;
      if (!ready.ok) {
        detail = probeProblem(readyUrl, ready);
        if (ready.class === 'api-route-missing') return finish({ ok: false, error: detail });
      } else {
        const health = await readAnswer(await fetch(liveUrl, { signal: AbortSignal.timeout(8000) }));
        let live = null;
        try {
          const parsed = JSON.parse(health.text);
          live = parsed && typeof parsed === 'object' && typeof parsed.deployedCommit === 'string' ? parsed.deployedCommit : null;
        } catch {
          live = null;
        }
        if (requireCommit) {
          if (live === commit) return finish({ ok: true, deployedCommit: live, note: 'serving the released commit' });
          // Readiness is green but the process reports another commit (or none):
          // the previous worker is still answering, so keep waiting for the new one.
          evidence.lastStatus = health.status;
          evidence.lastClass = live ? 'stale-commit' : 'no-commit';
          evidence.lastBody = health.body || null;
          detail = live
            ? `${liveUrl} reports deployedCommit ${live}, not the released ${commit}`
            : `${liveUrl} does not report a deployed commit yet (the previous process is still answering)`;
        } else if (health.ok) {
          return finish({ ok: true, deployedCommit: live, note: 'commit probe not available in this release' });
        } else {
          evidence.lastStatus = health.status;
          evidence.lastClass = health.class;
          evidence.lastBody = health.body || null;
          detail = probeProblem(liveUrl, health);
        }
      }
    } catch (error) {
      detail = `${readyUrl} could not be reached: ${error && error.message ? error.message : String(error)}`;
      evidence.lastStatus = null;
      evidence.lastClass = 'unreachable';
      evidence.lastBody = null;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const wait = Math.min(delay, remaining);
    // Jitter keeps a retrying cron run from lining up with the next one.
    await sleep(wait + Math.floor(Math.random() * Math.min(250, Math.max(1, Math.floor(wait / 4)))));
    delay = Math.min(Math.ceil(delay * 1.6), PROBE_MAX_INTERVAL_MS);
  }
  return finish({ ok: false, error: detail });
}

/**
 * The target must answer before anything is replaced.
 *
 * `CMEC_HEALTH_BASE_URL` is typed by hand on a host with no SSH, and the only
 * code that used it ran after the whole release had been copied: a typo cost a
 * full apply and a rollback every time, with a report that said nothing more
 * than a status code. This probe asks the same question first, against the
 * release that is already live, and refuses to start when the configured URL
 * does not reach this API.
 *
 * Both routes the release is certified on are asked, and both must be the API:
 * `/health` has to answer with the Xdars health document, and `/health/ready`
 * must not be a route the API does not serve (a JSON 404) or an answer that did
 * not come from the API at all (a document-root or web-server page, whatever
 * its status). Only the API's own 5xx is tolerated here — that is a dependency
 * being down, not a wrong URL, and the post-restart probe decides whether the
 * release is live.
 *
 * Returns `{ ok, note, error, readinessStatus, attempts, waitedMs, url,
 * lastStatus, lastClass, lastBody }`.
 */
export async function probeTarget(baseUrl, { timeoutMs = 15000, intervalMs = 1000 } = {}) {
  const evidence = { attempts: 0, waitedMs: 0, url: null, lastStatus: null, lastClass: null, lastBody: null };
  const started = Date.now();
  const finish = (value) => ({ ...value, ...evidence, waitedMs: Date.now() - started });

  let liveUrl;
  let readyUrl;
  try {
    liveUrl = healthUrl(baseUrl, 'health');
    readyUrl = healthUrl(baseUrl, 'health/ready');
  } catch (error) {
    return finish({ ok: false, error: error.message });
  }
  evidence.url = liveUrl;

  const deadline = started + Math.max(0, Number(timeoutMs) || 0);
  const floor = Math.max(25, Number(intervalMs) || 1000);
  let delay = floor;
  let detail = 'no attempt made';
  for (;;) {
    evidence.attempts += 1;
    try {
      const live = await readAnswer(await fetch(liveUrl, { signal: AbortSignal.timeout(8000) }));
      evidence.lastStatus = live.status;
      evidence.lastClass = live.class;
      evidence.lastBody = live.body || null;
      let body = null;
      try {
        body = JSON.parse(live.text);
      } catch {
        body = null;
      }
      if (!live.ok) {
        detail = probeProblem(liveUrl, live);
        // The web server or the document root answering means the URL is not
        // this API; the API answering 404 means the route is not there. Neither
        // is a cold start, so neither is worth waiting for.
        if (live.class === 'api-route-missing' || live.class === 'not-the-api') return finish({ ok: false, error: detail });
      } else if (!body || body.application !== 'Xdars API') {
        return finish({
          ok: false,
          error: `GET ${liveUrl} answered 200 but not with the Xdars API health document, so CMEC_HEALTH_BASE_URL points at something else`,
        });
      } else {
        const ready = await readAnswer(await fetch(readyUrl, { signal: AbortSignal.timeout(8000) }));
        evidence.lastStatus = ready.status;
        evidence.lastClass = ready.class;
        evidence.lastBody = ready.body || null;
        // Readiness is asked for the same reason `/health` is: it is the route
        // the release is certified on, and here it is asked of the release that
        // is live now. A JSON 404 means the API is up without that route; any
        // answer that is not the API's JSON at all — a document-root or web
        // server page, whatever its status — means the configured URL does not
        // reach this API. Both are wrong targets, so the run stops before a file
        // is replaced instead of after 11k files and a rollback.
        if (ready.class === 'api-route-missing' || ready.class === 'not-the-api') {
          // The evidence must name the URL that answered wrongly, not `/health`.
          evidence.url = readyUrl;
          return finish({ ok: false, error: probeProblem(readyUrl, ready) });
        }
        // A JSON 5xx is the API itself answering with something it cannot reach
        // (a database that is down, a dependency that is not up). The URL is
        // right, so the release still goes ahead and the post-restart probe
        // decides whether it is live.
        return finish({ ok: true, readinessStatus: ready.status, note: `the API answers at ${liveUrl}` });
      }
    } catch (error) {
      detail = `${liveUrl} could not be reached: ${error && error.message ? error.message : String(error)}`;
      evidence.lastStatus = null;
      evidence.lastClass = 'unreachable';
      evidence.lastBody = null;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const wait = Math.min(delay, remaining);
    await sleep(wait);
    delay = Math.min(Math.ceil(delay * 1.6), PROBE_MAX_INTERVAL_MS);
  }
  return finish({ ok: false, error: detail });
}

/** Does this tree expose the commit probe in `/api/v1/health`? */
function supportsCommitProbe(root) {
  const controller = path.join(root, 'backend', 'dist', 'modules', 'health', 'health.controller.js');
  try {
    return fs.readFileSync(controller, 'utf8').includes('deployedCommit');
  } catch {
    return false;
  }
}

/** The commit the application root says it is running, if any. */
function deployedCommitOf(appRoot) {
  try {
    const sha = fs.readFileSync(path.join(appRoot, DEPLOYED_SHA_FILE), 'utf8').trim();
    return SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * True when every file the manifest names is on disk with the release's own
 * bytes.
 *
 * A run that dies between the first file and the last leaves `.deployed-sha`
 * naming the new commit over a half-replaced tree, and a run that dies during a
 * rollback leaves a mixture of both releases. Neither is a deployment, so the
 * marker alone never makes a release a no-op: the tree has to be the release.
 */
function treeMatchesManifest(appRoot, manifest) {
  try {
    for (const entry of manifest.files) {
      const file = path.join(appRoot, entry.path);
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size !== entry.size) return false;
      if (sha256File(file) !== entry.sha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * True when this exact commit is already deployed, intact and still healthy. A
 * release re-uploaded after a crash, or the same commit published twice, must
 * not re-copy files or roll anything back — but an interrupted run must never be
 * certified either, so the tree is verified against the manifest first.
 */
async function alreadyDeployed(ctx, manifest) {
  const commit = manifest.commit;
  if (deployedCommitOf(ctx.appRoot) !== commit) return null;
  if (!treeMatchesManifest(ctx.appRoot, manifest)) return null;
  const probe = await probeHealth(
    ctx.healthBaseUrl,
    commit,
    8000,
    Math.min(ctx.healthIntervalMs, 1000),
    supportsCommitProbe(ctx.appRoot),
  );
  return probe.ok ? probe : null;
}

function touchRestart(restartFile) {
  fs.mkdirSync(path.dirname(restartFile), { recursive: true });
  fs.writeFileSync(restartFile, `${new Date().toISOString()}\n`);
}

/**
 * Applies one release. Everything it changes is recorded, so a failure restores
 * the previous files and removes the ones this release added — including the
 * previous `.release-manifest.json` and `.deployed-sha`, which are restored
 * byte-for-byte.
 */
export async function applyRelease(options) {
  const {
    appRoot,
    treeDir,
    manifest,
    runId,
    restartFile,
    healthBaseUrl,
    healthTimeoutMs,
    healthIntervalMs,
    rollbackHealthTimeoutMs,
    requireCommit: requireCommitOption,
  } = options;

  // The real root, so the two bookkeeping files are written next to the tree
  // that was actually verified and never through a link at the root itself.
  const root = realAppRoot(appRoot);
  const manifestPath = path.join(root, RELEASE_MANIFEST_FILE);
  const deployedShaPath = path.join(root, DEPLOYED_SHA_FILE);

  // Captured before the first change: a rollback must put these back exactly,
  // not reconstruct an approximation of them.
  const previousManifestRaw = readFileOrNull(manifestPath);
  const previousShaRaw = readFileOrNull(deployedShaPath);
  const previous = (() => {
    if (previousManifestRaw === null) return [];
    try {
      const parsed = JSON.parse(previousManifestRaw.toString('utf8'));
      const files = Array.isArray(parsed.files) ? parsed.files : [];
      // A damaged or tampered manifest must not widen what this run may touch.
      return files.filter((rel) => typeof rel === 'string' && pathProblem(rel) === null);
    } catch {
      return [];
    }
  })();

  const nextFiles = manifest.files.map((entry) => entry.path);
  const nextSet = new Set(nextFiles);
  const backupDir = path.join(options.workDir, 'backup');
  fs.mkdirSync(backupDir, { recursive: true });

  const affected = [...new Set([...previous, ...nextFiles])];
  const backedUp = backupTargets(appRoot, affected, backupDir);
  const backedUpSet = new Set(backedUp);
  // A production release is only `applied` when the process serving it reports
  // this exact commit; the caller decides that, and this is the fallback.
  const requireCommit = typeof requireCommitOption === 'boolean' ? requireCommitOption : supportsCommitProbe(treeDir);

  const applied = [];
  const removed = [];
  try {
    for (const entry of manifest.files) {
      putFile(appRoot, entry.path, path.join(treeDir, entry.path), entry.mode ?? 0o644);
      applied.push(entry.path);
    }
    for (const rel of previous) {
      if (nextSet.has(rel)) continue;
      removeFile(appRoot, rel);
      removed.push(rel);
    }
    writeJsonAtomic(manifestPath, {
      format: MANIFEST_FORMAT,
      commit: manifest.commit,
      appliedAt: new Date().toISOString(),
      files: nextFiles,
    });
    // Written before the restart so the restarted process reports this commit.
    writeFileAtomic(deployedShaPath, `${manifest.commit}\n`);
    touchRestart(restartFile);

    const health = await probeHealth(healthBaseUrl, manifest.commit, healthTimeoutMs, healthIntervalMs, requireCommit);
    if (!health.ok) {
      const error = new Error(`health check failed: ${health.error}`);
      error.health = health;
      throw error;
    }
    return {
      result: 'applied',
      commit: manifest.commit,
      files: applied.length,
      removed: removed.length,
      backedUp: backedUp.length,
      health,
      requireCommit,
    };
  } catch (error) {
    // Roll back: restore what was there, delete what this release added. Every
    // step is attempted even if an earlier one fails, so a half-broken host is
    // still brought as close to its previous state as possible, and the report
    // says exactly what could not be restored.
    const restored = [];
    const rollbackErrors = [];
    const attempt = (label, fn) => {
      try {
        fn();
      } catch (rollbackError) {
        rollbackErrors.push(`${label}: ${rollbackError.message}`);
      }
    };
    for (const rel of applied) {
      const source = path.join(backupDir, rel);
      attempt(`restore ${rel}`, () => {
        if (fs.existsSync(source)) {
          putFile(appRoot, rel, source, fs.statSync(source).mode & 0o777);
          restored.push(rel);
        } else if (!backedUpSet.has(rel)) {
          removeFile(appRoot, rel);
        }
      });
    }
    for (const rel of removed) {
      const source = path.join(backupDir, rel);
      attempt(`restore ${rel}`, () => {
        if (fs.existsSync(source)) {
          putFile(appRoot, rel, source, fs.statSync(source).mode & 0o777);
          restored.push(rel);
        }
      });
    }
    // The previous manifest and deployed marker go back exactly as they were, so
    // a failed release never looks deployed and the next release still knows
    // which files the last good one owns.
    attempt(RELEASE_MANIFEST_FILE, () => restoreFile(manifestPath, previousManifestRaw));
    attempt(DEPLOYED_SHA_FILE, () => restoreFile(deployedShaPath, previousShaRaw));
    attempt('restart', () => touchRestart(restartFile));
    // Prove the release that was live before this attempt is serving again.
    // Asking for the commit this run tried to deploy would only prove that
    // *something* answers; when the previous commit is known, the probe demands
    // it, so a rollback that left the new process — or nothing — answering is
    // recorded as a failed recovery instead of a silent success.
    const previousCommit = previousShaRaw === null
      ? null
      : (() => {
          const sha = previousShaRaw.toString('utf8').trim();
          return SHA_RE.test(sha) ? sha : null;
        })();
    const recovery = await probeHealth(
      healthBaseUrl,
      previousCommit ?? manifest.commit,
      Math.min(rollbackHealthTimeoutMs, healthTimeoutMs),
      healthIntervalMs,
      previousCommit !== null && supportsCommitProbe(appRoot),
    );
    // A rollback is only clean when every restore step finished AND the release
    // that was live before this attempt is proven serving again. Files that were
    // put back while nothing answers for the previous commit are not a recovered
    // host: that is a critical state too, and it keeps its backup exactly like a
    // failed restore does — otherwise the only copy of the previous bytes is
    // deleted with the work directory while no release is proven to be serving.
    const recoveryOk = recovery.ok === true;
    const rollbackFailed = rollbackErrors.length > 0 || !recoveryOk;
    return {
      result: 'rolled_back',
      commit: manifest.commit,
      files: applied.length,
      removed: removed.length,
      restored: restored.length,
      error: error.message,
      rollbackErrors,
      // A rollback that could not finish — or that finished but could not prove
      // the previous release is serving — leaves a host that is neither release.
      // That is a critical state, not a clean rollback: it is flagged, and the
      // backup the restore reads from is kept and named, because those bytes are
      // the only way back and must not be deleted with the work directory.
      rollbackFailed,
      ...(rollbackFailed
        ? { critical: true, recoveryBackup: backupDir, recoveryPreviousCommit: previousCommit }
        : {}),
      health: error.health ?? null,
      // What the failing answer said, so the next run does not have to guess
      // whether the application crashed or the probe never reached it.
      startupError: startupSnippetOf(error.health),
      recovery,
      recoveryOk,
      requireCommit,
    };
  }
}

/* ------------------------------------------------------------------- driver */

/**
 * The environments a release agent may run in. A host states its own identity
 * in CMEC_ENV; the value is written into the signed state so a staging host
 * can never inherit a production baseline (or the reverse).
 */
export const RELEASE_ENVIRONMENTS = ['production', 'staging'];

/**
 * Builds the run's configuration from the command line `main()` already parsed.
 * The mode is taken from that parse result and nowhere else: reading
 * `process.argv` here meant a flag the process happened to carry — not the one
 * this run was given — could decide whether an environment is required.
 */
function config(parsedArguments) {
  if (!parsedArguments || typeof parsedArguments !== 'object' || parsedArguments.ok !== true) {
    throw new Error('config() needs the parsed command line from main(), not raw arguments');
  }
  const dryRun = parsedArguments.dryRun === true;
  const environmentRaw = String(process.env.CMEC_ENV || '').trim().toLowerCase();
  if (environmentRaw && !RELEASE_ENVIRONMENTS.includes(environmentRaw)) {
    throw new Error(`CMEC_ENV="${process.env.CMEC_ENV}" is not a known release environment; use production or staging`);
  }
  if (!environmentRaw && !dryRun) {
    // Fail-closed: a real release must name its environment. Without it the
    // signed state cannot distinguish the two hosts, which is exactly how a
    // staging release could be certified against production's state.
    throw new Error('CMEC_ENV is not set; a real release must state production or staging');
  }
  const environment = environmentRaw;
  const { appRoot, stagingRoot, agentRoot } = rootsFromEnv();
  const roots = [appRoot, stagingRoot, agentRoot].map((value) => path.resolve(value));
  if (new Set(roots).size !== roots.length) {
    throw new Error('CMEC_APP_ROOT, CMEC_STAGING_ROOT and CMEC_AGENT_ROOT must be three different directories');
  }
  const maxAgeRaw = process.env.CMEC_RELEASE_MAX_AGE_MS;
  const releaseMaxAgeMs = maxAgeRaw === undefined || maxAgeRaw === '' ? DEFAULT_RELEASE_MAX_AGE_MS : Number(maxAgeRaw);
  if (!Number.isFinite(releaseMaxAgeMs) || releaseMaxAgeMs <= 0) {
    throw new Error('CMEC_RELEASE_MAX_AGE_MS must be a positive number of milliseconds');
  }
  return {
    environment,
    appRoot,
    stagingRoot,
    agentRoot,
    incomingDir: path.join(stagingRoot, 'incoming'),
    deployedMirrorPath: path.join(stagingRoot, DEPLOYED_MIRROR_FILE),
    stateKeyFile: process.env.CMEC_STATE_KEY_FILE || path.join(agentRoot, STATE_KEY_FILE),
    // The public half of the key that signs production packages. It lives next
    // to the agent, outside the FTP chroot, so the FTP account cannot replace it.
    releasePublicKeyFile: process.env.CMEC_RELEASE_PUBLIC_KEY_FILE || path.join(agentRoot, PROVENANCE_PUBLIC_KEY_FILE),
    // The one repository whose publish workflow may release to this host, and
    // how old a signed package may be before it is treated as a replay.
    releaseRepository: String(process.env.CMEC_RELEASE_REPOSITORY || DEFAULT_RELEASE_REPOSITORY).trim(),
    releaseMaxAgeMs,
    restartFile: process.env.CMEC_RESTART_FILE || path.join(appRoot, 'tmp', 'restart.txt'),
    // Deliberately has no default. A release must prove the environment it just
    // changed is healthy; a fallback would point the probe at Production on any
    // other host, so a staging release would be certified — or skipped as
    // "already deployed", or rolled back — on Production's health.
    healthBaseUrl: String(process.env.CMEC_HEALTH_BASE_URL || '').trim(),
    healthTimeoutMs: Number(process.env.CMEC_HEALTH_TIMEOUT_MS || 90000),
    healthIntervalMs: Number(process.env.CMEC_HEALTH_INTERVAL_MS || 3000),
    rollbackHealthTimeoutMs: Number(process.env.CMEC_ROLLBACK_HEALTH_TIMEOUT_MS || 30000),
    lockStaleMs: Number(process.env.CMEC_LOCK_STALE_MS || 30 * 60 * 1000),
    tarBin: process.env.CMEC_TAR_BIN || 'tar',
    // The mode of this run, from its own arguments: nothing here may infer a
    // dry run from the process that started it.
    dryRun,
  };
}

/**
 * What the operating system says about `pid`: `alive`, `dead`, or `unknown`.
 *
 * Only `ESRCH` ("no such process") proves an owner is gone. `EPERM` is the
 * opposite: the process exists and belongs to another user, so it is alive. Any
 * other failure — an exotic errno, a sandbox that refuses the signal — is
 * `unknown`, and an unknown owner is never treated as a dead one: "we could not
 * tell" must never turn into "take its lock".
 */
export function processState(pid, { kill = process.kill } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return 'unknown';
  try {
    kill(pid, 0);
    return 'alive';
  } catch (error) {
    if (error.code === 'ESRCH') return 'dead';
    if (error.code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

/** True when `pid` names a process that exists (EPERM means it exists). */
export function processIsAlive(pid) {
  return processState(pid) === 'alive';
}

/**
 * The largest pid a Linux host can assign: `kernel.pid_max` is capped at 2^22,
 * so anything above it is not a process this host could ever have had.
 */
const MAX_PID = 4_194_304;

/** One pid token: decimal digits only, no sign, no leading zero, no suffix. */
const PID_TOKEN_RE = /^[1-9][0-9]*$/;
/** An ISO-8601 UTC instant with milliseconds — the shape `Date#toISOString` writes. */
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/**
 * The one body `createLock()` writes: `<pid> <iso timestamp>\n`, with the final
 * newline optional. Matched against the whole file, byte for byte — no leading
 * or trailing whitespace, exactly one space between the fields, no tab, and at
 * most the single LF the writer appends.
 */
const LOCK_BODY_RE = /^([1-9][0-9]*) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\n?$/;

/**
 * A canonical decimal pid inside the kernel's range, or null.
 *
 * `parseInt` would read `123garbage`, `123.4` and `+123` as 123, so a corrupt
 * value that merely *starts* with the pid of a run that has since died would be
 * read as that run's pid and reclaimed — the opposite of fail-closed. Only the
 * digits of a positive integer name a pid; every other shape — empty,
 * truncated, signed, fractional, padded or out of range — names nobody.
 */
function parsePidToken(token) {
  if (typeof token !== 'string' || !PID_TOKEN_RE.test(token)) return null;
  const pid = Number(token);
  return Number.isSafeInteger(pid) && pid <= MAX_PID ? pid : null;
}

/** Whether `value` is a real instant in exactly the shape the lock writes. */
function isIsoInstant(value) {
  if (!ISO_INSTANT_RE.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

/**
 * The pid recorded in a **lock file**, or null unless the whole body is exactly
 * what `createLock()` writes: `<pid> <iso timestamp>\n`.
 *
 * The answer decides whether a lock may be taken over, so the body is matched
 * against the writer's format as a whole — no `trim()`, no splitting on runs of
 * whitespace. Normalizing first would accept bodies this agent never writes
 * (a leading space, several spaces or a tab between the fields, trailing
 * blanks, an extra newline), and a corrupted or hand-edited file that carries
 * the pid of a run that has since died would then be taken for that run's lock
 * and reclaimed. Every such shape is an unknown file, and an unknown lock is
 * never stale and never taken over (see `lockIsStale`). The takeover claim is a
 * different format with its own parser (`claimOwnerPid`), so neither shape can
 * pass for the other.
 */
export function lockOwnerPid(contents) {
  if (typeof contents !== 'string') return null;
  const match = LOCK_BODY_RE.exec(contents);
  if (!match) return null;
  const [, token, instant] = match;
  // The pattern allows any digits in the timestamp; only a real instant counts.
  if (!isIsoInstant(instant)) return null;
  return parsePidToken(token);
}

/**
 * Whether an existing lock may be taken over.
 *
 * Liveness of the recorded owner decides, and nothing else. The age of the file
 * is not evidence of anything: a release that legitimately runs longer than the
 * old stale window (a slow upload, a long health probe, a big rollback) is
 * still the owner, and evicting it would put two runs on one host — the exact
 * failure this section exists to prevent. So:
 *
 *   owner alive          → not stale, however old the file is;
 *   owner provably gone  → stale at once, so a SIGKILLed run never blocks the
 *                          next one for a whole stale window;
 *   unreadable owner,    → not stale: fail closed. A lock this agent cannot
 *   or a state it cannot    identify is left for an operator instead of being
 *   determine               guessed at (see the checklist: "a lock you cannot
 *                           identify").
 *
 * `pidState` is the seam the tests use to drive each of those verdicts; a
 * heartbeat or lease is deliberately not part of this: the answer comes from
 * the operating system, so there is no renewal token another run could forge.
 */
export function lockIsStale(contents, { pidState = processState } = {}) {
  const pid = lockOwnerPid(contents);
  if (pid === null) return false;
  return pidState(pid) === 'dead';
}

const readLockContents = (lockPath) => {
  try {
    return fs.readFileSync(lockPath, 'utf8');
  } catch {
    return '';
  }
};

/**
 * The identity of the file currently at `lockPath`: its device and inode (what
 * tells two different locks apart even when the path is the same) plus what it
 * says. `null` when the lock is gone, `{ regular: false }` for anything that is
 * not a plain file — a directory or a dangling link is not a lock this agent
 * understands, so it is left alone instead of guessed at.
 */
function lockSnapshot(lockPath) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile()) return { regular: false };
  return { regular: true, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, contents: readLockContents(lockPath) };
}

/** Create the lock, or null when another run created it first. `wx` is atomic. */
function createLock(lockPath) {
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx');
  } catch (error) {
    if (error.code === 'EEXIST') return null;
    throw error;
  }
  try {
    fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
  } finally {
    fs.closeSync(fd);
  }
  return lockPath;
}

/** Whether `stat` and `contents` still describe the lock that was inspected. */
const sameLock = (stat, contents, observed) =>
  stat.dev === observed.dev && stat.ino === observed.ino && contents === observed.contents;

/**
 * The claim that serialises takeovers: one *fixed* name beside the lock.
 *
 * The claim is created with a single `symlink()` call, which is atomic and
 * fails with `EEXIST`, so of any number of runs that see the same stale lock
 * exactly one creates it and the rest lose. A per-process claim name (the
 * previous hard-link scheme) gave every contender its own "successful" claim,
 * so all of them believed they had won and the last removal deleted the
 * winner's fresh lock; only one name decided by the kernel can settle that.
 */
const takeoverClaimPath = (lockPath) => `${lockPath}.takeover`;

/**
 * The pid a claim names, or null when the claim cannot be read.
 *
 * The claim is a symbolic link whose target is the claimant's pid: `symlink()`
 * creates it in one atomic call and stores the owner in the same call, so a run
 * killed immediately after claiming still leaves a claim that says who held it.
 * The target is a bare `<pid>` and is parsed as one — the lock file's
 * `<pid> <iso timestamp>` body is a different format and names no claimant.
 */
function claimOwnerPid(claim) {
  try {
    return parsePidToken(fs.readlinkSync(claim));
  } catch {
    return null;
  }
}

/**
 * Clear a claim left behind by a process that died between claiming and
 * releasing it — and only such a claim.
 *
 * The claim is first *moved* to a private name, which is atomic: exactly one of
 * several runs moves it, and the others see `ENOENT` and leave. The moved claim
 * is then re-read and deleted only if its owner is provably gone; a claim whose
 * owner is alive, or that names no readable owner (a foreign file, or a
 * directory left by an older build), is put back untouched. Removing it in
 * place would race: the path could be a live claimant's fresh claim by the time
 * the removal happened.
 */
function clearDeadClaim(claim, pidState) {
  const moved = `${claim}.dead.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.renameSync(claim, moved);
  } catch {
    return false; // already cleared by another run
  }
  const owner = claimOwnerPid(moved);
  if (owner !== null && pidState(owner) === 'dead') {
    fs.rmSync(moved, { force: true });
    return true;
  }
  try {
    fs.renameSync(moved, claim); // the claimant may still be alive: put it back
  } catch {
    // The name is occupied again; the moved directory stays where it is rather
    // than replacing whatever owns the claim now.
  }
  return false;
}

/**
 * Remove a lock that `observed` proved stale, without ever removing a lock
 * another run created.
 *
 * Two steps, both decided by one kernel operation, and neither of them a sleep
 * or a read-back:
 *
 *   1. `symlink(pid, lock.takeover)` — the kernel lets exactly one run create
 *      that name, so exactly one run is in the takeover at a time, and the
 *      claim always names its owner;
 *   2. the file at `lock` is compared with what was inspected — same device,
 *      same inode, same bytes — and only that exact file is removed.
 *
 * The bytes matter as much as the inode: a file system hands a freed inode
 * straight back to the next file at the same path, so a fresh lock can land on
 * the stale lock's inode. Its contents name the new owner's pid, which is what
 * tells the two apart.
 *
 * A run that loses the claim, or finds the lock changed, returns false and
 * touches nothing. If the file system cannot create the claim directory the
 * takeover is refused (fail closed) rather than replaced by a weaker check.
 */
export function takeOverStaleLock(lockPath, observed, { pidState = processState } = {}) {
  const claim = takeoverClaimPath(lockPath);
  try {
    // One call, one winner, and the pid is part of the claim itself.
    fs.symlinkSync(String(process.pid), claim);
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw new Error(`cannot claim the lock takeover at ${claim} (${error.code || error.message}); refusing to run`);
    }
    // Another takeover is in flight, or one was interrupted. Only a claim whose
    // owner is provably gone is cleared; the caller retries either way, and the
    // loser never touches the lock itself.
    const owner = claimOwnerPid(claim);
    if (owner !== null && pidState(owner) === 'dead') clearDeadClaim(claim, pidState);
    return false;
  }
  try {
    const current = lockSnapshot(lockPath);
    if (!current || !current.regular || !sameLock(current, current.contents, observed)) return false;
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    // The lock changed or disappeared under us: nothing is removed here.
    return false;
  } finally {
    fs.rmSync(claim, { force: true });
  }
}

/** The warning `acquireLock` prints when a live run holds the lock too long. */
const writeLockWarning = (message) => process.stderr.write(`release agent: ${message}\n`);

/**
 * Take the lock for this run, or null when another run holds it.
 *
 * `open(lock, 'wx')` is the mutual exclusion: the kernel creates the name for
 * exactly one caller, so two runs can never both hold it — no sleep, no delay
 * and no read-back is involved in that decision.
 *
 * A lock left by an interrupted run is taken over (see `takeOverStaleLock`),
 * and only one of several concurrent runs can win that takeover: the losers
 * re-inspect, find the winner's fresh lock — whose owner is alive — and return
 * null without touching it.
 *
 * `staleMs` no longer decides anything: a live owner is never evicted, however
 * old its lock file is. It is kept as the threshold for the operator warning,
 * because "this run has been holding the lock for hours" is worth saying even
 * when it is not a reason to break the lock.
 */
export function acquireLock(agentRoot, staleMs = 0, { attempts = 8, pidState = processState, warn = writeLockWarning } = {}) {
  fs.mkdirSync(agentRoot, { recursive: true });
  const lockPath = path.join(agentRoot, 'lock');
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (createLock(lockPath)) return lockPath;
    let observed;
    try {
      observed = lockSnapshot(lockPath);
    } catch {
      return null; // the lock cannot be identified: fail closed
    }
    if (!observed) continue; // it vanished: try to create it again
    if (!observed.regular) return null; // not a lock this agent understands
    if (!lockIsStale(observed.contents, { pidState })) {
      warnHeldLock({ lockPath, observed, staleMs, warn });
      return null;
    }
    // A lost takeover falls through to another attempt, which sees either the
    // winner's fresh lock (and refuses) or a free path (and creates it).
    if (takeOverStaleLock(lockPath, observed, { pidState })) continue;
  }
  return null;
}

/**
 * Say so when a run has held the lock for longer than the stale window, without
 * touching the lock: the answer to a long-running owner is a look at that run,
 * never an eviction.
 */
function warnHeldLock({ lockPath, observed, staleMs, warn }) {
  if (!(staleMs > 0) || typeof warn !== 'function') return;
  if (!Number.isFinite(observed.mtimeMs) || Date.now() - observed.mtimeMs <= staleMs) return;
  const pid = lockOwnerPid(observed.contents);
  const minutes = Math.round(staleMs / 60000);
  warn(
    `the lock ${lockPath} has been held for more than ${minutes} min${pid === null ? '' : ` by pid ${pid}`}; ` +
      'a live owner is never evicted, so check that run before removing the lock by hand',
  );
}

/**
 * What releasing would remove, if the lock is still this run's: the file's
 * identity — device, inode and exact bytes — captured before anything moves.
 * `null` when the lock is gone, is not a plain file, or names another run.
 */
export function inspectLockForRelease(lockPath) {
  let snapshot;
  try {
    snapshot = lockSnapshot(lockPath);
  } catch {
    return null;
  }
  if (!snapshot || !snapshot.regular) return null;
  if (lockOwnerPid(snapshot.contents) !== process.pid) return null;
  return { dev: snapshot.dev, ino: snapshot.ino, contents: snapshot.contents };
}

/**
 * Release this run's lock — and only a file that is provably the one inspected.
 *
 * Checking the pid and then unlinking is a race: the path can be replaced in
 * between, and the unlink would then delete the new owner's lock. Here the file
 * is first *moved* to a private name. `rename()` is atomic, so exactly one file
 * moves — whichever owns the path at that instant — and the moved file's
 * device, inode and bytes are compared with the inspected identity. Only an
 * exact match is deleted; anything else is put back (with an atomic hard link,
 * which cannot overwrite a lock that appeared meanwhile) and left alone. When
 * in doubt nothing is deleted: a finishing run never removes a lock it does not
 * own, and never guesses.
 *
 * `inspected` is the seam the tests use to interleave a replacement between the
 * check and the removal deterministically, instead of hoping for a timing.
 */
export function releaseLock(lockPath, inspected = inspectLockForRelease(lockPath)) {
  if (!lockPath || !inspected) return false;
  const moved = `${lockPath}.release.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.renameSync(lockPath, moved);
  } catch {
    return false; // already released, or gone: nothing of ours to remove
  }
  let after = null;
  try {
    after = lockSnapshot(moved);
  } catch {
    after = null;
  }
  if (after && after.regular && after.dev === inspected.dev && after.ino === inspected.ino && after.contents === inspected.contents) {
    fs.rmSync(moved, { force: true });
    return true;
  }
  // A different file was at the path: put it back, and delete nothing.
  try {
    fs.linkSync(moved, lockPath);
    fs.rmSync(moved, { force: true });
  } catch {
    // A new lock owns the path now: the moved file stays where it is rather
    // than being deleted on a guess.
  }
  return false;
}

/**
 * A report only finishes a release directory when it is terminal AND belongs to
 * the same manifest run: same commit, same workflow run. A `dry_run` report, a
 * report left by an earlier workflow attempt, or a report for another commit is
 * stale, so the release is processed again.
 */
export function reportIsFinal(reportPath, manifest) {
  let report;
  try {
    report = readJson(reportPath);
  } catch {
    return false;
  }
  if (!report || typeof report !== 'object') return false;
  if (!TERMINAL_RESULTS.has(report.result)) return false;
  const manifestCommit = manifest && typeof manifest.commit === 'string' ? manifest.commit : null;
  if (manifestCommit !== null && report.commit !== manifestCommit) return false;
  const manifestRun = manifest && typeof manifest.workflowRun === 'string' ? manifest.workflowRun : null;
  const reportRun = typeof report.workflowRun === 'string' ? report.workflowRun : null;
  return manifestRun === reportRun;
}

export function pendingReleases(incomingDir) {
  let entries;
  try {
    entries = fs.readdirSync(incomingDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const pending = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(incomingDir, entry.name);
    const manifestPath = path.join(dir, MANIFEST_FILE);
    const reportPath = path.join(dir, REPORT_FILE);
    if (!fs.existsSync(manifestPath)) continue;
    let manifest = null;
    try {
      manifest = readJson(manifestPath);
    } catch {
      manifest = null;
    }
    if (reportIsFinal(reportPath, manifest)) continue;
    pending.push({
      dir,
      name: entry.name,
      manifest,
      builtAt: manifest && typeof manifest.builtAt === 'string' ? manifest.builtAt : '',
      mtime: fs.statSync(manifestPath).mtimeMs,
    });
  }
  pending.sort((a, b) => (a.builtAt === b.builtAt ? b.mtime - a.mtime : (a.builtAt < b.builtAt ? 1 : -1)));
  return pending;
}

/**
 * Splits pending uploads into the one this run may act on and the ones it must
 * refuse. Only the production channel is ever a candidate for a real release,
 * so a staging dry-run package in the same `incoming/` directory is never
 * selected — its channel alone disqualifies it, before any archive is read.
 * A `--dry-run` validation may look at any channel; it still applies nothing.
 */
export function selectPendingRelease(pending, { allowStaging = false } = {}) {
  const eligible = [];
  const refused = [];
  for (const release of pending) {
    const channel = channelOf(release.manifest);
    if (channel === PRODUCTION_CHANNEL || allowStaging) eligible.push(release);
    else refused.push({ release, channel });
  }
  const [candidate = null, ...older] = eligible;
  return { candidate, older, refused };
}

/**
 * The agent's own previous state, re-verified with the derived public key. A
 * state.json that does not verify (tampered, truncated, written by an older
 * format) is not signed forward: the chain restarts and the workflow sees an
 * unknown baseline instead of a trusted wrong one.
 */
function previousStatePayload(ctx) {
  let document;
  try {
    document = readJson(path.join(ctx.agentRoot, STATE_FILE));
  } catch {
    return {};
  }
  const verified = verifySignedState(document, ctx.stateKey.publicKey);
  if (!verified.ok) {
    process.stderr.write(`release agent: the previous ${STATE_FILE} is not trusted (${verified.reason}); the state chain restarts\n`);
    return {};
  }
  // A state signed for another environment is authentic but not a baseline for
  // this one. Refusing it restarts this host's chain instead of letting a
  // staging release inherit production's deployed commit.
  if (verified.payload.environment && ctx.environment && verified.payload.environment !== ctx.environment) {
    process.stderr.write(
      `release agent: the previous ${STATE_FILE} belongs to "${verified.payload.environment}", not "${ctx.environment}"; the state chain restarts\n`
    );
    return {};
  }
  return verified.payload;
}

function writeReport(ctx, release, report) {
  const payload = {
    format: 1,
    runId: ctx.runId,
    at: new Date().toISOString(),
    directory: release.name,
    appRoot: ctx.appRoot,
    environment: ctx.environment,
    channel: channelOf(release.manifest),
    workflowRun: release.manifest && typeof release.manifest.workflowRun === 'string' ? release.manifest.workflowRun : null,
    ...report,
  };
  writeJsonAtomic(path.join(release.dir, REPORT_FILE), payload);
  const reportsDir = path.join(ctx.agentRoot, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  writeJsonAtomic(path.join(reportsDir, `${payload.at.replace(/[:.]/g, '-')}-${release.name}.json`), payload);

  const previous = previousStatePayload(ctx);
  const sequence = Number.isInteger(previous.sequence) ? previous.sequence + 1 : 1;
  const state = {
    sequence,
    stateId: crypto.randomBytes(16).toString('hex'),
    issuedAt: payload.at,
    agent: ctx.agentRoot,
    environment: ctx.environment,
    deployedSha: previous.deployedSha ?? null,
    deployedAt: previous.deployedAt ?? null,
    deployedSequence: previous.deployedSequence ?? 0,
    deployedRun: previous.deployedRun ?? null,
    previousDeployedSha: previous.previousDeployedSha ?? null,
    previousDeployedSequence: previous.previousDeployedSequence ?? 0,
    lastResult: payload.result,
    lastCommit: typeof payload.commit === 'string' ? payload.commit : null,
    lastRunId: ctx.runId,
    lastWorkflowRun: typeof payload.workflowRun === 'string' ? payload.workflowRun : null,
  };
  if (PUBLISHED_RESULTS.has(payload.result)) {
    if (state.deployedSha === payload.commit) {
      // The same commit published again (noop): the chain stays, the run that
      // confirmed it is recorded so the workflow can match it.
      state.deployedRun = state.lastWorkflowRun ?? state.deployedRun;
    } else {
      state.previousDeployedSha = state.deployedSha;
      state.previousDeployedSequence = state.deployedSequence;
      state.deployedSha = payload.commit;
      state.deployedAt = payload.at;
      state.deployedSequence = sequence;
      state.deployedRun = state.lastWorkflowRun;
    }
  }
  // The signed state is authoritative in the agent root (outside the FTP
  // chroot) and is mirrored, signature and all, into the staging root so the
  // workflow can verify it. Only the public keyId and the signature travel; the
  // private key never leaves the agent root.
  try {
    const document = signDeployedState(state, ctx.stateKey.key);
    writeJsonAtomic(path.join(ctx.agentRoot, STATE_FILE), document);
    writeJsonAtomic(ctx.deployedMirrorPath, document);
  } catch (error) {
    process.stderr.write(`release agent: the signed deployment state could not be written: ${error.message}\n`);
  }
  return payload;
}

async function processOne(ctx, release) {
  const validation = validateManifest(release.manifest, release.name, {
    provenance: {
      publicKey: ctx.releasePublicKey,
      repository: ctx.releaseRepository,
      maxAgeMs: ctx.releaseMaxAgeMs,
    },
    allowStaging: ctx.dryRun,
  });
  if (!validation.ok) {
    return writeReport(ctx, release, { result: 'rejected', commit: release.manifest?.commit ?? null, errors: validation.errors });
  }
  const manifest = validation.manifest;

  // Before a single file is replaced: does CMEC_HEALTH_BASE_URL reach this API?
  // The only other code that reads it runs after the whole release has been
  // copied, so a typo there used to cost a full apply and a rollback — three
  // times in a row — with a report that said nothing beyond a status code.
  if (!ctx.dryRun) {
    const target = await probeTarget(ctx.healthBaseUrl, {
      timeoutMs: Math.min(ctx.healthTimeoutMs, 30000),
      intervalMs: Math.min(ctx.healthIntervalMs, 2000),
    });
    if (!target.ok) {
      return writeReport(ctx, release, {
        result: 'failed',
        commit: manifest.commit,
        files: 0,
        removed: 0,
        health: target,
        error: `the release target is not answering at CMEC_HEALTH_BASE_URL: ${target.error}`,
      });
    }
  }

  // Re-uploaded or re-run after a crash: the commit is already live and healthy,
  // so nothing is copied, restarted or rolled back.
  const deployed = await alreadyDeployed(ctx, manifest);
  if (deployed) {
    fs.rmSync(path.join(release.dir, ARCHIVE_FILE), { force: true });
    return writeReport(ctx, release, { result: 'noop', commit: manifest.commit, files: 0, removed: 0, health: deployed });
  }

  const archivePath = path.join(release.dir, ARCHIVE_FILE);
  if (!fs.existsSync(archivePath)) {
    return writeReport(ctx, release, { result: 'rejected', commit: manifest.commit, errors: ['the archive is missing'] });
  }
  // Only a regular file of the declared size is worth copying. This is an
  // advisory check on a file the FTP account can change; the authoritative
  // checks below run against the private copy.
  const uploadStat = fs.lstatSync(archivePath);
  if (!uploadStat.isFile()) {
    return writeReport(ctx, release, { result: 'rejected', commit: manifest.commit, errors: ['the archive is not a regular file'] });
  }
  if (uploadStat.size !== manifest.archive.size) {
    return writeReport(ctx, release, {
      result: 'rejected',
      commit: manifest.commit,
      errors: [`archive size is ${uploadStat.size}, the manifest says ${manifest.archive.size}`],
    });
  }

  // The upload sits in the FTP-writable staging root, so the bytes that are
  // checked must be the bytes that are unpacked. Everything below runs against
  // one private copy inside the agent root: hashing the upload and then handing
  // the same path to `tar` would let an FTP writer swap the file in between,
  // and `tar` follows a symbolic link member when it writes the next entry
  // through it — a write outside the extraction directory, as the application
  // user, before any per-file check could refuse the archive.
  const workDir = path.join(ctx.agentRoot, 'work', `${release.name}-${ctx.runId}`);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  const treeDir = path.join(workDir, 'tree');
  fs.mkdirSync(treeDir, { recursive: true });
  const archiveCopy = path.join(workDir, ARCHIVE_FILE);
  // Set only when the release reached the apply step, so the cleanup below can
  // tell a clean run from one that has to keep its backup.
  let outcome = null;

  try {
    try {
      fs.copyFileSync(archivePath, archiveCopy);
    } catch (error) {
      return writeReport(ctx, release, {
        result: 'rejected',
        commit: manifest.commit,
        errors: [`the archive could not be read: ${error.message}`],
      });
    }
    const size = fs.statSync(archiveCopy).size;
    if (size !== manifest.archive.size) {
      return writeReport(ctx, release, {
        result: 'rejected',
        commit: manifest.commit,
        errors: [`archive size is ${size}, the manifest says ${manifest.archive.size}`],
      });
    }
    const digest = sha256File(archiveCopy);
    if (digest !== manifest.archive.sha256) {
      return writeReport(ctx, release, { result: 'rejected', commit: manifest.commit, errors: ['archive checksum does not match the manifest'] });
    }

    const tarCopy = path.join(workDir, 'release.tar');
    await gunzipArchive(archiveCopy, tarCopy, archiveExpansionLimit(manifest));
    const entries = inspectArchive(tarCopy, ctx.tarBin);
    const expected = manifest.files.map((entry) => entry.path).sort();
    if (entries.length !== expected.length || entries.slice().sort().join('\n') !== expected.join('\n')) {
      const extra = entries.filter((entry) => !expected.includes(entry));
      const missing = expected.filter((entry) => !entries.includes(entry));
      throw new Error(`archive does not match the manifest (extra: ${extra.slice(0, 3).join(', ') || 'none'}; missing: ${missing.slice(0, 3).join(', ') || 'none'})`);
    }
    runTar(ctx.tarBin, ['-xf', tarCopy, '-C', treeDir, '--no-same-owner', '--no-same-permissions']);
    const extracted = walkExtracted(treeDir);
    if (extracted.join('\n') !== expected.join('\n')) {
      throw new Error('the extracted tree does not match the manifest file list');
    }
    for (const entry of manifest.files) {
      const file = path.join(treeDir, entry.path);
      if (fs.statSync(file).size !== entry.size || sha256File(file) !== entry.sha256) {
        throw new Error(`${entry.path}: content does not match the manifest`);
      }
    }

    if (ctx.dryRun) {
      return writeReport(ctx, release, { result: 'dry_run', commit: manifest.commit, files: manifest.files.length });
    }

    // A production release must be able to prove which commit it is running.
    // Without the commit probe a green readiness check certifies the process
    // that answered — possibly the previous one — so it is refused up front
    // instead of being applied and rolled back.
    const production = channelOf(manifest) === PRODUCTION_CHANNEL;
    if (production && !supportsCommitProbe(treeDir)) {
      return writeReport(ctx, release, {
        result: 'rejected',
        commit: manifest.commit,
        errors: [
          'this production package cannot prove which commit is running: backend/dist/modules/health/health.controller.js does not report deployedCommit, so a readiness check could certify the previous process',
        ],
      });
    }

    outcome = await applyRelease({
      appRoot: ctx.appRoot,
      treeDir,
      manifest,
      runId: ctx.runId,
      workDir,
      restartFile: ctx.restartFile,
      healthBaseUrl: ctx.healthBaseUrl,
      healthTimeoutMs: ctx.healthTimeoutMs,
      healthIntervalMs: ctx.healthIntervalMs,
      rollbackHealthTimeoutMs: ctx.rollbackHealthTimeoutMs,
      // Production always proves the commit; a staging package keeps the older,
      // lenient probe so a staging host without the field still works.
      requireCommit: production ? true : supportsCommitProbe(treeDir),
    });
    if (outcome.result === 'applied') {
      fs.rmSync(archivePath, { force: true });
    }
    return writeReport(ctx, release, outcome);
  } catch (error) {
    return writeReport(ctx, release, { result: 'failed', commit: manifest.commit, errors: [error.message] });
  } finally {
    // A critical rollback keeps its backup: those bytes are the recovery path
    // the report names, so the work directory is not deleted with it.
    if (!outcome || outcome.critical !== true) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * What this build is, in the terms a publish depends on. Read-only: it touches
 * no file, no lock and no network, so it is safe to run on the host at any time.
 */
export function agentIdentity() {
  return {
    agent: 'cmec-release-agent',
    version: AGENT_VERSION,
    manifestFormat: MANIFEST_FORMAT,
    stateFormat: STATE_FORMAT,
    provenanceSchema: PROVENANCE_SCHEMA,
    productionWorkflow: PRODUCTION_WORKFLOW,
  };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseAgentArguments(argv);
  if (!args.ok) {
    // Refused before config(), the lock and every file operation: an argument
    // this agent does not understand is a configuration error, never a default.
    process.stderr.write(`release agent: ${args.errors.join('; ')}\n${AGENT_USAGE}`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(AGENT_USAGE);
    return 0;
  }
  // Answered before `config()` on purpose: identifying the installed build must
  // not depend on the host's environment being complete, and a missing
  // CMEC_ENV would otherwise turn `--version` into an error. Read-only: no
  // lock, no file, no network.
  if (args.version) {
    process.stdout.write(`${JSON.stringify(agentIdentity())}\n`);
    return 0;
  }
  // Read-only as well: no lock, no write, no health probe. It answers "is this
  // host ready for a release", which the upgrade checklist asks before and
  // after installing the program.
  if (args.preflight) {
    const { appRoot, stagingRoot, agentRoot } = rootsFromEnv(process.env);
    const report = preflightReport({
      appRoot,
      stagingRoot,
      agentRoot,
      environment: String(process.env.CMEC_ENV || '').trim().toLowerCase(),
      healthBaseUrl: String(process.env.CMEC_HEALTH_BASE_URL || '').trim(),
      stateKeyFile: process.env.CMEC_STATE_KEY_FILE || path.join(agentRoot, STATE_KEY_FILE),
      releasePublicKeyFile: process.env.CMEC_RELEASE_PUBLIC_KEY_FILE || path.join(agentRoot, PROVENANCE_PUBLIC_KEY_FILE),
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 2;
  }
  // Read-only as well, and the only mode that asks the running application: it
  // reports the agent, the release state, the lock and what Passenger answers,
  // so an owner can tell "the tree on disk is not the process answering" from
  // "the application is down" without touching a file, the lock or the restart
  // marker.
  if (args.diagnose) {
    const { appRoot, stagingRoot, agentRoot } = rootsFromEnv(process.env);
    const report = await diagnoseReport({
      appRoot,
      stagingRoot,
      agentRoot,
      healthBaseUrl: String(process.env.CMEC_HEALTH_BASE_URL || '').trim(),
      stateKeyFile: process.env.CMEC_STATE_KEY_FILE || path.join(agentRoot, STATE_KEY_FILE),
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.verdict.ok ? 0 : 1;
  }
  // One parse, one verdict: the same `args` that decided the mode above is
  // what config() builds the run from, so the two can never disagree.
  const cfg = config(args);
  const ctx = { ...cfg, runId: `${Date.now()}-${process.pid}` };

  const containment = agentContainmentProblem(ctx.agentRoot, ctx.stagingRoot);
  if (containment) {
    process.stderr.write(`release agent: ${containment}\n`);
    return 2;
  }

  if (!fs.existsSync(path.join(ctx.appRoot, 'deploy', 'cpanel', 'server.js'))) {
    process.stderr.write(`release agent: ${ctx.appRoot} does not look like the Xdars application root (deploy/cpanel/server.js is missing)\n`);
    return 2;
  }

  // A real release proves its own environment is healthy afterwards, so the
  // target must be stated, not guessed. Refusing here means the check happens
  // before a single file is copied. A dry run publishes nothing and never
  // probes, so it stays usable without the URL.
  if (!ctx.dryRun && !ctx.healthBaseUrl) {
    process.stderr.write(
      'release agent: CMEC_HEALTH_BASE_URL is not set; refusing to release without an explicit target-environment health URL\n',
    );
    return 2;
  }

  // Without the signing key the agent cannot publish a state the workflow is
  // allowed to trust, so it refuses to run rather than publish an unsigned one.
  try {
    ctx.stateKey = loadStateKey(ctx.stateKeyFile, ctx.stagingRoot);
  } catch (error) {
    process.stderr.write(`release agent: ${error.message}\n`);
    return 2;
  }

  // Without the workflow's public key nothing can prove a package came from the
  // approved publish workflow, so production releases are refused rather than
  // applied on an unverifiable claim. A missing key is a configuration the
  // operator can see and fix; it is not a reason to stop validating (and
  // refusing) the packages that arrive.
  try {
    ctx.releasePublicKey = loadReleasePublicKey(ctx.releasePublicKeyFile);
  } catch (error) {
    process.stderr.write(`release agent: ${error.message}\n`);
    return 2;
  }
  if (!ctx.releasePublicKey) {
    process.stderr.write(
      `release agent: no release signing public key at ${ctx.releasePublicKeyFile}; every production release will be rejected until it is installed (see docs/FTPS-CRON-RELEASE.md)\n`,
    );
  }

  const lockPath = acquireLock(ctx.agentRoot, ctx.lockStaleMs);
  if (!lockPath) {
    process.stdout.write('release agent: another run holds the lock; nothing to do\n');
    return 0;
  }
  try {
    const pending = pendingReleases(ctx.incomingDir);
    if (pending.length === 0) return 0;
    const { candidate, older, refused } = selectPendingRelease(pending, { allowStaging: ctx.dryRun });
    // A package that is not a production release is refused with a report, so
    // whoever staged it sees why, and it never lingers in `incoming/` looking
    // like a release that is about to be applied.
    for (const { release, channel } of refused) {
      writeReport(ctx, release, {
        result: 'rejected',
        commit: release.manifest?.commit ?? null,
        channel,
        errors: [
          `this package is ${channel ? `"${channel}"` : 'not a production release'} and is never applied: only a package signed by the approved publish workflow (${PRODUCTION_WORKFLOW}) is production-eligible`,
        ],
      });
    }
    if (!candidate) {
      process.stdout.write('release agent: no production-eligible release is pending\n');
      // A refused package is a real event: exit non-zero so cron reports it.
      return refused.length > 0 ? 1 : 0;
    }
    for (const release of older) {
      writeReport(ctx, release, {
        result: 'superseded',
        commit: release.manifest?.commit ?? null,
        supersededBy: candidate.name,
      });
    }
    const report = await processOne(ctx, candidate);
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return report.result === 'applied' || report.result === 'dry_run' || report.result === 'noop' ? 0 : 1;
  } finally {
    // Only this run's own lock: a lock taken over by another run stays its.
    releaseLock(lockPath);
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      process.stderr.write(`release agent: ${error && error.stack ? error.stack : String(error)}\n`);
      process.exit(2);
    });
}
