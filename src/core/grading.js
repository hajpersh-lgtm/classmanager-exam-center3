/*
 * Grading engine: deterministic auto-grading, manual grading with atomic
 * validation, and result calculation.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;
  const S = CM.schema;

  function isAnswered(value) {
    if (value == null) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    if (typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'object') {
      // A grouped true/false answer is a statement map: an empty map, or one
      // holding only blanks, is an unanswered question.
      const nested = value.statements && typeof value.statements === 'object' && !Array.isArray(value.statements)
        ? value.statements
        : value;
      return Object.keys(nested).some((key) => nested[key] != null && String(nested[key]).trim() !== '');
    }
    return false;
  }

  function normalizeSettings(settings) {
    return Object.assign({}, S.defaultGradingSettings(), settings || {});
  }

  /**
   * Parses a numeric answer typed by a student: Persian/Arabic digits, the
   * Persian decimal separator, spaces and thousands separators are normalized
   * before comparison. Returns null when the text is not a plain number.
   */
  function parseNumericAnswer(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (value == null) return null;
    let text = U.toLatinDigits(String(value)).trim();
    if (!text) return null;
    text = text.replace(/[\s\u200c\u200d\u200e\u200f]/g, '').replace(/٬/g, '').replace(/٫/g, '.');
    if (text.indexOf('.') < 0 && text.indexOf(',') >= 0) {
      // "1,234" is a thousands-separated integer; "1,5" is a decimal comma.
      if (/^\d{1,3}(,\d{3})+$/.test(text)) text = text.replace(/,/g, '');
      else text = text.replace(/,/g, '.');
    } else {
      text = text.replace(/,/g, '');
    }
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(text)) return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  }

  function normalizedIndexSet(input) {
    const list = Array.isArray(input) ? input : [];
    const set = new Set();
    list.forEach((value) => {
      const n = Number(value);
      if (Number.isInteger(n) && n >= 0) set.add(n);
    });
    return set;
  }

  function acceptedList(question) {
    if (Array.isArray(question.acceptedAnswers) && question.acceptedAnswers.length) return question.acceptedAnswers;
    if (typeof question.accepted === 'string' && question.accepted.trim()) {
      return question.accepted.split(/\r?\n|\|/).map((x) => x.trim()).filter(Boolean);
    }
    return [];
  }

  /**
   * A true/false answer the student gave for one statement: `true`, `false` or
   * null when the statement was left blank.
   */
  function statementValue(value) {
    if (value === true || value === 'true' || value === 'درست') return true;
    if (value === false || value === 'false' || value === 'نادرست') return false;
    return null;
  }

  /**
   * Grouped true/false: every statement is answered, scored and reported on its
   * own, and the question earns the sum of its statements' marks. A statement
   * the student left blank earns nothing but never removes another statement's
   * credit, so partial knowledge is scored honestly.
   */
  function gradeStatements(question, answer) {
    const listed = (Array.isArray(question.statements) ? question.statements : [])
      .filter((statement) => statement && typeof statement === 'object');
    const statements = listed.filter((statement) => statement.id);
    // A statement with no boolean answer has no key to grade against; reading a
    // missing key as «نادرست» would award the mark for the wrong answer, so the
    // question waits for the teacher instead.
    if (statements.some((statement) => typeof statement.correct !== 'boolean')) {
      return { auto: false, isCorrect: null, earned: 0, requiresManual: true };
    }
    if (!statements.length) {
      // A statement list whose rows carry no id is a corrupted question: it can
      // not be graded statement by statement, and reading it as one boolean
      // claim would grade it against a key it does not have. It waits for the
      // teacher instead.
      return listed.length ? { auto: false, isCorrect: null, earned: 0, requiresManual: true } : null;
    }
    const source = answer && typeof answer === 'object' && !Array.isArray(answer) ? answer : {};
    const map = source.statements && typeof source.statements === 'object' && !Array.isArray(source.statements)
      ? source.statements
      : source;
    let earned = 0;
    let answered = 0;
    let allCorrect = true;
    const rows = statements.map((statement) => {
      const points = Number(statement.points) || 0;
      const given = statementValue(map[statement.id]);
      const ok = given != null && (statement.correct === true) === given;
      if (given != null) answered += 1;
      if (!ok) allCorrect = false;
      const statementEarned = ok ? points : 0;
      earned += statementEarned;
      return {
        id: statement.id,
        points: U.roundTo(points, 2),
        answer: given,
        isCorrect: ok,
        earned: U.roundTo(statementEarned, 2)
      };
    });
    return {
      auto: true,
      isCorrect: allCorrect && answered > 0,
      // Every statement mark is a whole quarter, so their sum is one too; the
      // rounding here only protects a legacy snapshot with a stray decimal.
      earned: Math.min(U.roundTo(Number(question.points) || 0, 2), U.roundTo(CM.scoring.roundToQuarter(earned), 2)),
      requiresManual: false,
      statements: rows
    };
  }

  /*
   * A near answer is a short/fill answer that misses the exact match but covers
   * enough of the accepted answer to be worth a teacher's look.
   *
   * The evidence has to be measurable and repeatable: the accepted answer is
   * broken into its meaningful words (a stopword such as «و» or a suffix such
   * as «های» decides nothing), and every one of those words is looked for in
   * the student's answer — verbatim, inside a longer word («مکان» in «مکانه»),
   * or as a close variant by character-bigram overlap. The share of covered
   * words is the coverage; below `NEAR_COVERAGE` the answer is simply wrong and
   * stays wrong, so an unrelated answer never raises a review flag.
   */
  const NEAR_STOPWORDS = new Set([
    'و', 'از', 'به', 'در', 'با', 'که', 'را', 'یا', 'بر', 'تا', 'ها', 'های', 'می', 'این', 'آن', 'است', 'بود', 'هر', 'یک'
  ]);
  const NEAR_WORD_SIMILARITY = 0.55;
  const NEAR_COVERAGE = 0.5;

  function meaningfulWords(text) {
    return String(text == null ? '' : text)
      .split(' ')
      .map((word) => word.trim())
      .filter((word) => word.length >= 2 && !NEAR_STOPWORDS.has(word));
  }

  /** Dice coefficient over character bigrams: how much two words share, 0..1. */
  function bigramSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const grams = new Map();
    for (let i = 0; i < a.length - 1; i += 1) {
      const gram = a.slice(i, i + 2);
      grams.set(gram, (grams.get(gram) || 0) + 1);
    }
    let shared = 0;
    for (let i = 0; i < b.length - 1; i += 1) {
      const gram = b.slice(i, i + 2);
      const left = grams.get(gram) || 0;
      if (left > 0) {
        grams.set(gram, left - 1);
        shared += 1;
      }
    }
    return (2 * shared) / (a.length - 1 + b.length - 1);
  }

  function wordMatches(target, said) {
    if (!target || !said) return false;
    if (target === said) return true;
    if (target.length >= 3 && said.length >= 3 && (target.indexOf(said) >= 0 || said.indexOf(target) >= 0)) return true;
    return bigramSimilarity(target, said) >= NEAR_WORD_SIMILARITY;
  }

  /** How much of the accepted answer the student's answer covers, 0..1. */
  function nearCoverage(accepted, given) {
    const target = meaningfulWords(accepted);
    const said = meaningfulWords(given);
    if (!target.length || !said.length) {
      // Nothing but stopwords on one side: fall back to how much of the whole
      // string the two share, so a one-word answer is still measured.
      return bigramSimilarity(String(accepted).replace(/ /g, ''), String(given).replace(/ /g, ''));
    }
    const covered = target.filter((word) => said.some((candidate) => wordMatches(word, candidate))).length;
    return covered / target.length;
  }

  /**
   * The review fields a near answer carries: a flag, a partial mark in whole
   * quarters strictly inside the question's mark, and a short reason. No flag
   * and no mark when the answer is simply wrong or the question is too small to
   * carry a partial mark. The automatic mark itself is never changed by this.
   */
  function nearAnswerSuggestion(accepted, given, points) {
    const none = { needsReview: false, suggestedScore: null };
    if (!(points >= 2 * CM.scoring.QUARTER)) return none;
    let best = 0;
    (accepted || []).forEach((candidate) => {
      const coverage = nearCoverage(candidate, given);
      if (coverage > best) best = coverage;
    });
    if (best < NEAR_COVERAGE) return none;
    const ceiling = CM.scoring.roundToQuarter(points - CM.scoring.QUARTER);
    const suggested = Math.min(ceiling, Math.max(CM.scoring.QUARTER, CM.scoring.roundToQuarter(best * points)));
    // A suggestion that is not a real part of the mark (nothing, or all of it)
    // is no suggestion at all.
    if (!(suggested > 0) || !(suggested < points)) return none;
    return {
      needsReview: true,
      suggestedScore: suggested,
      reviewReason: 'پاسخ نزدیک به پاسخ صحیح؛ پوشش حدود ' + U.faNum(Math.round(best * 100)) + '٪'
    };
  }

  /**
   * Grades one answer. Returns:
   *   { auto:boolean, isCorrect:boolean|null, earned:number, requiresManual:boolean }
   * plus, for a short/fill answer that is near the accepted one, the review
   * fields `needsReview`, `suggestedScore` and `reviewReason`.
   */
  function gradeAnswer(question, answer, settings) {
    const cfg = normalizeSettings(settings);
    const points = Number(question.points) || 0;
    if (question.type === 'essay') {
      return { auto: false, isCorrect: null, earned: 0, requiresManual: true };
    }
    if (question.type === 'tf') {
      const grouped = gradeStatements(question, answer);
      if (grouped) return grouped;
    }
    if (!isAnswered(answer)) {
      return { auto: true, isCorrect: false, earned: 0, requiresManual: false };
    }
    if (question.type === 'mcq') {
      const correct = Number(question.correct);
      const given = Number(answer);
      const ok = Number.isInteger(given) && given === correct;
      return { auto: true, isCorrect: ok, earned: ok ? U.roundTo(points, 2) : 0, requiresManual: false };
    }
    if (question.type === 'multi') {
      // Default policy: all-or-nothing. Partial selections earn nothing.
      const expected = normalizedIndexSet(question.correctIndexes);
      const given = normalizedIndexSet(answer);
      if (!expected.size) {
        return { auto: false, isCorrect: null, earned: 0, requiresManual: true };
      }
      const ok = expected.size === given.size && Array.from(expected).every((index) => given.has(index));
      return { auto: true, isCorrect: ok, earned: ok ? U.roundTo(points, 2) : 0, requiresManual: false };
    }
    if (question.type === 'tf') {
      const given = answer === true || answer === 'true';
      const ok = given === (question.correct === true);
      return { auto: true, isCorrect: ok, earned: ok ? U.roundTo(points, 2) : 0, requiresManual: false };
    }
    if (question.type === 'matching') {
      const pairs = Array.isArray(question.pairs) ? question.pairs.filter((pair) => pair && pair.id) : [];
      if (pairs.length < 2) {
        return { auto: false, isCorrect: null, earned: 0, requiresManual: true };
      }
      const given = answer && typeof answer === 'object' && !Array.isArray(answer) ? answer : {};
      let correctPairs = 0;
      pairs.forEach((pair) => {
        // The right column's own id is the answer; the pair id is only the key
        // of the row, so a guess that echoes it back never scores.
        if (given[pair.id] === S.matchingRightId(pair)) correctPairs += 1;
      });
      // Proportional credit is rounded to the smallest permitted increment so
      // every stored mark is a quarter value.
      const earned = CM.scoring.roundToQuarter((points * correctPairs) / pairs.length);
      return {
        auto: true,
        isCorrect: correctPairs === pairs.length,
        earned: Math.min(U.roundTo(points, 2), earned),
        requiresManual: false
      };
    }
    if (question.type === 'numeric') {
      const expected = parseNumericAnswer(question.numericAnswer);
      if (expected == null) {
        return { auto: false, isCorrect: null, earned: 0, requiresManual: true };
      }
      const given = parseNumericAnswer(answer);
      const tolerance = Math.max(0, Number(question.tolerance) || 0);
      const ok = given != null && Math.abs(given - expected) <= tolerance + 1e-9;
      return { auto: true, isCorrect: ok, earned: ok ? U.roundTo(points, 2) : 0, requiresManual: false };
    }
    if (question.type === 'short' || question.type === 'fill') {
      const accepted = acceptedList(question);
      if (!accepted.length) {
        // No explicit matching rule: never guess a mark.
        return { auto: false, isCorrect: null, earned: 0, requiresManual: true };
      }
      const rule = question.caseSensitive === true ? Object.assign({}, cfg, { caseInsensitive: false }) : cfg;
      const given = U.normalizeAnswer(answer, rule);
      const ok = accepted.some((candidate) => U.normalizeAnswer(candidate, rule) === given);
      if (ok) return { auto: true, isCorrect: true, earned: U.roundTo(points, 2), requiresManual: false };
      // The mark stays zero: a near answer only suggests a partial mark for the
      // teacher to confirm, it never awards one by itself.
      return Object.assign(
        { auto: true, isCorrect: false, earned: 0, requiresManual: false },
        nearAnswerSuggestion(accepted.map((candidate) => U.normalizeAnswer(candidate, rule)), given, points)
      );
    }
    return { auto: false, isCorrect: null, earned: 0, requiresManual: true };
  }

  function gradeAttemptQuestions(questions, answersByQuestionId, settings) {
    return (questions || []).map((q, index) => {
      const raw = answersByQuestionId ? answersByQuestionId[q.id] : undefined;
      const result = gradeAnswer(q, raw, settings);
      const answer = typeof raw === 'string'
        ? U.safeText(raw, S.LIMITS.maxAnswerText)
        : raw && typeof raw === 'object' ? U.deepClone(raw) : raw;
      return {
        questionId: q.id,
        questionText: q.text,
        type: q.type,
        points: U.roundTo(Number(q.points) || 0, 2),
        answer: answer === undefined || answer === null ? '' : answer,
        isCorrect: result.isCorrect,
        // `earned` is the mark the attempt currently carries; `autoEarned` is
        // what the automatic grader produced and is never overwritten, so a
        // teacher adjustment can always be told apart from the machine's mark.
        earned: result.earned,
        autoEarned: result.earned,
        teacherScore: null,
        feedback: '',
        requiresManual: result.requiresManual,
        // A near short/fill answer travels with the partial mark it suggests,
        // so the grading sheet can prefill it; the teacher still decides.
        needsReview: result.needsReview === true,
        suggestedScore: result.suggestedScore == null ? null : result.suggestedScore,
        reviewReason: result.reviewReason || '',
        // Grouped true/false: the per-statement result the teacher reviews.
        statements: result.statements || null,
        order: index
      };
    });
  }

  function summarizeAnswers(answers) {
    const list = Array.isArray(answers) ? answers : [];
    const earned = U.roundTo(U.sum(list, (a) => (a.teacherScore != null ? a.teacherScore : a.earned)), 2);
    const total = U.roundTo(U.sum(list, (a) => a.points), 2);
    const pending = list.filter((a) => a.requiresManual && a.teacherScore == null).length;
    return {
      earned: earned,
      total: total,
      percentage: total > 0 ? U.roundTo((earned / total) * 100, 1) : 0,
      correctCount: list.filter((a) => a.isCorrect === true).length,
      incorrectCount: list.filter((a) => a.isCorrect === false).length,
      unansweredCount: list.filter((a) => !isAnswered(a.answer)).length,
      manualCount: list.filter((a) => a.requiresManual).length,
      autoCount: list.filter((a) => !a.requiresManual).length,
      pendingManual: pending,
      manualPending: pending > 0,
      status: pending > 0 ? 'pending_manual' : 'graded'
    };
  }

  /**
   * Applies teacher score adjustments atomically: every provided score is
   * validated before any value is changed. Returns a new answers array.
   *
   * Any question may be adjusted — an automatically graded one included — as
   * long as the value is a whole quarter between zero and the question's own
   * mark. The automatic mark stays on `autoEarned`; `teacherScore` holds the
   * adjustment and `earned` (the mark the attempt totals) follows it, so the
   * original and the adjusted score are always both readable. A grouped
   * true/false question accepts a per-statement map and recomputes its own mark
   * from the statements the teacher adjusted.
   */
  function applyManualScores(answers, scores, feedback, options) {
    const opts = options || {};
    const list = (answers || []).map((a) => Object.assign({}, a));
    const map = scores || {};
    const at = opts.at || U.nowIso();
    const by = opts.by || null;
    const label = (answer) => String(answer.questionText || '').slice(0, 40);

    function readValue(raw, max, what) {
      // Only a number, or the digits a form sends as text, is a mark. `Number()`
      // turns `true` and `["1"]` into 1, which would store a mark the teacher
      // never wrote, so anything else is refused before it is coerced — the
      // same rule the server applies.
      const numeric = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '');
      const value = numeric ? Number(raw) : Number.NaN;
      if (!Number.isFinite(value)) {
        U.fail('INVALID_SCORE', 'نمره واردشده برای ' + what + ' عددی نیست.');
      }
      if (value < 0 || value > max + 1e-9) {
        U.fail('INVALID_SCORE', 'نمره ' + what + ' باید بین صفر و ' + U.faNum(max) + ' باشد.');
      }
      if (!CM.scoring.isQuarter(value)) {
        U.fail('INVALID_SCORE', CM.scoring.QUARTER_MESSAGE + ' (' + what + ')');
      }
      return value;
    }

    Object.keys(map).forEach((key) => {
      const answer = list[Number(key)];
      if (!answer) return;
      const raw = map[key];
      const statements = Array.isArray(answer.statements) ? answer.statements : [];
      const isStatementMap = raw && typeof raw === 'object' && !Array.isArray(raw);

      if (statements.length && (isStatementMap || raw === '' || raw == null)) {
        // A grouped question is adjusted statement by statement; its own mark
        // is the sum of the statements the teacher left adjusted.
        const wanted = isStatementMap ? (raw.statements && typeof raw.statements === 'object' ? raw.statements : raw) : {};
        // An id that is not one of this question's statements is a mistake the
        // teacher has to see — the same rule the server applies — never a line
        // that is silently dropped.
        const known = new Set(statements.map((statement) => String(statement.id)));
        Object.keys(wanted).forEach((id) => {
          if (!known.has(String(id))) U.fail('INVALID_SCORE', 'گزارهٔ ارسال‌شده در این سؤال نیست.');
        });
        let adjusted = false;
        answer.statements = statements.map((statement) => {
          const row = Object.assign({}, statement);
          if (!Object.prototype.hasOwnProperty.call(wanted, statement.id)) return row;
          const value = wanted[statement.id];
          if (value === '' || value == null) {
            row.teacherScore = null;
            row.earned = row.autoEarned != null ? row.autoEarned : row.earned;
            return row;
          }
          const score = readValue(value, Number(statement.points) || 0, 'گزاره «' + label(answer) + '»');
          if (row.autoEarned == null) row.autoEarned = Number(row.earned) || 0;
          row.teacherScore = score;
          row.earned = score;
          adjusted = true;
          return row;
        });
        const total = answer.statements.reduce((sum, row) => sum + (Number(row.earned) || 0), 0);
        if (answer.autoEarned == null) answer.autoEarned = Number(answer.earned) || 0;
        // The question's own mark is its ceiling: no set of statement marks can
        // earn it more, so the sheet can never exceed the question's share.
        answer.earned = Math.min(U.roundTo(Number(answer.points) || 0, 2), CM.scoring.roundToQuarter(total));
        answer.teacherScore = adjusted ? answer.earned : null;
        if (adjusted) {
          answer.adjustedAt = at;
          answer.adjustedBy = by;
        }
        return;
      }

      // A grouped question is marked statement by statement only. One number for
      // the whole question would leave the row's own mark disagreeing with the
      // statements it is made of, so it is refused instead of stored — the same
      // rule the server applies.
      if (statements.length) {
        U.fail('INVALID_SCORE', 'این سؤال گزاره‌به‌گزاره تصحیح می‌شود؛ نمرهٔ هر گزاره را جداگانه ثبت کنید.');
      }
      if (raw === '' || raw == null) {
        answer.teacherScore = null;
        answer.earned = answer.autoEarned != null ? answer.autoEarned : answer.earned;
        return;
      }
      const value = readValue(raw, Number(answer.points) || 0, 'سؤال «' + label(answer) + '»');
      if (answer.autoEarned == null) answer.autoEarned = Number(answer.earned) || 0;
      answer.teacherScore = value;
      answer.earned = value;
      answer.adjustedAt = at;
      answer.adjustedBy = by;
    });
    if (typeof feedback === 'string') {
      list.forEach((a) => {
        a.feedback = '';
      });
    }
    return list;
  }

  CM.grading = {
    isAnswered,
    parseNumericAnswer,
    statementValue,
    gradeStatements,
    gradeAnswer,
    gradeAttemptQuestions,
    summarizeAnswers,
    applyManualScores,
    acceptedList
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.grading;
})(typeof window !== 'undefined' ? window : globalThis);
