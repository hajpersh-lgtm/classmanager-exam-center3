import test from 'node:test';
import assert from 'node:assert/strict';
import { shared } from '../shared/engine';
import { buildSnapshot, SnapshotQuestion } from '../modules/exams/snapshot';
import { AttemptsService } from '../modules/attempts/attempts.service';

/**
 * One set of inputs, two engines: the server's grading path and the offline
 * engine, compared directly.
 *
 * The server does not own a second scoring implementation — it loads
 * src/core/grading.js (see src/shared/engine.ts) — so a difference can only come
 * from the pieces around it: the snapshot each side grades, and the teacher's
 * manual adjustment (which the server applies in attempts.service.ts and the
 * offline app in grading.js). Those are the two places this file measures.
 *
 * Every scenario runs the same answers through both sides and compares the
 * result to the last decimal, so a rounding difference is a failure, not a
 * tolerated drift. Where the two disagreed, the documented contract (a whole
 * quarter per statement, the question's own mark as the ceiling) was the one
 * kept and both sides were brought to it.
 */
const grading = shared.grading;
const schema = shared.schema;
const scoring = shared.scoring;

const INSTRUCTION = 'درستی یا نادرستی هر گزاره را مشخص کنید.';

const STATEMENTS = [
  { id: 's-1', text: 'آب در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
  { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 1 },
  { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.5 }
];

function bankQuestion(overrides: Record<string, any> = {}) {
  return Object.assign(
    {
      id: 'bank-1',
      type: 'tf',
      text: INSTRUCTION,
      grade: 'هشتم',
      subject: 'علوم',
      chapter: 'فصل ۱',
      difficulty: 'متوسط',
      points: 2,
      statements: STATEMENTS
    },
    overrides
  );
}

/** The snapshot the server publishes for an exam that scores the question at `points`. */
function serverSnapshot(points: number, payload: any = bankQuestion()): SnapshotQuestion {
  const snapshot = buildSnapshot(
    { id: 'exam-1', title: 'آزمون', description: '', type: 'graded', durationMinutes: 30, settings: {} } as any,
    [{ questionId: payload.id, points: points, position: 0 }] as any,
    [{ id: payload.id, payload: payload }] as any
  );
  return snapshot.questions[0] as SnapshotQuestion;
}

/** The snapshot the offline app builds from the same bank question. */
function offlineSnapshot(points: number, payload: any = bankQuestion()): SnapshotQuestion {
  return schema.snapshotFromBankQuestion(payload, points) as SnapshotQuestion;
}

function answerMap(values: Record<string, any>) {
  return { statements: values };
}

// adjustAnswerRow reads no repository, so the dependencies stay empty: the
// comparison is between the two adjustment implementations, not the database.
const empty = {} as any;
const service = new AttemptsService(empty, empty, empty, empty, empty, empty, empty, empty, empty, empty, empty, empty, empty);

/** The offline row shape an adjustment works on (grading.gradeAttemptQuestions). */
function offlineRow(question: any, answer: any) {
  return grading.gradeAttemptQuestions([question], { [question.id]: answer }, {})[0];
}

/**
 * Applies the same adjustment to one row on both sides: the server's
 * adjustAnswerRow and the offline applyManualScores.
 */
function adjustBoth(question: any, answer: any, adjustment: any) {
  const serverRow: any = JSON.parse(JSON.stringify(offlineRow(question, answer)));
  const serverAdjusted = (service as any).adjustAnswerRow(serverRow, adjustment, 'سؤال');
  const offline = grading.applyManualScores([offlineRow(question, answer)], { 0: adjustment }, '', {})[0];
  return { server: serverRow, serverAdjusted: serverAdjusted, offline: offline };
}

function statementRows(rows: any[] | null | undefined) {
  return (rows || []).map((row: any) => ({
    id: row.id,
    earned: row.earned,
    teacherScore: row.teacherScore == null ? null : row.teacherScore
  }));
}

// ------------------------------------------------------- the same snapshot
test('both sides freeze the same statements for the same bank question', () => {
  [2, 4, 0.75].forEach((points) => {
    const server = serverSnapshot(points);
    const offline = offlineSnapshot(points);
    assert.deepEqual(
      server.statements,
      offline.statements,
      'the statements frozen for an exam worth ' + points + ' points differ'
    );
    assert.equal(server.points, offline.points);
    assert.equal(
      (server.statements || []).reduce((sum: number, row: any) => sum + row.points, 0),
      server.points,
      'the statements add up to the mark the question is scored by'
    );
  });

  // A question whose bank marks already add up keeps them exactly, on both sides.
  const kept = bankQuestion({
    statements: [
      { id: 's-1', text: 'الف', correct: true, points: 0.75 },
      { id: 's-2', text: 'ب', correct: false, points: 0.25 },
      { id: 's-3', text: 'ج', correct: true, points: 0.5 }
    ]
  });
  assert.deepEqual(serverSnapshot(1.5, kept).statements, offlineSnapshot(1.5, kept).statements);
});

// --------------------------------------------------------- automatic grading
test('all statements correct: both engines award the question’s exact mark', () => {
  const server = serverSnapshot(2);
  const offline = offlineSnapshot(2);
  const answer = answerMap({ 's-1': true, 's-2': false, 's-3': true });

  const serverResult = grading.gradeAnswer(server, answer, {});
  const offlineResult = grading.gradeAnswer(offline, answer, {});
  assert.equal(serverResult.earned, 2);
  assert.equal(offlineResult.earned, 2);
  assert.equal(serverResult.isCorrect, true);
  assert.equal(offlineResult.isCorrect, true);
  assert.deepEqual(statementRows(serverResult.statements), statementRows(offlineResult.statements));
});

test('all statements wrong and a mixed answer: both engines agree to the quarter', () => {
  const server = serverSnapshot(2);
  const offline = offlineSnapshot(2);

  const allWrong = answerMap({ 's-1': false, 's-2': true, 's-3': false });
  assert.equal(grading.gradeAnswer(server, allWrong, {}).earned, 0);
  assert.equal(grading.gradeAnswer(offline, allWrong, {}).earned, 0);

  const mixed = answerMap({ 's-1': true, 's-2': true });
  const serverMixed = grading.gradeAnswer(server, mixed, {});
  const offlineMixed = grading.gradeAnswer(offline, mixed, {});
  assert.equal(serverMixed.earned, 0.5, 'only the correct statement earns its own mark');
  assert.equal(offlineMixed.earned, 0.5);
  assert.equal(serverMixed.isCorrect, false);
  assert.equal(offlineMixed.isCorrect, false);
  assert.deepEqual(statementRows(serverMixed.statements), statementRows(offlineMixed.statements));

  const blank = answerMap({});
  assert.equal(grading.gradeAnswer(server, blank, {}).earned, 0);
  assert.equal(grading.gradeAnswer(offline, blank, {}).earned, 0);
  assert.equal(grading.gradeAnswer(server, blank, {}).isCorrect, false, 'a blank paper is never "correct"');
});

test('an answer for a statement this question does not have is ignored on both sides', () => {
  const server = serverSnapshot(2);
  const offline = offlineSnapshot(2);
  const answer = answerMap({ 's-1': true, 's-2': false, 's-3': true, 's-unknown': true });
  const serverResult = grading.gradeAnswer(server, answer, {});
  const offlineResult = grading.gradeAnswer(offline, answer, {});
  assert.equal(serverResult.earned, 2);
  assert.equal(offlineResult.earned, 2);
  assert.equal((serverResult.statements || []).length, 3, 'the unknown id adds no statement row');
});

test('a stored snapshot whose statements carry no id is left for the teacher on both sides', () => {
  const corrupt: any = {
    id: 'q-corrupt',
    type: 'tf',
    text: INSTRUCTION,
    points: 2,
    statements: [
      { text: 'الف', correct: true, points: 1 },
      { text: 'ب', correct: false, points: 1 }
    ]
  };
  const answer = answerMap({ 's-1': true });
  const server = grading.gradeAnswer(corrupt, answer, {});
  const offline = grading.gradeAnswer(corrupt, answer, {});
  assert.equal(server.requiresManual, true, 'an ungradable statement list is never guessed');
  assert.equal(offline.requiresManual, true);
  assert.equal(server.earned, 0);
  assert.equal(offline.earned, 0);
});

// -------------------------------------------------------- decimal mark cases
test('quarter marks on every statement: both engines add them up identically', () => {
  const payload = bankQuestion({
    points: 1.25,
    statements: [
      { id: 's-1', text: 'الف', correct: true, points: 0.25 },
      { id: 's-2', text: 'ب', correct: false, points: 0.75 },
      { id: 's-3', text: 'ج', correct: true, points: 0.25 }
    ]
  });
  const server = serverSnapshot(1.25, payload);
  const offline = offlineSnapshot(1.25, payload);
  const answer = answerMap({ 's-1': true, 's-2': false, 's-3': true });
  const serverResult = grading.gradeAnswer(server, answer, {});
  const offlineResult = grading.gradeAnswer(offline, answer, {});
  assert.equal(serverResult.earned, 1.25);
  assert.equal(offlineResult.earned, 1.25);
  assert.ok(scoring.isQuarter(serverResult.earned));

  const partial = grading.gradeAnswer(server, answerMap({ 's-2': false }), {});
  assert.equal(partial.earned, 0.75);
  assert.equal(grading.gradeAnswer(offline, answerMap({ 's-2': false }), {}).earned, 0.75);
});

test('changing the exam’s mark re-spreads the statements and both sides still agree', () => {
  // The exam scores the same bank question at 3 points instead of 2.
  const server = serverSnapshot(3);
  const offline = offlineSnapshot(3);
  assert.deepEqual(server.statements, offline.statements);
  assert.equal((server.statements || []).reduce((sum: number, row: any) => sum + row.points, 0), 3);

  const answer = answerMap({ 's-1': true, 's-2': false, 's-3': true });
  const serverResult = grading.gradeAnswer(server, answer, {});
  const offlineResult = grading.gradeAnswer(offline, answer, {});
  assert.equal(serverResult.earned, 3);
  assert.equal(offlineResult.earned, 3);
  assert.deepEqual(statementRows(serverResult.statements), statementRows(offlineResult.statements));
});

// --------------------------------------------------------------- the ceiling
test('no answer can earn more than the question’s own mark, on either side', () => {
  // A snapshot whose statements add up to more than the question is worth (the
  // shape a legacy snapshot can hold). The question’s mark is the ceiling.
  const corrupt: any = {
    id: 'q-over',
    type: 'tf',
    text: INSTRUCTION,
    points: 1,
    statements: [
      { id: 's-1', text: 'الف', correct: true, points: 0.5 },
      { id: 's-2', text: 'ب', correct: false, points: 0.5 },
      { id: 's-3', text: 'ج', correct: true, points: 0.5 }
    ]
  };
  const answer = answerMap({ 's-1': true, 's-2': false, 's-3': true });
  const serverResult = grading.gradeAnswer(corrupt, answer, {});
  const offlineResult = grading.gradeAnswer(corrupt, answer, {});
  assert.equal(serverResult.earned, 1);
  assert.equal(offlineResult.earned, 1);
});

// ------------------------------------------------------- manual adjustment
test('a statement-by-statement adjustment produces the same row on both sides', () => {
  const server = serverSnapshot(2);
  const offline = offlineSnapshot(2);
  // A fully correct paper: the automatic mark is the question's own 2 points.
  const answer = answerMap({ 's-1': true, 's-2': false, 's-3': true });

  // The teacher zeroes one correct statement: the row's own mark is recomputed.
  const both = adjustBoth(server, answer, { statements: { 's-2': 0 } });
  assert.equal(both.serverAdjusted, true);
  assert.equal(both.server.earned, 1);
  assert.equal(both.offline.earned, 1);
  assert.equal(both.server.teacherScore, both.offline.teacherScore);
  assert.deepEqual(statementRows(both.server.statements), statementRows(both.offline.statements));
  assert.equal(both.server.autoEarned, 2, 'the automatic mark is kept beside the adjustment');
  assert.equal(both.offline.autoEarned, 2);

  // Clearing the adjustment restores the automatic mark on both sides.
  const cleared = adjustBoth(server, answer, { statements: { 's-2': '' } });
  assert.equal(cleared.serverAdjusted, false);
  assert.equal(cleared.server.earned, 2);
  assert.equal(cleared.offline.earned, 2);
  assert.equal(cleared.server.teacherScore, null);
  assert.equal(cleared.offline.teacherScore, null);
});

test('a whole-question mark on a grouped question is refused by both sides', () => {
  const question = offlineSnapshot(2);
  const answer = answerMap({ 's-1': true, 's-2': false, 's-3': true });
  assert.throws(() => (service as any).adjustAnswerRow(offlineRow(question, answer), 1, 'سؤال'), /گزاره/);
  assert.throws(
    () => grading.applyManualScores([offlineRow(question, answer)], { 0: 1 }, '', {}),
    /گزاره/
  );
});

test('a score that is not a quarter, a boolean or an unknown statement id is refused by both sides', () => {
  const question = offlineSnapshot(2);
  const answer = answerMap({ 's-1': true, 's-2': false, 's-3': true });

  assert.throws(() => (service as any).adjustAnswerRow(offlineRow(question, answer), { statements: { 's-1': 0.3 } }, 'سؤال'), /۰٫۲۵/);
  assert.throws(() => grading.applyManualScores([offlineRow(question, answer)], { 0: { statements: { 's-1': 0.3 } } }, '', {}), /۰٫۲۵/);

  assert.throws(() => (service as any).adjustAnswerRow(offlineRow(question, answer), { statements: { 's-1': true } }, 'سؤال'), /عددی/);
  assert.throws(() => grading.applyManualScores([offlineRow(question, answer)], { 0: { statements: { 's-1': true } } }, '', {}), /عددی/);

  assert.throws(() => (service as any).adjustAnswerRow(offlineRow(question, answer), { statements: { 's-404': 0.25 } }, 'سؤال'), /در این سؤال نیست/);
  assert.throws(() => grading.applyManualScores([offlineRow(question, answer)], { 0: { statements: { 's-404': 0.25 } } }, '', {}), /در این سؤال نیست/);
});

test('the ceiling holds for an adjustment too: both sides cap at the question’s mark', () => {
  const corrupt: any = {
    id: 'q-over',
    type: 'tf',
    text: INSTRUCTION,
    points: 1,
    statements: [
      { id: 's-1', text: 'الف', correct: true, points: 0.5 },
      { id: 's-2', text: 'ب', correct: false, points: 0.5 },
      { id: 's-3', text: 'ج', correct: true, points: 0.5 }
    ]
  };
  const answer = answerMap({ 's-1': false, 's-2': true, 's-3': false });
  const both = adjustBoth(corrupt, answer, { statements: { 's-1': 0.5, 's-2': 0.5, 's-3': 0.5 } });
  assert.equal(both.server.earned, 1);
  assert.equal(both.offline.earned, 1);
  assert.equal(both.server.teacherScore, 1);
  assert.equal(both.offline.teacherScore, 1);
});

test('a legacy snapshot with non-quarter statement marks rounds to a quarter on both sides', () => {
  // No current path writes such marks (the bank and the package reader both
  // require quarters), but a stored snapshot may hold them. The documented
  // contract — every mark is a whole quarter — decides the answer, and both
  // sides must produce it.
  const legacy: any = {
    id: 'q-legacy',
    type: 'tf',
    text: INSTRUCTION,
    points: 0.3,
    statements: [
      { id: 's-1', text: 'الف', correct: true, points: 0.1 },
      { id: 's-2', text: 'ب', correct: false, points: 0.1 },
      { id: 's-3', text: 'ج', correct: true, points: 0.1 }
    ]
  };
  const answer = answerMap({ 's-1': true, 's-2': false, 's-3': true });
  // The teacher zeroes one statement: the remaining 0.2 is not a quarter, so
  // the row's mark is the nearest one, on both sides.
  const both = adjustBoth(legacy, answer, { statements: { 's-1': 0 } });
  assert.equal(both.server.earned, 0.25);
  assert.equal(both.offline.earned, 0.25);
  assert.equal(both.server.teacherScore, 0.25);
  assert.equal(both.offline.teacherScore, 0.25);
});
