import test from 'node:test';
import assert from 'node:assert/strict';
import { AttemptsService } from '../modules/attempts/attempts.service';
import { Principal } from '../common/principal';

const teacher: Principal = {
  kind: 'user',
  userId: '11111111-1111-1111-1111-111111111111',
  sessionId: '22222222-2222-2222-2222-222222222222'
};

function makeService(options: { status?: string; questions?: any[]; snapshotQuestions?: any[] } = {}) {
  let gatewayCalls = 0;
  let lastPrompt = '';
  let managerChecks = 0;
  const attempt = {
    id: '33333333-3333-3333-3333-333333333333',
    workspaceId: '44444444-4444-4444-4444-444444444444',
    status: options.status || 'submitted',
    snapshot: { questions: options.snapshotQuestions || [] }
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


test('AI grading prioritizes the published answer key when one exists', async () => {
  const harness = makeService({
    questions: [{
      type: 'short',
      questionId: 'keyed-question',
      answer: 'پاسخ دانش‌آموز',
      requiresManual: true
    }],
    snapshotQuestions: [{
      id: 'keyed-question',
      type: 'short',
      text: 'سؤال',
      points: 2,
      acceptedAnswers: ['پاسخ مرجع', 'پاسخ معادل'],
      subject: 'علوم',
      difficulty: 'متوسط',
      tags: ['فصل اول']
    }]
  });
  await harness.service.suggestAiGrading(teacher, '33333333-3333-3333-3333-333333333333');
  assert.equal(harness.gatewayCalls(), 1);
  assert.ok(harness.lastPrompt().includes('"evaluationMode":"answer_key"'));
  assert.ok(harness.lastPrompt().includes('پاسخ مرجع / پاسخ معادل'));
  assert.ok(harness.lastPrompt().includes('در درجهٔ اول فقط با پاسخ‌نامه'));
});

test('AI grading may use relevant curriculum knowledge when the published snapshot has no answer key', async () => {
  const harness = makeService({
    questions: [{
      type: 'essay',
      questionId: 'unkeyed-question',
      answer: 'پاسخ تشریحی دانش‌آموز',
      requiresManual: true
    }],
    snapshotQuestions: [{
      id: 'unkeyed-question',
      type: 'essay',
      text: 'سؤال تشریحی',
      points: 4,
      subject: 'علوم',
      difficulty: 'متوسط',
      tags: ['انرژی']
    }]
  });
  await harness.service.suggestAiGrading(teacher, '33333333-3333-3333-3333-333333333333');
  assert.equal(harness.gatewayCalls(), 1);
  assert.ok(harness.lastPrompt().includes('"evaluationMode":"curriculum_knowledge"'));
  assert.ok(harness.lastPrompt().includes('"referenceAnswer":null'));
  assert.ok(harness.lastPrompt().includes('دانش کتاب درسی متناسب'));
  assert.ok(harness.lastPrompt().includes('منبع ساختگی نساز'));
});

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
      { type: 'fill', questionId: 'auto-fill', answer: 'exact answer', needsReview: false, requiresManual: false },
      { type: 'essay', questionId: 'already-scored', answer: 'previously reviewed', requiresManual: true, teacherScore: 1 }
    ]
  });
  await harness.service.suggestAiGrading(teacher, '33333333-3333-3333-3333-333333333333');
  assert.equal(harness.gatewayCalls(), 1);
  for (const type of supported) assert.ok(harness.lastPrompt().includes(type === 'fill' ? 'student response 0' : type === 'short' ? 'student response 1' : 'student response 2'));
  assert.ok(!harness.lastPrompt().includes('empty-essay'));
  assert.ok(!harness.lastPrompt().includes('previously reviewed'));
});

test('exam-wide batch eligibility includes only unresolved non-empty text answers', () => {
  const harness = makeService();
  const isReviewable = (harness.service as any).hasAiReviewableRows.bind(harness.service);
  assert.equal(isReviewable({ questions: [
    { type: 'fill', answer: 'unresolved', needsReview: true },
    { type: 'short', answer: 'manual', requiresManual: true },
    { type: 'essay', answer: 'already marked', requiresManual: true, teacherScore: 1 },
    { type: 'essay', answer: 'essay answer', requiresManual: true }
  ] }), true);
  assert.equal(isReviewable({ questions: [
    { type: 'mcq', answer: '1', requiresManual: true },
    { type: 'multi', answer: ['a'], needsReview: true },
    { type: 'tf', answer: true, requiresManual: true },
    { type: 'matching', answer: { a: 'b' }, requiresManual: true },
    { type: 'numeric', answer: '12', requiresManual: true },
    { type: 'fill', answer: '   ', requiresManual: true },
    { type: 'short', answer: 'exact', requiresManual: false, needsReview: false },
    { type: 'essay', answer: 'already marked', requiresManual: true, teacherScore: 1 }
  ] }), false);
});

