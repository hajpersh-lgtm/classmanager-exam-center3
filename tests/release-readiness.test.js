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
// superseded 2.2.0 digest: the document, the file and this constant are one fact.
const MAIN_AGENT_SHA256 = 'edfadf14cb12fd27179fa4283f4fc8337b4bca68d565105aa0ce9dfd96aa22b7';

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

/* ------------------------------------------- the CI secret invariant */

/*
 * `ci.yml` needs exactly two repository secrets, and only to authenticate
 * public Docker Hub pulls: GitHub creates a job's service containers before any
 * step runs, so only `services.<id>.credentials` can log in a `postgres:16`
 * pull, and the image job logs in with `docker/login-action` before it pulls
 * the Dockerfile's base images. Every other secret in this repository — FTP
 * access to the host, the release provenance key — belongs to a deployment and
 * must never enter a test job.
 *
 * An earlier form of this check forbade the string `secrets.` anywhere in the
 * file, which could not tell a pull credential from a deployment one. What
 * follows reads the workflow as a document and states, per reference, where it
 * is allowed to sit; the tests after it feed the audit the workflows that must
 * still be refused.
 *
 * The authentication itself is a separate change, so the shape below is
 * enforced when a pull credential is present rather than demanded: on a branch
 * where CI holds no secret the workflow is valid as it is, and the moment one
 * of the two names appears, the whole shape has to be right.
 */

