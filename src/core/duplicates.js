/*
 * Xdars — duplicate content detection rules.
 *
 * Pure functions shared by the browser and the Node backend, so the canonical
 * form that decides «the same question» is identical on both sides. Nothing
 * here talks to storage or the DOM.
 *
 * Policy (see the product rules):
 *   - an exact repeat (same canonical content) is the same content;
 *   - a near repeat is only a suspicion and is reported, never removed.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  function util() {
    return CM.util;
  }

  /** Standard text: letter variants, digits, spacing and punctuation folded. */
  function normalizeText(value) {
    const U = util();
    const raw = String(value == null ? '' : value);
    return U ? U.normalizeAnswer(raw, { punctuation: true }) : raw.toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function list(value) {
    if (Array.isArray(value)) return value;
    if (value == null || value === '') return [];
    return [value];
  }

  /**
   * The canonical form of a question. It covers what makes two questions the
   * same question: the type, the wording, every option in order and the correct
   * answer. Classification (grade/subject/chapter) is deliberately excluded —
   * the same question filed under another chapter is still the same question.
   */
  function canonicalQuestion(question) {
    const q = question || {};
    const type = String(q.type || 'mcq');
    const parts = [type, normalizeText(q.text)];
    const options = list(q.options).map((option) => normalizeText(option));
    if (options.length) parts.push('o:' + options.join('|'));
    if (type === 'mcq') parts.push('c:' + String(Number(q.correct) || 0));
    if (type === 'multi') {
      const indexes = list(q.correctIndexes)
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value >= 0)
        .sort((a, b) => a - b);
      parts.push('c:' + indexes.join(','));
    }
    if (type === 'tf') parts.push('c:' + (q.correct === true || q.correct === 'true' ? '1' : '0'));
    if (type === 'short' || type === 'fill') {
      parts.push('a:' + list(q.acceptedAnswers).map((value) => normalizeText(value)).sort().join('|'));
    }
    if (type === 'numeric') parts.push('n:' + normalizeText(q.answer == null ? q.correct : q.answer));
    if (type === 'matching') {
      parts.push(
        'p:' +
          list(q.pairs)
            .map((pair) => normalizeText((pair && pair.left) || '') + '=' + normalizeText((pair && pair.right) || ''))
            .sort()
            .join('|')
      );
    }
    return parts.join('\u0001');
  }

  /** Canonical form of an exam: its title plus the canonical form of its questions. */
  function canonicalExam(exam, questions) {
    const e = exam || {};
    const body = list(questions)
      .map((question) => canonicalQuestion(question))
      .join('\u0002');
    return ['exam', normalizeText(e.title), body].join('\u0001');
  }

  /** Canonical form of a game: its type, title and stage content. */
  function canonicalGame(game) {
    const g = game || {};
    let content = '';
    try {
      content = JSON.stringify(g.content || {});
    } catch (error) {
      content = '';
    }
    return ['game', normalizeText(g.gameType), normalizeText(g.title), normalizeText(content)].join('\u0001');
  }

  /** Word tokens used for the near-repeat comparison. */
  function tokens(value) {
    return normalizeText(value)
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length > 1);
  }

  /**
   * Jaccard similarity of two texts, 0..1. It is intentionally simple and
   * explainable: the share of words the two texts have in common. A semantic
   * (embedding) comparison belongs to a later phase.
   */
  function similarity(a, b) {
    const left = new Set(normalizeText(a).split(/\s+/).filter(Boolean));
    const right = new Set(normalizeText(b).split(/\s+/).filter(Boolean));
    if (!left.size || !right.size) return 0;
    let shared = 0;
    left.forEach((token) => {
      if (right.has(token)) shared += 1;
    });
    return shared / (left.size + right.size - shared);
  }

  /** Two questions are near repeats at this similarity or above. */
  const SIMILAR_THRESHOLD = 0.85;

  function areSimilar(questionA, questionB) {
    const a = questionA || {};
    const b = questionB || {};
    if (String(a.type || '') !== String(b.type || '')) return false;
    return similarity(a.text, b.text) >= SIMILAR_THRESHOLD;
  }

  CM.duplicates = {
    normalizeText: normalizeText,
    canonicalQuestion: canonicalQuestion,
    canonicalExam: canonicalExam,
    canonicalGame: canonicalGame,
    similarity: similarity,
    areSimilar: areSimilar,
    SIMILAR_THRESHOLD: SIMILAR_THRESHOLD
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.duplicates;
})(typeof window !== 'undefined' ? window : globalThis);
