#!/usr/bin/env node
/*
 * Builds the migration artifact: the one thing the host-side migration runner
 * is allowed to execute.
 *
 * Why a separate artifact instead of the release package
 * ------------------------------------------------------
 * The release package is applied by the Host Agent, which has no migration
 * command and must keep none: code publishing and schema change stay two
 * independent, separately approved stages. This artifact carries only what a
 * migration needs — the compiled TypeORM registry, the compiled data source it
 * runs against, the dependency closure those two import, and the official
 * runner — never the application's HTTP surface.
 *
 * What makes it trustworthy
 * -------------------------
 *   - it is built from one commit, and the provenance block (signed with the
 *     same Ed25519 release key the host already trusts) names that commit, this
 *     workflow, the owner who dispatched it, and the digest of the file list;
 *   - every file carries its sha256 and size, and the runner refuses a tree that
 *     is missing a file, has an extra file, or has a byte changed;
 *   - the target database is signed into the manifest, so an artifact built for
 *     `xdars_exam` cannot be pointed at another database.
 *
 * Usage (CI, after `npm run build` in backend/):
 *   node tools/build-migration-artifact.mjs --out dist/migration \
 *     --commit "$GITHUB_SHA" --repository "$GITHUB_REPOSITORY" --ref "$GITHUB_REF" \
 *     --run-id "$GITHUB_RUN_ID" --run-attempt "$GITHUB_RUN_ATTEMPT" \
 *     --actor "$GITHUB_ACTOR" --triggering-actor "$GITHUB_TRIGGERING_ACTOR" \
 *     --provenance-key-file "$RUNNER_TEMP/release-signing.key"
 *
 * Verify a built artifact without building anything:
 *   node tools/build-migration-artifact.mjs --verify dist/migration \
 *     --public-key-file release-signing.pub --repository hajpersh-lgtm/classmanager-exam-center3
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ARTIFACT_CHANNEL,
  ARTIFACT_FORMAT,
  ARTIFACT_SCHEMA,
  DEFAULT_RELEASE_REPOSITORY,
  MIGRATION_WORKFLOW,
  PROVENANCE_ALGORITHM,
  PROVENANCE_FORMAT,
  PROVENANCE_SCHEMA,
  TARGET_DATABASE,
  canonicalJson,
  keyIdOf,
  manifestDigest,
  manifestProblems,
  verifyArtifactTree,
  verifyProvenance,
} from '../deploy/cpanel/migration-runner.mjs';

/** The compiled files a migration run needs, relative to backend/dist. */
export const ARTIFACT_DIST_PATHS = ['database', 'config.js', 'version.js'];
/** Where the runner sits inside the artifact, relative to backend/dist. */
export const RUNNER_PATH = 'database/approved-migration-runner.mjs';
/** Packages the compiled registry needs even when no file imports them by name. */
export const DEPENDENCY_ROOTS = ['typeorm', 'pg', 'reflect-metadata'];
/**
 * The shared engine the compiled tree loads at import time.
 *
 * Several migrations and `dist/shared/engine.js` read `src/core/*.js` from the
 * repository root, and those paths are built at runtime, so the import scan
 * below cannot see them. An artifact without them only loads where the
 * application happens to sit above it (or where `CMEC_REPO_ROOT` points at a
 * checkout), and it would then run whatever engine that checkout has instead of
 * the one this artifact is signed with. Copying the core in makes the tree
 * self-contained and puts the exact engine under the signed digest.
 */
export const ARTIFACT_CORE_PATHS = ['src/core'];
const SKIPPED_EXTENSIONS = new Set(['.map', '.d.ts']);

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function copyFile(source, target, mode = 0o644) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  fs.chmodSync(target, mode);
}

function walkFiles(root, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name === '.bin') continue;
      files.push(...walkFiles(root, rel));
      continue;
    }
    if (!entry.isFile()) continue;
    if (SKIPPED_EXTENSIONS.has(path.extname(entry.name))) continue;
    files.push(rel);
  }
  return files;
}

/**
 * Resolves a package the way Node does, inside the lockfile's own layout:
 * the nearest `node_modules/<name>` walking up from the importing package.
 */
