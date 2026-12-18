// Xdars exam-cycle load harness.
//
// One VU is one student taking one exam, from sign-in to result:
//
//   login (once) -> me -> assigned exams -> start (once) ->
//   answer saves spread across the HOLD window with think time -> submit (once) -> result (once)
//
// The session is created once per VU and reused for every request: no VU ever
// signs in twice, and no VU submits twice. A controlled answer (409 already
// submitted / 410 expired / 429 rate limited) is reported as such and ends that
// VU's cycle instead of being retried, so one bad account can not turn into a
// retry storm.
//
// SAFETY: `resolveTarget` runs in the init context, before k6 can send a single
// request. The production zone xdars.ir (including exam.xdars.ir) is refused
// with no opt-out; a remote host needs LOADTEST_ENV=staging, ALLOW_REMOTE=1 and
// CONFIRM_REMOTE_TARGET=<exact host>. See tools/loadtest/guard.js.
//
// Env:
//   BASE            API root (default http://localhost:4100/api/v1; local only)
//   LOADTEST_ENV    local (default) | staging
//   LEVEL           50 | 100 | 200 — selects that level's exam and assignment
//   VUS             number of students (defaults to LEVEL)
//   OFFSET          index into the student list, to pick a different cohort
//   RAMP            seconds over which VU start times are staggered (default 0)
//   HOLD            seconds each VU keeps answering before it submits (default 60)
//   THINK_MIN/MAX   think time between saves in seconds (default 15 / 30)
//   MAX_SAVES       upper bound on saves per VU (default 200)
//   SHARED_NAT_IP   opt-in only: send this single address as X-Forwarded-For
//                   for every VU, to simulate one school behind one NAT.
//                   Unset by default — no synthetic address is ever sent.
//   FIXTURES        fixtures.json written by seed.mjs (default /scripts/fixtures.json)
//   STUDENTS        students.json written by seed.mjs (default /scripts/students.json)
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';
import { SharedArray } from 'k6/data';
import { resolveTarget, describeTarget } from './guard.js';

// ------------------------------------------------------------------ target
// Throwing here aborts the run before the first request: no HTTP is sent to a
// refused target, by construction rather than by convention.
const target = resolveTarget(__ENV);
const BASE = target.base;

// ------------------------------------------------------------------ config
const LEVEL = Number(__ENV.LEVEL || 50);
const VUS = Math.max(1, Math.floor(Number(__ENV.VUS || LEVEL)));
const OFFSET = Math.max(0, Math.floor(Number(__ENV.OFFSET || 0)));
const RAMP = Math.max(0, Number(__ENV.RAMP || 0));
const HOLD = Math.max(1, Number(__ENV.HOLD || 60));
const THINK_MIN = Math.max(0, Number(__ENV.THINK_MIN || 15));
const THINK_MAX = Math.max(THINK_MIN, Number(__ENV.THINK_MAX || 30));
const MAX_SAVES = Math.max(1, Math.floor(Number(__ENV.MAX_SAVES || 200)));
const SHARED_NAT_IP = String(__ENV.SHARED_NAT_IP == null ? '' : __ENV.SHARED_NAT_IP).trim();

if (!Number.isFinite(LEVEL) || LEVEL <= 0) throw new Error(`LEVEL must be a positive number, got ${__ENV.LEVEL}`);
if (!Number.isFinite(THINK_MIN) || !Number.isFinite(THINK_MAX)) throw new Error('THINK_MIN/THINK_MAX must be numbers');
if (!Number.isFinite(HOLD) || HOLD <= 0) throw new Error(`HOLD must be a positive number of seconds, got ${__ENV.HOLD}`);

const fixtures = JSON.parse(open(__ENV.FIXTURES || '/scripts/fixtures.json'));
const students = new SharedArray('students', () => JSON.parse(open(__ENV.STUDENTS || '/scripts/students.json')));

