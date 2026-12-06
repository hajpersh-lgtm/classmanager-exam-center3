/*
 * Exam scoring rules shared by the CMQ import, the exam builder and the tests.
 *
 * Three separate ideas live here:
 *   - reading a score that came from a package (exact, never rounded),
 *   - an even split the teacher explicitly asks for,
 *   - the proportional rebalancing of the adjustable questions after the
 *     teacher edits one score. A score stated by the PDF is locked and is
 *     never touched by either helper.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;

  const MIN_POINTS = 0.25;
  const MAX_POINTS = 100;
  const DEFAULT_TOTAL = 20;

  /**
   * How a question's score was decided. Only `pdf` is locked: a value the
   * source document stated is preserved exactly and never rebalanced.
   */
  const SCORE_STATES = ['pdf', 'teacher', 'suggested', 'missing', 'invalid'];

  /**
   * Reads a score without changing it. `state` is `ok` only for a usable
   * number; `missing` and `invalid` stay distinct so the teacher gets the
   * right message instead of a silent fallback.
   */
  function readScore(value) {
    if (value === null || value === undefined || value === '') return { state: 'missing', value: null, raw: value };
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0 || number > MAX_POINTS) {
      return { state: 'invalid', value: null, raw: value };
    }
    return { state: 'ok', value: number, raw: value };
  }

  function toCents(points) {
    return Math.round(Number(points) * 100);
  }

  /** The displayed total: the sum of the question points, rounded for display. */
  function totalOf(rows) {
    return U.roundTo((rows || []).reduce((sum, row) => sum + (Number(row && row.points) || 0), 0), 2);
  }

  /**
   * Even split of `target` in 0.25 steps. The teacher asks for this explicitly;
   * nothing here runs on its own.
   */
  function evenSplit(target, count) {
    const total = Number(target);
    const n = Number(count);
    if (!Number.isFinite(total) || total <= 0) return { ok: false, reason: 'TARGET_INVALID' };
    if (!Number.isInteger(n) || n <= 0) return { ok: false, reason: 'NO_QUESTIONS' };
    const quarters = Math.round(total * 4);
    if (Math.abs(quarters - total * 4) > 1e-9) return { ok: false, reason: 'TARGET_NOT_QUARTER' };
    if (quarters < n) return { ok: false, reason: 'TARGET_TOO_LOW' };
    if (quarters > n * MAX_POINTS * 4) return { ok: false, reason: 'TARGET_TOO_HIGH' };
    const per = Math.floor(quarters / n);
    const remainder = quarters - per * n;
    const points = [];
    for (let index = 0; index < n; index += 1) {
      points.push((per + (index < remainder ? 1 : 0)) / 4);
    }
    return { ok: true, points: points };
  }

  /**
   * Distributes `totalCents` over the adjustable rows in proportion to their
   * current points, keeping every value inside [MIN_POINTS, MAX_POINTS] and
   * making the sum exact to the cent.
   */
  function distribute(totalCents, weights, minCents, maxCents) {
    const count = weights.length;
    const weightSum = weights.reduce((sum, weight) => sum + weight, 0) || count;
    const shares = weights.map((weight) => (totalCents * weight) / weightSum);
    const alloc = shares.map((share) => Math.min(maxCents, Math.max(minCents, Math.round(share))));
    let diff = totalCents - alloc.reduce((sum, value) => sum + value, 0);
    let guard = 0;
    while (diff !== 0 && guard < 200000) {
      guard += 1;
      let pick = -1;
      let best = -Infinity;
      alloc.forEach((value, index) => {
        const room = diff > 0 ? maxCents - value : value - minCents;
        if (room <= 0) return;
        // Prefer the largest fractional share, then the row with most room.
        const fraction = shares[index] - Math.floor(shares[index]);
        const score = (diff > 0 ? fraction : 1 - fraction) + room / (maxCents || 1);
        if (score > best) {
          best = score;
          pick = index;
        }
      });
      if (pick < 0) return null;
      alloc[pick] += diff > 0 ? 1 : -1;
      diff += diff > 0 ? -1 : 1;
    }
    return diff === 0 ? alloc : null;
  }

  /**
   * Rebalances every adjustable row after `editedIndex` was set by the teacher,
   * so the total lands exactly on `target`.
   *
   * A row is adjustable unless it is locked (a score stated by the PDF) or it
   * is the row the teacher just edited. When the bounds make the target
   * unreachable, nothing is changed and the reason tells the caller what to
   * explain to the teacher.
   */
  function rebalance(rows, editedIndex, target) {
    // Every other field of a row (its question id, for example) is carried
    // through untouched; only the points of the adjustable rows change.
    const list = (rows || []).map((row) => Object.assign({}, row, {
      points: Number(row && row.points),
      locked: !!(row && row.locked)
    }));
    const index = Number(editedIndex);
    const total = Number(target);
    if (!Number.isFinite(total) || total <= 0) return { ok: false, reason: 'TARGET_INVALID' };
    if (!list[index] || !(list[index].points > 0)) return { ok: false, reason: 'EDITED_INVALID' };

    const adjustable = [];
    let fixedPoints = 0;
    list.forEach((row, rowIndex) => {
      if (rowIndex === index || row.locked) fixedPoints += Number(row.points) || 0;
      else adjustable.push(rowIndex);
    });
    if (!adjustable.length) return { ok: false, reason: 'NO_ADJUSTABLE' };

    const minCents = toCents(MIN_POINTS);
    const maxCents = toCents(MAX_POINTS);
    // Fixed rows keep their exact value, so the adjustable cents are measured
    // against the exact remainder. Rounding each fixed score to cents first
    // would let the final total drift from the target by up to half a cent per
    // locked (PDF) score.
    const remaining = Math.round((total - fixedPoints) * 100);
    if (remaining < minCents * adjustable.length) return { ok: false, reason: 'TARGET_TOO_LOW' };
    if (remaining > maxCents * adjustable.length) return { ok: false, reason: 'TARGET_TOO_HIGH' };

    const weights = adjustable.map((rowIndex) => Math.max(toCents(list[rowIndex].points), minCents));
    const alloc = distribute(remaining, weights, minCents, maxCents);
    if (!alloc) return { ok: false, reason: 'TARGET_TOO_LOW' };

    const out = list.map((row) => Object.assign({}, row));
    adjustable.forEach((rowIndex, position) => {
      out[rowIndex].points = alloc[position] / 100;
    });
    return { ok: true, rows: out };
  }

  /** Human-readable answer of a draft, for the AI score prompt only. */
  function answerSummary(question) {
    const q = question || {};
    switch (q.type) {
      case 'mcq': {
        const option = (q.options || [])[Number(q.correct)];
        return option != null ? String(option) : '—';
      }
      case 'multi':
        return (q.correctIndexes || [])
          .map((index) => (q.options || [])[Number(index)])
          .filter((option) => option != null)
          .join(' / ') || '—';
      case 'tf':
        return q.correct === true ? 'درست' : 'نادرست';
      case 'numeric':
        return q.numericAnswer == null ? '—' : String(q.numericAnswer);
      case 'short':
      case 'fill':
        return (q.acceptedAnswers || []).join(' / ') || '—';
      case 'matching':
        return (q.pairs || []).map((pair) => pair.left + ' = ' + pair.right).join(' / ') || '—';
      default:
        return '—';
    }
  }

  /** Prompt for the existing AI gateway; it never runs without a teacher action. */
  function suggestionPrompt(question) {
    const q = question || {};
    const labels = (CM.schema && CM.schema.QUESTION_TYPES) || {};
    const typeLabel = labels[q.type] ? labels[q.type].label : (q.type || 'نامشخص');
    const lines = [
      'بارم پیشنهادی این سؤال امتحانی را تعیین کن.',
      'نوع سؤال: ' + typeLabel,
      'سطح دشواری: ' + (q.difficulty || 'نامشخص'),
      'متن سؤال: ' + String(q.text || '').slice(0, 1200),
      'گزینه‌ها: ' + ((q.options || []).join(' / ') || '—'),
      'پاسخ مورد انتظار: ' + answerSummary(q),
      'قاعده: بارم باید عددی بین ۰٫۲۵ و ۱۰۰ باشد و با سختی و حجم پاسخ هم‌خوان باشد.'
    ];
    return {
      system: 'تو یک معلم باتجربه هستی. فقط یک شیء JSON به شکل {"points": number} برگردان و هیچ متن دیگری ننویس.',
      prompt: lines.join('\n')
    };
  }

  const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
  const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

  function toLatinDigits(text) {
    return String(text == null ? '' : text)
      .replace(/[۰-۹]/g, (digit) => String(PERSIAN_DIGITS.indexOf(digit)))
      .replace(/[٠-٩]/g, (digit) => String(ARABIC_DIGITS.indexOf(digit)))
      .replace(/٫/g, '.');
  }

  /** Reads the number out of an AI reply, or null when it is unusable. */
  function readSuggestion(text) {
    const raw = toLatinDigits(text);
    let candidate = null;
    try {
      const json = JSON.parse(raw);
      if (json && typeof json === 'object') candidate = json.points != null ? json.points : json.score;
    } catch (error) {
      candidate = null;
    }
    if (candidate == null) {
      const match = raw.match(/\d+(?:[.,]\d+)?/);
      if (match) candidate = Number(match[0].replace(',', '.'));
    }
    const parsed = readScore(candidate);
    return parsed.state === 'ok' ? parsed.value : null;
  }

  CM.scoring = {
    MIN_POINTS,
    MAX_POINTS,
    DEFAULT_TOTAL,
    SCORE_STATES,
    readScore,
    totalOf,
    evenSplit,
    rebalance,
    suggestionPrompt,
    readSuggestion
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.scoring;
})(typeof window !== 'undefined' ? window : globalThis);
