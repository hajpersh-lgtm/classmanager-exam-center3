/**
 * One student's exam cycle, as a plain function.
 *
 * The k6 script supplies `http`, `sleep` and its metric objects; the Node tests
 * supply fakes. That is deliberate: the audit finding was about *how many
 * samples* each operation records and what a semantically invalid 2xx body does,
 * and neither question can be answered by reading the k6 script — it has to be
 * executed. Everything here is plain ECMAScript, so goja and Node run the same
 * code.
 *
 * Cycle, once per VU:
 *
 *   login (once) -> me -> assignments -> start (once) ->
 *   answer saves spread across the HOLD window with think time -> submit (once) -> result (once)
 *
 * A controlled answer (409 already submitted / 410 expired / 423 locked / 429
 * rate limited) ends that VU's cycle instead of being retried, so one bad
 * account can not turn into a retry storm.
 *
 * Metrics contract: each operation's Rate receives exactly one sample per
 * request. Semantic validation of a 2xx body goes to `semanticFailures`, and
 * `cycleSuccess` receives exactly one sample per cycle.
 */
import { recordOperation, evaluateSemantics, SEMANTIC_CODES } from './outcome.js';

const IDLE = () => {};

/**
 * @param {object} deps
 * @param {{post: Function, get: Function, put: Function}} deps.http
 * @param {(seconds: number) => void} [deps.sleep]
 * @param {() => number} [deps.now]
 * @param {object} deps.metrics  k6 metrics: trends, rates and counters by name
 * @param {string} deps.base     authorized API root
 * @param {{nationalCode: string, password: string}} deps.student
 * @param {string} deps.assignmentId
 * @param {object} deps.headers  base headers (no token)
 * @param {number} deps.holdSeconds
 * @param {number} deps.thinkMin
 * @param {number} deps.thinkMax
 * @param {number} deps.maxSaves  from `resolveSaveBudget`
 */