const examId = fixtures[`exam_${LEVEL}`];
const assignmentId = fixtures[`assignment_${LEVEL}`];
if (!assignmentId) throw new Error(`fixtures have no assignment for LEVEL=${LEVEL}; re-run tools/loadtest/seed.mjs`);
if (!students.length) throw new Error('students.json is empty; re-run tools/loadtest/seed.mjs');

// ----------------------------------------------------------------- metrics
// One Trend per step, so a slow answer save can never hide behind a fast login.
const loginMs = new Trend('login_ms', true);
const meMs = new Trend('me_ms', true);
const assignmentsMs = new Trend('assignments_ms', true);
const startMs = new Trend('start_ms', true);
const saveMs = new Trend('save_ms', true);
const submitMs = new Trend('submit_ms', true);
const resultMs = new Trend('result_ms', true);

// Required-operation success rates (the 99% gate) and the whole-cycle rate.
const loginSuccess = new Rate('login_success');
const meSuccess = new Rate('me_success');
const assignmentsSuccess = new Rate('assignments_success');
const startSuccess = new Rate('start_success');
const saveSuccess = new Rate('save_success');
const submitSuccess = new Rate('submit_success');
const resultSuccess = new Rate('result_success');
const cycleSuccess = new Rate('cycle_success');

// Infrastructure failures (5xx, network, timeout, unexpected 4xx) are kept
// apart from answers the API is expected to give (409/410/429).
const realErrorRate = new Rate('real_error_rate');
const controlledRate = new Rate('controlled_response_rate');

const answersSaved = new Counter('answers_saved');
const saveFailures = new Counter('answer_save_failures');
const attemptsStarted = new Counter('attempts_started');
const attemptsResumed = new Counter('attempts_resumed');
const attemptsSubmitted = new Counter('attempts_submitted');
const resultsReceived = new Counter('results_received');
const duplicateSubmits = new Counter('duplicate_submits');
const cyclesCompleted = new Counter('cycles_completed');
const controlledConflicts = new Counter('controlled_conflicts');
const rateLimitedResponses = new Counter('rate_limited_responses');

// ----------------------------------------------------------------- options
// Time thresholds are PROVISIONAL starting points for a disposable environment,
// not owner-approved SLOs. They are meant to be re-baselined after the first
// run on the real staging host.
export const options = {
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  summaryTimeUnit: 'ms',
  scenarios: {
    exam_cycle: {
      // Exactly one iteration per VU: one sign-in, one attempt, one submit.
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: 1,
      maxDuration: `${Math.ceil(RAMP + HOLD + 180)}s`,
      gracefulStop: '60s'
    }
  },
  thresholds: {
    login_ms: ['p(95)<1500', 'p(99)<3000'],
    me_ms: ['p(95)<1200', 'p(99)<2500'],
    assignments_ms: ['p(95)<1200', 'p(99)<2500'],
    start_ms: ['p(95)<2000', 'p(99)<4000'],
    save_ms: ['p(95)<800', 'p(99)<1600'],
    submit_ms: ['p(95)<3000', 'p(99)<6000'],
    result_ms: ['p(95)<1200', 'p(99)<2500'],
    login_success: ['rate>=0.99'],
    assignments_success: ['rate>=0.99'],
    start_success: ['rate>=0.99'],
    save_success: ['rate>=0.99'],
    submit_success: ['rate>=0.99'],
    result_success: ['rate>=0.99'],
    cycle_success: ['rate>=0.99'],
    real_error_rate: ['rate<0.01']
  }
};

// ------------------------------------------------------------- classifying
// 0 = network error/timeout. 409/410/423/429 = the API answering a known state.
// Anything else >= 400 is a real failure: the harness asked something the
// contract does not answer that way.
function isControlled(status) {
  return status === 409 || status === 410 || status === 423 || status === 429;
}

