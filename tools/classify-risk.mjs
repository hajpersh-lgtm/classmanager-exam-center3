#!/usr/bin/env node
/*
 * Release-risk classification for Xdars Exam Center.
 *
 * The class is computed from the real git diff and from nothing else. A GitHub
 * label, a PR title, a comment or an operator's note is never an input, so no
 * label can lower the class. The tool is meant to run twice for one release:
 * once on the pull request, and again on the exact diff about to be deployed —
 * a deploy gate must never trust a class computed earlier.
 *
 * Default Deny: a path is Low Risk only when it matches an explicit allowlist
 * entry AND the change is the kind that entry describes (style-only,
 * documentation-only, or a modification of one exact independent test file).
 * Everything else is High Risk, including backend, API,
 * authentication, authorization, database, migrations, the shared exam engine,
 * UI code, a published release artifact (the standalone HTML, the release ZIP
 * and the SHA-256 manifest are always High Risk: recognising the path names the
 * reason, it never lowers the class), any unknown path, any deletion, any copy,
 * any rename, any binary change and any diff that cannot be parsed.
 *
 * Documentation (Markdown under docs/ and the root README/CHANGELOG) is inert
 * at runtime and is therefore allowlisted before the keyword rules, so a page
 * *about* authentication, the API or a migration stays documentation.
 *
 * Translation files are NOT allowlisted. A catalogue written in JavaScript can
 * execute anything and a token denylist cannot promise otherwise, so a
 * translation change stays High Risk until the catalogue is a validated JSON
 * structure that a structural check of its own can accept.
 *
 * Test files are not allowlisted by pattern either. A single exact path may be
 * named in INDEPENDENT_TEST_PATHS once a human has confirmed it is a suite that
 * no shipped artifact imports, contains or executes; that list names files, not
 * `tests/**`, and it says nothing about what the file may now contain.
 *
 * Exit codes: 0 = low, 2 = high, 1 = the input could not be read. 1 is not a
 * classification and a caller must treat it as "not low".
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

export const EXIT_LOW = 0;
export const EXIT_INPUT_ERROR = 1;
export const EXIT_HIGH = 2;

export const LABEL_NOTE =
  'GitHub labels are not an input: the class is computed from the diff only, and a label cannot lower it.';

/* ----------------------------------------------------------------- parsing */

function pathTokens(repoPath) {
  return repoPath
    .toLowerCase()
    .split('/')
    .flatMap((segment) => segment.split(/[^a-z0-9]+/))
    .filter(Boolean);
}

const AUTH_WORDS = new Set([
  'auth', 'authn', 'authz', 'authenticate', 'authentication', 'authorization', 'authorize',
  'permission', 'permissions', 'rbac', 'role', 'roles', 'session', 'sessions',
  'login', 'signin', 'logout', 'signout', 'password', 'passwords', 'passcode',
  'token', 'tokens', 'csrf', 'consent', 'identity', 'nationalcode', 'credential', 'credentials',
]);

const API_WORDS = new Set([
  'api', 'apis', 'controller', 'controllers', 'route', 'routes', 'router', 'routers',
  'endpoint', 'endpoints', 'graphql', 'webhook', 'webhooks',
]);

const DATABASE_WORDS = new Set([
  'migration', 'migrations', 'migrate', 'schema', 'schemas', 'seed', 'seeds',
  'database', 'databases', 'sql',
]);

const hasWord = (repoPath, words) => pathTokens(repoPath).some((token) => words.has(token));

/*
 * Published release artifacts.
 *
 * `dist/` holds the standalone HTML and the ZIP that ships it, and the SHA-256
 * manifest is what an operator verifies them against. These are the one surface
 * where the diff *is* the thing that runs on someone's machine: the standalone
 * HTML executes in the browser, the ZIP is a distribution container, and the
 * manifest decides whether either is accepted. Naming the path only makes the
 * reason precise — it never lowers the class, so every one of these files stays
 * High Risk and needs the human sign-off described in
 * docs/APPROVED-PUBLISHING.md § "Independent human approval".
 */
