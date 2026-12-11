/*
 * Content duplicate detection — pure helpers.
 *
 * One rule set for questions, exams and games. The server owns every decision
 * (which row is canonical, what is withdrawn, what is only reported); this
 * module only normalizes text, canonicalizes content and measures similarity,
 * so the exact same rules are used by the API, the standalone build and the
 * tests.
 *
 * Two levels exist and they never mix:
 *   exact   — the canonical JSON of the content is byte-identical. The newer
 *             copy is withdrawn from the public bank automatically.
 *   similar — the token sets overlap at or above SIMILAR_THRESHOLD. Nothing is
 *             withdrawn; the pair is reported to an administrator.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  /** At or above this token overlap a pair is reported as probably duplicate. */
  const SIMILAR_THRESHOLD = 0.8;
  /** Below this the pair is not even worth a report. */
  const REPORT_THRESHOLD = 0.6;
  /** How many public rows of one kind are compared for similarity. */
  const MAX_CANDIDATES = 200;

  const KINDS = ['question', 'exam', 'game'];
  const KIND_LABELS = { question: 'سؤال', exam: 'آزمون', game: 'بازی' };
  const MATCH_LABELS = { exact: 'تکراری دقیق', similar: 'مشابه' };
  const METRIC_LABELS = { 'sha256-canonical-json': 'هش محتوای کانونی', 'token-jaccard': 'هم‌پوشانی واژه‌ها' };
  const STATUS_LABELS = {
    auto_withdrawn: 'از بانک عمومی خارج شد',
    reported: 'در انتظار بررسی ادمین',
    dismissed: 'بررسی و رد شد'
  };
  const STATUS_TONES = { auto_withdrawn: 'orange', reported: 'violet', dismissed: 'gray' };

  const ARABIC_FORMS = [
    [/[\u0623\u0625\u0622]/g, '\u0627'], // أ إ آ → ا
    [/\u064A/g, '\u06CC'], // ي → ی
    [/\u0643/g, '\u06A9'], // ك → ک
    [/\u0629/g, '\u0647'], // ة → ه
    [/[\u064B-\u0652\u0670]/g, ''], // diacritics
    [/\u0640/g, ''] // tatweel
  ];

  /** Text form used for comparison: no Arabic/Persian spelling noise. */
  function normalize(value) {
    let text = String(value == null ? '' : value);
    if (typeof text.normalize === 'function') text = text.normalize('NFKC');
    text = text.replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, '');
    ARABIC_FORMS.forEach(([pattern, replacement]) => {
      text = text.replace(pattern, replacement);
    });
    return text
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .toLowerCase()
      .trim()
      .replace(/\s+/g, ' ');
  }

  function tokens(value) {
    const clean = normalize(value);
    return clean ? clean.split(' ') : [];
  }

  /** Deep, key-sorted, normalized copy: equal content → equal JSON. */
  function canonicalize(value) {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
      const out = {};
      Object.keys(value)
        .sort()
        .forEach((key) => {
          if (value[key] !== undefined && value[key] !== null) out[key] = canonicalize(value[key]);
        });
      return out;
    }
    if (typeof value === 'string') return normalize(value);
    return value;
  }

  function canonicalJson(value) {
    return JSON.stringify(canonicalize(value));
  }

  /** Jaccard overlap of the two token sets, 0…1. */
  function similarity(left, right) {
    const a = new Set(tokens(left));
    const b = new Set(tokens(right));
    if (!a.size || !b.size) return 0;
    let shared = 0;
    a.forEach((token) => {
      if (b.has(token)) shared += 1;
    });
    return shared / (a.size + b.size - shared);
  }

  /** The pair class for a similarity score, or '' when nothing is reported. */
  function classifySimilarity(score) {
    const value = Number(score) || 0;
    if (value >= SIMILAR_THRESHOLD) return 'similar';
    if (value >= REPORT_THRESHOLD) return 'near';
    return '';
  }

  function kindLabel(kind) {
    return KIND_LABELS[kind] || String(kind || '');
  }

  function matchLabel(match) {
    return MATCH_LABELS[match] || String(match || '');
  }

  function metricLabel(metric) {
    return METRIC_LABELS[metric] || String(metric || '');
  }

  function statusLabel(status) {
    return STATUS_LABELS[status] || String(status || '');
  }

  function statusTone(status) {
    return STATUS_TONES[status] || 'gray';
  }

  /** One sentence an administrator reads in the audit list. */
  function findingSentence(finding) {
    const row = finding || {};
    const score = Math.round((Number(row.score) || 0) * 100);
    if (row.matchType === 'exact') {
      return kindLabel(row.kind) + ' «' + (row.duplicateTitle || '') + '» با «' + (row.canonicalTitle || '') + '» یکسان است.';
    }
    return (
      kindLabel(row.kind) +
      ' «' +
      (row.duplicateTitle || '') +
      '» با «' +
      (row.canonicalTitle || '') +
      '» حدود ' +
      score +
      '٪ هم‌پوشانی دارد.'
    );
  }

  CM.dedup = {
    KINDS,
    KIND_LABELS,
    MATCH_LABELS,
    STATUS_LABELS,
    SIMILAR_THRESHOLD,
    REPORT_THRESHOLD,
    MAX_CANDIDATES,
    normalize,
    tokens,
    canonicalize,
    canonicalJson,
    similarity,
    classifySimilarity,
    kindLabel,
    matchLabel,
    metricLabel,
    statusLabel,
    statusTone,
    findingSentence
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.dedup;
})(typeof window !== 'undefined' ? window : globalThis);
