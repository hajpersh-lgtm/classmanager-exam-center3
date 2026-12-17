'use strict';
/*
 * GitHub Release workflow (tools/github-release.mjs + .github/workflows/github-release.yml).
 *
 * The gate decides if an annotated tag and a GitHub Release may be
 * created for one exact commit. Every case here runs the real module against
 * explicit facts — no network, no token, no repository — so the rules are
 * pinned independently of GitHub:
 *   - only an approved version selects an approved commit, never an input SHA;
 *   - HEAD, expected_commit_sha and the approved commit must be the same commit;
 *   - both artifacts must exist and hash to the approved SHA-256;
 *   - the committed manifest must agree with those hashes;
 *   - an existing tag or release stops the run, and a tag is never overwritten;
 *   - a partial failure is reported with a recovery path that never forces;
 *   - the published release must carry both assets at the verified size.
 *
 * The workflow itself is also read as text, because its safety is structural:
 * one trigger, least privilege, pinned actions, and no path to a deployment.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const WORKFLOW = '.github/workflows/github-release.yml';
const TOOL = path.join(root, 'tools', 'github-release.mjs');

const SHA = '68c062562459320064ebd8e56a9f20ceada70660';
const OTHER_SHA = 'a'.repeat(40);
const HTML = 'dist/Xdars_v3.0.0.html';
const ZIP = 'dist/xdars-3.0.0.zip';
const HTML_SHA = '9469c3cdec3961b1cfa5b11cdcb51ba8ddda3282d416b739f81bac3af8632b18';
const ZIP_SHA = 'b9cbc7430e0cd304b00b1a79fbca6f96a092aa4cc325c97c725508dc534ec72b';

let modulePromise;
const load = () => (modulePromise ??= import(pathToFileURL(TOOL).href));

const artifacts = (overrides = {}) => [
  { path: HTML, exists: true, size: 2965841, sha256: HTML_SHA, ...(overrides[HTML] || {}) },
  { path: ZIP, exists: true, size: 4276602, sha256: ZIP_SHA, ...(overrides[ZIP] || {}) },
];

const manifestText = () =>
  [
    '# Xdars 3.0.0 release artifacts — SHA-256 manifest.',
    `# Verify from the repository root: sha256sum -c docs/RELEASE-3.0.0-SHA256SUMS`,
    `${HTML_SHA}  ${HTML}`,
    `${ZIP_SHA}  ${ZIP}`,
    '',
  ].join('\n');

/** Every field of a valid request; individual tests break exactly one. */
const validContext = (overrides = {}) => ({
  version: '3.0.0',
  expectedCommitSha: SHA,
  headSha: SHA,
  artifacts: artifacts(),
  manifestText: manifestText(),
  tagShas: [],
  releaseExists: false,
  ...overrides,
});

const run = (...args) =>
  spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', cwd: root });

/* ------------------------------------------------- approved record on disk */

test('the approved record names the reviewed commit and both artifacts', async () => {
  const { APPROVED_RELEASES, RELEASE_COMMIT_SHA } = await load();
  assert.equal(RELEASE_COMMIT_SHA, SHA);
  const record = APPROVED_RELEASES['3.0.0'];
  assert.ok(record, '3.0.0 is an approved release');
  assert.equal(record.commit, SHA);
  assert.equal(record.manifest, 'docs/RELEASE-3.0.0-SHA256SUMS');
  assert.deepEqual(
    record.artifacts.map((artifact) => [artifact.path, artifact.sha256]),
    [
      [HTML, HTML_SHA],
      [ZIP, ZIP_SHA],
    ],
  );
});

test('the committed artifacts still hash to the approved values', async () => {
  const { hashArtifacts } = await load();
  const hashed = hashArtifacts(root, '3.0.0');
  assert.deepEqual(
    hashed.map((artifact) => [artifact.path, artifact.exists, artifact.sha256]),
    [
      [HTML, true, HTML_SHA],
      [ZIP, true, ZIP_SHA],
    ],
  );
});

test('the committed manifest lists exactly the approved hashes', async () => {
  const { readManifest, validateManifest } = await load();
  assert.deepEqual(validateManifest({ version: '3.0.0', manifestText: readManifest(root, '3.0.0') }), []);
});

