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
    if (Array.isArray(value)) return value.some((item) => item !== null && item !== undefined && String(item).trim() !== '');
    if (typeof value === 'object') {
      return Object.keys(value).some((key) => value[key] != null && String(value[key]).trim() !== '');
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
   * Grades one answer. Returns:
   *   { auto:boolean, isCorrect:boolean|null, earned:number, requiresManual:boolean }
   */
  function gradeAnswer(question, answer, settings) {
    const cfg = normalizeSettings(settings);
    const points = Number(question.points) || 0;
    if (question.type === 'essay') {
      return { auto: false, isCorrect: null, earned: 0, requiresManual: true };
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
    if (question.type === 'tf_group') {
      const statements = Array.isArray(question.statements) ? question.statements : [];
      const expected = Array.isArray(question.correctValues) ? question.correctValues : [];
      const given = Array.isArray(answer) ? answer : [];
      if (statements.length < 3 || statements.length > 6 || expected.length !== statements.length || expected.some((value) => typeof value !== 'boolean')) {
        return { auto: false, isCorrect: null, earned: 0, requiresManual: true };
      }
      let correctCount = 0;
      expected.forEach((value, index) => {
        if (given[index] === value) correctCount += 1;
      });
      const complete = given.length === expected.length && given.every((value) => typeof value === 'boolean');
      const earned = U.roundTo((points * correctCount) / expected.length, 2);
      return {
        auto: true,
        isCorrect: complete && correctCount === expected.length,
        earned: Math.min(U.roundTo(points, 2), earned),
        requiresManual: false
      };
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
      const earned = U.roundTo((points * correctPairs) / pairs.length, 2);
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
      return { auto: true, isCorrect: ok, earned: ok ? U.roundTo(points, 2) : 0, requiresManual: false };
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
        earned: result.earned,
        teacherScore: null,
        feedback: '',
        requiresManual: result.requiresManual,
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
   * Applies teacher scores atomically: every provided score is validated before
   * any value is changed. Returns a new answers array.
   */
  function applyManualScores(answers, scores, feedback) {
    const list = (answers || []).map((a) => Object.assign({}, a));
    const byIndex = new Map();
    list.forEach((a, i) => byIndex.set(String(i), a));
    const map = scores || {};
    Object.keys(map).forEach((key) => {
      const answer = byIndex.get(String(key));
      if (!answer) return;
      if (answer.type !== 'essay' && answer.requiresManual !== true) return;
      const raw = map[key];
      if (raw === '' || raw == null) {
        answer.teacherScore = null;
        answer.earned = 0;
        return;
      }
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        U.fail('INVALID_SCORE', 'نمره واردشده برای سؤال «' + answer.questionText.slice(0, 40) + '» عددی نیست.');
      }
      if (value < 0 || value > Number(answer.points)) {
        U.fail(
          'INVALID_SCORE',
          'نمره سؤال «' + answer.questionText.slice(0, 40) + '» باید بین صفر و ' + U.faNum(answer.points) + ' باشد.'
        );
      }
      answer.teacherScore = U.roundTo(value, 2);
      answer.earned = answer.teacherScore;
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
    gradeAnswer,
    gradeAttemptQuestions,
    summarizeAnswers,
    applyManualScores,
    acceptedList
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.grading;
})(typeof window !== 'undefined' ? window : globalThis);
