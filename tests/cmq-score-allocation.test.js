'use strict';
/*
 * Score allocation during CMQ review: the suggested split aims at the exam
 * total the teacher stated, the marks of an approved question or a PDF score
 * never move, and a batch whose marks do not add up never reaches the bank.
 * Nothing here runs on its own — every split is the result of an explicit
 * teacher action.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM, setup } = require('./support/harness');

const scoring = () => CM.scoring;
const imports = () => CM.ImportService;

function sumOf(rows) {
  return Math.round(rows.reduce((total, row) => total + row.points, 0) * 100) / 100;
}

/**
 * A draft as the review workspace stores it, carrying every mandatory field the
 * approval gate checks: grade, subject, chapter (or topic), difficulty, a
 * supported type, text, a usable score and the type-specific answer. Each test
 * then varies only the field it is about, so a refusal here always comes from
 * the rule under test and never from an incomplete fixture.
 */
function draft(overrides) {
  return Object.assign({
    cmqId: 'q-1',
    number: '1',
    type: 'mcq',
    originalType: 'single_choice',
    text: 'حاصل ۲+۲ چند است؟',
    options: ['۳', '۴', '۵'],
    correct: 1,
    points: null,
    scoreState: 'missing',
    status: 'review',
    approved: false,
    difficulty: 'متوسط',
    subject: 'ریاضی',
    grade: 'ششم',
    topic: '',
    chapter: 'فصل دوم: جمع و تفریق',
    lesson: null,
    lessonTo: null,
    provenance: 'explicit',
    confidence: {},
    warnings: [],
    assets: [],
    page: 1
  }, overrides || {});
}

function packageResult(questions, manifest) {
  return {
    ok: true,
    byteSize: 1024,
    packageHash: 'a'.repeat(64),
    manifest: Object.assign({
      format: 'classmanager-cmq',
      schemaVersion: '1.0.0',
      source: { fileName: 'riazi.pdf', grade: 'ششم', subject: 'ریاضی' }
    }, manifest || {}),
    questions: questions,
    warnings: [],
    ignored: [],
    stats: {}
  };
}

function batchOf(questions, manifest) {
  setup();
  return imports().createBatch(packageResult(questions, manifest), { fileName: 'pkg.cmq.zip', size: 1024 });
}

// ------------------------------------------------------------ pure allocation
test('allocation — the suggested split reaches the target exactly, to the cent', () => {
  setup();
  const rows = [
    { id: 'a', type: 'essay', difficulty: 'سخت', points: null },
    { id: 'b', type: 'multi', difficulty: 'متوسط', points: null },
    { id: 'c', type: 'mcq', difficulty: 'آسان', points: null },
    { id: 'd', type: 'tf', difficulty: 'آسان', points: null },
    { id: 'e', type: 'matching', difficulty: 'سخت', points: null }
  ];
  const result = scoring().allocateByComplexity(rows, 20);
  assert.equal(result.ok, true);
  assert.equal(sumOf(result.rows), 20);
  result.rows.forEach((row) => {
    assert.ok(row.points >= scoring().MIN_POINTS, row.id + ' must stay above the minimum');
    assert.ok(row.points <= scoring().MAX_POINTS, row.id + ' must stay below the maximum');
  });
  // The caller's rows are a proposal input, never edited in place.
  assert.equal(rows[0].points, null);
});

test('allocation — a fractional target is met exactly, including the smallest one', () => {
  setup();
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const twelve = scoring().allocateByComplexity(rows, 12.5);
  assert.equal(twelve.ok, true);
  assert.equal(sumOf(twelve.rows), 12.5);

  const smallest = scoring().allocateEven(rows, 0.75);
  assert.equal(smallest.ok, true);
  assert.deepEqual(smallest.rows.map((row) => row.points), [0.25, 0.25, 0.25]);
});

