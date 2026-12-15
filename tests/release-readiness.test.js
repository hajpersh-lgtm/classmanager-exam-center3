'use strict';
/*
 * Production release readiness: host agent contract, release-key identity,
 * durable backup storage, and the offline guarantee for the test suite.
 *
 * What this suite can prove without a host:
 *   - the agent build in this repository implements manifest format 2 and says
 *     so, so an operator can confirm what is installed with `--version`;
 *   - a release key can be named by the same `keyId` a package carries and the
 *     same fingerprint `openssl` prints, and the private half is refused;
 *   - backup archives are declared on durable storage outside the served tree;
 *   - no test here can reach a production host or hold a deployment credential.
 *
 * What it cannot prove, and does not claim: that a host was upgraded, that a
 * restore rehearsal happened, or how long a restore takes. Those need the host
 * and a copy of real data, and are recorded as owner actions in
 * docs/PRODUCTION-RELEASE-READINESS.md.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const AGENT = path.join(root, 'deploy/cpanel/agent/apply-release.mjs');
const KEY_TOOL = path.join(root, 'tools/release-key-id.mjs');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let agentPromise;
const loadAgent = () => (agentPromise ??= import(pathToFileURL(AGENT).href));
let keyToolPromise;
const loadKeyTool = () => (keyToolPromise ??= import(pathToFileURL(KEY_TOOL).href));

/** A throwaway Ed25519 pair, written to a temporary directory. */
function makeKeyPair() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-release-key-'));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicFile = path.join(dir, 'release-signing.pub');
  const privateFile = path.join(dir, 'release-signing.key');
  fs.writeFileSync(publicFile, publicKey.export({ type: 'spki', format: 'pem' }));
  fs.writeFileSync(privateFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  return { dir, publicKey, publicFile, privateFile };
}

/* ------------------------------------------------------- agent identity */

test('the agent reports the format-2 contract without any host configuration', async () => {
  const agent = await loadAgent();
  assert.equal(agent.MANIFEST_FORMAT, 2, 'the agent applies manifest format 2 only');
  assert.equal(agent.STATE_FORMAT, 2, 'the signed deployment state is format 2');
  assert.equal(agent.PROVENANCE_SCHEMA, 'cmec-release-provenance/1');

  // `--version` must answer on a host whose environment is not set up yet, so
  // it runs with every CMEC_* variable removed.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('CMEC_')) delete env[key];
  const result = spawnSync(process.execPath, [AGENT, '--version'], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stdout + result.stderr);

  const identity = JSON.parse(result.stdout);
  assert.equal(identity.agent, 'cmec-release-agent');
  assert.match(identity.version, /^\d+\.\d+\.\d+$/, 'the version is a semver build id');
  assert.equal(identity.manifestFormat, 2);
  assert.equal(identity.stateFormat, 2);
  assert.equal(identity.productionWorkflow, '.github/workflows/publish.yml');
  assert.equal(identity.version, agent.AGENT_VERSION);
});

test('the format-2 contract in the docs names the version this agent reports', async () => {
  const agent = await loadAgent();
  const checklist = read('docs/HOST-AGENT-UPGRADE-CHECKLIST.md');
  assert.match(checklist, new RegExp(`\\b${agent.AGENT_VERSION.replace(/\./g, '\\.')}\\b`), 'the checklist names the installed version');
  assert.match(checklist, /--version/, 'the checklist tells the operator how to read it off the host');
});

/* ------------------------------------- the installed 1.0.0 build, truthfully */

// The build installed on the host: the original pipeline commit, identified by
// digest. Both values are historical facts, so they are safe to pin here.
const LEGACY_COMMIT = '732a546560215dee8e1c6c51a601e2b2555bc8cc';
const LEGACY_SHA256 = '64e863255d3da8bef20b0bf29db49fcb0b268069234010475e63cfe76a0584b4';
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

