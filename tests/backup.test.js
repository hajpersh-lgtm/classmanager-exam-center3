'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, makeScenario, now } = require('./support/harness');

function submittedScenario() {
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ تشریحی', s.student.id);
  CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  return s;
}

test('a full backup contains every module and validates cleanly', () => {
  setup();
  submittedScenario();
  const payload = CM.Service.exportBackup();
  assert.equal(payload.format, 'cmec-backup');
  assert.equal(payload.schemaVersion, CM.schema.SCHEMA_VERSION);
  assert.equal(payload.counts.classes, 2);
  assert.equal(payload.counts.students, 2);
  assert.equal(payload.counts.exams, 1);
  assert.equal(payload.counts.assignments, 1);
  assert.equal(payload.counts.submissions, 1);
  assert.equal(payload.counts.attempts, 1);
  assert.equal(payload.counts.questions, 2);
  assert.ok(payload.data.meta.lastBackupAt);

  const result = CM.Service.validateBackupPayload(payload);
  assert.equal(result.ok, true);
  assert.equal(result.legacy, false);
});

test('merge restore adds missing records without overwriting existing ones', () => {
  setup();
  const s = submittedScenario();
  const payload = CM.Service.exportBackup();

  setup();
  CM.Service.createClass({ name: 'کلاس موجود' });
  const imported = CM.Service.importBackup(payload, { mode: 'merge' });
  assert.equal(imported.mode, 'merge');
  assert.equal(imported.added.classes, 2);
  assert.equal(imported.added.students, 2);
  assert.equal(imported.added.exams, 1);
  assert.equal(imported.added.submissions, 1);
  assert.equal(CM.Service.listClasses().length, 3);
  assert.equal(CM.Service.buildReport({}).rows.length, 1);

  const again = CM.Service.importBackup(payload, { mode: 'merge' });
  assert.equal(again.added.exams, 0);
  assert.ok(again.skipped.exams >= 1);
  assert.equal(CM.Service.listExams({}).length, 1);
  assert.equal(s.exam.id, CM.Service.listExams({})[0].id);
});

test('replace restore requires confirmation and can be undone', () => {
  setup();
  makeScenario();
  const payload = CM.Service.exportBackup();

  setup();
  const local = CM.Service.createClass({ name: 'کلاس محلی' });
  assert.throws(() => CM.Service.importBackup(payload, { mode: 'replace' }), /تأیید/);

  const imported = CM.Service.importBackup(payload, { mode: 'replace', confirmReplace: true });
  assert.equal(imported.mode, 'replace');
  const names = CM.Service.listClasses().map((c) => c.name);
  assert.ok(names.includes('ششم ب'));
  assert.ok(!names.includes('کلاس محلی'));

  const pre = CM.Service.getPreRestoreInfo();
  assert.ok(pre);
  assert.equal(pre.counts.classes, 1);

  CM.Service.undoLastRestore();
  const restored = CM.Service.listClasses();
  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, local.id);
  assert.equal(CM.Service.getPreRestoreInfo(), null);
});

test('invalid backups are rejected before any write', () => {
  setup();
  CM.Service.createClass({ name: 'کلاس امن' });
  const before = JSON.stringify(CM.store.getState());

  const cases = [
    null,
    {},
    { format: 'unknown-format', data: {} },
    { format: 'cmec-backup', data: {} },
    { format: 'cmec-backup', data: { classes: {}, students: [], exams: [], assignments: [], submissions: [] } }
  ];
  cases.forEach((payload) => {
    const result = CM.Service.validateBackupPayload(payload);
    assert.equal(result.ok, false);
    assert.throws(() => CM.Service.importBackup(payload, { mode: 'merge' }));
  });
  assert.equal(JSON.stringify(CM.store.getState()), before);
});

test('duplicate record ids in a backup are rejected', () => {
  setup();
  CM.Service.createClass({ name: 'کلاس تکراری' });
  const payload = CM.Service.exportBackup();
  payload.data.classes.push(Object.assign({}, payload.data.classes[0]));
  const result = CM.Service.validateBackupPayload(payload);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('تکراری')));
});

test('0.7.0 backup files are accepted and migrated', () => {
  setup();
  const legacy = {
    format: 'cmec-backup-v1',
    app: 'ClassManager Exam Center',
    version: '0.7.0',
    exportedAt: now(-86400000),
    data: {
      exams: [
        {
          id: 'exam_old',
          title: 'آزمون قدیمی',
          subject: 'ریاضی',
          grade: 'ششم',
          kind: 'تمرینی',
          status: 'published',
          questions: [{ id: 'q1', type: 'tf', text: 'درست است؟', points: 1, correct: true }]
        }
      ],
      questions: [],
      submissions: [],
      settings: { name: 'مدرسه قدیمی', className: 'پنجم الف', teacher: 'خانم معلم' }
    }
  };
  const result = CM.Service.validateBackupPayload(legacy);
  assert.equal(result.ok, true);
  assert.equal(result.legacy, true);
  assert.ok(result.warnings.length > 0);

  CM.Service.importBackup(legacy, { mode: 'merge' });
  const exams = CM.Service.listExams({});
  assert.equal(exams.length, 1);
  assert.equal(exams[0].status, 'published');
  assert.equal(exams[0].questions[0].type, 'tf');
  assert.equal(CM.Service.listClasses().some((c) => c.name === 'پنجم الف'), true);
});

test('a failed write leaves the state untouched and reports a quota error', () => {
  const base = CM.storage.createMemoryAdapter();
  CM.store = CM.createStore(base);
  CM.store.init();
  let fail = false;
  const flaky = {
    kind: 'flaky',
    available: true,
    read: (k) => base.read(k),
    remove: (k) => base.remove(k),
    keys: () => base.keys(),
    write: (k, v) => {
      if (fail && k === 'cmec_state_v1') {
        const err = new Error('quota');
        err.name = 'QuotaExceededError';
        throw err;
      }
      base.write(k, v);
    }
  };
  CM.store = CM.createStore(flaky);
  CM.store.init();
  fail = true;
  assert.throws(() => CM.Service.createClass({ name: 'کلاس جدید' }), (err) => err.code === 'STORAGE_QUOTA');
  fail = false;
  assert.equal(CM.Service.listClasses().length, 0);
  assert.equal(JSON.parse(base.read('cmec_state_v1')).classes.length, 0);
});

test('a failed replace restore keeps the current data and its safety snapshot', () => {
  const base = CM.storage.createMemoryAdapter();
  CM.store = CM.createStore(base);
  CM.store.init();
  CM.Service.createClass({ name: 'کلاس فعلی' });
  const payload = CM.Service.exportBackup();
  let fail = false;
  const flaky = {
    kind: 'flaky',
    available: true,
    read: (k) => base.read(k),
    remove: (k) => base.remove(k),
    keys: () => base.keys(),
    write: (k, v) => {
      if (fail && k === 'cmec_state_v1') {
        const err = new Error('quota');
        err.name = 'QuotaExceededError';
        throw err;
      }
      base.write(k, v);
    }
  };
  CM.store = CM.createStore(flaky);
  CM.store.init();
  fail = true;
  assert.throws(() => CM.Service.importBackup(payload, { mode: 'replace', confirmReplace: true }), (err) => err.code === 'STORAGE_QUOTA');
  fail = false;
  assert.equal(CM.Service.listClasses().length, 1);
  assert.ok(CM.Service.getPreRestoreInfo());
});
