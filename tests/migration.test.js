'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');

function legacySeed() {
  return {
    'cmec_exams_v1': JSON.stringify([
      {
        id: 'exam_legacy_1',
        title: 'آزمون کسرها',
        subject: 'ریاضی',
        grade: 'ششم',
        kind: 'نمره‌دار',
        duration: 20,
        description: 'آزمون قدیمی',
        status: 'published',
        updatedAt: '2026-01-01T10:00:00.000Z',
        legacyExamField: 'keep-me',
        questions: [
          { id: 'q1', type: 'mcq', text: '۱+۱ چند است؟', points: 2, options: ['۱', '۲', '۳', '۴'], correct: 1, difficulty: 'آسان' },
          { id: 'q2', type: 'essay', text: 'توضیح دهید.', points: 3, difficulty: 'متوسط' }
        ]
      }
    ]),
    'cmec_questions_v1': JSON.stringify([
      {
        id: 'bank1',
        text: 'خورشید یک ستاره است.',
        type: 'tf',
        correct: true,
        subject: 'علوم',
        grade: 'ششم',
        difficulty: 'آسان',
        version: 2,
        createdAt: '2025-12-01T00:00:00.000Z',
        unknownQuestionField: { nested: true }
      }
    ]),
    'cmec_submissions_v1': JSON.stringify([
      {
        id: 'sub_legacy_1',
        examId: 'exam_legacy_1',
        examTitle: 'آزمون کسرها',
        studentName: 'علی رضایی',
        startedAt: '2026-01-02T09:00:00.000Z',
        submittedAt: '2026-01-02T09:15:00.000Z',
        answers: [
          { questionId: 'q1', questionText: '۱+۱ چند است؟', type: 'mcq', answer: '1', isCorrect: true, points: 2, earned: 2, teacherScore: null },
          { questionId: 'q2', questionText: 'توضیح دهید.', type: 'essay', answer: 'پاسخ دانش‌آموز', isCorrect: null, points: 3, earned: 0, teacherScore: null }
        ],
        earned: 2,
        total: 5,
        autoCount: 1,
        manualCount: 1,
        correctCount: 1,
        manualPending: true,
        status: 'pending_manual',
        legacySubmissionField: 42
      }
    ]),
    'cmec_workspace_settings_v1': JSON.stringify({
      name: 'مدرسه نمونه',
      className: 'ششم ب',
      teacher: 'آقای صاحبی',
      language: 'فارسی',
      extraSetting: true
    })
  };
}

test('0.7.0 data migrates without losing records or unknown fields', () => {
  const adapter = CM.storage.createMemoryAdapter(legacySeed());
  CM.store = CM.createStore(adapter);
  CM.store.init();
  const state = CM.store.getState();

  assert.equal(state.meta.migratedFrom, '0.7.0');
  assert.equal(state.workspaces[0].name, 'مدرسه نمونه');
  assert.equal(state.workspaces[0].teacherName, 'آقای صاحبی');
  assert.equal(state.workspaces[0].legacySettings.extraSetting, true);

  assert.equal(state.classes.length, 1);
  assert.equal(state.classes[0].name, 'ششم ب');

  assert.equal(state.exams.length, 1);
  assert.equal(state.exams[0].status, 'published');
  assert.equal(state.exams[0].totalScore, 5);
  assert.equal(state.exams[0].legacyExamField, 'keep-me');
  assert.equal(state.exams[0].questions.length, 2);
  assert.equal(state.exams[0].questions[0].sourceQuestionId, null);

  assert.equal(state.questions.length, 1);
  assert.deepEqual(state.questions[0].unknownQuestionField, { nested: true });

  assert.equal(state.students.length, 1);
  assert.equal(state.students[0].fullName, 'علی رضایی');
  assert.ok(state.students[0].studentCode.startsWith('S-'));

  assert.equal(state.submissions.length, 1);
  const submission = state.submissions[0];
  assert.equal(submission.studentId, state.students[0].id);
  assert.equal(submission.assignmentId, null);
  assert.equal(submission.legacySubmissionField, 42);
  assert.equal(submission.manualPending, true);
  assert.equal(submission.examSnapshot.questions.length, 2);
  assert.equal(state.assignments.length, 0);

  // Legacy keys are preserved, never deleted.
  assert.ok(adapter.read('cmec_exams_v1'));
  assert.ok(adapter.read('cmec_questions_v1'));
  assert.ok(adapter.read('cmec_submissions_v1'));
});

test('migration is idempotent and does not duplicate records', () => {
  const adapter = CM.storage.createMemoryAdapter(legacySeed());
  CM.store = CM.createStore(adapter);
  CM.store.init();
  const first = CM.store.getState();
  const counts = [first.exams.length, first.questions.length, first.submissions.length, first.students.length];

  const second = CM.createStore(adapter);
  second.init();
  const state = second.getState();
  assert.deepEqual(
    [state.exams.length, state.questions.length, state.submissions.length, state.students.length],
    counts
  );
  assert.equal(state.meta.migratedFrom, '0.7.0');
});

test('corrupt legacy data is preserved and reported instead of silently discarded', () => {
  const adapter = CM.storage.createMemoryAdapter({
    'cmec_exams_v1': '{not valid json',
    'cmec_questions_v1': '[]'
  });
  CM.store = CM.createStore(adapter);
  CM.store.init();
  const diagnostics = CM.store.getDiagnostics();
  assert.equal(diagnostics.loadError.code, 'LEGACY_CORRUPT');
  assert.equal(CM.store.getState().exams.length, 0);
  assert.equal(adapter.read('cmec_exams_v1'), '{not valid json');
});

test('a corrupt state document is moved aside, not overwritten', () => {
  const adapter = CM.storage.createMemoryAdapter({ 'cmec_state_v1': '{"broken":' });
  CM.store = CM.createStore(adapter);
  CM.store.init();
  const diagnostics = CM.store.getDiagnostics();
  assert.equal(diagnostics.loadError.code, 'STORAGE_CORRUPT');
  assert.ok(diagnostics.corruptBackupKey);
  assert.equal(adapter.read(diagnostics.corruptBackupKey), '{"broken":');
  assert.equal(adapter.read('cmec_state_v1'), '{"broken":');
});

test('future schema fields survive a load/save cycle', () => {
  const seed = {
    'cmec_state_v1': JSON.stringify({
      schemaVersion: '1.0.0',
      activeWorkspaceId: 'ws_default',
      futureTopLevelField: { hello: 'world' },
      workspaces: [{ id: 'ws_default', name: 'فضای من', subjects: [], futureWorkspaceField: 7 }],
      classes: [{ id: 'c1', workspaceId: 'ws_default', name: 'کلاس', futureClassField: 'x' }],
      students: [],
      questions: [],
      exams: [],
      assignments: [],
      attempts: [],
      submissions: [],
      games: []
    })
  };
  CM.store = CM.createStore(CM.storage.createMemoryAdapter(seed));
  CM.store.init();
  CM.Service.createStudent({ firstName: 'رضا', lastName: 'کریمی', classIds: ['c1'] });
  const raw = JSON.parse(CM.store.adapter.read('cmec_state_v1'));
  assert.deepEqual(raw.futureTopLevelField, { hello: 'world' });
  assert.equal(raw.workspaces[0].futureWorkspaceField, 7);
  assert.equal(raw.classes[0].futureClassField, 'x');
});
