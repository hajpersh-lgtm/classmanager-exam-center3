import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSnapshot, studentAnswerText } from '../modules/exams/snapshot';

/**
 * A stored answer keeps its machine value (an option index, a boolean, a pair
 * map). The teacher grading screen and the released result must show the
 * wording the student actually saw, so these tests pin that projection.
 */

test('a single-choice answer renders the option text', () => {
  const question = { type: 'mcq', options: ['۲', '۳', '۴', '۵'] } as any;
  assert.equal(studentAnswerText(question, 2), '۴');
  assert.equal(studentAnswerText(question, 0), '۲');
});

test('a true/false answer renders Persian words, never a raw boolean', () => {
  const question = { type: 'tf' } as any;
  assert.equal(studentAnswerText(question, true), 'درست');
  assert.equal(studentAnswerText(question, false), 'نادرست');
});

test('a multi-answer renders every chosen option', () => {
  const question = { type: 'multi', options: ['الف', 'ب', 'ج'] } as any;
  assert.equal(studentAnswerText(question, [0, 2]), 'الف / ج');
});

test('a matching answer pairs each left item with the chosen right item', () => {
  const question = {
    type: 'matching',
    pairs: [
      { id: 'p1', rightId: 'r1', left: 'آب', right: 'H2O' },
      { id: 'p2', rightId: 'r2', left: 'نمک', right: 'NaCl' }
    ]
  } as any;
  // The answer holds the right column's own id, never the pair id.
  assert.equal(studentAnswerText(question, { p1: 'r2', p2: 'r1' }), 'آب ← NaCl؛ نمک ← H2O');
});

test('a numeric answer uses Persian digits', () => {
  assert.equal(studentAnswerText({ type: 'numeric' } as any, 12), '۱۲');
});

test('an empty answer stays empty', () => {
  assert.equal(studentAnswerText({ type: 'essay' } as any, ''), '');
  assert.equal(studentAnswerText({ type: 'essay' } as any, null), '');
});

test('a score stated with more than two decimals reaches the snapshot unchanged', () => {
  const snapshot = buildSnapshot(
    { id: 'exam-2', title: 'آزمون', description: '', type: 'graded', durationMinutes: 30, settings: {} } as any,
    [{ questionId: 'q1', points: '1.333', position: 0 }] as any,
    [{ id: 'q1', payload: { type: 'essay', text: 'توضیح دهید.' } }] as any
  );
  // The question keeps the exact value; only the aggregate shown as the total
  // is rounded for display.
  assert.equal(snapshot.questions[0].points, 1.333);
  assert.equal(snapshot.totalScore, 1.33);
});

test('the snapshot total is exactly the sum of the question points', () => {
  const snapshot = buildSnapshot(
    { id: 'exam-1', title: 'آزمون', description: '', type: 'graded', durationMinutes: 30, settings: {} } as any,
    [
      { questionId: 'q1', points: '2', position: 0 },
      { questionId: 'q2', points: '3.5', position: 1 }
    ] as any,
    [
      { id: 'q1', payload: { type: 'tf', text: 'زمین گرد است.', correct: true } },
      { id: 'q2', payload: { type: 'essay', text: 'توضیح دهید.' } }
    ] as any
  );
  assert.equal(snapshot.totalScore, 5.5);
  assert.deepEqual(
    snapshot.questions.map((question: any) => question.points),
    [2, 3.5]
  );
});
