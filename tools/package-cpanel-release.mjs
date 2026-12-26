#!/usr/bin/env node
/*
 * Packages a built checkout into one cPanel release: a tree, a deterministic
 * tarball and the manifest the on-host agent validates before it touches the
 * application root.
 *
 * The build itself is deploy/cpanel/build.sh (the same script the host runs);
 * this tool only decides which of its outputs travel to production. Everything
 * else — source, tests, docs, the build-only node_modules at the root — stays in
 * the repository.
 *
 * Usage (after deploy/cpanel/build.sh):
 *   node tools/package-cpanel-release.mjs --out /tmp/release \
 *     --commit "$GITHUB_SHA" --repository "$GITHUB_REPOSITORY" --ref "$GITHUB_REF" \
 *     --workflow-run "$GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT"
 *
 * The default channel is `staging`, which produces a package the production
 * agent never applies. Only the owner-gated publish workflow passes
 * `--channel production --provenance-key-file <RELEASE_PROVENANCE_KEY file>`,
 * which adds the Ed25519 provenance block the host verifies before applying.
 *
 * Output:
 *   <out>/tree/            the exact files the host will receive
 *   <out>/release.tar.gz   those files, archived
 *   <out>/manifest.json    channel, commit, checksums, sizes and (production
 *                          only) the signed provenance — uploaded last
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// The canonicalizer and key id must be byte-identical to the ones the host
// agent verifies with, so the signing side imports them from the agent instead
// of keeping a second copy that could drift. Importing has no side effects.
import { canonicalJson, keyIdOf } from '../deploy/cpanel/agent/apply-release.mjs';

/**
 * Manifest format 2 adds the release channel and, on the production channel, a
 * signed provenance block. The host agent refuses format 1 outright, so an
 * older package can never be applied as a production release.
 */
export const MANIFEST_FORMAT = 2;
export const ARCHIVE_NAME = 'release.tar.gz';

export const PRODUCTION_CHANNEL = 'production';
export const RELEASE_CHANNELS = [PRODUCTION_CHANNEL, 'staging'];
export const PRODUCTION_WORKFLOW = '.github/workflows/publish.yml';
export const PROVENANCE_FORMAT = 1;
export const PROVENANCE_SCHEMA = 'cmec-release-provenance/1';
export const PROVENANCE_ALGORITHM = 'ed25519';

/**
 * The runtime tree a Passenger application needs. Keep this in step with the
 * checks in deploy/cpanel/build.sh: a path that is missing here ships a release
 * that boots into a missing file, so the packager refuses an incomplete build.
 */
export const RELEASE_PATHS = [
  'public',
  'backend/dist',
  'backend/node_modules',
  'backend/package.json',
  'src/core',
  'deploy/csp.js',
  'deploy/cpanel/server.js',
];

/** Files the release must contain once the tree is collected. */
export const REQUIRED_FILES = [
  'public/index.html',
  'public/.htaccess',
  'backend/dist/main.js',
  'backend/dist/database/run-migrations.js',
  'deploy/cpanel/server.js',
  'deploy/csp.js',
  'src/core/grading.js',
];

/** Directory names that never travel: symlink farms and package metadata. */
const SKIPPED_DIRECTORIES = new Set(['.bin']);

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/**
 * The digest a provenance signature covers: the canonical JSON of the manifest
 * with its provenance block removed. Changing the archive digest, the file
 * list, the commit or the run id changes this value, so the signature stops
 * verifying — that is what binds the signature to the package.
 */
