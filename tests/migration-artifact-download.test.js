'use strict';
/*
 * Run 51754919457 built and signed the migration artifact and finished green
 * with no downloadable GitHub Actions artifact: the workflow verified the tree
 * and (optionally) staged it over FTPS, but no step ever handed it to
 * `actions/upload-artifact`.
 *
 * These cases pin the repair: the download gate refuses a tree with a missing
 * file, a changed byte, no signature or the wrong approved digest, writes the
 * companion metadata only for a complete tree, and the workflow uploads that
 * exact tree with a unique name, a retention window and a fail-fast on nothing
 * found — while staging on the host stays optional and off by default.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const TOOL = path.join(root, 'tools', 'prepare-migration-download.mjs');
const WORKFLOW = path.join(root, '.github', 'workflows', 'migration-artifact.yml');
const RUNNER_FILE = 'backend/dist/database/approved-migration-runner.mjs';

let toolPromise;
const loadTool = () => (toolPromise ??= import('../tools/prepare-migration-download.mjs'));

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/** A throwaway artifact directory that looks like the builder's output. */
function makeArtifact(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-download-'));
  const artifactDir = path.join(dir, 'migration');
  fs.mkdirSync(artifactDir, { recursive: true });
  const contents = options.contents || {
    [RUNNER_FILE]: '// approved migration runner\n',
    'backend/dist/database/migrations/index.js': 'export const MIGRATIONS = [];\n',
    'src/core/service.js': '// engine\n',
  };
  const files = [];
  for (const [rel, body] of Object.entries(contents)) {
    const absolute = path.join(artifactDir, rel);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, body);
    files.push({ path: rel, sha256: sha256(Buffer.from(body)), size: Buffer.byteLength(body), mode: 420 });
  }
  const manifest = {
    format: 'classmanager-migration-artifact',
    schema: 1,
    channel: 'production',
    artifactId: 'abcdef123456-0123456789ab',
    commit: 'a'.repeat(40),
    contentDigest: 'b'.repeat(64),
    targetDatabase: 'xdars_exam',
    runner: RUNNER_FILE,
    migrations: [{ name: 'Migration1700000000000' }],
    dependencies: { typeorm: '1' },
    files,
    provenance: {
      format: 1,
      algorithm: 'ed25519',
      keyId: 'key-1',
      payload: {
        repository: 'hajpersh-lgtm/classmanager-exam-center3',
        workflow: '.github/workflows/migration-artifact.yml',
        ref: 'refs/heads/main',
        commit: 'a'.repeat(40),
        runId: '51754919457',
        runAttempt: '1',
        actor: 'owner',
        triggeringActor: 'owner',
        targetDatabase: 'xdars_exam',
        issuedAt: '2026-12-24T12:00:00.000Z',
      },
      signature: Buffer.from('signature-bytes').toString('base64'),
    },
  };
  if (options.mutate) options.mutate(manifest, artifactDir);
  fs.writeFileSync(path.join(artifactDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return {
    dir,
    artifactDir,
    metadataPath: path.join(dir, 'migration-metadata.json'),
    manifest,
  };
}

let runnerPromise;
const loadRunner = () => (runnerPromise ??= import('../deploy/cpanel/migration-runner.mjs'));

async function expectedDigestOf(manifest) {
  const { manifestDigest } = await loadRunner();
  return manifestDigest(manifest);
}

test('a complete artifact becomes downloadable and explains itself', async () => {
  const { prepareDownload } = await loadTool();
  const built = makeArtifact();
  const expectedDigest = await expectedDigestOf(built.manifest);
  const result = prepareDownload({
    artifactDir: built.artifactDir,
    metadataPath: built.metadataPath,
    expectedDigest,
  });
  assert.equal(result.ok, true, result.problems.join('; '));
  assert.deepEqual(result.problems, []);
  assert.equal(fs.existsSync(built.metadataPath), true, 'the metadata file is written');

  const metadata = JSON.parse(fs.readFileSync(built.metadataPath, 'utf8'));
  assert.equal(metadata.artifactId, built.manifest.artifactId);
  assert.equal(metadata.commit, built.manifest.commit);
  assert.equal(metadata.manifestDigest, expectedDigest);
  assert.equal(metadata.files, 3);
  assert.deepEqual(metadata.migrations, ['Migration1700000000000']);
  assert.equal(metadata.provenance.signature, built.manifest.provenance.signature);
  assert.equal(metadata.provenance.keyId, 'key-1');
  assert.equal(metadata.run.runId, '51754919457');
  assert.equal(metadata.layout.manifest, 'migration/manifest.json');
  assert.match(metadata.verify, /--verify migration/);
});

test('a missing file fails the gate and writes no metadata', async () => {
  const { prepareDownload } = await loadTool();
  const built = makeArtifact();
  const expectedDigest = await expectedDigestOf(built.manifest);
  fs.rmSync(path.join(built.artifactDir, 'src/core/service.js'));

  const result = prepareDownload({
    artifactDir: built.artifactDir,
    metadataPath: built.metadataPath,
    expectedDigest,
  });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => /src\/core\/service\.js is missing/.test(problem)), result.problems.join('; '));
  assert.equal(fs.existsSync(built.metadataPath), false, 'a broken artifact ships no clean metadata');
});