export function runCycle(deps) {
  const http = deps.http;
  const sleep = deps.sleep || IDLE;
  const now = deps.now || (() => Date.now());
  const m = deps.metrics;
  const base = deps.base;
  const student = deps.student;
  const assignmentId = deps.assignmentId;
  const headers = deps.headers;
  const hold = deps.holdSeconds;
  const thinkMin = deps.thinkMin;
  const thinkMax = deps.thinkMax;
  const maxSaves = deps.maxSaves;

  const verdict = {
    complete: false,
    stoppedAt: null,
    semanticCode: null,
    holdTruncated: false,
    saves: 0,
    attemptId: null
  };

  /**
   * Ends the cycle early. `code` means a semantic failure, counted once here.
   * The cycle Rate still receives its one sample for this VU: a cycle that
   * stopped at login is a failed cycle, not an absent one, and leaving it out
   * would let the cycle rate count only the runs that reached the end.
   */
  const stop = (step, code) => {
    verdict.stoppedAt = step;
    if (code) {
      verdict.semanticCode = code;
      m.semanticFailures.add(1);
    }
    m.cycleSuccess.add(false);
    return verdict;
  };

  // 1. sign in — once per VU, never retried.
  let res = http.post(
    `${base}/auth/student/login`,
    JSON.stringify({ nationalCode: student.nationalCode, password: student.password }),
    { headers: headers, tags: { step: 'login' } }
  );
  m.loginMs.add(res.timings.duration);
  if (recordOperation(m.loginSuccess, res).outcome !== 'ok') return stop('login');

  const token = res.json('accessToken');
  if (!token) {
    throw new Error(
      'login returned no accessToken: this API runs with AUTH_BEARER_TOKENS=0 (cookie-only). ' +
        'Set AUTH_BEARER_TOKENS=1 on the disposable API, or extend the harness for cookie+CSRF auth.'
    );
  }
  const auth = Object.assign({}, headers, { authorization: `Bearer ${token}` });

  // 2. own account
  res = http.get(`${base}/auth/me`, { headers: auth, tags: { step: 'me' } });
  m.meMs.add(res.timings.duration);
  if (recordOperation(m.meSuccess, res).outcome !== 'ok') return stop('me');

  // 3. assigned exams — and the fixture must really be in the student's list.
  res = http.get(`${base}/student/assignments`, { headers: auth, tags: { step: 'assignments' } });
  m.assignmentsMs.add(res.timings.duration);
  if (recordOperation(m.assignmentsSuccess, res).outcome !== 'ok') return stop('assignments');
  const listing = evaluateSemantics('assignments', res.json(), { assignmentId: assignmentId });
  if (!listing.ok) return stop('assignments', listing.code);

  // 4. open the exam — once. A 409 means this student already sat it, which is a
  // controlled answer: report it and stop this VU instead of retrying.
  res = http.post(`${base}/student/assignments/${assignmentId}/start`, '{}', {
    headers: auth,
    tags: { step: 'start' }
  });
  m.startMs.add(res.timings.duration);
  if (recordOperation(m.startSuccess, res).outcome !== 'ok') return stop('start');
  const opened = res.json();
  const start = evaluateSemantics('start', opened);
  if (!start.ok) {
    if (start.code === SEMANTIC_CODES.ATTEMPT_EXPIRED) m.controlledConflicts.add(1);
    return stop('start', start.code);
  }
  const attempt = opened.attempt;
  const attemptId = attempt.id;
  verdict.attemptId = attemptId;
  m.attemptsStarted.add(1);
  if (opened.resumed === true) m.attemptsResumed.add(1);
  const questions = (attempt.exam && attempt.exam.questions) || [];

  // 5. answer saves for the whole hold window, with think time between them.
  const deadline = now() + hold * 1000;
  let saves = 0;
  let saveFailed = false;
  while (now() < deadline && saves < maxSaves) {
    const question = questions[saves % questions.length];
    const saved = http.put(
      `${base}/student/attempts/${attemptId}/answers/${question.id}`,
      JSON.stringify({ answer: answerFor(question, saves) }),
      { headers: auth, tags: { step: 'save_answer' } }
    );
    m.saveMs.add(saved.timings.duration);
    const outcome = recordOperation(m.saveSuccess, saved);
    if (outcome.outcome !== 'ok') {
      // A submitted/expired/locked/rate-limited attempt can not be saved any
      // more: stop saving, keep the cycle honest, and go straight to submit.
      m.saveFailures.add(1);
      saveFailed = true;
      break;
    }
    m.answersSaved.add(1);
    saves += 1;

    const remaining = deadline - now();
    if (remaining <= 0) break;
    // Think time, clipped so the last pause does not run far past the hold.
    if (thinkMax > 0) {
      const span = Math.max(0, thinkMax - thinkMin);
      const pause = thinkMin + Math.random() * span;
      sleep(Math.min(pause, remaining / 1000));
    }
  }
  verdict.saves = saves;

  // Reaching the cap before the deadline means this VU is idle for the rest of
  // the run. `resolveSaveBudget` refuses such a configuration at init; if it
  // happens anyway (a think time that does not sleep), it is a scenario failure,
  // never a completed cycle.
  if (!saveFailed && saves >= maxSaves && now() < deadline) {
    verdict.holdTruncated = true;
    m.semanticFailures.add(1);
  }

  // 6. submit — exactly once, never retried.
  res = http.post(`${base}/student/attempts/${attemptId}/submit`, '{}', {
    headers: auth,
    tags: { step: 'submit' }
  });
  m.submitMs.add(res.timings.duration);
  let submitted = false;
  if (recordOperation(m.submitSuccess, res).outcome === 'ok') {
    const submit = evaluateSemantics('submit', res.json());
    if (!submit.ok) {
      if (submit.code === SEMANTIC_CODES.DUPLICATE_SUBMIT) m.duplicateSubmits.add(1);
      if (submit.code === SEMANTIC_CODES.ATTEMPT_EXPIRED) m.controlledConflicts.add(1);
      return stop('submit', submit.code);
    }
    submitted = true;
    m.attemptsSubmitted.add(1);
  }

  // 7. result — read once, whether or not the teacher has released the score.
  res = http.get(`${base}/student/attempts/${attemptId}/result`, { headers: auth, tags: { step: 'result' } });
  m.resultMs.add(res.timings.duration);
  let gotResult = false;
  if (recordOperation(m.resultSuccess, res).outcome === 'ok') {
    const result = evaluateSemantics('result', res.json());
    if (!result.ok) return stop('result', result.code);
    gotResult = true;
    m.resultsReceived.add(1);
  }

  verdict.complete = submitted && gotResult && !saveFailed && !verdict.holdTruncated;
  if (verdict.complete) m.cyclesCompleted.add(1);
  m.cycleSuccess.add(verdict.complete);
  return verdict;
}

/** A valid answer for the question's own type, varied per save. */
export function answerFor(question, round) {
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
