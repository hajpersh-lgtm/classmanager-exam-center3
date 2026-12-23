'use strict';
/*
 * 1.3.0 regression suite: all nine question types through creation, exam
 * snapshots, the student runner, automatic/manual grading, reports, answer
 * release and backup/restore.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, now } = require('./support/harness');

function createAllTypesExam(options) {
  const opts = options || {};
  const classroom = CM.Service.createClass({ name: 'هشتم الف', grade: 'هشتم' });
  const student = CM.Service.createStudent({ firstName: 'مریم', lastName: 'کریمی', classIds: [classroom.id] });

  const bank = {
    mcq: CM.Service.saveQuestion({
      text: 'پایتخت ایران کجاست؟',
      type: 'mcq',
      subject: 'مطالعات اجتماعی',
      grade: 'هشتم',
      options: ['تهران', 'شیراز', 'تبریز'],
      correct: 0
    }),
    multi: CM.Service.saveQuestion({
      text: 'کدام موارد از سیارات منظومه شمسی هستند؟',
      type: 'multi',
      subject: 'علوم',
      grade: 'هشتم',
      options: ['زمین', 'خورشید', 'مریخ', 'ماه'],
      correctIndexes: [0, 2]
    }),
    tf: CM.Service.saveQuestion({
      text: 'آب در دمای ۱۰۰ درجه می‌جوشد.',
      type: 'tf',
      subject: 'علوم',
      grade: 'هشتم',
      correct: true
    }),
    tf_group: CM.Service.saveQuestion({
      text: 'عبارت‌های زیر را درست یا نادرست مشخص کنید.',
      type: 'tf_group',
      subject: 'علوم',
      grade: 'هشتم',
      statements: ['زمین یک سیاره است.', 'خورشید یک سیاره است.', 'ماه به دور زمین می‌چرخد.', 'آب از اکسیژن و هیدروژن تشکیل شده است.'],
      correctValues: [true, false, true, true]
    }),
    essay: CM.Service.saveQuestion({
      text: 'چرخه آب را توضیح دهید.',
      type: 'essay',
      subject: 'علوم',
      grade: 'هشتم'
    }),
    fill: CM.Service.saveQuestion({
      text: 'پایتخت فرانسه ...... است.',
      type: 'fill',
      subject: 'زبان',
      grade: 'هشتم',
      acceptedAnswers: ['پاریس', 'Paris']
    }),
    matching: CM.Service.saveQuestion({
      text: 'هر ماده را به فرمول آن وصل کنید.',
      type: 'matching',
      subject: 'علوم',
      grade: 'هشتم',
      pairs: [
        { left: 'آب', right: 'H2O' },
        { left: 'نمک', right: 'NaCl' },
        { left: 'اکسیژن', right: 'O2' }
      ],
      shuffleRight: true
    }),
    numeric: CM.Service.saveQuestion({
      text: 'مقدار تقریبی π چند است؟',
      type: 'numeric',
      subject: 'ریاضی',
      grade: 'هشتم',
      numericAnswer: 3.14,
      tolerance: 0.01
    }),
    short: CM.Service.saveQuestion({
      text: 'ماده وراثتی اصلی چیست؟',
      type: 'short',
      subject: 'علوم',
      grade: 'هشتم',
      acceptedAnswers: ['DNA']
    })
  };

  const questions = Object.keys(bank).map((key) => CM.schema.snapshotFromBankQuestion(bank[key], 1));
  const exam = CM.Service.saveExam({
    title: 'آزمون جامع هشت نوع سؤال',
    subject: 'علوم',
    grade: 'هشتم',
    type: opts.examType || 'graded',
    duration: 60,
    status: 'draft',
    questions: questions
  });
  CM.Service.setExamStatus(exam.id, 'published');
  const savedExam = CM.Service.getExam(exam.id);
  const assignment = CM.Service.createAssignment({
    examId: exam.id,
    classId: classroom.id,
    type: 'graded',
    startsAt: now(-60000),
    dueAt: null,
    active: true
  });
  const byType = {};
  savedExam.questions.forEach((q) => {
    byType[q.type] = q;
  });
  return { classroom, student, bank, exam: savedExam, assignment, byType };
}

function answerAllTypes(scenario, attempt) {
  const { byType, student } = scenario;
  CM.Service.saveAttemptAnswer(attempt.id, byType.mcq.id, 0, student.id);
  CM.Service.saveAttemptAnswer(attempt.id, byType.multi.id, [0, 2], student.id);
  CM.Service.saveAttemptAnswer(attempt.id, byType.tf.id, true, student.id);
  CM.Service.saveAttemptAnswer(attempt.id, byType.tf_group.id, [true, false, true, true], student.id);
  CM.Service.saveAttemptAnswer(attempt.id, byType.essay.id, 'خورشید آب را گرم می‌کند و بخار بالا می‌رود.', student.id);
  CM.Service.saveAttemptAnswer(attempt.id, byType.fill.id, 'پاریس', student.id);
  const map = {};
  byType.matching.pairs.forEach((pair) => {
    // The answer is the right column's own id; the pair id only keys the row.
    map[pair.id] = pair.rightId;
  });
  CM.Service.saveAttemptAnswer(attempt.id, byType.matching.id, map, student.id);
  CM.Service.saveAttemptAnswer(attempt.id, byType.numeric.id, '۳٫۱۴', student.id);
  CM.Service.saveAttemptAnswer(attempt.id, byType.short.id, 'dna', student.id);
  return map;
}

// -------------------------------------------------------------- grading units
test('multiple-select grading is all-or-nothing and order independent', () => {
  const q = { type: 'multi', points: 2, options: ['a', 'b', 'c', 'd'], correctIndexes: [0, 2] };
  assert.equal(CM.grading.gradeAnswer(q, [0, 2], {}).earned, 2);
  assert.equal(CM.grading.gradeAnswer(q, [2, 0], {}).earned, 2);
  assert.equal(CM.grading.gradeAnswer(q, [0], {}).earned, 0);
  assert.equal(CM.grading.gradeAnswer(q, [0, 2, 1], {}).earned, 0);
  assert.equal(CM.grading.gradeAnswer(q, [1, 3], {}).earned, 0);
  assert.equal(CM.grading.gradeAnswer(q, [], {}).earned, 0);
  assert.equal(CM.grading.gradeAnswer(q, [0, 2], {}).isCorrect, true);
});

test('grouped true/false grading awards proportional credit per statement', () => {
  const q = {
    type: 'tf_group',
    points: 4,
    statements: ['عبارت اول', 'عبارت دوم', 'عبارت سوم', 'عبارت چهارم'],
    correctValues: [true, false, true, false]
  };
  const full = CM.grading.gradeAnswer(q, [true, false, true, false], {});
  assert.equal(full.auto, true);
  assert.equal(full.isCorrect, true);
  assert.equal(full.earned, 4);

  const partial = CM.grading.gradeAnswer(q, [true, true, true, null], {});
  assert.equal(partial.auto, true);
  assert.equal(partial.isCorrect, false);
  assert.equal(partial.earned, 2);

  const wrong = CM.grading.gradeAnswer(q, [false, true, false, true], {});
  assert.equal(wrong.earned, 0);

  const malformed = CM.grading.gradeAnswer(Object.assign({}, q, { correctValues: [true] }), [true], {});
  assert.equal(malformed.auto, false);
  assert.equal(malformed.requiresManual, true);
});

test('matching grading awards proportional credit per correct pair and never exceeds the maximum', () => {
  const q = {
    type: 'matching',
    points: 3,
    pairs: [
      { id: 'p1', left: 'a', right: 'x' },
      { id: 'p2', left: 'b', right: 'y' },
      { id: 'p3', left: 'c', right: 'z' }
    ]
  };
  const full = CM.grading.gradeAnswer(q, { p1: 'p1', p2: 'p2', p3: 'p3' }, {});
  assert.equal(full.earned, 3);
  assert.equal(full.isCorrect, true);

  const partial = CM.grading.gradeAnswer(q, { p1: 'p1', p2: 'p3' }, {});
  assert.equal(partial.earned, 1);
  assert.equal(partial.isCorrect, false);

  const wrong = CM.grading.gradeAnswer(q, { p1: 'p2', p2: 'p3', p3: 'p1' }, {});
  assert.equal(wrong.earned, 0);

  const capped = CM.grading.gradeAnswer(q, { p1: 'p1', p2: 'p2', p3: 'p3' }, {});
  assert.ok(capped.earned <= q.points);
});

test('numeric grading accepts Persian digits, decimal separators and tolerance', () => {
  const q = { type: 'numeric', points: 2, numericAnswer: 3.14, tolerance: 0.01 };
  assert.equal(CM.grading.gradeAnswer(q, '۳٫۱۴', {}).earned, 2);
  assert.equal(CM.grading.gradeAnswer(q, '3.14', {}).earned, 2);
  assert.equal(CM.grading.gradeAnswer(q, ' 3,14 ', {}).earned, 2);
  assert.equal(CM.grading.gradeAnswer(q, '3.15', {}).earned, 2);
  assert.equal(CM.grading.gradeAnswer(q, '3.16', {}).earned, 0);
  assert.equal(CM.grading.gradeAnswer(q, 'abc', {}).earned, 0);
  assert.equal(CM.grading.gradeAnswer({ type: 'numeric', points: 1, numericAnswer: 1000, tolerance: 0 }, '۱٬۰۰۰', {}).earned, 1);
});

test('short and fill answers respect accepted answers, normalization and case sensitivity', () => {
  assert.equal(CM.grading.gradeAnswer({ type: 'short', points: 1, acceptedAnswers: ['DNA'] }, 'dna', {}).earned, 1);
  assert.equal(CM.grading.gradeAnswer({ type: 'short', points: 1, acceptedAnswers: ['DNA'], caseSensitive: true }, 'dna', {}).earned, 0);
  assert.equal(CM.grading.gradeAnswer({ type: 'fill', points: 1, acceptedAnswers: ['پاریس', 'Paris'] }, '  پاریس ', {}).earned, 1);
  assert.equal(CM.grading.gradeAnswer({ type: 'fill', points: 1, acceptedAnswers: ['۱۲'] }, '12', {}).earned, 1);
});

test('an essay is never auto-awarded, even with a full answer', () => {
  const result = CM.grading.gradeAnswer({ type: 'essay', points: 5 }, 'پاسخ کامل و طولانی', {});
  assert.equal(result.auto, false);
  assert.equal(result.requiresManual, true);
  assert.equal(result.earned, 0);
  assert.equal(result.isCorrect, null);
});

// ------------------------------------------------------- end-to-end workflow
test('all nine types render into the student snapshot without answer keys', () => {
  setup();
  const s = createAllTypesExam();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  const snapshot = started.attempt.examSnapshot;
  const types = snapshot.questions.map((q) => q.type).sort();
  assert.deepEqual(types, ['essay', 'fill', 'matching', 'mcq', 'multi', 'numeric', 'short', 'tf', 'tf_group']);

  const raw = JSON.stringify(snapshot);
  assert.ok(raw.indexOf('correctIndexes') < 0, 'multiple-select key must not reach the student');
  assert.ok(raw.indexOf('correctValues') < 0, 'grouped true/false key must not reach the student');
  assert.ok(raw.indexOf('numericAnswer') < 0, 'numeric key must not reach the student');
  assert.ok(raw.indexOf('acceptedAnswers') < 0, 'accepted answers must not reach the student');
  assert.ok(raw.indexOf('explanation') < 0, 'explanation must not reach the student');

  const multi = snapshot.questions.find((q) => q.type === 'multi');
  assert.equal(multi.options.length, 4);
  const grouped = snapshot.questions.find((q) => q.type === 'tf_group');
  assert.equal(grouped.statements.length, 4);
  assert.equal(Object.prototype.hasOwnProperty.call(grouped, 'correctValues'), false);
  const matching = snapshot.questions.find((q) => q.type === 'matching');
  assert.equal(matching.pairs.length, 3);
  assert.equal(matching.rightOptions.length, 3);
});

test('student answers persist, resume unchanged and grade across all types', () => {
  setup();
  const s = createAllTypesExam();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  const map = answerAllTypes(s, started.attempt);

  const resumed = CM.Service.getAttempt(started.attempt.id, s.student.id);
  assert.equal(resumed.attempt.answers[s.byType.multi.id].join(','), '0,2');
  assert.deepEqual(resumed.attempt.answers[s.byType.tf_group.id], [true, false, true, true]);
  const firstPair = s.byType.matching.pairs[0];
  assert.equal(resumed.attempt.answers[s.byType.matching.id][firstPair.id], firstPair.rightId);
  assert.notEqual(firstPair.rightId, firstPair.id, 'the answer is the right-column id, never the pair id');
  assert.equal(resumed.attempt.answers[s.byType.numeric.id], '۳٫۱۴');
  // The shuffled right-column order is stable across resumes.
  const firstOrder = resumed.attempt.examSnapshot.questions.find((q) => q.type === 'matching').rightOptions.map((x) => x.id);
  const again = CM.Service.getAttempt(started.attempt.id, s.student.id);
  const secondOrder = again.attempt.examSnapshot.questions.find((q) => q.type === 'matching').rightOptions.map((x) => x.id);
  assert.deepEqual(firstOrder, secondOrder);
  assert.equal(Object.keys(map).length, 3);

  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  const submission = CM.Service.getSubmission(submitted.submission.id);
  assert.equal(submission.answers.length, 9);
  assert.equal(submission.earned, 8);
  assert.equal(submission.total, 9);
  assert.equal(submission.manualPending, true);
  assert.equal(submission.status, 'pending_manual');
  const matchingAnswer = submission.answers.find((a) => a.type === 'matching');
  assert.equal(Object.keys(matchingAnswer.answer).length, 3);
});

test('manual essay grading finalizes exactly once and totals stay within the maximum', () => {
  setup();
  const s = createAllTypesExam();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  answerAllTypes(s, started.attempt);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  const essayIndex = submitted.submission.answers.findIndex((a) => a.type === 'essay');
  const saved = CM.Service.gradeSubmission(submitted.submission.id, { scores: { [essayIndex]: 1 }, feedback: 'خوب' });
  assert.equal(saved.status, 'pending_manual');
  assert.equal(saved.manualPending, true);
  assert.equal(CM.Service.getStudentResults(s.student.id)[0].released, false);

  const final = CM.Service.gradeSubmission(submitted.submission.id, { scores: { [essayIndex]: 1 }, finalize: true });
  assert.equal(final.status, 'graded');
  assert.equal(final.manualPending, false);
  assert.equal(final.earned, 9);
  assert.equal(final.total, 9);
  assert.ok(final.earned <= final.total);
});

test('answer keys and explanations stay hidden until the teacher releases the result', () => {
  setup();
  const s = createAllTypesExam();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  answerAllTypes(s, started.attempt);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  const locked = CM.Service.getStudentSubmissionDetail(submitted.submission.id, s.student.id);
  assert.equal(locked.locked, true);
  assert.equal(CM.Service.getStudentResults(s.student.id)[0].earned, null);

  const essayIndex = submitted.submission.answers.findIndex((a) => a.type === 'essay');
  CM.Service.gradeSubmission(submitted.submission.id, { scores: { [essayIndex]: 1 }, finalize: true });
  const open = CM.Service.getStudentSubmissionDetail(submitted.submission.id, s.student.id);
  assert.equal(open.locked, false);
  const multi = open.answers.find((a) => a.type === 'multi');
  assert.match(multi.correctAnswer, /زمین/);
  const grouped = open.answers.find((a) => a.type === 'tf_group');
  assert.match(grouped.correctAnswer, /ماه به دور زمین/);
  const matching = open.answers.find((a) => a.type === 'matching');
  assert.match(matching.answer, /آب/);
  assert.match(matching.correctAnswer, /H2O/);
});

test('published exam snapshots and historical reports ignore later bank edits', () => {
  setup();
  const s = createAllTypesExam();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  answerAllTypes(s, started.attempt);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  const essayIndex = submitted.submission.answers.findIndex((a) => a.type === 'essay');
  CM.Service.gradeSubmission(submitted.submission.id, { scores: { [essayIndex]: 1 }, finalize: true });

  const before = CM.Service.getExam(s.exam.id);
  const beforeMulti = before.questions.find((q) => q.type === 'multi');
  const beforeMatching = before.questions.find((q) => q.type === 'matching');

  CM.Service.saveQuestion({ text: 'نسخه بازنویسی‌شده', type: 'mcq', options: ['۱', '۲'], correct: 0 }, s.bank.multi.id);
  CM.Service.saveQuestion({
    text: 'نسخه بازنویسی‌شده تطبیق',
    type: 'matching',
    pairs: [{ left: 'الف', right: 'ب' }, { left: 'ج', right: 'د' }]
  }, s.bank.matching.id);
  CM.Service.deleteQuestion(s.bank.numeric.id);

  const after = CM.Service.getExam(s.exam.id);
  assert.equal(after.questions.find((q) => q.type === 'multi').correctIndexes.join(','), beforeMulti.correctIndexes.join(','));
  assert.equal(after.questions.find((q) => q.type === 'matching').pairs.length, beforeMatching.pairs.length);

  const report = CM.Service.buildReport({ examId: s.exam.id });
  assert.equal(report.questionStats.length, 9);
  const statsMulti = report.questionStats.find((q) => q.type === 'multi');
  assert.equal(statsMulti.text, 'کدام موارد از سیارات منظومه شمسی هستند؟');
  const stored = CM.Service.getSubmission(submitted.submission.id);
  assert.equal(stored.answers.length, 9);
});

test('exam validation rejects incomplete new-type questions', () => {
  setup();
  const classroom = CM.Service.createClass({ name: 'نهم ب', grade: 'نهم' });
  assert.ok(classroom.id);
  assert.throws(() => CM.Service.saveQuestion({
    text: 'چندگزینه‌ای بدون پاسخ',
    type: 'multi',
    options: ['a', 'b'],
    correctIndexes: []
  }), /حداقل یک پاسخ صحیح/);
  assert.throws(() => CM.Service.saveQuestion({
    text: 'تطبیق ناقص',
    type: 'matching',
    pairs: [{ left: 'a', right: 'b' }]
  }), /حداقل دو جفت/);
  assert.throws(() => CM.Service.saveQuestion({
    text: 'عدد بدون پاسخ',
    type: 'numeric'
  }), /پاسخ عددی/);
  assert.throws(() => CM.Service.saveQuestion({
    text: 'تطبیق تکراری',
    type: 'matching',
    pairs: [{ left: 'a', right: 'b' }, { left: 'a', right: 'c' }]
  }), /تکراری/);

  const validMulti = CM.Service.saveQuestion({
    text: 'چندگزینه‌ای معتبر',
    type: 'multi',
    options: ['a', 'b'],
    correctIndexes: [0]
  });
  const validMatching = CM.Service.saveQuestion({
    text: 'تطبیق معتبر',
    type: 'matching',
    pairs: [{ left: 'a', right: 'b' }, { left: 'c', right: 'd' }]
  });
  const badMulti = CM.schema.snapshotFromBankQuestion(validMulti, 1);
  badMulti.correctIndexes = [];
  assert.throws(() => CM.Service.saveExam({
    title: 'آزمون ناقص',
    subject: 'علوم',
    grade: 'نهم',
    status: 'draft',
    questions: [badMulti]
  }), /پاسخ صحیح/);

  const badMatching = CM.schema.snapshotFromBankQuestion(validMatching, 1);
  badMatching.pairs = [badMatching.pairs[0]];
  assert.throws(() => CM.Service.saveExam({
    title: 'آزمون ناقص',
    subject: 'علوم',
    grade: 'نهم',
    status: 'draft',
    questions: [badMatching]
  }), /حداقل دو جفت/);
});

test('backup and restore preserve grouped true/false, multiple-select, matching and numeric answer structures', () => {
  setup();
  const s = createAllTypesExam();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  const map = answerAllTypes(s, started.attempt);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  const essayIndex = submitted.submission.answers.findIndex((a) => a.type === 'essay');
  CM.Service.gradeSubmission(submitted.submission.id, { scores: { [essayIndex]: 1 }, finalize: true });

  const payload = CM.Service.exportBackup();
  assert.equal(payload.format, 'cmec-backup');

  setup();
  const result = CM.Service.importBackup(payload, { mode: 'replace', confirmReplace: true });
  assert.ok(result.summary.submissions >= 1);
  const restored = CM.Service.getSubmission(submitted.submission.id);
  const grouped = restored.answers.find((a) => a.type === 'tf_group');
  assert.deepEqual(grouped.answer, [true, false, true, true]);
  const multi = restored.answers.find((a) => a.type === 'multi');
  assert.deepEqual(multi.answer, [0, 2]);
  const matching = restored.answers.find((a) => a.type === 'matching');
  assert.equal(matching.answer[s.byType.matching.pairs[0].id], s.byType.matching.pairs[0].rightId);
  const numeric = restored.answers.find((a) => a.type === 'numeric');
  assert.equal(numeric.answer, '۳٫۱۴');
  const snapshotMatching = restored.examSnapshot.questions.find((q) => q.type === 'matching');
  assert.equal(snapshotMatching.pairs.length, 3);
  assert.equal(restored.status, 'graded');
  assert.equal(restored.earned, 9);
});

test('restoring a backup never finalizes a saved grading draft', () => {
  setup();
  const s = createAllTypesExam();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  answerAllTypes(s, started.attempt);
  const submitted = CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  const essayIndex = submitted.submission.answers.findIndex((a) => a.type === 'essay');
  // Every score is filled in, but the teacher has not finalized.
  CM.Service.gradeSubmission(submitted.submission.id, { scores: { [essayIndex]: 1 }, feedback: 'در حال بررسی' });
  assert.equal(CM.Service.getSubmission(submitted.submission.id).status, 'pending_manual');

  const payload = CM.Service.exportBackup();
  setup();
  CM.Service.importBackup(payload, { mode: 'replace', confirmReplace: true });
  const restored = CM.Service.getSubmission(submitted.submission.id);
  assert.equal(restored.status, 'pending_manual');
  assert.equal(restored.manualPending, true);
  assert.equal(restored.gradedAt, null);
});