test('a changed byte fails the gate', async () => {
  const { prepareDownload } = await loadTool();
  const built = makeArtifact();
  const expectedDigest = await expectedDigestOf(built.manifest);
  // Same length, different bytes: only the recorded sha256 can catch this.
  fs.writeFileSync(path.join(built.artifactDir, RUNNER_FILE), '// APPROVED migration runner\n');

  const result = prepareDownload({
    artifactDir: built.artifactDir,
    metadataPath: built.metadataPath,
    expectedDigest,
  });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => /does not match its recorded sha256/.test(problem)), result.problems.join('; '));
});

test('an unsigned or incomplete manifest fails the gate', async () => {
  const { prepareDownload } = await loadTool();
  const unsigned = makeArtifact({
    mutate: (manifest) => {
      manifest.provenance.signature = '';
    },
  });
  const unsignedResult = prepareDownload({
    artifactDir: unsigned.artifactDir,
    metadataPath: unsigned.metadataPath,
    expectedDigest: await expectedDigestOf(unsigned.manifest),
  });
  assert.equal(unsignedResult.ok, false);
  assert.ok(unsignedResult.problems.some((problem) => /no provenance signature/.test(problem)));

  const noMigrations = makeArtifact({
    mutate: (manifest) => {
      manifest.migrations = [];
    },
  });
  const noMigrationsResult = prepareDownload({
    artifactDir: noMigrations.artifactDir,
    metadataPath: noMigrations.metadataPath,
    expectedDigest: await expectedDigestOf(noMigrations.manifest),
  });
  assert.equal(noMigrationsResult.ok, false);
  assert.ok(noMigrationsResult.problems.some((problem) => /lists no migrations/.test(problem)));

  const noRunner = makeArtifact({
    mutate: (manifest) => {
      manifest.files = manifest.files.filter((file) => file.path !== RUNNER_FILE);
    },
    contents: {
      'backend/dist/database/migrations/index.js': 'export const MIGRATIONS = [];\n',
    },
  });
  const noRunnerResult = prepareDownload({
    artifactDir: noRunner.artifactDir,
    metadataPath: noRunner.metadataPath,
    expectedDigest: await expectedDigestOf(noRunner.manifest),
  });
  assert.equal(noRunnerResult.ok, false);
  assert.ok(noRunnerResult.problems.some((problem) => /does not contain backend\/dist\/database\/approved-migration-runner\.mjs/.test(problem)));
});

test('the tree must be the approved one', async () => {
  const { prepareDownload } = await loadTool();
  const built = makeArtifact();
  const result = prepareDownload({
    artifactDir: built.artifactDir,
    metadataPath: built.metadataPath,
    expectedDigest: 'f'.repeat(64),
  });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => /is not the approved digest/.test(problem)));

  const missingDigest = prepareDownload({
    artifactDir: built.artifactDir,
    metadataPath: built.metadataPath,
    expectedDigest: '',
  });
  assert.equal(missingDigest.ok, false);
  assert.ok(missingDigest.problems.some((problem) => /no approved manifest digest/.test(problem)));
});

test('a directory without a manifest fails the gate', async () => {
  const { prepareDownload } = await loadTool();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-download-empty-'));
  const result = prepareDownload({
    artifactDir: dir,
    metadataPath: path.join(dir, 'migration-metadata.json'),
    expectedDigest: 'a'.repeat(64),
  });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => /no manifest\.json/.test(problem)));
});

