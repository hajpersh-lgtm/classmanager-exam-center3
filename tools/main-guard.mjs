#!/usr/bin/env node
/*
 * Report-only main-branch release guard for Xdars Exam Center.
 *
 * Runs on every push to `main`, waits for the CI workflow to finish for the
 * exact pushed commit, and opens (or updates) a single "release blocked" issue
 * when CI is missing or did not pass.
 *
 * This is a signal, not a gate: GitHub Free cannot enforce merge blocking, so
 * the guard never claims to block a merge or a release. The only time the job
 * itself fails is when the GitHub API cannot be used safely — a blocked release
 * is reported through the issue, an API failure is reported by failing loudly.
 *
 * Exit behaviour when run as a script:
 *   0 — CI passed, or the release was blocked and reported.
 *   1 — the GitHub API or configuration failed (never swallowed).
 */
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const ISSUE_TITLE = '[release-blocked] main CI did not pass';
export const ISSUE_MARKER = '<!-- main-guard:release-blocked -->';
export const ISSUE_KEY = 'main-ci-release-blocked';

export const DEFAULT_TIMING = {
  intervalMs: 20_000,
  missingGraceMs: 120_000,
  deadlineMs: 35 * 60_000,
};

export function isZeroSha(sha) {
  return !sha || /^0+$/.test(sha);
}

function runRank(run) {
  const number = Number(run && run.run_number);
  if (Number.isFinite(number)) return number;
  return Date.parse((run && run.created_at) || '') || 0;
}

// Pure decision: turn the CI workflow runs for one commit into a verdict.
// state: 'missing' | 'pending' | 'success' | 'failed'
export function evaluateCiRuns(runs) {
  if (!Array.isArray(runs) || runs.length === 0) {
    return { state: 'missing', detail: 'no CI workflow run found for this commit' };
  }
  const latest = runs.reduce((best, run) => (runRank(run) >= runRank(best) ? run : best));
  if (latest.status !== 'completed') {
    return { state: 'pending', detail: `CI run is ${latest.status || 'unknown'}`, run: latest };
  }
  if (latest.conclusion === 'success') {
    return { state: 'success', detail: 'CI passed', run: latest };
  }
  return {
    state: 'failed',
    detail: `CI concluded "${latest.conclusion || 'unknown'}"`,
    conclusion: latest.conclusion || 'unknown',
    run: latest,
  };
}

export function describeBlocked(result) {
  if (result.state === 'missing') return 'CI did not run for this commit';
  if (result.state === 'failed') return `CI concluded "${result.conclusion || 'unknown'}"`;
  if (result.state === 'pending') return 'CI did not finish within the wait window';
  return result.detail || 'CI did not pass';
}

/*
 * All GitHub I/O goes through an injected `api(path, { method, body })`, so the
 * decision and reporting logic can be exercised with a fake server in tests.
 */
