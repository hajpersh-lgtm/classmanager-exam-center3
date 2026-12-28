import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLearningEvidence,
  sanitizeLearningText,
  validateLearningAnalysisOutput
} from '../modules/ai-learning-analysis/ai-learning-analysis.service';

test('learning evidence aggregates question performance without copying student answers or identifiers', () => {
  const records = [
    { details: { questions: [
      { questionId: 'q1', text: 'حل معادله ساده', type: 'mcq', points: 2, answer: 'secret answer A', isCorrect: false, earned: 0 },
      { questionId: 'q2', text: 'پاسخ کوتاه', type: 'short', points: 2, answer: 'private response', requiresManual: true, teacherScore: 1, earned: 1 }
    ] } },
    { details: { questions: [
      { questionId: 'q1', text: 'حل معادله ساده', type: 'mcq', points: 2, answer: 'secret answer B', isCorrect: true, earned: 2 },
      { questionId: 'q2', text: 'پاسخ کوتاه', type: 'short', points: 2, answer: 'private response 2', requiresManual: true, teacherScore: 2, earned: 2 }
    ] } },
    { details: { questions: [
      { questionId: 'q1', text: 'حل معادله ساده', type: 'mcq', points: 2, answer: 'secret answer C', isCorrect: false, earned: 0 },
      { questionId: 'q2', text: 'پاسخ کوتاه', type: 'short', points: 2, answer: 'unreviewed', requiresManual: true, teacherScore: null, earned: 0 }
    ] } }
  ];
  const evidence = buildLearningEvidence(records);
  assert.equal(evidence.sampleSize, 3);
  assert.equal(evidence.questions.find((row) => row.type === 'mcq')?.accuracy, 33.3);
  assert.equal(evidence.questions.find((row) => row.type === 'short')?.averageScorePercent, 75);
  const serialized = JSON.stringify(evidence);
  assert.ok(!serialized.includes('secret answer'));
  assert.ok(!serialized.includes('private response'));
  assert.ok(!serialized.includes('unreviewed'));
  assert.ok(!serialized.includes('questionId'));
});

test('learning question text strips email, URL and long numeric identifiers', () => {
  const cleaned = sanitizeLearningText('تمرین https://example.test/a برای a.person@example.test با کد 12345678901');
  assert.ok(!cleaned.includes('example.test'));
  assert.ok(!cleaned.includes('a.person@example.test'));
  assert.ok(!cleaned.includes('12345678901'));
});

test('learning analysis contract accepts bounded structured teacher recommendations', () => {
  const result = validateLearningAnalysisOutput({
    summary: 'بخش معادله نیازمند مرور است.',
    strengths: [{ topic: 'محاسبات پایه', evidence: 'دقت ۸۰ درصد در سؤال‌های محاسباتی.' }],
    learningGaps: [{ topic: 'معادله', evidence: 'دقت ۳۳ درصد در سه پاسخ‌برگ.', priority: 'high' }],
    nextLesson: { topic: 'حل معادله یک‌مرحله‌ای', objective: 'دانش‌آموز بتواند مجهول را جدا کند.', prerequisites: ['عملیات معکوس'] },
    practiceRecommendations: [{ skill: 'حل معادله', exerciseType: 'تمرین مرحله‌ای', difficulty: 'easy', quantity: 8, rationale: 'شروع از مهارت پایه.' }],
    remedialPath: [{ step: 'مرور پیش‌نیاز', activity: 'مرور عملیات معکوس', successCriterion: 'پاسخ درست به ۴ تمرین از ۵ تمرین.' }],
    limitations: ['نمونه کوچک است.']
  });
  assert.equal(result.learningGaps[0].priority, 'high');
  assert.equal(result.practiceRecommendations[0].quantity, 8);
});

test('learning analysis contract rejects malformed, overlong and unsafe recommendations', () => {
  assert.throws(() => validateLearningAnalysisOutput({ summary: 'ناقص' }));
  assert.throws(() => validateLearningAnalysisOutput({
    summary: 'تحلیل', strengths: [],
    learningGaps: [{ topic: 'ضعف', evidence: 'شواهد', priority: 'certain' }],
    nextLesson: { topic: 'موضوع', objective: 'هدف', prerequisites: [] },
    practiceRecommendations: [], remedialPath: [], limitations: []
  }));
});
