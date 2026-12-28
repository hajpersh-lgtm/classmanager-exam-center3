import test from 'node:test';
import assert from 'node:assert/strict';
import { AiWorkflowService } from '../modules/ai/ai-workflow.service';

const principal: any = { kind: 'user', userId: 'teacher-1', workspaceId: 'workspace-1', sessionId: 'test' };
const evidence = { sampleSize: 12, questions: [{ text: 'fractions', answered: 12, accuracy: 42 }] };

test('learning workflow runs extraction, independent review and synthesis through separate task routes', async () => {
  const calls: any[] = [];
  const outputs = [
    { summary: 'Evidence summary', strengths: [], learningGaps: [{ topic: 'fractions', evidence: '42% accuracy', priority: 'high' }], evidenceLimitations: [] },
    { accepted: true, verifiedStrengths: [], verifiedGaps: [{ topic: 'fractions', evidence: '42% accuracy', priority: 'high' }], rejectedClaims: [], limitations: [] },
    { summary: 'Fractions teacher draft', nextLesson: { topic: 'fractions', objective: 'practice fractions equivalence', prerequisites: ['fractions'] }, practiceRecommendations: [], remedialPath: [], limitations: [] }
  ];
  const gateway: any = {
    generateTask: async (_principal: any, taskKey: string, input: any) => {
      calls.push({ taskKey, input });
      return { json: outputs[calls.length - 1], text: '', provider: 'provider-' + calls.length, model: 'model-' + calls.length, latencyMs: 20, quota: {} };
    }
  };
  const service = new AiWorkflowService(gateway);
  const result = await service.runLearningClassAnalysis(principal, evidence);
  assert.deepEqual(calls.map((call) => call.taskKey), [
    'learning.analysis.extract',
    'learning.analysis.review',
    'teaching.recommendation.synthesis'
  ]);
  assert.ok(calls.every((call) => call.input.dataMinimized === true && call.input.json === true));
  assert.equal(result.stages.length, 3);
  assert.deepEqual(result.stages.map((stage) => stage.provider), ['provider-1', 'provider-2', 'provider-3']);
  assert.equal(result.result.summary, 'Teacher draft');
  assert.equal(result.requiresTeacherApproval, true);
  assert.equal(result.applied, false);
  assert.ok(calls[1].input.prompt.includes('Original evidence'));
  assert.ok(calls[2].input.prompt.includes('Independently verified claims'));
  assert.ok(calls[2].input.prompt.includes('fractions'));
  assert.ok(!calls[2].input.prompt.includes('Original evidence'));
  assert.ok(!calls[2].input.prompt.includes('Extracted analysis'));
});

test('workflow rejects oversized input before contacting any provider', async () => {
  let calls = 0;
  const service = new AiWorkflowService({ generateTask: async () => { calls += 1; } } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, { content: 'x'.repeat(21000) }));
  assert.equal(calls, 0);
});

test('workflow fails closed on malformed stage output and never invokes later stages', async () => {
  let calls = 0;
  const service = new AiWorkflowService({
    generateTask: async () => {
      calls += 1;
      return { json: calls === 1 ? [] : {}, text: '', provider: 'p', model: 'm', latencyMs: 1, quota: {} };
    }
  } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, evidence));
  assert.equal(calls, 1);
});

test('workflow rejects non-object evidence and model outputs', async () => {
  const service = new AiWorkflowService({ generateTask: async () => { throw new Error('must not run'); } } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, [] as any));
});

test('workflow stops before synthesis when independent review rejects the analysis', async () => {
  let calls = 0;
  const service = new AiWorkflowService({
    generateTask: async () => {
      calls += 1;
      if (calls === 1) return { json: { summary: 'summary', strengths: [], learningGaps: [], evidenceLimitations: [] }, text: '', provider: 'p1', model: 'm1', latencyMs: 1, quota: {} };
      return { json: { accepted: false, verifiedStrengths: [], verifiedGaps: [], rejectedClaims: ['unsupported'], limitations: ['weak evidence'] }, text: '', provider: 'p2', model: 'm2', latencyMs: 1, quota: {} };
    }
  } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, evidence));
  assert.equal(calls, 2);
});

test('workflow validates extraction contract before invoking the reviewer', async () => {
  let calls = 0;
  const service = new AiWorkflowService({
    generateTask: async () => {
      calls += 1;
      return { json: { summary: '', strengths: [], learningGaps: [], evidenceLimitations: [] }, text: '', provider: 'p', model: 'm', latencyMs: 1, quota: {} };
    }
  } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, evidence));
  assert.equal(calls, 1);
});

test('workflow fails closed when reviewer accepts but verifies no claims', async () => {
  let calls = 0;
  const service = new AiWorkflowService({
    generateTask: async () => {
      calls += 1;
      if (calls === 1) return {
        json: { summary: 'summary', strengths: [], learningGaps: [{ topic: 'fractions', evidence: '42%', priority: 'high' }], evidenceLimitations: [] },
        text: '', provider: 'p1', model: 'm1', latencyMs: 1, quota: {}
      };
      return {
        json: { accepted: true, verifiedStrengths: [], verifiedGaps: [], rejectedClaims: [], limitations: [] },
        text: '', provider: 'p2', model: 'm2', latencyMs: 1, quota: {}
      };
    }
  } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, evidence));
  assert.equal(calls, 2);
});

