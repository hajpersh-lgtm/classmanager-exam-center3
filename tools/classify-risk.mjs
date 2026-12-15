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
 * The dispatch-only GitHub Release workflow, the gate module it runs and that
 * gate's test are the one release-automation surface that is neither shipped
 * content nor a deployment path. They are named one path at a time in
 * RELEASE_AUTOMATION_PATHS, and a path there is Low Risk only when its full
 * post-change content is supplied and passes that path's guard: with no content
 * the file stays High Risk. This classifier and its own test are never on that
 * list, so a change to the gate can never lower the gate.
 *
 * Exit codes: 0 = low, 2 = high, 1 = the input could not be read. 1 is not a
 * classification and a caller must treat it as "not low".
 */
import fs from 'node:fs';
import { join } from 'node:path';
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

/* ------------------------------------------- independent release automation */

/*
 * One release surface is neither shipped content nor a deployment path: the
 * dispatch-only GitHub Release workflow, the gate module it runs, and that
 * gate's test. Naming those paths is not enough to lower them — a later change
 * could add a deploy step, a secret, a second trigger, an action that ships
 * something, or a network client — so a path here is Low Risk only when its
 * full post-change content is supplied AND passes the guard for that path. With
 * no content the file stays High Risk (`unverified-content`): a diff shows what
 * changed, never what the file now is, and this rule must not guess.
 *
 * The three paths are exact. `.github/**`, `tools/**` and `tests/**` are NOT
 * allowlisted: every other workflow, tool and test stays High Risk. The
 * classifier and its own test are deliberately absent from this list — a change
 * to the gate can never lower the gate.
 *
 * What the workflow guard enforces is a permission cap, not a vocabulary. With
 * `contents: read` at workflow level, at most `contents: write` per job, no
 * secret, no environment, no reusable-workflow call and no dispatch of another
 * workflow, the job holds no credential that can deploy, sign a package, assume
 * a role or start `publish.yml`. What is left — a tag and a release in this
 * repository — is what the file exists to do.
 */

const RELEASE_WORKFLOW_ACTION = 'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683';

const stripYamlComments = (text) =>
  text
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, '$1'))
    .join('\n');

const blockKeys = (text, header) => {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => header.test(line));
  if (start === -1) return [];
  const keys = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    const indent = /^(\s*)/.exec(line)[1].length;
    if (indent === 0) break;
    const key = /^ {2}([A-Za-z0-9_-]+):/.exec(line);
    if (indent === 2 && key) keys.push(key[1]);
  }
  return keys;
};

const permissionBlocks = (text) => {
  const lines = text.split('\n');
  const blocks = [];
  lines.forEach((line, index) => {
    const header = /^([ \t]*)permissions:[ \t]*$/.exec(line);
    if (!header) return;
    const indent = header[1].length;
    const entries = [];
    for (const next of lines.slice(index + 1)) {
      if (!next.trim()) continue;
      const lead = /^(\s*)/.exec(next)[1].length;
      if (lead <= indent) break;
      const entry = /^\s+([a-z-]+):\s*(\S+)\s*$/.exec(next);
      if (!entry) {
        entries.push(['unparsed', 'unparsed']);
        break;
      }
      entries.push([entry[1], entry[2]]);
    }
    blocks.push({ indent, entries });
  });
  return blocks;
};