function recordOutcome(metric, res) {
  const status = Number(res && res.status ? res.status : 0);
  if (status === 429) rateLimitedResponses.add(1);
  if (status === 409 || status === 410 || status === 423) controlledConflicts.add(1);
  const ok = status >= 200 && status < 300;
  if (ok) {
    controlledRate.add(false);
    realErrorRate.add(false);
    metric.add(true);
    return 'ok';
  }
  if (isControlled(status)) {
    controlledRate.add(true);
    realErrorRate.add(false);
    metric.add(false);
    return 'controlled';
  }
  controlledRate.add(false);
  realErrorRate.add(true);
  metric.add(false);
  return 'real_error';
}

function baseHeaders() {
  const headers = { 'content-type': 'application/json' };
  // No synthetic client address by default. A shared-NAT run is an explicit
  // scenario, not something the harness does on its own.
  if (SHARED_NAT_IP) headers['x-forwarded-for'] = SHARED_NAT_IP;
  return headers;
}

/** A valid answer for the question's own type, varied per save. */
function answerFor(question, round) {
  const options = Array.isArray(question.options) ? question.options : [];
  const slot = options.length ? round % options.length : 0;
  if (question.type === 'multi') return [slot];
  if (question.type === 'tf') return round % 2 === 0;
  if (question.type === 'numeric') return String(2 + (round % 9));
  if (question.type === 'short' || question.type === 'fill' || question.type === 'essay') {
    return `answer ${round}`;
  }
  // mcq (and anything unknown the exam may carry): an option index.
  return options.length ? slot : 0;
}

function think() {
  if (THINK_MAX <= 0) return;
  const span = THINK_MAX - THINK_MIN;
  sleep(THINK_MIN + Math.random() * span);
}