test('the CLI fails loudly on a broken artifact and passes a complete one', async () => {
  const built = makeArtifact();
  const expectedDigest = await expectedDigestOf(built.manifest);
  const okRun = spawnSync(process.execPath, [TOOL, '--artifact', built.artifactDir, '--metadata', built.metadataPath, '--expected-digest', expectedDigest], {
    encoding: 'utf8',
  });
  assert.equal(okRun.status, 0, okRun.stderr || okRun.stdout);
  assert.equal(fs.existsSync(built.metadataPath), true);

  fs.rmSync(path.join(built.artifactDir, RUNNER_FILE));
  const brokenMetadata = path.join(built.dir, 'broken-metadata.json');
  const brokenRun = spawnSync(process.execPath, [TOOL, '--artifact', built.artifactDir, '--metadata', brokenMetadata, '--expected-digest', expectedDigest], {
    encoding: 'utf8',
  });
  assert.equal(brokenRun.status, 1, 'a missing required file must fail the workflow');
  assert.match(brokenRun.stderr, /::error::.*approved-migration-runner\.mjs is missing/);
  assert.equal(fs.existsSync(brokenMetadata), false);
});

/* ------------------------------------------------- the workflow wiring */

const workflow = fs.readFileSync(WORKFLOW, 'utf8');
const stepIndex = (needle) => workflow.indexOf(needle);

test('the workflow uploads the signed tree with a unique name and retention', () => {
  const upload = stepIndex('uses: actions/upload-artifact@');
  assert.ok(upload > -1, 'the workflow must upload the artifact');
  assert.match(workflow, /uses: actions\/upload-artifact@[0-9a-f]{40} # v4\./, 'the upload action is pinned to a commit');
  assert.match(workflow, /name: migration-artifact-\$\{\{ env\.ARTIFACT_ID \}\}/, 'the artifact name identifies the exact tree');
  assert.match(workflow, /retention-days: 30/);
  assert.match(workflow, /if-no-files-found: error/, 'an empty upload must fail the run');
  assert.match(workflow, /^\s+\$\{\{ runner\.temp \}\}\/migration$/m, 'the runnable tree is uploaded');
  assert.match(workflow, /\$\{\{ runner\.temp \}\}\/migration-metadata\.json/, 'the companion metadata is uploaded');
});

test('the upload runs only after the build, the verification and the completeness gate', () => {
  const upload = stepIndex('uses: actions/upload-artifact@');
  assert.ok(upload > stepIndex('Build the migration artifact'), 'after the build');
  assert.ok(upload > stepIndex('Verify the artifact the way the host will'), 'after the host-style verification');
  assert.ok(upload > stepIndex('Prove the host agent would refuse this artifact as a release'), 'after the release refusal proof');
  assert.ok(upload > stepIndex('tools/prepare-migration-download.mjs'), 'after the completeness gate');
});

test('the completeness gate fails the run before anything is uploaded', () => {
  assert.match(workflow, /node tools\/prepare-migration-download\.mjs \\\n\s+--artifact "\$RUNNER_TEMP\/migration"/);
  assert.match(workflow, /--metadata "\$RUNNER_TEMP\/migration-metadata\.json"/);
  assert.match(workflow, /--expected-digest "\$MANIFEST_DIGEST"/);
});

test('staging on the host stays optional and off by default', () => {
  assert.match(
    workflow,
    /upload_to_host:\n\s+description: "Stage the artifact in the host migration directory over FTPS"\n\s+type: boolean\n\s+required: false\n\s+default: false/,
    'the host upload input keeps default false'
  );
  assert.match(workflow, /- name: Stage the artifact on the host over explicit FTPS\n\s+if: inputs\.upload_to_host/, 'staging is gated on the input');
});

test('the workflow still runs no SQL and touches no database', () => {
  // The run summary prints the host command for the owner; only executed lines count.
  const executed = workflow
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('echo '));
  for (const forbidden of ['psql', 'DATABASE_URL=', 'run-migrations', 'npm run migrate', 'typeorm migration:run']) {
    assert.equal(
      executed.some((line) => line.startsWith(forbidden)),
      false,
      `the workflow must not run ${forbidden}`
    );
  }
});
