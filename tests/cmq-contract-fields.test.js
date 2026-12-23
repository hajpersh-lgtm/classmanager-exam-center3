'use strict';
/*
 * The CMQ contract fields a teacher should never have to retype: difficulty,
 * marks and subject.
 *
 * The rules these tests pin:
 *   - every question carries its own level, and a level nobody stated stays
 *     empty (and blocks approval) instead of being invented at import time;
 *   - the marks add up exactly to the total the package states, and a package
 *     that disagrees with itself is reported instead of silently repaired;
 *   - one subject is one subject: «مطالعات» and «مطالعات اجتماعی» never become
 *     two rows in the bank.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

function manifest(overrides) {
  return Object.assign({
    format: 'classmanager-cmq',
    schemaVersion: '1.0.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'riazi.pdf', pageCount: 2, subject: 'ریاضی', grade: 'ششم', language: 'fa' }
  }, overrides || {});
}

function question(overrides) {
  return Object.assign({
    id: 'q-001',
    number: '1',
    type: 'single_choice',
    text: 'حاصل ۲+۲ چند است؟',
    options: [{ id: 'a', text: '۳' }, { id: 'b', text: '۴' }, { id: 'c', text: '۵' }],
    answer: { value: 'b', provenance: 'explicit' },
    score: 1,
    difficulty: 'medium',
    subject: 'ریاضی',
    // The chapter is one of the mandatory fields: a question that does not
    // state one (and no topic either) is incomplete and can not be approved.
    chapter: 'فصل دوم: جمع و تفریق',
    confidence: { overall: 0.9, text: 0.9, options: 0.9, answer: 0.9, score: 0.9 }
  }, overrides || {});
}

function pack(questions, manifestOverrides) {
  return buildZip([
    entry('manifest.json', JSON.stringify(manifest(manifestOverrides))),
    entry('questions.json', JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.0.0', questions: questions }))
  ]);
}

function warningCodes(rows) {
  return (rows || []).map((row) => row.code);
}

/**
 * The package states one grade for the whole file; a question's own grade is
 * the teacher's, recorded in the review form. Setting it through the same
 * service call the form makes is what turns a validated draft into a question
 * that carries every mandatory field, so the only thing left to refuse an
 * approval is the field the test is about.
 */
function recordGrade(batch, grade) {
  batch.questions.forEach((row) => {
    CM.ImportService.updateDraftQuestion(batch.id, row.id, { grade: grade || 'ششم' });
  });
  return CM.ImportService.getBatch(batch.id);
}

// ------------------------------------------------------------------ difficulty
test('difficulty is read for every question, independently', async () => {
  const result = await CM.CMQ.validatePackage(pack([
    question({ id: 'q-1', difficulty: 'easy' }),
    question({ id: 'q-2', difficulty: 'hard' }),
    question({ id: 'q-3', difficulty: 'متوسط' })
  ]));
  assert.equal(result.ok, true);
  assert.deepEqual(result.questions.map((row) => row.difficulty), ['آسان', 'دشوار', 'متوسط']);
});

test('a level the source does not state stays empty and needs review', async () => {
  const result = await CM.CMQ.validatePackage(pack([question({ difficulty: undefined })]));
  const draft = result.questions[0];
  assert.equal(draft.difficulty, '');
  assert.ok(warningCodes(draft.warnings).indexOf('DIFFICULTY_MISSING') >= 0);
  assert.equal(draft.status, 'review', 'a question without a level is never «مطمئن»');
});

test('the teacher can set the level, and nothing is invented before that', async () => {
  setup();
  const result = await CM.CMQ.validatePackage(pack([question({ difficulty: undefined })]));
  const batch = recordGrade(CM.ImportService.createBatch(result, { fileName: 'no-difficulty.cmq.zip', size: 512 }));
  const draft = batch.questions[0];

  assert.throws(
    () => CM.ImportService.setApproval(batch.id, draft.id, true),
    (err) => {
      // The level is the only mandatory field still missing, and the refusal
      // names it through the same rule the review button uses.
      assert.equal(err.code, 'NOT_APPROVABLE');
      assert.match(err.message, /فیلدهای ناقص: سطح دشواری/);
      return true;
    },
    'approval is refused while the level is empty'
  );
  assert.equal(CM.CMQ.toServerPayload(draft, result).difficulty, '', 'the payload never fabricates «آسان»');

  const edited = CM.ImportService.updateDraftQuestion(batch.id, draft.id, { difficulty: 'دشوار' });
  assert.equal(edited.difficulty, 'دشوار');
  CM.ImportService.setApproval(batch.id, draft.id, true);
  const stored = CM.ImportService.getBatch(batch.id).questions[0];
  assert.equal(stored.approved, true);
});

test('an unknown level value is reported instead of being mapped to a real one', async () => {
  const result = await CM.CMQ.validatePackage(pack([question({ difficulty: 'خیلی سخت' })]));
  const draft = result.questions[0];
  assert.equal(draft.difficulty, '');
  assert.ok(warningCodes(draft.warnings).indexOf('DIFFICULTY_MISSING') >= 0);
});

