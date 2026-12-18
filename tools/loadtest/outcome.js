/**
 * Response classification for the load harness.
 *
 * Plain ECMAScript only: imported by the k6 cycle (goja), by the seeder and by
 * the Node tests, so the three can never disagree about what a response means.
 *
 * The rule the audit asked for: **one request is one sample**. `recordOperation`
 * adds exactly one sample to the operation's Rate — `true` for a 2xx, `false`
 * for everything else. Whether a 2xx *body* is acceptable is a different
 * question, answered by `evaluateSemantics` and counted in `semantic_failures`;
 * it must never add a second sample to the same Rate. Before this split a
 * controlled 409 could be counted once by `recordOutcome` and again by the
 * caller, which made `save_success`/`start_success` unreadable.
 */

/** The API answering a known state: already submitted, expired, locked, throttled. */
export const CONTROLLED_STATUSES = Object.freeze([409, 410, 423, 429]);

/** `0` covers a network error or timeout, which k6 reports with status 0. */
export function statusOf(res) {
  const status = Number(res && res.status != null ? res.status : 0);
  return Number.isFinite(status) ? status : 0;
}

export function isControlledStatus(status) {
  return CONTROLLED_STATUSES.indexOf(Number(status)) !== -1;
}

/** `ok` (2xx) | `controlled` (a state the API is allowed to answer) | `real_error`. */
export function classifyStatus(status) {
  const code = Number(status);
  if (code >= 200 && code < 300) return 'ok';
  if (isControlledStatus(code)) return 'controlled';
  return 'real_error';
}

/**
 * Records the HTTP result of one operation: exactly one sample on `metric`.
 * Returns the classification so the caller can branch without re-recording.
 */
export function recordOperation(metric, res) {
  const status = statusOf(res);
  const outcome = classifyStatus(status);
  metric.add(outcome === 'ok');
  return { status: status, outcome: outcome };
}

/**
 * Semantic codes for a 2xx body that does not mean what the step needs. They are
 * reported in `semantic_failures`, never as a second sample of the step's Rate.
 */
export const SEMANTIC_CODES = Object.freeze({
  ASSIGNMENT_NOT_LISTED: 'assignment_not_listed',
  START_BODY_MISSING: 'start_body_missing',
  ATTEMPT_EXPIRED: 'attempt_expired',
  ATTEMPT_MISSING: 'attempt_missing',
  ATTEMPT_NO_QUESTIONS: 'attempt_no_questions',
  SUBMIT_BODY_MISSING: 'submit_body_missing',
  DUPLICATE_SUBMIT: 'duplicate_submit',
  RESULT_MISSING: 'result_missing',
  HOLD_TRUNCATED: 'hold_truncated'
});

const OK = Object.freeze({ ok: true, code: null });
const fail = (code) => ({ ok: false, code: code });

/**
 * Validates a successful response body against the step's contract.
 *
 * `context.assignmentId` is the fixture the run was seeded with: the assignment
 * list must really contain it, otherwise the cohort and the fixtures disagree
 * and the run measures nothing.
 */
export function evaluateSemantics(step, body, context) {
  const ctx = context || {};
  if (step === 'assignments') {
    const rows = Array.isArray(body) ? body : [];
    const visible = rows.some((row) => row && row.assignmentId === ctx.assignmentId);
    return visible ? OK : fail(SEMANTIC_CODES.ASSIGNMENT_NOT_LISTED);
  }
  if (step === 'start') {
    if (!body || typeof body !== 'object') return fail(SEMANTIC_CODES.START_BODY_MISSING);
    if (body.expired === true) return fail(SEMANTIC_CODES.ATTEMPT_EXPIRED);
    const attempt = body.attempt;
    if (!attempt || !attempt.id) return fail(SEMANTIC_CODES.ATTEMPT_MISSING);
    const questions = (attempt.exam && attempt.exam.questions) || [];
    if (!Array.isArray(questions) || !questions.length) return fail(SEMANTIC_CODES.ATTEMPT_NO_QUESTIONS);
    return OK;
  }
  if (step === 'submit') {
    if (!body || typeof body !== 'object') return fail(SEMANTIC_CODES.SUBMIT_BODY_MISSING);
    // The real idempotency contract: a repeated submit answers 201 with
    // duplicate:true. Seeing it on a first submit means the attempt was already
    // finished — an integrity anomaly, not a success.
    if (body.duplicate === true) return fail(SEMANTIC_CODES.DUPLICATE_SUBMIT);
    if (body.expired === true) return fail(SEMANTIC_CODES.ATTEMPT_EXPIRED);
    return OK;
  }
  if (step === 'result') {
    if (!body || typeof body !== 'object') return fail(SEMANTIC_CODES.RESULT_MISSING);
    return OK;
  }
  return OK;
}