export function resolvePackage(packages, fromPath, name) {
  let base = fromPath;
  for (;;) {
    const candidate = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
    if (packages[candidate]) return candidate;
    const marker = base.lastIndexOf('/node_modules/');
    if (marker !== -1) {
      base = base.slice(0, marker);
      continue;
    }
    if (base.startsWith('node_modules/')) {
      base = '';
      continue;
    }
    return null;
  }
}

/** Bare module specifiers a set of compiled files imports. */
export function bareImports(files) {
  const found = new Set();
  const pattern = /(?:require\(\s*|from\s*|import\(\s*)['"]([^'"]+)['"]/g;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) continue;
      found.add(specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]);
    }
  }
  return [...found].sort();
}

/**
 * The packages a migration run needs, resolved from the lockfile rather than
 * from a second `npm install`: the versions are the ones the release was built
 * and tested with, and the host needs no network to run it.
 */
export function dependencyClosure(lock, roots) {
  const packages = (lock && lock.packages) || {};
  const closure = new Set();
  const queue = [];
  for (const name of roots) {
    const resolved = resolvePackage(packages, '', name);
    if (!resolved) throw new Error(`the lockfile does not contain ${name}`);
    queue.push(resolved);
  }
  while (queue.length > 0) {
    const current = queue.shift();
    if (closure.has(current)) continue;
    closure.add(current);
    const entry = packages[current] || {};
    const names = [...Object.keys(entry.dependencies || {}), ...Object.keys(entry.optionalDependencies || {})];
    for (const name of names) {
      const resolved = resolvePackage(packages, current, name);
      if (resolved && !closure.has(resolved)) queue.push(resolved);
    }
  }
  return [...closure].sort();
}

/**
 * Every compiled file the migration surface needs: the roots, everything they
 * `require` relatively, and everything those require. A migration that imports
 * `../../shared/engine` is part of the run, so following the relative edges is
 * what keeps the artifact complete without shipping the whole application.
 */
