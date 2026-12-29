#!/usr/bin/env node
/*
 * Owner-run migration runner for the Xdars cPanel host.
 *
 * Why this file exists
 * --------------------
 * The release path (GitHub Actions → FTPS → Host Agent) applies application
 * files and never executes SQL: the agent has no migration command, and the
 * application does not migrate at startup. That left a migration-bearing
 * release with no host-side way to apply its schema change except a hand-typed
 * `psql` session — unrepeatable, unauditable and impossible to tie to a commit.
 *
 * This runner closes that gap without touching the agent, cron, Passenger, the
 * signing keys or any existing path. It executes one *migration artifact* built
 * from an approved commit, and refuses everything it cannot prove:
 *
 *   - the artifact is signed by the release key the host already trusts, and
 *     every file in it hashes to the value the signed manifest records;
 *   - the owner typed this artifact's digest (`--approval`), which is the
 *     second, independent approval — the production publish approval cannot
 *     stand in for it;
 *   - the connection target is the one database this path may touch, checked
 *     from the URL and again from `current_database()` on the live server;
 *   - a verified backup dump of that database exists and is recent;
 *   - no other run holds the PostgreSQL advisory lock;
 *   - the database's applied migrations are a prefix of the artifact's
 *     registered migrations, so a re-run or a replayed old artifact applies
 *     nothing and an unknown schema stops the run instead of guessing.
 *
 * The runner never runs a `down` migration. Recovery is the documented backup
 * policy (docs/MIGRATION-ARTIFACT.md §6), not an automatic rollback.
 *
 * Usage (one command, after the backup has been taken and verified):
 *
 *   /opt/alt/alt-nodejs24/root/usr/bin/node \
 *     /home/xdars/xdars-deploy/migrations/<artifactId>/backend/dist/database/approved-migration-runner.mjs \
 *     --approval <manifestDigest> --backup /home/xdars/backups/pre-release.dump
 *
 * Exit codes
 *   0  migrations applied, or nothing was pending
 *   1  a migration failed (earlier ones stay applied, the run is recorded)
 *   2  usage or configuration error
 *   3  the artifact could not be trusted (signature, hashes, approval)
 *   4  another run holds the lock
 *   5  the target database or the backup was refused
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The artifact manifest this runner understands. A newer one is refused. */
export const ARTIFACT_FORMAT = 1;
export const ARTIFACT_SCHEMA = 'cmec-migration-artifact/1';
export const ARTIFACT_CHANNEL = 'migration';
export const PROVENANCE_FORMAT = 1;
export const PROVENANCE_SCHEMA = 'cmec-migration-provenance/1';
export const PROVENANCE_ALGORITHM = 'ed25519';
export const REPORT_FORMAT = 1;
export const REPORT_SCHEMA = 'cmec-migration-report/1';
export const REPORT_FILE = 'migration-report.json';

/** The only database this path may migrate, and the one it must never touch. */
export const TARGET_DATABASE = 'xdars_exam';
export const FORBIDDEN_DATABASES = ['xdars_classmanager'];

/** Provenance older than this is a replay, not an approval. */
export const DEFAULT_MAX_PROVENANCE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const FUTURE_SKEW_MS = 5 * 60 * 1000;
/** A backup older than this is not the backup taken for this change. */
export const DEFAULT_MAX_BACKUP_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * Advisory-lock key for the migration path. One constant, documented, so two
 * runs — a cron tick, a second terminal, a stuck session — cannot interleave.
 */
export const ADVISORY_LOCK_KEY = 728119000000001;

export const DEFAULT_RELEASE_REPOSITORY = 'hajpersh-lgtm/classmanager-exam-center3';
export const MIGRATION_WORKFLOW = '.github/workflows/migration-artifact.yml';
export const PUBLIC_KEY_FILE = 'release-signing.pub';
export const STATE_KEY_FILE = 'state-signing.key';
export const DEFAULT_AGENT_ROOT = '/home/xdars/xdars-deploy-agent';
export const DEFAULT_STAGING_ROOT = '/home/xdars/xdars-deploy';

const SHA_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

/* ------------------------------------------------------------ primitives */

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

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Digest of the manifest body: everything the provenance signature covers. */
export function manifestDigest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
  const body = { ...manifest };
  delete body.provenance;
  return crypto.createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

/**
 * Removes anything that could carry a credential out of a message that will be
 * printed, logged or written into the report. A migration error is a database
 * error, and a database error can quote the connection string.
 */