test('allocation — a written or multi-part answer weighs more than a one-letter choice', () => {
  setup();
  const essay = scoring().complexityWeight({ type: 'essay', difficulty: 'متوسط' });
  const multi = scoring().complexityWeight({ type: 'multi', difficulty: 'متوسط' });
  const mcq = scoring().complexityWeight({ type: 'mcq', difficulty: 'متوسط' });
  const tf = scoring().complexityWeight({ type: 'tf', difficulty: 'متوسط' });
  assert.ok(essay > multi, 'essay should weigh more than a multiple-answer item');
  assert.ok(multi > mcq, 'a multiple-answer item should weigh more than a single choice');
  assert.ok(mcq > tf, 'a single choice should weigh more than true/false');
  assert.ok(
    scoring().complexityWeight({ type: 'essay', difficulty: 'سخت', answer: 'x'.repeat(300) }) >
    scoring().complexityWeight({ type: 'essay', difficulty: 'آسان', answer: 'کوتاه' }),
    'a harder question with a longer expected answer should weigh more'
  );

  const result = scoring().allocateByComplexity([
    { id: 'essay', type: 'essay', difficulty: 'سخت', answer: 'x'.repeat(300) },
    { id: 'mcq', type: 'mcq', difficulty: 'آسان' },
    { id: 'tf', type: 'tf', difficulty: 'آسان' }
  ], 10);
  assert.equal(result.ok, true);
  const points = {};
  result.rows.forEach((row) => { points[row.id] = row.points; });
  assert.ok(points.essay > points.mcq);
  assert.ok(points.mcq > points.tf);
  assert.equal(sumOf(result.rows), 10);
});

test('allocation — a locked score keeps its value and only the rest is shared', () => {
  setup();
  const rows = [
    { id: 'pdf', type: 'mcq', difficulty: 'متوسط', points: 2, locked: true },
    { id: 'essay', type: 'essay', difficulty: 'سخت' },
    { id: 'mcq', type: 'mcq', difficulty: 'آسان' }
  ];
  const result = scoring().allocateByComplexity(rows, 20);
  assert.equal(result.ok, true);
  assert.equal(result.rows[0].points, 2);
  assert.equal(result.fixed, 1);
  assert.equal(result.adjustable, 2);
  assert.equal(sumOf(result.rows), 20);

  assert.deepEqual(scoring().allocateByComplexity([{ id: 'a', points: 1, locked: true }], 20),
    { ok: false, reason: 'NO_ADJUSTABLE' });
  assert.equal(scoring().allocateByComplexity([{ id: 'a' }], 0).reason, 'TARGET_INVALID');
  assert.equal(scoring().allocateByComplexity([{ id: 'a' }, { id: 'b' }], 0.25).reason, 'TARGET_TOO_LOW');
});

test('allocation — redistributing the remainder keeps the current proportions', () => {
  setup();
  const result = scoring().redistributeRemaining([
    { id: 'a', points: 2 },
    { id: 'b', points: 6 }
  ], 20);
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows.map((row) => row.points), [5, 15]);
  assert.equal(sumOf(result.rows), 20);
});

// ---------------------------------------------------------- batch-level rules
test('a package without a stated total gets no invented target', () => {
  const batch = batchOf([draft(), draft({ cmqId: 'q-2', number: '2', points: 3, scoreState: 'teacher' })]);
  assert.equal(batch.totalScore, null);
  assert.equal(imports().totalScoreOf(batch), null);

  const plan = imports().previewScores(batch.id, 'complexity');
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, 'TOTAL_UNKNOWN');
  assert.throws(() => imports().allocateScores(batch.id, 'complexity'), /بارم کل آزمون/);

  const after = imports().getBatch(batch.id);
  assert.equal(after.totalScore, null);
  assert.deepEqual(after.questions.map((q) => q.points), [null, 3], 'nothing is filled in on its own');
});