test('the checklist describes the installed 1.0.0 build as it actually behaves', () => {
  const checklist = read('docs/HOST-AGENT-UPGRADE-CHECKLIST.md');
  // 1.0.0 already writes an Ed25519-signed state with STATE_FORMAT = 2. The old
  // claim that it kept a plain `{ format: 1, deployedSha }` mirror was wrong, and
  // a rollback plan built on it would restore the wrong set of files.
  assert.match(checklist, /STATE_FORMAT = 2/, 'the checklist states that the installed build signs a format-2 state');
  assert.match(checklist, new RegExp(LEGACY_SHA256), 'the installed build is named by its digest');
  assert.match(checklist, /732a546/, 'the installed build is named by the commit it came from');
  assert.doesNotMatch(
    checklist,
    /plain `\{ format: 1, deployedSha \}` mirror/,
    'the checklist no longer claims the old agent wrote a plain format-1 mirror',
  );
  // The environment field is the one part of the state that is genuinely new,
  // and its compatibility decides whether the chain survives the upgrade.
  assert.match(checklist, /absent on a state written before R11/, 'the compatibility rule is quoted from the code');
});

test('the checklist forbids --version until 2.0.0 is installed and its digest is verified', () => {
  const checklist = read('docs/HOST-AGENT-UPGRADE-CHECKLIST.md');
  assert.match(
    checklist,
    /Do not run `--version` against an agent that has not been identified/,
    'the operator is told the flag is unsafe on a 1.x build',
  );
  assert.match(checklist, /ignored/, 'the checklist says what a 1.x build does with the flag');
  assert.match(checklist, /sha256sum/, 'the checklist names the read-only identification command');
  assert.match(checklist, /MANIFEST_FORMAT/, 'the checklist names the second read-only signal');
});

test('the installed 1.0.0 build ignores --version, so the flag identifies nothing before the upgrade', (t) => {
  const blob = spawnSync('git', ['-C', root, 'show', `${LEGACY_COMMIT}:deploy/cpanel/agent/apply-release.mjs`], { encoding: 'utf8' });
  if (blob.status !== 0) {
    // Name the real cause: a container without git and a shallow clone both
    // stop this check, and reporting one as the other hides which it was.
    t.skip(
      blob.error?.code === 'ENOENT'
        ? 'git is not installed here, so the legacy artifact cannot be read back'
        : 'the legacy commit is not in this checkout (shallow clone)',
    );
    return;
  }
  assert.equal(sha256(blob.stdout), LEGACY_SHA256, 'the legacy artifact is the build the checklist names');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-legacy-agent-'));
  const program = path.join(dir, 'apply-release.mjs');
  fs.writeFileSync(program, blob.stdout);

  // Every root points at the throwaway directory, so the run stops at the
  // "does not look like the Xdars application root" guard — before it reads a
  // package, probes a URL, takes the lock or writes anything. That is the point:
  // the flag was ignored and this is a release run, not an identity query.
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('CMEC_')) env[key] = value;
  Object.assign(env, {
    CMEC_APP_ROOT: path.join(dir, 'not-an-app-root'),
    CMEC_STAGING_ROOT: path.join(dir, 'staging'),
    CMEC_AGENT_ROOT: path.join(dir, 'agent'),
  });

  const run = spawnSync(process.execPath, [program, '--version'], { encoding: 'utf8', env });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout, /manifestFormat/, 'the legacy build does not answer --version with the contract');
  assert.match(run.stderr, /does not look like the Xdars application root/);
  assert.equal(fs.existsSync(path.join(dir, 'agent')), false, 'nothing was created in the agent root');
});

