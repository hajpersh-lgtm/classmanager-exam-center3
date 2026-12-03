/*
 * ClassManager Exam Center — Persian (Jalali) calendar.
 *
 * Pure conversion and formatting logic (no DOM, no storage), so the same code
 * runs in the browser and in the Node test suite. The arithmetic follows the
 * well-known 33-year leap-cycle algorithm of the reference Jalaali calendar;
 * it is the single source of truth for every date the app shows or accepts.
 *
 * Two kinds of values are kept strictly apart:
 *   - timestamps: ISO-8601 instants (UTC). They are stored unchanged and
 *     rendered in the viewer's local timezone, so an instant never shifts a
 *     day when it is converted for display;
 *   - date-only values: `YYYY-MM-DD` calendar days. They carry no timezone
 *     and are never converted, only read back as the same calendar day.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;

  // Leap-cycle boundaries (Borkowski), valid for roughly 1178 years around the
  // range this application can encounter.
  const BREAKS = [
    -61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181,
    1210, 1635, 2060, 2097, 2192, 2262, 2324, 2394, 2456, 3178
  ];

  const MONTHS = [
    'فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور',
    'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'
  ];

  // Index 0 is Saturday: the Persian week starts on Saturday.
  const WEEKDAYS = ['شنبه', 'یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه'];

  const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

  function div(a, b) { return ~~(a / b); }
  function mod(a, b) { return a - ~~(a / b) * b; }

  /** Returns {leap, gy, march} for a Jalali year; leap === 0 means a leap year. */
  function jalCal(jy) {
    const bl = BREAKS.length;
    const gy = jy + 621;
    let leapJ = -14;
    let jp = BREAKS[0];
    let jm = 0;
    let jump = 0;
    let leap = 0;

    if (jy < jp || jy >= BREAKS[bl - 1]) throw new Error('Invalid Jalaali year ' + jy);

    let i;
    for (i = 1; i < bl; i += 1) {
      jm = BREAKS[i];
      jump = jm - jp;
      if (jy < jm) break;
      leapJ = leapJ + div(jump, 33) * 8 + div(mod(jump, 33), 4);
      jp = jm;
    }
    let n = jy - jp;

    leapJ = leapJ + div(n, 33) * 8 + div(mod(n, 33) + 3, 4);
    if (mod(jump, 33) === 4 && jump - n === 4) leapJ += 1;

    const leapG = div(gy, 4) - div((div(gy, 100) + 1) * 3, 4) - 150;
    const march = 20 + leapJ - leapG;

    if (jump - n < 6) n = n - jump + div(jump + 4, 33) * 33;
    leap = mod(mod(n + 1, 33) - 1, 4);
    if (leap === -1) leap = 4;

    return { leap: leap, gy: gy, march: march };
  }

  function g2d(gy, gm, gd) {
    let d = div((gy + div(gm - 8, 6) + 100100) * 1461, 4)
      + div(153 * mod(gm + 9, 12) + 2, 5)
      + gd - 34840408;
    d = d - div(div(gy + 100100 + div(gm - 8, 6), 100) * 3, 4) + 752;
    return d;
  }

  function d2g(jdn) {
    let j = 4 * jdn + 139361631;
    j = j + div(div(4 * jdn + 183187720, 146097) * 3, 4) * 4 - 3908;
    const i = div(mod(j, 1461), 4) * 5 + 308;
    const gd = div(mod(i, 153), 5) + 1;
    const gm = mod(div(i, 153), 12) + 1;
    const gy = div(j, 1461) - 100100 + div(8 - gm, 6);
    return { gy: gy, gm: gm, gd: gd };
  }

  function j2d(jy, jm, jd) {
    const r = jalCal(jy);
    return g2d(r.gy, 3, r.march) + (jm - 1) * 31 - div(jm, 7) * (jm - 7) + jd - 1;
  }

  function d2j(jdn) {
    const gy = d2g(jdn).gy;
    let jy = gy - 621;
    const r = jalCal(jy);
    const jdn1f = g2d(gy, 3, r.march);
    let jd;
    let jm;
    let k = jdn - jdn1f;
    if (k >= 0) {
      if (k <= 185) {
        jm = 1 + div(k, 31);
        jd = mod(k, 31) + 1;
        return { jy: jy, jm: jm, jd: jd };
      }
      k -= 186;
    } else {
      jy -= 1;
      k += 179;
      if (r.leap === 1) k += 1;
    }
    jm = 7 + div(k, 30);
    jd = mod(k, 30) + 1;
    return { jy: jy, jm: jm, jd: jd };
  }

  function toJalaali(gy, gm, gd) {
    if (gy && typeof gy === 'object') return d2j(g2d(gy.gy, gy.gm, gy.gd));
    return d2j(g2d(gy, gm, gd));
  }

  function toGregorian(jy, jm, jd) {
    if (jy && typeof jy === 'object') return d2g(j2d(jy.jy, jy.jm, jy.jd));
    return d2g(j2d(jy, jm, jd));
  }

  function isLeapJalaaliYear(jy) {
    return jalCal(jy).leap === 0;
  }

  function jalaaliMonthLength(jy, jm) {
    if (jm <= 6) return 31;
    if (jm <= 11) return 30;
    return isLeapJalaaliYear(jy) ? 30 : 29;
  }

  function isValidJalaaliDate(jy, jm, jd) {
    return Number.isInteger(jy) && Number.isInteger(jm) && Number.isInteger(jd) &&
      jy >= BREAKS[0] && jy < BREAKS[BREAKS.length - 1] &&
      jm >= 1 && jm <= 12 && jd >= 1 && jd <= jalaaliMonthLength(jy, jm);
  }

  // --------------------------------------------------------------- date <-> parts
  function partsOf(value) {
    if (value == null || value === '') return null;
    let date;
    if (typeof value === 'string' && DATE_ONLY.test(value)) {
      const p = value.split('-').map(Number);
      date = new Date(p[0], p[1] - 1, p[2], 0, 0, 0, 0);
      if (date.getFullYear() !== p[0] || date.getMonth() !== p[1] - 1 || date.getDate() !== p[2]) return null;
    } else {
      date = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(date.getTime())) return null;
    }
    return toJalaali(date.getFullYear(), date.getMonth() + 1, date.getDate());
  }

  /** Builds a local Date from Jalali parts. Time defaults to local midnight. */
  function toDate(jy, jm, jd, hour, minute, second, ms) {
    const g = toGregorian(jy, jm, jd);
    return new Date(g.gy, g.gm - 1, g.gd, hour || 0, minute || 0, second || 0, ms || 0);
  }

  function isDateOnly(value) {
    return typeof value === 'string' && DATE_ONLY.test(value);
  }

  /** A stable `YYYY-MM-DD` key for the calendar day the Date falls on locally. */
  function toDateOnly(date) {
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  /** Parses a date-only key as local midnight; timestamps are rejected. */
  function fromDateOnly(value) {
    if (!isDateOnly(value)) return null;
    const p = value.split('-').map(Number);
    const d = new Date(p[0], p[1] - 1, p[2], 0, 0, 0, 0);
    if (d.getFullYear() !== p[0] || d.getMonth() !== p[1] - 1 || d.getDate() !== p[2]) return null;
    return d;
  }

  function startOfLocalDay(date) {
    const d = date instanceof Date ? new Date(date.getTime()) : new Date(date);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function endOfLocalDay(date) {
    const d = date instanceof Date ? new Date(date.getTime()) : new Date(date);
    d.setHours(23, 59, 59, 999);
    return d;
  }

  function weekdayIndex(date) {
    return (date.getDay() + 1) % 7;
  }

  // ------------------------------------------------------------------ formatting
  function pad2(n) { return String(n).padStart(2, '0'); }

  /** "۱۲ آذر ۱۴۰۴" */
  function formatDate(parts) {
    if (!parts) return '—';
    return U.toPersianDigits(String(parts.jd)) + ' ' + MONTHS[parts.jm - 1] + ' ' + U.toPersianDigits(String(parts.jy));
  }

  /** "سه‌شنبه ۱۲ آذر ۱۴۰۴" */
  function formatDateWithWeekday(parts, date) {
    if (!parts) return '—';
    const d = date || toDate(parts.jy, parts.jm, parts.jd);
    return WEEKDAYS[weekdayIndex(d)] + ' ' + formatDate(parts);
  }

  /** "۱۴:۳۰" */
  function formatTime(date) {
    if (!date) return '—';
    return U.toPersianDigits(pad2(date.getHours()) + ':' + pad2(date.getMinutes()));
  }

  /** "۱۲ آذر ۱۴۰۴، ساعت ۱۴:۳۰" */
  function formatDateTime(date) {
    if (!date) return '—';
    return formatDate(partsOf(date)) + '، ساعت ' + formatTime(date);
  }

  /** Editable input text: "۱۴۰۴/۰۹/۱۲" or "۱۴۰۴/۰۹/۱۲ ۱۴:۳۰". */
  function formatInput(parts, withTime, hour, minute) {
    if (!parts) return '';
    const base = U.toPersianDigits(
      String(parts.jy) + '/' + pad2(parts.jm) + '/' + pad2(parts.jd)
    );
    if (!withTime) return base;
    return base + ' ' + U.toPersianDigits(pad2(hour || 0) + ':' + pad2(minute || 0));
  }

  /** Parses typed Jalali text (Persian/Arabic/Latin digits, / - . separators). */
  function parseInput(text) {
    const raw = U.toLatinDigits(String(text == null ? '' : text)).trim();
    if (!raw) return null;
    const m = raw.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})(?:[\sT،]+(\d{1,2}):(\d{2}))?$/);
    if (!m) return null;
    const jy = Number(m[1]);
    const jm = Number(m[2]);
    const jd = Number(m[3]);
    if (!isValidJalaaliDate(jy, jm, jd)) return null;
    const hour = m[4] == null ? null : Number(m[4]);
    const minute = m[5] == null ? null : Number(m[5]);
    if (hour != null && (hour < 0 || hour > 23)) return null;
    if (minute != null && (minute < 0 || minute > 59)) return null;
    return { jy: jy, jm: jm, jd: jd, hour: hour, minute: minute };
  }

  /** Adds whole months, rolling the year over at either boundary. */
  function addMonths(jy, jm, delta) {
    const total = (jy * 12) + (jm - 1) + Number(delta || 0);
    const year = Math.floor(total / 12);
    const month = mod(total, 12) + 1;
    return { jy: year, jm: month };
  }

  CM.jalali = {
    BREAKS: BREAKS,
    MONTHS: MONTHS,
    WEEKDAYS: WEEKDAYS,
    jalCal: jalCal,
    toJalaali: toJalaali,
    toGregorian: toGregorian,
    isLeapJalaaliYear: isLeapJalaaliYear,
    jalaaliMonthLength: jalaaliMonthLength,
    isValidJalaaliDate: isValidJalaaliDate,
    partsOf: partsOf,
    toDate: toDate,
    isDateOnly: isDateOnly,
    toDateOnly: toDateOnly,
    fromDateOnly: fromDateOnly,
    startOfLocalDay: startOfLocalDay,
    endOfLocalDay: endOfLocalDay,
    weekdayIndex: weekdayIndex,
    formatDate: formatDate,
    formatDateWithWeekday: formatDateWithWeekday,
    formatTime: formatTime,
    formatDateTime: formatDateTime,
    formatInput: formatInput,
    parseInput: parseInput,
    addMonths: addMonths
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.jalali;
})(typeof window !== 'undefined' ? window : globalThis);
