// Xdars exam-cycle load harness.
//
// One VU is one student taking one exam, from sign-in to result:
//
//   login (once) -> me -> assigned exams -> start (once) ->
//   answer saves spread across the HOLD window with think time -> submit (once) -> result (once)
//
// The session is created once per VU and reused for every request: no VU ever
// signs in twice, and no VU submits twice. The cycle itself lives in cycle.js so
// the Node tests execute the same code with fake HTTP and count the samples each
// operation records.
//
// SAFETY: `resolveTarget` runs in the init context, before k6 can send a single
// request. The production zone xdars.ir (including exam.xdars.ir) is refused
// with no opt-out; a remote host is authorized only by an audited entry in
// STAGING_TARGETS (guard.js), no environment variable can add one, and `setup`
// proves the identity of that environment — the API root has to answer from the
// one address the entry commits — before any load starts. k6 pins the connection
// to that address with `hosts` and follows no redirect. Because `hosts` is fixed
// in the init context, before `setup` can observe the probe's peer, the policy
// allows exactly one address per entry (`guard.committedAddress`), and `setup`
// checks that the pin it will use is the address its probe reached — so the
// proven address is the address every later request reaches. "Local" is a loopback
// address *literal* only (`127.0.0.0/8` or `::1`); `localhost`, `0.0.0.0` and a
// compose service name such as `api` are refused, so a local run resolves no
// names and `hosts` stays empty. See tools/loadtest/guard.js.
//
// Env:
//   BASE            API root (default http://127.0.0.1:4100/api/v1; local is a
//                   loopback address literal only)
//   LOADTEST_ENV    local (default) | staging
//   LEVEL           50 | 100 | 200 — selects that level's exam and assignment
//   VUS             number of students (defaults to LEVEL)
//   OFFSET          index into the student list, to pick a different cohort
//   RAMP            seconds over which VU start times are staggered (default 0)
//   HOLD            seconds each VU keeps answering before it submits (default 60)
//   THINK_MIN/MAX   think time between saves in seconds (default 15 / 30)
//   MAX_SAVES       optional cap on saves per VU. Omitted, it is derived from
//                   HOLD/THINK_MIN so the VU stays active for the whole window;
//                   a smaller explicit cap is refused at init.
//   SHARED_NAT_IP   opt-in only: send this single address as X-Forwarded-For
//                   for every VU, to simulate one school behind one NAT.
//                   Unset by default — no synthetic address is ever sent.
//   FIXTURES        fixtures.json written by seed.mjs (default /scripts/fixtures.json)
//   STUDENTS        students.json written by seed.mjs (default /scripts/students.json)
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';
import { SharedArray } from 'k6/data';
import { resolveTarget, describeTarget, verifyStagingIdentity, stagingHostsPin, k6HostsPin } from './guard.js';
import { resolveSaveBudget } from './hold-budget.js';
import { runCycle } from './cycle.js';
import { classifyStatus } from './outcome.js';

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
const SHARED_NAT_IP = String(__ENV.SHARED_NAT_IP == null ? '' : __ENV.SHARED_NAT_IP).trim();

if (!Number.isFinite(LEVEL) || LEVEL <= 0) throw new Error(`LEVEL must be a positive number, got ${__ENV.LEVEL}`);
if (!Number.isFinite(THINK_MIN) || !Number.isFinite(THINK_MAX)) throw new Error('THINK_MIN/THINK_MAX must be numbers');
if (!Number.isFinite(HOLD) || HOLD <= 0) throw new Error(`HOLD must be a positive number of seconds, got ${__ENV.HOLD}`);

// A cap below the window's capacity would end the hold early and leave the VU
// idle: refuse it here rather than reporting an idle VU as a completed cycle.
const saveBudget = resolveSaveBudget({ holdSeconds: HOLD, thinkMinSeconds: THINK_MIN, maxSaves: __ENV.MAX_SAVES });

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
// Each receives exactly one sample per request (see outcome.js).
const loginSuccess = new Rate('login_success');
const meSuccess = new Rate('me_success');
const assignmentsSuccess = new Rate('assignments_success');
const startSuccess = new Rate('start_success');
const saveSuccess = new Rate('save_success');
const submitSuccess = new Rate('submit_success');
const resultSuccess = new Rate('result_success');
const cycleSuccess = new Rate('cycle_success');

// Infrastructure failures (5xx, network, timeout, unexpected 4xx) are kept
// apart from answers the API is expected to give (409/410/423/429).
const realErrorRate = new Rate('real_error_rate');
const controlledRate = new Rate('controlled_response_rate');

// A 2xx whose body does not mean what the step needs: an assignment that is not
// in the student's list, an attempt with no questions, a duplicate submit on a
// first submit. Separate from the HTTP result on purpose — it never adds a
// second sample to an operation's Rate.
const semanticFailures = new Counter('semantic_failures');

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

const metrics = {
  loginMs,
  meMs,
  assignmentsMs,
  startMs,
  saveMs,
  submitMs,
  resultMs,
  loginSuccess,
  meSuccess,
  assignmentsSuccess,
  startSuccess,
  saveSuccess,
  submitSuccess,
  resultSuccess,
  cycleSuccess,
  semanticFailures,
  answersSaved,
  saveFailures,
  attemptsStarted,
  attemptsResumed,
  attemptsSubmitted,
  resultsReceived,
  duplicateSubmits,
  cyclesCompleted,
  controlledConflicts,
  rateLimitedResponses
};