test('a signed state written before the environment field is still a baseline', async () => {
  const agent = await loadAgent();
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const commit = 'a'.repeat(40);
  const payload = {
    sequence: 3,
    stateId: crypto.randomBytes(16).toString('hex'),
    issuedAt: new Date().toISOString(),
    agent: '/home/xdars/xdars-deploy-agent',
    // No `environment`: exactly what the installed 1.0.0 writes.
    deployedSha: commit,
    deployedAt: new Date().toISOString(),
    deployedSequence: 2,
    deployedRun: '1234/1',
    previousDeployedSha: null,
    previousDeployedSequence: 0,
    lastResult: 'applied',
    lastCommit: commit,
    lastRunId: '1-1',
    lastWorkflowRun: '1234/1',
  };

  const legacy = agent.verifySignedState(agent.signDeployedState(payload, privateKey), publicKey);
  assert.equal(legacy.ok, true, legacy.reason);
  assert.equal(legacy.baseline, commit, 'the chain continues from the 1.0.0 state instead of restarting');
  assert.equal(legacy.payload.environment, undefined);

  // The same document with an environment is accepted and carries it, which is
  // what lets 2.0.0 refuse another host's state without refusing a legacy one.
  const scoped = agent.verifySignedState(
    agent.signDeployedState({ ...payload, environment: 'production' }, privateKey),
    publicKey,
  );
  assert.equal(scoped.ok, true, scoped.reason);
  assert.equal(scoped.payload.environment, 'production');
});

/* --------------------------------------- upgrade and rollback documents */

// The build on `main`. Pinned here so the checklist cannot drift back to a
// superseded 2.1.0 digest: the document, the file and this constant are one fact.
const MAIN_AGENT_SHA256 = '02723bae89babdedeff39d5cab53503e0f15cd2211bef1de289c31b9433adb3b';

test('the checklist pins the digest of the agent on main, and it is this file', () => {
  const checklist = read('docs/HOST-AGENT-UPGRADE-CHECKLIST.md');
  assert.match(checklist, new RegExp(MAIN_AGENT_SHA256), 'the checklist names the digest of the current build');
  assert.match(checklist, /36c7749/, 'the checklist names the commit it came from');
  assert.equal(sha256(fs.readFileSync(AGENT)), MAIN_AGENT_SHA256, 'the pinned digest is the agent in this repository');
});

test('no rollback step tells the operator to run the restored legacy agent', () => {
  const checklist = read('docs/HOST-AGENT-UPGRADE-CHECKLIST.md');
  const start = checklist.indexOf('## 6. Rollback to the previous agent');
  assert.notEqual(start, -1, 'the rollback section exists');
  const rollback = checklist.slice(start, checklist.indexOf('## 7. Owner actions', start));

  // 1.0.0 ignores its arguments: `--dry-run` or `--version` on it is a full
  // release run, not a check. A rollback must never end that way.
  assert.doesNotMatch(rollback, /apply-release\.mjs[^\n]*--(?:dry-run|version)/, 'the rollback never executes the legacy build');
  assert.doesNotMatch(rollback, /Run the cron command once with/, 'the rollback does not smoke-test by running the agent');
  assert.match(rollback, /sha256sum/, 'the restored file is identified by its digest instead');
  assert.match(rollback, /MANIFEST_FORMAT/, 'and by the format constant');
  assert.match(rollback, /isolated environment/i, 'any behavioural test belongs in an isolated environment');
  assert.match(rollback, /Do \*\*not\*\* re-enable the cron job/i, 'cron stays off until the owner confirms');
});

test('the state key presence on the host is documented as unconfirmed, in every document', () => {
  for (const file of [
    'docs/HOST-AGENT-UPGRADE-CHECKLIST.md',
    'docs/FTPS-CRON-RELEASE.md',
    'docs/PRODUCTION-RELEASE-READINESS.md',
  ]) {
    const text = read(file);
    assert.match(text, /state-signing\.key/, `${file} names the state key`);
    assert.match(text, /(?:unconfirmed|has not been confirmed)/i, `${file} says its presence is unconfirmed`);
  }
});

test('the dry run is documented with the lock and the real empty-incoming result', () => {
  const checklist = read('docs/HOST-AGENT-UPGRADE-CHECKLIST.md');
  const ftps = read('docs/FTPS-CRON-RELEASE.md');
  for (const [file, text] of [['checklist', checklist], ['FTPS-CRON-RELEASE.md', ftps]]) {
    assert.match(text, /takes the lock/i, `${file} says a dry run takes the lock`);
    assert.match(text, /nothing at all|prints nothing/i, `${file} says an empty incoming directory is silent`);
  }
  // The refusal line belongs to a rejected package (exit 1), never to a clean run.
  assert.doesNotMatch(ftps, /reports\s*\n?\s*`"no production-eligible release is pending"`/);
});