export function redact(text, secrets = []) {
  let value = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) value = value.split(secret).join('***');
  }
  return value.replace(/postgres(?:ql)?:\/\/[^\s"']*/gi, 'postgres://***');
}

/* ------------------------------------------------------------- the target */

/**
 * The database a `DATABASE_URL` names, or null when the value cannot be read.
 *
 * The TNTcloud host reaches PostgreSQL over the Unix socket and libpq expresses
 * that as an empty host plus `?host=/var/run/postgresql`; Node's own `URL`
 * refuses userinfo with an empty host, so that one shape is retried with a
 * placeholder host exactly as the application's own gate does.
 */
export function parseTargetDatabase(url) {
  const value = String(url || '').trim();
  if (!value) return null;
  const read = (candidate) => {
    try {
      return new URL(candidate);
    } catch {
      return null;
    }
  };
  let parsed = read(value);
  if (!parsed) {
    const replaced = value.replace(/^((?:postgres|postgresql):\/\/)((?:[^@/?#]*@)?)\/(?=[^/])/i, '$1$2cmec-socket.invalid/');
    if (replaced === value) return null;
    parsed = read(replaced);
  }
  if (!parsed) return null;
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') return null;
  const database = parsed.pathname.replace(/^\//, '');
  if (!database) return null;
  return { database, host: parsed.hostname || null };
}

/**
 * Why this target may not be migrated, or an empty list.
 *
 * The database name is the one thing that proves which database a URL points
 * at, so it is compared exactly: `xdars_exam` is the only accepted target and
 * `xdars_classmanager` is refused by name even if the artifact asked for it.
 */
export function targetProblems(url, expected = TARGET_DATABASE) {
  const target = parseTargetDatabase(url);
  if (!target) return ['DATABASE_URL is not a usable postgres:// or postgresql:// URL with a database name'];
  const problems = [];
  if (FORBIDDEN_DATABASES.includes(target.database)) {
    problems.push(`refusing to migrate "${target.database}": that database is outside this path's scope`);
  }
  if (target.database !== expected) {
    problems.push(`refusing to migrate "${target.database}": this artifact targets "${expected}"`);
  }
  return problems;
}

/* ------------------------------------------------------- artifact checks */

/** Structural problems in a parsed manifest, or an empty list. */
export function manifestProblems(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return ['the manifest is not an object'];
  const problems = [];
  if (manifest.format !== ARTIFACT_FORMAT) problems.push(`the manifest format is ${JSON.stringify(manifest.format)}, not ${ARTIFACT_FORMAT}`);
  if (manifest.schema !== ARTIFACT_SCHEMA) problems.push(`the manifest schema is ${JSON.stringify(manifest.schema)}, not ${ARTIFACT_SCHEMA}`);
  if (manifest.channel !== ARTIFACT_CHANNEL) problems.push(`the artifact channel is ${JSON.stringify(manifest.channel)}, not "${ARTIFACT_CHANNEL}"`);
  if (!SHA_RE.test(String(manifest.commit || ''))) problems.push('the manifest commit is not a 40-character lowercase SHA');
  if (!DIGEST_RE.test(String(manifest.contentDigest || ''))) problems.push('the manifest contentDigest is not a sha256');
  if (manifest.targetDatabase !== TARGET_DATABASE) {
    problems.push(`the artifact targets ${JSON.stringify(manifest.targetDatabase)}, not "${TARGET_DATABASE}"`);
  }
  if (!Array.isArray(manifest.migrations) || manifest.migrations.length === 0) {
    problems.push('the manifest registers no migrations');
  } else {
    const seen = new Set();
    for (const entry of manifest.migrations) {
      if (!entry || typeof entry.name !== 'string' || !entry.name) problems.push('a registered migration has no name');
      else if (seen.has(entry.name)) problems.push(`the migration ${entry.name} is registered twice`);
      else seen.add(entry.name);
      if (!entry || !DIGEST_RE.test(String(entry.sha256 || ''))) problems.push(`the migration ${entry && entry.name} has no sha256`);
    }
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    problems.push('the manifest lists no files');
  } else {
    for (const file of manifest.files) {
      if (!file || typeof file.path !== 'string' || !file.path) problems.push('a manifest file entry has no path');
      else if (file.path.startsWith('/') || file.path.split('/').includes('..')) problems.push(`the manifest path ${file.path} is not a relative path inside the artifact`);
      if (!file || !DIGEST_RE.test(String(file.sha256 || ''))) problems.push(`the file ${file && file.path} has no sha256`);
      if (!file || !Number.isInteger(file.size) || file.size < 0) problems.push(`the file ${file && file.path} has no size`);
    }
  }
  if (typeof manifest.runner !== 'string' || !manifest.files?.some((file) => file && file.path === manifest.runner)) {
    problems.push('the manifest does not list its own runner');
  }
  return problems;
}

/**
 * Verifies the artifact's provenance against the trusted release key.
 *
 * The manifest sits inside the FTP chroot, so every field in it — the commit,
 * the workflow, even an `ownerApproved` flag — is writable by whoever can upload.
 * Only the signature is not, because the private half exists as a GitHub Actions
 * secret in the owner-gated workflow. This checks the signature *and* the
 * identity it proves, so a staging build or a different repository cannot
 * produce a package this path accepts.
 */
export function verifyProvenance(
  manifest,
  { publicKey = null, repository = DEFAULT_RELEASE_REPOSITORY, now = Date.now(), maxAgeMs = DEFAULT_MAX_PROVENANCE_AGE_MS } = {},
) {
  const provenance = manifest && typeof manifest === 'object' ? manifest.provenance : null;
  if (!provenance || typeof provenance !== 'object') return { ok: false, errors: ['the artifact carries no provenance'], payload: null };
  const errors = [];
  if (provenance.format !== PROVENANCE_FORMAT) errors.push(`the provenance format is ${JSON.stringify(provenance.format)}, not ${PROVENANCE_FORMAT}`);
  if (provenance.algorithm !== PROVENANCE_ALGORITHM) errors.push(`the provenance algorithm is ${JSON.stringify(provenance.algorithm)}, not "${PROVENANCE_ALGORITHM}"`);
  const payload = provenance.payload;
  if (!payload || typeof payload !== 'object') return { ok: false, errors: [...errors, 'the provenance has no payload'], payload: null };
  if (!publicKey) errors.push('this host has no trusted release signing key');
  if (publicKey) {
    if (provenance.keyId !== keyIdOf(publicKey)) errors.push('the provenance was signed by a different key than the one this host trusts');
    let verified = false;
    try {
      verified = crypto.verify(
        null,
        Buffer.from(canonicalJson(payload), 'utf8'),
        publicKey,
        Buffer.from(String(provenance.signature || ''), 'base64'),
      );
    } catch {
      verified = false;
    }
    if (!verified) errors.push('the provenance signature does not verify');
  }
  if (payload.schema !== PROVENANCE_SCHEMA) errors.push(`the provenance schema is ${JSON.stringify(payload.schema)}, not ${PROVENANCE_SCHEMA}`);
  if (payload.channel !== ARTIFACT_CHANNEL) errors.push(`the provenance channel is ${JSON.stringify(payload.channel)}, not "${ARTIFACT_CHANNEL}"`);
  if (payload.repository !== repository) errors.push(`the provenance names the repository ${JSON.stringify(payload.repository)}, not "${repository}"`);
  if (payload.workflow !== MIGRATION_WORKFLOW) errors.push(`the provenance was issued by ${JSON.stringify(payload.workflow)}, not "${MIGRATION_WORKFLOW}"`);
  if (payload.event !== 'workflow_dispatch') errors.push('the provenance was not issued by an owner dispatch');
  if (payload.ref !== 'refs/heads/main') errors.push(`the provenance was issued from ${JSON.stringify(payload.ref)}, not refs/heads/main`);
  if (!payload.actor || payload.actor !== payload.repositoryOwner) errors.push('the provenance was not issued by the repository owner');
  if (!payload.triggeringActor || payload.triggeringActor !== payload.repositoryOwner) errors.push('the provenance was not triggered by the repository owner');
  if (payload.commit !== manifest.commit) errors.push('the provenance commits a different commit than the manifest');
  if (payload.targetDatabase !== manifest.targetDatabase) errors.push('the provenance targets a different database than the manifest');
  if (payload.manifestDigest !== manifestDigest(manifest)) errors.push('the provenance covers a different manifest (its digest changed)');
  if (payload.contentDigest !== manifest.contentDigest) errors.push('the provenance covers a different file set than the manifest');
  const issuedAt = Date.parse(String(payload.issuedAt || ''));
  if (Number.isNaN(issuedAt)) errors.push('the provenance has no readable issuedAt');
  else {
    if (issuedAt - now > FUTURE_SKEW_MS) errors.push('the provenance issuedAt is in the future');
    if (now - issuedAt > maxAgeMs) errors.push('the provenance is older than this path accepts; build and approve the artifact again');
  }
  return { ok: errors.length === 0, errors, payload };
}

/** Every file the manifest lists, checked byte for byte, and nothing else. */
export function verifyArtifactTree(artifactDir, manifest) {
  const errors = [];
  const listed = new Set();
  for (const file of manifest.files || []) {
    listed.add(file.path);
    const absolute = path.join(artifactDir, file.path);
    let stat;
    try {
      stat = fs.lstatSync(absolute);
    } catch {
      errors.push(`${file.path} is missing from the artifact`);
      continue;
    }
    if (!stat.isFile()) {
      errors.push(`${file.path} is not a regular file`);
      continue;
    }
    if (stat.size !== file.size) {
      errors.push(`${file.path} is ${stat.size} bytes, the manifest records ${file.size}`);
      continue;
    }
    if (sha256File(absolute) !== file.sha256) errors.push(`${file.path} does not match its recorded sha256`);
  }
  // A file the manifest does not list could shadow a module the runner imports,
  // so the tree must contain exactly what was signed.
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) errors.push(`${rel} is a symbolic link`);
      else if (entry.isDirectory()) walk(absolute, rel);
      else if (!listed.has(rel) && rel !== 'manifest.json' && rel !== REPORT_FILE) errors.push(`${rel} is in the artifact but not in the manifest`);
    }
  };
  try {
    walk(artifactDir);
  } catch (error) {
    errors.push(`the artifact directory could not be read: ${redact(error.message)}`);
  }
  return { ok: errors.length === 0, errors };
}

/** The migrations the artifact's compiled registry actually exports. */
export async function registeredMigrations(artifactDir) {
  const index = path.join(artifactDir, 'backend/dist/database/migrations/index.js');
  const module = await import(pathToFileURL(index).href);
  const registry = module.MIGRATIONS;
  if (!Array.isArray(registry) || registry.length === 0) throw new Error('the artifact registry exports no migrations');
  return registry.map((migration) => {
    const name = migration && (migration.name || (migration.constructor && migration.constructor.name));
    if (typeof name !== 'string' || !name) throw new Error('the artifact registry has a migration without a name');
    return name;
  });
}

/**
 * The pending migrations, or the reasons this database cannot be migrated by
 * this artifact.
 *
 * Applied names must be a *prefix* of the registered names: a re-run applies
 * nothing, a replayed older artifact is refused (it would be a subset that is
 * not a prefix of what is applied), and a database that has migrations the
 * artifact does not know is refused instead of being migrated around.
 */
export function planRun(registered, applied) {
  const problems = [];
  const registeredSet = new Set(registered);
  const unknown = applied.filter((name) => !registeredSet.has(name));
  if (unknown.length > 0) {
    problems.push(`the database has migrations this artifact does not contain: ${unknown.join(', ')}`);
  }
  for (let index = 0; index < applied.length; index += 1) {
    if (applied[index] !== registered[index]) {
      problems.push(`applied migration ${index + 1} is ${applied[index]}, the artifact registers ${registered[index]}`);
      break;
    }
  }
  const pending = problems.length === 0 ? registered.slice(applied.length) : [];
  return {
    ok: problems.length === 0,
    problems,
    pending,
    baseline: applied.length > 0 ? applied[applied.length - 1] : null,
    head: registered.length > 0 ? registered[registered.length - 1] : null,
  };
}

/**
 * Why this backup file is not a usable backup, or an empty list.
 *
 * The dump must be a PostgreSQL custom-format archive (`PGDMP`), big enough to
 * be a dump, and recent enough to be the one taken for this change. When
 * `pg_restore` is on the host its table of contents must read, which is the
 * check docs/MIGRATION.md §1.4 asks the operator to run by hand.
 */
export function backupProblems(file, { now = Date.now(), maxAgeMs = DEFAULT_MAX_BACKUP_AGE_MS, requireList = true } = {}) {
  if (!file) return ['a backup file is required (--backup <dump>)'];
  const problems = [];
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return [`the backup ${file} does not exist`];
  }
  if (!stat.isFile()) return [`the backup ${file} is not a file`];
  if (stat.size < 512) problems.push(`the backup ${file} is only ${stat.size} bytes`);
  let head = Buffer.alloc(0);
  try {
    const fd = fs.openSync(file, 'r');
    head = Buffer.alloc(5);
    fs.readSync(fd, head, 0, 5, 0);
    fs.closeSync(fd);
  } catch (error) {
    problems.push(`the backup ${file} could not be read: ${redact(error.message)}`);
  }
  if (head.toString('latin1') !== 'PGDMP') problems.push(`the backup ${file} is not a PostgreSQL custom-format dump (pg_dump -Fc)`);
  if (now - stat.mtimeMs > maxAgeMs) {
    problems.push(`the backup ${file} is older than ${Math.round(maxAgeMs / 3600000)}h; take a fresh dump for this change`);
  }
  if (requireList) {
    const listed = spawnSync('pg_restore', ['--list', file], { encoding: 'utf8', timeout: 120000 });
    if (listed.error && listed.error.code === 'ENOENT') {
      problems.push('pg_restore is not on PATH, so the dump cannot be verified here; run `pg_restore --list <dump>` yourself and pass --backup-verified');
    } else if (listed.status !== 0) {
      problems.push(`pg_restore --list refused the backup: ${redact((listed.stderr || '').trim().slice(0, 400)) || `exit ${listed.status}`}`);
    }
  }
  return problems;
}

/* ---------------------------------------------------------------- ledger */

/*
 * The ledger is additive and independent of the schema migrations: it records
 * which artifact was applied, by whom (the approval digest the owner typed),
 * against which database, and the outcome of every migration — so a later audit
 * reads the database rather than a terminal scrollback. `CREATE TABLE IF NOT
 * EXISTS` keeps it safe to run before the first migration on an empty database.
 */
const LEDGER_SQL = [
  `CREATE TABLE IF NOT EXISTS release_migration_runs (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     artifact_id text NOT NULL,
     manifest_digest text NOT NULL,
     content_digest text NOT NULL,
     commit_sha char(40) NOT NULL,
     approval_digest text NOT NULL,
     target_database text NOT NULL,
     database_identity jsonb NOT NULL,
     mode text NOT NULL,
     status text NOT NULL,
     started_at timestamptz NOT NULL,
     finished_at timestamptz,
     baseline text,
     head text,
     failed_migration text,
     error_message text,
     applied jsonb NOT NULL DEFAULT '[]'::jsonb
   )`,
  `CREATE TABLE IF NOT EXISTS release_migration_ledger (
     run_id uuid NOT NULL REFERENCES release_migration_runs(id) ON DELETE CASCADE,
     migration_name text NOT NULL,
     applied_at timestamptz NOT NULL,
     status text NOT NULL,
     commit_sha char(40) NOT NULL,
     duration_ms integer,
     PRIMARY KEY (run_id, migration_name)
   )`,
];

async function ensureLedger(client) {
  for (const statement of LEDGER_SQL) await client.query(statement);
}

/* ------------------------------------------------------------------ main */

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

const USAGE = `usage: approved-migration-runner.mjs --approval <manifestDigest> --backup <dump> [options]

  --approval <digest>      sha256 of the artifact manifest, copied from the
                           workflow run summary — the owner's migration approval
  --backup <dump>          a PostgreSQL custom-format dump taken for this change
  --backup-verified        the operator already ran \`pg_restore --list <dump>\`
  --target <database>      must be ${TARGET_DATABASE}
  --artifact-dir <dir>     default: the artifact this file belongs to
  --public-key <file>      default: $CMEC_RELEASE_PUBLIC_KEY_FILE or
                           ${DEFAULT_AGENT_ROOT}/${PUBLIC_KEY_FILE}
  --state-key <file>       default: $CMEC_STATE_KEY_FILE or
                           ${DEFAULT_AGENT_ROOT}/${STATE_KEY_FILE}
  --report-dir <dir>       default: $CMEC_MIGRATION_REPORT_DIR or
                           ${DEFAULT_STAGING_ROOT}/migrations
  --max-backup-age-hours N default: 24
  --dry-run                verify and plan under a lock; no schema or ledger writes
  --json                   print the report JSON instead of the summary

Refuses a database other than ${TARGET_DATABASE}, a backup that does not verify, a
missing or foreign signature, and a second concurrent run. Never runs a down
migration. See docs/MIGRATION-ARTIFACT.md.`;

function nowIso() {
  return new Date().toISOString();
}

function loadPublicKey(file) {
  const source = String(file || '');
  if (!source || !fs.existsSync(source)) return { key: null, problem: `no release public key at ${source || '(unset)'}` };
  const text = fs.readFileSync(source, 'utf8');
  if (/PRIVATE KEY/.test(text)) return { key: null, problem: `the file ${source} holds a private key; the artifact must be verified with the public half only` };
  try {
    const key = crypto.createPublicKey(text);
    if (key.asymmetricKeyType !== 'ed25519') return { key: null, problem: `the key in ${source} is ${key.asymmetricKeyType}, not ed25519` };
    return { key, problem: null };
  } catch (error) {
    return { key: null, problem: `the key in ${source} could not be read: ${error.message}` };
  }
}

function loadStateKey(file) {
  if (!file || !fs.existsSync(file)) return { key: null, problem: `no state signing key at ${file || '(unset)'}` };
  try {
    const key = crypto.createPrivateKey(fs.readFileSync(file, 'utf8'));
    if (key.asymmetricKeyType !== 'ed25519') return { key: null, problem: 'the state signing key is not ed25519' };
    return { key, problem: null };
  } catch (error) {
    return { key: null, problem: `the state signing key could not be read: ${error.message}` };
  }
}

export function signReport(payload, privateKey) {
  const signature = crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKey);
  return {
    format: REPORT_FORMAT,
    algorithm: PROVENANCE_ALGORITHM,
    keyId: keyIdOf(crypto.createPublicKey(privateKey)),
    payload,
    signature: signature.toString('base64'),
  };
}

function writeReport(report, dirs) {
  const written = [];
  for (const dir of dirs) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, REPORT_FILE);
      fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
      written.push(target);
    } catch {
      // A report that cannot be mirrored is still printed below; a failed mirror
      // never changes the outcome of a migration that already committed.
    }
  }
  return written;
}

