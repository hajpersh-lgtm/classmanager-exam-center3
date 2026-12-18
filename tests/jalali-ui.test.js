'use strict';
/*
 * Global Jalali consistency across the UI, the exports and the production
 * bundle.
 *
 * Jalali is the only calendar this product shows or accepts. These checks pin
 * that at three levels:
 *
 *  - behaviour: the shared core renders and round-trips real values, a
 *    calendar day never shifts between timezones, and an untouched form value
 *    keeps its exact local clock;
 *  - wiring: no screen uses a native Gregorian date input, every super-admin
 *    range filter hands the API the same `YYYY-MM-DD` key it always received,
 *    and metadata is only read as a date when it really is one;
 *  - packaging: the calendar core is inside the production bundle and loads
 *    before every module that renders a date.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { CM } = require('./support/harness');

const J = CM.jalali;
const U = CM.util;

const root = path.join(__dirname, '..');
const uiDir = path.join(root, 'src', 'ui');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const uiSource = (file) => fs.readFileSync(path.join(uiDir, file), 'utf8');

const PERSIAN_MONTH = /(فروردین|اردیبهشت|خرداد|تیر|مرداد|شهریور|مهر|آبان|آذر|دی|بهمن|اسفند)/;

/** A line of `file` containing every marker, or undefined. */
function lineWith(source, ...markers) {
  return source.split('\n').find((line) => markers.every((marker) => line.includes(marker)));
}

// ------------------------------------------------------------------ behaviour

test('an audit event time renders in Jalali, never as a raw ISO string', () => {
  const instant = '2026-12-18T06:45:00.000Z';
  const shown = U.formatDateTime(instant);
  assert.match(shown, PERSIAN_MONTH);
  assert.match(shown, /ساعت/);
  assert.equal(shown.includes('T'), false);
  assert.equal(/\d{4}-\d{2}-\d{2}/.test(shown), false);
  assert.equal(shown, J.formatDateTime(new Date(instant)));

  // The audit explorer itself renders through the shared helper.
  const audit = uiSource('super-admin-audit.js');
  assert.ok(lineWith(audit, "'زمان'", 'U.formatDateTime(event.createdAt)'), 'the detail view formats the event time');
  assert.ok(lineWith(audit, "'زمان'", 'U.formatDateTime(row.createdAt)'), 'the table formats the event time');
});

test('the audit range filter shows Jalali days and sends the same API key', () => {
  // The picker is date-only: it hands over the calendar day it shows.
  const chosen = J.toDate(1405, 9, 27);
  const key = J.toDateOnly(chosen);
  assert.match(key, /^\d{4}-\d{2}-\d{2}$/, 'the API keeps receiving YYYY-MM-DD');
  assert.deepEqual(J.partsOf(key), { jy: 1405, jm: 9, jd: 27 }, 'the key is the chosen Jalali day');
  assert.equal(U.formatDate(key), '۲۷ آذر ۱۴۰۵');

  const audit = uiSource('super-admin-audit.js');
  assert.ok(lineWith(audit, 'CM.datepicker.create', 'dateOnly: true', 'از تاریخ'), 'the from filter is a Jalali picker');
  assert.ok(lineWith(audit, 'CM.datepicker.create', 'dateOnly: true', 'تا تاریخ'), 'the to filter is a Jalali picker');
  assert.ok(lineWith(audit, "params.set('from'", 'from.getValue()'), 'the API receives the picker value');
  assert.ok(lineWith(audit, "params.set('to'", 'to.getValue()'));
  assert.equal(/type: 'date'/.test(audit), false, 'no native date input remains');
});

test('the login-event range filter is a Jalali picker too', () => {
  const src = uiSource('super-admin-auth-events.js');
  assert.ok(lineWith(src, 'CM.datepicker.create', 'dateOnly: true', 'از تاریخ'));
  assert.ok(lineWith(src, 'CM.datepicker.create', 'dateOnly: true', 'تا تاریخ'));
  assert.ok(lineWith(src, "params.set('from'", 'from.getValue()'));
  assert.ok(lineWith(src, "params.set('to'", 'to.getValue()'));
  assert.equal(/type: 'date'/.test(src), false);
});

