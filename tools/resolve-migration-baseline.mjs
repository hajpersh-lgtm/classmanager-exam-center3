#!/usr/bin/env node
/*
 * Resolve the deployed baseline and the migration change set for the publish gate.
 *
 * The publish workflow used to make this decision in shell. That decision has
 * four steps that must all agree — the SHA shape, the object in the checkout
 * (fetching it when it is missing), ancestry of the release commit, and the
 * migration diff — and one swallowed exit code there is enough to read "the
 * change set is unknown" as "no migration changed". It also mixed the
 * verifier's `problem` string with `tr '\n' ' '`, which turned a successful
 * verification (an empty problem) into a single space: a truthy value that
 * made the gate treat an authenticated baseline as unknown.
 *
 * So the whole decision lives here, where it can be tested:
 *
 *   - a baseline is used only when it is a full 40-character lowercase SHA,
 *     present in the checkout (fetched from origin when it is not), and an
 *     ancestor of the release commit;
 *   - a shallow checkout records the release commit as a root, so ancestry is
 *     invisible there; deepening the checkout only adds history and never
 *     changes the release commit, so it is retried once before refusing;
 *   - the migration diff is limited to the migration directories and must
 *     succeed, otherwise the change set is unknown and the release is refused;
 *   - a `problem` that is only whitespace is not a problem, and a refusal
 *     always carries a non-empty, single-line reason.
 *
 * The verdict is one JSON object. `baselineKnown` is true only when every check
 * above passed; the workflow gates on that value, never on the text.
 *
 * Usage:
 *   node tools/resolve-migration-baseline.mjs \
 *     --baseline "$PREVIOUS_SHA" --problem "$BASELINE_PROBLEM" \
 *     --release-sha "$GITHUB_SHA"
 *
 * Exit status is 0 when the baseline is known (with the migration diff already
 * computed) and 1 otherwise; stdout always carries the JSON verdict.
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const SHA_RE = /^[0-9a-f]{40}$/;

/** The only paths whose changes the migration gate reasons about. */
export const MIGRATION_PATHS = ['backend/src/database/migrations', 'backend/dist/database/migrations'];

/** The reason recorded when nothing else is known about the deployed baseline. */
export const NO_BASELINE_PROBLEM = 'no authenticated deployed baseline is known';

/**
 * One line, no surrounding space. A whitespace-only value becomes `''`, which
 * callers read as "no stated problem" rather than as a problem.
 */
export function normalizeProblem(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function defaultRunGit(args) {
  const result = spawnSync('git', args, { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return {
    status: typeof result.status === 'number' ? result.status : 1,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

/**
 * Decide whether `baseline` may be used as the deployed commit for
 * `releaseSha`, and which migration files changed between them.
 *
 * `runGit(args)` is injected so the decision can be tested without a
 * repository; it returns `{ status, stdout, stderr }`.
 */
export function resolveMigrationBaseline({
  baseline = '',
  problem = '',
  releaseSha = '',
  runGit = defaultRunGit,
  migrationPaths = MIGRATION_PATHS,
  fetch = true,
} = {}) {
  const statedProblem = normalizeProblem(problem);
  const sha = typeof baseline === 'string' ? baseline.trim() : '';
  const release = typeof releaseSha === 'string' ? releaseSha.trim() : '';

  const refuse = (reason) => ({
    baselineKnown: false,
    baseline: null,
    problem: normalizeProblem(reason) || NO_BASELINE_PROBLEM,
    migrationsChanged: false,
    migrationDiff: '',
  });

  if (sha === '') {
    // The verifier's own reason is the useful one here; a whitespace-only or
    // absent reason falls back to the documented default.
    return refuse(statedProblem || NO_BASELINE_PROBLEM);
  }
  if (!SHA_RE.test(sha)) {
    return refuse(`the recorded baseline "${sha}" is not a full 40-character lowercase commit SHA`);
  }
  if (!SHA_RE.test(release)) {
    return refuse(`the release commit "${release}" is not a full 40-character lowercase commit SHA`);
  }

  const hasCommit = (rev) => runGit(['cat-file', '-e', `${rev}^{commit}`]).status === 0;
  const isShallow = () => normalizeProblem(runGit(['rev-parse', '--is-shallow-repository']).stdout) === 'true';
  const isAncestor = () => runGit(['merge-base', '--is-ancestor', sha, release]).status === 0;

  let present = hasCommit(sha);
  if (!present && fetch) {
    // The approved commit is checked out, but the deployed baseline may be
    // outside a partial or shallow history. Fetching the exact commit is the
    // only thing needed to diff against it.
    runGit(['fetch', '--no-tags', 'origin', sha]);
    present = hasCommit(sha);
  }
  if (!present) {
    return refuse(`the signed baseline ${sha} is not present in this checkout and could not be fetched from origin`);
  }

  let ancestor = isAncestor();
  if (!ancestor && fetch && isShallow()) {
    // Deepening a shallow checkout adds history; it cannot change the release
    // commit. Without it, ancestry of a real deployment looks like a failure.
    runGit(['fetch', '--no-tags', '--unshallow', 'origin']);
    ancestor = isAncestor();
  }
  if (!ancestor) {
    return refuse(`the signed baseline ${sha} is not an ancestor of ${release}`);
  }

  const diff = runGit([
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--find-renames',
    '--name-status',
    `${sha}..${release}`,
    '--',
    ...migrationPaths,
  ]);
  if (diff.status !== 0) {
    const detail = normalizeProblem(diff.stderr);
    return refuse(
      `the migration diff against the signed baseline ${sha} could not be computed because git diff failed${detail ? `: ${detail}` : ''}, so the change set is unknown`,
    );
  }

  const migrationDiff = String(diff.stdout || '')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line !== '')
    .join('\n');

  return {
    baselineKnown: true,
    baseline: sha,
    problem: '',
    migrationsChanged: migrationDiff !== '',
    migrationDiff,
  };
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

const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  const verdict = resolveMigrationBaseline({
    baseline: typeof args.baseline === 'string' ? args.baseline : '',
    problem: typeof args.problem === 'string' ? args.problem : '',
    releaseSha: typeof args['release-sha'] === 'string' ? args['release-sha'] : '',
    fetch: args['no-fetch'] !== true,
  });
  process.stdout.write(`${JSON.stringify(verdict)}\n`);
  process.exit(verdict.baselineKnown ? 0 : 1);
}