// Cross-operation metrics are fed by the same classification the cycle uses, so
// a controlled 429 is counted once as a rate-limited response and never as an
// infrastructure error.
function watchCrossMetrics(res) {
  const status = Number(res && res.status ? res.status : 0);
  if (status === 429) rateLimitedResponses.add(1);
  if (status === 409 || status === 410 || status === 423) controlledConflicts.add(1);
  const outcome = classifyStatus(status);
  controlledRate.add(outcome === 'controlled');
  realErrorRate.add(outcome === 'real_error');
}

const observedHttp = {
  post: (url, body, params) => {
    const res = http.post(url, body, params);
    watchCrossMetrics(res);
    return res;
  },
  get: (url, params) => {
    const res = http.get(url, params);
    watchCrossMetrics(res);
    return res;
  },
  put: (url, body, params) => {
    const res = http.put(url, body, params);
    watchCrossMetrics(res);
    return res;
  }
};

// ----------------------------------------------------------------- options
// Time thresholds are PROVISIONAL starting points for a disposable environment,
// not owner-approved SLOs. They are meant to be re-baselined after the first
// run on the real staging host.
export const options = {
  // An authorized remote target is pinned to its committed address — exactly one
  // per entry, so this value is also the only address the identity proof accepts
  // — and no DNS answer can move the traffic. `setup` checks that this pin is the
  // address its probe reached. A local target pins nothing.
  hosts: stagingHostsPin(target),
  // A redirect is never followed. The authorized destination is the pinned
  // address; following a `Location` would move the run to a host the guard never
  // checked, so the 3xx is returned as a failed response instead.
  maxRedirects: 0,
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
    me_success: ['rate>=0.99'],
    assignments_success: ['rate>=0.99'],
    start_success: ['rate>=0.99'],
    save_success: ['rate>=0.99'],
    submit_success: ['rate>=0.99'],
    result_success: ['rate>=0.99'],
    cycle_success: ['rate>=0.99'],
    real_error_rate: ['rate<0.01'],
    // A semantically invalid 2xx is never an acceptable outcome: the run fails
    // instead of reporting a fast cycle that measured the wrong thing.
    semantic_failures: ['count==0']
  }
};

function baseHeaders() {
  const headers = { 'content-type': 'application/json' };
  // No synthetic client address by default. A shared-NAT run is an explicit
  // scenario, not something the harness does on its own.
  if (SHARED_NAT_IP) headers['x-forwarded-for'] = SHARED_NAT_IP;
  return headers;
}

// ---------------------------------------------------------------- the cycle
export default function () {
  // Staggered start inside the iteration: the VUs ramp in without a second
  // iteration, so nobody signs in twice.
  if (RAMP > 0 && VUS > 1) sleep((RAMP * (__VU - 1)) / VUS);

  const student = students[(OFFSET + __VU - 1) % students.length];
  const verdict = runCycle({
    http: observedHttp,
    sleep: sleep,
    metrics: metrics,
    base: BASE,
    student: student,
    assignmentId: assignmentId,
    headers: baseHeaders(),
    holdSeconds: HOLD,
    thinkMin: THINK_MIN,
    thinkMax: THINK_MAX,
    maxSaves: saveBudget.maxSaves
  });

  check(verdict, {
    'cycle completed': (value) => value.complete === true,
    // The scenario must stay active for its whole window; a VU that stopped
    // answering early is a failed soak, not a fast student.
    'hold window kept': (value) => value.holdTruncated !== true,
    'no semantic anomaly': (value) => value.semanticCode == null
  });
}

/** Printed before the run so the target and cohort are in the log. */
export function setup() {
  // Identity proof for an authorized remote target, before the first VU starts:
  // one request to the API root, whose peer address has to be the one address the
  // audited entry commits. A local target sends nothing here.
  if (target.remote) {
    const probe = http.get(BASE);
    if (probe.error) {
      throw new Error(`could not prove the identity of ${target.host}: ${probe.error}. The run stops before any load.`);
    }
    if (probe.status >= 300 && probe.status < 400) {
      throw new Error(
        `refusing ${target.host}: it answered ${probe.status} instead of answering its API root, so a redirect could ` +
          'carry the load to a host the guard never checked. The run stops before any load.'
      );
    }
    verifyStagingIdentity(target, probe.remote_ip);
    // The pin the VUs will use was fixed above, in the init context; this is the
    // address the probe really reached. A run pinned to an address its proof never
    // covered would send the load to an unverified server, so the two have to be
    // the same value and the run stops otherwise.
    const provenPin = k6HostsPin(target, probe.remote_ip);
    if (JSON.stringify(provenPin) !== JSON.stringify(options.hosts)) {
      throw new Error(
        `refusing ${target.host}: the connection pin is ${JSON.stringify(options.hosts)}, but the identity probe ` +
          `reached ${JSON.stringify(provenPin)}. The run stops before any load.`
      );
    }
  }
  console.log(
    `target ${describeTarget(target)} level=${LEVEL} vus=${VUS} hold=${HOLD}s think=${THINK_MIN}-${THINK_MAX}s ` +
      `max_saves=${saveBudget.maxSaves}${saveBudget.explicit ? '' : ' (derived)'}`
  );
  return { examId: examId };
}
