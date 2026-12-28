import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const source = fs.readFileSync(path.join(process.cwd(), 'src/ui/analytics.js'), 'utf8');

test('teacher analytics exposes an independent AI learning analysis action for the selected exam', () => {
  assert.ok(source.includes('تحلیل هوشمند یادگیری کلاس'));
  assert.ok(source.includes("client().post('/exams/' + filters.examId + '/ai-learning-analysis', {})"));
  assert.ok(source.includes('اجرای تحلیل هوشمند کلاس'));
  assert.ok(source.includes('در حال تحلیل داده‌های تجمیعی کلاس'));
});

test('AI learning analysis renders every validated recommendation section for teacher review', () => {
  for (const label of [
    'نقاط قوت کلاس',
    'شکاف‌های یادگیری',
    'پیشنهاد موضوع جلسهٔ بعد',
    'تمرین‌های پیشنهادی',
    'مسیر جبرانی پیشنهادی کلاس',
    'محدودیت‌ها:'
  ]) assert.ok(source.includes(label), label);
  assert.ok(source.includes('نیازمند تأیید معلم'));
  assert.ok(source.includes('هیچ برنامهٔ تدریس، تمرین، نمره یا نتیجه‌ای خودکار تغییر نکرده است'));
});

test('analysis UI does not expose a client-side apply or grade mutation action', () => {
  const start = source.indexOf('function renderAiLearningResult');
  const end = source.indexOf('const aiLearningCard', start);
  const panel = source.slice(start, end);
  assert.ok(!panel.includes('approve'));
  assert.ok(!panel.includes('gradeSubmission'));
  assert.ok(!panel.includes('finalize'));
});
