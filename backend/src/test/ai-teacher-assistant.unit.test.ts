import test from 'node:test';
import assert from 'node:assert/strict';
import { AiTeacherAssistantService, sanitizeTeacherAssistantText } from '../modules/ai-teacher-assistant/ai-teacher-assistant.service';

const teacher: any = { kind: 'user', userId: 'teacher-1', workspaceId: 'workspace-1', sessionId: 'test' };

test('teacher assistant removes direct identifiers and bounds teacher text', () => {
  const clean = sanitizeTeacherAssistantText('برای دانش‌آموز با شماره 09123456789 و کد 1234567890 برنامه بده.');
  assert.ok(!clean.includes('09123456789'));
  assert.ok(!clean.includes('1234567890'));
  assert.ok(!sanitizeTeacherAssistantText('کد ملی: 123 456 7890').includes('123 456 7890'));
  assert.ok(!sanitizeTeacherAssistantText('کد ملی: ۱۲۳-۴۵۶-۷۸۹۰').includes('۱۲۳-۴۵۶-۷۸۹۰'));
  assert.ok(clean.includes('[حذف‌شده]'));
  for (const phone of ['۰۹۱۲۳۴۵۶۷۸۹', '٠٩١٢٣٤٥٦٧٨٩', '+۹۸۹۱۲۳۴۵۶۷۸۹', '۰۹۱۲-۳۴۵-۶۷۸۹']) {
    const sanitized = sanitizeTeacherAssistantText('تماس: ' + phone);
    assert.ok(!sanitized.includes(phone), 'phone digits must be removed: ' + phone);
  }
  assert.equal(sanitizeTeacherAssistantText('x'.repeat(5000)).length, 4000);
});

test('teacher assistant uses only the server-owned task route and records metadata without prompt content', async () => {
  const calls: any[] = [];
  const audits: any[] = [];
  const service = new AiTeacherAssistantService(
    { requireManager: async () => undefined } as any,
    { generateTask: async (_principal: any, task: string, input: any) => {
      calls.push({ task, input });
      return { text: 'پیشنهاد آموزشی', provider: 'provider-a', model: 'model-a', latencyMs: 42 };
    } } as any,
    { record: async (entry: any) => audits.push(entry) } as any
  );
  const result = await service.ask(teacher, 'چطور مفهوم کسر را با فعالیت گروهی آموزش بدهم؟');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].task, 'teacher.assistant');
  assert.equal(calls[0].input.dataMinimized, true);
  assert.equal(result.answer, 'پیشنهاد آموزشی');
  assert.equal(result.applied, false);
  assert.equal(audits.length, 1);
  assert.equal(JSON.stringify(audits[0].metadata).includes('چطور مفهوم'), false);
});

test('teacher assistant rejects missing workspace, non-teacher and empty requests before provider call', async () => {
  let calls = 0;
  const service = new AiTeacherAssistantService(
    { requireManager: async () => undefined } as any,
    { generateTask: async () => { calls += 1; } } as any,
    { record: async () => undefined } as any
  );
  await assert.rejects(() => service.ask({ ...teacher, workspaceId: null }, 'یک درخواست معتبر برای راهنمایی آموزشی'));
  await assert.rejects(() => service.ask({ ...teacher, kind: 'student' }, 'یک درخواست معتبر برای راهنمایی آموزشی'));
  await assert.rejects(() => service.ask(teacher, ''));
  assert.equal(calls, 0);
});
