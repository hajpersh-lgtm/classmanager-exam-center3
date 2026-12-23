import test from 'node:test';
import assert from 'node:assert/strict';
import { ExamSnapshot, attemptControls, orderedForAttempt } from '../modules/exams/snapshot';

/**
 * The exam controls — the pure part, with no database and no HTTP.
 *
 * Proven here:
 *  1. each control has the permissive default, and a missing key means it;
 *  2. an exam that does not shuffle keeps the teacher's exact order;
 *  3. an exam that does shuffle produces a permutation of the same questions,
 *     the same order for the same seed and a different one for another seed,
 *     so the order is reproducible without being shared by every student;
 *  4. the published snapshot the caller passed in is never mutated.
 */
function snapshotWith(settings: Record<string, unknown>, count = 5): ExamSnapshot {
  return {
    examId: 'exam-1',
    title: 'آزمون کنترل',
    description: '',
    type: 'graded',
    durationMinutes: 30,
    settings,
    gradingSettings: {},
    totalScore: count,
    publishedAt: new Date(0).toISOString(),
    questions: Array.from({ length: count }, (_row, index) => ({
      id: 'q-' + (index + 1),
      order: index,
      type: 'mcq',
      text: 'سؤال ' + (index + 1),
      points: 1
    }))
  };
}

function ids(snapshot: ExamSnapshot): string[] {
  return snapshot.questions.map((question) => question.id);
}

test('exam controls — the defaults every exam had before the controls existed', () => {
  assert.deepEqual(attemptControls({}), {
    shuffleQuestions: false,
    allowPreviousQuestion: true,
    proctoring: false
  });
  assert.deepEqual(attemptControls(null), {
    shuffleQuestions: false,
    allowPreviousQuestion: true,
    proctoring: false
  });
  assert.deepEqual(attemptControls({ shuffleQuestions: true, allowPreviousQuestion: false, proctoring: true }), {
    shuffleQuestions: true,
    allowPreviousQuestion: false,
    proctoring: true
  });
});

test('exam controls — an exam that does not shuffle keeps the teacher order', () => {
  const snapshot = snapshotWith({});
  const ordered = orderedForAttempt(snapshot, 'assignment-1|student-1');
  assert.deepEqual(ids(ordered), ['q-1', 'q-2', 'q-3', 'q-4', 'q-5']);
  assert.equal(ordered, snapshot, 'no shuffle returns the same snapshot, not a copy');
});

test('exam controls — a shuffled exam is a frozen, reproducible permutation', () => {
  const snapshot = snapshotWith({ shuffleQuestions: true });
  const original = ids(snapshot);

  const first = ids(orderedForAttempt(snapshot, 'assignment-1|student-1'));
  const again = ids(orderedForAttempt(snapshot, 'assignment-1|student-1'));
  const other = ids(orderedForAttempt(snapshot, 'assignment-1|student-2'));

  // A permutation of exactly the same questions: nothing added, nothing lost.
  assert.deepEqual(first.slice().sort(), original.slice().sort(), 'the shuffled order is a permutation');
  // The same student's attempt is reproducible, so a resumed attempt and a
  // second start of the same assignment agree.
  assert.deepEqual(again, first, 'the same seed produces the same order');
  // Another student does not inherit the first one's order.
  assert.notDeepEqual(other, first, 'another seed produces another order');
  // With this seed the shuffle actually moved something.
  assert.notDeepEqual(first, original, 'the shuffled order differs from the published one');

  // The renumbered `order` field follows the new position, so every surface that
  // reads it (the sheet, the grading rows) numbers the questions the same way.
  assert.deepEqual(
    orderedForAttempt(snapshot, 'assignment-1|student-1').questions.map((question) => question.order),
    [0, 1, 2, 3, 4]
  );

  // The published snapshot is untouched: the next attempt still starts from it.
  assert.deepEqual(ids(snapshot), original, 'the published snapshot is never mutated');
});
