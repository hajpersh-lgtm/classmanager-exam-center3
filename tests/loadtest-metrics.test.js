'use strict';
/*
 * Metric sample counting for the load harness.
 *
 * The audit finding: a controlled answer could be recorded once by the response
 * classifier and again by the caller, so `start_success`/`save_success`/`cycle_success`
 * were counted twice for the same request. Reading the k6 script can not prove
 * that is fixed, so these tests execute the real cycle (`tools/loadtest/cycle.js`)
 * against fake HTTP and fake metrics and count the samples each operation's Rate
 * receives on every path:
 *
 *   - a successful request,
 *   - an HTTP error (5xx, network, unexpected 4xx),
 *   - a controlled answer (409/410/423/429),
 *   - a 2xx whose body is semantically invalid.
 *
 * `fetch` is replaced with a throwing stub: a test that reaches for the network
 * fails instead of sending a request.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

globalThis.fetch = () => {
  throw new Error('network access is not allowed in load-harness tests');
};

const moduleUrl = (name) => pathToFileURL(path.join(__dirname, '..', 'tools', 'loadtest', name)).href;

let outcome = null;
let cycle = null;
before(async () => {
  outcome = await import(moduleUrl('outcome.js'));
  cycle = await import(moduleUrl('cycle.js'));
});

const RATES = [
  'loginSuccess',
  'meSuccess',
  'assignmentsSuccess',
  'startSuccess',
  'saveSuccess',
  'submitSuccess',
  'resultSuccess',
  'cycleSuccess'
];
const TRENDS = ['loginMs', 'meMs', 'assignmentsMs', 'startMs', 'saveMs', 'submitMs', 'resultMs'];
const COUNTERS = [
  'semanticFailures',
  'answersSaved',
  'saveFailures',
  'attemptsStarted',
  'attemptsResumed',
  'attemptsSubmitted',
  'resultsReceived',
  'duplicateSubmits',
  'cyclesCompleted',
  'controlledConflicts',
  'rateLimitedResponses'
];

function fakeMetrics() {
  const metrics = {};
  for (const name of [...RATES, ...TRENDS, ...COUNTERS]) {
    metrics[name] = {
      samples: [],
      add(value) {
        this.samples.push(value);
      }
    };
  }
  return metrics;
}

function response(status, body) {
  return {
    status: status,
    timings: { duration: 5 },
    body: body === undefined ? '' : JSON.stringify(body),
    json(key) {
      if (key === undefined) return body;
      return body == null ? undefined : body[key];
    }
  };
}

/** A fake k6 `http` whose answer comes from `route(method, url)`. */
function fakeHttp(route) {
  const calls = [];
  const handle = (method) => (url, body, params) => {
    calls.push({ method: method, url: url, body: body, params: params });
    return route(method, url, body);
  };
  return { post: handle('post'), get: handle('get'), put: handle('put'), calls: calls };
}

const ASSIGNMENT = 'assignment-50';

/** The happy path, with individual steps replaced by `overrides`. */
function happyRoutes(overrides) {
  const steps = Object.assign(
    {
      login: () => response(201, { accessToken: 'token' }),
      me: () => response(200, { id: 'user-1' }),
      assignments: () => response(200, [{ assignmentId: ASSIGNMENT, examId: 'exam-50' }]),
      start: () =>
        response(201, {
          attempt: { id: 'attempt-1', exam: { questions: [{ id: 'q1', type: 'mcq', options: ['1', '2', '3', '4'] }] } }
        }),
      save: () => response(200, { saved: true }),
      submit: () => response(201, { id: 'attempt-1', duplicate: false }),
      result: () => response(200, { score: 1 })
    },
    overrides || {}
  );
  return (method, url) => {
    if (url.endsWith('/auth/student/login')) return steps.login();
    if (url.endsWith('/auth/me')) return steps.me();
    if (url.endsWith('/student/assignments')) return steps.assignments();
    if (url.includes('/start')) return steps.start();
    if (url.includes('/answers/')) return steps.save();
    if (url.endsWith('/submit')) return steps.submit();
    if (url.endsWith('/result')) return steps.result();
    throw new Error(`unexpected request ${method} ${url}`);
  };
}