/* ------------------------------------------------------------ input handling */

test('an unapproved version is refused even with a valid commit', async () => {
  const { validateInputs, evaluateRelease } = await load();
  for (const version of ['3.0.2', '2.2.0', '', null, undefined]) {
    assert.ok(validateInputs({ version, expectedCommitSha: SHA }).length > 0, `${version} must be refused`);
  }
  const result = evaluateRelease(validContext({ version: '3.0.2' }));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'inputs');
  assert.match(result.errors.join('\n'), /no approved release record/);
});

test('a malformed expected_commit_sha is refused', async () => {
  const { validateInputs } = await load();
  for (const sha of [SHA.slice(0, 12), SHA.toUpperCase(), 'z'.repeat(40), '', null, `${SHA}\n`]) {
    assert.ok(validateInputs({ version: '3.0.0', expectedCommitSha: sha }).length > 0, `${sha} must be refused`);
  }
  assert.deepEqual(validateInputs({ version: '3.0.0', expectedCommitSha: SHA }), []);
});

/* ---------------------------------------------------------- commit mismatch */

test('HEAD, expected_commit_sha and the approved commit must be the same commit', async () => {
  const { validateCommit, evaluateRelease } = await load();
  assert.deepEqual(validateCommit({ version: '3.0.0', expectedCommitSha: SHA, headSha: SHA }), []);

  const wrongHead = validateCommit({ version: '3.0.0', expectedCommitSha: SHA, headSha: OTHER_SHA });
  assert.match(wrongHead.join('\n'), /HEAD .* does not match expected_commit_sha/);

  const wrongExpected = validateCommit({ version: '3.0.0', expectedCommitSha: OTHER_SHA, headSha: OTHER_SHA });
  assert.match(wrongExpected.join('\n'), /is not the approved release commit/);

  const result = evaluateRelease(validContext({ headSha: OTHER_SHA }));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'commit');
});

test('a different commit cannot be released by passing its own SHA', async () => {
  const { evaluateRelease } = await load();
  // Even self-consistent inputs are refused: the version selects the commit.
  const result = evaluateRelease(validContext({ expectedCommitSha: OTHER_SHA, headSha: OTHER_SHA }));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'commit');
});

/* ------------------------------------------------------------ hash mismatch */

test('a hash mismatch on either artifact is refused', async () => {
  const { validateArtifacts, evaluateRelease } = await load();
  for (const file of [HTML, ZIP]) {
    const errors = validateArtifacts({
      version: '3.0.0',
      artifacts: artifacts({ [file]: { sha256: 'b'.repeat(64) } }),
    });
    assert.equal(errors.length, 1, `${file} mismatch must be reported`);
    assert.match(errors[0], /does not match the approved/);
  }
  const result = evaluateRelease(validContext({ artifacts: artifacts({ [ZIP]: { sha256: 'c'.repeat(64) } }) }));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'artifacts');
});

test('a missing, unhashed or unexpected artifact is refused', async () => {
  const { validateArtifacts } = await load();
  const missing = validateArtifacts({
    version: '3.0.0',
    artifacts: artifacts({ [ZIP]: { exists: false, sha256: '' } }),
  });
  assert.match(missing.join('\n'), /does not exist in the checkout/);

  const unhashed = validateArtifacts({ version: '3.0.0', artifacts: artifacts({ [HTML]: { sha256: '' } }) });
  assert.match(unhashed.join('\n'), /has no SHA-256/);

  const notChecked = validateArtifacts({ version: '3.0.0', artifacts: [{ path: HTML, exists: true, sha256: HTML_SHA }] });
  assert.match(notChecked.join('\n'), /was not checked/);

  const extra = validateArtifacts({
    version: '3.0.0',
    artifacts: [...artifacts(), { path: 'dist/Xdars_v2.2.0.html', exists: true, sha256: 'd'.repeat(64) }],
  });
  assert.match(extra.join('\n'), /is not part of the approved release/);
});

/* ---------------------------------------------------------------- manifest */

