import test from 'node:test';
import assert from 'node:assert/strict';
import { shared } from '../shared/engine';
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
 *  4. the published snapshot the caller passed in is never mutated;
 *  5. a shuffled attempt keeps each question's published position as
 *     `sourceOrder`, so the teacher still reviews the original exam order and
 *     answers stay keyed by questionId.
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

  // The renumbered `order` field follows the new position, so every surface the
  // student reads numbers the questions the way they sat them; the teacher's
  // sheet uses `sourceOrder` instead (see the next test).
  assert.deepEqual(
    orderedForAttempt(snapshot, 'assignment-1|student-1').questions.map((question) => question.order),
    [0, 1, 2, 3, 4]
  );

  // The published snapshot is untouched: the next attempt still starts from it.
  assert.deepEqual(ids(snapshot), original, 'the published snapshot is never mutated');
});

test('exam controls — the teacher keeps the original order while each student sees their own', () => {
  const snapshot = snapshotWith({ shuffleQuestions: true }, 6);
  snapshot.questions.forEach((question, index) => {
    question.options = ['الف', 'ب', 'ج', 'د'];
    question.correct = index % 4;
  });
  const original = ids(snapshot);

  const first = orderedForAttempt(snapshot, 'assignment-1|student-1');
  const second = orderedForAttempt(snapshot, 'assignment-1|student-2');
  assert.notDeepEqual(ids(first), ids(second), 'each student gets their own order');
  assert.notDeepEqual(ids(first), original, 'the student order is shuffled');

  // The teacher-facing sheet sorts by `sourceOrder`, so it reads the published
  // order even though the attempt's display order was renumbered.
  const teacherOrder = (ordered: ExamSnapshot): string[] =>
    ordered.questions
      .slice()
      .sort((a, b) => (a.sourceOrder ?? a.order) - (b.sourceOrder ?? b.order))
      .map((question) => question.id);
  assert.deepEqual(teacherOrder(first), original, 'the first student sheet reads the original order');
  assert.deepEqual(teacherOrder(second), original, 'the second student sheet reads the original order');
  first.questions.forEach((question) => {
    assert.equal(question.sourceOrder, original.indexOf(question.id), 'sourceOrder is the published position');
  });

  // Answers are keyed by questionId, so the shuffled positions never decide
  // which question an answer belongs to: the same answer on the same question
  // grades the same in both students' snapshots, wherever it was displayed.
  const target = original[1];
  const graded = [first, second].map((ordered) => {
    const question = ordered.questions.find((row) => row.id === target);
    assert.ok(question, 'the question is in the attempt');
    return {
      text: question!.text,
      verdict: shared.grading.gradeAnswer(question, question!.correct, ordered.gradingSettings).isCorrect
    };
  });
  assert.deepEqual(graded[0], graded[1], 'the same answer on the same question grades the same in both attempts');
  assert.equal(graded[0].text, 'سؤال 2', 'the answer stays with its question, not its position');
  assert.equal(graded[0].verdict, true, 'the right option is graded right whatever the display position');
});