/** A controllable clock: `sleep` really advances it. */
function clock() {
  let now = 0;
  return {
    now: () => now,
    sleep: (seconds) => {
      now += seconds * 1000;
    },
    advance: (ms) => {
      now += ms;
    }
  };
}

function run(overrides) {
  const source = overrides || {};
  const metrics = source.metrics || fakeMetrics();
  const time = source.clock || clock();
  const http = source.http || fakeHttp(happyRoutes(source.routes));
  const verdict = cycle.runCycle({
    http: http,
    sleep: time.sleep,
    now: time.now,
    metrics: metrics,
    base: 'http://localhost:4100/api/v1',
    student: { nationalCode: '0012345678', password: 'Student123!' },
    assignmentId: ASSIGNMENT,
    headers: { 'content-type': 'application/json' },
    holdSeconds: source.holdSeconds == null ? 60 : source.holdSeconds,
    thinkMin: 15,
    thinkMax: 30,
    maxSaves: source.maxSaves == null ? 5 : source.maxSaves
  });
  return { verdict: verdict, metrics: metrics, http: http };
}

const samples = (metrics, name) => metrics[name].samples;

/** Each operation's Rate holds exactly one sample per request it made. */
function assertOneSamplePerRequest(metrics, http) {
  const count = (matches) => http.calls.filter((call) => matches(call.url)).length;
  assert.equal(samples(metrics, 'loginSuccess').length, count((url) => url.endsWith('/auth/student/login')), 'login');
  assert.equal(samples(metrics, 'meSuccess').length, count((url) => url.endsWith('/auth/me')), 'me');
  assert.equal(samples(metrics, 'assignmentsSuccess').length, count((url) => url.endsWith('/student/assignments')), 'assignments');
  assert.equal(samples(metrics, 'startSuccess').length, count((url) => url.endsWith('/start')), 'start');
  assert.equal(samples(metrics, 'saveSuccess').length, count((url) => url.includes('/answers/')), 'save');
  assert.equal(samples(metrics, 'submitSuccess').length, count((url) => url.endsWith('/submit')), 'submit');
  assert.equal(samples(metrics, 'resultSuccess').length, count((url) => url.endsWith('/result')), 'result');
  assert.equal(samples(metrics, 'cycleSuccess').length, 1, 'one cycle sample per VU');
}

// ------------------------------------------------------------- classification

test('recordOperation adds exactly one sample per response', () => {
  for (const [status, expected] of [
    [200, true],
    [201, true],
    [204, true],
    [409, false],
    [410, false],
    [423, false],
    [429, false],
    [400, false],
    [500, false],
    [503, false],
    [0, false]
  ]) {
    const metric = { samples: [], add(value) { this.samples.push(value); } };
    const result = outcome.recordOperation(metric, response(status, {}));
    assert.equal(metric.samples.length, 1, `status ${status} must record one sample`);
    assert.equal(metric.samples[0], expected, `status ${status}`);
    assert.equal(result.status, status);
  }
});

test('classifyStatus separates ok, controlled and real errors', () => {
  assert.equal(outcome.classifyStatus(201), 'ok');
  assert.equal(outcome.classifyStatus(409), 'controlled');
  assert.equal(outcome.classifyStatus(410), 'controlled');
  assert.equal(outcome.classifyStatus(423), 'controlled');
  assert.equal(outcome.classifyStatus(429), 'controlled');
  assert.equal(outcome.classifyStatus(400), 'real_error');
  assert.equal(outcome.classifyStatus(500), 'real_error');
  assert.equal(outcome.classifyStatus(0), 'real_error');
});

test('semantic validation is a separate signal with its own codes', () => {
  assert.equal(outcome.evaluateSemantics('assignments', [{ assignmentId: 'other' }], { assignmentId: ASSIGNMENT }).code, 'assignment_not_listed');
  assert.equal(outcome.evaluateSemantics('assignments', [], { assignmentId: ASSIGNMENT }).code, 'assignment_not_listed');
  assert.equal(outcome.evaluateSemantics('start', { expired: true }).code, 'attempt_expired');
  assert.equal(outcome.evaluateSemantics('start', { attempt: null }).code, 'attempt_missing');
  assert.equal(outcome.evaluateSemantics('start', { attempt: { id: 'a', exam: { questions: [] } } }).code, 'attempt_no_questions');
  assert.equal(outcome.evaluateSemantics('submit', { duplicate: true }).code, 'duplicate_submit');
  assert.equal(outcome.evaluateSemantics('submit', { expired: true }).code, 'attempt_expired');
  assert.equal(outcome.evaluateSemantics('result', null).code, 'result_missing');
  assert.equal(outcome.evaluateSemantics('start', { attempt: { id: 'a', exam: { questions: [{ id: 'q' }] } } }).ok, true);
});