export function createGuard({
  api,
  repo,
  sha,
  serverUrl = 'https://github.com',
  runUrl = '',
  now = () => new Date(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timing = {},
}) {
  const { intervalMs, missingGraceMs, deadlineMs } = { ...DEFAULT_TIMING, ...timing };

  async function listCiRuns() {
    const data = await api(
      `/repos/${repo}/actions/workflows/ci.yml/runs?event=push&head_sha=${sha}&per_page=50`,
    );
    const runs = (data && data.workflow_runs) || [];
    // The query already scopes to this workflow and SHA; keep only push runs.
    return runs.filter((run) => !run.event || run.event === 'push');
  }

  async function waitForCi() {
    const start = now().getTime();
    for (;;) {
      const evaluation = evaluateCiRuns(await listCiRuns());
      if (evaluation.state === 'success' || evaluation.state === 'failed') {
        return evaluation;
      }
      const elapsed = now().getTime() - start;
      if (evaluation.state === 'missing' && elapsed >= missingGraceMs) {
        return { ...evaluation, timedOut: false };
      }
      if (elapsed >= deadlineMs) {
        return { ...evaluation, timedOut: true };
      }
      await sleep(intervalMs);
    }
  }

  async function findOpenBlockedIssue() {
    for (let page = 1; page <= 10; page += 1) {
      const issues = await api(`/repos/${repo}/issues?state=open&per_page=100&page=${page}`);
      const list = Array.isArray(issues) ? issues : [];
      const match = list.find((issue) => !issue.pull_request && issue.title === ISSUE_TITLE);
      if (match) return match;
      if (list.length < 100) return null;
    }
    return null;
  }

  function buildBody(result) {
    const ciRunUrl = result.run && result.run.html_url ? result.run.html_url : '';
    const lines = [
      ISSUE_MARKER,
      `Release-guard-key: ${ISSUE_KEY}`,
      '',
      'The **CI** workflow did not pass for the latest push to `main`, so this commit is not covered by a green CI run.',
      '',
      '| Field | Value |',
      '| --- | --- |',
      `| Commit | [\`${sha}\`](${serverUrl}/${repo}/commit/${sha}) |`,
      `| Result | ${describeBlocked(result)} |`,
      `| CI run | ${ciRunUrl ? `[view](${ciRunUrl})` : 'no CI run found'} |`,
      `| Detected | ${now().toISOString()} |`,
    ];
    if (runUrl) lines.push(`| Guard run | [view](${runUrl}) |`);
    lines.push(
      '',
      '> **Report-only.** GitHub Free cannot enforce merge blocking. This issue flags a commit on `main` without a passing CI run; it does not itself prevent a merge or a release.',
      '',
      'Maintained automatically by `.github/workflows/main-guard.yml`. A passing CI run on a later push to `main` closes it.',
    );
    return lines.join('\n');
  }

  async function reportBlockedIssue(result) {
    const existing = await findOpenBlockedIssue();
    const body = buildBody(result);
    if (existing) {
      await api(`/repos/${repo}/issues/${existing.number}`, { method: 'PATCH', body: { body } });
      return { action: 'updated', number: existing.number };
    }
    const created = await api(`/repos/${repo}/issues`, {
      method: 'POST',
      body: { title: ISSUE_TITLE, body },
    });
    return { action: 'created', number: created && created.number };
  }

  async function resolveBlockedIssue() {
    const existing = await findOpenBlockedIssue();
    if (!existing) return { action: 'none' };
    await api(`/repos/${repo}/issues/${existing.number}/comments`, {
      method: 'POST',
      body: {
        body: `CI now passes for \`${sha}\` (${serverUrl}/${repo}/commit/${sha}). Closing this release-blocked report.`,
      },
    });
    await api(`/repos/${repo}/issues/${existing.number}`, {
      method: 'PATCH',
      body: { state: 'closed', state_reason: 'completed' },
    });
    return { action: 'closed', number: existing.number };
  }

  async function run() {
    if (isZeroSha(sha)) {
      return { state: 'skipped', detail: 'empty or zero commit SHA' };
    }
    const result = await waitForCi();
    if (result.state === 'success') {
      const issue = await resolveBlockedIssue();
      return { ...result, issue };
    }
    const issue = await reportBlockedIssue(result);
    return { ...result, issue };
  }

  return { run, waitForCi, reportBlockedIssue, resolveBlockedIssue, findOpenBlockedIssue, buildBody };
}

/* ------------------------------------------------- real GitHub API plumbing */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ghRequest(path, { method = 'GET', body, token } = {}) {
  const url = path.startsWith('http') ? path : `https://api.github.com${path}`;
  return fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'xdars-main-guard',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function createRealApi({ token, attempts = 4, baseDelayMs = 1_000 }) {
  return async function api(path, opts = {}) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      let response;
      try {
        response = await ghRequest(path, { ...opts, token });
      } catch (error) {
        if (attempt === attempts - 1) {
          throw new Error(`GitHub API request to ${path} failed: ${error.message}`);
        }
        await sleep(baseDelayMs * 2 ** attempt);
        continue;
      }
      if (response.ok) {
        const text = await response.text();
        return text ? JSON.parse(text) : null;
      }
      const status = response.status;
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      const retryable =
        status >= 500 ||
        status === 429 ||
        (status === 403 &&
          (Boolean(response.headers.get('retry-after')) || /rate limit/i.test(detail)));
      if (!retryable || attempt === attempts - 1) {
        throw new Error(`GitHub API ${opts.method || 'GET'} ${path} failed with ${status}: ${detail}`);
      }
      await sleep(baseDelayMs * 2 ** attempt);
    }
    throw new Error(`GitHub API request to ${path} exhausted retries`);
  };
}

function writeSummary(lines) {
  const text = Array.isArray(lines) ? lines.join('\n') : String(lines);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
    } catch {
      /* a missing summary file must not fail the guard */
    }
  }
}

async function main() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const repo = process.env.REPO;
  const sha = process.env.TARGET_SHA;
  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const runUrl = process.env.GUARD_RUN_URL || '';

  if (!token) throw new Error('GH_TOKEN or GITHUB_TOKEN is required');
  if (!repo) throw new Error('REPO (owner/name) is required');

  const guard = createGuard({
    api: createRealApi({ token }),
    repo,
    sha,
    serverUrl,
    runUrl,
    sleep,
  });

  const result = await guard.run();

  if (result.state === 'skipped') {
    writeSummary(`### Main guard: skipped\n\n${result.detail}.`);
    return;
  }
  if (result.state === 'success') {
    const closed =
      result.issue && result.issue.action === 'closed'
        ? ` Closed stale release-blocked issue #${result.issue.number}.`
        : '';
    writeSummary(`### Main guard: CI passed\n\nCommit \`${sha}\` has a passing CI run.${closed}`);
    return;
  }
  const reported =
    result.issue && result.issue.number
      ? `${result.issue.action} issue #${result.issue.number}`
      : `${result.issue.action} a release-blocked issue`;
  writeSummary(
    `### Main guard: release blocked\n\n${describeBlocked(result)} for commit \`${sha}\`. The guard ${reported}. This is a report-only signal; it does not block a merge.`,
  );
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((error) => {
    // API or configuration failure: fail the job loudly, never pass silently.
    console.error(`::error::main-guard failed: ${error.message}`);
    process.exitCode = 1;
  });
}