export function collectDistClosure(distDir, roots) {
  const files = new Set();
  const queue = roots.map((rel) => path.join(distDir, rel));
  while (queue.length > 0) {
    const absolute = queue.shift();
    if (!fs.existsSync(absolute)) throw new Error(`the build did not produce ${absolute}`);
    const stat = fs.statSync(absolute);
    if (stat.isDirectory()) {
      for (const file of walkFiles(absolute)) queue.push(path.join(absolute, file));
      continue;
    }
    if (files.has(absolute)) continue;
    files.add(absolute);
    const text = fs.readFileSync(absolute, 'utf8');
    for (const match of text.matchAll(/(?:require\(\s*|from\s*|import\(\s*)['"](\.[^'"]+)['"]/g)) {
      const target = path.resolve(path.dirname(absolute), match[1]);
      const resolved = [target, `${target}.js`, path.join(target, 'index.js')]
        .find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
      if (resolved) queue.push(resolved);
    }
  }
  return [...files].sort();
}

/** Every file in the artifact with its digest, size and mode. */
export function listArtifactFiles(treeDir) {
  return walkFiles(treeDir)
    .sort()
    .map((rel) => {
      const absolute = path.join(treeDir, rel);
      const stat = fs.statSync(absolute);
      return { path: rel, sha256: sha256(fs.readFileSync(absolute)), size: stat.size, mode: stat.mode & 0o777 };
    });
}

/** The digest of everything the artifact contains, independent of its manifest. */
export function contentDigestOf({ commit, targetDatabase, migrations, files, dependencies }) {
  return sha256(Buffer.from(canonicalJson({ commit, targetDatabase, migrations, files, dependencies }), 'utf8'));
}

function loadMigrations(distDir) {
  const registry = path.join(distDir, 'database/migrations/index.js');
  if (!fs.existsSync(registry)) throw new Error(`${registry} is missing; run the backend build first`);
  // The registry is compiled CommonJS; a dynamic import is enough to read it.
  const loaded = requireModule(registry);
  if (!Array.isArray(loaded.MIGRATIONS) || loaded.MIGRATIONS.length === 0) throw new Error('the compiled registry exports no migrations');
  // A TypeORM migration class carries its timestamp in the name
  // (`InitialSchema1700000000000`) while the file is `<timestamp>-<Name>.js`,
  // so the file is matched by the name with the timestamp removed.
  const migrationsDir = path.join(distDir, 'database/migrations');
  const files = fs.readdirSync(migrationsDir).filter((file) => file.endsWith('.js'));
  return loaded.MIGRATIONS.map((migration) => {
    const name = migration && migration.name;
    if (typeof name !== 'string' || !name) throw new Error('a compiled migration has no name');
    const bare = name.replace(/\d+$/, '');
    const file = files.find((candidate) => candidate.replace(/^\d+-/, '').replace(/\.js$/, '') === bare);
    if (!file) throw new Error(`the compiled migration ${name} has no file`);
    return {
      name,
      file: `backend/dist/database/migrations/${file}`,
      sha256: sha256(fs.readFileSync(path.join(migrationsDir, file))),
    };
  });
}

function requireModule(file) {
  return createRequire(import.meta.url)(file);
}

/**
 * Builds one artifact directory: `tree/`, `manifest.json`, and nothing else.
 *
 * The manifest is written last, exactly like the release upload writes it last:
 * a directory without a manifest is never accepted by the runner.
 */
export function buildMigrationArtifact(options) {
  const {
    root = process.cwd(),
    outDir,
    commit,
    repository = DEFAULT_RELEASE_REPOSITORY,
    repositoryOwner = repository.split('/')[0],
    workflow = MIGRATION_WORKFLOW,
    ref = 'refs/heads/main',
    runId = 'local',
    runAttempt = '1',
    actor = repositoryOwner,
    triggeringActor = actor,
    targetDatabase = TARGET_DATABASE,
    privateKey,
    distDir = path.join(root, 'backend/dist'),
    nodeModulesDir = path.join(root, 'backend/node_modules'),
    lockfile = path.join(root, 'backend/package-lock.json'),
    runnerFile = path.join(root, 'deploy/cpanel/migration-runner.mjs'),
    issuedAt = new Date().toISOString(),
  } = options;

  if (!/^[0-9a-f]{40}$/.test(String(commit || ''))) throw new Error('the artifact needs a full 40-character commit SHA');
  if (!outDir) throw new Error('the artifact needs an output directory');
  if (!privateKey || privateKey.asymmetricKeyType !== 'ed25519') throw new Error('the artifact needs the Ed25519 release signing key');

  // The manifest lists paths relative to the artifact root, and the runner
  // verifies the tree from that same root: `<artifact>/backend/...` plus the
  // manifest written last.
  const treeDir = outDir;
  fs.rmSync(path.join(treeDir, 'backend'), { recursive: true, force: true });
  fs.rmSync(path.join(treeDir, 'manifest.json'), { force: true });
  fs.mkdirSync(treeDir, { recursive: true });

  /* 1. the compiled migration surface, and nothing else from the app */
  const backendTree = path.join(treeDir, 'backend');
  const copied = [];
  for (const source of collectDistClosure(distDir, ARTIFACT_DIST_PATHS)) {
    const rel = path.relative(distDir, source).split(path.sep).join('/');
    const target = path.join(backendTree, 'dist', rel);
    copyFile(source, target);
    copied.push(target);
  }
  copyFile(runnerFile, path.join(backendTree, 'dist', RUNNER_PATH));
  copied.push(path.join(backendTree, 'dist', RUNNER_PATH));
  copyFile(path.join(root, 'backend/package.json'), path.join(backendTree, 'package.json'));

  /* 1b. the shared engine those compiled files load at import time */
  for (const rel of ARTIFACT_CORE_PATHS) {
    const source = path.join(root, rel);
    if (!fs.existsSync(source)) throw new Error(`the build did not produce ${source}`);
    for (const file of walkFiles(source)) {
      // The core is plain UMD scripts; a source map or a stray asset is not part
      // of the engine the artifact runs.
      if (!file.endsWith('.js')) continue;
      copyFile(path.join(source, file), path.join(treeDir, rel, file));
    }
  }

  /* 2. the dependency closure the compiled registry imports */
  const lock = JSON.parse(fs.readFileSync(lockfile, 'utf8'));
  const packages = lock.packages || {};
  // A scanner can catch a quoted fragment inside a message ("... from 'x'"), so
  // only a real package name that the lockfile resolves becomes a root. The
  // three roots below are mandatory: they are what the registry cannot run
  // without, and a lockfile that lost one is a broken build, not a smaller one.
  const scanned = bareImports(copied).filter((name) => /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name));
  const roots = [...new Set([...DEPENDENCY_ROOTS, ...scanned.filter((name) => resolvePackage(packages, '', name))])];
  const closure = dependencyClosure(lock, roots);
  const dependencies = {};
  const skipped = [];
  for (const pkgPath of closure) {
    const entry = lock.packages[pkgPath];
    // `pkgPath` is already the on-disk path below the install root
    // (`node_modules/typeorm`), so it is joined to the directory that holds
    // `node_modules`, not to `node_modules` itself.
    const source = path.join(path.dirname(nodeModulesDir), pkgPath);
    if (!fs.existsSync(source)) {
      // The lockfile also lists packages for other platforms and other optional
      // branches; they are not installed here and are not needed. Whether the
      // tree is actually complete is proven by the smoke import below, not by
      // trusting this list.
      skipped.push(pkgPath);
      continue;
    }
    for (const file of walkFiles(source)) {
      const target = path.join(backendTree, pkgPath, file);
      copyFile(path.join(source, file), target);
    }
    dependencies[pkgPath] = entry.version || null;
  }

  /* 2b. prove the copied tree loads on its own, without the application */
  const smokeScript = [
    `await import(${JSON.stringify(pathToFileURL(path.join(backendTree, 'dist/database/data-source.js')).href)});`,
    `await import(${JSON.stringify(pathToFileURL(path.join(backendTree, 'dist', RUNNER_PATH)).href)});`,
  ].join(' ');
  // An ambient CMEC_REPO_ROOT points at a real checkout in a development shell
  // and in the application container, which would let this check pass on an
  // artifact that cannot load on its own. The smoke proves self-containment, so
  // that variable is removed for it.
  const smokeEnv = { ...process.env };
  delete smokeEnv.CMEC_REPO_ROOT;
  const smoke = spawnSync(process.execPath, ['--input-type=module', '-e', smokeScript], {
    cwd: backendTree,
    encoding: 'utf8',
    env: smokeEnv,
    // TypeORM's transitive dependency graph can emit a sizeable diagnostic on
    // an incomplete tree. The default 1 MiB spawnSync buffer can truncate the
    // useful first error and leave only "Node.js v24..." in the report.
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30000,
  });
  if (smoke.status !== 0) {
    const output = [smoke.stderr, smoke.stdout].filter(Boolean).join('\n').trim();
    const lines = output.split('\n').filter(Boolean);
    const detail = [
      smoke.error ? `spawn failed: ${smoke.error.message}` : '',
      ...lines.slice(-20),
    ].filter(Boolean).join('\n');
    throw new Error(`the artifact does not load on its own (status ${smoke.status ?? 'unavailable'}, signal ${smoke.signal || 'none'}):\n${detail || 'no diagnostic output'}`);
  }

  /* 3. what was built, hashed */
  const migrations = loadMigrations(distDir);
  const files = listArtifactFiles(treeDir);
  const contentDigest = contentDigestOf({ commit, targetDatabase, migrations, files, dependencies });
  const artifactId = `${commit.slice(0, 12)}-${contentDigest.slice(0, 12)}`;

  const body = {
    format: ARTIFACT_FORMAT,
    schema: ARTIFACT_SCHEMA,
    channel: ARTIFACT_CHANNEL,
    artifactId,
    commit,
    contentDigest,
    targetDatabase,
    runner: `backend/dist/${RUNNER_PATH}`,
    nodeMajor: 24,
    builtAt: issuedAt,
    migrations,
    dependencies,
    files,
  };

  /* 4. the signature that makes it production-eligible */
  const payload = {
    schema: PROVENANCE_SCHEMA,
    channel: ARTIFACT_CHANNEL,
    repository,
    repositoryOwner,
    workflow,
    event: 'workflow_dispatch',
    ref,
    commit,
    runId: String(runId),
    runAttempt: String(runAttempt),
    workflowRun: `${runId}/${runAttempt}`,
    actor,
    triggeringActor,
    targetDatabase,
    contentDigest,
    manifestDigest: sha256(Buffer.from(canonicalJson(body), 'utf8')),
    issuedAt,
  };
  const manifest = {
    ...body,
    provenance: {
      format: PROVENANCE_FORMAT,
      algorithm: PROVENANCE_ALGORITHM,
      keyId: keyIdOf(crypto.createPublicKey(privateKey)),
      payload,
      signature: crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKey).toString('base64'),
    },
  };

  // The digest in the payload must be the digest of the manifest that ships.
  if (payload.manifestDigest !== manifestDigest(manifest)) throw new Error('the signed manifest digest does not match the manifest');

  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return {
    artifactId,
    manifestDigest: payload.manifestDigest,
    contentDigest,
    commit,
    targetDatabase,
    migrations: migrations.map((migration) => migration.name),
    files: files.length,
    dependencies: Object.keys(dependencies).length,
    skippedDependencies: skipped.length,
    outDir,
  };
}

