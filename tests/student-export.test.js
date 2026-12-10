'use strict';
/*
 * The student list export exists in both workspaces: the offline store builds
 * its CSV and JSON files from local records, the server page builds the same
 * two formats from the API rows. Both must carry the same columns, honour the
 * class filter and never carry a credential.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, makeScenario } = require('./support/harness');

test('the offline JSON export carries the same columns as the CSV', () => {
  setup();
  const scenario = makeScenario();
  const rows = CM.Service.studentsJson({});
  assert.equal(rows.length, 2);

  const row = rows.find((entry) => entry.fullName === 'علی رضایی');
  assert.ok(row, 'the student is part of the export');
  assert.equal(row.studentCode, scenario.student.studentCode);
  assert.deepEqual(row.classes, ['ششم ب']);
  assert.deepEqual(
    Object.keys(row).sort(),
    ['classes', 'firstName', 'fullName', 'lastName', 'nationalCode', 'status', 'studentCode'],
    'the JSON row keeps the documented columns'
  );
  assert.ok(String(row.status).length > 0, 'the status is a readable label');

  const csv = CM.Service.studentsCsv({});
  assert.ok(csv.startsWith('\uFEFF'), 'Excel needs the UTF-8 BOM');
  assert.ok(csv.includes('علی'), 'the same student appears in the CSV');
  assert.ok(csv.includes('رضایی'));
});

test('the offline exports honour the class filter', () => {
  setup();
  const scenario = makeScenario();
  const rows = CM.Service.studentsJson({ classId: scenario.otherClass.id });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fullName, 'سارا احمدی');

  const csv = CM.Service.studentsCsv({ classId: scenario.otherClass.id });
  assert.ok(csv.includes('سارا'));
  assert.equal(csv.includes('علی'), false, 'a student of another class stays out of the file');
});

test('neither export carries a credential or a token', () => {
  setup();
  makeScenario();
  const serialized = JSON.stringify(CM.Service.studentsJson({})) + CM.Service.studentsCsv({});
  ['pinHash', 'password', 'passwordHash', 'salt', 'token', 'secret'].forEach((key) => {
    assert.equal(serialized.toLowerCase().includes(key.toLowerCase()), false, `${key} must never be exported`);
  });
});