test('the AI usage range filter is a Jalali picker too', () => {
  const src = uiSource('super-admin-ai.js');
  assert.ok(lineWith(src, 'CM.datepicker.create', 'dateOnly: true', 'از تاریخ'));
  assert.ok(lineWith(src, 'CM.datepicker.create', 'dateOnly: true', 'تا تاریخ'));
  assert.ok(lineWith(src, "params.set('from'", 'from.getValue()'));
  assert.ok(lineWith(src, "params.set('to'", 'to.getValue()'));
  assert.equal(/type: 'date'/.test(src), false);
});

test('the AI usage chart labels its buckets with Jalali days', () => {
  // The server buckets by UTC day and labels each bucket `YYYY-MM-DD`.
  assert.equal(U.formatDate('2026-12-18'), '۲۷ آذر ۱۴۰۵');
  assert.match(U.formatDate('2026-03-21'), /^۱ فروردین ۱۴۰۵$/);
  const src = uiSource('super-admin-ai.js');
  assert.ok(lineWith(src, 'U.formatDate(row.date)'), 'the chart renders the bucket through formatDate');
  assert.equal(/text: row\.date\b/.test(src), false, 'the raw bucket key is no longer printed');
});

test('an ISO timestamp inside audit metadata is shown in Jalali', () => {
  const instant = '2026-12-18T06:45:00.000Z';
  assert.equal(U.formatMetaValue(instant, 'createdAt'), U.formatDateTime(instant));
  assert.match(U.formatMetaValue(instant, 'expiresAt'), PERSIAN_MONTH);
  // Nested metadata keeps its structure, printed indented; only the values
  // are text.
  assert.equal(U.formatMetaValue({ a: 1 }, 'payload'), '{\n  "a": 1\n}');
  assert.equal(U.formatMetaValue(12, 'attempts'), '12');
  assert.equal(U.formatMetaValue(true, 'released'), 'true');
  assert.equal(U.formatMetaValue(null, 'createdAt'), '—');
});

test('metadata that is not a date is never rewritten', () => {
  const untouched = [
    ['10.0.0.1', 'ip'],
    ['***1234', 'nationalCodeMasked'],
    ['tok_9f2c41ab', 'token'],
    ['usr_7d1', 'entityId'],
    ['admin.teacher.approved', 'action'],
    ['فعال', 'status'],
    ['2025-12-03', 'code'],
    ['12:30', 'clock'],
    ['1.2.3', 'version'],
    ['format', 'format']
  ];
  untouched.forEach(([value, key]) => {
    assert.equal(U.formatMetaValue(value, key), value, key + ' must stay as stored');
  });
  // Only a field named like a date treats a bare calendar day as a date.
  assert.equal(U.formatMetaValue('2025-12-03', 'createdAt'), U.formatDate('2025-12-03'));
  assert.equal(U.isDateKey('createdAt'), true);
  assert.equal(U.isDateKey('created_at'), true);
  assert.equal(U.isDateKey('format'), false);
  assert.equal(U.isDateKey('chat'), false);
  // A partial or non-ISO date-looking string is not an instant.
  assert.equal(U.isIsoTimestamp('2026-12-18'), false);
  assert.equal(U.isIsoTimestamp('2026-12-18 06:45'), false);
  assert.equal(U.isIsoTimestamp('2026-12-18T06:45:00.000Z'), true);
});

