import test from 'node:test';
import assert from 'node:assert/strict';
import { AiWorkflowService } from '../modules/ai/ai-workflow.service';

const principal: any = { kind: 'user', userId: 'teacher-1', workspaceId: 'workspace-1', sessionId: 'test' };
const evidence = {
  sampleSize: 12,
  classContext: { subject: 'Mathematics', grade: '6' },
  questionEvidence: [{ text: 'fractions', answered: 12, accuracy: 42, correct: 5, incorrect: 7 }]
};

const taskKeys = [
  'learning.analysis.extract',
  'learning.analysis.review',
  'teaching.next_lesson.suggestion',
  'teaching.prerequisite.analysis',
  'teaching.practice.recommendation',
  'teaching.remedial_path.recommendation'
];

function validOutputs() {
  return [
    { summary: 'Evidence summary', strengths: [], learningGaps: [{ topic: 'fractions', evidence: '۴۲٪ دقت', priority: 'high' }], evidenceLimitations: [] },
    { accepted: true, verifiedStrengths: [], verifiedGaps: [{ topic: 'fractions', evidence: '۴۲٪ دقت', priority: 'high' }], rejectedClaims: [], limitations: [] },
    { topic: 'fractions', objective: 'practice fractions equivalence', limitations: [] },
    { prerequisites: ['inverse operations'], limitations: [] },
    { practiceRecommendations: [{ skill: 'fractions', exerciseType: 'worksheet', difficulty: 'easy', quantity: 5, rationale: 'Practice equivalent fractions.' }], limitations: [] },
    { remedialPath: [{ step: 'fractions review', activity: 'Review fraction equivalence with visual models.', successCriterion: 'Four of five fraction exercises correct.' }], limitations: [] }
  ];
}

function makeService(outputs: any[], onCall?: (call: any, index: number) => void) {
  const calls: any[] = [];
  const service = new AiWorkflowService({
    generateTask: async (_principal: any, taskKey: string, input: any) => {
      const index = calls.length;
      const call = { taskKey, input };
      calls.push(call);
      if (onCall) onCall(call, index);
      return { json: outputs[index], text: '', provider: 'provider-' + (index + 1), model: 'model-' + (index + 1), latencyMs: 20, quota: {} };
    }
  } as any);
  return { service, calls };
}

test('learning workflow routes each teaching capability through its own task and contract', async () => {
  const harness = makeService(validOutputs());
  const result = await harness.service.runLearningClassAnalysis(principal, evidence);
  assert.deepEqual(harness.calls.map((call) => call.taskKey), taskKeys);
  assert.ok(harness.calls.every((call) => call.input.dataMinimized === true && call.input.json === true));
  assert.equal(result.stages.length, 6);
  assert.deepEqual(result.stages.map((stage) => stage.provider), taskKeys.map((_key, index) => 'provider-' + (index + 1)));
  const nextLesson = result.result.nextLesson as Record<string, unknown>;
  assert.equal(nextLesson.topic, 'fractions');
  assert.deepEqual(nextLesson.prerequisites, ['inverse operations']);
  assert.equal((result.result.practiceRecommendations as any[]).length, 1);
  assert.equal((result.result.remedialPath as any[]).length, 1);
  assert.equal(result.requiresTeacherApproval, true);
  assert.equal(result.applied, false);
  assert.ok(harness.calls[1].input.prompt.includes('Original evidence'));
  assert.ok(harness.calls.slice(2).every((call) =>
    !call.input.prompt.includes('Original evidence') &&
    !call.input.prompt.includes('questionEvidence') &&
    /verified claims/i.test(call.input.prompt)
  ));
});

test('workflow rejects oversized input before contacting any provider', async () => {
  let calls = 0;
  const service = new AiWorkflowService({ generateTask: async () => { calls += 1; } } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, { content: 'x'.repeat(21000) }));
  assert.equal(calls, 0);
});

test('workflow rejects non-object evidence before provider dispatch', async () => {
  let calls = 0;
  const service = new AiWorkflowService({ generateTask: async () => { calls += 1; } } as any);
  await assert.rejects(() => service.runLearningClassAnalysis(principal, [] as any));
  assert.equal(calls, 0);
});

