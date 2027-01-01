'use strict';
/*
 * Shared test harness: loads the plain-script core modules into a Node global
 * and provides a fresh in-memory store per test.
 */
const path = require('node:path');

const core = path.join(__dirname, '..', '..', 'src', 'core');
[
  'version.js',
  'util.js',
  'admin.js',
  'jalali.js',
  'schema.js',
  'scoring.js',
  'analytics.js',
  'curriculum.js',
  'taxonomy.js',
  'shared-exams.js',
  'dedup.js',
  'storage.js',
  'migrations.js',
  'store.js',
  'grading.js',
  'game-engine.js',
  'shared-games.js',
  'backup.js',
  'auth.js',
  'cmq-source-evidence.js',
  'math-text.js',
  'cmq-visible-text.js',
  'cmq.js',
  'cmq-prompt.js',
  'cmq-review-session.js',
  'teacher-defaults.js',
  'service.js',
  'import-service.js'
].forEach((file) => require(path.join(core, file)));

const CM = globalThis.CM;
if (!CM.auth) CM.auth = CM.createAuth(globalThis);

function setup(seed) {
  CM.store = CM.createStore(CM.storage.createMemoryAdapter(seed || {}));
  CM.store.init();
  CM.auth.setStudent(null);
  return CM.store;
}

function now(offsetMs) {
  return new Date(Date.now() + (offsetMs || 0)).toISOString();
}

function makeScenario(options) {
  const opts = options || {};
  const classroom = CM.Service.createClass({ name: 'ششم ب', grade: 'ششم' });
  const otherClass = CM.Service.createClass({ name: 'ششم الف', grade: 'ششم' });
  const student = CM.Service.createStudent({ firstName: 'علی', lastName: 'رضایی', classIds: [classroom.id] });
  const outsider = CM.Service.createStudent({ firstName: 'سارا', lastName: 'احمدی', classIds: [otherClass.id] });

  const mcq = CM.Service.saveQuestion({
    text: 'حاصل ۲+۲ چند است؟',
    type: 'mcq',
    subject: 'ریاضی',
    grade: 'ششم',
    options: ['۳', '۴', '۵', '۶'],
    correct: 1,
    difficulty: 'آسان'
  });
  const essay = CM.Service.saveQuestion({
    text: 'راه‌حل خود را توضیح دهید.',
    type: 'essay',
    subject: 'ریاضی',
    grade: 'ششم'
  });

  const exam = CM.Service.saveExam({
    title: 'آزمون ریاضی',
    subject: 'ریاضی',
    grade: 'ششم',
    type: opts.examType || 'graded',
    duration: opts.duration == null ? 30 : opts.duration,
    status: 'draft',
    questions: [
      Object.assign(CM.schema.snapshotFromBankQuestion(mcq, 2), {}),
      CM.schema.snapshotFromBankQuestion(essay, 3)
    ]
  });
  CM.Service.setExamStatus(exam.id, 'published');
  const savedExam = CM.Service.getExam(exam.id);
  const assignment = CM.Service.createAssignment({
    examId: exam.id,
    classId: classroom.id,
    type: opts.assignmentType || 'graded',
    startsAt: now(-60000),
    dueAt: opts.dueAt || null,
    deadlinePolicy: opts.deadlinePolicy || 'auto_submit',
    active: true
  });

  return {
    classroom,
    otherClass,
    student,
    outsider,
    mcq,
    essay,
    exam: savedExam,
    assignment,
    mcqQuestionId: savedExam.questions[0].id,
    essayQuestionId: savedExam.questions[1].id
  };
}

module.exports = { CM, setup, makeScenario, now };