test('an ISO timestamp nested in metadata objects is shown in Jalali at any depth', () => {
  const instant = '2026-12-18T06:45:00.000Z';
  const shown = U.formatMetaValue({
    actor: { session: { lastSeenAt: instant } },
    reason: 'approved'
  }, 'payload');
  assert.ok(shown.includes(U.formatDateTime(instant)), 'the nested instant is the Jalali text');
  assert.equal(shown.includes(instant), false, 'no ISO instant survives the display layer');
  assert.ok(shown.includes('"lastSeenAt"'), 'the nested key and structure are kept');
  assert.ok(shown.includes('"reason": "approved"'), 'ordinary text is untouched');
  assert.ok(shown.includes('\n  '), 'the structure is printed indented, not as one line');
});

test('an ISO timestamp nested in metadata arrays is shown in Jalali', () => {
  const instant = '2026-12-18T06:45:00.000Z';
  const shown = U.formatMetaValue({ events: [{ at: instant }, instant] }, 'payload');
  assert.equal(shown.includes(instant), false, 'no ISO instant survives the display layer');
  assert.equal(shown.split(U.formatDateTime(instant)).length - 1, 2, 'both array entries are converted');
});

test('mixed objects and arrays convert at every level and keep their shape', () => {
  const instant = '2026-12-18T06:45:00.000Z';
  const metadata = {
    window: { startedAt: '2026-12-18', expiresAt: '2026-12-19' },
    events: [{ createdAt: instant, ip: '10.0.0.1' }],
    code: '2025-12-03'
  };
  const shown = U.formatMetaValue(metadata, 'payload');
  assert.ok(shown.includes('"startedAt": "' + U.formatDate('2026-12-18') + '"'), 'a date-named field converts a bare day');
  assert.ok(shown.includes('"expiresAt": "' + U.formatDate('2026-12-19') + '"'));
  assert.ok(shown.includes('"createdAt": "' + U.formatDateTime(instant) + '"'));
  assert.ok(shown.includes('"events": ['), 'the array shape is kept');
  assert.ok(shown.includes('10.0.0.1'));
  // A bare day under a field that is not named like a date stays as stored.
  assert.ok(shown.includes('"code": "2025-12-03"'), 'a non-date field keeps its code');
});

test('metadata identifiers, addresses, codes and ordinary text stay byte-for-byte', () => {
  const metadata = {
    ip: '10.0.0.1',
    nationalCodeMasked: '***1234',
    token: 'tok_9f2c41ab',
    entityId: 'usr_7d1',
    version: '1.2.3',
    action: 'admin.teacher.approved',
    status: 'فعال',
    code: '2025-12-03',
    clock: '12:30'
  };
  const shown = U.formatMetaValue(metadata, 'payload');
  Object.keys(metadata).forEach((key) => {
    assert.ok(shown.includes(JSON.stringify(metadata[key])), key + ' must stay as stored');
  });
});

test('a deeply nested or cyclic payload is bounded and never recurses without limit', () => {
  const instant = '2026-12-18T06:45:00.000Z';
  let deep = { at: instant };
  for (let i = 0; i < 40; i += 1) deep = { child: deep };
  const shown = U.formatMetaValue(deep, 'payload');
  assert.ok(shown.length < 2000, 'the output stays small');
  assert.ok(shown.includes('…'), 'the cut is visible');
  assert.equal(shown.includes(instant), false, 'values below the depth limit are not rendered');

  const cyclic = { name: 'loop' };
  cyclic.self = cyclic;
  const looped = U.formatMetaValue(cyclic, 'payload');
  assert.ok(looped.includes('"name": "loop"'));
  assert.ok(looped.includes('"self": "…"'), 'a cycle is cut instead of hanging');
});

test('the audit metadata block formats by field name and keeps the raw instant', () => {
  const src = uiSource('super-admin-audit.js');
  assert.ok(lineWith(src, 'formatMeta(raw, key)'), 'the value is formatted with its field name');
  assert.ok(lineWith(src, 'title: converted ? String(raw) : null'), 'the stored instant stays reachable');
  // Nested metadata is printed indented, so the block has to keep the newlines.
  const css = read(path.join('src', 'styles', 'app.css'));
  assert.match(css, /\.audit-meta-value \{[^}]*white-space: pre-wrap/, 'the nested structure stays readable');
});

