#!/usr/bin/env node
/*
 * GitHub Release gate for Xdars — source releases only, never a deployment.
 *
 * The only thing this gate can publish is a record in APPROVED_RELEASES: one
 * version, one commit, one SHA-256 per artifact, one committed manifest. The
 * `version` input selects a record; it can never invent one, so the workflow
 * cannot silently publish a different commit or a different version.
 *
 * The module performs no network I/O. The caller supplies the only two facts
 * that need the GitHub API — the SHA(s) of refs/tags/<tag> and whether the
 * release already exists — and everything else is read from the checkout and
 * checked here. That keeps the whole gate testable without a token, a
 * repository or a network.
 *
 * It knows nothing about deployment: there is no FTP, no host, no deploy
 * script and no deployment credential anywhere in this file.
 *
 * Exit behaviour when run as a script:
 *   0 — every check passed (or the requested report was written).
 *   1 — a check failed; nothing was tagged or published, and the reason is
 *       printed as a GitHub Actions error annotation.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, '..');

/** The original commit Xdars 3.0.0 was reviewed and packaged from. */
export const RELEASE_COMMIT_SHA = '68c062562459320064ebd8e56a9f20ceada70660';

/**
 * Every release this workflow may ever publish. A version that is not listed
 * here cannot be released: adding one is a reviewed code change, not an input.
 */
export const APPROVED_RELEASES = {
  '3.0.0': {
    commit: RELEASE_COMMIT_SHA,
    manifest: 'docs/RELEASE-3.0.0-SHA256SUMS',
    artifacts: [
      {
        path: 'dist/Xdars_v3.0.0.html',
        sha256: '9469c3cdec3961b1cfa5b11cdcb51ba8ddda3282d416b739f81bac3af8632b18',
      },
      {
        path: 'dist/xdars-3.0.0.zip',
        sha256: 'b9cbc7430e0cd304b00b1a79fbca6f96a092aa4cc325c97c725508dc534ec72b',
      },
    ],
  },
  '3.0.1': {
    commit: 'e4dde1b43dd89c80c359738a002eb44455cb4857',
    manifest: 'docs/RELEASE-3.0.1-SHA256SUMS',
    artifacts: [
      {
        path: 'dist/Xdars_v3.0.1.html',
        sha256: '241829be1a607f54e885558ea521f9eb62090f16af02b0e03b26211c241e3b52',
      },
      {
        path: 'dist/xdars-3.0.1.zip',
        sha256: 'ca9504c0c83357a04d68e002002a9459fc87402a5cf51a63aa3d67cfc71787eb',
      },
    ],
  },
};

export const STAGES = ['inputs', 'commit', 'artifacts', 'manifest', 'existing'];

export function tagFor(version) {
  return `v${version}`;
}

