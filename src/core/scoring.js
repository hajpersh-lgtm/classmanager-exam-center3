/*
 * Exam scoring rules shared by the CMQ import, the exam builder and the tests.
 *
 * Four separate ideas live here:
 *   - reading a score that came from a package (exact, never rounded),
 *   - a split the teacher explicitly asks for (even, by complexity, or the
 *     current proportions spread over the remaining points),
 *   - the proportional rebalancing of the adjustable questions after the
 *     teacher edits one score. A score stated by the PDF, or one on a question
 *     the teacher already approved, is locked and is never touched by any of
 *     these helpers.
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
    if (!Number.isFinite(number) || number < MIN_POINTS || number > MAX_POINTS) {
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

  /**
   * How much work one question is worth, relative to a plain single-choice
   * question. A type that needs a written or multi-part answer weighs more than
   * a one-letter choice, a harder level weighs more than an easy one, and a
   * longer expected answer weighs more than a one-word answer. The weights only
   * decide the proportions: the exact target comes from `allocate`.
   */
  const TYPE_WEIGHTS = {
    essay: 2.5,
    matching: 1.6,
    multi: 1.3,
    numeric: 1.2,
    short: 1.2,
    mcq: 1,
    fill: 1,
    tf: 0.8,
    unsupported: 1
  };
  const DIFFICULTY_WEIGHTS = { 'آسان': 0.8, 'متوسط': 1, 'سخت': 1.4 };

  /** The expected answer's length, from whatever the draft carries. */
  function answerLength(row) {
    const source = row || {};
    if (source.answer != null) return String(source.answer).length;
    const parts = [];
    if (source.explanation) parts.push(String(source.explanation));
    if (Array.isArray(source.acceptedAnswers)) parts.push(source.acceptedAnswers.join(' '));
    return parts.join(' ').length;
  }

  function complexityWeight(row) {
    const source = row || {};
    const type = String(source.type || '');
    const base = TYPE_WEIGHTS[type] != null ? TYPE_WEIGHTS[type] : 1;
    const difficulty = DIFFICULTY_WEIGHTS[source.difficulty] != null ? DIFFICULTY_WEIGHTS[source.difficulty] : 1;
    const length = answerLength(source);
    const volume = length >= 240 ? 1.3 : length >= 120 ? 1.15 : length >= 40 ? 1.05 : 1;
    return U.roundTo(base * difficulty * volume, 3);
  }

  /**
   * Shares `target` over the adjustable rows in proportion to `weightOf`.
   *
   * A locked row (a PDF score, or a question the teacher already approved) is
   * never touched: its value stays exactly as it was and only the remainder is
   * shared. Every adjustable value stays inside [MIN_POINTS, MAX_POINTS] and the
   * total lands exactly on the target, to the cent.
   */
  function allocate(rows, target, weightOf) {
    const list = (rows || []).map((row) => Object.assign({}, row, {
      points: Number(row && row.points),
      locked: !!(row && row.locked)
    }));
    const total = Number(target);
    if (!Number.isFinite(total) || total <= 0) return { ok: false, reason: 'TARGET_INVALID' };

    const adjustable = [];
    let fixedPoints = 0;
    list.forEach((row, index) => {
      if (row.locked) fixedPoints += Number(row.points) || 0;
      else adjustable.push(index);
    });
    if (!adjustable.length) return { ok: false, reason: 'NO_ADJUSTABLE' };

    const minCents = toCents(MIN_POINTS);
    const maxCents = toCents(MAX_POINTS);
    // Locked values keep their exact score, so the adjustable cents are measured
    // against the exact remainder instead of a rounded one.
    const remaining = Math.round((total - fixedPoints) * 100);
    if (remaining < minCents * adjustable.length) return { ok: false, reason: 'TARGET_TOO_LOW' };
    if (remaining > maxCents * adjustable.length) return { ok: false, reason: 'TARGET_TOO_HIGH' };

    const weights = adjustable.map((index) => Math.max(Number(weightOf(list[index])) || 0, 0.01));
    const alloc = distribute(remaining, weights, minCents, maxCents);
    if (!alloc) return { ok: false, reason: 'TARGET_TOO_LOW' };

    const out = list.map((row) => Object.assign({}, row));
    adjustable.forEach((index, position) => {
      out[index].points = alloc[position] / 100;
    });
    return { ok: true, rows: out, total: U.roundTo(total, 2), adjustable: adjustable.length, fixed: list.length - adjustable.length };
  }

  /** Suggested split: essay and multi-part questions carry more than a short test item. */
  function allocateByComplexity(rows, target) {
    return allocate(rows, target, complexityWeight);
  }

  /** Keeps the current proportions of the unlocked rows and lands them on `target`. */
  function redistributeRemaining(rows, target) {
    return allocate(rows, target, (row) => Math.max(toCents(row && row.points), toCents(MIN_POINTS)));
  }

  /** The split a teacher asks for explicitly: every unlocked row gets the same share. */
  function allocateEven(rows, target) {
    return allocate(rows, target, () => 1);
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
    complexityWeight,
    allocateByComplexity,
    redistributeRemaining,
    allocateEven,
    suggestionPrompt,
    readSuggestion
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.scoring;
})(typeof window !== 'undefined' ? window : globalThis);