const RELEASE_ARTIFACT = (p) =>
  p === 'dist' || p.startsWith('dist/') || /^docs\/RELEASE-[^/]*SHA256SUMS$/i.test(p);

const RELEASE_ARTIFACT_REASON =
  'Published release artifact (executable or distributed content): needs a documented human sign-off';

/*
 * Evaluated in order; the first match names the reason. Every entry is High
 * Risk, so the order only decides which reason is reported.
 */
export const HIGH_RISK_RULES = [
  {
    id: 'release-artifact',
    reason: RELEASE_ARTIFACT_REASON,
    matches: (p) => RELEASE_ARTIFACT(p),
  },
  {
    id: 'exam-engine',
    reason: 'Exam computation, grading or question-schema change',
    matches: (p) => p === 'src/core' || p.startsWith('src/core/'),
  },
  {
    id: 'auth',
    reason: 'Authentication or authorization change',
    matches: (p) => hasWord(p, AUTH_WORDS),
  },
  {
    id: 'api',
    reason: 'API change',
    matches: (p) => hasWord(p, API_WORDS) || /(^|\/)api(\/|\.|$)/.test(p),
  },
  {
    id: 'database',
    reason: 'Database or migration change',
    matches: (p) => /\.sql$/i.test(p) || hasWord(p, DATABASE_WORDS),
  },
  {
    id: 'backend',
    reason: 'Backend change',
    matches: (p) => p === 'backend' || p.startsWith('backend/'),
  },
  {
    id: 'deploy',
    reason: 'Deployment configuration change',
    matches: (p) =>
      p === 'deploy' ||
      p.startsWith('deploy/') ||
      /^docker-compose[^/]*\.ya?ml$/i.test(p) ||
      p === 'Dockerfile' ||
      p === '.dockerignore',
  },
  {
    id: 'pipeline',
    reason: 'CI or pipeline change',
    matches: (p) => p.startsWith('.github/'),
  },
  {
    id: 'dependency',
    reason: 'Dependency or manifest change',
    matches: (p) =>
      /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(p),
  },
  {
    id: 'ui',
    reason: 'UI code change',
    matches: (p) => p === 'src/ui' || p.startsWith('src/ui/'),
  },
];

const DOCUMENTATION = (p) => /^docs\/.+\.md$/i.test(p) || /^(README|CHANGELOG)\.md$/i.test(p);
const STYLESHEET = (p) => /^src\/styles\/.+\.css$/i.test(p);

/*
 * Independent test suites: exact paths, never a pattern.
 *
 * A file named here runs only under `node --test`; nothing the product ships
 * imports it. `build.mjs` inlines only the scripts `index.html` names, the
 * Docker image excludes `tests/` and `tools/package-cpanel-release.mjs` ships
 * neither `tests/` nor `docs/` to the host. A change to such a file therefore
 * cannot alter what runs in production, which is the question this gate
 * answers.
 *
 * This is an allowlist of FILES, not of content: it states "this path is a
 * test, not shipped code", never "whatever the file now contains is safe". That
 * is why it is an exact-path set and not `tests/**` — every other test file,
 * and every new one, stays High Risk (unknown-path) until a human reviews it
 * and names it here. A path that is not byte-identical to an entry
 * (`...test.js.bak`, another directory, another case) matches nothing, and only
 * a modification of an existing file qualifies: an addition or a deletion is
 * not a reviewed change to a known suite.
 */
export const INDEPENDENT_TEST_PATHS = new Set(['tests/release-readiness.test.js']);

/*
 * A stylesheet may not smuggle behaviour or a remote fetch into the page.
 *
 * There is deliberately no text/translation allowlist: a translation file is
 * JavaScript (or an unvalidated JSON blob) today, and a token denylist cannot
 * promise that no executable code passes it. `src/i18n/**` becomes eligible only
 * once the catalogue is a validated JSON structure with a structural check of its
 * own — until then a translation change is High Risk like any other code change.
 */