// No YAML library is a dependency of this repository (root package.json has
// only terser, the backend has the Nest stack) and a test may not add one, so
// this reads the subset a GitHub Actions workflow is written in: block mappings
// and sequences, flow sequences of scalars, quoted scalars, comments, and the
// `|`/`>` block scalars a `run:` script needs. Anything outside that subset
// throws, so a workflow this reader cannot follow fails the suite loudly
// instead of being asserted about blindly.
function parseWorkflowYaml(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let index = 0;

  const fail = (message, lineNumber) => {
    throw new Error(`workflow YAML, line ${lineNumber}: ${message}`);
  };

  /** Drop a trailing `# comment` that is not inside quotes. */
  const stripComment = (line) => {
    let quote = null;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        return line.slice(0, i).trimEnd();
      }
    }
    return line;
  };

  const peek = () => {
    for (let i = index; i < lines.length; i += 1) {
      const raw = lines[i];
      if (raw.trim() === '' || raw.trim().startsWith('#')) continue;
      return {
        index: i,
        indent: raw.length - raw.trimStart().length,
        text: stripComment(raw.trim()),
        lineNumber: i + 1,
      };
    }
    return null;
  };

  const next = () => {
    const line = peek();
    if (line) index = line.index + 1;
    return line;
  };

  const unread = (line) => {
    index = line.index;
  };

  const unquote = (value, lineNumber) => {
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1).replace(/\\(["\\])/g, '$1');
    if (value.startsWith("'") || value.startsWith('"')) fail('an unterminated quoted value', lineNumber);
    return value;
  };

  /** `key: value` → `{ key, rest }`, or null when the text is a plain scalar. */
  const splitKey = (text, lineNumber) => {
    let quote = null;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === ':' && (i === text.length - 1 || text[i + 1] === ' ')) {
        const key = unquote(text.slice(0, i).trim(), lineNumber);
        if (key === '') return null;
        return { key, rest: text.slice(i + 1).trim() };
      }
    }
    return null;
  };

  const parseFlowSequence = (rest, lineNumber) => {
    if (!rest.endsWith(']')) fail('a flow sequence must close on the same line', lineNumber);
    const inner = rest.slice(1, -1).trim();
    if (inner === '') return [];
    const items = [];
    let current = '';
    let quote = null;
    for (const ch of inner) {
      if (quote) {
        current += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === ',') {
        items.push(unquote(current.trim(), lineNumber));
        current = '';
        continue;
      }
      current += ch;
    }
    if (quote) fail('an unterminated quoted value in a flow sequence', lineNumber);
    if (current.trim() !== '') items.push(unquote(current.trim(), lineNumber));
    return items;
  };

  const readBlockScalar = (parentIndent, indicator, lineNumber) => {
    const collected = [];
    let blockIndent = null;
    while (index < lines.length) {
      const raw = lines[index];
      if (raw.trim() === '') {
        collected.push('');
        index += 1;
        continue;
      }
      const indent = raw.length - raw.trimStart().length;
      if (indent <= parentIndent) break;
      if (blockIndent === null) blockIndent = indent;
      if (indent < blockIndent) fail('a block scalar line is indented less than its first line', index + 1);
      collected.push(raw.slice(blockIndent));
      index += 1;
    }
    while (collected.length > 0 && collected[collected.length - 1] === '') collected.pop();
    return indicator.startsWith('>') ? collected.join(' ') : collected.join('\n');
  };

  const parseValue = (rest, parentIndent, lineNumber) => {
    if (rest === '') {
      const line = peek();
      if (!line || line.indent <= parentIndent) return null;
      index = line.index;
      return parseNode(next());
    }
    if (/^[|>][+-]?\d*$/.test(rest)) return readBlockScalar(parentIndent, rest, lineNumber);
    if (rest.startsWith('[')) return parseFlowSequence(rest, lineNumber);
    if (rest.startsWith('{')) fail('flow mappings are not supported by this reader', lineNumber);
    if (/^[&*!]/.test(rest)) fail('anchors, aliases and tags are not supported by this reader', lineNumber);
    if (rest === '~' || rest === 'null') return null;
    return unquote(rest, lineNumber);
  };

  const parseMapping = (first) => {
    const indent = first.indent;
    const result = {};
    for (let line = first; line; line = next()) {
      if (line.indent < indent) {
        unread(line);
        break;
      }
      if (line.indent > indent) fail(`unexpected indentation (expected ${indent})`, line.lineNumber);
      if (line.text === '-' || line.text.startsWith('- ')) fail('a sequence item inside a mapping', line.lineNumber);
      const entry = splitKey(line.text, line.lineNumber);
      if (!entry) fail(`expected "key: value", found ${JSON.stringify(line.text)}`, line.lineNumber);
      if (Object.prototype.hasOwnProperty.call(result, entry.key)) fail(`duplicate key ${entry.key}`, line.lineNumber);
      result[entry.key] = parseValue(entry.rest, indent, line.lineNumber);
    }
    return result;
  };

  const parseSequence = (first) => {
    const indent = first.indent;
    const result = [];
    for (let line = first; line; line = next()) {
      if (line.indent < indent) {
        unread(line);
        break;
      }
      if (line.indent > indent) fail(`unexpected indentation in a sequence (expected ${indent})`, line.lineNumber);
      if (!(line.text === '-' || line.text.startsWith('- '))) {
        unread(line);
        break;
      }
      const afterDash = line.text.slice(1);
      const rest = afterDash.trim();
      if (rest === '') {
        result.push(parseValue('', indent, line.lineNumber));
        continue;
      }
      const entry = splitKey(rest, line.lineNumber);
      if (!entry) {
        result.push(parseValue(rest, indent, line.lineNumber));
        continue;
      }
      // `- key: value` opens a mapping whose keys align with `key`, not with the dash.
      const itemIndent = indent + 1 + (afterDash.length - afterDash.trimStart().length);
      const item = {};
      item[entry.key] = parseValue(entry.rest, itemIndent, line.lineNumber);
      for (let sibling = next(); sibling; sibling = next()) {
        if (sibling.indent < itemIndent) {
          unread(sibling);
          break;
        }
        if (sibling.indent > itemIndent) fail('unexpected indentation in a sequence item', sibling.lineNumber);
        const more = splitKey(sibling.text, sibling.lineNumber);
        if (!more) fail(`expected "key: value", found ${JSON.stringify(sibling.text)}`, sibling.lineNumber);
        if (Object.prototype.hasOwnProperty.call(item, more.key)) fail(`duplicate key ${more.key}`, sibling.lineNumber);
        item[more.key] = parseValue(more.rest, itemIndent, sibling.lineNumber);
      }
      result.push(item);
    }
    return result;
  };

  const parseNode = (first) =>
    first.text === '-' || first.text.startsWith('- ') ? parseSequence(first) : parseMapping(first);

  const first = next();
  if (!first) return {};
  const document = parseNode(first);
  const trailing = next();
  if (trailing) fail('unexpected content after the document', trailing.lineNumber);
  return document;
}