test('the manifest must agree with the approved hashes', async () => {
  const { parseManifest, validateManifest } = await load();
  assert.deepEqual(
    [...parseManifest(manifestText())],
    [
      [HTML, HTML_SHA],
      [ZIP, ZIP_SHA],
    ],
  );
  // `sha256sum` marks binary files with `*`; comments and blank lines are ignored.
  assert.deepEqual([...parseManifest(`# note\n${HTML_SHA} *${HTML}\n\n`)], [[HTML, HTML_SHA]]);

  const wrong = validateManifest({ version: '3.0.0', manifestText: manifestText().replace(ZIP_SHA, 'e'.repeat(64)) });
  assert.match(wrong.join('\n'), /lists .* as e{64}/);

  const absent = validateManifest({ version: '3.0.0', manifestText: `${HTML_SHA}  ${HTML}\n` });
  assert.match(absent.join('\n'), /does not list dist\/xdars-3\.0\.0\.zip/);

  assert.match(validateManifest({ version: '3.0.0', manifestText: '' }).join('\n'), /missing or empty/);
});

test('a manifest mismatch stops the run before anything is created', async () => {
  const { evaluateRelease } = await load();
  const result = evaluateRelease(validContext({ manifestText: manifestText().replace(HTML_SHA, 'f'.repeat(64)) }));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'manifest');
});

/* ------------------------------------------------- duplicate tag / release */

test('an existing tag stops the run and is never overwritten', async () => {
  const { validateExisting, evaluateRelease } = await load();
  const errors = validateExisting({ version: '3.0.0', tagShas: [OTHER_SHA], releaseExists: false });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /already exists/);
  assert.match(errors[0], /never overwritten or force-updated/);

  const result = evaluateRelease(validContext({ tagShas: [OTHER_SHA] }));
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'existing');
});

test('an existing release stops the run', async () => {
  const { validateExisting, evaluateRelease } = await load();
  assert.match(validateExisting({ version: '3.0.0', tagShas: [], releaseExists: true }).join('\n'), /already exists/);
  assert.equal(evaluateRelease(validContext({ releaseExists: true })).stage, 'existing');
});

test('an unchecked tag or release is never treated as absent', async () => {
  const { validateExisting, evaluateRelease } = await load();
  assert.match(validateExisting({ version: '3.0.0', tagShas: null, releaseExists: false }).join('\n'), /was not checked/);
  assert.match(validateExisting({ version: '3.0.0', tagShas: [], releaseExists: null }).join('\n'), /was not checked/);
  assert.equal(evaluateRelease(validContext({ tagShas: null })).ok, false);
  assert.equal(evaluateRelease(validContext({ releaseExists: null })).ok, false);
});

/* ------------------------------------------------------------ happy path */

test('a clean request passes every stage in order', async () => {
  const { evaluateRelease, STAGES } = await load();
  const result = evaluateRelease(validContext());
  assert.deepEqual(result, {
    ok: true,
    stage: 'complete',
    errors: [],
    version: '3.0.0',
    tag: 'v3.0.0',
    commit: SHA,
  });
  assert.deepEqual(STAGES, ['inputs', 'commit', 'artifacts', 'manifest', 'existing']);
});

/* ------------------------------------------------------- partial failure */

test('every failure state is reported with a recovery that never forces', async () => {
  const { failureState } = await load();
  const cases = [
    { input: { tagShas: [], releaseExists: false }, state: 'nothing-created' },
    { input: { tagShas: [OTHER_SHA], releaseExists: false }, state: 'tag-only' },
    { input: { tagShas: [], releaseExists: true }, state: 'release-without-tag' },
    { input: { tagShas: [OTHER_SHA], releaseExists: true }, state: 'complete' },
  ];
  for (const { input, state } of cases) {
    const result = failureState({ version: '3.0.0', commitSha: SHA, ...input });
    assert.equal(result.state, state);
    assert.ok(result.summary.length > 0, `${state} states what happened`);
    assert.ok(result.recovery.length > 0, `${state} states a recovery path`);
    assert.doesNotMatch(result.recovery, /--force|push\s+-f|tag\s+-f\b/, `${state} never forces a tag`);
    assert.doesNotMatch(result.recovery, /--delete\b/, `${state} never deletes silently`);
  }
});