export function manifestDigest(manifest) {
  const body = { ...manifest };
  delete body.provenance;
  return crypto.createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

/**
 * Signs a production package's provenance with the release key.
 *
 * The key exists only as the `RELEASE_PROVENANCE_KEY` GitHub Actions secret in
 * the owner-gated publish job of the approved workflow. Nothing else — the
 * staging dry run included — can produce this signature, which is why the host
 * agent can trust the package's channel and run identity.
 */
export function signReleaseProvenance(body, provenance = {}) {
  const {
    privateKey,
    repository,
    repositoryOwner,
    workflow = PRODUCTION_WORKFLOW,
    event = 'workflow_dispatch',
    ref,
    runId,
    runAttempt,
    actor,
    triggeringActor,
    issuedAt = new Date().toISOString(),
  } = provenance;
  if (!privateKey || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('a production package needs an Ed25519 release signing key (RELEASE_PROVENANCE_KEY)');
  }
  const missing = Object.entries({ repository, repositoryOwner, ref, runId, runAttempt, actor, triggeringActor })
    .filter(([, value]) => value === undefined || value === null || value === '')
    .map(([name]) => name);
  if (missing.length > 0) throw new Error(`a production package needs provenance ${missing.join(', ')}`);

  const workflowRun = `${runId}/${runAttempt}`;
  if (body.workflowRun !== workflowRun) {
    throw new Error(`the manifest workflowRun ${JSON.stringify(body.workflowRun)} does not match the provenance run ${workflowRun}`);
  }
  const payload = {
    schema: PROVENANCE_SCHEMA,
    channel: PRODUCTION_CHANNEL,
    repository,
    repositoryOwner,
    workflow,
    event,
    ref,
    commit: body.commit,
    runId: String(runId),
    runAttempt: String(runAttempt),
    workflowRun,
    actor,
    triggeringActor,
    archiveSha256: body.archive && body.archive.sha256,
    manifestDigest: manifestDigest(body),
    issuedAt,
  };
  const signature = crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKey);
  return {
    format: PROVENANCE_FORMAT,
    algorithm: PROVENANCE_ALGORITHM,
    keyId: keyIdOf(crypto.createPublicKey(privateKey)),
    payload,
    signature: signature.toString('base64'),
  };
}

/**
 * Copies the runtime subset of `root` into `treeDir`, skipping symlinks (a
 * release is plain files and directories only) and returns what it skipped.
 */
export function collectTree(root, treeDir, releasePaths = RELEASE_PATHS) {
  const skipped = [];
  let files = 0;

  const copyFile = (source, target) => {
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink()) {
      skipped.push(path.relative(root, source).split(path.sep).join('/'));
      return;
    }
    if (!stat.isFile()) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    fs.chmodSync(target, stat.mode & 0o777);
    files += 1;
  };

  const walk = (sourceDir, targetDir) => {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      const source = path.join(sourceDir, entry.name);
      const target = path.join(targetDir, entry.name);
      if (entry.isSymbolicLink()) {
        skipped.push(path.relative(root, source).split(path.sep).join('/'));
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        walk(source, target);
        continue;
      }
      if (entry.isFile()) copyFile(source, target);
    }
  };

  for (const rel of releasePaths) {
    const source = path.join(root, rel);
    if (!fs.existsSync(source)) throw new Error(`the build did not produce ${rel}; run deploy/cpanel/build.sh first`);
    const stat = fs.lstatSync(source);
    if (stat.isDirectory()) walk(source, path.join(treeDir, rel));
    else copyFile(source, path.join(treeDir, rel));
  }
  return { files, skipped };
}

/**
 * Validates the fingerprinted browser entry points from the built public page.
 * The bundle name is content-addressed, so the packager must follow the URL
 * referenced by index.html rather than require the former fixed app.js name.
 */
