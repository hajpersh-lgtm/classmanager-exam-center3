#!/usr/bin/env node
/*
 * Prepares the built migration artifact for download.
 *
 * Why this exists
 * ---------------
 * Run 51754919457 built and signed the artifact and finished green, but the
 * workflow never handed the tree to `actions/upload-artifact`, so the owner had
 * nothing to download. Uploading is now a workflow step, and this script is the
 * gate in front of it: the artifact is only offered when every file the signed
 * manifest lists is present, its size and sha256 still match, the provenance
 * signature is there, and the tree is the one the run approved.
 *
 * It also writes the small metadata file that ships beside the tree, so the
 * download explains itself without the run's log: commit, artifact id, approval
 * digest, migrations, file count and the signature that makes it eligible.
 *
 * Nothing here executes SQL, reads a database, or contacts the host.
 *
 * Usage (CI, after the build and the host-style verification):
 *   node tools/prepare-migration-download.mjs \
 *     --artifact "$RUNNER_TEMP/migration" \
 *     --metadata "$RUNNER_TEMP/migration-metadata.json" \
 *     --expected-digest "$MANIFEST_DIGEST"
 *
 * Exit code 0 means the artifact is complete and the metadata was written;
 * anything else prints `::error::` lines and leaves no metadata behind.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestDigest, verifyArtifactTree } from '../deploy/cpanel/migration-runner.mjs';

/** The compiled runner every migration artifact must carry. */
export const REQUIRED_RUNNER = 'backend/dist/database/approved-migration-runner.mjs';

const DOWNLOAD_FORMAT = 'classmanager-migration-download';
const DOWNLOAD_SCHEMA = 1;

/**
 * Checks one built artifact and writes its download metadata.
 *
 * Returns `{ ok, problems, metadata }`. The metadata file is written only when
 * `problems` is empty, so a broken artifact can never ship a clean-looking
 * companion file.
 */
