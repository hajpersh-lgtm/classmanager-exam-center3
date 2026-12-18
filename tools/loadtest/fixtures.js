/**
 * Synthetic data builders for the load harness.
 *
 * Pure functions only: no I/O, no Node API, no k6 API. The seeder writes what
 * these return, and the contract tests validate the same output against the
 * application's own question schema (`src/core/schema.js`), so the seed can not
 * drift away from the real API contract again.
 *
 * The question contract is the one the API actually stores:
 *   { type: 'mcq', text, options: [...], correct: <index>, points }
 * `correctIndex` is not part of it — the schema ignores that key and stores
 * `correct: 0`, which silently made every seeded answer key "option A".
 */

export const EXAM_TITLE_PREFIX = 'R12 Load Test Exam';
export const QUESTION_TEXT_PREFIX = 'R12 question';
export const STUDENT_NAME_PREFIX = 'R12 Student';
export const CLASS_NAME = 'R12 Load Class A';
export const WORKSPACE_SLUG = 'r12-load-workspace';
export const WORKSPACE_NAME = 'R12 Load Workspace';
export const DEFAULT_LEVELS = Object.freeze([50, 100, 200]);
export const DEFAULT_STUDENT_COUNT = 200;
export const DEFAULT_QUESTION_COUNT = 10;
export const MAX_STUDENTS = 2000;
export const MAX_QUESTIONS = 60;

/** Valid Iranian national code (checksum), unique per seed. */
export function fixtureNationalCode(seed) {
  const digits = ('1' + String(seed).padStart(8, '0')).slice(-9);
  let sum = 0;
  for (let i = 0; i < 9; i += 1) sum += Number(digits[i]) * (10 - i);
  const remainder = sum % 11;
  return digits + String(remainder < 2 ? remainder : 11 - remainder);
}

/** The rows the import endpoint accepts: name, national code, one password. */
export function studentRows(count, password) {
  const total = Math.max(1, Math.floor(Number(count) || 0));
  const rows = [];
  for (let i = 0; i < total; i += 1) {
    rows.push({
      fullName: `${STUDENT_NAME_PREFIX} ${String(i + 1).padStart(3, '0')}`,
      nationalCode: fixtureNationalCode(310000000 + i),
      password: String(password)
    });
  }
  return rows;
}

/**
 * One MCQ with a real answer key: the right value sits at `index % 4`, so the
 * seeded exam exercises every answer position instead of only the first.
 */
export function questionDraft(index) {
  const n = Math.floor(Number(index) || 0);
  const correct = n % 4;
  const answer = String(2 + n);
  const distractors = [String(1 + n), String(3 + n), String(4 + n)];
  const options = [];
  for (let slot = 0; slot < 4; slot += 1) {
    options.push(slot === correct ? answer : distractors.shift());
  }
  return {
    type: 'mcq',
    text: `${QUESTION_TEXT_PREFIX} ${n + 1}: 2 + ${n + 1} = ?`,
    options: options,
    correct: correct,
    points: 1
  };
}

/** One title per level and per run, so a rerun never reuses an exhausted exam. */
export function examTitle(level, run) {
  return `${EXAM_TITLE_PREFIX} ${Number(level)} [${String(run)}]`;
}

/** `50,100,200` -> [50, 100, 200]; rejects anything that is not a positive level. */
export function parseLevels(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return DEFAULT_LEVELS.slice();
  const levels = [];
  for (const part of text.split(',')) {
    const value = Number(String(part).trim());
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`LEVELS must be a comma-separated list of positive integers, got "${text}"`);
    }
    if (levels.indexOf(value) === -1) levels.push(value);
  }
  return levels;
}

/** The import endpoint accepts at most 500 rows per request. */
export function chunk(rows, size) {
  const step = Math.max(1, Math.floor(Number(size) || 1));
  const out = [];
  for (let i = 0; i < rows.length; i += step) out.push(rows.slice(i, i + step));
  return out;
}