// ------------------------------------------------------------- the whole cycle

test('a successful cycle records one sample per request and completes', () => {
  const { verdict, metrics, http } = run({});
  assert.equal(verdict.complete, true);
  assert.equal(verdict.holdTruncated, false);
  // A 60 s window with a 15–30 s think time holds three or four saves.
  assert.ok(verdict.saves >= 3 && verdict.saves <= 5, `unexpected save count ${verdict.saves}`);
  assertOneSamplePerRequest(metrics, http);
  assert.deepEqual(samples(metrics, 'cycleSuccess'), [true]);
  assert.equal(samples(metrics, 'semanticFailures').length, 0, 'a clean cycle has no semantic failures');
  assert.deepEqual(samples(metrics, 'saveSuccess'), Array(verdict.saves).fill(true));
  assert.equal(samples(metrics, 'saveMs').length, verdict.saves);
  assert.equal(samples(metrics, 'answersSaved').length, verdict.saves);
  assert.equal(samples(metrics, 'attemptsStarted').length, 1);
  assert.equal(samples(metrics, 'attemptsSubmitted').length, 1);
  assert.equal(samples(metrics, 'resultsReceived').length, 1);
  assert.equal(samples(metrics, 'cyclesCompleted').length, 1);
});

test('an HTTP error ends the cycle with exactly one false sample and no retry', () => {
  for (const status of [500, 503, 0, 400]) {
    const { verdict, metrics, http } = run({ routes: { login: () => response(status, { message: 'no' }) } });
    assert.equal(verdict.stoppedAt, 'login', `status ${status}`);
    assert.deepEqual(samples(metrics, 'loginSuccess'), [false], `status ${status}`);
    assert.deepEqual(samples(metrics, 'cycleSuccess'), [false], `status ${status}`);
    assert.equal(http.calls.length, 1, `status ${status} must not retry the login`);
    for (const name of ['meSuccess', 'assignmentsSuccess', 'startSuccess', 'saveSuccess', 'submitSuccess', 'resultSuccess']) {
      assert.equal(samples(metrics, name).length, 0, `${name} must not be sampled for a failed login`);
    }
  }
});

test('a controlled 409 on start is one false sample, not a semantic failure', () => {
  const { verdict, metrics } = run({ routes: { start: () => response(409, { message: 'already started' }) } });
  assert.equal(verdict.stoppedAt, 'start');
  assert.deepEqual(samples(metrics, 'startSuccess'), [false]);
  assert.equal(samples(metrics, 'semanticFailures').length, 0);
  assert.deepEqual(samples(metrics, 'cycleSuccess'), [false]);
});

test('a 2xx with an assignment the student does not have is not a second success sample', () => {
  const { verdict, metrics } = run({ routes: { assignments: () => response(200, [{ assignmentId: 'other' }]) } });
  assert.equal(verdict.stoppedAt, 'assignments');
  assert.equal(verdict.semanticCode, 'assignment_not_listed');
  assert.deepEqual(samples(metrics, 'assignmentsSuccess'), [true], 'the HTTP call succeeded: exactly one true sample');
  assert.deepEqual(samples(metrics, 'semanticFailures'), [1]);
  assert.equal(samples(metrics, 'startSuccess').length, 0, 'the cycle must not open the exam');
});

test('a 2xx expired start records one HTTP sample and one semantic failure', () => {
  const { verdict, metrics } = run({ routes: { start: () => response(200, { expired: true }) } });
  assert.equal(verdict.stoppedAt, 'start');
  assert.equal(verdict.semanticCode, 'attempt_expired');
  assert.deepEqual(samples(metrics, 'startSuccess'), [true]);
  assert.deepEqual(samples(metrics, 'semanticFailures'), [1]);
  assert.deepEqual(samples(metrics, 'controlledConflicts'), [1]);
  assert.equal(samples(metrics, 'saveSuccess').length, 0);
});