test('workflow stops after malformed extraction output', async () => {
  const harness = makeService([[]]);
  await assert.rejects(() => harness.service.runLearningClassAnalysis(principal, evidence));
  assert.equal(harness.calls.length, 1);
});

test('workflow stops before recommendations when independent review rejects the analysis', async () => {
  const outputs = validOutputs();
  outputs[1] = { accepted: false, verifiedStrengths: [], verifiedGaps: [], rejectedClaims: ['unsupported'], limitations: ['weak evidence'] };
  const harness = makeService(outputs);
  await assert.rejects(() => harness.service.runLearningClassAnalysis(principal, evidence));
  assert.equal(harness.calls.length, 2);
});

test('workflow fails closed when reviewer accepts but verifies no claims', async () => {
  const outputs = validOutputs();
  outputs[1] = { accepted: true, verifiedStrengths: [], verifiedGaps: [], rejectedClaims: [], limitations: [] };
  const harness = makeService(outputs);
  await assert.rejects(() => harness.service.runLearningClassAnalysis(principal, evidence));
  assert.equal(harness.calls.length, 2);
});

test('workflow rejects reviewer topics absent from source question evidence', async () => {
  const outputs = validOutputs();
  outputs[1] = { accepted: true, verifiedStrengths: [], verifiedGaps: [{ topic: 'geometry', evidence: '42%', priority: 'high' }], rejectedClaims: [], limitations: [] };
  const harness = makeService(outputs);
  await assert.rejects(() => harness.service.runLearningClassAnalysis(principal, evidence));
  assert.equal(harness.calls.length, 2);
});

test('workflow rejects numeric evidence absent from source aggregates', async () => {
  const outputs = validOutputs();
  outputs[1] = { accepted: true, verifiedStrengths: [], verifiedGaps: [{ topic: 'fractions', evidence: '99% accuracy', priority: 'high' }], rejectedClaims: [], limitations: [] };
  const harness = makeService(outputs);
  await assert.rejects(() => harness.service.runLearningClassAnalysis(principal, evidence));
  assert.equal(harness.calls.length, 2);
});

test('workflow rejects next lesson topics not grounded in verified claims', async () => {
  const outputs = validOutputs();
  outputs[2] = { topic: 'geometry', objective: 'practice geometry shapes', limitations: [] };
  const harness = makeService(outputs);
  await assert.rejects(() => harness.service.runLearningClassAnalysis(principal, evidence));
  assert.equal(harness.calls.length, 3);
});

test('workflow permits grade-appropriate upstream prerequisites outside assessment evidence', async () => {
  const outputs = validOutputs();
  outputs[3] = { prerequisites: ['geometry constructions'], limitations: ['Prerequisite inferred from grade-level subject knowledge; teacher review required.'] };
  const harness = makeService(outputs);
  const result = await harness.service.runLearningClassAnalysis(principal, evidence);
  assert.equal(harness.calls.length, 6);
  assert.deepEqual((result.result.nextLesson as Record<string, unknown>).prerequisites, ['geometry constructions']);
  assert.equal(result.requiresTeacherApproval, true);
  assert.equal(result.applied, false);
});

test('workflow rejects practice skills unrelated to verified claims', async () => {
  const outputs = validOutputs();
  outputs[4] = { practiceRecommendations: [{ skill: 'geometry constructions', exerciseType: 'worksheet', difficulty: 'easy', quantity: 3, rationale: 'Practice.' }], limitations: [] };
  const harness = makeService(outputs);
  await assert.rejects(() => harness.service.runLearningClassAnalysis(principal, evidence));
  assert.equal(harness.calls.length, 5);
});

test('workflow rejects remedial steps unrelated to verified claims', async () => {
  const outputs = validOutputs();
  outputs[5] = { remedialPath: [{ step: 'geometry review', activity: 'Review shapes.', successCriterion: 'Four correct.' }], limitations: [] };
  const harness = makeService(outputs);
  await assert.rejects(() => harness.service.runLearningClassAnalysis(principal, evidence));
  assert.equal(harness.calls.length, 6);
});
