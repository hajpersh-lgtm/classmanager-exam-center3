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