export function prepareDownload({ artifactDir, metadataPath, expectedDigest, now = new Date() } = {}) {
  const problems = [];
  const fail = (message) => problems.push(message);

  if (!artifactDir) return { ok: false, problems: ['no artifact directory was given'], metadata: null };
  if (!metadataPath) return { ok: false, problems: ['no metadata path was given'], metadata: null };

  let dirStat;
  try {
    dirStat = fs.statSync(artifactDir);
  } catch {
    return { ok: false, problems: [`the artifact directory ${artifactDir} does not exist`], metadata: null };
  }
  if (!dirStat.isDirectory()) return { ok: false, problems: [`${artifactDir} is not a directory`], metadata: null };

  const manifestPath = path.join(artifactDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, problems: ['the artifact has no manifest.json'], metadata: null };
  }
  const raw = fs.readFileSync(manifestPath, 'utf8');
  if (!raw.trim()) return { ok: false, problems: ['manifest.json is empty'], metadata: null };

  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    return { ok: false, problems: [`manifest.json is not valid JSON: ${error.message}`], metadata: null };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, problems: ['manifest.json is not an object'], metadata: null };
  }

  const provenance = manifest.provenance && typeof manifest.provenance === 'object' ? manifest.provenance : {};
  const signature = typeof provenance.signature === 'string' ? provenance.signature.trim() : '';
  if (!signature) fail('manifest.json carries no provenance signature, so the artifact is not production-eligible');
  if (!provenance.algorithm) fail('manifest.json names no provenance algorithm');
  if (!provenance.keyId) fail('manifest.json names no provenance key id');

  const files = Array.isArray(manifest.files) ? manifest.files : [];
  if (files.length === 0) fail('manifest.json lists no files');
  const migrations = Array.isArray(manifest.migrations) ? manifest.migrations : [];
  if (migrations.length === 0) fail('manifest.json lists no migrations');
  if (!files.some((file) => file && file.path === REQUIRED_RUNNER)) {
    fail(`the artifact does not contain ${REQUIRED_RUNNER}`);
  }
  if (!manifest.artifactId) fail('manifest.json names no artifact id');
  if (!manifest.commit) fail('manifest.json names no commit');

  // Every listed file must be present with the recorded size and sha256, and the
  // tree must carry nothing the manifest does not sign.
  const verdict = verifyArtifactTree(artifactDir, manifest);
  if (!verdict.ok) {
    for (const error of verdict.errors.slice(0, 10)) fail(`the artifact tree is incomplete: ${error}`);
  }

  const digest = manifestDigest(manifest);
  if (!digest) fail('the manifest digest could not be computed');
  if (!expectedDigest) fail('no approved manifest digest was given to compare against');
  else if (digest !== expectedDigest) {
    fail(`the artifact digest ${digest} is not the approved digest ${expectedDigest}`);
  }

  if (problems.length > 0) return { ok: false, problems, metadata: null };

  const payload = provenance.payload && typeof provenance.payload === 'object' ? provenance.payload : {};
  const bytes = files.reduce((total, file) => total + (Number(file.size) || 0), 0);
  const metadata = {
    format: DOWNLOAD_FORMAT,
    schema: DOWNLOAD_SCHEMA,
    artifactId: manifest.artifactId,
    commit: manifest.commit,
    targetDatabase: manifest.targetDatabase || null,
    contentDigest: manifest.contentDigest || null,
    manifestDigest: digest,
    migrations: migrations.map((migration) => (migration && migration.name) || String(migration)),
    files: files.length,
    bytes,
    runner: manifest.runner || REQUIRED_RUNNER,
    provenance: {
      format: provenance.format || null,
      algorithm: provenance.algorithm,
      keyId: provenance.keyId,
      signature,
    },
    run: {
      repository: payload.repository || null,
      workflow: payload.workflow || null,
      ref: payload.ref || null,
      runId: payload.runId || null,
      runAttempt: payload.runAttempt || null,
      actor: payload.actor || null,
      triggeringActor: payload.triggeringActor || null,
      issuedAt: payload.issuedAt || null,
    },
    layout: {
      manifest: 'migration/manifest.json',
      files: 'migration/<path recorded in the manifest>',
      metadata: 'migration-metadata.json',
    },
    verify: `node tools/build-migration-artifact.mjs --verify migration --public-key-file release-signing.pub --repository ${payload.repository || '<owner>/<repo>'}`,
    preparedAt: now.toISOString(),
  };

  fs.mkdirSync(path.dirname(metadataPath), { recursive: true });
  fs.writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
  if (!fs.statSync(metadataPath).size) {
    return { ok: false, problems: [`${metadataPath} was written empty`], metadata: null };
  }
  return { ok: true, problems: [], metadata };
}

/* ------------------------------------------------------------------- CLI */

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      args[key] = true;
      continue;
    }
    args[key] = value;
    index += 1;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.artifact || !args.metadata) {
    console.error('usage: prepare-migration-download.mjs --artifact <dir> --metadata <file> [--expected-digest <sha256>]');
    process.exit(2);
  }
  const result = prepareDownload({
    artifactDir: path.resolve(args.artifact),
    metadataPath: path.resolve(args.metadata),
    expectedDigest: typeof args['expected-digest'] === 'string' ? args['expected-digest'] : '',
  });
  if (!result.ok) {
    for (const problem of result.problems) console.error(`::error::${problem}`);
    console.error(`The migration artifact is not downloadable: ${result.problems.length} problem(s).`);
    process.exit(1);
  }
  const { metadata } = result;
  console.log(
    `Artifact ${metadata.artifactId} is complete: ${metadata.files} files, ` +
      `${metadata.migrations.length} migrations, signed with ${metadata.provenance.algorithm} key ${metadata.provenance.keyId}.`
  );
  console.log(`Metadata written to ${path.resolve(args.metadata)}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
