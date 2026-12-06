'use strict';
/*
 * The student CSV parser is shared by the offline workspace and the online
 * students page. The online server import also needs credentials, so the
 * parser reads optional «نام کاربری» / «رمز عبور» columns while the original
 * three-column offline file keeps working unchanged.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');

test('the CSV parser reads optional username and password columns', () => {
  setup();
  const rows = CM.Service.parseStudentsCsv(
    'کد دانش‌آموزی,نام,نام خانوادگی,نام کاربری,رمز عبور\nS-0001,علی,رضایی,ali.r,Secret123'
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].studentCode, 'S-0001');
  assert.equal(rows[0].firstName, 'علی', 'نام کاربری must not be mistaken for the first name');
  assert.equal(rows[0].lastName, 'رضایی');
  assert.equal(rows[0].username, 'ali.r');
  assert.equal(rows[0].password, 'Secret123');
});

test('the original three-column CSV is unchanged', () => {
  setup();
  const rows = CM.Service.parseStudentsCsv('کد دانش‌آموزی,نام,نام خانوادگی\nS-0002,سارا,احمدی');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].firstName, 'سارا');
  assert.equal(rows[0].lastName, 'احمدی');
  assert.equal(rows[0].username, '');
  assert.equal(rows[0].password, '');
});

test('a headerless CSV keeps its first-name, last-name, code order', () => {
  setup();
  const rows = CM.Service.parseStudentsCsv('مریم,کریمی,S-0003');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].firstName, 'مریم');
  assert.equal(rows[0].lastName, 'کریمی');
  assert.equal(rows[0].studentCode, 'S-0003');
});

test('quoted names with commas survive parsing', () => {
  setup();
  const rows = CM.Service.parseStudentsCsv('کد,نام,نام خانوادگی,نام کاربری\nS-4,"علی, اکبر",رضایی,ali.akbar');
  assert.equal(rows[0].firstName, 'علی, اکبر');
  assert.equal(rows[0].username, 'ali.akbar');
});