test('creating and editing an exam deadline uses a Jalali date and time picker', () => {
  const src = uiSource('server-teacher.js');
  assert.equal(/datetime-local/.test(src), false, 'no native datetime input remains');
  assert.ok(lineWith(src, 'CM.datepicker.create', 'withTime: true', 'مهلت شرکت'), 'the deadline control is the Jalali picker');
  assert.ok(lineWith(src, 'dueAt: due.getValue()'), 'the edit saves the picker instant');
  assert.ok(lineWith(src, "if (dueIso) payload.dueAt = dueIso"), 'the create form saves the picker instant');
  assert.ok(lineWith(src, "D.field('مهلت شرکت (اختیاری)', due.el"), 'the picker element is the form control');
});

test('creating and editing a game assignment uses Jalali date and time pickers', () => {
  const bank = uiSource('game-bank.js');
  assert.equal(/datetime-local/.test(bank), false);
  assert.ok(lineWith(bank, 'CM.datepicker.create', 'withTime: true', 'شروع تخصیص'));
  assert.ok(lineWith(bank, 'CM.datepicker.create', 'withTime: true', 'پایان تخصیص'));
  assert.ok(lineWith(bank, 'startAt: startInput.getValue()'));
  assert.ok(lineWith(bank, 'endAt: endInput.getValue()'));

  const list = uiSource('game-assignments.js');
  assert.equal(/datetime-local/.test(list), false);
  // The old edit form cut toISOString() to minutes, which showed UTC and moved
  // the saved window by the timezone offset. The stored instant is now handed
  // to the picker untouched.
  assert.equal(/toISOString\(\)\.slice\(0, ?16\)/.test(list), false);
  assert.ok(lineWith(list, 'CM.datepicker.create', 'withTime: true', 'value: assignment.startAt'));
  assert.ok(lineWith(list, 'CM.datepicker.create', 'withTime: true', 'value: assignment.endAt'));
  assert.ok(lineWith(list, 'startAt: startInput.getValue()'));
  assert.ok(lineWith(list, 'endAt: endInput.getValue()'));
});

test('an untouched deadline keeps its exact local clock through the picker', () => {
  const instants = [
    '2026-12-18T06:45:00.000Z',
    '2026-03-21T00:00:00.000Z',
    '2026-09-22T20:30:00.000Z',
    '2027-01-01T12:00:00.000Z'
  ];
  instants.forEach((instant) => {
    const d = new Date(instant);
    const parts = J.partsOf(d);
    const typed = J.formatInput(parts, true, d.getHours(), d.getMinutes());
    const parsed = J.parseInput(typed);
    assert.ok(parsed, 'the rendered text is readable again: ' + typed);
    const back = J.toDate(parsed.jy, parsed.jm, parsed.jd, parsed.hour, parsed.minute);
    assert.equal(back.getTime(), d.getTime(), 'no UTC/local shift for ' + instant);
    assert.equal(back.getHours(), d.getHours());
    assert.equal(back.getMinutes(), d.getMinutes());
  });
});