test('a tag created without its release reports the exact state and how to finish', async () => {
  const { failureState } = await load();
  const result = failureState({ version: '3.0.0', commitSha: SHA, tagShas: [OTHER_SHA], releaseExists: false });
  assert.match(result.summary, /tag v3\.0\.0 exists/);
  assert.match(result.summary, /GitHub Release was not created/);
  assert.match(result.recovery, /gh release create v3\.0\.0 --verify-tag/);
  assert.match(result.recovery, new RegExp(`Confirm the tag points at ${SHA}`));
  assert.match(result.recovery, /git push origin :refs\/tags\/v3\.0\.0/, 'deleting a wrong tag is a deliberate owner step');
});

/* ------------------------------------------------------- published release */

test('the published release must carry both assets at the verified size', async () => {
  const { assertPublished } = await load();
  const release = (overrides = {}) => ({
    tag_name: 'v3.0.0',
    draft: false,
    assets: [
      { name: 'Xdars_v3.0.0.html', size: 2965841 },
      { name: 'xdars-3.0.0.zip', size: 4276602 },
    ],
    ...overrides,
  });
  assert.deepEqual(assertPublished({ version: '3.0.0', release: release(), artifacts: artifacts() }), []);
  assert.match(
    assertPublished({ version: '3.0.0', release: release({ assets: [] }), artifacts: artifacts() }).join('\n'),
    /asset Xdars_v3\.0\.0\.html is missing/,
  );
  assert.match(
    assertPublished({ version: '3.0.0', release: release({ draft: true }), artifacts: artifacts() }).join('\n'),
    /still a draft/,
  );
  assert.match(
    assertPublished({ version: '3.0.0', release: release({ tag_name: 'v3.0.1' }), artifacts: artifacts() }).join('\n'),
    /is not v3\.0\.0/,
  );
  const wrongSize = release();
  wrongSize.assets[1].size = 1;
  assert.match(
    assertPublished({ version: '3.0.0', release: wrongSize, artifacts: artifacts() }).join('\n'),
    /the verified file is 4276602/,
  );
  const wrongDigest = release();
  wrongDigest.assets[0].digest = `sha256:${'0'.repeat(64)}`;
  assert.match(
    assertPublished({ version: '3.0.0', release: wrongDigest, artifacts: artifacts() }).join('\n'),
    /digest sha256:0+ does not match/,
  );
});

/* ------------------------------------------------------------ notes / tag */

test('the release notes carry both hashes and claim no deployment', async () => {
  const { releaseNotes, tagMessage } = await load();
  const notes = releaseNotes({ version: '3.0.0' });
  assert.match(notes, new RegExp(HTML_SHA));
  assert.match(notes, new RegExp(ZIP_SHA));
  assert.match(notes, new RegExp(SHA));
  assert.match(notes, /docs\/RELEASE-3\.0\.0-SHA256SUMS/);
  assert.match(notes, /Nothing here is a deployment/);
  assert.doesNotMatch(notes, /ftp|sftp|exam\.xdars\.ir/i);

  const message = tagMessage({ version: '3.0.0' });
  assert.match(message, /Xdars v3\.0\.0/);
  assert.match(message, new RegExp(SHA));
  assert.match(message, /not a deployment/);
});

/* -------------------------------------------------------------------- CLI */

test('the CLI passes a clean request against the real checkout', () => {
  const result = run(
    'verify',
    '--version', '3.0.0',
    '--expected-commit-sha', SHA,
    '--head-sha', SHA,
    '--tag-shas', '[]',
    '--release-exists', 'false',
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"ok": true/);
});

test('the CLI fails closed on a duplicate tag, a bad version and a bad manifest', () => {
  const duplicate = run(
    'verify',
    '--version', '3.0.0',
    '--expected-commit-sha', SHA,
    '--head-sha', SHA,
    '--tag-shas', JSON.stringify([OTHER_SHA]),
    '--release-exists', 'false',
  );
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /already exists/);
  assert.match(duplicate.stderr, /nothing was tagged or published/);

  const unknown = run('verify', '--version', '9.9.9', '--expected-commit-sha', SHA, '--head-sha', SHA);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /no approved release record/);

  const unchecked = run('verify', '--version', '3.0.0', '--expected-commit-sha', SHA, '--head-sha', SHA);
  assert.equal(unchecked.status, 1);
  assert.match(unchecked.stderr, /was not checked/);

  const unknownCommand = run('publish-to-production');
  assert.equal(unknownCommand.status, 1);
  assert.match(unknownCommand.stderr, /usage: github-release\.mjs/);
});