/** The only secrets CI may hold, and only to pull public images. */
const PULL_SECRETS = new Set(['DOCKERHUB_USERNAME', 'DOCKERHUB_TOKEN']);
/** Names that belong to a deployment or a release, never to CI. */
const DEPLOYMENT_CREDENTIAL = /\b(?:FTP_SERVER|FTP_USERNAME|FTP_PASSWORD|FTP_PORT|RELEASE_PROVENANCE_KEY)\b/;
const SECRET_REFERENCE = /\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)/g;
const mentionsSecret = (value) => /\bsecrets\./.test(value);
const isLoginStep = (step) => typeof step?.uses === 'string' && step.uses.startsWith('docker/login-action@');
const isBuildStep = (step) => typeof step?.run === 'string' && /\bdocker\s+build\b/.test(step.run);

/** Every (path, key, value) in a parsed workflow, in document order. */
function forEachNode(node, visit, at = []) {
  if (Array.isArray(node)) {
    node.forEach((item, i) => forEachNode(item, visit, [...at, i]));
    return;
  }
  if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      visit([...at, key], key, value);
      forEachNode(value, visit, [...at, key]);
    }
  }
}

/*
 * Where a pull credential is allowed to sit. The two service containers are the
 * only place a `postgres` image can log in, because GitHub starts them before
 * any step runs. The image job logs in with `docker/login-action` before it
 * builds, and that step's fork guard reads the username from the job's env
 * because the `secrets` context is not available in a step `if` — so the
 * username alone, never the token, may sit there.
 */
