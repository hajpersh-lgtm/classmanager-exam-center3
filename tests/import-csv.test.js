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

test('the national code column is parsed and never mistaken for the student code', () => {
  setup();
  const rows = CM.Service.parseStudentsCsv(
    'کد دانش‌آموزی,نام,نام خانوادگی,کد ملی,رمز عبور\nS-0005,مریم,کریمی,0012345679,Student123'
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].studentCode, 'S-0005', 'کد ملی must not be read as the student code');
  assert.equal(rows[0].nationalCode, '0012345679');
  assert.equal(rows[0].firstName, 'مریم');
  assert.equal(rows[0].password, 'Student123');
});

test('national codes are normalized and validated with the check digit', () => {
  setup();
  assert.equal(CM.Service.normalizeNationalCode('۰۰۱۲۳۴۵۶۷۹'), '0012345679');
  assert.equal(CM.Service.normalizeNationalCode(' 001-234 5679 '), '0012345679');
  assert.equal(CM.Service.isValidNationalCode('0012345679'), true);
  assert.equal(CM.Service.isValidNationalCode('0071234561'), true);
  assert.equal(CM.Service.isValidNationalCode('0012345678'), false, 'a wrong check digit is rejected');
  assert.equal(CM.Service.isValidNationalCode('1111111111'), false, 'a repeated digit is rejected');
  assert.equal(CM.Service.isValidNationalCode('12345'), false);
});

test('the student CSV export carries the national code column', () => {
  setup();
  const csv = CM.Service.studentsCsv();
  assert.match(csv, /"کد ملی"/);
});

test('a masked national code is never read as a real one', () => {
  setup();
  const csv = [
    'کد دانش‌آموزی,نام و نام خانوادگی,کد ملی',
    'S-11,علی رضایی,***5679',
    'S-12,سارا احمدی,*** 5948',
    'S-13,مریم کریمی,5679***',
    'S-14,نگار بی‌کد,***۵۶۷۹'
  ].join('\n');
  const rows = CM.Service.parseStudentsCsv(csv);
  assert.deepEqual(rows.map((row) => row.nationalCode), ['', '', '', ''], 'no masked value becomes a national code');
});

test('an incomplete or invalid national code is dropped', () => {
  setup();
  const csv = [
    'کد دانش‌آموزی,نام و نام خانوادگی,کد ملی',
    'S-21,علی رضایی,12345',
    'S-22,سارا احمدی,0012345678',
    'S-23,مریم کریمی,1111111111'
  ].join('\n');
  const rows = CM.Service.parseStudentsCsv(csv);
  assert.deepEqual(rows.map((row) => row.nationalCode), ['', '', ''], 'only a fully valid ten-digit code is accepted');
});

test('a real national code is normalized and kept', () => {
  setup();
  const rows = CM.Service.parseStudentsCsv('کد دانش‌آموزی,نام و نام خانوادگی,کد ملی\nS-31,علی رضایی,۰۰۱-۲۳۴ ۵۶۷۹');
  assert.equal(rows[0].nationalCode, '0012345679', 'Persian digits and separators normalize to a valid code');
});

test('a combined name column keeps every part of a multi-part Persian name', () => {
  setup();
  const csv = [
    'کد دانش‌آموزی,نام و نام خانوادگی,کد ملی',
    'S-41,علی اکبر رضایی نژاد,',
    'S-42,فاطمه سادات موسوی,'
  ].join('\n');
  const rows = CM.Service.parseStudentsCsv(csv);
  assert.equal(rows[0].fullName, 'علی اکبر رضایی نژاد');
  assert.equal(rows[0].firstName, 'علی اکبر رضایی نژاد', 'the name is not split on its first space');
  assert.equal(rows[0].lastName, '');
  assert.equal(rows[1].fullName, 'فاطمه سادات موسوی');
  assert.equal(rows[1].firstName, 'فاطمه سادات موسوی');
});

test('separate name columns still give a first and a last name', () => {
  setup();
  const rows = CM.Service.parseStudentsCsv('کد دانش‌آموزی,نام,نام خانوادگی\nS-51,علی اکبر,رضایی نژاد');
  assert.equal(rows[0].firstName, 'علی اکبر');
  assert.equal(rows[0].lastName, 'رضایی نژاد');
  assert.equal(rows[0].fullName, 'علی اکبر رضایی نژاد');
});

test('quoted names with commas survive parsing', () => {
  setup();
  const rows = CM.Service.parseStudentsCsv('کد,نام,نام خانوادگی,نام کاربری\nS-4,"علی, اکبر",رضایی,ali.akbar');
  assert.equal(rows[0].firstName, 'علی, اکبر');
  assert.equal(rows[0].username, 'ali.akbar');
});