test('the CLI prints the notes and the failure state', () => {
  const notes = run('notes', '--version', '3.0.0');
  assert.equal(notes.status, 0, notes.stderr);
  assert.match(notes.stdout, new RegExp(HTML_SHA));

  const state = run(
    'failure-state',
    '--version', '3.0.0',
    '--commit-sha', SHA,
    '--tag-shas', JSON.stringify([OTHER_SHA]),
    '--release-exists', 'false',
  );
  assert.match(state.stderr, /tag-only/);
  assert.match(state.stderr, /safe recovery/);
});

/* -------------------------------------------------- the workflow as shipped */

/** The YAML block of one top-level job (`  name:` up to the next one). */
function jobBlock(text, name) {
  const start = text.search(new RegExp(`^  ${name}:$`, 'm'));
  assert.notEqual(start, -1, `the workflow has a ${name} job`);
  const rest = text.slice(start + 1);
  const next = rest.search(/^  [a-zA-Z0-9_-]+:\s*$/m);
  return next === -1 ? rest : rest.slice(0, next);
}

test('the workflow has exactly one trigger: an explicit dispatch', () => {
  const text = read(WORKFLOW);
  const onBlock = text.slice(text.search(/^on:/m), text.search(/^permissions:/m));
  assert.match(onBlock, /^\s{2}workflow_dispatch:/m);
  assert.match(onBlock, /^\s{6}version:/m, 'the version input is declared');
  assert.match(onBlock, /^\s{6}expected_commit_sha:/m, 'the commit input is declared');
  assert.match(onBlock, /required: true/, 'both inputs are required');
  assert.doesNotMatch(
    onBlock,
    /^\s{2}(?:push|pull_request|pull_request_target|release|schedule|workflow_run|workflow_call|repository_dispatch):/m,
    'nothing releases on its own and nothing can be called by another workflow',
  );
});

test('permissions are least privilege: read everywhere, write only on the release job', () => {
  const text = read(WORKFLOW);
  const workflowPermissions = text.slice(text.search(/^permissions:/m), text.search(/^concurrency:/m));
  assert.match(workflowPermissions, /contents: read/);
  assert.doesNotMatch(workflowPermissions, /write/, 'the workflow itself never holds write');

  const release = jobBlock(text, 'release');
  assert.match(release, /permissions:\s*\n\s*contents: write/);
  assert.doesNotMatch(release, /actions: write|packages: write|id-token: write/);

  const validate = jobBlock(text, 'validate');
  assert.match(validate, /permissions:\s*\n\s*contents: read/);
  assert.doesNotMatch(
    validate,
    /contents:\s*write|actions:\s*write|packages:\s*write|id-token:\s*write/,
    'the validating job cannot write',
  );
});

test('release runs are serialised and never cancelled midway', () => {
  const text = read(WORKFLOW);
  assert.match(text, /^concurrency:\s*\n\s*group: xdars-github-release\s*\n\s*cancel-in-progress: false/m);
});

test('every action is pinned to a verified full commit SHA', () => {
  const text = read(WORKFLOW);
  const uses = [...text.matchAll(/^\s*uses:\s*(\S+)(.*)$/gm)].map((match) => match[1]);
  assert.ok(uses.length >= 2, 'the workflow uses actions');
  for (const action of uses) {
    assert.match(action, /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+@[0-9a-f]{40}$/, `${action} must be pinned to a full SHA`);
  }
  assert.ok(uses.every((action) => action.startsWith('actions/checkout@')), 'only checkout is used');
});

