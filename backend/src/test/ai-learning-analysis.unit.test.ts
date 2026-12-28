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

import { AiLearningAnalysisService } from '../modules/ai-learning-analysis/ai-learning-analysis.service';
import { Principal } from '../common/principal';

const teacher: Principal = {
  kind: 'user',
  userId: '11111111-1111-1111-1111-111111111111',
  sessionId: '22222222-2222-2222-2222-222222222222'
};

function makeAnalysisService(recordRows: any[]) {
  let gatewayCalls = 0;
  let sentPrompt = '';
  let minimized = false;
  const dataSource = {
    query: async (sql: string) => {
      if (sql.includes('FROM exams')) {
        return [{ id: '33333333-3333-4333-8333-333333333333', workspace_id: '44444444-4444-4444-8444-444444444444', title: 'آزمون ریاضی', status: 'published', published_snapshot: { subject: 'ریاضی', grade: 'ششم' } }];
      }
      return recordRows;
    }
  };
  const access = { requireManager: async () => undefined };
  const workflow = {
    runLearningClassAnalysis: async (_principal: any, input: any) => {
      gatewayCalls += 6;
      sentPrompt = JSON.stringify(input);
      minimized = true;
      return {
        workflow: 'learning.class-analysis',
        stages: [
          { stage: 'extract_evidence', taskKey: 'learning.analysis.extract', provider: 'extract-provider', model: 'extract-model', latencyMs: 12, output: {
            summary: 'مرور معادله لازم است.', strengths: [], learningGaps: [{ topic: 'معادله', evidence: 'دقت ۳۳ درصد.', priority: 'high' }], evidenceLimitations: []
          } },
          { stage: 'independent_review', taskKey: 'learning.analysis.review', provider: 'review-provider', model: 'review-model', latencyMs: 14, output: {
            accepted: true, verifiedStrengths: [], verifiedGaps: [{ topic: 'معادله', evidence: 'دقت ۳۳ درصد.', priority: 'high' }], rejectedClaims: [], limitations: []
          } },
          { stage: 'next_lesson', taskKey: 'teaching.next_lesson.suggestion', provider: 'lesson-provider', model: 'lesson-model', latencyMs: 16, output: {
            topic: 'معادله', objective: 'مرور معادله یک‌مرحله‌ای', limitations: []
          } },
          { stage: 'prerequisites', taskKey: 'teaching.prerequisite.analysis', provider: 'prerequisite-provider', model: 'prerequisite-model', latencyMs: 18, output: {
            prerequisites: ['عملیات معکوس'], limitations: []
          } },
          { stage: 'practice_recommendations', taskKey: 'teaching.practice.recommendation', provider: 'practice-provider', model: 'practice-model', latencyMs: 20, output: {
            practiceRecommendations: [{ skill: 'معادله', exerciseType: 'تمرین مرحله‌ای', difficulty: 'easy', quantity: 5, rationale: 'تقویت مهارت پایه.' }], limitations: []
          } },
          { stage: 'remedial_path', taskKey: 'teaching.remedial_path.recommendation', provider: 'remedial-provider', model: 'remedial-model', latencyMs: 22, output: {
            remedialPath: [{ step: 'معادله یک‌مرحله‌ای', activity: 'مرور عملیات معکوس', successCriterion: '۴ پاسخ درست از ۵ تمرین.' }], limitations: []
          } }
        ],
        result: { summary: 'مرور معادله لازم است.', limitations: [] },
        requiresTeacherApproval: true, applied: false
      };
    }
  };
  const audit = { record: async () => undefined };
  const service = new AiLearningAnalysisService(dataSource as any, access as any, workflow as any, audit as any);
  return { service, gatewayCalls: () => gatewayCalls, sentPrompt: () => sentPrompt, minimized: () => minimized };
}

test('learning analysis requires three completed graded sheets before calling a provider', async () => {
  const harness = makeAnalysisService([{ details: { questions: [] } }, { details: { questions: [] } }]);
  await assert.rejects(() => harness.service.analyzeExam(teacher, '33333333-3333-4333-8333-333333333333'));
  assert.equal(harness.gatewayCalls(), 0);
});

test('learning analysis sends only aggregated class evidence through the task-specific gateway', async () => {
  const records = [
    { details: { questions: [{ questionId: 'q1', text: 'حل معادله', type: 'mcq', points: 2, answer: 'student-secret-one', isCorrect: false, earned: 0 }] } },
    { details: { questions: [{ questionId: 'q1', text: 'حل معادله', type: 'mcq', points: 2, answer: 'student-secret-two', isCorrect: true, earned: 2 }] } },
    { details: { questions: [{ questionId: 'q1', text: 'حل معادله', type: 'mcq', points: 2, answer: 'student-secret-three', isCorrect: false, earned: 0 }] } }
  ];
  const harness = makeAnalysisService(records);
  const result = await harness.service.analyzeExam(teacher, '33333333-3333-4333-8333-333333333333');
  assert.equal(harness.gatewayCalls(), 6);
  assert.equal(harness.minimized(), true);
  assert.ok(!harness.sentPrompt().includes('student-secret'));
  assert.ok(harness.sentPrompt().includes('questionEvidence'));
  assert.equal(result.requiresTeacherApproval, true);
  assert.equal(result.applied, false);
  assert.equal(result.analysis.learningGaps[0].priority, 'high');
});