/** @returns {string|null} null when the file is the reviewed workflow, else why not */
export function guardReleaseWorkflow(text) {
  const body = stripYamlComments(text);

  const triggers = blockKeys(body, /^on:\s*$/);
  if (triggers.length !== 1 || triggers[0] !== 'workflow_dispatch') {
    return `the only trigger may be workflow_dispatch (found: ${triggers.join(', ') || 'none'})`;
  }
  if (/(^|[\s{])secrets\b/.test(body)) return 'the workflow must not read a repository secret';
  if (/^\s*environment:/m.test(body)) return 'the workflow must not use a deployment environment';
  if (/\bworkflow_call\b/.test(body)) return 'the workflow must not be callable from another workflow';
  if (/publish\.yml|staging-dry-run\.yml/.test(body)) return 'the workflow must not reference the deployment workflow';
  if (/\bactions\/workflows\b|\/dispatches\b|\bgh\s+workflow\s+run\b/.test(body)) {
    return 'the workflow must not dispatch another workflow';
  }
  if (/\b(?:ftps?|sftp|lftp|scp|rsync|ssh|curl|wget)\b/i.test(body)) {
    return 'the workflow must not carry an upload or remote-shell client';
  }
  if (/\bpush\b/i.test(body)) return 'the workflow must not push a commit';
  // Reading `refs/heads/main` to prove the dispatch came from main is fine;
  // writing a branch ref is not.
  if (body.split('\n').some((line) => /refs\/heads/.test(line) && /\bgh api\b|\bPOST\b|\bref=|git push/.test(line))) {
    return 'the workflow must not write a branch ref';
  }
  if (/force\s*[:=]\s*true|--force\b/.test(body)) return 'the workflow must not force a ref or a release';
  if (/-X\s*(?:PUT|PATCH|DELETE)\b|--method\s+(?:PUT|PATCH|DELETE)\b/.test(body)) {
    return 'the workflow may only read, tag or release, never rewrite repository content';
  }
  if (/--clobber\b|\bgh\s+release\s+delete\b|--target\b/.test(body)) {
    return 'the workflow must not overwrite, move or delete a published release';
  }

  // Every `uses:` line, in whatever form it is written: a value that is not the
  // reviewed action — or a `uses:` with no value on its line — is refused.
  const actions = [...body.matchAll(/^\s*(?:-\s+)?uses:(.*)$/gm)].map((match) => match[1].trim());
  if (actions.length === 0) return 'the workflow must use the reviewed checkout action';
  const unexpected = actions.find((action) => action !== RELEASE_WORKFLOW_ACTION);
  if (unexpected !== undefined) {
    return `the only action this workflow may use is the reviewed checkout (found: ${unexpected || 'an empty uses'})`;
  }
  if (/^[ \t]*permissions:[ \t]*\S/m.test(body)) return 'permissions must be a block of contents entries';

  const blocks = permissionBlocks(body);
  const top = blocks.find((block) => block.indent === 0);
  if (!top) return 'a workflow-level permissions block is required';
  if (top.entries.length !== 1 || top.entries[0][0] !== 'contents' || top.entries[0][1] !== 'read') {
    return 'the workflow-level permission must be exactly contents: read';
  }
  for (const block of blocks) {
    for (const [scope, level] of block.entries) {
      if (scope !== 'contents' || (level !== 'read' && level !== 'write')) {
        return `the workflow may hold contents: read or contents: write only (found: ${scope}: ${level})`;
      }
    }
  }
  return null;
}

const GATE_IMPORTS = new Set(['node:crypto', 'node:fs', 'node:os', 'node:path', 'node:process', 'node:url']);

const moduleSpecifiers = (text) => [
  ...text.matchAll(/(?:^|\n)\s*import\s[^;\n]*?from\s*['"]([^'"]+)['"]/g),
  ...text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
].map((match) => match[1]);

/** @returns {string|null} null when the gate module is inert, else why not */
export function guardReleaseGate(text) {
  for (const specifier of moduleSpecifiers(text)) {
    if (!GATE_IMPORTS.has(specifier)) return `the gate may import only reviewed node builtins (found: ${specifier})`;
  }
  if (/\bimport\s*\(/.test(text)) return 'the gate must not import anything dynamically';
  if (/\b(?:child_process|node:net|node:http|node:https|node:tls|node:dgram|node:vm)\b/.test(text)) {
    return 'the gate must not spawn a process, open a socket or evaluate code';
  }
  if (/\bfetch\s*\(|\bXMLHttpRequest\b|\beval\s*\(|\bnew\s+Function\s*\(/.test(text)) {
    return 'the gate must not reach the network or evaluate code';
  }
  return null;
}

const TEST_IMPORTS = new Set([
  'node:assert',
  'node:assert/strict',
  'node:child_process',
  'node:fs',
  'node:os',
  'node:path',
  'node:test',
  'node:url',
]);

/** @returns {string|null} null when the file is the reviewed test suite, else why not */
export function guardReleaseGateTest(text) {
  if (!/['"]node:test['"]/.test(text)) return 'the file must be a node:test suite';
  for (const specifier of moduleSpecifiers(text)) {
    if (!TEST_IMPORTS.has(specifier)) return `the test may import only reviewed node builtins (found: ${specifier})`;
  }
  if (/\b(?:node:net|node:http|node:https|node:tls|node:dgram)\b/.test(text)) return 'the test may not open a socket';
  if (/\bfetch\s*\(/.test(text)) return 'the test may not reach the network';
  return null;
}

/*
 * Exact paths, one guard each. Nothing here is a pattern: a new workflow, a new
 * tool or a new test is an unknown path and stays High Risk until a human
 * reviews it and names it here with its own guard.
 */
export const RELEASE_AUTOMATION_PATHS = new Map([
  ['.github/workflows/github-release.yml', guardReleaseWorkflow],
  ['tools/github-release.mjs', guardReleaseGate],
  ['tests/github-release.test.js', guardReleaseGateTest],
]);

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

function classifyFile(file, contents = {}) {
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

  // Reached only by one of the three exact release-automation paths, and only
  // with content that passed its guard. Without content the file stays High
  // Risk: the diff alone cannot prove what the file now is.
  const releaseGuard = RELEASE_AUTOMATION_PATHS.get(repoPath);
  if (releaseGuard) {
    const content = contents[repoPath];
    if (typeof content !== 'string' || content.trim() === '') {
      return verdict(
        base,
        'high',
        'unverified-content',
        'release automation needs its full content to be verified, and none was supplied',
      );
    }
    const failure = releaseGuard(content);
    if (failure) return verdict(base, 'high', 'allowlist-guard', `release automation: ${failure}`);
    return verdict(base, 'low', 'release-automation', 'dispatch-only release automation: ships nothing and cannot deploy');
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
 * @param {{source?: object, contents?: Record<string, string>}} [options]
 *   where the diff came from, copied to the result, and the full post-change
 *   content of the release-automation paths. A release-automation path whose
 *   content is missing stays High Risk, so a caller that supplies nothing gets
 *   the strict answer.
 */
export function classifyDiff(diffText, options = {}) {
  const contents = options.contents ?? {};
  const classified = parseDiff(diffText).map((file) => classifyFile(file, contents));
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
  --content-root <dir>
            where the full content of a release-automation path is read
            (default: the current directory). Without it the file stays High Risk.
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
  const options = { diffFile: null, base: null, contentRoot: '.', json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--diff-file') options.diffFile = argumentValue(argv, (index += 1), '--diff-file');
    else if (argument.startsWith('--diff-file=')) options.diffFile = argument.slice('--diff-file='.length);
    else if (argument === '--base') options.base = argumentValue(argv, (index += 1), '--base');
    else if (argument.startsWith('--base=')) options.base = argument.slice('--base='.length);
    else if (argument === '--content-root') options.contentRoot = argumentValue(argv, (index += 1), '--content-root');
    else if (argument.startsWith('--content-root=')) options.contentRoot = argument.slice('--content-root='.length);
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

/*
 * The full content of a release-automation path, read from the classified
 * revision's checkout. A file that cannot be read supplies nothing, and the
 * classifier then keeps it High Risk instead of assuming the diff told the
 * whole story.
 */
function releaseAutomationContents(diffText, root) {
  const contents = {};
  for (const file of parseDiff(diffText)) {
    const repoPath = file.path;
    if (!repoPath || !RELEASE_AUTOMATION_PATHS.has(repoPath) || contents[repoPath]) continue;
    try {
      contents[repoPath] = fs.readFileSync(join(root, repoPath), 'utf8');
    } catch {
      // No readable content: the guard cannot pass, so the file stays High Risk.
    }
  }
  return contents;
}

export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const options = parseArguments(argv);
    if (options.help) {
      io.stdout.write(USAGE);
      return EXIT_LOW;
    }
    const { text, source } = readDiff(options);
    const result = classifyDiff(text, {
      source,
      contents: releaseAutomationContents(text, options.contentRoot),
    });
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
