import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSnapshot, toStudentSnapshot } from '../modules/exams/snapshot';
import { shared } from '../shared/engine';

/**
 * A grouped true/false question is answered statement by statement, so the
 * student projection has to carry every statement's id, text and mark — and
 * never its answer. The key stays in the server snapshot that grading reads.
 */

const statements = [
  { id: 's-1', text: 'آب در فشار معمولی در دمای ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
  { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 0.5 },
  { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 1 }
];

function snapshotFor(points = 2) {
  return buildSnapshot(
    { id: 'exam-1', title: 'آزمون', description: '', type: 'graded', durationMinutes: 30, settings: {} } as any,
    [{ questionId: 'q1', points, position: 0 }] as any,
    [{ id: 'q1', payload: { type: 'tf', text: 'درستی یا نادرستی هر گزاره را مشخص کنید.', statements } }] as any
  );
}

test('the student projection keeps every statement but never its answer', () => {
  const question = (toStudentSnapshot(snapshotFor()).questions as any[])[0];

  assert.equal(question.type, 'tf');
  assert.deepEqual(question.statements.map((row: any) => row.id), ['s-1', 's-2', 's-3']);
  assert.deepEqual(question.statements.map((row: any) => row.text), statements.map((row) => row.text));
  assert.deepEqual(question.statements.map((row: any) => row.points), [0.5, 0.5, 1]);
  for (const row of question.statements) {
    assert.deepEqual(Object.keys(row).sort(), ['id', 'order', 'points', 'text'], 'a statement row carries no answer');
  }
  assert.equal('correct' in question, false, 'the question itself is never one boolean claim');
  assert.equal(JSON.stringify(question).includes('"correct"'), false, 'no answer key reaches the student payload');
});

test('the server snapshot keeps the key and grades each statement on its own', () => {
  const question = snapshotFor().questions[0] as any;
  assert.deepEqual(question.statements.map((row: any) => row.correct), [true, false, true]);

  const full = shared.grading.gradeAnswer(
    question,
    { statements: { 's-1': true, 's-2': false, 's-3': true } },
    {}
  );
  assert.equal(full.earned, 2);
  assert.equal(full.isCorrect, true);
  assert.deepEqual(full.statements.map((row: any) => row.earned), [0.5, 0.5, 1]);

  // One statement wrong, one skipped: the right ones still earn their own mark.
  const partial = shared.grading.gradeAnswer(question, { statements: { 's-1': true, 's-2': true } }, {});
  assert.equal(partial.earned, 0.5);
  assert.equal(partial.isCorrect, false);
  assert.deepEqual(partial.statements.map((row: any) => row.isCorrect), [true, false, false]);
  assert.deepEqual(partial.statements.map((row: any) => row.answer), [true, true, null]);
});

test('a statement with no answer key is left for the teacher, never graded as false', () => {
  const question = snapshotFor().questions[0] as any;
  const keyless = Object.assign({}, question, {
    statements: question.statements.map((row: any, index: number) =>
      index === 1 ? Object.assign({}, row, { correct: null }) : row
    )
  });
  const result = shared.grading.gradeAnswer(keyless, { statements: { 's-1': true, 's-2': false, 's-3': true } }, {});
  assert.equal(result.requiresManual, true, 'a missing key is the teacher’s call, not a «نادرست»');
  assert.equal(result.earned, 0, 'no mark is invented for a question the engine can not grade');
});

test('a statement answer is read from the statement id, so a reorder never moves it', () => {
  const question = snapshotFor().questions[0] as any;
  const answer = { statements: { 's-1': true, 's-2': false, 's-3': true } };
  const reordered = Object.assign({}, question, { statements: question.statements.slice().reverse() });
  assert.equal(shared.grading.gradeAnswer(reordered, answer, {}).earned, 2);
});