// ---------------------------------------------------------------- the cycle
export default function () {
  // Staggered start inside the iteration: the VUs ramp in without a second
  // iteration, so nobody signs in twice.
  if (RAMP > 0 && VUS > 1) sleep((RAMP * (__VU - 1)) / VUS);

  const student = students[(OFFSET + __VU - 1) % students.length];
  const headers = baseHeaders();

  // 1. sign in — once per VU, never retried.
  let res = http.post(
    `${BASE}/auth/student/login`,
    JSON.stringify({ nationalCode: student.nationalCode, password: student.password }),
    { headers: headers, tags: { step: 'login' } }
  );
  loginMs.add(res.timings.duration);
  if (recordOutcome(loginSuccess, res) !== 'ok') return;

  const token = res.json('accessToken');
  if (!token) {
    throw new Error(
      'login returned no accessToken: this API runs with AUTH_BEARER_TOKENS=0 (cookie-only). ' +
        'Set AUTH_BEARER_TOKENS=1 on the disposable API, or extend the harness for cookie+CSRF auth.'
    );
  }
  const auth = { ...headers, authorization: `Bearer ${token}` };

  // 2. own account
  res = http.get(`${BASE}/auth/me`, { headers: auth, tags: { step: 'me' } });
  meMs.add(res.timings.duration);
  if (recordOutcome(meSuccess, res) !== 'ok') return;

  // 3. assigned exams — and the fixture must really be in the student's list.
  res = http.get(`${BASE}/student/assignments`, { headers: auth, tags: { step: 'assignments' } });
  assignmentsMs.add(res.timings.duration);
  if (recordOutcome(assignmentsSuccess, res) !== 'ok') return;
  const listed = res.json();
  const visible = Array.isArray(listed) && listed.some((row) => row && row.assignmentId === assignmentId);
  if (!visible) {
    // The exam is not assigned to this cohort: a seeding/cohort problem, not a
    // performance result. Report it as a failed required operation and stop.
    assignmentsSuccess.add(false);
    realErrorRate.add(true);
    return;
  }

  // 4. open the exam — once. A 409 here means this student already sat it, which
  // is a controlled answer: report it and stop this VU instead of retrying.
  res = http.post(
    `${BASE}/student/assignments/${assignmentId}/start`,
    '{}',
    { headers: auth, tags: { step: 'start' } }
  );
  startMs.add(res.timings.duration);
  if (recordOutcome(startSuccess, res) !== 'ok') return;
  const opened = res.json();
  if (opened && opened.expired) {
    startSuccess.add(false);
    controlledConflicts.add(1);
    return;
  }
  const attempt = opened && opened.attempt;
  const attemptId = attempt && attempt.id;
  if (!attemptId) {
    startSuccess.add(false);
    realErrorRate.add(true);
    return;
  }
  attemptsStarted.add(1);
  if (opened.resumed === true) attemptsResumed.add(1);

  const questions = (attempt.exam && attempt.exam.questions) || [];
  if (!questions.length) {
    startSuccess.add(false);
    realErrorRate.add(true);
    return;
  }

  // 5. answer saves for the whole hold window, with think time between them.
  const deadline = Date.now() + HOLD * 1000;
  let saves = 0;
  let saveFailed = false;
  while (Date.now() < deadline && saves < MAX_SAVES) {
    const question = questions[saves % questions.length];
    const value = answerFor(question, saves);
    const saved = http.put(
      `${BASE}/student/attempts/${attemptId}/answers/${question.id}`,
      JSON.stringify({ answer: value }),
      { headers: auth, tags: { step: 'save_answer' } }
    );
    saveMs.add(saved.timings.duration);
    const outcome = recordOutcome(saveSuccess, saved);
    if (outcome === 'ok') {
      answersSaved.add(1);
      saves += 1;
    } else {
      saveFailures.add(1);
      // A submitted/expired/rate-limited attempt can not be saved any more:
      // stop saving, keep the cycle honest, and go straight to submit.
      if (outcome === 'controlled') {
        saveFailed = true;
        break;
      }
      saveFailed = true;
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    // Think time, clipped so the last pause does not run far past the hold.
    if (THINK_MAX > 0) {
      const span = THINK_MAX - THINK_MIN;
      const pause = THINK_MIN + Math.random() * span;
      sleep(Math.min(pause, remaining / 1000));
    }
  }

  // 6. submit — exactly once, never retried.
  res = http.post(
    `${BASE}/student/attempts/${attemptId}/submit`,
    '{}',
    { headers: auth, tags: { step: 'submit' } }
  );
  submitMs.add(res.timings.duration);
  const submitOutcome = recordOutcome(submitSuccess, res);
  let submitted = false;
  if (submitOutcome === 'ok') {
    const body = res.json();
    // The real idempotency contract: a repeated submit answers 201 with
    // duplicate:true, never 409. Seeing it on a first submit means this attempt
    // was already finished — an integrity anomaly, counted and failed.
    if (body && body.duplicate === true) {
      duplicateSubmits.add(1);
      submitSuccess.add(false);
    } else if (body && body.expired === true) {
      controlledConflicts.add(1);
      submitSuccess.add(false);
    } else {
      submitted = true;
      attemptsSubmitted.add(1);
    }
  }

  // 7. result — read once, whether or not the teacher has released the score.
  res = http.get(`${BASE}/student/attempts/${attemptId}/result`, { headers: auth, tags: { step: 'result' } });
  resultMs.add(res.timings.duration);
  const resultOutcome = recordOutcome(resultSuccess, res);
  const gotResult = resultOutcome === 'ok';
  if (gotResult) resultsReceived.add(1);

  const complete = submitted && gotResult && !saveFailed;
  if (complete) cyclesCompleted.add(1);
  cycleSuccess.add(complete);
  check(res, {
    'cycle completed': () => complete,
    'result readable': (r) => r.status === 200
  });
}

/** Printed before the run so the target and cohort are in the log. */
export function setup() {
  console.log(`target ${describeTarget(target)} level=${LEVEL} vus=${VUS} hold=${HOLD}s think=${THINK_MIN}-${THINK_MAX}s`);
  return { examId: examId };
}
