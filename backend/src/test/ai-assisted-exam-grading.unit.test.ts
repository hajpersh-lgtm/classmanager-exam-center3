import test from 'node:test';
import assert from 'node:assert/strict';
import { AttemptsService } from '../modules/attempts/attempts.service';
import { Principal } from '../common/principal';

const teacher: Principal = {
  kind: 'user',
  userId: '11111111-1111-1111-1111-111111111111',
  sessionId: '22222222-2222-2222-2222-222222222222'
};

function makeService(options: { status?: string; questions?: any[] } = {}) {
  let gatewayCalls = 0;
  let lastPrompt = '';
  let managerChecks = 0;
  const attempt = {
    id: '33333333-3333-3333-3333-333333333333',
    workspaceId: '44444444-4444-4444-4444-444444444444',
    status: options.status || 'submitted',
    snapshot: { questions: [] }
  };
  const record = {
    id: '55555555-5555-5555-5555-555555555555',
    status: 'pending_manual',
    details: { questions: options.questions || [] }
  };
  const gateway = {
    generateTask: async (_principal: any, _task: any, request: any) => {
      gatewayCalls += 1;
      lastPrompt = request.prompt;
      return { json: { suggestions: [] }, provider: 'mock', model: 'mock', latencyMs: 1 };
    }
  };
  const access = {
    requireManager: async () => { managerChecks += 1; }
  };
  const attempts = { findOne: async () => attempt };
  const grading = { findOne: async () => record };
  const service = new AttemptsService(
    {} as any, {} as any, access as any, attempts as any, {} as any, {} as any,
    {} as any, {} as any, {} as any, grading as any, {} as any, {} as any, gateway as any
  );
  return { service, gatewayCalls: () => gatewayCalls, managerChecks: () => managerChecks, lastPrompt: () => lastPrompt };
}

test('AI grading suggestions do not call a provider when no question needs review', async () => {
  const harness = makeService();
  const result = await harness.service.suggestAiGrading(teacher, '33333333-3333-3333-3333-333333333333');
  assert.deepEqual(result.suggestions, []);
  assert.equal(result.requiresTeacherApproval, undefined);
  assert.equal(harness.managerChecks(), 1);
  assert.equal(harness.gatewayCalls(), 0);
});

test('AI grading suggestions reject an attempt that is still in progress', async () => {
  const harness = makeService({ status: 'in_progress' });
  await assert.rejects(
    () => harness.service.suggestAiGrading(teacher, '33333333-3333-3333-3333-333333333333')
  );
  assert.equal(harness.managerChecks(), 1);
  assert.equal(harness.gatewayCalls(), 0);
});

test('AI grading suggestions reject a non-teacher principal before reading an attempt', async () => {
  const harness = makeService();
  await assert.rejects(
    () => harness.service.suggestAiGrading({ kind: 'student', studentId: 'student' } as any, '33333333-3333-3333-3333-333333333333')
  );
  assert.equal(harness.managerChecks(), 0);
  assert.equal(harness.gatewayCalls(), 0);
});

test('AI grading never sends objective question types to a provider', async () => {
  const objectiveTypes = ['mcq', 'multi', 'tf', 'matching', 'numeric'];
  const harness = makeService({
    questions: objectiveTypes.map((type, index) => ({
      type,
      questionId: 'objective-' + index,
      answer: 'student answer',
      requiresManual: true,
      needsReview: true
    }))
  });
  const result = await harness.service.suggestAiGrading(teacher, '33333333-3333-3333-3333-333333333333');
  assert.deepEqual(result.suggestions, []);
  assert.equal(harness.gatewayCalls(), 0);
});

test('AI grading sends only non-empty fill, short and essay answers', async () => {
  const supported = ['fill', 'short', 'essay'];
  const harness = makeService({
    questions: [
      ...supported.map((type, index) => ({
        type,
        questionId: 'text-' + index,
        answer: 'student response ' + index,
        requiresManual: true
      })),
      { type: 'essay', questionId: 'empty-essay', answer: '   ', requiresManual: true },
      { type: 'fill', questionId: 'auto-fill', answer: 'exact answer', needsReview: false, requiresManual: false }
    ]
  });
  await harness.service.suggestAiGrading(teacher, '33333333-3333-3333-3333-333333333333');
  assert.equal(harness.gatewayCalls(), 1);
  for (const type of supported) assert.ok(harness.lastPrompt().includes(type === 'fill' ? 'student response 0' : type === 'short' ? 'student response 1' : 'student response 2'));
  assert.ok(!harness.lastPrompt().includes('empty-essay'));
});

test('exam-wide batch eligibility includes only unresolved non-empty text answers', () => {
  const harness = makeService();
  const isReviewable = (harness.service as any).hasAiReviewableRows.bind(harness.service);
  assert.equal(isReviewable({ questions: [
    { type: 'fill', answer: 'unresolved', needsReview: true },
    { type: 'short', answer: 'manual', requiresManual: true },
    { type: 'essay', answer: 'essay answer', requiresManual: true }
  ] }), true);
  assert.equal(isReviewable({ questions: [
    { type: 'mcq', answer: '1', requiresManual: true },
    { type: 'multi', answer: ['a'], needsReview: true },
    { type: 'tf', answer: true, requiresManual: true },
    { type: 'matching', answer: { a: 'b' }, requiresManual: true },
    { type: 'numeric', answer: '12', requiresManual: true },
    { type: 'fill', answer: '   ', requiresManual: true },
    { type: 'short', answer: 'exact', requiresManual: false, needsReview: false }
  ] }), false);
});