/* ----------------------------------------------- release key identity */

test('a release key is identified by the keyId a package carries and the openssl fingerprint', async () => {
  const { describeKeyFile, colonHex } = await loadKeyTool();
  const agent = await loadAgent();
  const { publicKey, publicFile } = makeKeyPair();

  const described = describeKeyFile(publicFile);
  assert.equal(described.ok, true, JSON.stringify(described));
  assert.equal(described.type, 'ed25519');
  // The package's provenance names this exact keyId, so a mismatch between the
  // installed public key and the workflow's secret is visible before a publish.
  assert.equal(described.keyId, agent.keyIdOf(publicKey));

  const der = publicKey.export({ type: 'spki', format: 'der' });
  const digest = crypto.createHash('sha256').update(der).digest();
  assert.equal(described.keyId, digest.toString('hex'));
  assert.equal(described.fingerprintSha256, colonHex(digest));

  // The fingerprint is the one `openssl` prints for the same key, which is how
  // an operator compares the host file with the key on the trusted machine.
  const openssl = spawnSync('openssl', ['pkey', '-pubin', '-in', publicFile, '-outform', 'DER'], { encoding: 'buffer' });
  if (openssl.status === 0) {
    const printed = spawnSync('openssl', ['dgst', '-sha256', '-c'], { input: openssl.stdout, encoding: 'utf8' });
    const match = /=\s*([0-9a-f:]+)/.exec(printed.stdout || '');
    assert.ok(match, printed.stdout + printed.stderr);
    assert.equal(described.fingerprintSha256, match[1], 'the reported fingerprint is the openssl fingerprint');
  }
});

test('the key check refuses a private key, a non-Ed25519 key and a missing file', async () => {
  const { describeKeyFile, describePublicKey } = await loadKeyTool();
  const { privateFile, dir } = makeKeyPair();

  const privateKey = describeKeyFile(privateFile);
  assert.equal(privateKey.ok, false);
  assert.match(privateKey.error, /private key/, 'the private half is refused, not described');
  assert.equal(privateKey.keyId, undefined, 'nothing derived from a private key is printed');

  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaResult = describePublicKey(rsa.publicKey.export({ type: 'spki', format: 'pem' }));
  assert.equal(rsaResult.ok, false);
  assert.match(rsaResult.error, /Ed25519/);

  const missing = describeKeyFile(path.join(dir, 'not-there.pub'));
  assert.equal(missing.ok, false);
  assert.match(missing.error, /could not be read/);

  assert.equal(describePublicKey('').ok, false, 'an empty file is refused');
  assert.equal(describePublicKey('not a key at all').ok, false);
});

test('the key tool exits non-zero when it cannot vouch for the key', async () => {
  const { privateFile } = makeKeyPair();
  const refused = spawnSync(process.execPath, [KEY_TOOL, privateFile], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).ok, false);

  const absent = spawnSync(process.execPath, [KEY_TOOL], { encoding: 'utf8' });
  assert.equal(absent.status, 1, 'no argument is a usage error, not a silent success');
});

test('the agent refuses a private key installed as its release trust anchor', async () => {
  const agent = await loadAgent();
  const { privateFile, publicFile, dir } = makeKeyPair();

  // `crypto.createPublicKey` derives the public half of a private key, so without
  // this check a mistyped install would keep verifying packages while the signing
  // secret sat on the host.
  assert.throws(() => agent.loadReleasePublicKey(privateFile), /contains a private key/);
  assert.equal(agent.loadReleasePublicKey(publicFile).asymmetricKeyType, 'ed25519');
  assert.equal(agent.loadReleasePublicKey(path.join(dir, 'absent.pub')), null, 'a missing key is a warning, not a crash');
});