test('the teacher states the exam total, and it outranks the package total', () => {
  const batch = batchOf([draft(), draft({ cmqId: 'q-2', number: '2' })], { totalScore: 18 });
  assert.equal(imports().totalScoreOf(batch), 18);

  imports().setTotalScore(batch.id, 20);
  assert.equal(imports().totalScoreOf(imports().getBatch(batch.id)), 20);

  assert.throws(() => imports().setTotalScore(batch.id, 0), /بارم کل/);
  assert.throws(() => imports().setTotalScore(batch.id, 0.1), /بارم کل/);
  assert.throws(() => imports().setTotalScore(batch.id, 'abc'), /بارم کل/);
  assert.equal(scoring().readScore(0.25).state, 'ok');
  assert.equal(scoring().readScore(0.1).state, 'invalid');

  // Clearing the teacher's value falls back to the package's own total.
  imports().setTotalScore(batch.id, '');
  assert.equal(imports().totalScoreOf(imports().getBatch(batch.id)), 18);
});

test('the split never touches an approved question, and a package score is adjustable', () => {
  const batch = batchOf([
    draft({ type: 'essay', difficulty: 'سخت', points: 4, scoreState: 'teacher', approved: true }),
    draft({ cmqId: 'q-2', number: '2', points: 2, scoreState: 'teacher' }),
    draft({ cmqId: 'q-3', number: '3', points: 2, scoreState: 'pdf' })
  ], { totalScore: 20 });

  const result = imports().allocateScores(batch.id, 'complexity');
  const after = imports().getBatch(batch.id);
  assert.equal(after.questions[0].points, 4, 'an approved score is the teacher’s decision');
  assert.equal(after.questions[0].approved, true, 'allocating never clears an approval');
  assert.equal(after.questions[1].points + after.questions[2].points, 16, 'a score the package stated is redistributed like any other');
  assert.equal(after.questions[2].scoreState, 'teacher', 'a redistributed score is the teacher’s own');
  assert.equal(sumOf(after.questions), 20);
  assert.equal(result.applied, 2);
});

test('a manual edit stays put until the teacher redistributes the remainder', () => {
  const batch = batchOf([
    draft({ points: 2, scoreState: 'teacher' }),
    draft({ cmqId: 'q-2', number: '2', points: 6, scoreState: 'teacher' })
  ], { totalScore: 20 });

  imports().updateDraftQuestion(batch.id, batch.questions[0].id, { points: 4 });
  assert.deepEqual(imports().getBatch(batch.id).questions.map((q) => q.points), [4, 6]);

  imports().allocateScores(batch.id, 'remaining');
  const after = imports().getBatch(batch.id);
  assert.deepEqual(after.questions.map((q) => q.points), [8, 12]);
  assert.equal(sumOf(after.questions), 20);
});

test('a batch whose marks do not add up never reaches the bank', () => {
  const batch = batchOf([
    draft({ points: 3, scoreState: 'teacher', approved: true }),
    draft({ cmqId: 'q-2', number: '2', points: 2, scoreState: 'teacher', approved: true })
  ], { totalScore: 20 });

  let failure = null;
  try {
    imports().commitApproved(batch.id);
  } catch (err) {
    failure = err;
  }
  assert.ok(failure, 'the commit must be refused');
  assert.equal(failure.code, 'SCORE_MISMATCH');
  assert.match(failure.message, /اختلاف ۱۵/);
  assert.match(failure.message, /توزیع پیشنهادی/);

  // Nothing was repaired and nothing was copied.
  assert.equal(CM.Service.listQuestions({}).length, 0);
  const after = imports().getBatch(batch.id);
  assert.equal(after.status, 'review');
  assert.deepEqual(after.questions.map((q) => q.points), [3, 2]);

  // Only the teacher's own correction lets the batch through.
  imports().setTotalScore(batch.id, 5);
  const commit = imports().commitApproved(batch.id);
  assert.equal(commit.created, 2);
  assert.equal(CM.Service.listQuestions({}).length, 2);
});

