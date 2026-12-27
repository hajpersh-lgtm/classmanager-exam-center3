import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultAiTaskRoutePolicy,
  isRetryableAiProviderFailure,
  normalizeAiTaskRoutePolicy
} from '../modules/ai/ai-task-router.service';
import { getAiTaskDefinition, listAiTaskDefinitions } from '../modules/ai/ai-task.registry';

test('the task catalog is server-owned and marks sensitive educational outputs for human approval', () => {
  const keys = listAiTaskDefinitions().map((item) => item.key);
  assert.ok(keys.includes('exam.grading'));
  assert.ok(keys.includes('learning.analysis'));
  assert.ok(keys.includes('teaching.recommendation'));
  assert.equal(getAiTaskDefinition('exam.grading')?.requiresHumanApproval, true);
  assert.equal(getAiTaskDefinition('learning.analysis')?.requiresDataMinimization, true);
  assert.equal(getAiTaskDefinition('teaching.recommendation')?.requiresJson, true);
  assert.equal(getAiTaskDefinition('not.registered'), null);
});

test('default routing policy is automatic, bounded and task-specific', () => {
  const grading = defaultAiTaskRoutePolicy('exam.grading');
  assert.equal(grading.mode, 'automatic');
  assert.equal(grading.timeoutMs, 45_000);
  assert.equal(grading.maxOutputTokens, 3_000);
  assert.equal(grading.allowFallback, true);
  assert.equal(grading.maxAttempts, 3);

  const assistant = defaultAiTaskRoutePolicy('teacher.assistant');
  assert.equal(assistant.timeoutMs, 30_000);
  assert.equal(assistant.maxOutputTokens, 2_000);
});

test('routing policy normalization enforces safe bounds and keeps manager order', () => {
  const normalized = normalizeAiTaskRoutePolicy('exam.grading', {
    mode: 'manual',
    targets: [
      { provider: 'groq', model: 'qwen/qwen3-27b' },
      { provider: 'gemini', model: 'gemini-2.5-flash' }
    ],
    timeoutMs: 999_999,
    maxOutputTokens: 99_999,
    maxAttempts: 99,
    allowFallback: false
  });
  assert.equal(normalized.mode, 'manual');
  assert.deepEqual(normalized.targets.map((item) => item.provider), ['groq', 'gemini']);
  assert.equal(normalized.timeoutMs, 45_000);
  assert.equal(normalized.maxOutputTokens, 3_000);
  assert.equal(normalized.maxAttempts, 3);
  assert.equal(normalized.allowFallback, false);
});

test('fallback is restricted to retryable provider failures', () => {
  for (const code of ['AI_TIMEOUT', 'AI_UNAVAILABLE', 'AI_RATE_LIMITED', 'AI_PROVIDER_QUOTA_EXHAUSTED', 'AI_INVALID_RESPONSE']) {
    assert.equal(isRetryableAiProviderFailure(code), true, code);
  }
  for (const code of ['AI_INVALID_CREDENTIALS', 'FORBIDDEN', 'AI_TEACHER_QUOTA_EXHAUSTED', 'VALIDATION_FAILED']) {
    assert.equal(isRetryableAiProviderFailure(code), false, code);
  }
});