function auditCiSecrets(workflow) {
  const violations = [];
  const note = (message) => violations.push(message);
  const at = (path) => path.join('.');
  const jobs = workflow.jobs ?? {};

  // Every secret reference in the document, with the path it sits at. A
  // reference written in a comment is not in this list, which is the point:
  // what counts is the document, not the text around it.
  const usages = [];
  forEachNode(workflow, (path, key, value) => {
    if (DEPLOYMENT_CREDENTIAL.test(key)) note(`a deployment credential (${key}) is named at ${at(path)}`);
    if (typeof value !== 'string') return;
    if (DEPLOYMENT_CREDENTIAL.test(value)) note(`a deployment credential is named at ${at(path)}`);
    for (const match of value.matchAll(SECRET_REFERENCE)) {
      usages.push({ path, key, name: match[1], value });
    }
  });

  // 1. Does this workflow authenticate its pulls at all? CI on `main` holds no
  // secret, and the authentication is a change of its own, so the shape below is
  // demanded only once a pull credential (or a login step) is present. A check
  // that required the credential would fail every branch until that change
  // landed, and a check that ignored it would let the shape drift afterwards.
  const dockerSteps = Array.isArray(jobs.docker?.steps) ? jobs.docker.steps : [];
  const loginIndexes = dockerSteps.map((step, i) => (isLoginStep(step) ? i : -1)).filter((i) => i >= 0);
  const buildIndex = dockerSteps.findIndex(isBuildStep);
  const loginIndex = loginIndexes[0];
  const login = loginIndex === undefined ? null : dockerSteps[loginIndex];
  const guarded = typeof login?.if === 'string' && /env\.DOCKERHUB_USERNAME/.test(login.if);
  const authenticates = usages.length > 0 || loginIndexes.length > 0;

  const credentialSlots = [
    ['jobs.cpanel.services.postgres.credentials.username', 'DOCKERHUB_USERNAME'],
    ['jobs.cpanel.services.postgres.credentials.password', 'DOCKERHUB_TOKEN'],
    ['jobs.backend.services.postgres.credentials.username', 'DOCKERHUB_USERNAME'],
    ['jobs.backend.services.postgres.credentials.password', 'DOCKERHUB_TOKEN'],
  ];
  const allowedPaths = new Set(credentialSlots.map(([path]) => path));

  if (authenticates) {
    // 1a. Both service containers authenticate their pull, with the right half
    // of the credential in each field.
    for (const [path, secret] of credentialSlots) {
      const usage = usages.find((candidate) => at(candidate.path) === path);
      if (!usage) {
        note(`${path} is missing: this service would pull Docker Hub anonymously`);
        continue;
      }
      if (usage.name !== secret) note(`${path} references secrets.${usage.name} instead of secrets.${secret}`);
      const expected = '$' + `{{ secrets.${secret} }}`;
      if (usage.value.trim() !== expected) note(`${path} must be exactly ${expected}`);
    }

    // 1b. The image job logs in before it builds, and the login is skipped when
    // a fork has no secrets rather than failing the build.
    if (loginIndexes.length !== 1) note(`the docker job must log in exactly once, and logs in ${loginIndexes.length} time(s)`);
    if (buildIndex < 0) note('the docker job has no docker build step');
    if (loginIndex !== undefined && buildIndex >= 0 && loginIndex > buildIndex) {
      note('the Docker Hub login must run before docker build, or the build pulls anonymously');
    }
    if (login && !guarded) {
      note('the login step must be skipped when a fork has no secrets: its if must read env.DOCKERHUB_USERNAME');
    }
    if (login) {
      allowedPaths.add(`jobs.docker.steps.${loginIndex}.with.username`);
      allowedPaths.add(`jobs.docker.steps.${loginIndex}.with.password`);
      if (login.with?.username !== '${{ secrets.DOCKERHUB_USERNAME }}') {
        note('the login step must read secrets.DOCKERHUB_USERNAME as its username');
      }
      if (login.with?.password !== '${{ secrets.DOCKERHUB_TOKEN }}') {
        note('the login step must read secrets.DOCKERHUB_TOKEN as its password');
      }
    }
    const guardPath = 'jobs.docker.env.DOCKERHUB_USERNAME';
    if (guarded && jobs.docker?.env?.DOCKERHUB_USERNAME !== undefined) allowedPaths.add(guardPath);
  }

  // 3. A job that runs a suite hands no secret to the process that runs it: the
  // only references it may hold are the service-container pull credentials,
  // which the runner's Docker daemon consumes before the job starts. The job
  // names are read off the workflow, so a renamed job stays covered.
  const testJobs = Object.entries(jobs)
    .filter(
      ([, job]) =>
        Array.isArray(job?.steps) &&
        job.steps.some(
          (step) =>
            typeof step?.run === 'string' && /\bnode --test\b|\bnpm (?:ci|test)\b|\bnpm run test(?::[\w-]+)?\b/.test(step.run)
        ),
    )
    .map(([name]) => name);
  for (const usage of usages) {
    if (usage.path[0] !== 'jobs' || !testJobs.includes(usage.path[1])) continue;
    if (allowedPaths.has(at(usage.path))) continue;
    note(`${usage.path[1]} is a test job and may not reference secrets.${usage.name} (at ${at(usage.path)})`);
  }

  // 4. Every other reference: the name must be a pull credential, and the path
  // one of the places above. This is what catches a secret in a top-level env,
  // in a step's `with:`, in a `strategy:` or anywhere else the reader can see.
  for (const usage of usages) {
    if (!PULL_SECRETS.has(usage.name)) {
      note(`${at(usage.path)} uses secrets.${usage.name}, which is not a Docker Hub pull credential`);
      continue;
    }
    if (!allowedPaths.has(at(usage.path))) {
      note(`${at(usage.path)} carries secrets.${usage.name} outside the three places a pull credential may sit`);
    }
  }

  // 5. Nothing hands a secret to a shell: no `env` block and no `run` script may
  // carry one, and no command may name a Docker Hub secret to print it. That
  // covers `echo`, `printf`, `printenv`, `set -x` and a debug step alike.
  for (const [jobName, job] of Object.entries(jobs)) {
    for (const [key, value] of Object.entries(job?.env ?? {})) {
      if (typeof value === 'string' && mentionsSecret(value) && !allowedPaths.has(`jobs.${jobName}.env.${key}`)) {
        note(`jobs.${jobName}.env.${key} hands a secret to every step of the job`);
      }
    }
    for (const [serviceName, service] of Object.entries(job?.services ?? {})) {
      for (const [key, value] of Object.entries(service?.env ?? {})) {
        if (typeof value === 'string' && mentionsSecret(value)) {
          note(`jobs.${jobName}.services.${serviceName}.env.${key} carries a secret; a service container takes one only as a pull credential`);
        }
      }
    }
    (job?.steps ?? []).forEach((step, i) => {
      const where = `jobs.${jobName}.steps.${i}`;
      if (typeof step?.run === 'string') {
        if (mentionsSecret(step.run)) note(`${where} passes a secret into a shell command`);
        if (/\bDOCKERHUB_(?:USERNAME|TOKEN)\b/.test(step.run)) note(`${where} names a Docker Hub secret inside a shell command`);
      }
      for (const [key, value] of Object.entries(step?.env ?? {})) {
        if (typeof value === 'string' && mentionsSecret(value)) note(`${where}.env.${key} hands a secret to a shell command`);
      }
    });
  }

  return { violations, usages, testJobs };
}

