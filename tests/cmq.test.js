'use strict';
/*
 * CMQ package validation and import-workspace tests: archive hardening,
 * manifest/questions schema, provenance and confidence, review states, the
 * draft -> approval -> question-bank flow, and snapshot immutability.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CM, setup, now } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f5f0000000049454e44ae426082',
  'hex'
);

function manifest(overrides) {
  return Object.assign({
    format: 'classmanager-cmq',
    schemaVersion: '1.0.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'riazi.pdf', pageCount: 4, subject: 'ریاضی', grade: 'ششم', language: 'fa' },
    questionCount: 2,
    assetCount: 1,
    questionTypes: ['single_choice', 'true_false'],
    extraction: { provider: 'test-provider', model: 'test-model' }
  }, overrides || {});
}

function choiceQuestion(overrides) {
  return Object.assign({
    id: 'q-001',
    number: '1',
    type: 'single_choice',
    text: 'حاصل ۲+۲ چند است؟',
    options: [{ id: 'a', text: '۳' }, { id: 'b', text: '۴' }, { id: 'c', text: '۵' }],
    answer: { value: 'b', provenance: 'explicit' },
    score: 1,
    subject: 'ریاضی',
    topic: 'جمع',
    difficulty: 'easy',
    page: 2,
    assets: ['assets/q-001-diagram.png'],
    confidence: { overall: 0.95, text: 0.97, options: 0.95, answer: 0.96, score: 0.9, image: 0.9 },
    warnings: []
  }, overrides || {});
}

function tfQuestion(overrides) {
  return Object.assign({
    id: 'q-002',
    number: '2',
    type: 'true_false',
    text: 'زمین گرد است.',
    options: [],
    answer: { value: true, provenance: 'explicit' },
    score: 1,
    subject: 'علوم',
    chapter: 'فصل دوم',
    difficulty: 'medium',
    page: 3,
    confidence: { overall: 0.9, text: 0.9, answer: 0.9, score: 0.9 },
    warnings: []
  }, overrides || {});
}

function buildPackage(options) {
  const o = options || {};
  const manifestJson = o.manifest === undefined ? JSON.stringify(manifest(o.manifestOverrides)) : o.manifest;
  const questions = o.questions || [choiceQuestion(), tfQuestion()];
  const questionsJson = o.questionsJson === undefined
    ? JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.0.0', questions: questions })
    : o.questionsJson;
  const entries = [entry('manifest.json', manifestJson), entry('questions.json', questionsJson)];
  (o.assets || [{ name: 'assets/q-001-diagram.png', data: PNG }]).forEach((asset) => {
    entries.push(entry(asset.name, asset.data, asset.options));
  });
  (o.extra || []).forEach((item) => entries.push(item));
  return buildZip(entries);
}

async function validate(buffer) {
  return CM.CMQ.validatePackage(buffer);
}

function errorCodes(result) {
  return result.errors.map((err) => err.code);
}

async function importedBatch() {
  setup();
  const result = await validate(buildPackage());
  assert.equal(result.ok, true, 'fixture package must be valid');
  const batch = CM.ImportService.createBatch(result, { fileName: 'exam-import.cmq.zip', size: 2048 });
  return { result: result, batch: batch };
}

// ------------------------------------------------------------- valid packages
test('a valid CMQ package parses, validates and reports its contents', async () => {
  setup();
  const result = await validate(buildPackage());
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.questions.length, 2);
  assert.equal(result.manifest.format, 'classmanager-cmq');
  assert.equal(result.manifest.schemaVersion, '1.0.0');
  assert.equal(result.manifest.source.fileName, 'riazi.pdf');
  assert.equal(result.stats.byStatus.high, 2);
  assert.equal(result.stats.assetCount, 1);
  assert.match(String(result.packageHash), /^[0-9a-f]{64}$/);
  const first = result.questions[0];
  assert.equal(first.type, 'mcq');
  assert.equal(first.correct, 1);
  assert.equal(first.points, 1);
  assert.equal(first.page, 2);
  assert.equal(first.provenance, 'explicit');
  assert.equal(first.assets.length, 1);
  assert.ok(first.assets[0].dataUrl.startsWith('data:image/png;base64,'));
});

test('a deflated package (method 8) is inflated and validated', async () => {
  setup();
  const buffer = buildZip([
    entry('manifest.json', JSON.stringify(manifest()), { method: 8 }),
    entry('questions.json', JSON.stringify({ questions: [choiceQuestion({ assets: [] }), tfQuestion()] }), { method: 8 })
  ]);
  const result = await validate(buffer);
  assert.equal(result.ok, true);
  assert.equal(result.questions.length, 2);
});

test('an integrity hash that does not match questions.json blocks the package', async () => {
  setup();
  const questionsJson = JSON.stringify({ questions: [choiceQuestion(), tfQuestion()] });
  const goodHash = crypto.createHash('sha256').update(questionsJson).digest('hex');
  const good = await validate(buildPackage({
    manifestOverrides: { integrity: { algorithm: 'sha256', questionsSha256: goodHash } },
    questionsJson: questionsJson
  }));
  assert.equal(good.ok, true, 'matching hash should pass');

  const bad = await validate(buildPackage({
    manifestOverrides: { integrity: { algorithm: 'sha256', questionsSha256: 'f'.repeat(64) } },
    questionsJson: questionsJson
  }));
  assert.equal(bad.ok, false);
  assert.ok(errorCodes(bad).includes('INTEGRITY_MISMATCH'));
});

// -------------------------------------------------------------- manifest rules
test('invalid manifest JSON is rejected', async () => {
  setup();
  const result = await validate(buildPackage({ manifest: '{ "format": "classmanager-cmq", ' }));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).includes('MANIFEST_INVALID'));
});

test('a foreign format identifier is rejected', async () => {
  setup();
  const result = await validate(buildPackage({ manifestOverrides: { format: 'quizlet-export' } }));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).includes('FORMAT_UNKNOWN'));
});

test('an unsupported schema major version is rejected', async () => {
  setup();
  const result = await validate(buildPackage({ manifestOverrides: { schemaVersion: '2.0.0' } }));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).includes('SCHEMA_UNSUPPORTED'));
});

test('invalid questions.json is rejected', async () => {
  setup();
  const result = await validate(buildPackage({ questionsJson: '{"questions": [}' }));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).includes('QUESTIONS_INVALID'));
});

test('an empty question list is rejected', async () => {
  setup();
  const result = await validate(buildPackage({ questionsJson: JSON.stringify({ questions: [] }) }));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).includes('QUESTIONS_EMPTY'));
});

test('duplicate question identifiers block the package', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [choiceQuestion(), tfQuestion({ id: 'q-001' })]
  }));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).includes('DUPLICATE_QUESTION_ID'));
});

// ------------------------------------------------------- questions and assets
test('a missing referenced asset marks the question invalid', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [choiceQuestion({ assets: ['assets/not-there.png'] }), tfQuestion()],
    assets: []
  }));
  assert.equal(result.ok, true, 'one broken question does not block the whole batch');
  const broken = result.questions[0];
  assert.equal(broken.status, 'invalid');
  assert.ok(broken.warnings.some((w) => w.code === 'ASSET_MISSING'));
  assert.equal(result.questions[1].status, 'high');
});

test('a converted essay keeps its source type in CMQ provenance while importing as an auto-gradable type', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [
      choiceQuestion({ id: 'q-converted', type: 'single_choice', originalType: 'essay', assets: [] }),
      tfQuestion()
    ]
  }));
  assert.equal(result.ok, true);
  const draft = result.questions[0];
  assert.equal(draft.type, 'mcq');
  assert.equal(draft.originalType, 'essay');
  const payload = CM.CMQ.toServerPayload(draft, result);
  assert.equal(payload.cmq.originalType, 'essay');
});

test('a matching CMQ question imports as a gradable draft with its pairs', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [
      choiceQuestion({
        id: 'q-010',
        type: 'matching',
        options: [],
        assets: [],
        answer: {
          value: [{ left: 'آب', right: 'H2O' }, { left: 'نمک', right: 'NaCl' }],
          provenance: 'explicit'
        }
      }),
      tfQuestion()
    ]
  }));
  assert.equal(result.ok, true);
  const draft = result.questions[0];
  assert.equal(draft.type, 'matching');
  assert.equal(draft.originalType, 'matching');
  assert.notEqual(draft.status, 'invalid');
  assert.equal(draft.pairs.length, 2);
  assert.equal(draft.pairs[0].left, 'آب');
  assert.equal(draft.pairs[0].right, 'H2O');
  assert.ok(!draft.warnings.some((w) => w.code === 'TYPE_NOT_GRADABLE'));
});

test('all eight CMQ types import, approve and reach the question bank', async () => {
  setup();
  const options = [{ id: 'a', text: 'الف' }, { id: 'b', text: 'ب' }, { id: 'c', text: 'ج' }];
  const base = {
    options: [],
    answer: { value: null, provenance: 'explicit' },
    score: 1,
    subject: 'علوم',
    chapter: 'فصل اول',
    difficulty: 'easy',
    page: 1,
    assets: [],
    confidence: { overall: 0.95, text: 0.95, answer: 0.95, score: 0.95 },
    warnings: []
  };
  const questions = [
    Object.assign({}, base, { id: 't-1', number: '1', type: 'single_choice', text: 'تک‌گزینه‌ای', options: options, answer: { value: 'a', provenance: 'explicit' } }),
    Object.assign({}, base, { id: 't-2', number: '2', type: 'multiple_select', text: 'چندگزینه‌ای', options: options, answer: { value: ['a', 'c'], provenance: 'explicit' } }),
    Object.assign({}, base, { id: 't-3', number: '3', type: 'true_false', text: 'درست یا نادرست', answer: { value: true, provenance: 'explicit' } }),
    Object.assign({}, base, { id: 't-4', number: '4', type: 'essay', text: 'تشریحی' }),
    Object.assign({}, base, { id: 't-5', number: '5', type: 'fill_blank', text: 'جای خالی ......', answer: { value: 'پاریس', provenance: 'explicit' } }),
    Object.assign({}, base, { id: 't-6', number: '6', type: 'matching', text: 'تطبیق', answer: { value: [{ left: 'آب', right: 'H2O' }, { left: 'نمک', right: 'NaCl' }], provenance: 'explicit' } }),
    Object.assign({}, base, { id: 't-7', number: '7', type: 'numeric', text: 'عددی', answer: { value: 42, provenance: 'explicit' } }),
    Object.assign({}, base, { id: 't-8', number: '8', type: 'short_answer', text: 'پاسخ کوتاه', answer: { value: ['DNA'], provenance: 'explicit' } })
  ];
  const result = await validate(buildPackage({
    questions: questions,
    assets: [],
    manifestOverrides: {
      questionCount: 8,
      questionTypes: ['single_choice', 'multiple_select', 'true_false', 'essay', 'fill_blank', 'matching', 'numeric', 'short_answer']
    }
  }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.questions.map((q) => q.type), ['mcq', 'multi', 'tf', 'essay', 'fill', 'matching', 'numeric', 'short']);
  const autoGradeQuestions = result.questions.filter((q) => q.type !== 'essay' && q.type !== 'short');
  assert.deepEqual(CM.CMQ.autoGradeConversionIssues(autoGradeQuestions), [], 'all six grader-supported types pass the strict conversion gate');
  assert.ok(CM.CMQ.autoGradeConversionIssues([result.questions.find((q) => q.type === 'essay')]).length > 0, 'essay is rejected in conversion mode');
  assert.ok(CM.CMQ.autoGradeConversionIssues([result.questions.find((q) => q.type === 'short')]).length > 0, 'short answer is rejected in conversion mode');
  result.questions.forEach((draft) => assert.notEqual(draft.status, 'invalid', draft.type + ' should be valid'));

  const batch = CM.ImportService.createBatch(result, { fileName: 'eight-types.cmq.zip', size: 1024 });
  batch.questions.forEach((draft) => CM.ImportService.setApproval(batch.id, draft.id, true));
  const commit = CM.ImportService.commitApproved(batch.id);
  assert.equal(commit.created, 8);
  assert.equal(commit.errors.length, 0);

  const bank = CM.Service.listQuestions({});
  assert.equal(bank.length, 8);
  assert.deepEqual(bank.map((q) => q.type).sort(), ['essay', 'fill', 'matching', 'mcq', 'multi', 'numeric', 'short', 'tf']);
  bank.forEach((q) => {
    assert.equal(q.cmq.provenance, 'explicit', 'imported answers must not be auto-confirmed');
  });
  const multi = bank.find((q) => q.type === 'multi');
  assert.deepEqual(multi.correctIndexes, [0, 2]);
  const matching = bank.find((q) => q.type === 'matching');
  assert.equal(matching.pairs.length, 2);
  const numeric = bank.find((q) => q.type === 'numeric');
  assert.equal(numeric.numericAnswer, 42);
});

test('CMQ auto-grade conversion imports through the bank and grades a student attempt end to end', async () => {
  setup();
  const options = [{ id: 'a', text: 'الف' }, { id: 'b', text: 'ب' }, { id: 'c', text: 'ج' }];
  const base = {
    score: 1,
    subject: 'علوم',
    chapter: 'فصل اول',
    difficulty: 'medium',
    page: 1,
    assets: [],
    confidence: { overall: 0.96, text: 0.96, answer: 0.96, score: 0.96 },
    warnings: []
  };
  const questions = [
    Object.assign({}, base, { id: 'auto-1', type: 'single_choice', text: 'پاسخ تک‌گزینه‌ای', options, answer: { value: 'a', provenance: 'explicit' } }),
    Object.assign({}, base, { id: 'auto-2', type: 'multiple_select', text: 'پاسخ چندانتخابی', options, answer: { value: ['a', 'c'], provenance: 'explicit' } }),
    Object.assign({}, base, { id: 'auto-3', type: 'true_false', text: 'درست یا نادرست', options: [], answer: { value: true, provenance: 'explicit' } }),
    Object.assign({}, base, { id: 'auto-4', type: 'fill_blank', text: 'پایتخت فرانسه ...... است.', options: [], answer: { value: 'پاریس', provenance: 'explicit' } }),
    Object.assign({}, base, { id: 'auto-5', type: 'matching', text: 'موارد را وصل کنید.', options: [], answer: { value: [{ left: 'آب', right: 'H2O' }, { left: 'نمک', right: 'NaCl' }], provenance: 'explicit' } }),
    Object.assign({}, base, { id: 'auto-6', type: 'numeric', text: 'پاسخ عددی', options: [], answer: { value: 42, provenance: 'explicit' } }),
    Object.assign({}, base, { id: 'auto-7', type: 'fill_blank', text: 'مادهٔ وراثتی ...... نام دارد.', options: [], answer: { value: 'DNA', provenance: 'explicit' } })
  ];
  const parsed = await validate(buildPackage({
    questions,
    assets: [],
    manifestOverrides: {
      questionCount: 7,
      assetCount: 0,
      questionTypes: ['single_choice', 'multiple_select', 'true_false', 'fill_blank', 'matching', 'numeric'],
      source: { fileName: 'converted.pdf', pageCount: 4, subject: 'علوم', grade: 'هشتم', language: 'fa' }
    }
  }));
  assert.equal(parsed.ok, true);
  assert.deepEqual(CM.CMQ.autoGradeConversionIssues(parsed.questions), []);

  const batch = CM.ImportService.createBatch(parsed, { fileName: 'converted.cmq.zip', size: 2048 });
  batch.questions.forEach((question) => CM.ImportService.setApproval(batch.id, question.id, true));
  const committed = CM.ImportService.commitApproved(batch.id);
  assert.equal(committed.created, 7, JSON.stringify(committed.errors));
  const bank = CM.Service.listQuestions({});
  assert.equal(bank.length, 7);

  const classroom = CM.Service.createClass({ name: 'هشتم الف', grade: 'هشتم' });
  const student = CM.Service.createStudent({ firstName: 'مریم', lastName: 'کریمی', classIds: [classroom.id] });
  const exam = CM.Service.saveExam({
    title: 'آزمون تبدیل CMQ', subject: 'علوم', grade: 'هشتم', type: 'graded', duration: 30, status: 'draft',
    questions: bank.map((question) => CM.schema.snapshotFromBankQuestion(question, 1))
  });
  CM.Service.setExamStatus(exam.id, 'published');
  const assignment = CM.Service.createAssignment({ examId: exam.id, classId: classroom.id, type: 'graded', startsAt: now(-60000), dueAt: null, active: true });
  const started = CM.Service.startAttempt(assignment.id, student.id);
  const byType = {};
  started.attempt.examSnapshot.questions.forEach((question) => { byType[question.type] = question; });

  // The attempt returned to a student is deliberately a safe projection:
  // it exposes the left prompts and a shuffled right-option list, never the
  // correct left-to-right association. Keep this privacy contract explicit.
  const studentMatching = byType.matching;
  assert.ok(studentMatching);
  assert.deepEqual(
    Object.keys(studentMatching.pairs[0]).sort(),
    ['id', 'left'],
    'student matching pairs must not expose rightId or the correct right text'
  );
  assert.ok(studentMatching.pairs.every((pair) => !Object.prototype.hasOwnProperty.call(pair, 'rightId')));
  assert.ok(studentMatching.rightOptions.every((option) =>
    Object.keys(option).sort().join(',') === 'id,text'
  ));

  // Build the simulated student's answer from the teacher-side exam key,
  // translating each correct right-side text to the opaque id actually
  // supplied in the student's rightOptions. Never read answer keys from the
  // student-safe attempt projection.
  const teacherExam = CM.Service.getExam(exam.id);
  const teacherMatching = teacherExam.questions.find((question) => question.type === 'matching');
  assert.ok(teacherMatching);
  const pairs = {};
  teacherMatching.pairs.forEach((pair) => {
    const visibleOption = studentMatching.rightOptions.find((option) => option.text === pair.right);
    assert.ok(visibleOption, 'the correct right item must be present in student rightOptions');
    pairs[pair.id] = visibleOption.id;
  });

  // Every question is answered from the teacher-side key; a second fill-blank
  // question carries its own accepted answer.
  const answerByType = { mcq: 0, multi: [0, 2], tf: true, fill: 'پاریس', matching: pairs, numeric: '۴۲' };
  started.attempt.examSnapshot.questions.forEach((question) => {
    const value = question.type === 'fill' && /وراثتی/.test(String(question.text || '')) ? 'DNA' : answerByType[question.type];
    CM.Service.saveAttemptAnswer(started.attempt.id, question.id, value, student.id);
  });
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: student.id });
  const graded = CM.Service.getSubmission(submitted.submission.id);
  assert.equal(graded.answers.length, 7);
  assert.equal(graded.earned, 7, JSON.stringify({ earned: graded.earned, total: graded.total, manualPending: graded.manualPending, answers: graded.answers }));
  assert.equal(graded.total, 7);
  assert.equal(graded.manualPending, false);
});

test('a multiple-select CMQ answer without a valid option is invalid and cannot be approved', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [
      choiceQuestion({
        id: 'q-011',
        type: 'multiple_select',
        options: [{ id: 'a', text: 'الف' }, { id: 'b', text: 'ب' }],
        answer: { value: ['missing'], provenance: 'explicit' }
      }),
      tfQuestion()
    ]
  }));
  const draft = result.questions[0];
  assert.equal(draft.type, 'multi');
  assert.equal(draft.status, 'invalid');
  assert.ok(draft.warnings.some((w) => w.code === 'INVALID_ANSWER'));
});

test('an invalid answer structure is detected, never guessed', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [choiceQuestion({ answer: { value: 'گزینه ناموجود', provenance: 'explicit' } }), tfQuestion()]
  }));
  const draft = result.questions[0];
  assert.equal(draft.correct, null);
  assert.equal(draft.status, 'invalid');
  assert.ok(draft.warnings.some((w) => w.code === 'INVALID_ANSWER'));
});

test('a question without an answer stays unknown and cannot become high confidence', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [choiceQuestion({ answer: { value: null, provenance: 'unknown' }, assets: [] }), tfQuestion()]
  }));
  const draft = result.questions[0];
  assert.equal(draft.provenance, 'unknown');
  assert.equal(draft.correct, null);
  assert.equal(draft.status, 'invalid', 'a single-choice question without a key is incomplete');
  assert.ok(draft.warnings.some((w) => w.code === 'ANSWER_MISSING'));
});

test('conversion gate rejects a structurally valid answer with unknown provenance', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [
      choiceQuestion({ answer: { value: 'b', provenance: 'unknown' }, assets: [] }),
      tfQuestion()
    ]
  }));
  const draft = result.questions[0];
  assert.equal(draft.correct, 1, 'the answer structure itself is valid');
  assert.equal(draft.provenance, 'unknown');
  assert.notEqual(draft.status, 'invalid', 'ordinary review status alone must not authorize conversion');
  const issues = CM.CMQ.autoGradeConversionIssues([draft]);
  assert.ok(issues.some((item) => item.code === 'AUTO_GRADE_PROVENANCE_REQUIRED'));
});

test('an inferred answer is never classified as high confidence', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [choiceQuestion({ answer: { value: 'b', provenance: 'inferred' } }), tfQuestion()]
  }));
  assert.equal(result.questions[0].provenance, 'inferred');
  assert.equal(result.questions[0].status, 'review');
});

test('low extraction confidence lands in needs-review, not high', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [choiceQuestion({ confidence: { overall: 0.6, text: 0.6, options: 0.6, answer: 0.6 } }), tfQuestion()]
  }));
  assert.equal(result.questions[0].status, 'review');
});

test('a missing score and an invalid score stay distinct and are never replaced silently', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [
      choiceQuestion({ id: 'q-a', score: undefined, assets: [] }),
      choiceQuestion({ id: 'q-b', score: 0, assets: [] })
    ]
  }));
  // Neither value is turned into 1 behind the teacher's back.
  assert.equal(result.questions[0].points, null);
  assert.equal(result.questions[0].scoreState, 'missing');
  assert.ok(result.questions[0].warnings.some((w) => w.code === 'SCORE_MISSING'));
  assert.equal(result.questions[0].status, 'invalid');
  assert.equal(result.questions[1].points, null);
  assert.equal(result.questions[1].scoreState, 'invalid');
  assert.ok(result.questions[1].warnings.some((w) => w.code === 'SCORE_INVALID'));
});

test('a score stated by the PDF is kept exactly, and a mark between quarters is refused', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [
      choiceQuestion({ id: 'q-a', score: 1.333, assets: [] }),
      tfQuestion({ id: 'q-b', score: 2.75 })
    ]
  }));
  // 1.333 is not a whole quarter: it is never rounded to a nearby value, it is
  // reported as unusable and the teacher has to decide the real mark.
  assert.equal(result.questions[0].points, null);
  assert.equal(result.questions[0].scoreState, 'invalid');
  assert.ok(result.questions[0].warnings.some((w) => w.code === 'SCORE_INVALID'));
  assert.equal(result.questions[1].points, 2.75);
  assert.equal(result.questions[1].scoreState, 'pdf');
});

test('a teacher-edited score is kept exactly and stops being a PDF value', async () => {
  const { batch } = await importedBatch();
  const edited = CM.ImportService.updateDraftQuestion(batch.id, batch.questions[0].id, { points: 1.25 });
  assert.equal(edited.points, 1.25);
  assert.equal(edited.scoreState, 'teacher');
  assert.equal(edited.status !== 'invalid', true);
  const refused = CM.ImportService.updateDraftQuestion(batch.id, batch.questions[0].id, { points: 1.13 });
  assert.equal(refused.points, null, 'a non-quarter mark is never stored as if it were valid');
  assert.equal(refused.scoreState, 'invalid');
});

test('mathematical formulas and multiple assets per question are preserved', async () => {
  setup();
  const result = await validate(buildPackage({
    questions: [choiceQuestion({
      formulas: ['\\frac{1}{2}'],
      assets: ['assets/q-001-diagram.png', 'assets/q-001-diagram-2.png']
    }), tfQuestion()],
    assets: [
      { name: 'assets/q-001-diagram.png', data: PNG },
      { name: 'assets/q-001-diagram-2.png', data: PNG }
    ],
    manifestOverrides: { assetCount: 2 }
  }));
  const draft = result.questions[0];
  // A standalone formula is what the student reads, so its digits are written
  // the way every other visible number is: the fraction itself, its arguments
  // and its order are unchanged (src/core/cmq-visible-text.js).
  assert.deepEqual(draft.formulas, ['\\frac{۱}{۲}']);
  assert.equal(draft.assets.length, 2);
  assert.ok(draft.assets.every((asset) => asset.persisted));
});

test('an oversized image is reported, never silently dropped', async () => {
  setup();
  const bigPng = Buffer.concat([PNG, Buffer.alloc(220 * 1024, 0x20)]);
  const result = await validate(buildPackage({
    assets: [{ name: 'assets/q-001-diagram.png', data: bigPng }]
  }));
  assert.equal(result.ok, true);
  const draft = result.questions[0];
  assert.equal(draft.assets.length, 1);
  assert.equal(draft.assets[0].persisted, false);
  assert.equal(draft.assets[0].dataUrl, null);
  assert.ok(draft.warnings.some((w) => w.code === 'ASSET_NOT_PERSISTED'), 'the teacher sees an explicit warning');
  assert.ok(result.assetBytes instanceof Map, 'raw bytes stay beside the report for a browser-side retry');
  assert.equal(result.assetBytes.get('assets/q-001-diagram.png').length, bigPng.length);
  assert.equal('bytes' in draft.assets[0], false, 'raw bytes never leak into a stored draft');

  // Node has no canvas: the report is returned unchanged and nothing throws.
  const after = await CM.CMQ.optimizeAssets(result);
  assert.equal(after.questions[0].assets[0].persisted, false);
});

// --------------------------------------------------------- archive hardening
test('path traversal inside the archive is rejected', async () => {
  setup();
  const result = await validate(buildPackage({
    extra: [entry('assets/../../evil.png', PNG)]
  }));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).includes('PATH_TRAVERSAL'));
});

test('absolute asset paths are rejected', async () => {
  setup();
  const result = await validate(buildPackage({
    extra: [entry('/etc/passwd', Buffer.from('root:x:0:0'))]
  }));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).includes('ABSOLUTE_PATH'));
});

test('executable and active content is rejected', async () => {
  setup();
  const script = await validate(buildPackage({ extra: [entry('assets/payload.js', 'alert(1)')] }));
  assert.equal(script.ok, false);
  assert.ok(errorCodes(script).includes('EXECUTABLE_CONTENT'));

  const page = await validate(buildPackage({ extra: [entry('notes.html', '<script>alert(1)</script>')] }));
  assert.equal(page.ok, false);
  assert.ok(errorCodes(page).includes('EXECUTABLE_CONTENT'));

  const svg = await validate(buildPackage({ extra: [entry('assets/diagram.svg', '<svg onload="x()"/>')] }));
  assert.equal(svg.ok, false);
  assert.ok(errorCodes(svg).includes('EXECUTABLE_CONTENT'));
});

test('a declared oversize entry is rejected before inflation', async () => {
  setup();
  const result = await validate(buildPackage({
    extra: [entry('assets/bomb.png', PNG, { declaredSize: 40 * 1024 * 1024 })]
  }));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).includes('ENTRY_TOO_LARGE'));
});

test('a suspicious compression ratio is rejected (ZIP bomb defence)', async () => {
  setup();
  const result = await validate(buildPackage({
    extra: [entry('assets/bomb.png', Buffer.alloc(60000, 0), { method: 8, declaredSize: 5 * 1024 * 1024 })]
  }));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).includes('ZIP_BOMB_SUSPECT'));
});

test('a duplicate archive entry is rejected', async () => {
  setup();
  const result = await validate(buildPackage({
    extra: [entry('manifest.json', JSON.stringify(manifest()))]
  }));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).includes('DUPLICATE_ENTRY'));
});

test('a file that is not a ZIP is rejected', async () => {
  setup();
  const result = await validate(Buffer.from('این یک فایل متنی است، نه ZIP'));
  assert.equal(result.ok, false);
  assert.ok(errorCodes(result).some((code) => code === 'ZIP_INVALID' || code === 'ZIP_EMPTY'));
});

// ------------------------------------------------------- review workspace flow
test('import creates a review batch and nothing enters the bank before approval', async () => {
  const { batch } = await importedBatch();
  assert.equal(batch.status, 'review');
  assert.equal(batch.questions.length, 2);
  assert.ok(batch.questions.every((q) => q.id && q.approved === false));
  assert.equal(CM.Service.listQuestions({}).length, 0);
  const counts = CM.ImportService.summarizeBatch(batch);
  assert.equal(counts.total, 2);
  assert.equal(counts.high, 2);
  assert.equal(counts.approved, 0);
});

test('editing a draft marks the answer teacher-confirmed and clears approval', async () => {
  const { batch } = await importedBatch();
  const q = batch.questions[0];
  CM.ImportService.setApproval(batch.id, q.id, true);
  const edited = CM.ImportService.updateDraftQuestion(batch.id, q.id, {
    text: 'حاصل ۲ + ۲ برابر چند است؟',
    correct: 2,
    points: 2
  });
  assert.equal(edited.provenance, 'teacher_confirmed');
  assert.equal(edited.edited, true);
  assert.equal(edited.approved, false);
  assert.equal(edited.correct, 2);
  assert.equal(edited.points, 2);
  assert.equal(edited.status, 'review');
});

test('reordering, deletion and manual addition work inside the batch', async () => {
  const { batch } = await importedBatch();
  const [first, second] = batch.questions;
  CM.ImportService.moveDraftQuestion(batch.id, second.id, -1);
  let current = CM.ImportService.getBatch(batch.id);
  assert.equal(current.questions[0].id, second.id);
  assert.equal(current.questions[0].order, 0);
  assert.equal(current.questions[1].id, first.id);

  CM.ImportService.deleteDraftQuestion(batch.id, second.id);
  current = CM.ImportService.getBatch(batch.id);
  assert.equal(current.questions.length, 1);
  assert.equal(current.questions[0].order, 0);

  CM.ImportService.addDraftQuestion(batch.id, {
    text: 'سؤال دستی معلم',
    type: 'short',
    points: 1.5,
    acceptedAnswers: ['۷']
  });
  current = CM.ImportService.getBatch(batch.id);
  assert.equal(current.questions.length, 2);
  const manual = current.questions[1];
  assert.equal(manual.type, 'short');
  assert.equal(manual.provenance, 'teacher_confirmed');
  assert.deepEqual(manual.acceptedAnswers, ['۷']);
});

test('an incomplete draft cannot be approved', async () => {
  const { batch } = await importedBatch();
  const broken = batch.questions[0];
  CM.ImportService.updateDraftQuestion(batch.id, broken.id, { correct: null });
  const current = CM.ImportService.getBatch(batch.id).questions.find((q) => q.id === broken.id);
  assert.equal(current.status, 'invalid');
  assert.throws(() => CM.ImportService.setApproval(batch.id, broken.id, true), /ناقص/);
});

test('no bulk or confidence-driven approval exists; only the teacher approves', async () => {
  const { batch } = await importedBatch();
  // The APIs that approved a question, or re-grouped the review states, from the
  // extractor's own confidence are gone. Approval is the teacher's decision
  // about a complete question, and no other path can grant one.
  assert.equal(CM.ImportService.approveHighConfidence, undefined);
  assert.equal(CM.ImportService.revalidateBatch, undefined);
  assert.equal(CM.ImportService.saveSettings, undefined);
  assert.equal(CM.ImportService.getSettings, undefined);

  const low = batch.questions[1];
  CM.ImportService.updateDraftQuestion(batch.id, low.id, { text: 'زمین مسطح است.' });
  assert.equal(CM.ImportService.getBatch(batch.id).questions.filter((q) => q.approved).length, 0);

  // The explicit teacher approval is the only thing that approves: the question
  // whose extraction was confident stays unapproved until the teacher says so.
  CM.ImportService.setApproval(batch.id, batch.questions[0].id, true);
  const current = CM.ImportService.getBatch(batch.id);
  assert.equal(current.questions.filter((q) => q.approved).length, 1);
  assert.equal(current.questions.find((q) => q.id === low.id).approved, false);
});

test('commit moves approved questions into the bank with their CMQ metadata', async () => {
  const { batch } = await importedBatch();
  const q = batch.questions[0];
  CM.ImportService.setApproval(batch.id, q.id, true);
  assert.throws(() => CM.ImportService.commitApproved('missing-batch'), /پیدا نشد/);

  const result = CM.ImportService.commitApproved(batch.id);
  assert.equal(result.created, 1);
  assert.equal(result.errors.length, 0);

  const bank = CM.Service.listQuestions({});
  assert.equal(bank.length, 1);
  assert.equal(bank[0].text, q.text);
  assert.equal(bank[0].type, 'mcq');
  assert.equal(bank[0].correct, 1);
  assert.deepEqual(bank[0].tags, ['CMQ']);
  assert.equal(bank[0].cmq.questionId, 'q-001');
  assert.equal(bank[0].cmq.provenance, 'explicit');
  assert.equal(bank[0].cmq.page, 2);
  assert.equal(bank[0].assets.length, 1);
  assert.ok(bank[0].assets[0].dataUrl.startsWith('data:image/png'));

  const after = CM.ImportService.getBatch(batch.id);
  assert.equal(after.status, 'committed');
  assert.equal(after.questions[0].bankQuestionId, bank[0].id);
  assert.throws(() => CM.ImportService.commitApproved(batch.id), /منتقل شده/);
  assert.throws(() => CM.ImportService.updateDraftQuestion(batch.id, q.id, { text: 'x' }), /منتقل شده/);
});

test('commit without any approval is refused', async () => {
  const { batch } = await importedBatch();
  assert.throws(() => CM.ImportService.commitApproved(batch.id), /تأییدشده/);
});

test('a committed batch cannot be discarded and keeps its history', async () => {
  const { batch } = await importedBatch();
  CM.ImportService.setApproval(batch.id, batch.questions[0].id, true);
  CM.ImportService.commitApproved(batch.id);
  assert.throws(() => CM.ImportService.discardBatch(batch.id), /منتقل/);
  assert.equal(CM.ImportService.listBatches().length, 1);
});

test('an unreviewed batch can be discarded', async () => {
  const { batch } = await importedBatch();
  CM.ImportService.discardBatch(batch.id);
  assert.equal(CM.ImportService.listBatches().length, 0);
  assert.equal(CM.Service.listQuestions({}).length, 0);
});

// --------------------------------------------------- bank / snapshot integrity
test('editing the bank question never rewrites a published exam snapshot', async () => {
  const { batch } = await importedBatch();
  CM.ImportService.setApproval(batch.id, batch.questions[0].id, true);
  CM.ImportService.commitApproved(batch.id);
  const bankQuestion = CM.Service.listQuestions({})[0];

  const exam = CM.Service.saveExam({
    title: 'آزمون ریاضی',
    subject: 'ریاضی',
    grade: 'ششم',
    type: 'graded',
    questions: [CM.schema.snapshotFromBankQuestion(bankQuestion, 1)]
  });
  CM.Service.setExamStatus(exam.id, 'published');

  CM.Service.saveQuestion(Object.assign({}, bankQuestion, { text: 'متن ویرایش‌شده در بانک' }), bankQuestion.id);

  const published = CM.Service.getExam(exam.id);
  assert.equal(published.questions[0].text, 'حساب ۲+۲ چند است؟'.replace('حساب', 'حاصل'));
  assert.equal(published.questions[0].correct, 1);
});

test('import batches survive a backup export and validation round trip', async () => {
  const { batch } = await importedBatch();
  CM.ImportService.setApproval(batch.id, batch.questions[0].id, true);
  const payload = CM.Service.exportBackup();
  assert.equal(payload.counts.imports, 1);
  const checked = CM.Service.validateBackupPayload(payload);
  assert.equal(checked.ok, true, checked.errors.join(' / '));
  const restored = checked.state.imports[0];
  assert.equal(restored.id, batch.id);
  assert.equal(restored.questions.length, 2);
  assert.equal(restored.questions[0].approved, true);
  assert.equal(restored.questions[0].provenance, 'explicit');
  assert.equal(restored.questions[0].assets.length, 1);
  assert.ok(restored.questions[0].assets[0].dataUrl.startsWith('data:image/png'));
});

test('a state document written before CMQ gains an empty imports collection', () => {
  const migrated = CM.migrations.migrateState({
    schemaVersion: '1.0.0',
    workspaces: [CM.schema.createWorkspace({})],
    activeWorkspaceId: 'ws_default',
    classes: [],
    students: [],
    questions: [],
    exams: [],
    assignments: [],
    attempts: [],
    submissions: [],
    games: []
  });
  assert.equal(migrated.changed, true);
  assert.equal(migrated.state.schemaVersion, CM.schema.SCHEMA_VERSION);
  assert.ok(Array.isArray(migrated.state.imports));
  assert.equal(migrated.state.imports.length, 0);
  assert.equal(migrated.state.questions.length, 0);
});

/*
 * The reviewed draft -> server payload mapping.
 *
 * Server mode sends the same questions the offline bank stores, so this mapping
 * is the boundary between the two: a field that is dropped here silently stops
 * reaching the server, and the provenance/confidence block only survives if
 * every source fact is carried over. The server re-validates the block and
 * stamps the import moment itself, so the client must not send those.
 */
