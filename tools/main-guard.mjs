#!/usr/bin/env node
/*
 * Report-only main-branch release guard for Xdars Exam Center.
 *
 * Runs on every push to `main` and whenever the CI workflow completes on
 * `main`. It checks the CI result for the exact commit and opens, updates or
 * closes a single "release blocked" issue when CI is missing or did not pass.
 *
 * This is a signal, not a gate: GitHub Free cannot enforce merge blocking, so
 * the guard never claims to block a merge or a release. The only time the job
 * itself fails is when the GitHub API cannot be used safely — a blocked release
 * is reported through the issue, an API failure is reported by failing loudly.
 *
 * Alert lifecycle (one guard-owned issue at a time):
 *   - A failed/missing/timed-out CI run for the current main head reports or
 *     updates the alert for that commit.
 *   - A passing run closes the alert for the same commit (including a re-run)
 *     or any older alert once that commit is the head of `main`.
 *   - A passing run for a commit that is not the head closes only the alert
 *     recorded for that exact commit; it never closes a newer commit's alert.
 *   - Guard-owned issues are recognised by their hidden markers, never by the
 *     title, so an unrelated human issue is never adopted or closed.
 *
 * Exit behaviour when run as a script:
 *   0 — CI passed, no action was needed, or the release was blocked and reported.
 *   1 — the GitHub API or configuration failed (never swallowed).
 */
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const ISSUE_TITLE = '[release-blocked] main CI did not pass';
export const ISSUE_MARKER = '<!-- main-guard:release-blocked -->';
export const ISSUE_KEY = 'main-ci-release-blocked';
export const CI_WORKFLOW_FILE = 'ci.yml';

export const DEFAULT_TIMING = {
  intervalMs: 20_000,
  missingGraceMs: 120_000,
  deadlineMs: 35 * 60_000,
};

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export function isZeroSha(sha) {
  return !sha || /^0+$/.test(sha);
}

// Machine-readable commit marker carried inside the issue body. It lets a
// later run prove which commit an alert belongs to before closing it.
export function issueShaMarker(sha) {
  return `<!-- main-guard:blocked-sha:${String(sha || '').toLowerCase()} -->`;
}

function bodyOf(issue) {
  return issue && typeof issue.body === 'string' ? issue.body : '';
}

// A guard-owned issue carries BOTH hidden markers. A human issue that happens
// to share the title, or quotes only one marker, is never adopted.
export function isGuardIssue(issue) {
  if (!issue || issue.pull_request) return false;
  const body = bodyOf(issue);
  return body.includes(ISSUE_MARKER) && body.includes(`Release-guard-key: ${ISSUE_KEY}`);
}

// The commit an alert was opened for. New bodies carry an explicit marker; an
// older body falls back to the commit link in the table.
export function parseBlockedSha(issue) {
  const body = bodyOf(issue);
  const marked = body.match(/<!--\s*main-guard:blocked-sha:([0-9a-f]{7,40})\s*-->/i);
  if (marked) return marked[1].toLowerCase();
  const linked = body.match(/\/commit\/([0-9a-f]{7,40})\b/i);
  return linked ? linked[1].toLowerCase() : null;
}