/*
 * The shape the Docker Hub authentication change must have, applied to a copy of
 * a workflow: the two service-container credentials, the login step before the
 * build with its fork guard, and the username in the job env that guard reads.
 * It is idempotent, so it keeps working once that change lands on `main`.
 */
function withDockerHubAuth(workflow) {
  const authenticated = structuredClone(workflow);
  for (const job of ['cpanel', 'backend']) {
    const service = authenticated.jobs?.[job]?.services?.postgres;
    if (service && !service.credentials) {
      service.credentials = {
        username: '${{ secrets.DOCKERHUB_USERNAME }}',
        password: '${{ secrets.DOCKERHUB_TOKEN }}',
      };
    }
  }
  const steps = authenticated.jobs?.docker?.steps;
  if (Array.isArray(steps) && !steps.some(isLoginStep)) {
    const buildIndex = steps.findIndex(isBuildStep);
    steps.splice(buildIndex < 0 ? steps.length : buildIndex, 0, {
      name: 'Authenticate Docker Hub pulls',
      if: "env.DOCKERHUB_USERNAME != ''",
      uses: 'docker/login-action@v3',
      with: {
        username: '${{ secrets.DOCKERHUB_USERNAME }}',
        password: '${{ secrets.DOCKERHUB_TOKEN }}',
      },
    });
    authenticated.jobs.docker.env = {
      ...(authenticated.jobs.docker.env ?? {}),
      DOCKERHUB_USERNAME: '${{ secrets.DOCKERHUB_USERNAME }}',
    };
  }
  return authenticated;
}

const ciWorkflow = () => parseWorkflowYaml(read('.github/workflows/ci.yml'));
const mutateCi = () => withDockerHubAuth(ciWorkflow());
const violationsOf = (workflow) => auditCiSecrets(workflow).violations;
const loginIndexOf = (workflow) => workflow.jobs.docker.steps.findIndex(isLoginStep);
const buildIndexOf = (workflow) => workflow.jobs.docker.steps.findIndex(isBuildStep);

test('the workflow reader sees the document the workflow actually is', () => {
  const workflow = ciWorkflow();
  assert.equal(workflow.name, 'CI');
  assert.deepEqual(workflow.on.push.branches, ['main']);
  assert.deepEqual(workflow.jobs.docker.needs, ['frontend', 'backend']);
  assert.equal(workflow.jobs.cpanel.services.postgres.image, 'postgres:16');
  assert.deepEqual(workflow.jobs.backend.strategy.matrix.postgres, ['16', '18']);
  // Actions are pinned to a full commit SHA: a tag is mutable, so `@v4` would
  // let a moved tag change what runs in CI without any commit here.
  assert.match(workflow.jobs.cpanel.steps[0].uses, /^actions\/checkout@[0-9a-f]{40}$/);
  // A block scalar keeps its lines; a folded one folds them.
  const assertStep = workflow.jobs.cpanel.steps.find((step) => step.name === 'Assert the release tree');
  assert.match(assertStep.run, /^set -eu\ntest -f public\/index\.html\n/, 'a `|` scalar keeps its lines');
  assert.match(assertStep.run, /\n {2}test -f "src\/core\/\$module\.js"\n/, 'and the indentation inside it');
  assert.match(workflow.jobs.cpanel.services.postgres.options, /pg_isready/, 'a `>` scalar is folded into one value');
  // `- 5432:5432` is a scalar, not a mapping: the colon is not followed by a space.
  assert.deepEqual(workflow.jobs.cpanel.services.postgres.ports, ['5432:5432']);
});