/* ------------------------------------------------ durable backup storage */

test('backup archives are declared on a durable volume outside the served tree', () => {
  const compose = read('compose.production.yaml');
  assert.match(compose, /BACKUP_DIR:\s*\/var\/lib\/xdars-backups/, 'the archive path is stated explicitly');
  assert.match(compose, /backup_archives:\/var\/lib\/xdars-backups/, 'the path is a mounted volume, not the container filesystem');
  assert.match(compose, /name:\s*xdars-backup-archives/, 'the volume has a stable name, so a recreate reuses it');

  // A named volume is what makes the archive survive `docker compose up
  // --force-recreate`; a bind mount of the source tree would tie backups to a
  // checkout that the next deploy replaces.
  assert.doesNotMatch(compose, /BACKUP_DIR:\s*\/(?:app|var\/www|home)/, 'archives never live inside the application tree');

  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /ENV BACKUP_DIR=\/var\/lib\/xdars-backups/);
  assert.match(dockerfile, /chmod 700 \/var\/lib\/xdars-backups/, 'the archive directory is owner-only');
  assert.doesNotMatch(dockerfile, /ENV BACKUP_DIR=\/app\//, 'archives are never inside the served application tree');
});

test('the key that makes archives readable is documented as host-only and separate', () => {
  const env = read('docs/ENVIRONMENT-VARIABLES.md');
  assert.match(env, /BACKUP_ENCRYPTION_KEY/);
  assert.match(env, /never logged|never written inside an archive/i);
  const rehearsal = read('docs/DISASTER-RECOVERY-REHEARSAL.md');
  assert.match(rehearsal, /BACKUP_ENCRYPTION_KEY/, 'the rehearsal says which key the archive needs');
  assert.match(rehearsal, /RTO/, 'the rehearsal records a recovery time');
});

/* ------------------------------------------------- the offline guarantee */

// Network clients a test must never load: each one can only be used to leave
// the sandbox. `node:http`/`node:https` are handled separately, because a test
// may run a server the agent probes — as long as it binds loopback and never
// acts as a client.
const NETWORK_MODULES = [
  'node:net',
  'node:tls',
  'node:http2',
  'node:dns',
  'node:dgram',
  'undici',
  'axios',
  'node-fetch',
  'got',
  'basic-ftp',
  'ssh2',
  'ftp',
];
const HTTP_MODULES = ['node:http', 'node:https'];

function listFiles(dir, extensions) {
  const found = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (extensions.some((extension) => entry.name.endsWith(extension))) found.push(absolute);
    }
  };
  walk(dir);
  return found;
}

