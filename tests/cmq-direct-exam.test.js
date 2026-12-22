'use strict';
/*
 * Direct exam from approved CMQ questions: the reviewed, approved questions
 * become one exam without a second trip through the question-bank screen. The
 * plan carries the exact bank question ids the import returned, the reviewed
 * marks, and nothing the teacher did not approve.
 *
 * Approval is the teacher's own decision about a complete question: what gates
 * it is the mandatory-field contract (grade, subject, chapter or topic,
 * difficulty, supported type, text, points, and the type's answer and options),
 * not a source document, a PDF or a match verdict. An incomplete question can
 * not be approved, so it can never reach the bank or an exam — not even with a
 * stale approval flag from an earlier edit.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');

const R = CM.CMQReview;

function reportOf(questions) {
  return {
    ok: true,
    packageHash: 'b'.repeat(64),
    manifest: { source: { fileName: 'riazi-jozve.pdf', grade: 'ششم' }, extraction: { provider: 'test', model: 'test' } },
    questions: questions
  };
}

function mcq(overrides) {
  return Object.assign({
    cmqId: 'q-1',
    type: 'mcq',
    text: 'حاصل ۲+۲ چند است؟',
    options: ['۳', '۴', '۵'],
    correct: 1,
    points: 2,
    scoreState: 'pdf',
    grade: 'ششم',
    subject: 'ریاضی',
    chapter: 'جمع و تفریق',
    difficulty: 'آسان',
    page: 2,
    provenance: 'explicit',
    confidence: { overall: 0.94, text: 0.95, options: 0.93, answer: 0.92, score: 0.9 },
    warnings: [],
    extractorWarnings: [],
    content: { verdict: 'verified', reasons: [] }
  }, overrides || {});
}

test('approved questions go into one exam with the right count and total points', () => {
  setup();
  const session = R.create(reportOf([
    mcq({ cmqId: 'q-1' }),
    mcq({ cmqId: 'q-2', text: 'سؤال دوم', points: 3 }),
    // q-3 is missing a mandatory field (its chapter), so the teacher's
    // approval is refused and it never enters the plan.
    mcq({ cmqId: 'q-3', text: 'سؤال سوم', points: 5, chapter: '' })
  ]));
  assert.equal(R.approve(session, 'q-1', 'h1').approved, true);
  assert.equal(R.approve(session, 'q-2', 'h2').approved, true);
  const refused = R.approve(session, 'q-3', 'h3');
  assert.equal(refused.approved, false);
  assert.equal(refused.reason, 'incomplete');
  assert.deepEqual(refused.missing.map((row) => row.field), ['chapter']);

  const plan = R.examPlan(session, [{ id: 'bank-1' }, { id: 'bank-2' }]);
  assert.equal(plan.count, 2);
  assert.equal(plan.total, 5, 'the total is the sum of the approved marks only');
  assert.deepEqual(plan.questions.map((row) => row.questionId), ['bank-1', 'bank-2']);
  assert.deepEqual(plan.questions.map((row) => row.points), [2, 3]);
  assert.equal(plan.title, 'آزمون riazi-jozve');
  assert.equal(plan.grade, 'ششم');
  assert.equal(plan.subject, 'ریاضی');
});

test('an incomplete question never reaches the exam, even if it was approved before', () => {
  setup();
  const session = R.create(reportOf([
    mcq({ cmqId: 'q-1' }),
    mcq({ cmqId: 'q-2', text: 'سؤال بی‌سطح', difficulty: '' })
  ]));
  assert.equal(R.approve(session, 'q-1', 'h1').approved, true);
  const refused = R.approve(session, 'q-2', 'h2');
  assert.equal(refused.approved, false);
  assert.equal(refused.reason, 'incomplete');
  assert.deepEqual(refused.missing.map((row) => row.field), ['difficulty']);
  // Simulate a stale approval that survived an earlier edit: an approval given
  // for a question that is incomplete now carries nothing into the exam.
  session.items[1].approved = true;

  const plan = R.examPlan(session, [{ id: 'bank-1' }, { id: 'bank-2' }]);
  assert.equal(plan.count, 1);
  assert.deepEqual(plan.questions.map((row) => row.questionId), ['bank-1']);
  assert.equal(plan.total, 2);
});

test('excluded and edited questions are not in the exam plan', () => {
  setup();
  const session = R.create(reportOf([
    mcq({ cmqId: 'q-1' }),
    mcq({ cmqId: 'q-2', text: 'سؤال دوم', points: 4 })
  ]));
  R.approve(session, 'q-1', 'h1');
  R.approve(session, 'q-2', 'h2');
  // An edit always withdraws the approval it was given for; the teacher has to
  // approve the edited question again before it can be imported.
  R.update(session, 'q-2', { text: 'متن ویرایش‌شده' });
  assert.equal(session.items[1].approved, false, 'the edit withdrew the approval');
  assert.equal(R.approve(session, 'q-2', 'h2b').approved, true);
  R.exclude(session, 'q-2', true);
  assert.equal(session.items[1].approved, false, 'the exclusion withdrew the approval too');

  const plan = R.examPlan(session, [{ id: 'bank-1' }]);
  assert.equal(plan.count, 1);
  assert.deepEqual(plan.questions, [{ draftKey: 'q-1', questionId: 'bank-1', points: 2 }]);
});

test('the exam plan pairs each stored question with its own draft, in import order', () => {
  setup();
  const session = R.create(reportOf([
    mcq({ cmqId: 'q-1', points: 1 }),
    mcq({ cmqId: 'q-2', text: 'دوم', points: 2 }),
    mcq({ cmqId: 'q-3', text: 'سوم', points: 3 })
  ]));
  R.approve(session, 'q-1', 'h1');
  R.approve(session, 'q-3', 'h3');

  const stored = [{ id: 'bank-q1' }, { id: 'bank-q3' }];
  const plan = R.examPlan(session, stored);
  assert.deepEqual(plan.questions.map((row) => [row.draftKey, row.questionId, row.points]), [
    ['q-1', 'bank-q1', 1],
    ['q-3', 'bank-q3', 3]
  ]);
  assert.equal(plan.total, 4);
});

test('the exam is still planned after the import marks its drafts imported', () => {
  setup();
  const session = R.create(reportOf([
    mcq({ cmqId: 'q-1' }),
    mcq({ cmqId: 'q-2', text: 'سؤال دوم', points: 3 })
  ]));
  R.approve(session, 'q-1', 'h1');
  R.approve(session, 'q-2', 'h2');

  // The real order: the import route stores the questions, then the screen
  // marks exactly the drafts it sent as imported — which withdraws their
  // approval — and only then builds the exam from what it imported.
  const planned = R.importable(session);
  R.markImported(session, planned.map((row) => row.key));
  assert.equal(R.importable(session).length, 0, 'nothing is left to import a second time');

  const plan = R.examPlan(session, [{ id: 'bank-1' }, { id: 'bank-2' }], planned);
  assert.equal(plan.count, 2);
  assert.equal(plan.total, 5);
  assert.deepEqual(plan.questions.map((row) => row.questionId), ['bank-1', 'bank-2']);
  assert.equal(plan.subject, 'ریاضی');
});

test('an empty review produces an empty exam plan instead of a partial one', () => {
  setup();
  const session = R.create(reportOf([mcq()]));
  const plan = R.examPlan(session, [{ id: 'bank-1' }]);
  assert.equal(plan.count, 0);
  assert.equal(plan.total, 0);
  assert.deepEqual(plan.questions, []);
});