/**
 * Runs one approved migration artifact.
 *
 * Returns the report document (signed when the host state key is available)
 * plus a `code` for the process exit status. It never throws for a refusal:
 * every refusal is a report with a reason, so the operator and the workflow
 * read the same explanation.
 */
export async function runApprovedMigration(options) {
  const {
    argv = {},
    env = process.env,
    artifactDir,
    now = () => Date.now(),
  } = options;
  const startedAt = nowIso();
  const report = {
    format: REPORT_FORMAT,
    algorithm: PROVENANCE_ALGORITHM,
    keyId: null,
    payload: {
      schema: REPORT_SCHEMA,
      artifactId: null,
      contentDigest: null,
      manifestDigest: null,
      commit: null,
      targetDatabase: null,
      mode: argv['dry-run'] ? 'dry-run' : 'apply',
      status: 'refused',
      database: null,
      baseline: null,
      head: null,
      pending: [],
      applied: [],
      failedMigration: null,
      reason: null,
      runId: null,
      startedAt,
      finishedAt: null,
    },
    signature: null,
  };
  const payload = report.payload;
  const finish = (status, reason, code) => {
    payload.status = status;
    payload.reason = reason ? redact(reason) : null;
    payload.finishedAt = nowIso();
    return { report, code };
  };

  /* 1. the artifact's own bytes -------------------------------------- */
  const dir = artifactDir;
  const manifestPath = path.join(dir, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return finish('refused', `the artifact has no readable manifest.json: ${redact(error.message)}`, 3);
  }
  payload.artifactId = manifest.artifactId || null;
  payload.contentDigest = manifest.contentDigest || null;
  payload.commit = manifest.commit || null;
  payload.targetDatabase = manifest.targetDatabase || null;

  const structural = manifestProblems(manifest);
  if (structural.length > 0) return finish('refused', `the artifact manifest is not usable: ${structural.join('; ')}`, 3);

  const digest = manifestDigest(manifest);
  payload.manifestDigest = digest;

  /* 2. the owner's migration approval -------------------------------- */
  const approval = String(argv.approval || '').trim().toLowerCase();
  if (!DIGEST_RE.test(approval)) {
    return finish('refused', 'the run needs the artifact digest as --approval (copy it from the workflow run summary)', 2);
  }
  if (approval !== digest) {
    return finish('refused', 'the approval digest does not match this artifact; approve the artifact you are actually running', 3);
  }

  /* 3. provenance: who built this, from which commit ------------------ */
  const publicKeyFile = argv['public-key'] || env.CMEC_RELEASE_PUBLIC_KEY_FILE || path.join(env.CMEC_AGENT_ROOT || DEFAULT_AGENT_ROOT, PUBLIC_KEY_FILE);
  const loadedKey = loadPublicKey(publicKeyFile);
  if (loadedKey.problem) return finish('refused', loadedKey.problem, 3);
  const provenance = verifyProvenance(manifest, { publicKey: loadedKey.key, now: now() });
  if (!provenance.ok) return finish('refused', `the artifact provenance is not trusted: ${provenance.errors.join('; ')}`, 3);

  /* 4. every file, byte for byte ------------------------------------- */
  const tree = verifyArtifactTree(dir, manifest);
  if (!tree.ok) return finish('refused', `the artifact is incomplete or was modified: ${tree.errors.slice(0, 6).join('; ')}`, 3);

  /* 5. the compiled registry must be exactly what was signed --------- */
  let registered;
  try {
    registered = await registeredMigrations(dir);
  } catch (error) {
    return finish('refused', `the artifact registry could not be read: ${redact(error.message)}`, 3);
  }
  const declared = manifest.migrations.map((entry) => entry.name);
  if (registered.length !== declared.length || registered.some((name, index) => name !== declared[index])) {
    return finish('refused', 'the artifact registry and the signed migration list disagree', 3);
  }

  /* 6. the target database ------------------------------------------- */
  const databaseUrl = String(env.DATABASE_URL || '').trim();
  const secrets = [databaseUrl];
  const expectedTarget = String(argv.target || manifest.targetDatabase || '');
  if (expectedTarget !== manifest.targetDatabase) {
    return finish('refused', `--target "${expectedTarget}" is not the database this artifact was built for`, 5);
  }
  const target = targetProblems(databaseUrl, manifest.targetDatabase);
  if (target.length > 0) return finish('refused', target.join('; '), 5);

  /* 7. the backup this change is recoverable from --------------------- */
  const maxBackupAgeMs = Number(argv['max-backup-age-hours'] || 24) * 3600000;
  const backups = backupProblems(argv.backup, { now: now(), maxAgeMs: maxBackupAgeMs, requireList: !argv['backup-verified'] });
  if (backups.length > 0) return finish('refused', `the backup is not usable: ${backups.join('; ')}`, 5);

  /* 8. connect, prove the target, take the lock ----------------------- */
  const pgModule = await import('pg');
  const Client = pgModule.Client || (pgModule.default && pgModule.default.Client);
  const client = new Client({ connectionString: databaseUrl, application_name: 'cmec-approved-migration' });
  let locked = false;
  let runId = null;
  try {
    await client.connect();
    const identity = await client.query('SELECT current_database() AS database, current_user AS "user", version() AS version');
    const row = identity.rows[0];
    const serverVersion = String(row.version || '').split(' ').slice(0, 2).join(' ');
    payload.database = { name: row.database, user: row.user, serverVersion };
    if (row.database !== manifest.targetDatabase) {
      return finish('refused', `the connection reached "${row.database}", not "${manifest.targetDatabase}"`, 5);
    }

    const lock = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [ADVISORY_LOCK_KEY]);
    locked = lock.rows[0].locked === true;
    if (!locked) return finish('refused', 'another migration run holds the lock; wait for it to finish', 4);

    /* 9. baseline and drift ------------------------------------------- */
    const table = await client.query("SELECT to_regclass('public.migrations') AS present");
    const appliedRows = table.rows[0].present
      ? (await client.query('SELECT name FROM migrations ORDER BY id')).rows.map((entry) => entry.name)
      : [];
    const plan = planRun(registered, appliedRows);
    payload.baseline = plan.baseline;
    payload.head = plan.head;
    payload.pending = plan.pending;
    if (!plan.ok) return finish('refused', plan.problems.join('; '), 5);

    /* 9b. prove the artifact loads before anything is recorded ---------- */
    // The compiled tree carries the shared engine it was signed with, and it
    // resolves that engine from inside the artifact. An ambient CMEC_REPO_ROOT
    // (a development checkout, the application root) would make it run some
    // other checkout's engine instead, so it is removed before the import. A
    // tree that cannot load is refused here, before a run is recorded.
    delete process.env.CMEC_REPO_ROOT;
    const { buildDataSource } = await import(pathToFileURL(path.join(dir, 'backend/dist/database/data-source.js')).href);

    // A dry-run ends before the audit ledger is created or written. It has
    // already verified the signed tree, target, backup, lock and migration plan;
    // the session-level advisory lock is released by the finally block below.
    // The signed report is written locally, but the database remains unchanged.
    if (argv['dry-run']) return finish('dry_run', null, 0);

    /* 10. record the run before touching the schema -------------------- */
    await ensureLedger(client);
    const inserted = await client.query(
      `INSERT INTO release_migration_runs
         (artifact_id, manifest_digest, content_digest, commit_sha, approval_digest, target_database,
          database_identity, mode, status, started_at, baseline, head)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [
        manifest.artifactId,
        digest,
        manifest.contentDigest,
        manifest.commit,
        approval,
        manifest.targetDatabase,
        JSON.stringify(payload.database),
        payload.mode,
        'running',
        startedAt,
        plan.baseline,
        plan.head,
      ],
    );
    runId = inserted.rows[0].id;
    payload.runId = runId;

    if (plan.pending.length === 0) {
      await client.query('UPDATE release_migration_runs SET status = $2, finished_at = now() WHERE id = $1', [runId, 'up_to_date']);
      return finish('up_to_date', null, 0);
    }

    /* 11. apply, one transaction per migration ------------------------ */
    const dataSource = buildDataSource(databaseUrl);
    // TypeORM reports only a *failed* migration through its logger, so each
    // migration's `up()` is timed here and the applied set is read back from the
    // `migrations` table — the table is the record, not the console.
    const timings = new Map();
    const appliedSinceBaseline = async () => {
      const rows = (await client.query('SELECT name FROM migrations ORDER BY id')).rows.map((entry) => entry.name);
      return rows
        .filter((name) => !appliedRows.includes(name))
        .map((name) => ({
          name,
          appliedAt: (timings.get(name) || {}).appliedAt || nowIso(),
          durationMs: (timings.get(name) || {}).durationMs ?? null,
          status: 'applied',
        }));
    };
    let applied = [];
    try {
      await dataSource.initialize();
      for (const migration of dataSource.migrations) {
        const original = migration.up.bind(migration);
        migration.up = async (queryRunner) => {
          const tick = now();
          try {
            return await original(queryRunner);
          } finally {
            timings.set(migration.name, { appliedAt: new Date(now()).toISOString(), durationMs: Math.max(0, now() - tick) });
          }
        };
      }
      await dataSource.runMigrations({ transaction: 'each' });
      applied = await appliedSinceBaseline();
    } catch (error) {
      applied = await appliedSinceBaseline().catch(() => []);
      payload.applied = applied;
      const failed = plan.pending.find((name) => !applied.some((entry) => entry.name === name)) || null;
      payload.failedMigration = failed;
      const message = redact(error && error.message ? error.message : String(error), secrets);
      for (const entry of applied) {
        await client.query(
          `INSERT INTO release_migration_ledger (run_id, migration_name, applied_at, status, commit_sha, duration_ms)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (run_id, migration_name) DO NOTHING`,
          [runId, entry.name, entry.appliedAt, 'applied', manifest.commit, entry.durationMs],
        ).catch(() => undefined);
      }
      await client
        .query(
          `UPDATE release_migration_runs
              SET status = 'failed', finished_at = now(), failed_migration = $2, error_message = $3, applied = $4::jsonb
            WHERE id = $1`,
          [runId, failed, message, JSON.stringify(applied)],
        )
        .catch(() => undefined);
      return finish('failed', `migration ${failed || '(unknown)'} failed: ${message}`, 1);
    } finally {
      await dataSource.destroy().catch(() => undefined);
    }

    /* 12. record what was applied ------------------------------------- */
    payload.applied = applied;
    for (const entry of applied) {
      await client.query(
        `INSERT INTO release_migration_ledger (run_id, migration_name, applied_at, status, commit_sha, duration_ms)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (run_id, migration_name) DO NOTHING`,
        [runId, entry.name, entry.appliedAt, 'applied', manifest.commit, entry.durationMs],
      );
    }
    await client.query(
      `UPDATE release_migration_runs
          SET status = 'succeeded', finished_at = now(), applied = $2::jsonb
        WHERE id = $1`,
      [runId, JSON.stringify(applied)],
    );
    return finish('succeeded', null, 0);
  } catch (error) {
    const message = redact(error && error.message ? error.message : String(error), secrets);
    // A run recorded as `running` is an audit record: an unexpected stop must
    // close it as failed with its reason instead of leaving a run that looks
    // alive for ever.
    if (runId) {
      await client
        .query(
          `UPDATE release_migration_runs SET status = 'failed', finished_at = now(), error_message = $2 WHERE id = $1`,
          [runId, message],
        )
        .catch(() => undefined);
    }
    return finish('refused', `the run stopped: ${message}`, 1);
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const artifactDir = path.resolve(args['artifact-dir'] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));
  const { report, code } = await runApprovedMigration({ argv: args, artifactDir });

  const stateKeyFile = args['state-key'] || process.env.CMEC_STATE_KEY_FILE || path.join(process.env.CMEC_AGENT_ROOT || DEFAULT_AGENT_ROOT, STATE_KEY_FILE);
  const stateKey = loadStateKey(stateKeyFile);
  let document = report;
  if (stateKey.key) {
    document = signReport(report.payload, stateKey.key);
  } else {
    console.error(`warning: the report is unsigned (${stateKey.problem}); the publish gate will refuse it as evidence`);
  }
  const reportDir = args['report-dir'] || process.env.CMEC_MIGRATION_REPORT_DIR || path.join(process.env.CMEC_STAGING_ROOT || DEFAULT_STAGING_ROOT, 'migrations');
  const written = writeReport(document, [reportDir, artifactDir]);

  if (args.json) {
    console.log(JSON.stringify(document, null, 2));
  } else {
    const payload = report.payload;
    console.log(`target:   ${payload.database ? `${payload.database.name} as ${payload.database.user} (${payload.database.serverVersion})` : '(not connected)'}`);
    console.log(`artifact: ${payload.artifactId || '(unknown)'} commit ${payload.commit || '(unknown)'}`);
    console.log(`baseline: ${payload.baseline || '(none)'} -> head ${payload.head || '(unknown)'}`);
    console.log(`result:   ${payload.status}${payload.reason ? ` — ${payload.reason}` : ''}`);
    for (const entry of payload.applied) console.log(`  applied ${entry.name} (${entry.durationMs}ms)`);
    if (payload.status === 'up_to_date') console.log('  nothing was pending');
    if (written.length > 0) console.log(`report:   ${written.join(', ')}`);
  }
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(redact(error && error.stack ? error.stack : String(error)));
      process.exit(1);
    },
  );
}