// ---------------------------------------------------------------------- marks
test('a package that states its total must add up to exactly 20 points', async () => {
  const matching = await CM.CMQ.validatePackage(pack([
    question({ id: 'q-1', score: 12.5 }),
    question({ id: 'q-2', score: 7.5 })
  ], { totalScore: 20 }));
  assert.equal(matching.manifest.totalScore, 20);
  assert.equal(matching.stats.score.sum, 20);
  assert.equal(matching.ok, true, 'a package whose marks add up to 20 is valid');
  assert.equal(warningCodes(matching.errors).indexOf('TOTAL_SCORE_MISMATCH'), -1);

  const mismatched = await CM.CMQ.validatePackage(pack([
    question({ id: 'q-1', score: 1.5 }),
    question({ id: 'q-2', score: 0.5 })
  ], { totalScore: 5 }));
  // CMQ 3.0: the total is a policy, not a review item. A package that states a
  // total other than 20, or whose marks do not add up to it, is refused so it
  // can never quietly become an exam worth a different number of points.
  assert.equal(mismatched.ok, false);
  assert.ok(warningCodes(mismatched.errors).indexOf('TOTAL_SCORE_POLICY') >= 0);
  assert.ok(warningCodes(mismatched.errors).indexOf('TOTAL_SCORE_MISMATCH') >= 0);
  assert.equal(mismatched.stats.totalScore, 5, 'the stated total is still reported exactly');
  assert.equal(mismatched.stats.score.sum, 2);
});

test('an unusable stated total is dropped with a warning, never guessed', async () => {
  const result = await CM.CMQ.validatePackage(pack([question()], { totalScore: 'بیست' }));
  assert.equal(result.manifest.totalScore, null);
  assert.ok(warningCodes(result.warnings).indexOf('MANIFEST_WARNING') >= 0);
});

test('the score summary adds decimals exactly and reports what is missing', () => {
  const summary = CM.CMQ.scoreSummary([
    { points: 0.1, scoreState: 'teacher' },
    { points: 0.2, scoreState: 'pdf' },
    { points: null, scoreState: 'missing' },
    { points: null, scoreState: 'invalid' }
  ]);
  assert.equal(summary.sum, 0.3);
  assert.equal(summary.count, 4);
  assert.equal(summary.missing, 1);
  assert.equal(summary.invalid, 1);
});

test('a question without a usable mark cannot be approved', async () => {
  setup();
  const result = await CM.CMQ.validatePackage(pack([question({ score: undefined })]));
  const draft = result.questions[0];
  assert.equal(draft.status, 'invalid');
  assert.ok(warningCodes(draft.warnings).indexOf('SCORE_MISSING') >= 0);
  const batch = CM.ImportService.createBatch(result, { fileName: 'no-score.cmq.zip', size: 512 });
  assert.throws(() => CM.ImportService.setApproval(batch.id, batch.questions[0].id, true), /ناقص/);
});

test('the review screen recomputes the marks from the questions it shows', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'teacher-import.js'), 'utf8');
  assert.match(ui, /const score = Q\.scoreSummary\(batch\.questions\)/);
  assert.match(ui, /batch\.manifest\.totalScore/);
  assert.match(ui, /مجموع بارم سؤال‌ها با بارم کل بسته برابر نیست/);
});

// -------------------------------------------------------------------- subject
test('a short subject name resolves to the one standard subject', async () => {
  const result = await CM.CMQ.validatePackage(pack([
    question({ id: 'q-1', subject: 'مطالعات' }),
    question({ id: 'q-2', subject: 'ریاضیات' })
  ]));
  assert.deepEqual(result.questions.map((row) => row.subject), ['مطالعات اجتماعی', 'ریاضی']);
  result.questions.forEach((row) => {
    assert.equal(warningCodes(row.warnings).indexOf('SUBJECT_UNKNOWN'), -1);
  });
});

test('a subject outside the catalog is kept as written and reported', async () => {
  const result = await CM.CMQ.validatePackage(pack([question({ subject: 'نجوم' })]));
  const draft = result.questions[0];
  assert.equal(draft.subject, 'نجوم');
  assert.ok(warningCodes(draft.warnings).indexOf('SUBJECT_UNKNOWN') >= 0);
  assert.equal(draft.status, 'review');
});

test('the taxonomy resolves synonyms and keeps grade lists', () => {
  const T = CM.taxonomy;
  assert.equal(T.resolveSubject(null, 'مطالعات'), 'مطالعات اجتماعی');
  assert.equal(T.resolveSubject(null, 'مطالعات اجتماعی'), 'مطالعات اجتماعی');
  assert.equal(T.resolveSubject(null, 'ریاضیات'), 'ریاضی');
  assert.equal(T.resolveSubject(null, 'زیست شناسی'), 'زیست‌شناسی');
  assert.equal(T.resolveSubject(null, 'نجوم'), '');
  assert.equal(T.resolveSubject(['ریاضی', 'فارسی'], 'مطالعات'), '', 'an alias never points outside the list it is given');
  assert.ok(T.subjectsForGrade('ششم').indexOf('ریاضی') >= 0);
  assert.equal(T.subjectsForGrade('').length, 0);
});

