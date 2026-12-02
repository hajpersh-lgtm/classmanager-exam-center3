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
    return false;
  }

  function normalizeSettings(settings) {
    return Object.assign({}, S.defaultGradingSettings(), settings || {});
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
    if (question.type === 'tf') {
      const given = answer === true || answer === 'true';
      const ok = given === (question.correct === true);
      return { auto: true, isCorrect: ok, earned: ok ? U.roundTo(points, 2) : 0, requiresManual: false };
    }
    if (question.type === 'short' || question.type === 'fill') {
      const accepted = acceptedList(question);
      if (!accepted.length) {
        // No explicit matching rule: never guess a mark.
        return { auto: false, isCorrect: null, earned: 0, requiresManual: true };
      }
      const given = U.normalizeAnswer(answer, cfg);
      const ok = accepted.some((candidate) => U.normalizeAnswer(candidate, cfg) === given);
      return { auto: true, isCorrect: ok, earned: ok ? U.roundTo(points, 2) : 0, requiresManual: false };
    }
    return { auto: false, isCorrect: null, earned: 0, requiresManual: true };
  }

  function gradeAttemptQuestions(questions, answersByQuestionId, settings) {
    return (questions || []).map((q, index) => {
      const raw = answersByQuestionId ? answersByQuestionId[q.id] : undefined;
      const result = gradeAnswer(q, raw, settings);
      const answer = typeof raw === 'string' ? U.safeText(raw, S.LIMITS.maxAnswerText) : raw;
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
    gradeAnswer,
    gradeAttemptQuestions,
    summarizeAnswers,
    applyManualScores,
    acceptedList
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.grading;
})(typeof window !== 'undefined' ? window : globalThis);