test('no test loads a network client, so a suite run cannot dial a host', () => {
  const files = listFiles(path.join(root, 'tests'), ['.js']);
  assert.ok(files.length > 40, 'the suite was found');
  for (const file of files) {
    const name = path.relative(root, file);
    const text = fs.readFileSync(file, 'utf8');
    const specifiers = [...text.matchAll(/(?:require\(|from\s+|import\()\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
    for (const specifier of specifiers) {
      assert.equal(NETWORK_MODULES.includes(specifier), false, `${name} loads ${specifier}; a test may not open a network connection`);
    }
    // A local server is allowed (the release agent is probed over loopback), but
    // it must bind loopback and the file must never act as an HTTP client.
    if (specifiers.some((specifier) => HTTP_MODULES.includes(specifier))) {
      assert.match(text, /listen\(\s*0,\s*'127\.0\.0\.1'/, `${name} binds its server to loopback`);
      for (const call of ['http.request(', 'https.request(', 'http.get(', 'https.get(']) {
        assert.equal(text.includes(call), false, `${name} calls ${call}`);
      }
    }
  }
});

test('no backend test fetches an absolute URL or reads a deployment credential', () => {
  const files = listFiles(path.join(root, 'backend', 'src', 'test'), ['.ts']);
  assert.ok(files.length > 20, 'the backend suite was found');
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const name = path.relative(root, file);
    // Backend tests exercise the API through `fetch` against the loopback
    // server they start themselves; an absolute URL would leave the sandbox.
    assert.doesNotMatch(text, /fetch\(\s*['"`]https?:\/\//, `${name} fetches an absolute URL`);
    assert.doesNotMatch(text, /process\.env\.(?:FTP_|RELEASE_PROVENANCE_KEY)/, `${name} reads a deployment credential`);
    assert.doesNotMatch(text, /lftp|ftp:\/\/|sftp:\/\//, `${name} reaches for an FTP client`);
  }
});

test('every test job in CI runs without a secret', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.doesNotMatch(ci, /secrets\.[A-Za-z_]/, 'a test job never receives a repository secret');
  assert.doesNotMatch(ci, /FTP_(?:SERVER|USERNAME|PASSWORD|PORT)|RELEASE_PROVENANCE_KEY/);

  const backendPackage = JSON.parse(read('backend/package.json'));
  assert.match(backendPackage.scripts.test, /localhost:5432/, 'the default test database is loopback');
  assert.doesNotMatch(backendPackage.scripts.test, /@(?!localhost)[A-Za-z0-9.-]+:/, 'the default test database is never remote');
});

test('the production publish stays owner-dispatched and never runs on a push or a pull request', () => {
  const publish = read('.github/workflows/publish.yml');
  assert.match(publish, /^\s{2}workflow_dispatch:/m, 'the only trigger is an explicit dispatch');
  assert.doesNotMatch(publish, /^\s{2}(?:push|pull_request):/m, 'nothing publishes on its own');
  assert.match(publish, /github\.actor == github\.repository_owner/, 'only the owner may dispatch a publish');
});

/* ------------------------------------------ owner execution runbook */

// docs/HOST-AGENT-OWNER-EXECUTION.md is the runnable form of the checklist: one
// step at a time, each with what must be true before it, what a correct result
// looks like, when to stop and how to get back. These tests keep that shape and
// keep its order and its warnings from drifting.
const RUNBOOK = 'docs/HOST-AGENT-OWNER-EXECUTION.md';

/** Split the runbook into its `### Step N — …` blocks. */
function runbookSteps(text) {
  const blocks = [];
  const marks = [...text.matchAll(/^### Step (\d+) — .+$/gm)];
  for (let i = 0; i < marks.length; i += 1) {
    const start = marks[i].index;
    const end = i + 1 < marks.length ? marks[i + 1].index : text.length;
    blocks.push({ number: Number(marks[i][1]), title: marks[i][0], body: text.slice(start, end) });
  }
  return blocks;
}

test('the owner runbook states all four operator fields for every step', () => {
  const blocks = runbookSteps(read(RUNBOOK));
  assert.ok(blocks.length >= 9, `expected the full sequence, found ${blocks.length} steps`);
  for (const block of blocks) {
    for (const field of ['**Precondition**', '**Expected output**', '**Stop if**', '**Safe recovery**']) {
      assert.ok(block.body.includes(field), `${block.title} must state ${field}`);
    }
  }
});

// The canonical digest of the active build is the one the upgrade tool pins, not
// a copy kept in these documents, so an expected value cannot drift away from the
// build the operator actually installs. Both runbooks are checked: the failure
// this guards against is a document quoting a superseded build as the expected
// result, which is exactly how a stale 2.0.0 value survived in the runbook.
let upgradeToolPromise;
const loadUpgradeTool = () =>
  (upgradeToolPromise ??= import(pathToFileURL(path.join(root, 'tools/upgrade-host-agent.mjs')).href));

test('every digest an operator compares on the host is the full, canonical 2.1.0 value', async () => {
  const tool = await loadUpgradeTool();
  const canonical = tool.AGENT_2_1_0_SHA256;
  assert.match(canonical, /^[0-9a-f]{64}$/, 'the upgrade tool pins a whole digest, never an abbreviation');
  assert.equal(tool.AGENT_2_1_0_VERSION, '2.1.0');
  assert.equal(canonical, sha256(fs.readFileSync(AGENT)), 'the pinned 2.1.0 digest is the agent in this repository');

  // Every build these documents may legitimately name.
  const known = new Set([LEGACY_SHA256, tool.AGENT_1_0_0_SHA256, tool.AGENT_2_0_0_SHA256, canonical]);

  for (const file of ['docs/HOST-AGENT-UPGRADE-CHECKLIST.md', RUNBOOK]) {
    const text = read(file);
    for (const digest of text.match(/\b[0-9a-f]{64}\b/g) ?? []) {
      assert.ok(known.has(digest), `${file} names a known build, not the digest ${digest}`);
    }
    // A digest the operator compares against the host must be whole: an
    // abbreviated one matches nothing, so it can neither pass nor stop a step.
    for (const row of text.split('\n').filter((line) => line.includes('**Expected output**'))) {
      assert.doesNotMatch(
        row,
        /\b[0-9a-f]{8,63}…[0-9a-f]{4,64}\b/,
        `${file}: an expected digest is written in full`,
      );
    }
  }

  // The rows that state what the upgraded host must print name the active build,
  // and no longer quote the 2.0.0 build as the value to expect.
  const lines = read(RUNBOOK).split('\n');
  for (const marker of [
    'After step 6 the same command must print',
    'The agent digest is still',
    '`installed.sha256` =',
    'for `main` (agent `2.1.0`)',
  ]) {
    const row = lines.find((line) => line.includes(marker));
    assert.ok(row, `the runbook states what the host prints: ${marker}`);
    assert.ok(row.includes(canonical), `${marker} names the canonical 2.1.0 digest`);
    if (marker !== 'for `main` (agent `2.1.0`)') {
      // The step 6 row keeps the 2.0.0 digest on purpose, as the older build it
      // replaces; the others must state the installed value and nothing older.
      assert.ok(!row.includes(tool.AGENT_2_0_0_SHA256), `${marker} no longer quotes the 2.0.0 digest as the expected value`);
    }
  }
});

test('the runbook installs 2.0.0 before it asks it anything, and preflight before the dry run', () => {
  const blocks = runbookSteps(read(RUNBOOK));
  const find = (needle) => {
    const block = blocks.find((candidate) => candidate.title.includes(needle));
    assert.ok(block, `the runbook has a step for ${needle}`);
    return block;
  };
  const install = find('Install agent');
  const version = find('--version');
  const preflight = find('preflight');
  const dryRun = find('Dry run');
  assert.ok(install.number < version.number, 'the install precedes --version');
  assert.ok(version.number < preflight.number, '--version precedes --preflight');
  assert.ok(preflight.number < dryRun.number, '--preflight precedes --dry-run');

  // The order cannot move: on 1.0.0 these flags are unknown, and an unknown flag
  // falls through into a release run.
  assert.match(version.body, /Never run this flag on a build whose digest is unknown or `1\.0\.0`/i);
  assert.match(preflight.body, /never run this flag before it/i);
});

test('the runbook states the 1.0.0 hazards and pins the digest of this repository', () => {
  const text = read(RUNBOOK);
  assert.match(text, /ignores? (?:its )?arguments|arguments are ignored/i);
  assert.match(text, /fall(?:s)? through into `main\(\)`/i);
  assert.match(text, /unsupported manifest format 2/);
  assert.match(text, /blocked, not unsafe/i);
  assert.match(text, /Every rollback check is static/i);

  assert.ok(text.includes(sha256(fs.readFileSync(AGENT))), 'the runbook names the 2.0.0 digest');
  assert.ok(text.includes(LEGACY_SHA256), 'and the digest of the installed 1.0.0 build');
});

test('the runbook names the gates and never invites the operator to skip one', () => {
  const text = read(RUNBOOK);
  for (const gate of ['confirm_production_deploy', 'migration_preapproved', 'expected_commit_sha']) {
    assert.ok(text.includes(gate), `the runbook names ${gate}`);
  }
  assert.match(text, /no gate is\s+bypassed/i);
  assert.match(text, /High Risk once/i, 'the first publish is documented as High Risk by design');
  for (const forbidden of [/skip the gate/i, /disable the risk/i, /--no-verify/, /bypass the (?:risk|gate)/i]) {
    assert.doesNotMatch(text, forbidden, `the runbook must not suggest ${forbidden}`);
  }
});

test('the runbook is reachable from the two documents an operator starts from', () => {
  for (const file of ['docs/HOST-AGENT-UPGRADE-CHECKLIST.md', 'docs/PRODUCTION-RELEASE-READINESS.md']) {
    assert.ok(read(file).includes('HOST-AGENT-OWNER-EXECUTION.md'), `${file} links the execution runbook`);
  }
});

test('the cron command states CMEC_HEALTH_BASE_URL, which the agent has no default for', async () => {
  const ftps = read('docs/FTPS-CRON-RELEASE.md');
  const command = ftps.split('\n').find((line) => line.includes('| Command |'));
  assert.ok(command, 'the cron command row exists');
  assert.match(command, /CMEC_ENV=production/);
  assert.match(command, /CMEC_HEALTH_BASE_URL=https:\/\/exam\.xdars\.ir\/api\/v1/);

  // The env table must not advertise a default the agent does not have.
  assert.match(ftps, /\| `CMEC_HEALTH_BASE_URL` \| \*\*no default — required\*\* \|/);
  assert.doesNotMatch(ftps, /\| `CMEC_HEALTH_BASE_URL` \| `https:\/\/exam\.xdars\.ir\/api\/v1` \|/);

  const dryRun = ftps.split('\n').find((line) => line.includes('apply-release.mjs --dry-run'));
  assert.ok(dryRun, 'the dry-run example exists');
  assert.match(dryRun, /CMEC_HEALTH_BASE_URL=/, 'the smoke test uses the same prefix as cron');

  // The documents match the code: an unset health URL is a blocking preflight problem.
  const agent = await loadAgent();
  const report = agent.preflightReport({
    appRoot: root,
    stagingRoot: path.join(root, '..', 'staging-never-created'),
    agentRoot: path.join(root, '..', 'agent-never-created'),
    environment: 'production',
    healthBaseUrl: '',
  });
  assert.equal(report.checks.find((check) => check.id === 'health-url').ok, false);
  assert.ok(report.problems.some((problem) => problem.startsWith('health-url:')));
});

test('every agent command in the runbook uses the host Node.js 24 binary', () => {
  const ftps = read('docs/FTPS-CRON-RELEASE.md');
  const binary = '/opt/alt/alt-nodejs24/root/usr/bin/node';

  // The cron entry, the staging host, the dry run, --diagnose and --preflight.
  const commands = ftps.match(/apply-release\.mjs\s+(?:--|>>)/g) || [];
  const binaries = ftps.match(/\/opt\/alt\/alt-nodejs24\/root\/usr\/bin\/node/g) || [];
  assert.ok(commands.length >= 5, 'the runbook still carries every agent command');
  assert.ok(binaries.length >= commands.length, `each agent command names ${binary}`);

  // The application's virtualenv binary is not the one the agent runs under.
  assert.doesNotMatch(ftps, /nodevenv\/[^\s`]*\/bin\/node/, 'the runbook must not name a nodevenv binary');
  assert.doesNotMatch(ftps, /ls \/home\/xdars\/nodevenv/, 'the runbook does not send the operator to the virtualenv');
});

test('the runbook states the trailing-slash cause as reproduced, not observed on the host', () => {
  const ftps = read('docs/FTPS-CRON-RELEASE.md');
  assert.match(ftps, /not established/i, 'the runbook says the failed run is not established');
  assert.match(ftps, /reproduces that double-slash 404/, 'the double slash is described as reproduced');
  assert.match(ftps, /has not been read/i, 'the host cron line and the run log are named as unread');
  // The failed run reported no probe URL, so nothing may claim the URL was the cause.
  assert.doesNotMatch(ftps, /The probe URL was\./);
  assert.doesNotMatch(ftps, /The probe URL was the failure/i);
});