export function productionFrontendProblem(treeDir) {
  const publicDir = path.join(treeDir, 'public');
  let html;
  try {
    html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  } catch {
    return 'public/index.html is missing';
  }

  // The static-asset cache policy is applied by the application
  // (backend/src/common/static-frontend.ts), which serves these files itself.
  // A release must not carry a second, contradictory web-server rules file.
  if (fs.existsSync(path.join(publicDir, 'assets', '.htaccess'))) {
    return 'public/assets/.htaccess must not ship: the application sets asset cache headers itself';
  }

  const appMatch = /<script src="\/assets\/(app\.[a-f0-9]{16}\.js)"><\/script>/.exec(html);
  if (!appMatch) return 'public/index.html does not reference a fingerprinted app bundle';
  const appPath = path.join(publicDir, 'assets', appMatch[1]);
  if (!fs.existsSync(appPath) || !fs.statSync(appPath).isFile()) {
    return 'public/index.html references a missing app bundle: ' + appMatch[1];
  }

  const recoveryMatch = /<script src="\/assets\/(recovery-token\.[a-f0-9]{16}\.js)"><\/script>/.exec(html);
  if (!recoveryMatch) return 'public/index.html does not reference a fingerprinted early recovery asset';
  const recoveryPath = path.join(publicDir, 'assets', recoveryMatch[1]);
  if (!fs.existsSync(recoveryPath) || !fs.statSync(recoveryPath).isFile()) {
    return 'public/index.html references a missing early recovery asset: ' + recoveryMatch[1];
  }

  const bundle = fs.readFileSync(appPath, 'utf8');
  const katexMatch = /\/assets\/(katex\.[a-f0-9]{16}\.js)/.exec(bundle);
  if (!katexMatch) return 'the production app bundle does not reference a fingerprinted deferred KaTeX asset';
  const katexPath = path.join(publicDir, 'assets', katexMatch[1]);
  if (!fs.existsSync(katexPath) || !fs.statSync(katexPath).isFile()) {
    return 'the production app bundle references a missing deferred KaTeX asset: ' + katexMatch[1];
  }

  const brandAssets = [...bundle.matchAll(/\/assets\/(brand-(?:logo|icon)\.[a-f0-9]{16}\.png)/g)]
    .map((match) => match[1]);
  const uniqueBrandAssets = [...new Set(brandAssets)];
  if (uniqueBrandAssets.length !== 2) {
    return 'the production app bundle does not reference both fingerprinted Xdars brand PNG assets';
  }
  for (const filename of uniqueBrandAssets) {
    const assetPath = path.join(publicDir, 'assets', filename);
    if (!fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) {
      return 'the production app bundle references a missing brand asset: ' + filename;
    }
  }

  let cachePolicy;
  try {
    cachePolicy = fs.readFileSync(path.join(publicDir, '.htaccess'), 'utf8');
  } catch {
    return 'public/.htaccess is missing the LiteSpeed static cache policy';
  }
  const fingerprintMatcher = String.raw`FilesMatch "\.[a-f0-9]{16}\.`;
  if (
    !cachePolicy.includes('Header set Cache-Control "no-cache"') ||
    !cachePolicy.includes('Header set Cache-Control "public, max-age=31536000, immutable"') ||
    !cachePolicy.includes(fingerprintMatcher)
  ) {
    return 'public/.htaccess is missing the required static cache rules';
  }
  return null;
}