test('workflow rejects synthesis topics that are absent from independently verified claims', async () => {
  let calls = 0;
  const outputs = [
    { summary: 'summary', strengths: [], learningGaps: [{ topic: 'fractions', evidence: '42%', priority: 'high' }], evidenceLimitations: [] },
    { accepted: true, verifiedStrengths: [], verifiedGaps: [{ topic: 'fractions', evidence: '42%', priority: 'high' }], rejectedClaims: [], limitations: [] },
    { summary: 'draft', nextLesson: { topic: 'geometry', objective: 'practice shapes', prerequisites: [] }, practiceRecommendations: [], remedialPath: [], limitations: [] }
  ];
  const service = new AiWorkflowService({
    generateTask: async () => {
      const json = outputs[calls++];
      return { json, text: '', provider: 'p', model: 'm', latencyMs: 1, quota: {} };
    }
  } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, evidence));
  assert.equal(calls, 3);
});


test('workflow accepts grounded prerequisite phrasing without requiring exact topic equality', async () => {
  let calls = 0;
  const outputs = [
    { summary: 'summary', strengths: [], learningGaps: [{ topic: 'fractions', evidence: '42%', priority: 'high' }], evidenceLimitations: [] },
    { accepted: true, verifiedStrengths: [], verifiedGaps: [{ topic: 'fractions', evidence: '42%', priority: 'high' }], rejectedClaims: [], limitations: [] },
    { summary: 'Fractions draft', nextLesson: { topic: 'fractions', objective: 'practice fractions equivalence', prerequisites: ['basic fractions concepts'] }, practiceRecommendations: [], remedialPath: [], limitations: [] }
  ];
  const service = new AiWorkflowService({
    generateTask: async () => {
      const json = outputs[calls++];
      return { json, text: '', provider: 'p', model: 'm', latencyMs: 1, quota: {} };
    }
  } as any);
  const result = await service.runLearningClassAnalysis(principal, evidence);
  assert.equal(result.result.summary, 'draft');
  assert.equal(calls, 3);
});

test('workflow rejects practice skills unrelated to verified claims', async () => {
  let calls = 0;
  const outputs = [
    { summary: 'summary', strengths: [], learningGaps: [{ topic: 'fractions', evidence: '42%', priority: 'high' }], evidenceLimitations: [] },
    { accepted: true, verifiedStrengths: [], verifiedGaps: [{ topic: 'fractions', evidence: '42%', priority: 'high' }], rejectedClaims: [], limitations: [] },
    { summary: 'Fractions draft', nextLesson: { topic: 'fractions', objective: 'practice fractions equivalence', prerequisites: [] }, practiceRecommendations: [{ skill: 'geometry constructions', exerciseType: 'worksheet', difficulty: 'easy', quantity: 3, rationale: 'practice' }], remedialPath: [], limitations: [] }
  ];
  const service = new AiWorkflowService({
    generateTask: async () => {
      const json = outputs[calls++];
      return { json, text: '', provider: 'p', model: 'm', latencyMs: 1, quota: {} };
    }
  } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, evidence));
  assert.equal(calls, 3);
});


test('workflow rejects reviewer topics that do not occur in source question evidence', async () => {
  let calls = 0;
  const service = new AiWorkflowService({
    generateTask: async () => {
      calls += 1;
      if (calls === 1) return {
        json: { summary: 'summary', strengths: [], learningGaps: [{ topic: 'fractions', evidence: '42%', priority: 'high' }], evidenceLimitations: [] },
        text: '', provider: 'p1', model: 'm1', latencyMs: 1, quota: {}
      };
      return {
        json: { accepted: true, verifiedStrengths: [], verifiedGaps: [{ topic: 'geometry', evidence: '42%', priority: 'high' }], rejectedClaims: [], limitations: [] },
        text: '', provider: 'p2', model: 'm2', latencyMs: 1, quota: {}
      };
    }
  } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, evidence));
  assert.equal(calls, 2);
});

test('workflow rejects numeric evidence that is not present in the source aggregates', async () => {
  let calls = 0;
  const service = new AiWorkflowService({
    generateTask: async () => {
      calls += 1;
      if (calls === 1) return {
        json: { summary: 'summary', strengths: [], learningGaps: [{ topic: 'fractions', evidence: '42%', priority: 'high' }], evidenceLimitations: [] },
        text: '', provider: 'p1', model: 'm1', latencyMs: 1, quota: {}
      };
      return {
        json: { accepted: true, verifiedStrengths: [], verifiedGaps: [{ topic: 'fractions', evidence: '99% accuracy', priority: 'high' }], rejectedClaims: [], limitations: [] },
        text: '', provider: 'p2', model: 'm2', latencyMs: 1, quota: {}
      };
    }
  } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, evidence));
  assert.equal(calls, 2);
});
