'use strict';
/*
 * Main-branch release guard (tools/main-guard.mjs).
 *
 * Every case drives the guard against an in-memory fake of the GitHub API, so
 * no network, token or repository is touched. The rules under test are the ones
 * the alert lifecycle depends on:
 *   - a passing run opens nothing;
 *   - a missing/failed run opens exactly one marked alert;
 *   - a late registration or a successful re-run closes it;
 *   - a passing run for another commit never closes this commit's alert;
 *   - a passing run for the new head closes an older alert;
 *   - concurrent executions cannot leave two open alerts;
 *   - a human issue that shares the title is never adopted or closed;
 *   - API requests carry a timeout, retry, then fail visibly.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let modulePromise;
const load = () => (modulePromise ??= import('../tools/main-guard.mjs'));

const REPO = 'owner/name';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function run(number, { status = 'completed', conclusion = 'success', event = 'push' } = {}) {
  return {
    run_number: number,
    status,
    conclusion,
    event,
    html_url: `https://github.com/${REPO}/actions/runs/${number}`,
    created_at: new Date(Date.UTC(2026, 0, number)).toISOString(),
  };
}

function createFakeApi({ ciRuns = [], issues = [], head = null, onIssuesList = null } = {}) {
  let nextIssue = issues.length ? Math.max(...issues.map((issue) => issue.number)) + 1 : 1;
  const calls = [];
  const state = { ciRuns, issues, head };

  const api = async (rawPath, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push({ path: rawPath, method, body: opts.body });
    const url = new URL(`https://api.github.com${rawPath}`);
    const p = url.pathname;

    if (p === `/repos/${REPO}/actions/workflows/ci.yml/runs`) {
      return { workflow_runs: typeof state.ciRuns === 'function' ? state.ciRuns() : state.ciRuns };
    }
    if (p === `/repos/${REPO}/branches/main`) {
      return { commit: { sha: typeof state.head === 'function' ? state.head() : state.head } };
    }
    if (p === `/repos/${REPO}/issues` && method === 'GET') {
      if (onIssuesList) await onIssuesList(calls);
      const stateFilter = url.searchParams.get('state') || 'open';
      const page = Number(url.searchParams.get('page') || '1');
      const list = state.issues.filter((issue) => stateFilter === 'all' || issue.state === stateFilter);
      return page === 1 ? list : [];
    }
    if (p === `/repos/${REPO}/issues` && method === 'POST') {
      const issue = {
        number: nextIssue++,
        title: opts.body.title,
        body: opts.body.body,
        state: 'open',
        comments: [],
      };
      state.issues.push(issue);
      return issue;
    }
    const issueMatch = p.match(new RegExp(`^/repos/${REPO}/issues/(\\d+)$`));
    if (issueMatch) {
      const issue = state.issues.find((item) => item.number === Number(issueMatch[1]));
      if (!issue) throw new Error(`issue ${issueMatch[1]} not found`);
      if (method === 'PATCH') {
        if (opts.body.body !== undefined) issue.body = opts.body.body;
        if (opts.body.state !== undefined) issue.state = opts.body.state;
      }
      return issue;
    }
    const commentMatch = p.match(new RegExp(`^/repos/${REPO}/issues/(\\d+)/comments$`));
    if (commentMatch && method === 'POST') {
      const issue = state.issues.find((item) => item.number === Number(commentMatch[1]));
      if (!issue) throw new Error(`issue ${commentMatch[1]} not found`);
      issue.comments = issue.comments || [];
      issue.comments.push(opts.body.body);
      return { id: issue.comments.length };
    }
    throw new Error(`unexpected ${method} ${p}`);
  };

  return { api, calls, state, issues: state.issues };
}

function makeGuard(mod, fake, sha, { mode = 'push', timing = {} } = {}) {
  let clock = 0;
  return mod.createGuard({
    api: fake.api,
    repo: REPO,
    sha,
    mode,
    timing: { intervalMs: 10, missingGraceMs: 0, deadlineMs: 10_000, ...timing },
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
    },
  });
}

test('main-guard — a passing run makes no change and queries the main branch', async () => {
  const mod = await load();
  const fake = createFakeApi({ ciRuns: [run(1, { conclusion: 'success' })], head: SHA_A });
  const result = await makeGuard(mod, fake, SHA_A).run();

  assert.equal(result.state, 'success');
  assert.equal(result.issue.action, 'none');
  assert.equal(fake.issues.length, 0);
  assert.ok(
    fake.calls.some((call) => call.path.includes('branch=main')),
    'the CI runs query is scoped to main',
  );
});

test('main-guard — missing CI opens one marked alert for the head commit', async () => {
  const mod = await load();
  const fake = createFakeApi({ ciRuns: [], head: SHA_A });
  const result = await makeGuard(mod, fake, SHA_A).run();

  assert.equal(result.state, 'missing');
  assert.equal(result.issue.action, 'created');
  assert.equal(fake.issues.length, 1);
  const issue = fake.issues[0];
  assert.equal(issue.state, 'open');
  assert.ok(issue.body.includes(mod.ISSUE_MARKER));
  assert.ok(mod.isGuardIssue(issue));
  assert.equal(mod.parseBlockedSha(issue), SHA_A);
});

test('main-guard — a second failure updates the existing alert instead of duplicating it', async () => {
  const mod = await load();
  const fake = createFakeApi({ ciRuns: [run(1, { conclusion: 'failure' })], head: SHA_A });
  const first = await makeGuard(mod, fake, SHA_A).run();
  const second = await makeGuard(mod, fake, SHA_A).run();

  assert.equal(first.issue.action, 'created');
  assert.equal(second.issue.action, 'updated');
  assert.equal(fake.issues.length, 1);
  assert.equal(second.issue.number, first.issue.number);
});

test('main-guard — a successful re-run for the same commit closes its alert', async () => {
  const mod = await load();
  const fake = createFakeApi({ ciRuns: [run(1, { conclusion: 'failure' })], head: SHA_A });
  const created = await makeGuard(mod, fake, SHA_A).run();
  assert.equal(created.issue.action, 'created');

  fake.state.ciRuns = [run(1, { conclusion: 'success' })];
  const resolved = await makeGuard(mod, fake, SHA_A, { mode: 'workflow_run' }).run();

  assert.equal(resolved.state, 'success');
  assert.equal(resolved.issue.action, 'closed');
  assert.equal(fake.issues[0].state, 'closed');
  assert.ok(fake.issues[0].comments.some((comment) => comment.includes(SHA_A)));
});

test('main-guard — CI that registers late but passes within the window opens no alert', async () => {
  const mod = await load();
  let reads = 0;
  const fake = createFakeApi({
    ciRuns: () => (reads++ < 2 ? [] : [run(1, { conclusion: 'success' })]),
    head: SHA_A,
  });
  const guard = makeGuard(mod, fake, SHA_A, {
    timing: { intervalMs: 10, missingGraceMs: 1_000, deadlineMs: 1_000 },
  });
  const result = await guard.run();

  assert.equal(result.state, 'success');
  assert.equal(result.issue.action, 'none');
  assert.equal(fake.issues.length, 0);
});

test('main-guard — a late CI completion closes the alert opened for a delayed registration', async () => {
  const mod = await load();
  const fake = createFakeApi({ ciRuns: [], head: SHA_A });
  const blocked = await makeGuard(mod, fake, SHA_A).run();
  assert.equal(blocked.state, 'missing');
  assert.equal(blocked.issue.action, 'created');

  fake.state.ciRuns = [run(1, { conclusion: 'success' })];
  const resolved = await makeGuard(mod, fake, SHA_A, { mode: 'workflow_run' }).run();

  assert.equal(resolved.issue.action, 'closed');
  assert.equal(fake.issues[0].state, 'closed');
});

test('main-guard — a passing run for another commit never closes this commit alert', async () => {
  const mod = await load();
  const fake = createFakeApi({ ciRuns: [run(1, { conclusion: 'failure' })], head: SHA_A });
  await makeGuard(mod, fake, SHA_A).run();

  // SHA_B passes, but main is still at SHA_A: SHA_B is not the head.
  fake.state.ciRuns = [run(2, { conclusion: 'success' })];
  const result = await makeGuard(mod, fake, SHA_B, { mode: 'workflow_run' }).run();

  assert.equal(result.state, 'success');
  assert.equal(result.issue.action, 'none');
  assert.equal(fake.issues[0].state, 'open');
});

test('main-guard — a passing run for the new head closes an older alert', async () => {
  const mod = await load();
  const fake = createFakeApi({ ciRuns: [run(1, { conclusion: 'failure' })], head: SHA_A });
  await makeGuard(mod, fake, SHA_A).run();

  fake.state.ciRuns = [run(2, { conclusion: 'success' })];
  fake.state.head = SHA_B;
  const result = await makeGuard(mod, fake, SHA_B).run();

  assert.equal(result.state, 'success');
  assert.equal(result.issue.action, 'closed');
  assert.equal(fake.issues[0].state, 'closed');
});

test('main-guard — a human issue with the same title is never adopted or closed', async () => {
  const mod = await load();
  const human = {
    number: 7,
    title: mod.ISSUE_TITLE,
    body: 'A human wrote this.',
    state: 'open',
    comments: [],
  };
  const fake = createFakeApi({
    ciRuns: [run(1, { conclusion: 'failure' })],
    head: SHA_A,
    issues: [human],
  });

  const blocked = await makeGuard(mod, fake, SHA_A).run();
  assert.equal(blocked.issue.action, 'created');
  assert.equal(fake.issues.length, 2);
  assert.equal(human.state, 'open');
  assert.equal(human.body, 'A human wrote this.');
  assert.notEqual(blocked.issue.number, human.number);

  fake.state.ciRuns = [run(1, { conclusion: 'success' })];
  const resolved = await makeGuard(mod, fake, SHA_A, { mode: 'workflow_run' }).run();
  assert.equal(resolved.issue.action, 'closed');
  assert.equal(human.state, 'open');
  assert.equal(fake.issues.find((issue) => issue.number !== human.number).state, 'closed');
});

test('main-guard — concurrent executions leave exactly one open alert', async () => {
  const mod = await load();
  const fake = createFakeApi({
    ciRuns: [run(1, { conclusion: 'failure' })],
    head: SHA_A,
    onIssuesList: async () => {
      await new Promise((resolve) => setImmediate(resolve));
    },
  });

  const [first, second] = await Promise.all([
    makeGuard(mod, fake, SHA_A).run(),
    makeGuard(mod, fake, SHA_A).run(),
  ]);

  const open = fake.issues.filter((issue) => issue.state === 'open');
  assert.equal(open.length, 1, 'exactly one guard issue stays open');
  assert.equal(open[0].title, mod.ISSUE_TITLE);
  assert.ok(mod.isGuardIssue(open[0]));
  assert.ok([first.issue.number, second.issue.number].includes(open[0].number));
});

test('main-guard — an empty or zero commit SHA is skipped without API calls', async () => {
  const mod = await load();
  const fake = createFakeApi({ ciRuns: [], head: SHA_A });
  const result = await makeGuard(mod, fake, '0'.repeat(40)).run();

  assert.equal(result.state, 'skipped');
  assert.equal(fake.calls.length, 0);
});

test('main-guard — the latest CI run decides the verdict', async () => {
  const mod = await load();
  assert.equal(
    mod.evaluateCiRuns([run(1, { conclusion: 'failure' }), run(2, { conclusion: 'success' })]).state,
    'success',
  );
  assert.equal(
    mod.evaluateCiRuns([run(2, { conclusion: 'success' }), run(1, { conclusion: 'failure' })]).state,
    'success',
  );
  assert.equal(mod.evaluateCiRuns([run(1, { status: 'in_progress', conclusion: null })]).state, 'pending');
  assert.equal(mod.evaluateCiRuns([]).state, 'missing');
});

test('main-guard — API requests time out, retry, then fail visibly', async () => {
  const mod = await load();
  let attempts = 0;
  const hangingFetch = (url, opts) => {
    attempts += 1;
    assert.ok(opts.signal, 'a timeout signal is passed to fetch');
    return new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        reject(opts.signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
  };
  const api = mod.createRealApi({
    token: 'test-token',
    fetchImpl: hangingFetch,
    timeoutMs: 15,
    attempts: 3,
    baseDelayMs: 1,
    wait: async () => {},
  });

  // AbortSignal.timeout's timer is unref'd, so keep the loop alive until the
  // three attempts have timed out and the API call rejects.
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    await assert.rejects(api('/repos/owner/name/issues'), /failed after 3 attempt/);
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(attempts, 3, 'every attempt was retried before failing');
});

test('main-guard — retryable responses are retried and non-retryable ones fail at once', async () => {
  const mod = await load();

  const responses = [
    { status: 500, body: 'boom' },
    { status: 200, body: JSON.stringify({ ok: true }) },
  ];
  const fetchImpl = async () => {
    const next = responses.shift();
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: new Map(),
      text: async () => next.body || '',
    };
  };
  const api = mod.createRealApi({
    token: 't',
    fetchImpl,
    attempts: 3,
    baseDelayMs: 1,
    wait: async () => {},
  });
  assert.deepEqual(await api('/x'), { ok: true });

  let calls = 0;
  const notFound = async () => {
    calls += 1;
    return { ok: false, status: 404, headers: new Map(), text: async () => 'nope' };
  };
  const api2 = mod.createRealApi({
    token: 't',
    fetchImpl: notFound,
    attempts: 3,
    baseDelayMs: 1,
    wait: async () => {},
  });
  await assert.rejects(api2('/x'), /failed with 404/);
  assert.equal(calls, 1);
});

test('main-guard — the workflow listens to pushes and completed CI on main, serialized', () => {
  const yaml = fs.readFileSync(
    path.join(__dirname, '..', '.github', 'workflows', 'main-guard.yml'),
    'utf8',
  );
  assert.match(yaml, /workflow_run:/);
  assert.match(yaml, /workflows: \["CI"\]/);
  assert.match(yaml, /types: \[completed\]/);
  assert.match(yaml, /concurrency:/);
  assert.match(yaml, /cancel-in-progress: false/);
  assert.match(yaml, /issues: write/);
  assert.match(
    yaml,
    /TARGET_SHA: \$\{\{ github\.event\.after \|\| github\.event\.workflow_run\.head_sha \}\}/,
  );
});