/** Every regular file under `dir`, as sorted release paths with digests. */
export function listTree(dir) {
  const entries = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`the release tree contains a symbolic link: ${absolute}`);
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      if (!entry.isFile()) throw new Error(`the release tree contains a special file: ${absolute}`);
      const stat = fs.statSync(absolute);
      entries.push({
        path: path.relative(dir, absolute).split(path.sep).join('/'),
        sha256: sha256File(absolute),
        size: stat.size,
        mode: stat.mode & 0o777,
      });
    }
  };
  walk(dir);
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Creates the tarball with stable metadata so two identical trees match. */
export function createArchive(treeDir, outFile, tarBin = 'tar') {
  const result = spawnSync(
    tarBin,
    ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-czf', outFile, '-C', treeDir, '.'],
    { encoding: 'utf8' },
  );
  if (result.error) throw new Error(`tar could not run: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`tar failed (${result.status}): ${(result.stderr || '').trim()}`);
  return outFile;
}

/**
 * The compiled migrations the release carries, as release-relative paths.
 * The publish workflow diffs this list against the deployed baseline instead of
 * counting every migration in the package; nothing here ever runs them.
 */
export function migrationFiles(treeDir) {
  const dir = path.join(treeDir, 'backend', 'dist', 'database', 'migrations');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => `backend/dist/database/migrations/${name}`);
}

/** Counts the compiled migrations the release carries (never runs them). */
export function countMigrations(treeDir) {
  return migrationFiles(treeDir).length;
}

export function packageRelease(options) {
  const {
    root = process.cwd(),
    outDir,
    commit,
    repository = '',
    ref = '',
    workflowRun = '',
    appVersion = '',
    tarBin = 'tar',
    channel = 'staging',
    provenance = null,
  } = options;
  if (!outDir) throw new Error('an output directory is required');
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`the commit must be a full 40-character lowercase SHA (got ${JSON.stringify(commit)})`);
  }
  if (!RELEASE_CHANNELS.includes(channel)) {
    throw new Error(`the channel must be ${RELEASE_CHANNELS.join(' or ')} (got ${JSON.stringify(channel)})`);
  }
  // The safe default is staging: a package built without an explicit channel is
  // never production-eligible, and a production package must carry a signature.
  if (channel === PRODUCTION_CHANNEL && !provenance) {
    throw new Error('a production package needs a signed provenance block; pass the release signing key and the run identity');
  }
  if (channel !== PRODUCTION_CHANNEL && provenance) {
    throw new Error('a staging package must not carry production provenance; it is never production-eligible');
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const treeDir = path.join(outDir, 'tree');
  const collected = collectTree(root, treeDir);
  const files = listTree(treeDir);

  const paths = new Set(files.map((entry) => entry.path));
  const missing = REQUIRED_FILES.filter((required) => !paths.has(required));
  if (missing.length > 0) throw new Error(`the release tree is incomplete: ${missing.join(', ')}`);
  const frontendProblem = productionFrontendProblem(treeDir);
  if (frontendProblem) throw new Error('the release frontend is incomplete: ' + frontendProblem);

  const archivePath = createArchive(treeDir, path.join(outDir, ARCHIVE_NAME), tarBin);
  const archiveStat = fs.statSync(archivePath);
  const shippedMigrations = migrationFiles(treeDir);
  const body = {
    format: MANIFEST_FORMAT,
    channel,
    commit,
    repository,
    ref,
    appVersion,
    node: process.version,
    builtAt: new Date().toISOString(),
    workflowRun,
    containsMigrations: shippedMigrations.length > 0,
    migrations: shippedMigrations.length,
    migrationFiles: shippedMigrations,
    archive: { name: ARCHIVE_NAME, sha256: sha256File(archivePath), size: archiveStat.size },
    fileCount: files.length,
    skippedLinks: collected.skipped.length,
    files,
  };
  const manifest = channel === PRODUCTION_CHANNEL ? { ...body, provenance: signReleaseProvenance(body, provenance) } : body;
  const manifestPath = path.join(outDir, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { outDir, treeDir, archivePath, manifestPath, manifest };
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

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const commit = args.commit || process.env.GITHUB_SHA || '';
    const repository = args.repository || process.env.GITHUB_REPOSITORY || '';
    const ref = args.ref || process.env.GITHUB_REF || '';
    const channel = typeof args.channel === 'string' ? args.channel : 'staging';
    let provenance = null;
    if (channel !== PRODUCTION_CHANNEL && args['provenance-key-file']) {
      // Signing a staging package would only make the refusal confusing: it is
      // never production-eligible, whatever it carries.
      throw new Error('--provenance-key-file is only valid with --channel production; a staging package is never signed');
    }
    if (channel === PRODUCTION_CHANNEL) {
      // The private key is the RELEASE_PROVENANCE_KEY secret, written to a
      // 0600 file by the publish job for the length of the run.
      const keyFile = args['provenance-key-file'];
      if (!keyFile) throw new Error('a production package requires --provenance-key-file');
      provenance = {
        privateKey: crypto.createPrivateKey(fs.readFileSync(keyFile)),
        repository,
        repositoryOwner: process.env.GITHUB_REPOSITORY_OWNER || '',
        workflow: args['provenance-workflow'] || PRODUCTION_WORKFLOW,
        event: args['provenance-event'] || 'workflow_dispatch',
        ref,
        runId: process.env.GITHUB_RUN_ID || '',
        runAttempt: process.env.GITHUB_RUN_ATTEMPT || '',
        actor: process.env.GITHUB_ACTOR || '',
        triggeringActor: process.env.GITHUB_TRIGGERING_ACTOR || '',
      };
    }
    const result = packageRelease({
      root: args.root || process.cwd(),
      outDir: args.out,
      commit,
      repository,
      ref,
      workflowRun: args['workflow-run'] || '',
      appVersion: args['app-version'] || '',
      tarBin: args['tar-bin'] || 'tar',
      channel,
      provenance,
    });
    process.stdout.write(
      `${JSON.stringify({
        archive: result.archivePath,
        manifest: result.manifestPath,
        commit,
        files: result.manifest.fileCount,
        bytes: result.manifest.archive.size,
        sha256: result.manifest.archive.sha256,
        skippedLinks: result.manifest.skippedLinks,
      })}\n`,
    );
  } catch (error) {
    process.stderr.write(`package-cpanel-release: ${error && error.message ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