/** Verifies a built artifact exactly as the host runner will. */
export function verifyMigrationArtifact(dir, { publicKey, repository = DEFAULT_RELEASE_REPOSITORY, now = Date.now() } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const errors = [...manifestProblems(manifest)];
  if (errors.length === 0) {
    const provenance = verifyProvenance(manifest, { publicKey, repository, now });
    if (!provenance.ok) errors.push(...provenance.errors);
    const tree = verifyArtifactTree(dir, manifest);
    if (!tree.ok) errors.push(...tree.errors);
    if (manifest.contentDigest !== contentDigestOf({
      commit: manifest.commit,
      targetDatabase: manifest.targetDatabase,
      migrations: manifest.migrations,
      files: manifest.files,
      dependencies: manifest.dependencies,
    })) errors.push('the contentDigest does not cover the listed files');
  }
  return { ok: errors.length === 0, errors, manifest, manifestDigest: manifestDigest(manifest) };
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

async function main(argv) {
  const args = parseArgs(argv);
  if (args.verify) {
    const publicKey = args['public-key-file'] ? crypto.createPublicKey(fs.readFileSync(args['public-key-file'], 'utf8')) : null;
    const verdict = verifyMigrationArtifact(path.resolve(args.verify), {
      publicKey,
      repository: args.repository || DEFAULT_RELEASE_REPOSITORY,
    });
    console.log(JSON.stringify({ ok: verdict.ok, errors: verdict.errors, artifactId: verdict.manifest.artifactId, manifestDigest: verdict.manifestDigest }, null, 2));
    return verdict.ok ? 0 : 1;
  }
  if (!args.out) {
    console.error('usage: build-migration-artifact.mjs --out <dir> --commit <sha> --provenance-key-file <key> [--verify <dir> --public-key-file <pub>]');
    return 2;
  }
  if (!args['provenance-key-file']) {
    console.error('a migration artifact is only meaningful when signed: pass --provenance-key-file (RELEASE_PROVENANCE_KEY)');
    return 2;
  }
  const privateKey = crypto.createPrivateKey(fs.readFileSync(args['provenance-key-file'], 'utf8'));
  const summary = buildMigrationArtifact({
    root: path.resolve(args.root || process.cwd()),
    outDir: path.resolve(args.out),
    commit: String(args.commit || ''),
    repository: args.repository || DEFAULT_RELEASE_REPOSITORY,
    ref: args.ref || 'refs/heads/main',
    runId: args['run-id'] || 'local',
    runAttempt: args['run-attempt'] || '1',
    actor: args.actor || undefined,
    triggeringActor: args['triggering-actor'] || undefined,
    privateKey,
    issuedAt: args['issued-at'] || new Date().toISOString(),
  });
  console.log(JSON.stringify(summary, null, 2));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error && error.stack ? error.stack : String(error));
      process.exit(1);
    },
  );
}
