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
 * Output:
 *   <out>/tree/            the exact files the host will receive
 *   <out>/release.tar.gz   those files, archived
 *   <out>/manifest.json    commit, checksums, sizes — uploaded last
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const MANIFEST_FORMAT = 1;
export const ARCHIVE_NAME = 'release.tar.gz';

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
  'public/assets/app.js',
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
  } = options;
  if (!outDir) throw new Error('an output directory is required');
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`the commit must be a full 40-character lowercase SHA (got ${JSON.stringify(commit)})`);
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const treeDir = path.join(outDir, 'tree');
  const collected = collectTree(root, treeDir);
  const files = listTree(treeDir);

  const paths = new Set(files.map((entry) => entry.path));
  const missing = REQUIRED_FILES.filter((required) => !paths.has(required));
  if (missing.length > 0) throw new Error(`the release tree is incomplete: ${missing.join(', ')}`);

  const archivePath = createArchive(treeDir, path.join(outDir, ARCHIVE_NAME), tarBin);
  const archiveStat = fs.statSync(archivePath);
  const shippedMigrations = migrationFiles(treeDir);
  const manifest = {
    format: MANIFEST_FORMAT,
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
    const result = packageRelease({
      root: args.root || process.cwd(),
      outDir: args.out,
      commit,
      repository: args.repository || process.env.GITHUB_REPOSITORY || '',
      ref: args.ref || process.env.GITHUB_REF || '',
      workflowRun: args['workflow-run'] || '',
      appVersion: args['app-version'] || '',
      tarBin: args['tar-bin'] || 'tar',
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