// ------------------------------------------------------------- lesson numbers
test('the lesson number is read from the package as a number, never as text', async () => {
  const result = await CM.CMQ.validatePackage(pack([
    question({ id: 'q-1', lesson: 3 }),
    question({ id: 'q-2', lesson: '۴' }),
    question({ id: 'q-3', lesson: [10, 12] }),
    question({ id: 'q-4', lesson: { from: 10, to: 15 } })
  ]));
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.questions.map((row) => [row.lesson, row.lessonTo]),
    [[3, null], [4, null], [10, 12], [10, 15]]
  );
  const payload = CM.CMQ.toServerPayload(result.questions[3], result);
  assert.equal(payload.lesson, 10);
  assert.equal(payload.lessonTo, 15);
});

test('an unusable lesson number is reported and left empty', async () => {
  const result = await CM.CMQ.validatePackage(pack([question({ lesson: 'درس دهم' })]));
  const draft = result.questions[0];
  assert.equal(draft.lesson, null);
  assert.ok(warningCodes(draft.warnings).indexOf('LESSON_INVALID') >= 0);
});

test('a backwards range is stored the way it reads', () => {
  assert.deepEqual(CM.schema.normalizeLessonRange({ lesson: 15, lessonTo: 10 }), { lesson: 10, lessonTo: 15 });
  assert.deepEqual(CM.schema.normalizeLessonRange({ lesson: 10, lessonTo: 10 }), { lesson: 10, lessonTo: null });
  assert.deepEqual(CM.schema.normalizeLessonRange({ lesson: 0 }), { lesson: null, lessonTo: null });
  assert.deepEqual(CM.schema.normalizeLessonRange({ lesson: 10.5 }), { lesson: null, lessonTo: null });
});

test('the teacher can edit the lesson range during review', () => {
  const draft = CM.CMQ.createDraftQuestion({ text: 'سؤال', type: 'tf', correct: true, points: 1, lesson: 3 }, 0);
  assert.equal(draft.lesson, 3);
  const ranged = CM.CMQ.applyDraftPatch(draft, { lessonTo: 9 });
  assert.equal(ranged.lesson, 3);
  assert.equal(ranged.lessonTo, 9);
  const cleared = CM.CMQ.applyDraftPatch(ranged, { lesson: null, lessonTo: null });
  assert.equal(cleared.lesson, null);
  assert.equal(cleared.lessonTo, null);
});

test('the lesson number survives the trip into the question bank', async () => {
  setup();
  const result = await CM.CMQ.validatePackage(pack([question({ lesson: 3, lessonTo: 5 })]));
  const batch = recordGrade(CM.ImportService.createBatch(result, { fileName: 'lesson.cmq.zip', size: 512 }));
  CM.ImportService.setApproval(batch.id, batch.questions[0].id, true);
  const commit = CM.ImportService.commitApproved(batch.id);
  assert.equal(commit.created, 1);
  const stored = CM.Service.listQuestions({})[0];
  assert.equal(stored.lesson, 3);
  assert.equal(stored.lessonTo, 5);
  assert.equal(stored.chapter, 'فصل دوم: جمع و تفریق', 'the chapter stays its own field');
});

test('the shared bank projection carries the lesson number', () => {
  const controller = fs.readFileSync(
    path.join(__dirname, '..', 'backend', 'src', 'modules', 'questions', 'questions.controller.ts'),
    'utf8'
  );
  const shared = controller.slice(controller.indexOf('private sharedView'));
  assert.match(shared, /lesson: Number\.isInteger\(payload\.lesson\) \? payload\.lesson : null/);
  assert.match(shared, /lessonTo: Number\.isInteger\(payload\.lessonTo\) \? payload\.lessonTo : null/);
});

// -------------------------------------------------- case-insensitive setting
test('the meaningless case option is gone from the settings UI, its behaviour is not', () => {
  const settings = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'teacher-settings.js'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'server-teacher.js'), 'utf8');
  assert.equal(settings.indexOf("caseInsensitive: h('input'"), -1, 'no checkbox for it');
  assert.equal(server.indexOf("['caseInsensitive',"), -1, 'no row for it in server settings');
  assert.match(settings, /caseInsensitive: grading\.caseInsensitive !== false/, 'an old stored value is preserved, not dropped');
  assert.match(server, /patch\.caseInsensitive = grading\.caseInsensitive !== false/);

  // The comparison itself is unchanged: Latin case is still ignored by default.
  assert.equal(CM.util.normalizeAnswer('DNA'), CM.util.normalizeAnswer('dna'));
  const result = CM.grading.gradeAnswer(
    { type: 'short', points: 1, acceptedAnswers: ['DNA'] },
    'dna',
    {}
  );
  assert.equal(result.isCorrect, true);
  const strict = CM.grading.gradeAnswer(
    { type: 'short', points: 1, acceptedAnswers: ['DNA'], caseSensitive: true },
    'dna',
    {}
  );
  assert.equal(strict.isCorrect, false, 'a question-level case rule still wins');
});