test('only the two Docker Hub pull credentials may be used in CI, and only where a pull needs them', () => {
  const workflow = ciWorkflow();
  const { violations, usages, testJobs } = auditCiSecrets(workflow);
  assert.deepEqual(violations, [], 'the CI workflow must satisfy the secret invariant');
  assert.deepEqual(
    testJobs.sort(),
    ['backend', 'cpanel', 'e2e', 'frontend', 'loadtest'],
    'the invariant covers every job that runs a suite',
  );

  // The workflow as it stands holds no secret at all; whatever it does hold must
  // be one of the two pull credentials, which is the only exception it can earn.
  for (const usage of usages) {
    assert.ok(PULL_SECRETS.has(usage.name), `${usage.path.join('.')} uses a secret that is not a pull credential`);
  }

  // The positive case for both allowed names: the documented authentication
  // shape is accepted, in both services and in the login step before the build.
  const authenticated = withDockerHubAuth(workflow);
  const authAudit = auditCiSecrets(authenticated);
  assert.deepEqual(authAudit.violations, [], 'the documented pull-authentication shape must be accepted');
  for (const job of ['cpanel', 'backend']) {
    const credentials = authenticated.jobs[job].services.postgres.credentials;
    assert.equal(credentials.username, '${{ secrets.DOCKERHUB_USERNAME }}', `${job} logs in the pull with the username`);
    assert.equal(credentials.password, '${{ secrets.DOCKERHUB_TOKEN }}', `${job} logs in the pull with the token`);
  }
  assert.deepEqual(
    [...new Set(authAudit.usages.map((usage) => usage.name))].sort(),
    ['DOCKERHUB_TOKEN', 'DOCKERHUB_USERNAME'],
    'the only secrets in CI are the two pull credentials',
  );
  assert.ok(loginIndexOf(authenticated) < buildIndexOf(authenticated), 'the login runs before the build');

  const backendPackage = JSON.parse(read('backend/package.json'));
  assert.match(backendPackage.scripts.test, /localhost:5432/, 'the default test database is loopback');
  assert.doesNotMatch(backendPackage.scripts.test, /@(?!localhost)[A-Za-z0-9.-]+:/, 'the default test database is never remote');
});

test('a deployment credential in CI is still refused', () => {
  const provenance = mutateCi();
  provenance.jobs.frontend.env = { RELEASE_PROVENANCE_KEY: '${{ secrets.RELEASE_PROVENANCE_KEY }}' };
  const provenanceViolations = violationsOf(provenance).join('\n');
  assert.match(provenanceViolations, /RELEASE_PROVENANCE_KEY/, 'the release key is named as the offending credential');
  assert.match(provenanceViolations, /frontend is a test job/, 'a test job is named as the reason it may not be there');

  const ftp = mutateCi();
  ftp.jobs.backend.env.FTP_PASSWORD = '${{ secrets.FTP_PASSWORD }}';
  assert.match(violationsOf(ftp).join('\n'), /FTP_PASSWORD/, 'the FTP password is refused in a test job');

  // A host credential does not become acceptable by being written as a literal.
  const literal = mutateCi();
  literal.jobs.cpanel.env.FTP_SERVER = 'ftp.example.invalid';
  assert.match(violationsOf(literal).join('\n'), /deployment credential \(FTP_SERVER\)/, 'a literal host credential is refused too');
});

test('an unknown secret is refused even in a place a pull credential may sit', () => {
  const workflow = mutateCi();
  workflow.jobs.docker.steps[loginIndexOf(workflow)].with.token = '${{ secrets.GITHUB_RELEASE_TOKEN }}';
  const violations = violationsOf(workflow).join('\n');
  assert.match(violations, /GITHUB_RELEASE_TOKEN/, 'the unknown name is reported');
  assert.match(violations, /not a Docker Hub pull credential/, 'and the reason is the name, not the location');
});

test('the token may not sit in a job env, where every step would inherit it', () => {
  const testJob = mutateCi();
  testJob.jobs.backend.env.DOCKERHUB_TOKEN = '${{ secrets.DOCKERHUB_TOKEN }}';
  const testJobViolations = violationsOf(testJob).join('\n');
  assert.match(testJobViolations, /backend is a test job/, 'a test job may not inherit the token');
  assert.match(testJobViolations, /hands a secret to every step of the job/, 'nor may any job env carry it');

  // The username alone is the one env entry allowed, and only for the fork guard.
  const dockerJob = mutateCi();
  dockerJob.jobs.docker.env.DOCKERHUB_TOKEN = '${{ secrets.DOCKERHUB_TOKEN }}';
  assert.match(
    violationsOf(dockerJob).join('\n'),
    /jobs\.docker\.env\.DOCKERHUB_TOKEN hands a secret to every step of the job/,
    'the image job may not export the token',
  );

  const unguarded = mutateCi();
  delete unguarded.jobs.docker.steps[loginIndexOf(unguarded)].if;
  const unguardedViolations = violationsOf(unguarded).join('\n');
  assert.match(unguardedViolations, /must be skipped when a fork has no secrets/, 'the fork guard is required');
  assert.match(
    unguardedViolations,
    /jobs\.docker\.env\.DOCKERHUB_USERNAME carries secrets\.DOCKERHUB_USERNAME outside/,
    'without the guard, the env username has no justification',
  );
});