async function runBatchWorkerSuggestion(result: any) {
  const writes: Array<{ sql: string; params: any[] }> = [];
  const dataSource = {
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes('WITH candidate AS')) {
        return [{ id: 9, batch_id: '66666666-6666-6666-6666-666666666666', attempt_id: '33333333-3333-3333-3333-333333333333', attempts: 7 }];
      }
      if (sql.includes('SELECT requested_by, workspace_id')) {
        return [{ requested_by: '11111111-1111-1111-1111-111111111111', workspace_id: '44444444-4444-4444-4444-444444444444' }];
      }
      writes.push({ sql, params });
      return [];
    }
  };
  const service = new AttemptsService(
    dataSource as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any
  );
  (service as any).suggestAiGrading = async () => result;
  await (service as any).processAiGradingBatchQueue();
  const itemWrite = writes.find((entry) => entry.sql.includes('UPDATE ai_exam_grading_batch_items') && entry.sql.includes('suggestions ='));
  return { status: itemWrite?.params?.[1], sql: itemWrite?.sql, params: itemWrite?.params };
}

test('batch worker marks complete high-confidence suggestions ready for teacher approval', async () => {
  const status = await runBatchWorkerSuggestion({
    expectedCount: 2,
    suggestions: [
      { questionId: 'q1', suggestedScore: 1, confidence: 'high' },
      { questionId: 'q2', suggestedScore: 0.75, confidence: 'high' }
    ],
    provider: 'mock', model: 'mock', latencyMs: 1
  });
  assert.equal(status.status, 'ready_for_review');
});

test('batch worker routes incomplete or uncertain suggestions to separate teacher review', async () => {
  const incomplete = await runBatchWorkerSuggestion({
    expectedCount: 2,
    suggestions: [{ questionId: 'q1', suggestedScore: 1, confidence: 'high' }]
  });
  assert.equal(incomplete.status, 'needs_teacher_review');
  const uncertain = await runBatchWorkerSuggestion({
    expectedCount: 1,
    suggestions: [{ questionId: 'q1', suggestedScore: 0.5, confidence: 'medium' }]
  });
  assert.equal(uncertain.status, 'needs_teacher_review');
});


test('batch worker fences result writes to the current lease generation', async () => {
  const result = await runBatchWorkerSuggestion({
    expectedCount: 1,
    suggestions: [{ questionId: 'q1', suggestedScore: 1, confidence: 'high' }]
  });
  assert.match(result.sql, /attempts = \$7 AND lease_until > now\(\)/);
  assert.equal(result.params[6], 7, 'the result write must carry the generation returned by the claim');
});


async function makeApprovalHarness(confidence = 'high') {
  const calls: any[] = [];
  const writes: string[] = [];
  const suggestion = {
    questionId: 'text-q1',
    suggestedScore: 1.25,
    maxScore: 2,
    confidence,
    rationale: 'پاسخ مفهوم اصلی را پوشش داده است.'
  };
  const record = {
    status: 'pending_manual',
    details: {
      questions: [{
        questionId: 'text-q1',
        type: 'essay',
        points: 2,
        answer: 'student response',
        requiresManual: true,
        teacherScore: null
      }]
    }
  };
  const query = async (sql: string) => {
    if (sql.includes('SELECT * FROM ai_exam_grading_batches')) {
      return [{ id: 'batch-1', workspace_id: 'workspace-1', status: 'completed' }];
    }
    if (sql.includes('SELECT id, attempt_id, suggestions')) {
      return [{ id: 9, attempt_id: 'attempt-1', suggestions: [suggestion], status: 'ready_for_review' }];
    }
    if (sql.includes("status = 'ready_for_review'")) return [{ id: 9 }];
    if (sql.includes("SET status = 'approved'")) writes.push(sql);
    return [];
  };
  const dataSource = {
    query,
    transaction: async (callback: any) => callback({ query })
  };
  const service = new AttemptsService(
    dataSource as any, {} as any, { requireManager: async () => undefined } as any,
    {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    { find: async () => [record] } as any, {} as any, {} as any, {} as any
  );
  (service as any).grade = async (...args: any[]) => { calls.push(args); if (args[4]?.aiBatchItemId) writes.push('approved'); };
  (service as any).refreshAiGradingBatch = async () => undefined;
  (service as any).getAiGradingBatch = async () => ({ batchId: 'batch-1', status: 'completed' });
  return { service, calls, writes };
}

test('teacher approval applies only high-confidence suggestions through the normal grading writer', async () => {
  const harness = await makeApprovalHarness('high');
  const result = await harness.service.approveReadyAiGradingBatch(teacher.userId!, 'batch-1');
  assert.equal(result.approval.approved, 1);
  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.calls[0], [teacher.userId, 'attempt-1', { '0': 1.25 }, undefined, { requireUnscored: true, aiBatchItemId: 9 }]);
  assert.equal(harness.writes.length, 1);
});

test('teacher approval refuses a suggestion whose confidence is not high', async () => {
  const harness = await makeApprovalHarness('medium');
  const result = await harness.service.approveReadyAiGradingBatch(teacher.userId!, 'batch-1');
  assert.equal(result.approval.approved, 0);
  assert.equal(result.approval.failed, 1);
  assert.equal(harness.calls.length, 0);
  assert.equal(harness.writes.length, 0);
});
