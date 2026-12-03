'use strict';
/*
 * Jalali calendar: conversion, leap years, formatting, date-only vs timestamp
 * handling, and the date-sensitive paths (exam window, report filters,
 * backup/restore).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, makeScenario } = require('./support/harness');

const J = CM.jalali;
const U = CM.util;

function submittedScenario() {
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.essayQuestionId, 'پاسخ تشریحی', s.student.id);
  CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });
  return s;
}

test('Nowruz converts in both directions', () => {
  const table = [
    [1398, 2019, 3, 21],
    [1399, 2020, 3, 20],
    [1400, 2021, 3, 21],
    [1401, 2022, 3, 21],
    [1402, 2023, 3, 21],
    [1403, 2024, 3, 20],
    [1404, 2025, 3, 21],
    [1405, 2026, 3, 21],
    [1406, 2027, 3, 21],
    [1407, 2028, 3, 20],
    [1408, 2029, 3, 20]
  ];
  table.forEach(([jy, gy, gm, gd]) => {
    assert.deepEqual(J.toJalaali(gy, gm, gd), { jy: jy, jm: 1, jd: 1 }, 'Nowruz ' + jy);
    assert.deepEqual(J.toGregorian(jy, 1, 1), { gy: gy, gm: gm, gd: gd }, 'Gregorian ' + gy);
  });
});

test('Jalali leap years follow the 33-year cycle', () => {
  [1395, 1399, 1403, 1408, 1412].forEach((year) => {
    assert.equal(J.isLeapJalaaliYear(year), true, year + ' should be leap');
  });
  [1396, 1397, 1398, 1400, 1401, 1402, 1404, 1405, 1406, 1407].forEach((year) => {
    assert.equal(J.isLeapJalaaliYear(year), false, year + ' should not be leap');
  });
});

test('month lengths are 31, 30 and 29 or 30 in Esfand', () => {
  for (let month = 1; month <= 6; month += 1) assert.equal(J.jalaaliMonthLength(1403, month), 31);
  for (let month = 7; month <= 11; month += 1) assert.equal(J.jalaaliMonthLength(1403, month), 30);
  assert.equal(J.jalaaliMonthLength(1403, 12), 30);
  assert.equal(J.jalaaliMonthLength(1402, 12), 29);
  assert.equal(J.jalaaliMonthLength(1404, 12), 29);
});

test('end of year rolls into the beginning of the next year', () => {
  assert.deepEqual(J.toJalaali(2025, 3, 20), { jy: 1403, jm: 12, jd: 30 });
  assert.deepEqual(J.toJalaali(2025, 3, 21), { jy: 1404, jm: 1, jd: 1 });
  assert.deepEqual(J.toJalaali(2024, 3, 19), { jy: 1402, jm: 12, jd: 29 });
  assert.deepEqual(J.toJalaali(2024, 3, 20), { jy: 1403, jm: 1, jd: 1 });
  assert.deepEqual(J.addMonths(1404, 12, 1), { jy: 1405, jm: 1 });
  assert.deepEqual(J.addMonths(1404, 1, -1), { jy: 1403, jm: 12 });
});

test('every day over twenty years converts back to itself', () => {
  const date = new Date(2015, 0, 1);
  for (let i = 0; i < 7305; i += 1) {
    const gy = date.getFullYear();
    const gm = date.getMonth() + 1;
    const gd = date.getDate();
    const parts = J.toJalaali(gy, gm, gd);
    assert.deepEqual(J.toGregorian(parts.jy, parts.jm, parts.jd), { gy: gy, gm: gm, gd: gd });
    date.setDate(date.getDate() + 1);
  }
});

test('formatting uses Persian month names, weekdays and digits', () => {
  assert.equal(J.formatDate({ jy: 1403, jm: 12, jd: 30 }), '۳۰ اسفند ۱۴۰۳');
  assert.equal(J.formatDateWithWeekday({ jy: 1404, jm: 1, jd: 1 }), 'جمعه ۱ فروردین ۱۴۰۴');
  assert.equal(J.formatDateTime(new Date(2025, 2, 21, 9, 5)), '۱ فروردین ۱۴۰۴، ساعت ۰۹:۰۵');
  assert.equal(J.formatInput({ jy: 1404, jm: 9, jd: 12 }, true, 14, 30), '۱۴۰۴/۰۹/۱۲ ۱۴:۳۰');
});

test('typed Jalali dates accept Persian, Arabic and Latin digits', () => {
  assert.deepEqual(J.parseInput('۱۴۰۴/۰۹/۱۲'), { jy: 1404, jm: 9, jd: 12, hour: null, minute: null });
  assert.deepEqual(J.parseInput('1404-9-12'), { jy: 1404, jm: 9, jd: 12, hour: null, minute: null });
  assert.deepEqual(J.parseInput('١٤٠٤/٠٩/١٢'), { jy: 1404, jm: 9, jd: 12, hour: null, minute: null });
  assert.deepEqual(J.parseInput('۱۴۰۴/۰۹/۱۲ ۱۴:۳۰'), { jy: 1404, jm: 9, jd: 12, hour: 14, minute: 30 });
  assert.equal(J.parseInput(''), null);
  assert.equal(J.parseInput('۱۴۰۲/۱۲/۳۰'), null, '1402 is not a leap year');
  assert.equal(J.parseInput('۱۴۰۴/۱۳/۰۱'), null);
  assert.equal(J.parseInput('۱۴۰۴/۰۷/۳۱'), null, 'Mehr has 30 days');
});

test('invalid Jalali dates are rejected in both directions', () => {
  assert.equal(J.isValidJalaaliDate(1403, 12, 30), true);
  assert.equal(J.isValidJalaaliDate(1402, 12, 30), false);
  assert.equal(J.isValidJalaaliDate(1404, 7, 31), false);
  assert.equal(J.isValidJalaaliDate(1404, 0, 1), false);
});

test('a calendar day never shifts across the hours of the local day', () => {
  for (let hour = 0; hour < 24; hour += 1) {
    [0, 30, 59].forEach((minute) => {
      const parts = J.partsOf(new Date(2025, 2, 20, hour, minute));
      assert.deepEqual(parts, { jy: 1403, jm: 12, jd: 30 }, hour + ':' + minute);
    });
  }
  assert.equal(U.formatDate(new Date(2025, 2, 20, 0, 1).toISOString()), '۳۰ اسفند ۱۴۰۳');
  assert.equal(U.formatDate(new Date(2025, 2, 20, 23, 59).toISOString()), '۳۰ اسفند ۱۴۰۳');
});

test('date-only values are separated from timestamps', () => {
  assert.equal(U.isDateOnly('2025-12-03'), true);
  assert.equal(U.isDateOnly('2025-12-03T10:00:00.000Z'), false);
  assert.equal(U.toDateOnlyValue(new Date(2025, 11, 3, 23, 30)), '2025-12-03');
  assert.equal(U.toDateOnlyValue(new Date(2025, 11, 3, 0, 1)), '2025-12-03');
  assert.equal(U.formatDate('2025-12-03'), U.formatDate(new Date(2025, 11, 3, 12, 0)));
  assert.ok(!U.formatDateTime('2025-12-03').includes('ساعت'), 'date-only values carry no time');
  assert.ok(U.formatDateTime('2025-12-03T10:00:00.000Z').includes('ساعت'));
});

test('existing ISO-8601 timestamps keep rendering as the same Jalali day', () => {
  const iso = '2026-01-02T09:15:00.000Z';
  const expected = J.formatDate(J.partsOf(new Date(iso)));
  assert.equal(U.formatDate(iso), expected);
  assert.equal(U.formatDateTime(iso), J.formatDateTime(new Date(iso)));
  assert.match(U.formatDate(iso), /(فروردین|اردیبهشت|خرداد|تیر|مرداد|شهریور|مهر|آبان|آذر|دی|بهمن|اسفند)/);
});

test('backup and restore preserve stored timestamps exactly', () => {
  setup();
  submittedScenario();
  const before = CM.store.getState().submissions[0].submittedAt;
  const payload = CM.Service.exportBackup();

  setup();
  CM.Service.importBackup(payload, { mode: 'replace', confirmReplace: true });
  const after = CM.store.getState().submissions[0].submittedAt;
  assert.equal(after, before);
  assert.equal(U.formatDateTime(after), U.formatDateTime(before));
});

test('the exam window keeps the exact start and due instants', () => {
  setup();
  const due = new Date(Date.now() + 2 * 3600 * 1000);
  const s = makeScenario({ dueAt: due.toISOString() });

  const open = CM.Service.studentAssignments(s.student.id, new Date().toISOString());
  assert.equal(open[0].assignment.dueAt, due.toISOString());
  assert.equal(open[0].availability, 'available');

  const after = CM.Service.studentAssignments(s.student.id, new Date(due.getTime() + 1).toISOString());
  assert.equal(after[0].availability, 'expired');
});

test('a future start keeps the exam upcoming until that instant', () => {
  setup();
  const startsAt = new Date(Date.now() + 3 * 3600 * 1000);
  const s = makeScenario();
  CM.Service.updateAssignment(s.assignment.id, { startsAt: startsAt.toISOString() });

  assert.equal(CM.Service.studentAssignments(s.student.id)[0].availability, 'upcoming');
  const later = new Date(startsAt.getTime() + 1).toISOString();
  assert.equal(CM.Service.studentAssignments(s.student.id, later)[0].availability, 'available');
});

test('report date-only filters use the local calendar day', () => {
  setup();
  submittedScenario();
  const submittedAt = CM.store.getState().submissions[0].submittedAt;
  const day = U.toDateOnlyValue(submittedAt);

  assert.equal(CM.Service.buildReport({ from: day, to: day }).rows.length, 1);
  assert.equal(CM.Service.buildReport({ from: day }).rows.length, 1);

  const previous = U.toDateOnlyValue(new Date(new Date(submittedAt).getTime() - 86400000));
  assert.equal(CM.Service.buildReport({ to: previous }).rows.length, 0);
});
