'use strict';
/*
 * The student list export exists in both workspaces: the offline store builds
 * its CSV and JSON files from local records, the server page builds the same
 * two formats from the API rows. Both must carry the same columns, honour the
 * class filter and never carry a credential.
 *
 * The national code is the sensitive column: the approved policy is that a file
 * only ever carries it masked («***» plus the last four digits). The full code
 * stays in the authorized student list, so these tests assert the mask itself,
 * not merely the absence of a password or token.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');

// The same column set the server workspace writes, in the same order.
const SERVER_COLUMNS = ['کد دانش‌آموزی', 'نام و نام خانوادگی', 'کد ملی', 'کلاس', 'وضعیت', 'آخرین ورود'];
const SERVER_JSON_KEYS = ['className', 'fullName', 'lastLoginAt', 'nationalCodeMasked', 'status', 'studentCode'];

const ALI_CODE = '0012345679';
const SARA_CODE = '0084575948';

/** Two classes and three students, two of them with a national code. */
function seed() {
  setup();
  const classA = CM.Service.createClass({ name: 'ششم ب', grade: 'ششم' });
  const classB = CM.Service.createClass({ name: 'ششم الف', grade: 'ششم' });
  const ali = CM.Service.createStudent({ firstName: 'علی', lastName: 'رضایی', classIds: [classA.id], nationalCode: ALI_CODE });
  const sara = CM.Service.createStudent({ firstName: 'سارا', lastName: 'احمدی', classIds: [classB.id], nationalCode: SARA_CODE });
  const withoutCode = CM.Service.createStudent({ firstName: 'نگار', lastName: 'بی‌کد', classIds: [classA.id] });
  return { classA, classB, ali, sara, withoutCode };
}

test('the JSON export carries the server columns and only the masked national code', () => {
  const scenario = seed();
  const rows = CM.Service.studentsJson({});
  assert.equal(rows.length, 3);

  const row = rows.find((entry) => entry.fullName === 'علی رضایی');
  assert.ok(row, 'the student is part of the export');
  assert.equal(row.studentCode, scenario.ali.studentCode);
  assert.equal(row.className, 'ششم ب');
  assert.equal(row.nationalCodeMasked, '***5679');
  assert.deepEqual(Object.keys(row).sort(), SERVER_JSON_KEYS, 'the JSON row keeps the server field names');
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'nationalCode'), false, 'the full national code is never a field');
  assert.ok(String(row.status).length > 0, 'the status is a readable label');

  const noCode = rows.find((entry) => entry.fullName === 'نگار بی‌کد');
  assert.equal(noCode.nationalCodeMasked, '', 'a student without a code exports an empty masked value');
});

test('the CSV export carries the server columns and the masked national code', () => {
  seed();
  const csv = CM.Service.studentsCsv({});
  assert.ok(csv.startsWith('\uFEFF'), 'Excel needs the UTF-8 BOM');
  const header = csv.replace(/^\uFEFF/, '').split(/\r?\n/)[0];
  assert.equal(header, SERVER_COLUMNS.map((column) => '"' + column + '"').join(','), 'the CSV header matches the server file');
  assert.ok(csv.includes('"علی رضایی"'), 'the same student appears in the CSV');
  assert.ok(csv.includes('"***5679"'), 'the CSV carries the masked code');
  assert.ok(csv.includes('"***5948"'));
  assert.equal(csv.includes(ALI_CODE), false, 'the full national code never reaches the CSV');
  assert.equal(csv.includes(SARA_CODE), false, 'the full national code never reaches the CSV');
});

test('no full national code reaches either file, and a code-less student stays empty', () => {
  seed();
  const serialized = JSON.stringify(CM.Service.studentsJson({})) + CM.Service.studentsCsv({});
  assert.equal(serialized.includes(ALI_CODE), false, 'the full code is absent from both formats');
  assert.equal(serialized.includes(SARA_CODE), false, 'the full code is absent from both formats');
  assert.equal(/\b\d{10}\b/.test(serialized), false, 'no ten-digit national code survives in a file');
  assert.ok(serialized.includes('***5679'), 'the masked value is what the files actually carry');
});

test('the exports honour the class filter and keep the same rows in both formats', () => {
  const scenario = seed();
  const rows = CM.Service.studentsJson({ classId: scenario.classB.id });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fullName, 'سارا احمدی');
  assert.equal(rows[0].nationalCodeMasked, '***5948');

  const csv = CM.Service.studentsCsv({ classId: scenario.classB.id });
  const lines = csv.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 2, 'the header plus exactly one student');
  assert.ok(csv.includes('سارا'));
  assert.equal(csv.includes('علی'), false, 'a student of another class stays out of the file');

  const all = CM.Service.studentsJson({});
  const allCsv = CM.Service.studentsCsv({});
  assert.equal(allCsv.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).length, all.length + 1, 'both formats carry the same number of rows');
});

test('the exported CSV can be imported back without losing names or inventing a code', () => {
  seed();
  const parsed = CM.Service.parseStudentsCsv(CM.Service.studentsCsv({}));
  assert.equal(parsed.length, 3);
  const ali = parsed.find((row) => row.fullName === 'علی رضایی');
  assert.ok(ali, 'the single name column keeps the whole name');
  assert.equal(ali.firstName, 'علی رضایی', 'no name boundary is guessed from one column');
  assert.equal(ali.lastName, '');
  assert.equal(ali.nationalCode, '', 'a masked code is never read back as the real national code');
});

test('a created student survives the create → export → import round-trip', () => {
  setup();
  const classroom = CM.Service.createClass({ name: 'ششم ب', grade: 'ششم' });
  CM.Service.createStudent({
    firstName: 'علی اکبر',
    lastName: 'رضایی نژاد',
    studentCode: 'S-7001',
    classIds: [classroom.id],
    nationalCode: '0012345679'
  });

  const parsed = CM.Service.parseStudentsCsv(CM.Service.studentsCsv({ classId: classroom.id }));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].fullName, 'علی اکبر رضایی نژاد', 'every part of a multi-part name survives the file');
  assert.equal(parsed[0].nationalCode, '', 'the masked export never carries a real code back');

  // The file is carried into a fresh workspace, the way a school moves a roster.
  setup();
  const other = CM.Service.createClass({ name: 'ششم ج', grade: 'ششم' });
  const result = CM.Service.importStudents(parsed, { classId: other.id });
  assert.equal(result.added, 1);

  const imported = CM.Service.listStudents({ classId: other.id })[0];
  assert.equal(imported.fullName, 'علی اکبر رضایی نژاد');
  assert.equal(imported.firstName, 'علی اکبر رضایی نژاد');
  assert.equal(imported.lastName, '');
  assert.equal(imported.studentCode, 'S-7001');
  assert.equal(imported.nationalCode, '', 'the masked value is never stored as a national code');
  assert.equal(CM.Service.studentsCsv({ classId: other.id }).includes('0012345679'), false);
});

test('neither export carries a credential or a token', () => {
  seed();
  const serialized = JSON.stringify(CM.Service.studentsJson({})) + CM.Service.studentsCsv({});
  ['pinHash', 'password', 'passwordHash', 'salt', 'token', 'secret'].forEach((key) => {
    assert.equal(serialized.toLowerCase().includes(key.toLowerCase()), false, `${key} must never be exported`);
  });
});