test('an old package without scores or chapter still opens and keeps its unknown subject', () => {
  // A package written before the chapter field existed: it opens for review
  // with the chapter genuinely empty, which is what this test pins.
  const batch = batchOf([draft({ subject: 'نجوم', chapter: '' })]);
  assert.equal(batch.totalScore, null);
  assert.equal(batch.questions[0].points, null);
  assert.equal(batch.questions[0].scoreState, 'missing');
  assert.equal(batch.questions[0].chapter, '');
  assert.equal(batch.questions[0].subject, 'نجوم', 'an unknown subject is kept as text for review');

  // The chapter is editable in the review form like every other field.
  imports().updateDraftQuestion(batch.id, batch.questions[0].id, { chapter: 'کسرها' });
  const after = imports().getBatch(batch.id);
  assert.equal(after.questions[0].chapter, 'کسرها');
  assert.equal(after.questions[0].subject, 'نجوم');
});

// -------------------------------------------------------------- taxonomy rules
test('a same-named subject resolves per grade, aliases collapse, unknown stays empty', () => {
  setup();
  const T = CM.taxonomy;
  assert.equal(T.resolveSubject(T.subjectsForGrade('ششم'), 'علوم'), 'علوم');
  assert.equal(T.resolveSubject(T.subjectsForGrade('هفتم'), 'علوم تجربی'), 'علوم تجربی');
  // The two grades never borrow each other's subject.
  assert.equal(T.resolveSubject(T.subjectsForGrade('هفتم'), 'علوم'), '');
  assert.equal(T.resolveSubject(T.subjectsForGrade('ششم'), 'علوم تجربی'), '');
  assert.equal(T.resolveSubject(T.subjectsForGrade('دهم'), 'ریاضیات'), 'ریاضی');
  assert.equal(T.resolveSubject(T.subjectsForGrade('ششم'), 'مطالعات'), 'مطالعات اجتماعی');
  assert.equal(T.resolveSubject(T.subjectsForGrade('ششم'), 'نجوم'), '');
});

// ------------------------------------------------------------ review-screen UI
test('the review screen exposes the chapter field, the grading mode and the three splits', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'teacher-import.js'), 'utf8');
  assert.match(source, /D\.field\('فصل', chapter\)/);
  assert.match(source, /توزیع پیشنهادی بر اساس پیچیدگی/);
  assert.match(source, /توزیع مجدد باقی‌مانده/);
  assert.match(source, /تقسیم مساوی/);
  assert.match(source, /تصحیح خودکار/);
  assert.match(source, /disabled: locked \|\| counts\.approved === 0 \|\| scoreMismatch/);
});


test('a partial bank transfer stays retryable and does not duplicate successful questions', () => {
  const batch = batchOf([
    draft({ cmqId: 'q-1', number: '1', text: 'سؤال اول', points: 1, scoreState: 'teacher', approved: true }),
    draft({ cmqId: 'q-2', number: '2', text: 'سؤال دوم', points: 1, scoreState: 'teacher', approved: true })
  ]);

  const originalSaveQuestion = CM.Service.saveQuestion;
  let failSecondOnce = true;
  CM.Service.saveQuestion = function (input) {
    if (input.text === 'سؤال دوم' && failSecondOnce) {
      failSecondOnce = false;
      throw new Error('خطای موقت ثبت');
    }
    return originalSaveQuestion.call(this, input);
  };

  try {
    const first = imports().commitApproved(batch.id);
    assert.equal(first.created, 1);
    assert.equal(first.errors.length, 1);
    assert.equal(first.batch.status, 'review');
    assert.equal(first.batch.committedAt, null);
    assert.equal(first.batch.committedCount, 1);
    assert.ok(first.batch.questions[0].bankQuestionId);
    assert.ok(!first.batch.questions[1].bankQuestionId);
    assert.equal(CM.Service.listQuestions({}).length, 1);

    const second = imports().commitApproved(batch.id);
    assert.equal(second.created, 1, 'only the failed draft is retried');
    assert.equal(second.errors.length, 0);
    assert.equal(second.batch.status, 'committed');
    assert.ok(second.batch.committedAt);
    assert.equal(second.batch.committedCount, 2);
    assert.ok(second.batch.questions.every((question) => question.bankQuestionId));
    assert.equal(CM.Service.listQuestions({}).length, 2, 'the successful first question is not duplicated');
  } finally {
    CM.Service.saveQuestion = originalSaveQuestion;
  }
});