test('the server payload mapping carries every package fact into the import payload', () => {
  const draft = {
    cmqId: 'q-12',
    type: 'mcq',
    text: 'نیروی وارد بر جسم برابر است با',
    subject: 'ریاضی',
    chapter: 'فصل اول',
    topic: 'نیرو',
    difficulty: 'آسان',
    points: 2,
    scoreState: 'pdf',
    explanation: 'توضیح',
    options: ['جرم × شتاب', 'جرم ÷ شتاب', 'شتاب ÷ جرم'],
    correct: 1,
    formulas: ['F = m a'],
    provenance: 'inferred',
    originalType: 'single_choice',
    page: 4,
    confidence: { overall: 0.91, text: 0.9, options: 0.8, answer: 0.7, score: 0.9, image: null },
    assets: [
      { path: 'img/a.png', mime: 'image/png', size: 120, dataUrl: 'data:image/png;base64,AAA' },
      { path: 'img/b.png', mime: 'image/png', size: 99 }
    ]
  };
  const report = {
    packageHash: 'b'.repeat(64),
    manifest: {
      source: { fileName: 'physics-final.pdf', grade: 'ششم' },
      extraction: { provider: 'gemini', model: 'gemini-2.0', promptVersion: '3' }
    }
  };

  const payload = CM.CMQ.toServerPayload(draft, report);

  // The academic question itself.
  assert.equal(payload.type, 'mcq');
  assert.equal(payload.text, draft.text);
  assert.equal(payload.subject, 'ریاضی');
  assert.equal(payload.grade, 'ششم', 'the grade comes from the package manifest');
  assert.equal(payload.points, 2);
  assert.equal(payload.scoreState, 'pdf', 'a PDF score stays locked');
  assert.equal(payload.correct, 1);
  assert.deepEqual(payload.options, draft.options);
  assert.deepEqual(payload.formulas, ['F = m a']);
  assert.deepEqual(payload.tags, ['CMQ']);

  // Only a bounded inline image travels; one without a data URL is dropped.
  assert.equal(payload.assets.length, 1);
  assert.equal(payload.assets[0].path, 'img/a.png');

  // The provenance block.
  assert.equal(payload.cmq.packageHash, report.packageHash);
  assert.equal(payload.cmq.sourceFile, 'physics-final.pdf');
  assert.equal(payload.cmq.questionId, 'q-12', 'the question keeps its id inside the package');
  assert.equal(payload.cmq.originalType, 'single_choice');
  assert.equal(payload.cmq.page, 4);
  assert.equal(payload.cmq.provenance, 'inferred');
  assert.deepEqual(payload.cmq.extraction, report.manifest.extraction);
  assert.equal(payload.cmq.confidence.answer, 0.7);
  assert.equal(payload.cmq.importedAt, undefined, 'the client never sends the import moment');
  assert.equal(payload.cmq.importBatchId, undefined, 'the server mints the batch id');
});

test('the server payload mapping drops a grade the schema does not know', () => {
  const payload = CM.CMQ.toServerPayload(
    { cmqId: 'q-1', type: 'tf', text: 'آسمان آبی است', correct: true, points: 1 },
    { manifest: { source: { grade: 'سیزدهم' } } }
  );
  assert.equal(payload.grade, '');
  assert.equal(payload.cmq.packageHash, null, 'a package without a hash sends none');
  assert.equal(payload.cmq.sourceFile, '', 'a manifest without a file name sends none');
  assert.equal(payload.cmq.provenance, 'unknown', 'a draft without a state is not given one');
});

test('the confirmation signing key is server-only and never referenced by the frontend', () => {
  const root = path.resolve(__dirname, '..');
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|mjs|html|css|json)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(root, 'src'));
  assert.ok(files.length > 50, 'the frontend source tree was actually scanned');
  const offenders = files.filter((file) =>
    /CMQ_CONFIRMATION_HMAC_KEY|cmqConfirmationKey|cmq-confirmation-v1/.test(fs.readFileSync(file, 'utf8'))
  );
  assert.deepEqual(offenders, [], 'the signing key stays on the server and never enters a browser bundle');
});