export function isSha(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

export function isDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/** The approved record for a version, or null. Never a default. */
export function releaseFor(version) {
  return Object.prototype.hasOwnProperty.call(APPROVED_RELEASES, version)
    ? APPROVED_RELEASES[version]
    : null;
}

/* -------------------------------------------------------------- validation */

export function validateInputs({ version, expectedCommitSha } = {}) {
  const errors = [];
  if (!releaseFor(version)) {
    errors.push(
      `version ${JSON.stringify(version ?? null)} has no approved release record; ` +
        `approved: ${Object.keys(APPROVED_RELEASES).join(', ') || '(none)'}`,
    );
  }
  if (!isSha(expectedCommitSha)) {
    errors.push('expected_commit_sha must be a full 40-character lowercase commit SHA');
  }
  return errors;
}

export function validateCommit({ version, expectedCommitSha, headSha } = {}) {
  const record = releaseFor(version);
  if (!record) return ['no approved release record for this version'];
  const errors = [];
  if (!isSha(headSha)) {
    errors.push(`checked-out HEAD ${JSON.stringify(headSha ?? null)} is not a full commit SHA`);
  }
  if (headSha !== expectedCommitSha) {
    errors.push(`HEAD ${headSha} does not match expected_commit_sha ${expectedCommitSha}`);
  }
  if (expectedCommitSha !== record.commit) {
    errors.push(
      `expected_commit_sha ${expectedCommitSha} is not the approved release commit ${record.commit}`,
    );
  }
  if (isSha(headSha) && headSha !== record.commit) {
    errors.push(`HEAD ${headSha} is not the approved release commit ${record.commit}`);
  }
  return errors;
}

export function validateArtifacts({ version, artifacts } = {}) {
  const record = releaseFor(version);
  if (!record) return ['no approved release record for this version'];
  if (!Array.isArray(artifacts)) return ['the artifact list was not computed'];
  const errors = [];
  const byPath = new Map(artifacts.map((artifact) => [artifact.path, artifact]));
  for (const approved of record.artifacts) {
    const found = byPath.get(approved.path);
    if (!found) {
      errors.push(`artifact ${approved.path} was not checked`);
      continue;
    }
    if (found.exists === false) {
      errors.push(`artifact ${approved.path} does not exist in the checkout`);
      continue;
    }
    if (!isDigest(found.sha256)) {
      errors.push(`artifact ${approved.path} has no SHA-256`);
      continue;
    }
    if (found.sha256 !== approved.sha256) {
      errors.push(
        `artifact ${approved.path} SHA-256 ${found.sha256} does not match the approved ${approved.sha256}`,
      );
    }
  }
  for (const artifact of artifacts) {
    if (!record.artifacts.some((approved) => approved.path === artifact.path)) {
      errors.push(`artifact ${artifact.path} is not part of the approved release`);
    }
  }
  return errors;
}

/** `sha256sum`-style manifest: `<sha256>  <path>`, `#` comments ignored. */
export function parseManifest(text) {
  const entries = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([0-9a-f]{64})\s+\*?(.+?)\s*$/);
    if (match) entries.set(match[2].replace(/^\.\//, ''), match[1]);
  }
  return entries;
}

export function validateManifest({ version, manifestText } = {}) {
  const record = releaseFor(version);
  if (!record) return ['no approved release record for this version'];
  if (typeof manifestText !== 'string' || !manifestText.trim()) {
    return [`the release manifest ${record.manifest} is missing or empty`];
  }
  const entries = parseManifest(manifestText);
  const errors = [];
  for (const approved of record.artifacts) {
    const listed = entries.get(approved.path);
    if (!listed) {
      errors.push(`manifest ${record.manifest} does not list ${approved.path}`);
    } else if (listed !== approved.sha256) {
      errors.push(
        `manifest ${record.manifest} lists ${approved.path} as ${listed}, approved ${approved.sha256}`,
      );
    }
  }
  return errors;
}

export function validateExisting({ version, tagShas, releaseExists } = {}) {
  const record = releaseFor(version);
  if (!record) return ['no approved release record for this version'];
  const tag = tagFor(version);
  const errors = [];
  if (typeof releaseExists !== 'boolean') {
    errors.push(`existence of the GitHub Release ${tag} was not checked`);
  } else if (releaseExists) {
    errors.push(`the GitHub Release ${tag} already exists; refusing to touch it`);
  }
  if (!Array.isArray(tagShas)) {
    errors.push(`existence of the tag ${tag} was not checked`);
  } else if (tagShas.length > 0) {
    errors.push(
      `the tag ${tag} already exists (${tagShas.join(', ')}); a tag is never overwritten or force-updated`,
    );
  }
  return errors;
}

/**
 * Run every stage in order and stop at the first that fails, so the report
 * names the exact check that refused the release.
 */
export function evaluateRelease(context = {}) {
  const version = context.version;
  const record = releaseFor(version);
  const base = { version, tag: tagFor(version), commit: record ? record.commit : null };
  const checks = {
    inputs: () => validateInputs(context),
    commit: () => validateCommit(context),
    artifacts: () => validateArtifacts(context),
    manifest: () => validateManifest(context),
    existing: () => validateExisting(context),
  };
  for (const stage of STAGES) {
    const errors = checks[stage]();
    if (errors.length > 0) return { ok: false, stage, errors, ...base };
  }
  return { ok: true, stage: 'complete', errors: [], ...base };
}

/* ---------------------------------------------------------------- checkout */

/** Hash the approved artifacts from a checkout; a missing file is reported. */
export function hashArtifacts(root, version) {
  const record = releaseFor(version);
  if (!record) return [];
  return record.artifacts.map((approved) => {
    try {
      const bytes = readFileSync(join(root, approved.path));
      return {
        path: approved.path,
        exists: true,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    } catch {
      return { path: approved.path, exists: false, size: 0, sha256: '' };
    }
  });
}

export function readManifest(root, version) {
  const record = releaseFor(version);
  if (!record) return '';
  try {
    return readFileSync(join(root, record.manifest), 'utf8');
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ output */

export function tagMessage({ version } = {}) {
  const record = releaseFor(version);
  if (!record) return '';
  return [
    `Xdars v${version}`,
    '',
    `Approved source release of commit ${record.commit}.`,
    `Artifacts and their SHA-256 are recorded in ${record.manifest}.`,
    'This tag is a source release; it is not a deployment.',
  ].join('\n');
}

export function releaseNotes({ version } = {}) {
  const record = releaseFor(version);
  if (!record) return '';
  const rows = record.artifacts
    .map((artifact) => `| \`${artifact.path}\` | \`${artifact.sha256}\` |`)
    .join('\n');
  return [
    `## Xdars v${version}`,
    '',
    'Source release of the verified Xdars ' + version + ' artifacts.',
    'Nothing here is a deployment: no server, database, migration or configuration is touched.',
    '',
    `- Commit: \`${record.commit}\``,
    `- Manifest: \`${record.manifest}\``,
    '',
    '### Artifacts and SHA-256',
    '',
    '| Artifact | SHA-256 |',
    '| --- | --- |',
    rows,
    '',
    'Verify the committed artifacts with:',
    '',
    '```sh',
    `sha256sum -c ${record.manifest}`,
    '```',
    '',
  ].join('\n');
}

/**
 * The exact state after a failed run, and a recovery path that never
 * force-updates or silently deletes a tag.
 */
export function failureState({ version, commitSha, tagShas, releaseExists } = {}) {
  const tag = tagFor(version);
  const tags = Array.isArray(tagShas) ? tagShas : [];
  const hasTag = tags.length > 0;
  if (releaseExists && hasTag) {
    return {
      state: 'complete',
      summary: `tag ${tag} (${tags.join(', ')}) and the GitHub Release both exist.`,
      recovery:
        'Nothing is left to create. Verify the release page lists both artifacts with the approved SHA-256 before announcing it.',
    };
  }
  if (releaseExists && !hasTag) {
    return {
      state: 'release-without-tag',
      summary: `the GitHub Release ${tag} exists but the tag was not found.`,
      recovery:
        'Stop and inspect the release by hand. This state is not produced by this workflow, so it must not be repaired automatically.',
    };
  }
  if (hasTag) {
    return {
      state: 'tag-only',
      summary: `tag ${tag} exists (${tags.join(', ')}) but the GitHub Release was not created.`,
      recovery:
        `A tag is never force-updated or deleted automatically. Confirm the tag points at ${commitSha}, then finish the release against it: ` +
        `gh release create ${tag} --verify-tag --title "Xdars v${version}" --notes-file <notes> ${releaseFor(version)?.artifacts.map((a) => a.path).join(' ') || '<artifacts>'}. ` +
        'If the tag itself is wrong, delete it deliberately as the repository owner (git push origin :refs/tags/' +
        `${tag}) and re-run this workflow.`,
    };
  }
  return {
    state: 'nothing-created',
    summary: `neither the tag ${tag} nor the GitHub Release exists.`,
    recovery: `Nothing was published. Fix the reported cause and re-run this workflow for commit ${commitSha}; the gate starts from a clean state.`,
  };
}

/** Check the published release against the approved record. */
export function assertPublished({ version, release, artifacts } = {}) {
  const record = releaseFor(version);
  if (!record) return ['no approved release record for this version'];
  if (!release) return ['the GitHub Release could not be read back'];
  const tag = tagFor(version);
  const errors = [];
  if (release.tag_name !== tag) {
    errors.push(`release tag ${release.tag_name} is not ${tag}`);
  }
  if (release.draft) errors.push('the release is still a draft');
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const local = Array.isArray(artifacts) ? artifacts : [];
  for (const approved of record.artifacts) {
    const name = approved.path.split('/').pop();
    const asset = assets.find((candidate) => candidate.name === name);
    if (!asset) {
      errors.push(`release asset ${name} is missing`);
      continue;
    }
    const file = local.find((candidate) => candidate.path === approved.path);
    if (file && Number(asset.size) !== Number(file.size)) {
      errors.push(
        `release asset ${name} is ${asset.size} bytes, the verified file is ${file.size}`,
      );
    }
    if (asset.digest && asset.digest !== `sha256:${approved.sha256}`) {
      errors.push(
        `release asset ${name} digest ${asset.digest} does not match sha256:${approved.sha256}`,
      );
    }
  }
  return errors;
}

/* --------------------------------------------------------------------- CLI */

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      index += 1;
    }
  }
  return args;
}

function parseTagShas(raw) {
  if (raw === undefined) return null;
  try {
    const value = JSON.parse(String(raw));
    return Array.isArray(value) ? value.map(String) : null;
  } catch {
    return null;
  }
}

function parseBoolean(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

function writeSummary(text, file) {
  const target = file || process.env.GITHUB_STEP_SUMMARY;
  if (target) appendFileSync(target, `${text}\n`);
  else console.log(text);
}

function fail(errors, stage) {
  for (const error of errors) console.error(`::error::${error}`);
  console.error(`::error::release gate refused at stage "${stage}"; nothing was tagged or published.`);
  process.exitCode = 1;
}

function commandVerify(args) {
  const version = args.version === true ? '' : String(args.version ?? '');
  const root = args.root && args.root !== true ? String(args.root) : REPO_ROOT;
  const context = {
    version,
    expectedCommitSha: args['expected-commit-sha'] === true ? '' : String(args['expected-commit-sha'] ?? ''),
    headSha: args['head-sha'] === true ? '' : String(args['head-sha'] ?? ''),
    artifacts: hashArtifacts(root, version),
    manifestText: readManifest(root, version),
    tagShas: parseTagShas(args['tag-shas']),
    releaseExists: parseBoolean(args['release-exists']),
  };
  const result = evaluateRelease(context);
  if (!result.ok) {
    fail(result.errors, result.stage);
    return;
  }
  const lines = [
    `### Release gate passed for v${version}`,
    '',
    `- Commit: \`${result.commit}\``,
    `- Tag: \`${result.tag}\` (absent)`,
    `- GitHub Release \`${result.tag}\`: absent`,
    '',
    '| Artifact | Bytes | SHA-256 |',
    '| --- | --- | --- |',
    ...context.artifacts.map(
      (artifact) => `| \`${artifact.path}\` | ${artifact.size} | \`${artifact.sha256}\` |`,
    ),
  ];
  writeSummary(lines.join('\n'), args['summary-file'] && args['summary-file'] !== true ? String(args['summary-file']) : null);
  console.log(JSON.stringify({ ok: true, version, commit: result.commit, tag: result.tag }, null, 2));
}

function commandNotes(args) {
  const version = args.version === true ? '' : String(args.version ?? '');
  if (!releaseFor(version)) {
    fail([`version ${JSON.stringify(version)} has no approved release record`], 'inputs');
    return;
  }
  const notes = releaseNotes({ version });
  if (args.out && args.out !== true) writeFileSync(String(args.out), notes);
  else process.stdout.write(notes);
}

function commandTagMessage(args) {
  const version = args.version === true ? '' : String(args.version ?? '');
  if (!releaseFor(version)) {
    fail([`version ${JSON.stringify(version)} has no approved release record`], 'inputs');
    return;
  }
  process.stdout.write(`${tagMessage({ version })}\n`);
}

function commandFailureState(args) {
  const version = args.version === true ? '' : String(args.version ?? '');
  const state = failureState({
    version,
    commitSha: args['commit-sha'] === true ? '' : String(args['commit-sha'] ?? ''),
    tagShas: parseTagShas(args['tag-shas']) || [],
    releaseExists: parseBoolean(args['release-exists']) === true,
  });
  const text = [
    `### Release run failed: ${state.state}`,
    '',
    state.summary,
    '',
    `**Safe recovery:** ${state.recovery}`,
  ].join('\n');
  writeSummary(text, args['summary-file'] && args['summary-file'] !== true ? String(args['summary-file']) : null);
  console.error(`::error::${state.state}: ${state.summary}`);
  console.error(`::error::safe recovery: ${state.recovery}`);
}

function commandAssertPublished(args) {
  const version = args.version === true ? '' : String(args.version ?? '');
  const root = args.root && args.root !== true ? String(args.root) : REPO_ROOT;
  let release = null;
  try {
    release = JSON.parse(readFileSync(String(args['release-json']), 'utf8'));
  } catch {
    fail(['the GitHub Release could not be read back'], 'publish');
    return;
  }
  const errors = assertPublished({ version, release, artifacts: hashArtifacts(root, version) });
  if (errors.length > 0) {
    fail(errors, 'publish');
    return;
  }
  const record = releaseFor(version);
  writeSummary(
    [
      `### Published v${version}`,
      '',
      `- Tag: \`${tagFor(version)}\` at \`${record.commit}\``,
      `- Assets: ${record.artifacts.map((artifact) => `\`${artifact.path.split('/').pop()}\``).join(', ')}`,
      '',
      'Both assets are present at the verified size; nothing was deployed.',
    ].join('\n'),
    args['summary-file'] && args['summary-file'] !== true ? String(args['summary-file']) : null,
  );
  console.log(JSON.stringify({ ok: true, version, tag: tagFor(version) }, null, 2));
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (command) {
    case 'verify':
      return commandVerify(args);
    case 'notes':
      return commandNotes(args);
    case 'tag-message':
      return commandTagMessage(args);
    case 'failure-state':
      return commandFailureState(args);
    case 'assert-published':
      return commandAssertPublished(args);
    default:
      console.error(
        'usage: github-release.mjs <verify|notes|tag-message|failure-state|assert-published> [options]',
      );
      process.exitCode = 1;
      return undefined;
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((error) => {
    console.error(`::error::github-release failed: ${error.message}`);
    process.exitCode = 1;
  });
}