function issueReferencesSha(issue, sha) {
  if (!sha) return false;
  return bodyOf(issue).toLowerCase().includes(String(sha).toLowerCase());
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
 *
 * mode: 'push' waits for CI to register and finish; 'workflow_run' reads the
 * completed CI run once (the event itself fires after completion).
 */
export function createGuard({
  api,
  repo,
  sha,
  mode = 'push',
  serverUrl = 'https://github.com',
  runUrl = '',
  now = () => new Date(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timing = {},
}) {
  const { intervalMs, missingGraceMs, deadlineMs } = { ...DEFAULT_TIMING, ...timing };
  const targetSha = String(sha || '').toLowerCase();

  async function listCiRuns() {
    const data = await api(
      `/repos/${repo}/actions/workflows/${CI_WORKFLOW_FILE}/runs?event=push&branch=main&head_sha=${sha}&per_page=50`,
    );
    const runs = (data && data.workflow_runs) || [];
    // The query already scopes to this workflow, branch and SHA; keep only push runs.
    return runs.filter((run) => !run.event || run.event === 'push');
  }

  async function getCurrentHead() {
    const data = await api(`/repos/${repo}/branches/main`);
    return data && data.commit && data.commit.sha ? String(data.commit.sha).toLowerCase() : null;
  }

  async function openGuardIssues() {
    const found = [];
    for (let page = 1; page <= 10; page += 1) {
      const issues = await api(`/repos/${repo}/issues?state=open&per_page=100&page=${page}`);
      const list = Array.isArray(issues) ? issues : [];
      for (const issue of list) {
        if (isGuardIssue(issue)) found.push(issue);
      }
      if (list.length < 100) break;
    }
    return found;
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

  function buildBody(result) {
    const ciRunUrl = result.run && result.run.html_url ? result.run.html_url : '';
    const lines = [
      ISSUE_MARKER,
      issueShaMarker(sha),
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
      'Maintained automatically by `.github/workflows/main-guard.yml`. A passing CI run for this same commit (including a re-run) closes it; once this commit is the head of `main`, a passing run for a newer commit also closes it.',
    );
    return lines.join('\n');
  }

  async function closeIssue(issue, comment) {
    await api(`/repos/${repo}/issues/${issue.number}/comments`, {
      method: 'POST',
      body: { body: comment },
    });
    await api(`/repos/${repo}/issues/${issue.number}`, {
      method: 'PATCH',
      body: { state: 'closed', state_reason: 'completed' },
    });
  }

  // Close duplicate guard issues created by a race. When `all` is set the run
  // proved it is the head of `main`, so every other alert is older; otherwise
  // only alerts recorded for the same commit are closed.
  async function closeDuplicates(open, keep, { all = false } = {}) {
    const keepSha = parseBlockedSha(keep);
    for (const issue of open) {
      if (issue.number === keep.number) continue;
      const issueSha = parseBlockedSha(issue);
      if (!all && keepSha && issueSha && issueSha !== keepSha) continue;
      await closeIssue(issue, `Superseded by release-blocked report #${keep.number}. Closing this duplicate.`);
    }
  }

  async function reportBlockedIssue(result) {
    const body = buildBody(result);
    const open = await openGuardIssues();
    const existingForSha = open.find((issue) => parseBlockedSha(issue) === targetSha);
    const head = await getCurrentHead();
    // A superseded commit must not open a new alert; the head's own run reports.
    if (!existingForSha && head && head !== targetSha) {
      return { action: 'skipped', reason: `commit ${sha} is no longer the head of main` };
    }
    const target = existingForSha || open[0];
    if (target) {
      await api(`/repos/${repo}/issues/${target.number}`, { method: 'PATCH', body: { body } });
      await closeDuplicates(open, target, { all: Boolean(head && head === targetSha) });
      return { action: 'updated', number: target.number };
    }
    const created = await api(`/repos/${repo}/issues`, {
      method: 'POST',
      body: { title: ISSUE_TITLE, body },
    });
    // Reconcile a concurrent create: keep the lowest-numbered open guard issue.
    const after = await openGuardIssues();
    const keep = after.reduce((best, issue) => (issue.number < best.number ? issue : best), created);
    if (keep.number !== created.number) {
      await closeIssue(created, `Superseded by release-blocked report #${keep.number}. Closing this duplicate.`);
      return { action: 'updated', number: keep.number };
    }
    await closeDuplicates(after, created, { all: Boolean(head && head === targetSha) });
    return { action: 'created', number: created.number };
  }

  async function resolveBlockedIssue() {
    const open = await openGuardIssues();
    if (open.length === 0) return { action: 'none' };
    const head = await getCurrentHead();
    const successIsHead = Boolean(head && head === targetSha);
    const targets = open.filter((issue) => {
      if (successIsHead) return true; // a green head supersedes any older alert
      const blocked = parseBlockedSha(issue);
      if (blocked) return blocked === targetSha;
      return issueReferencesSha(issue, targetSha);
    });
    if (targets.length === 0) return { action: 'none' };
    for (const issue of targets) {
      await closeIssue(
        issue,
        `CI now passes for \`${sha}\` (${serverUrl}/${repo}/commit/${sha}). Closing this release-blocked report.`,
      );
    }
    return { action: 'closed', number: targets[0].number, closed: targets.map((issue) => issue.number) };
  }

  // A completed CI run that did not pass: refresh the matching alert if one
  // exists, and only open a new one when this commit is the head of `main`.
  async function refreshBlockedIssue(result) {
    const open = await openGuardIssues();
    const matching = open.filter((issue) => parseBlockedSha(issue) === targetSha);
    if (matching.length === 0) {
      const head = await getCurrentHead();
      if (head === targetSha) return reportBlockedIssue(result);
      return { action: 'none' };
    }
    const body = buildBody(result);
    const target = matching[0];
    await api(`/repos/${repo}/issues/${target.number}`, { method: 'PATCH', body: { body } });
    await closeDuplicates(open, target);
    return { action: 'updated', number: target.number };
  }

  async function run() {
    if (isZeroSha(sha)) {
      return { state: 'skipped', detail: 'empty or zero commit SHA' };
    }
    if (mode === 'workflow_run') {
      const result = evaluateCiRuns(await listCiRuns());
      if (result.state === 'success') {
        const issue = await resolveBlockedIssue();
        return { ...result, issue };
      }
      if (result.state === 'failed') {
        const issue = await refreshBlockedIssue(result);
        return { ...result, issue };
      }
      // The completed event can race the API; never open an alert on a lagging read.
      return { ...result, issue: { action: 'none', reason: `CI is ${result.state}` } };
    }
    const result = await waitForCi();
    if (result.state === 'success') {
      const issue = await resolveBlockedIssue();
      return { ...result, issue };
    }
    const issue = await reportBlockedIssue(result);
    return { ...result, issue };
  }

  return {
    run,
    waitForCi,
    reportBlockedIssue,
    resolveBlockedIssue,
    refreshBlockedIssue,
    openGuardIssues,
    buildBody,
    listCiRuns,
    getCurrentHead,
  };
}

/* ------------------------------------------------- real GitHub API plumbing */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestSignal(timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0 || typeof AbortSignal === 'undefined') return undefined;
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  return controller.signal;
}

async function ghRequest(path, { method = 'GET', body, token, fetchImpl, timeoutMs } = {}) {
  const url = path.startsWith('http') ? path : `https://api.github.com${path}`;
  return fetchImpl(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'xdars-main-guard',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: requestSignal(timeoutMs),
  });
}

export function createRealApi({
  token,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  attempts = 4,
  baseDelayMs = 1_000,
  wait = sleep,
} = {}) {
  return async function api(path, opts = {}) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      let response;
      try {
        response = await ghRequest(path, { ...opts, token, fetchImpl, timeoutMs });
      } catch (error) {
        if (attempt === attempts - 1) {
          const timedOut =
            error && (error.name === 'TimeoutError' || error.name === 'AbortError');
          const reason = timedOut
            ? `timed out after ${timeoutMs}ms`
            : (error && error.message) || String(error);
          throw new Error(`GitHub API request to ${path} failed after ${attempts} attempt(s): ${reason}`);
        }
        await wait(baseDelayMs * 2 ** attempt);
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
      await wait(baseDelayMs * 2 ** attempt);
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
  const mode = process.env.EVENT_NAME === 'workflow_run' ? 'workflow_run' : 'push';
  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const runUrl = process.env.GUARD_RUN_URL || '';

  if (!token) throw new Error('GH_TOKEN or GITHUB_TOKEN is required');
  if (!repo) throw new Error('REPO (owner/name) is required');

  const guard = createGuard({
    api: createRealApi({ token }),
    repo,
    sha,
    mode,
    serverUrl,
    runUrl,
    sleep,
  });

  const result = await guard.run();

  if (result.state === 'skipped') {
    writeSummary(`### Main guard: skipped\n\n${result.detail}.`);
    return;
  }
  const issue = result.issue || {};
  if (result.state === 'success') {
    const closed =
      issue.action === 'closed' ? ` Closed release-blocked issue #${issue.number}.` : '';
    writeSummary(`### Main guard: CI passed\n\nCommit \`${sha}\` has a passing CI run.${closed}`);
    return;
  }
  if (issue.action === 'none' || issue.action === 'skipped') {
    writeSummary(
      `### Main guard: no action\n\n${describeBlocked(result)} for commit \`${sha}\`; ${issue.reason || 'no open alert to update'}.`,
    );
    return;
  }
  const reported =
    issue.number
      ? `${issue.action} issue #${issue.number}`
      : `${issue.action} a release-blocked issue`;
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
