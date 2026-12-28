import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const source = fs.readFileSync(path.join(process.cwd(), 'src/ui/server-teacher.js'), 'utf8');

test('teacher grading screen exposes durable batch progress, retry and explicit approval', () => {
  assert.ok(source.includes("/ai-grading-batches/latest"));
  assert.ok(source.includes("/exams/' + examId + '/ai-grading-batches"));
  assert.ok(source.includes("/ai-grading-batches/' + batch.batchId + '/approve-ready"));
  assert.ok(source.includes("/ai-grading-batches/' + batch.batchId + '/retry-failed"));
  assert.ok(source.includes('تأیید همه پیشنهادهای مطمئن'));
  assert.ok(source.includes('هیچ پاسخ‌برگی نهایی یا نتیجه‌ای منتشر نمی‌شود'));
});

test('teacher can inspect AI rationale and place a suggestion in the editable score field', () => {
  assert.ok(source.includes('پیشنهاد هوش مصنوعی'));
  assert.ok(source.includes('aiSuggestion.rationale'));
  assert.ok(source.includes('قرار دادن پیشنهاد در کادر نمره'));
  assert.ok(source.includes("openSubmission(item.attemptId, item.suggestions)"));
});