test('a calendar day is the same day in every timezone', () => {
  const core = path.join(root, 'src', 'core');
  const script = [
    "const path = require('node:path');",
    "const core = process.env.CORE_DIR;",
    "require(path.join(core, 'util.js'));",
    "require(path.join(core, 'jalali.js'));",
    "const CM = globalThis.CM;",
    "const J = CM.jalali; const U = CM.util;",
    "const instant = '2026-12-18T10:00:00.000Z';",
    "process.stdout.write(JSON.stringify({",
    "  dateOnly: U.formatDate('2026-12-18'),",
    "  dateTimeOnly: U.formatDateTime('2026-12-18'),",
    "  parts: J.partsOf('2026-12-18'),",
    "  key: J.toDateOnly(J.toDate(1405, 9, 27)),",
    "  instantDay: U.formatDate(instant),",
    "  instantLocal: J.partsOf(new Date(instant))",
    "}));"
  ].join('\n');

  const zones = ['Asia/Tehran', 'UTC', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Australia/Sydney'];
  const results = zones.map((zone) => {
    const out = execFileSync(process.execPath, ['-e', script], {
      env: Object.assign({}, process.env, { TZ: zone, CORE_DIR: core }),
      encoding: 'utf8'
    });
    return { zone: zone, data: JSON.parse(out) };
  });

  results.forEach(({ zone, data }) => {
    // A date-only value is a calendar day: identical everywhere.
    assert.equal(data.dateOnly, '۲۷ آذر ۱۴۰۵', zone);
    assert.equal(data.dateTimeOnly, '۲۷ آذر ۱۴۰۵', zone);
    assert.deepEqual(data.parts, { jy: 1405, jm: 9, jd: 27 }, zone);
    assert.match(data.key, /^\d{4}-\d{2}-\d{2}$/, zone);
    // A timestamp is an instant: it renders as that zone's local calendar day.
    assert.match(data.instantDay, PERSIAN_MONTH, zone);
    assert.equal(data.instantDay, J.formatDate(data.instantLocal), zone);
  });
});

test('midnight, the end of Esfand and Nowruz convert without moving a day', () => {
  // Both ends of the same local day are the same calendar day.
  assert.deepEqual(J.partsOf(new Date(2025, 2, 20, 0, 0, 0, 0)), { jy: 1403, jm: 12, jd: 30 });
  assert.deepEqual(J.partsOf(new Date(2025, 2, 20, 23, 59, 59, 999)), { jy: 1403, jm: 12, jd: 30 });
  assert.deepEqual(J.partsOf(new Date(2025, 2, 21, 0, 0, 0, 0)), { jy: 1404, jm: 1, jd: 1 });
  assert.equal(J.toDateOnly(J.toDate(1403, 12, 30, 0, 0)), J.toDateOnly(J.toDate(1403, 12, 30, 23, 59)));
  assert.notEqual(J.toDateOnly(J.toDate(1403, 12, 30)), J.toDateOnly(J.toDate(1404, 1, 1)));

  // The leap-year Esfand 30 is a real day; a common year's is not.
  assert.ok(J.parseInput('۱۴۰۳/۱۲/۳۰ ۲۳:۵۹'), '1403 is a leap year');
  assert.equal(J.parseInput('۱۴۰۲/۱۲/۳۰'), null, '1402 is not a leap year');
  assert.equal(J.jalaaliMonthLength(1403, 12), 30);
  assert.equal(J.jalaaliMonthLength(1402, 12), 29);
});

test('the Jalali picker input round-trips across Nowruz', () => {
  const before = J.parseInput('۱۴۰۳/۱۲/۳۰ ۲۳:۵۹');
  const after = J.parseInput('۱۴۰۴/۰۱/۰۱ ۰۰:۰۱');
  const a = J.toDate(before.jy, before.jm, before.jd, before.hour, before.minute);
  const b = J.toDate(after.jy, after.jm, after.jd, after.hour, after.minute);
  assert.equal(b.getTime() - a.getTime(), 2 * 60 * 1000, 'two minutes apart across the year boundary');
});

// ---------------------------------------------------------------- CSV, backup

test('a human-facing CSV cell carries a Jalali date', () => {
  const instant = '2026-12-18T06:45:00.000Z';
  const csv = U.toCsv([['تاریخ ارسال'], [U.formatDateTime(instant)]]);
  assert.match(csv, PERSIAN_MONTH);
  assert.equal(csv.includes('2026-12-18T06:45'), false, 'the ISO instant is not what a person reads');
  assert.ok(csv.startsWith('\uFEFF'), 'the BOM keeps Persian readable in Excel');

  // The answer-sheet export uses the shared formatter, not a raw instant.
  const src = uiSource('server-teacher.js');
  assert.ok(lineWith(src, 'row.submittedAt ? U.formatDateTime(row.submittedAt)'), 'the answer-sheet CSV formats the date');
  assert.equal(/row\.submittedAt \? new Date\(row\.submittedAt\)\.toISOString\(\)/.test(src), false);

  // The server-side admin exports format their date columns the same way.
  const backend = read(path.join('backend', 'src', 'modules', 'admin', 'csv-export.service.ts'));
  assert.ok(lineWith(backend, 'export function csvTimestamp'), 'one shared formatter for every export');
  assert.ok(lineWith(backend, 'shared.util.formatDateTime(value)'), 'it uses the same calendar core');
  assert.equal(/new Date\(row\.(createdAt|lastLoginAt|updatedAt)\)\.toISOString\(\)/.test(backend), false);
});

test('an export file name uses a Jalali stamp with Latin digits', () => {
  const stamp = U.jalaliFileStamp(new Date(2026, 11, 18));
  assert.equal(stamp, '1405-09-27');
  assert.match(stamp, /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/, 'safe for a file name, Latin digits');
  assert.equal(/[۰-۹]/.test(stamp), false, 'no Persian digits in a file name');

  const teacher = uiSource('server-teacher.js');
  assert.ok(lineWith(teacher, "'xdars-students-'", 'U.jalaliFileStamp()'), 'the student export name');
  assert.ok(lineWith(teacher, "'xdars-backup-'", 'U.jalaliFileStamp()'), 'the backup file name');
  assert.equal(/toISOString\(\)\.slice\(0, ?10\)/.test(teacher), false, 'no Gregorian file stamp');

  const settings = uiSource('teacher-settings.js');
  assert.ok(lineWith(settings, "'xdars-backup-'", 'U.jalaliFileStamp()'));
  assert.equal(/toDateOnlyValue\(new Date\(\)\)/.test(settings), false);
});

test('a file stamp is never a Gregorian date when the core is missing', () => {
  const saved = CM.jalali;
  try {
    delete CM.jalali;
    assert.equal(U.jalaliFileStamp(new Date(2026, 11, 18)), '');
    assert.equal(U.jalaliFileStamp('2026-12-18T06:45:00.000Z'), '');
    assert.equal(/\d{4}-\d{2}-\d{2}/.test(U.jalaliFileStamp()), false, 'no stamp, not a Gregorian one');
  } finally {
    CM.jalali = saved;
  }
  assert.equal(U.jalaliFileStamp(new Date(2026, 11, 18)), '1405-09-27', 'the stamp is Jalali again');
});

test('a backup keeps its stored ISO timestamps while its name is Jalali', () => {
  const { setup, makeScenario } = require('./support/harness');
  setup();
  const s = makeScenario();
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  CM.Service.saveAttemptAnswer(started.attempt.id, s.mcqQuestionId, 1, s.student.id);
  CM.Service.submitAttempt(started.attempt.id, { studentId: s.student.id });

  const stored = CM.store.getState().submissions[0].submittedAt;
  assert.match(stored, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'the stored value is still an ISO instant');
  const raw = JSON.stringify(CM.Service.exportBackup());
  assert.ok(raw.includes(stored), 'the payload is serialized untouched');
  assert.match(U.formatDateTime(stored), PERSIAN_MONTH, 'while the screen shows the same instant in Jalali');

  // Only the file name is Jalali; the payload is not rewritten.
  const teacher = uiSource('server-teacher.js');
  assert.ok(lineWith(teacher, "'xdars-backup-'", 'JSON.stringify(backup, null, 2)'), 'the payload is written as returned');
});

// ------------------------------------------------------------- no Gregorian UI

test('no screen keeps a native Gregorian date input', () => {
  const offenders = fs.readdirSync(uiDir)
    .filter((file) => file.endsWith('.js'))
    .filter((file) => {
      const src = uiSource(file);
      return /type:\s*['"](date|datetime-local)['"]/.test(src) ||
        /type=['"](date|datetime-local)['"]/.test(src);
    });
  assert.deepEqual(offenders, [], 'every date control is the Jalali picker');

  const localeFormatters = fs.readdirSync(uiDir)
    .filter((file) => file.endsWith('.js'))
    .filter((file) => {
      const src = uiSource(file);
      return /toLocaleDateString|toLocaleTimeString|Intl\.DateTimeFormat/.test(src);
    });
  assert.deepEqual(localeFormatters, [], 'no screen formats a date with the browser locale');

  const rawInstants = fs.readdirSync(uiDir)
    .filter((file) => file.endsWith('.js'))
    .filter((file) => /toISOString\(\)\.slice\(0, ?(10|16)\)/.test(uiSource(file)));
  assert.deepEqual(rawInstants, [], 'no screen prints a sliced ISO instant');
});

test('the calendar core never falls back to Gregorian text', () => {
  const saved = CM.jalali;
  try {
    delete CM.jalali;
    assert.equal(U.formatDate('2026-12-18T10:00:00.000Z'), '—', 'a missing core shows a placeholder, not a Gregorian date');
    assert.equal(U.formatDateTime('2026-12-18T10:00:00.000Z'), '—');
  } finally {
    CM.jalali = saved;
  }
  assert.match(U.formatDate('2026-12-18T10:00:00.000Z'), PERSIAN_MONTH, 'the core is back');
});

test('no display path falls back to a Gregorian date without the core', () => {
  const saved = CM.jalali;
  const instant = '2026-12-18T06:45:00.000Z';
  try {
    delete CM.jalali;
    assert.equal(U.jalaliFileStamp(new Date(2026, 11, 18)), '', 'no Gregorian file stamp');
    const shown = U.formatMetaValue({ createdAt: '2026-12-18', events: [{ at: instant }] }, 'payload');
    assert.equal(/\d{4}-\d{2}-\d{2}/.test(shown), false, 'no Gregorian date anywhere in the metadata text');
    assert.equal(shown.includes(instant), false, 'the instant is not shown raw either');
    assert.equal(U.formatMetaValue(instant, 'createdAt'), '—');
  } finally {
    CM.jalali = saved;
  }
});

// ---------------------------------------------------------------- packaging

test('the production bundle carries the calendar core in load order', async () => {
  const html = read('index.html');
  const order = [...html.matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
  const at = (file) => order.indexOf(file);

  assert.ok(at('/src/core/util.js') >= 0);
  assert.ok(at('/src/core/jalali.js') > at('/src/core/util.js'), 'jalali.js loads after util.js, which it reads at load time');
  assert.ok(at('/src/ui/datepicker.js') > at('/src/ui/dom.js'), 'the picker loads after the DOM helpers');

  const consumers = [
    '/src/ui/server-teacher.js',
    '/src/ui/super-admin-audit.js',
    '/src/ui/super-admin-auth-events.js',
    '/src/ui/super-admin-ai.js',
    '/src/ui/game-bank.js',
    '/src/ui/game-assignments.js',
    '/src/ui/server.js'
  ];
  consumers.forEach((file) => {
    assert.ok(at(file) > at('/src/ui/datepicker.js'), file + ' loads after the calendar core and the picker');
  });

  const { selectProductionSources } = await import(
    pathToFileURL(path.join(root, 'tools', 'production-bundle.mjs')).href
  );
  const { selected, excluded } = selectProductionSources(html);
  assert.ok(selected.includes('/src/core/jalali.js'), 'the calendar core is published');
  assert.ok(selected.includes('/src/ui/datepicker.js'), 'the picker is published');
  assert.equal(excluded.includes('/src/core/jalali.js'), false);
  assert.equal(excluded.includes('/src/ui/datepicker.js'), false);
  // The bundle is a plain concatenation, so this order is the runtime order.
  assert.ok(
    selected.indexOf('/src/core/jalali.js') > selected.indexOf('/src/core/util.js'),
    'the published bundle keeps the same order'
  );
});