const CSS_FORBIDDEN = /javascript\s*:|<script|expression\s*\(|@import|behavior\s*:|-moz-binding/i;

export function parseDiff(diffText) {
  const files = [];
  let current = null;
  let inHunk = false;

  const start = (line) => {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    current = {
      headerPath: header ? header[2] : null,
      oldPath: header ? header[1] : null,
      newPath: header ? header[2] : null,
      renameFrom: null,
      renameTo: null,
      copyFrom: null,
      newFile: false,
      deletedFile: false,
      oldNull: false,
      newNull: false,
      sawOld: false,
      sawNew: false,
      sawOldHeader: false,
      sawNewHeader: false,
      binary: false,
      hunks: 0,
      changedLines: [],
    };
    files.push(current);
  };

  for (const raw of String(diffText).split('\n')) {
    const line = raw.replace(/\r$/, '');

    if (line.startsWith('diff --git ')) {
      start(line);
      inHunk = false;
      continue;
    }
    if (!current) continue;

    if (inHunk) {
      if (line.startsWith('@@')) {
        current.hunks += 1;
        continue;
      }
      if (line.startsWith('+') || line.startsWith('-')) {
        current.changedLines.push(line);
        continue;
      }
      if (line.startsWith(' ') || line.startsWith('\\') || line === '') continue;
      inHunk = false;
    }

    if (line.startsWith('@@')) {
      current.hunks += 1;
      inHunk = true;
    } else if (line.startsWith('new file mode')) current.newFile = true;
    else if (line.startsWith('deleted file mode')) current.deletedFile = true;
    else if (line.startsWith('rename from ')) current.renameFrom = line.slice('rename from '.length);
    else if (line.startsWith('rename to ')) current.renameTo = line.slice('rename to '.length);
    else if (line.startsWith('copy from ')) current.copyFrom = line.slice('copy from '.length);
    else if (line.startsWith('Binary files ') || line === 'GIT binary patch') current.binary = true;
    else if (line.startsWith('--- ')) {
      const value = line.slice(4).trim();
      current.sawOld = true;
      current.oldNull = value === '/dev/null';
      current.oldPath = current.oldNull ? null : value.replace(/^a\//, '');
    } else if (line.startsWith('+++ ')) {
      const value = line.slice(4).trim();
      current.sawNew = true;
      current.newNull = value === '/dev/null';
      current.newPath = current.newNull ? null : value.replace(/^b\//, '');
    }
  }

  return files.map((file) => {
    let status = 'M';
    if (file.copyFrom) status = 'C';
    else if (file.renameFrom || file.renameTo) status = 'R';
    else if (file.deletedFile || file.newNull) status = 'D';
    else if (file.newFile || file.oldNull) status = 'A';
    return {
      path: file.renameTo || file.newPath || file.oldPath || file.headerPath,
      status,
      hunks: file.hunks,
      binary: file.binary,
      // Both `---` and `+++` lines must have been seen: a diff cut off after a
      // hunk header would otherwise look like a complete, classifiable change.
      headerComplete: file.sawOld && file.sawNew,
      changedLines: file.changedLines,
    };
  });
}

/* ---------------------------------------------------------- classification */

const verdict = (base, classification, rule, reason) => ({ ...base, classification, rule, reason });

function classifyFile(file) {
  const repoPath = file.path || '';
  const base = { path: repoPath || null, status: file.status, hunks: file.hunks };

  if (!repoPath) {
    return verdict(base, 'high', 'untrusted-diff', 'the diff entry carries no usable path');
  }
  if (repoPath.startsWith('/') || repoPath.split(/[\\/]+/).includes('..')) {
    return verdict(base, 'high', 'untrusted-diff', 'the diff carries a path outside the repository');
  }
  if (file.status === 'R') {
    return verdict(base, 'high', 'renamed', 'a rename cannot be reviewed as a content change');
  }
  if (file.status === 'C') {
    return verdict(base, 'high', 'copied', 'a copy cannot be reviewed as a content change');
  }
  if (file.status === 'D') {
    return verdict(base, 'high', 'deleted', 'a deletion is never a low-risk change');
  }
  if (file.binary) {
    // A published artifact is still named as one: the reason a reviewer needs is
    // what the file is, not only that git could not print it as text.
    if (RELEASE_ARTIFACT(repoPath)) {
      return verdict(
        base,
        'high',
        'release-artifact',
        `${RELEASE_ARTIFACT_REASON}; a binary change cannot be reviewed as text`,
      );
    }
    return verdict(base, 'high', 'binary', 'a binary change cannot be reviewed as text');
  }
  if (file.hunks === 0) {
    return verdict(base, 'high', 'no-content-change', 'no content hunk to review (metadata or mode only)');
  }
  if (!file.headerComplete || file.changedLines.length === 0) {
    return verdict(base, 'high', 'untrusted-diff', 'a hunk without file headers or changed lines cannot be trusted');
  }
  if (DOCUMENTATION(repoPath)) {
    return verdict(base, 'low', 'docs', 'documentation-only change');
  }

  const rule = HIGH_RISK_RULES.find((entry) => entry.matches(repoPath));
  if (rule) return verdict(base, 'high', rule.id, rule.reason);

  // Reached only by a modification of an exact, human-reviewed suite: every
  // High Risk rule above still wins, so this can never lower a backend, API,
  // auth, deploy, pipeline or dependency path.
  if (file.status === 'M' && INDEPENDENT_TEST_PATHS.has(repoPath)) {
    return verdict(base, 'low', 'independent-test', 'an independent test suite that ships in no production artifact');
  }

  const changed = file.changedLines.map((line) => line.slice(1));

  if (STYLESHEET(repoPath)) {
    const offending = changed.find((line) => CSS_FORBIDDEN.test(line));
    if (offending) {
      return verdict(base, 'high', 'allowlist-guard', 'the stylesheet gains behaviour, not only style');
    }
    return verdict(base, 'low', 'styles', 'style-only change');
  }

  return verdict(base, 'high', 'unknown-path', 'the path is not on the low-risk allowlist (Default Deny)');
}

/**
 * Pure classification of a unified diff. No file system, no git, no network.
 * @param {string} diffText `git diff --no-color` output
 * @param {{source?: object}} [options] where the diff came from, copied to the result
 */
export function classifyDiff(diffText, options = {}) {
  const classified = parseDiff(diffText).map(classifyFile);
  const result = {
    classification: 'high',
    source: options.source ?? { mode: 'diff' },
    counts: { files: classified.length, low: 0, high: 0 },
    reasons: [],
    notes: [LABEL_NOTE],
    files: classified,
  };

  if (classified.length === 0) {
    result.reasons = ['untrusted-diff'];
    return result;
  }

  result.counts.low = classified.filter((file) => file.classification === 'low').length;
  result.counts.high = classified.length - result.counts.low;
  result.reasons = [...new Set(classified.filter((f) => f.classification === 'high').map((f) => f.rule))];
  result.classification = result.counts.high === 0 ? 'low' : 'high';
  return result;
}

function describeSource(source = {}) {
  if (source.mode === 'git') return `git diff ${source.range}`;
  if (source.mode === 'diff-file') return `diff file ${source.path}`;
  if (source.mode === 'stdin') return 'diff read from stdin';
  return 'diff';
}

export function formatSummary(result) {
  const lines = [
    `Release risk: ${result.classification.toUpperCase()}`,
    `Diff: ${describeSource(result.source)}`,
    `Files: ${result.counts.files} (${result.counts.low} low, ${result.counts.high} high)`,
    '',
  ];
  if (result.files.length === 0) {
    lines.push('  (no file could be parsed from the diff)');
  }
  for (const file of result.files) {
    const label = file.classification.toUpperCase().padEnd(4);
    lines.push(`  ${label}  ${file.status}  ${file.path ?? '(no path)'}  [${file.rule}] ${file.reason}`);
  }
  lines.push('');
  lines.push(`Reasons: ${result.reasons.length ? result.reasons.join(', ') : 'none'}`);
  for (const note of result.notes) lines.push(`Note: ${note}`);
  return `${lines.join('\n')}\n`;
}

/* ---------------------------------------------------------------------- CLI */

const USAGE = `usage:
  node tools/classify-risk.mjs --diff-file <path|->   classify a saved unified diff
  node tools/classify-risk.mjs --base <git-ref>       classify \`git diff <ref>...HEAD\`
  node tools/classify-risk.mjs --help

Options:
  --json    print the machine-readable result on stdout (nothing else)
Exit codes: 0 = low risk, 2 = high risk, 1 = the input could not be read.
A GitHub label is never an input: it cannot lower the class.
`;

class InputError extends Error {}

function argumentValue(argv, index, name) {
  const value = argv[index];
  if (value === undefined || value.startsWith('--')) throw new InputError(`${name} needs a value`);
  return value;
}

function parseArguments(argv) {
  const options = { diffFile: null, base: null, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--diff-file') options.diffFile = argumentValue(argv, (index += 1), '--diff-file');
    else if (argument.startsWith('--diff-file=')) options.diffFile = argument.slice('--diff-file='.length);
    else if (argument === '--base') options.base = argumentValue(argv, (index += 1), '--base');
    else if (argument.startsWith('--base=')) options.base = argument.slice('--base='.length);
    else if (argument === '--json') options.json = true;
    else if (argument === '--help' || argument === '-h') options.help = true;
    else if (/^--(risk-)?label(=|$)/.test(argument)) {
      throw new InputError('a GitHub label is not an input: the class is computed from the diff only');
    } else throw new InputError(`unknown argument: ${argument}`);
  }
  if (options.diffFile && options.base) throw new InputError('use either --diff-file or --base, not both');
  return options;
}

function readDiff(options) {
  if (options.diffFile === '-') {
    return { text: fs.readFileSync(0, 'utf8'), source: { mode: 'stdin' } };
  }
  if (options.diffFile) {
    return { text: fs.readFileSync(options.diffFile, 'utf8'), source: { mode: 'diff-file', path: options.diffFile } };
  }
  if (options.base) {
    const range = `${options.base}...HEAD`;
    const git = spawnSync('git', ['diff', '--no-color', '--no-ext-diff', '--find-renames', '--unified=3', range], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (git.error) throw new InputError(`git is not available: ${git.error.message}`);
    if (git.status !== 0) {
      throw new InputError(`git diff ${range} failed: ${(git.stderr || '').trim() || `exit ${git.status}`}`);
    }
    return { text: git.stdout ?? '', source: { mode: 'git', range } };
  }
  throw new InputError('no diff given: pass --diff-file <path|-> or --base <git-ref>');
}

export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const options = parseArguments(argv);
    if (options.help) {
      io.stdout.write(USAGE);
      return EXIT_LOW;
    }
    const { text, source } = readDiff(options);
    const result = classifyDiff(text, { source });
    io.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : formatSummary(result));
    return result.classification === 'low' ? EXIT_LOW : EXIT_HIGH;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const prefix = error instanceof InputError ? '' : 'unexpected error: ';
    io.stderr.write(`classify-risk: ${prefix}${message}\n`);
    return EXIT_INPUT_ERROR;
  }
}

const entryPath = (() => {
  try {
    return fs.realpathSync(process.argv[1] ?? '');
  } catch {
    return '';
  }
})();

if (entryPath && entryPath === fileURLToPath(import.meta.url)) process.exitCode = main();
