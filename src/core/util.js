/*
 * Xdars — shared utilities.
 * No DOM access here: this module is also used by the Node test suite.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
  const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

  function toLatinDigits(value) {
    return String(value == null ? '' : value)
      .replace(/[۰-۹]/g, (d) => String(PERSIAN_DIGITS.indexOf(d)))
      .replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d)));
  }

  function toPersianDigits(value) {
    return toLatinDigits(value).replace(/[0-9]/g, (d) => PERSIAN_DIGITS[Number(d)]);
  }

  function faNum(value, options) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const opts = Object.assign({ maximumFractionDigits: 2 }, options || {});
    try {
      return n.toLocaleString('fa-IR', opts);
    } catch (err) {
      return toPersianDigits(String(n));
    }
  }

  function roundTo(value, digits) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    const factor = Math.pow(10, digits == null ? 2 : digits);
    return Math.round((n + Number.EPSILON) * factor) / factor;
  }

  function clamp(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function parseDate(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function isDateOnly(value) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  }

  /**
   * Date-only keys ("YYYY-MM-DD") are calendar days: they are read as local
   * midnight and never converted through UTC, so they cannot shift a day.
   */
  function parseDateOnly(value) {
    if (!isDateOnly(value)) return null;
    const p = value.split('-').map(Number);
    const d = new Date(p[0], p[1] - 1, p[2], 0, 0, 0, 0);
    if (d.getFullYear() !== p[0] || d.getMonth() !== p[1] - 1 || d.getDate() !== p[2]) return null;
    return d;
  }

  /** Stable `YYYY-MM-DD` key for the local calendar day of a Date/instant. */
  function toDateOnlyValue(value) {
    const d = parseDate(value);
    if (!d) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function startOfLocalDay(value) {
    const d = parseDate(value);
    if (!d) return null;
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function endOfLocalDay(value) {
    const d = parseDate(value);
    if (!d) return null;
    d.setHours(23, 59, 59, 999);
    return d;
  }

  /*
   * Jalali is the only calendar this app renders. There is deliberately no
   * Gregorian fallback: if the calendar core were ever missing, a placeholder
   * shows instead of a date in the wrong calendar, so the fault is visible
   * rather than silently shipping Gregorian text to the user.
   */
  function formatDate(value) {
    const J = CM.jalali;
    if (!J) return '—';
    // A date-only key is a calendar day, never a UTC instant: reading it as
    // local midnight keeps the same day in every timezone.
    const d = isDateOnly(value) ? parseDateOnly(value) : parseDate(value);
    return d ? J.formatDate(J.partsOf(d)) : '—';
  }

  function formatDateTime(value) {
    const J = CM.jalali;
    if (!J) return '—';
    if (isDateOnly(value)) return formatDate(value);
    const d = parseDate(value);
    return d ? J.formatDateTime(d) : '—';
  }

  function toLocalInputValue(value) {
    const d = parseDate(value);
    if (!d) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  // A whole-string ISO-8601 instant: date, time and an explicit zone. Anything
  // else — an identifier, a code, an IP, a token, ordinary prose — is not a
  // date and must never be rewritten as one.
  const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/;

  function isIsoTimestamp(value) {
    return typeof value === 'string' && ISO_TIMESTAMP.test(value) &&
      !Number.isNaN(new Date(value).getTime());
  }

  /**
   * Field names that carry a moment or a calendar day. The suffix must be a
   * camelCase or snake_case marker, so an ordinary word ending in the same
   * letters (`format`, `chat`) is never treated as a date.
   */
  const DATE_KEY_SUFFIX = /((At|Date|Day|Time|Since|Until|From|To|Expires|Expiry|Deadline)|(_at|_date|_day|_time|_from|_to|_since|_until))$/;

  function isDateKey(key) {
    return DATE_KEY_SUFFIX.test(String(key == null ? '' : key));
  }

  /**
   * One primitive metadata value as display text. A full ISO instant always
   * renders in Jalali; a bare `YYYY-MM-DD` day only when its field is named
   * like a date. Everything else is returned exactly as stored, so the record
   * stays auditable and nothing is misread.
   */
  function formatMetaString(value, key) {
    if (isIsoTimestamp(value)) return formatDateTime(value);
    if (isDateKey(key) && isDateOnly(value) && parseDateOnly(value)) return formatDate(value);
    return value;
  }

  // Nested metadata is walked a bounded number of levels: a pathological or
  // deeply recursive payload must never turn into an unbounded walk. Anything
  // deeper, and any cycle, shows an ellipsis instead.
  const META_MAX_DEPTH = 6;
  const META_OMITTED = '…';

  /**
   * One metadata value converted for display while keeping its JSON shape.
   * Every ISO-8601 instant is converted at any depth; a bare calendar day only
   * under a field named like a date. Nothing is mutated — a new structure is
   * built, so the API record stays exactly as stored.
   */
  function convertMetaValue(value, key, depth, ancestors) {
    if (value == null) return null;
    if (typeof value === 'string') return formatMetaString(value, key);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? '—' : formatDateTime(value.toISOString());
    }
    if (typeof value !== 'object') return String(value);
    if (depth >= META_MAX_DEPTH || ancestors.has(value)) return META_OMITTED;
    ancestors.add(value);
    let converted;
    if (Array.isArray(value)) {
      // Items carry the name of the field they sit in: a list of calendar days
      // under a date-named field is still that field's data.
      converted = value.map((item) => convertMetaValue(item, key, depth + 1, ancestors));
    } else {
      converted = {};
      Object.keys(value).forEach((childKey) => {
        converted[childKey] = convertMetaValue(value[childKey], childKey, depth + 1, ancestors);
      });
    }
    ancestors.delete(value);
    return converted;
  }

  /**
   * Display text for one metadata value (audit metadata, JSON details).
   * Objects and arrays keep their structure, printed indented, with every
   * ISO-8601 instant converted to Jalali at any depth. Identifiers, codes, IPs,
   * tokens and ordinary text stay byte-for-byte as stored.
   */
  function formatMetaValue(value, key) {
    if (value == null) return '—';
    if (typeof value === 'string') return formatMetaString(value, key) || '—';
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (typeof value !== 'object') return String(value);
    try {
      return JSON.stringify(convertMetaValue(value, key, 0, new Set()), null, 2);
    } catch (error) {
      return String(value);
    }
  }

  /** `1405-09-27` — a filename-safe Jalali stamp with Latin digits. */
  function jalaliFileStamp(value) {
    const d = parseDate(value || new Date());
    if (!d) return '';
    const J = CM.jalali;
    // No calendar core, no stamp. An empty suffix is visible and harmless;
    // a Gregorian date here would quietly put the wrong calendar in a name.
    if (!J) return '';
    const parts = J.partsOf(d);
    if (!parts) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return parts.jy + '-' + pad(parts.jm) + '-' + pad(parts.jd);
  }

  function fromLocalInputValue(value) {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  function durationLabel(minutes) {
    const n = Number(minutes);
    if (!Number.isFinite(n) || n <= 0) return 'بدون محدودیت';
    return faNum(n) + ' دقیقه';
  }

  function formatClock(totalSeconds) {
    const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return toPersianDigits(String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0'));
  }

  /**
   * Normalizes a free-text answer for comparison. Every option is explicit so the
   * teacher can see exactly which equivalences are applied during auto-grading.
   */
  function normalizeAnswer(input, options) {
    const o = Object.assign(
      { whitespace: true, persian: true, caseInsensitive: true, digits: true, punctuation: true, diacritics: true },
      options || {}
    );
    let s = String(input == null ? '' : input);
    if (o.digits) s = toLatinDigits(s);
    if (o.persian) {
      s = s
        .replace(/[يى]/g, 'ی')
        .replace(/ك/g, 'ک')
        .replace(/[ةۀ]/g, 'ه')
        .replace(/[أإآٱ]/g, 'ا')
        .replace(/ؤ/g, 'و')
        .replace(/ئ/g, 'ی');
    }
    if (o.diacritics) s = s.replace(/[\u064B-\u0652\u0670\u0640]/g, '');
    s = s.replace(/[\u200c\u200d\u200e\u200f]/g, ' ');
    if (o.punctuation) s = s.replace(/[.,،؛;:!?؟«»"'`()\[\]{}…٬]/g, ' ');
    if (o.whitespace) s = s.replace(/\s+/g, ' ').trim();
    if (o.caseInsensitive) s = s.toLowerCase();
    return s;
  }

  function normalizeSearch(value) {
    return normalizeAnswer(value, { punctuation: false });
  }

  /** Coerces any value to safe display text: strips control characters and caps length. */
  function safeText(value, maxLength) {
    const limit = maxLength == null ? 2000 : maxLength;
    let s = String(value == null ? '' : value);
    s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    s = s.replace(/\r\n?/g, '\n');
    s = s.trim();
    return s.length > limit ? s.slice(0, limit) : s;
  }

  function safeId(value) {
    const s = String(value == null ? '' : value).trim();
    return /^[A-Za-z0-9_-]{1,80}$/.test(s) ? s : null;
  }

  function uid(prefix) {
    const rand = root.crypto && typeof root.crypto.randomUUID === 'function'
      ? root.crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 12);
    return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + rand;
  }

  function deepClone(value) {
    if (value == null) return value;
    if (typeof structuredClone === 'function') {
      try {
        return structuredClone(value);
      } catch (err) {
        /* fall through to JSON clone */
      }
    }
    return JSON.parse(JSON.stringify(value));
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  /** Keeps every unknown field from `raw` and applies the known fields on top. */
  function mergeKeepUnknown(raw, known) {
    return Object.assign({}, isPlainObject(raw) ? raw : {}, known || {});
  }

  function sortBy(list, keyFn) {
    return list.slice().sort((a, b) => {
      const ka = keyFn(a);
      const kb = keyFn(b);
      if (ka < kb) return -1;
      if (ka > kb) return 1;
      return 0;
    });
  }

  function uniqueBy(list, keyFn) {
    const seen = new Set();
    const out = [];
    list.forEach((item) => {
      const key = keyFn(item);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(item);
    });
    return out;
  }

  function sum(list, fn) {
    return list.reduce((acc, item) => acc + (Number(fn ? fn(item) : item) || 0), 0);
  }

  // A cell that starts with = + - @ is executed as a formula by Excel/Sheets
  // (CSV formula injection). Spreadsheets ignore leading whitespace and control
  // characters when they decide that, so the check runs on the trimmed probe,
  // not on the first raw character. Text cells are prefixed with an apostrophe
  // so the value stays readable but is never evaluated.
  const CSV_FORMULA_PREFIX = /^[=+\-@]/;
  const CSV_LEADING_NOISE = /^[\s\u0000-\u001f\u007f]+/;

  function csvCell(value) {
    let text = value == null ? '' : String(value);
    if (typeof value === 'string') {
      const probe = text.replace(CSV_LEADING_NOISE, '');
      if (probe && CSV_FORMULA_PREFIX.test(probe)) text = "'" + text;
    }
    return '"' + text.replace(/"/g, '""') + '"';
  }

  function toCsv(rows) {
    return '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
  }

  function debounce(fn, wait) {
    let timer = null;
    const wrapped = function () {
      const args = arguments;
      const ctx = this;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn.apply(ctx, args);
      }, wait || 300);
    };
    wrapped.cancel = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    wrapped.flush = function () {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
      fn.apply(this, arguments);
    };
    return wrapped;
  }

  class AppError extends Error {
    constructor(code, message, details) {
      super(message);
      this.name = 'AppError';
      this.code = code || 'APP_ERROR';
      this.details = details || null;
    }
  }

  function fail(code, message, details) {
    throw new AppError(code, message, details);
  }

  function assert(condition, code, message, details) {
    if (!condition) fail(code, message, details);
  }

  CM.util = {
    PERSIAN_DIGITS,
    toLatinDigits,
    toPersianDigits,
    faNum,
    roundTo,
    clamp,
    nowIso,
    parseDate,
    isDateOnly,
    parseDateOnly,
    toDateOnlyValue,
    startOfLocalDay,
    endOfLocalDay,
    formatDate,
    formatDateTime,
    toLocalInputValue,
    fromLocalInputValue,
    isIsoTimestamp,
    isDateKey,
    formatMetaValue,
    jalaliFileStamp,
    durationLabel,
    formatClock,
    normalizeAnswer,
    normalizeSearch,
    safeText,
    safeId,
    uid,
    deepClone,
    isPlainObject,
    mergeKeepUnknown,
    sortBy,
    uniqueBy,
    sum,
    csvCell,
    toCsv,
    debounce,
    AppError,
    fail,
    assert
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.util;
})(typeof window !== 'undefined' ? window : globalThis);