test('a pull credential in an unrelated step is refused, and nothing may print one', () => {
  const stepEnv = mutateCi();
  stepEnv.jobs.docker.steps.push({ name: 'Print the login', run: 'echo hello', env: { TOKEN: '${{ secrets.DOCKERHUB_TOKEN }}' } });
  assert.match(
    violationsOf(stepEnv).join('\n'),
    /jobs\.docker\.steps\.\d+\.env\.TOKEN hands a secret to a shell command/,
    'a step env may not carry the token',
  );

  const printed = mutateCi();
  printed.jobs.docker.steps.push({ name: 'Debug', run: 'echo "$DOCKERHUB_TOKEN"' });
  assert.match(
    violationsOf(printed).join('\n'),
    /names a Docker Hub secret inside a shell command/,
    'a command may not name the token, so it cannot print it',
  );

  const interpolated = mutateCi();
  interpolated.jobs.docker.steps.push({ name: 'Debug', run: 'set -x; echo ${{ secrets.DOCKERHUB_TOKEN }}' });
  assert.match(
    violationsOf(interpolated).join('\n'),
    /passes a secret into a shell command/,
    'a shell may not interpolate the token either',
  );

  const serviceEnv = mutateCi();
  serviceEnv.jobs.cpanel.services.postgres.env.PGPASSWORD = '${{ secrets.DOCKERHUB_TOKEN }}';
  assert.match(
    violationsOf(serviceEnv).join('\n'),
    /services\.postgres\.env\.PGPASSWORD carries a secret/,
    'a service takes the credential as a pull credential, not as an environment value',
  );
});

test('a PostgreSQL service that lost or swapped its credentials is detected', () => {
  const missing = mutateCi();
  delete missing.jobs.backend.services.postgres.credentials;
  assert.match(
    violationsOf(missing).join('\n'),
    /jobs\.backend\.services\.postgres\.credentials\.username is missing/,
    'the backend service would pull anonymously',
  );

  const missingCpanel = mutateCi();
  delete missingCpanel.jobs.cpanel.services.postgres.credentials.password;
  assert.match(
    violationsOf(missingCpanel).join('\n'),
    /jobs\.cpanel\.services\.postgres\.credentials\.password is missing/,
    'the cPanel service would pull anonymously',
  );

  const swapped = mutateCi();
  swapped.jobs.cpanel.services.postgres.credentials.password = '${{ secrets.DOCKERHUB_USERNAME }}';
  assert.match(
    violationsOf(swapped).join('\n'),
    /references secrets\.DOCKERHUB_USERNAME instead of secrets\.DOCKERHUB_TOKEN/,
    'the two halves are not interchangeable',
  );
});

test('a login moved after the build is detected', () => {
  const workflow = mutateCi();
  const steps = workflow.jobs.docker.steps;
  const [login] = steps.splice(loginIndexOf(workflow), 1);
  steps.splice(buildIndexOf(workflow) + 1, 0, login);
  assert.ok(loginIndexOf(workflow) > buildIndexOf(workflow), 'the fixture really did move the login');
  assert.match(
    violationsOf(workflow).join('\n'),
    /the Docker Hub login must run before docker build/,
    'a build that pulls before logging in is refused',
  );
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

test('every digest an operator compares on the host is the full, canonical 2.2.0 value', async () => {
  const tool = await loadUpgradeTool();
  const canonical = tool.AGENT_2_2_0_SHA256;
  assert.match(canonical, /^[0-9a-f]{64}$/, 'the upgrade tool pins a whole digest, never an abbreviation');
  assert.equal(tool.AGENT_2_2_0_VERSION, '2.2.0');
  assert.equal(canonical, sha256(fs.readFileSync(AGENT)), 'the pinned 2.2.0 digest is the agent in this repository');

  // Every build these documents may legitimately name.
  const known = new Set([LEGACY_SHA256, tool.AGENT_1_0_0_SHA256, tool.AGENT_2_0_0_SHA256, tool.AGENT_2_1_0_SHA256, canonical]);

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
    'for `main` (agent `2.2.0`)',
  ]) {
    const row = lines.find((line) => line.includes(marker));
    assert.ok(row, `the runbook states what the host prints: ${marker}`);
    assert.ok(row.includes(canonical), `${marker} names the canonical 2.2.0 digest`);
    if (marker !== 'for `main` (agent `2.2.0`)') {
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