test('the workflow cannot reach a deployment', () => {
  // The header comment explains what the workflow does not do; only the
  // executable part of the file is checked for those capabilities.
  const text = read(WORKFLOW).replace(/^\s*#.*$/gm, '');
  assert.doesNotMatch(text, /publish\.yml|staging-dry-run/, 'no other workflow is referenced');
  assert.doesNotMatch(text, /secrets\.[A-Za-z_]/, 'no repository secret is read');
  assert.doesNotMatch(text, /FTP_|RELEASE_PROVENANCE_KEY|STATE_SIGNING|PROVENANCE/i, 'no deployment credential');
  assert.doesNotMatch(text, /\b(?:ftp|ftps|sftp|lftp)\b/i, 'no FTP transport');
  assert.doesNotMatch(text, /deploy\//, 'no deploy script');
  assert.doesNotMatch(text, /exam\.xdars\.ir/, 'no production host');
  assert.doesNotMatch(text, /run-migrations|runMigrations|npm run migrate/, 'no migration');
  assert.doesNotMatch(text, /docker|kubectl|ssh\b/i, 'no server access of any kind');
});

test('the tag is created once, annotated, at the approved commit, and never forced', () => {
  const text = read(WORKFLOW);
  assert.match(text, /gh api --method POST "repos\/\$GITHUB_REPOSITORY\/git\/tags"/, 'an annotated tag object is created');
  assert.match(text, /-f object="\$EXPECTED_COMMIT_SHA"/, 'the tag object points at the approved commit');
  assert.match(text, /gh api --method POST "repos\/\$GITHUB_REPOSITORY\/git\/refs"/, 'the ref is created through the API');
  assert.match(text, /-f ref="refs\/tags\/\$tag"/);
  assert.doesNotMatch(text, /--force|force:\s*true|-f\s+force=/, 'no ref is ever forced');
  assert.doesNotMatch(text, /git push/, 'tags are never pushed by hand');
  assert.doesNotMatch(text, /--method (?:PATCH|PUT|DELETE)/, 'an existing tag or release is never modified or deleted');
});

test('the release attaches the committed artifacts and never rebuilds them', () => {
  const text = read(WORKFLOW);
  assert.match(text, /gh release create "\$tag" \\\n\s*--verify-tag/, 'the release attaches to the existing tag only');
  assert.match(text, /"release-source\/dist\/Xdars_v\$VERSION\.html"/, 'the HTML comes from the approved checkout');
  assert.match(text, /"release-source\/dist\/xdars-\$VERSION\.zip"/, 'the ZIP comes from the approved checkout');
  assert.doesNotMatch(text, /["']dist\/Xdars_v/, 'nothing is uploaded from the workflow checkout');
  assert.doesNotMatch(text, /node build\.mjs|package-release|npm run build|npm run package/, 'nothing is rebuilt');
  assert.doesNotMatch(text, /\bmv\s|\bcp\s|\bunzip\b|\bzip\s+-/, 'nothing is renamed or repackaged');
});

test('a failed run reports the exact state and a safe recovery', () => {
  const text = read(WORKFLOW);
  const release = jobBlock(text, 'release');
  assert.match(release, /if: failure\(\)/, 'a failing release job still reports');
  assert.match(release, /failure-state/);
  assert.match(release, /--release-exists/);
});

test('no workflow runs on a tag push or a release event', () => {
  // The `on:` block only: a job may be named `release:` without being a trigger.
  const onBlock = (text) => {
    const start = text.search(/^on:/m);
    if (start === -1) return '';
    const rest = text.slice(start + 1);
    const next = rest.search(/^[a-zA-Z][a-zA-Z0-9_-]*:/m);
    return next === -1 ? rest : rest.slice(0, next);
  };
  const dir = path.join(root, '.github', 'workflows');
  for (const name of fs.readdirSync(dir).filter((file) => /\.ya?ml$/.test(file))) {
    const block = onBlock(fs.readFileSync(path.join(dir, name), 'utf8'));
    assert.doesNotMatch(block, /^\s{2}release:/m, `${name} must not trigger on a release`);
    assert.doesNotMatch(block, /^\s{4}tags:/m, `${name} must not trigger on a tag`);
  }
});

/* ---------------- workflow revision vs. approved release content ---------- */

// The approved release commit (68c0625…) predates the release workflow, so it
// does not contain tools/github-release.mjs. Checking it out as the only
// source made `node tools/github-release.mjs` fail. These tests pin the fix:
// the gate comes from the workflow revision, the content comes from the
// approved commit, and the two are never confused.

/** The steps of a job, split at the 6-space `- ` boundary. */
function stepsOf(text) {
  return text.split(/^ {6}- /m).slice(1);
}

/** The `ref:`/`path:` each checkout step was given, in order. */
function checkoutsOf(text) {
  return stepsOf(text)
    .filter((step) => /actions\/checkout@[0-9a-f]{40}/.test(step))
    .map((step) => ({
      ref: (step.match(/^\s+ref:\s*(.+)$/m) || [])[1] || '',
      path: (step.match(/^\s+path:\s*(.+)$/m) || [])[1] || '',
    }));
}

test('each job checks out the workflow revision and the approved commit separately', () => {
  const text = read(WORKFLOW);
  for (const job of ['validate', 'release']) {
    const checkouts = checkoutsOf(jobBlock(text, job));
    assert.equal(checkouts.length, 2, `${job} must have exactly two checkouts`);

    const implementation = checkouts.filter((entry) => entry.ref === '${{ github.sha }}');
    assert.equal(implementation.length, 1, `${job} checks out the workflow revision once`);
    assert.equal(implementation[0].path, '', `${job} keeps the workflow checkout at the default path`);

    const content = checkouts.filter((entry) => entry.ref === '${{ inputs.expected_commit_sha }}');
    assert.equal(content.length, 1, `${job} checks out the approved commit once`);
    assert.equal(content[0].path, 'release-source', `${job} keeps the approved commit in release-source`);
  }
});

test('the approved commit is only ever checked out into release-source', () => {
  const text = read(WORKFLOW);
  let seen = 0;
  for (const step of stepsOf(text)) {
    if (!/^\s+ref:\s*\$\{\{\s*inputs\.expected_commit_sha\s*\}\}/m.test(step)) continue;
    seen += 1;
    assert.match(
      step,
      /^\s+path:\s*release-source$/m,
      'a checkout of the approved commit must use the release-source path, never the workflow checkout',
    );
  }
  assert.equal(seen, 2, 'both jobs check out the approved commit into release-source');
});

test('the workflow checkout is proven to carry the gate before the gate is used', () => {
  const text = read(WORKFLOW);
  for (const job of ['validate', 'release']) {
    assert.match(
      jobBlock(text, job),
      /test -f tools\/github-release\.mjs/,
      `${job} must fail loudly when the gate is absent from the workflow checkout`,
    );
  }
  assert.match(
    jobBlock(text, 'validate'),
    /WORKFLOW_SHA: \$\{\{ github\.sha \}\}/,
    'the workflow checkout is compared with the dispatched main revision',
  );
});

test('the gate reads artifacts and manifest only from release-source', () => {
  const text = read(WORKFLOW);
  const scoped = [...text.matchAll(/node tools\/github-release\.mjs (verify|assert-published) \\\n\s+--root release-source/g)];
  assert.equal(scoped.length, 3, 'both gate runs and the published-release check pass --root release-source');
  assert.doesNotMatch(
    text,
    /node tools\/github-release\.mjs (?:verify|assert-published) \\\n(?!\s+--root release-source)/,
    'no artifact-reading invocation may fall back to the workflow checkout',
  );
});

test('the commit check proves the release-source checkout, not the workflow checkout', () => {
  const text = read(WORKFLOW);
  const heads = [...text.matchAll(/--head-sha\s+"([^"]+)"/g)].map((match) => match[1]);
  assert.equal(heads.length, 2, 'both gate runs check a HEAD');
  for (const value of heads) {
    assert.equal(value, '$(git -C release-source rev-parse HEAD)');
  }
  assert.doesNotMatch(
    text,
    /--head-sha\s+"\$\(git rev-parse HEAD\)"/,
    'the workflow checkout HEAD is never presented as the release commit',
  );
});

test('the tag still points at the approved commit, never at the workflow revision', () => {
  const release = jobBlock(read(WORKFLOW), 'release');
  assert.match(release, /-f object="\$EXPECTED_COMMIT_SHA"/, 'the tag object points at the approved commit');
  assert.match(
    release,
    /git -C release-source rev-parse HEAD\)" != "\$EXPECTED_COMMIT_SHA"/,
    'the tag step re-proves release-source before tagging',
  );
  assert.doesNotMatch(release, /object="?\$\{\{\s*github\.sha/, 'the tag never points at the workflow revision');
  assert.doesNotMatch(release, /-f object="\$GITHUB_SHA"/);
});

test('the gate reads the artifacts from the directory it is given', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-empty-'));
  try {
    const missing = run(
      'verify',
      '--root', empty,
      '--version', '3.0.0',
      '--expected-commit-sha', SHA,
      '--head-sha', SHA,
      '--tag-shas', '[]',
      '--release-exists', 'false',
    );
    assert.equal(missing.status, 1, 'a directory without the artifacts must fail');
    assert.match(missing.stderr, /does not exist in the checkout/);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }

  // The same gate passes when the approved files are present at that root, which
  // is exactly what release-source provides.
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-copy-'));
  try {
    fs.mkdirSync(path.join(copy, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(copy, 'docs'), { recursive: true });
    fs.copyFileSync(path.join(root, HTML), path.join(copy, HTML));
    fs.copyFileSync(path.join(root, ZIP), path.join(copy, ZIP));
    fs.copyFileSync(
      path.join(root, 'docs', 'RELEASE-3.0.0-SHA256SUMS'),
      path.join(copy, 'docs', 'RELEASE-3.0.0-SHA256SUMS'),
    );
    const passed = run(
      'verify',
      '--root', copy,
      '--version', '3.0.0',
      '--expected-commit-sha', SHA,
      '--head-sha', SHA,
      '--tag-shas', '[]',
      '--release-exists', 'false',
    );
    assert.equal(passed.status, 0, passed.stderr);
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
});


/* ---------------------------------------------- approved 3.0.1 record */

test('3.0.1 is approved only for the merged, reviewed main commit and its committed artifacts', async () => {
  const { APPROVED_RELEASES, validateManifest, validateCommit, tagFor, releaseNotes } = await load();
  const commit = 'e4dde1b43dd89c80c359738a002eb44455cb4857';
  const record = APPROVED_RELEASES['3.0.1'];
  assert.ok(record);
  assert.equal(record.commit, commit);
  assert.equal(record.manifest, 'docs/RELEASE-3.0.1-SHA256SUMS');
  assert.deepEqual(record.artifacts.map(({ path, sha256 }) => [path, sha256]), [
    ['dist/Xdars_v3.0.1.html', '241829be1a607f54e885558ea521f9eb62090f16af02b0e03b26211c241e3b52'],
    ['dist/xdars-3.0.1.zip', 'ca9504c0c83357a04d68e002002a9459fc87402a5cf51a63aa3d67cfc71787eb'],
  ]);
  assert.deepEqual(
    gate.hashArtifacts(root, '3.0.1').map(({ path, exists, sha256 }) => [path, exists, sha256]),
    [
      ['dist/Xdars_v3.0.1.html', true, '241829be1a607f54e885558ea521f9eb62090f16af02b0e03b26211c241e3b52'],
      ['dist/xdars-3.0.1.zip', true, 'ca9504c0c83357a04d68e002002a9459fc87402a5cf51a63aa3d67cfc71787eb'],
    ],
  );
  const manifest = fs.readFileSync(path.join(root, record.manifest), 'utf8');
  assert.deepEqual(validateManifest({ version: '3.0.1', manifestText: manifest }), []);
  assert.deepEqual(validateCommit({ version: '3.0.1', expectedCommitSha: commit, headSha: commit }), []);
  assert.equal(tagFor('3.0.1'), 'v3.0.1');
  assert.match(releaseNotes({ version: '3.0.1' }), new RegExp(commit));
});

test('3.0.0 release record remains immutable when 3.0.1 is approved', async () => {
  const { APPROVED_RELEASES } = await load();
  assert.equal(APPROVED_RELEASES['3.0.0'].commit, '68c062562459320064ebd8e56a9f20ceada70660');
  assert.equal(APPROVED_RELEASES['3.0.0'].manifest, 'docs/RELEASE-3.0.0-SHA256SUMS');
});