test('a 2xx start without an attempt or questions fails semantically, once', () => {
  for (const [label, body] of [
    ['missing attempt', { attempt: null }],
    ['no questions', { attempt: { id: 'a1', exam: { questions: [] } } }],
    ['empty body', {}]
  ]) {
    const { verdict, metrics } = run({ routes: { start: () => response(201, body) } });
    assert.equal(verdict.stoppedAt, 'start', label);
    assert.equal(samples(metrics, 'startSuccess').length, 1, `${label}: one sample`);
    assert.equal(samples(metrics, 'startSuccess')[0], true, `${label}: the HTTP result was a success`);
    assert.equal(samples(metrics, 'semanticFailures').length, 1, `${label}: one semantic failure`);
  }
});

test('a duplicate submit on a first submit fails the cycle without a second sample', () => {
  const { verdict, metrics } = run({ routes: { submit: () => response(201, { duplicate: true }) } });
  assert.equal(verdict.stoppedAt, 'submit');
  assert.equal(verdict.semanticCode, 'duplicate_submit');
  assert.deepEqual(samples(metrics, 'submitSuccess'), [true]);
  assert.deepEqual(samples(metrics, 'semanticFailures'), [1]);
  assert.deepEqual(samples(metrics, 'duplicateSubmits'), [1]);
  assert.deepEqual(samples(metrics, 'cycleSuccess'), [false]);
  assert.equal(samples(metrics, 'attemptsSubmitted').length, 0);
  assert.equal(samples(metrics, 'resultsReceived').length, 0);
});

test('an unreadable result body is a semantic failure, not a success', () => {
  const { verdict, metrics } = run({ routes: { result: () => response(200, null) } });
  assert.equal(verdict.stoppedAt, 'result');
  assert.equal(verdict.semanticCode, 'result_missing');
  assert.deepEqual(samples(metrics, 'resultSuccess'), [true]);
  assert.deepEqual(samples(metrics, 'semanticFailures'), [1]);
  assert.deepEqual(samples(metrics, 'cycleSuccess'), [false]);
});

test('a controlled 410 mid-hold stops saving and keeps the sample count honest', () => {
  let saved = 0;
  const { verdict, metrics, http } = run({
    routes: {
      save: () => {
        saved += 1;
        return saved === 1 ? response(200, { saved: true }) : response(410, { message: 'expired' });
      }
    }
  });
  assert.deepEqual(samples(metrics, 'saveSuccess'), [true, false], 'one sample per save request, in order');
  assert.equal(samples(metrics, 'saveSuccess').length, http.calls.filter((call) => call.url.includes('/answers/')).length);
  assert.deepEqual(samples(metrics, 'saveFailures'), [1]);
  assert.equal(samples(metrics, 'answersSaved').length, 1);
  assert.equal(verdict.complete, false, 'a cycle whose saves stopped early is not complete');
  assert.deepEqual(samples(metrics, 'cycleSuccess'), [false]);
  // The cycle still submits exactly once and reads the result once.
  assert.equal(http.calls.filter((call) => call.url.endsWith('/submit')).length, 1);
  assert.equal(http.calls.filter((call) => call.url.endsWith('/result')).length, 1);
});

test('reaching the save cap before the deadline is a scenario failure, not a cycle', () => {
  const { verdict, metrics } = run({ maxSaves: 2, clock: { now: () => 0, sleep: () => {} } });
  assert.equal(verdict.holdTruncated, true);
  assert.equal(verdict.complete, false);
  assert.deepEqual(samples(metrics, 'semanticFailures'), [1]);
  assert.deepEqual(samples(metrics, 'cycleSuccess'), [false]);
});

test('the cycle rate is sampled once per VU even when the cycle stops early', () => {
  const { metrics } = run({ routes: { assignments: () => response(500, {}) } });
  assert.equal(samples(metrics, 'cycleSuccess').length, 1);
  assert.equal(samples(metrics, 'cycleSuccess')[0], false);
});

test('the cycle makes no request to any host but the authorized base', () => {
  const { http } = run({});
  assert.ok(http.calls.length > 0);
  for (const call of http.calls) {
    assert.match(call.url, /^http:\/\/localhost:4100\/api\/v1\//);
  }
});
