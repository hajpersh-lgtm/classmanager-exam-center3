'use strict';
/*
 * The fully automatic CMQ Xdars mode, end to end at the core level: the seven
 * allowed types pass the gate, short answers and essays are refused by the same
 * gate the approval button and the import call use, and turning the mode off
 * keeps the previous behaviour for manual grading.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

function manifest(overrides) {
  return Object.assign({
    format: 'classmanager-cmq',
    schemaVersion: '1.1.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'olum.pdf', pageCount: 6, subject: 'علوم', grade: 'ششم', language: 'fa' },
    questionCount: 8,
    assetCount: 0
  }, overrides || {});
}

function baseQuestion(id, number, type, text, answer) {
  return {
    id: id,
    number: String(number),
    type: type,
    text: text,
    options: [],
    answer: answer || { value: null, provenance: 'explicit' },
    score: 1,
    subject: 'علوم',
    chapter: 'فصل اول',
    difficulty: 'medium',
    page: 1,
    assets: [],
    confidence: { overall: 0.95, text: 0.95, answer: 0.95, score: 0.95 },
    warnings: []
  };
}

const OPTIONS = [{ id: 'a', text: 'الف' }, { id: 'b', text: 'ب' }, { id: 'c', text: 'ج' }, { id: 'd', text: 'د' }];

function sevenTypes() {
  return [
    baseQuestion('a-1', 1, 'single_choice', 'تک‌گزینه‌ای', { value: 'a', provenance: 'explicit' }),
    baseQuestion('a-2', 2, 'multiple_select', 'چندگزینه‌ای', { value: ['a', 'c'], provenance: 'explicit' }),
    baseQuestion('a-3', 3, 'true_false', 'درست یا نادرست', { value: true, provenance: 'explicit' }),
    Object.assign(baseQuestion('a-7', 7, 'true_false_group', 'عبارت‌های زیر را درست یا نادرست مشخص کنید.', { value: [true, false, true, false], provenance: 'explicit' }), { statements: ['زمین یک سیاره است.', 'خورشید یک سیاره است.', 'ماه به دور زمین می‌چرخد.', 'آب از اکسیژن و هیدروژن تشکیل شده است.'] }),
    baseQuestion('a-4', 4, 'fill_blank', 'پایتخت فرانسه ...... است.', { value: 'پاریس', provenance: 'explicit' }),
    baseQuestion('a-5', 5, 'matching', 'موارد را وصل کنید.', { value: [{ left: 'آب', right: 'H2O' }, { left: 'نمک', right: 'NaCl' }], provenance: 'explicit' }),
    baseQuestion('a-6', 6, 'numeric', 'حاصل ۶×۷ چند است؟', { value: 42, provenance: 'explicit' })
  ].map((question) => Object.assign(question, { options: question.type === 'single_choice' || question.type === 'multiple_select' ? OPTIONS : [] }));
}

function manualTypes() {
  return [
    baseQuestion('m-1', 1, 'short_answer', 'مادهٔ وراثتی چیست؟', { value: ['DNA'], provenance: 'explicit' }),
    baseQuestion('m-2', 2, 'essay', 'دلیل گرم شدن زمین را توضیح دهید.', { value: null, provenance: 'unknown' })
  ];
}

function buildPackage(questions, overrides) {
  const manifestJson = JSON.stringify(manifest(Object.assign({ questionCount: questions.length }, overrides || {})));
  const questionsJson = JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.1.0', questions: questions });
  return buildZip([entry('manifest.json', manifestJson), entry('questions.json', questionsJson)]);
}

async function validate(questions, overrides) {
  const result = await CM.CMQ.validatePackage(buildPackage(questions, overrides));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  return result;
}

test('the seven auto-gradable types pass the automatic gate', async () => {
  setup();
  const result = await validate(sevenTypes());
  assert.equal(result.questions.length, 7);
  assert.deepEqual(CM.CMQ.autoGradeConversionIssues(result.questions), []);
  result.questions.forEach((draft) => assert.equal(CM.CMQ.isAutoGradableDraft(draft), true, draft.type));
});

test('choice structures reject weak single-choice and multi-select questions', async () => {
  setup();
  const twoOption = baseQuestion('bad-mcq', 20, 'single_choice', 'پرسش تک‌پاسخی', { value: 'a', provenance: 'explicit' });
  twoOption.options = OPTIONS.slice(0, 2);
  const twoResult = await validate([twoOption]);
  assert.equal(twoResult.questions[0].status, 'invalid');

  const oneCorrect = baseQuestion('bad-multi-one', 21, 'multiple_select', 'پرسش چندپاسخی', { value: ['a'], provenance: 'explicit' });
  oneCorrect.options = OPTIONS;
  const oneResult = await validate([oneCorrect]);
  assert.equal(oneResult.questions[0].status, 'invalid');

  const noDistractor = baseQuestion('bad-multi-all', 22, 'multiple_select', 'پرسش چندپاسخی', { value: ['a', 'b', 'c', 'd'], provenance: 'explicit' });
  noDistractor.options = OPTIONS;
  const allResult = await validate([noDistractor]);
  assert.equal(allResult.questions[0].status, 'invalid');

  const metaMulti = baseQuestion('bad-meta-multi', 23, 'multiple_select', 'چند مورد را انتخاب کنید.', { value: ['a', 'e'], provenance: 'explicit' });
  metaMulti.options = OPTIONS.concat([{ id: 'e', text: 'همه‌ی موارد' }]);
  const metaResult = await validate([metaMulti]);
  assert.equal(metaResult.questions[0].status, 'invalid', 'a meta-option can not be a correct key in multiple-select');

  const bothMeta = baseQuestion('bad-both-meta', 24, 'single_choice', 'یک گزینه را انتخاب کنید.', { value: 'c', provenance: 'explicit' });
  bothMeta.options = [
    { id: 'a', text: 'همه موارد' },
    { id: 'b', text: 'هیچ‌کدام' },
    { id: 'c', text: 'الف' },
    { id: 'd', text: 'ب' }
  ];
  const bothMetaResult = await validate([bothMeta]);
  assert.equal(bothMetaResult.questions[0].status, 'invalid', 'all-of-above and none-of-above can not coexist');
});

test('a short answer is refused by the automatic gate (requirement 7)', async () => {
  setup();
  const result = await validate(manualTypes());
  const short = result.questions.find((draft) => draft.type === 'short');
  assert.ok(short, 'the short answer survives parsing so the teacher can still see it');
  assert.equal(CM.CMQ.isAutoGradableDraft(short), false);
  const issues = CM.CMQ.autoGradeConversionIssues([short]);
  assert.ok(issues.some((item) => item.code === 'AUTO_GRADE_TYPE_REQUIRED'));
  assert.equal(CM.CMQ.autoGradeBlockReason(short), CM.CMQ.AUTO_GRADE_BLOCK_MESSAGE);
});

test('an essay is refused by the automatic gate (requirement 8)', async () => {
  setup();
  const result = await validate(manualTypes());
  const essay = result.questions.find((draft) => draft.type === 'essay');
  assert.ok(essay);
  assert.equal(CM.CMQ.isAutoGradableDraft(essay), false);
  assert.ok(CM.CMQ.autoGradeConversionIssues([essay]).some((item) => item.code === 'AUTO_GRADE_TYPE_REQUIRED'));
});

test('an empty or unknown answer never passes the automatic gate (requirement 10)', async () => {
  setup();
  const questions = sevenTypes();
  questions[0] = baseQuestion('a-1', 1, 'single_choice', 'تک‌گزینه‌ای بدون کلید', { value: null, provenance: 'unknown' });
  questions[0].options = OPTIONS;
  const result = await validate(questions);
  const draft = result.questions[0];
  assert.equal(draft.status, 'invalid');
  const codes = CM.CMQ.autoGradeConversionIssues([draft]).map((item) => item.code);
  assert.ok(codes.includes('AUTO_GRADE_PROVENANCE_REQUIRED'), codes.join(','));
});

test('a batch opened in the automatic mode refuses short and essay approval (requirement 17)', async () => {
  setup();
  const result = await validate(manualTypes());
  const batch = CM.ImportService.createBatch(result, { fileName: 'manual.cmq.zip', size: 1024, autoGradeOnly: true });
  assert.equal(batch.autoGradeOnly, true);
  batch.questions.forEach((draft) => {
    assert.throws(
      () => CM.ImportService.setApproval(batch.id, draft.id, true),
      (error) => error.code === 'NOT_AUTO_GRADABLE' && error.message.indexOf(CM.CMQ.AUTO_GRADE_BLOCK_MESSAGE) >= 0,
      draft.type + ' must not be approvable in the automatic mode'
    );
  });
});

test('a batch opened in the automatic mode approves and imports the seven types', async () => {
  setup();
  const result = await validate(sevenTypes());
  const batch = CM.ImportService.createBatch(result, { fileName: 'auto.cmq.zip', size: 1024, autoGradeOnly: true });
  batch.questions.forEach((draft) => CM.ImportService.setApproval(batch.id, draft.id, true));
  const commit = CM.ImportService.commitApproved(batch.id);
  assert.equal(commit.errors.length, 0, JSON.stringify(commit.errors));
  assert.equal(commit.created, 7);
  const bank = CM.Service.listQuestions({});
  assert.deepEqual(bank.map((question) => question.type).sort(), ['fill', 'matching', 'mcq', 'multi', 'numeric', 'tf', 'tf_group']);
});

test('the import door refuses a non-gradable draft that slipped past approval', async () => {
  setup();
  const result = await validate(sevenTypes());
  const batch = CM.ImportService.createBatch(result, { fileName: 'auto.cmq.zip', size: 1024, autoGradeOnly: true });
  batch.questions.forEach((draft) => CM.ImportService.setApproval(batch.id, draft.id, true));
  // Simulate a draft that was approved and then changed by another path: the
  // import must re-check the type instead of trusting the approval flag.
  CM.store.update((state) => {
    const stored = state.imports.find((row) => row.id === batch.id);
    stored.questions[0].type = 'short';
    stored.questions[0].acceptedAnswers = ['DNA'];
  });
  assert.throws(
    () => CM.ImportService.commitApproved(batch.id),
    (error) => error.code === 'NOT_AUTO_GRADABLE'
  );
  assert.equal(CM.Service.listQuestions({}).length, 0, 'nothing reached the bank');
});

test('the offline import door refuses a draft whose answer provenance was lost after approval', async () => {
  setup();
  const result = await validate(sevenTypes());
  const batch = CM.ImportService.createBatch(result, { fileName: 'auto.cmq.zip', size: 1024, autoGradeOnly: true });
  batch.questions.forEach((draft) => CM.ImportService.setApproval(batch.id, draft.id, true));
  // A stored draft whose answer origin is no longer traceable — a tampered
  // record, a package edited after approval — is refused at the bank door by
  // the same rule the approval button applies.
  CM.store.update((state) => {
    const stored = state.imports.find((row) => row.id === batch.id);
    stored.questions[0].provenance = 'unknown';
  });
  assert.throws(
    () => CM.ImportService.commitApproved(batch.id),
    (error) => error.code === 'NOT_AUTO_GRADABLE' && error.message.indexOf('منشأ پاسخ') >= 0
  );
  assert.equal(CM.Service.listQuestions({}).length, 0, 'nothing reached the bank');
});

test('the offline workspace treats the teacher’s own edit as the answer confirmation', async () => {
  setup();
  const result = await validate(sevenTypes());
  const batch = CM.ImportService.createBatch(result, { fileName: 'auto.cmq.zip', size: 1024, autoGradeOnly: true });
  const first = batch.questions[0];
  // Offline there is no server to record a confirmation against, so the teacher
  // rewriting the key in their own workspace is the explicit local confirmation.
  const edited = CM.ImportService.updateDraftQuestion(batch.id, first.id, { correct: 2 });
  assert.equal(edited.provenance, 'teacher_confirmed');
  assert.equal(edited.answerConfirmed, true, 'the local edit confirms the key it wrote');
  assert.equal(CM.CMQ.isAutoGradableDraft(edited), true, 'the confirmed key stays auto-gradable');
  // Without that confirmation the same rewritten key is only a claim — exactly
  // what the server refuses in the automatic mode.
  assert.equal(
    CM.CMQ.isAutoGradableDraft(Object.assign({}, edited, { answerConfirmed: false })),
    false,
    'an unconfirmed rewritten key is not traceable'
  );
});

test('the answer provenance gate accepts exactly the traceable origins', () => {
  assert.equal(CM.CMQ.hasTraceableAnswerProvenance({ provenance: 'explicit' }), true);
  assert.equal(CM.CMQ.hasTraceableAnswerProvenance({ provenance: 'inferred' }), true);
  assert.equal(
    CM.CMQ.hasTraceableAnswerProvenance({ provenance: 'teacher_confirmed', edited: true, answerConfirmed: true }),
    true,
    'a key the teacher rewrote counts once the key itself is confirmed'
  );
  assert.equal(
    CM.CMQ.hasTraceableAnswerProvenance({ provenance: 'teacher_confirmed', edited: true }),
    false,
    'a teacher edit is a claim until the answer is confirmed'
  );
  assert.equal(
    CM.CMQ.hasTraceableAnswerProvenance({ provenance: 'teacher_confirmed' }),
    false,
    'a package claim is not a teacher edit'
  );
  assert.equal(CM.CMQ.hasTraceableAnswerProvenance({ provenance: 'unknown' }), false);
  assert.equal(CM.CMQ.hasTraceableAnswerProvenance({}), false, 'a missing origin is unknown');
  assert.equal(CM.CMQ.hasTraceableAnswerProvenance(null), false);
});

test('the ordinary mode still keeps and approves essays and short answers (requirements 11 to 13)', async () => {
  setup();
  const result = await validate(manualTypes());
  const batch = CM.ImportService.createBatch(result, { fileName: 'manual.cmq.zip', size: 1024, autoGradeOnly: false });
  assert.equal(batch.autoGradeOnly, false);
  batch.questions.forEach((draft) => CM.ImportService.setApproval(batch.id, draft.id, true));
  const commit = CM.ImportService.commitApproved(batch.id);
  assert.equal(commit.created, 2, JSON.stringify(commit.errors));
  const bank = CM.Service.listQuestions({});
  assert.deepEqual(bank.map((question) => question.type).sort(), ['essay', 'short']);
});

test('the package grade and subject survive into every imported question', async () => {
  setup();
  const result = await validate(sevenTypes());
  const batch = CM.ImportService.createBatch(result, { fileName: 'auto.cmq.zip', size: 1024, autoGradeOnly: true });
  batch.questions.forEach((draft) => {
    assert.equal(draft.grade, 'ششم');
    assert.equal(draft.subject, 'علوم');
    assert.ok(draft.points > 0);
    assert.ok(draft.difficulty);
    assert.ok(draft.chapter);
    CM.ImportService.setApproval(batch.id, draft.id, true);
  });
  CM.ImportService.commitApproved(batch.id);
  CM.Service.listQuestions({}).forEach((question) => {
    assert.equal(question.grade, 'ششم');
    assert.equal(question.subject, 'علوم');
  });
});

test('the grade-six subject list comes from the shared taxonomy', () => {
  const names = CM.taxonomy.subjectsForGrade('ششم');
  ['ریاضی', 'فارسی', 'علوم', 'مطالعات اجتماعی', 'هدیه‌های آسمان', 'تفکر و پژوهش'].forEach((subject) => {
    assert.ok(names.indexOf(subject) >= 0, subject + ' must be offered for ششم');
  });
  assert.deepEqual(CM.taxonomy.subjectsForGrade(''), []);
});

test('the first class records the workspace default grade once', () => {
  setup();
  const first = CM.Service.createClass({ name: 'ششم الف', grade: 'ششم' });
  assert.equal(CM.Service.getWorkspace().settings.defaultGrade, 'ششم');
  CM.Service.createClass({ name: 'هفتم الف', grade: 'هفتم' });
  assert.equal(CM.Service.getWorkspace().settings.defaultGrade, 'ششم', 'a later class never overwrites the recorded default');
  const classes = CM.Service.listClasses();
  assert.equal(CM.teacherDefaults.defaultGrade({ classes: classes, activeClassId: first.id }), 'ششم');
  const seventh = classes.find((row) => row.grade === 'هفتم');
  assert.equal(CM.teacherDefaults.defaultGrade({ classes: classes, activeClassId: seventh.id }), 'هفتم', 'the selected class wins over the workspace default');
});
