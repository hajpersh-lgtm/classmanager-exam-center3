import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCsv, csvCell, csvTimestamp } from '../modules/admin/csv-export.service';

/**
 * Jalali is the only calendar a person reads in this product, including in the
 * admin exports they open in Excel.
 *
 * These checks need no database: they cover the cell formatter itself and the
 * fact that it comes from the same `src/core` calendar the browser uses — the
 * backend loads `jalali.js` next to `util.js`, so there is no second
 * conversion written server-side and no chance of the two drifting apart.
 */
const PERSIAN_MONTH = /(فروردین|اردیبهشت|خرداد|تیر|مرداد|شهریور|مهر|آبان|آذر|دی|بهمن|اسفند)/;

test('an export date cell is Jalali, not a raw ISO instant', () => {
  const shown = csvTimestamp('2026-12-18T06:45:00.000Z');
  assert.match(shown, PERSIAN_MONTH);
  assert.match(shown, /ساعت/);
  assert.equal(shown.includes('T06:45'), false);
  assert.equal(/\d{4}-\d{2}-\d{2}/.test(shown), false);
});

test('an empty or missing date cell stays empty', () => {
  assert.equal(csvTimestamp(null), '');
  assert.equal(csvTimestamp(undefined), '');
  assert.equal(csvTimestamp(''), '');
  assert.equal(csvTimestamp('not a date'), '');
});

test('the formatter is the shared browser calendar core', async () => {
  const { shared } = await import('../shared/engine');
  assert.ok(shared.jalali, 'jalali.js is loaded by the shared engine');
  const instant = '2026-12-18T06:45:00.000Z';
  assert.equal(csvTimestamp(instant), shared.util.formatDateTime(instant));
  assert.equal(csvTimestamp(instant), shared.jalali.formatDateTime(new Date(instant)));
});

test('a formatted cell survives CSV quoting and keeps the BOM', () => {
  const built = buildCsv(
    [{ key: 'createdAt', label: 'تاریخ ثبت' }],
    [{ createdAt: csvTimestamp('2026-12-18T06:45:00.000Z') }]
  );
  assert.ok(built.csv.startsWith('\uFEFF'));
  assert.match(built.csv, PERSIAN_MONTH);
  assert.equal(built.csv.includes('2026-12-18T06:45'), false);
  // The formatted text is plain prose, never read as a spreadsheet formula.
  assert.equal(csvCell(csvTimestamp('2026-12-18T06:45:00.000Z')), csvTimestamp('2026-12-18T06:45:00.000Z'));
});
