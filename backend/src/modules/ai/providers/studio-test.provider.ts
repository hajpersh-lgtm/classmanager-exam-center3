import { AiProvider, AiProviderRequest, AiProviderResponse } from './ai-provider';

/**
 * Test-only adapter for the AI Content Studio suite.
 *
 * Registered only when NODE_ENV=test. It reads the structured
 * `<generation_request>` JSON block the studio prompt always includes and
 * returns CMQ-shaped questions for it, so the HTTP generation path is exercised
 * end to end without a network call or a real key. It is never registered in
 * production and never changes the existing teacher-tool `mock` adapter.
 */
export class ContentStudioTestProvider implements AiProvider {
  readonly id = 'studio-test';
  readonly requiresApiKey = false;

  async generate(request: AiProviderRequest): Promise<AiProviderResponse> {
    if (request.signal.aborted) throw new Error('aborted');
    const meta = parseRequest(request.prompt);
    const count = Math.max(0, Math.min(meta.count || 1, 20));
    const start = Math.max(0, Number(meta.startIndex) || 0);
    const partial = /TEST_PARTIAL/.test(request.prompt) && start === 0;
    const produce = partial ? Math.min(1, count) : count;
    const questions: any[] = [];
    for (let index = 0; index < produce; index += 1) {
      questions.push(buildQuestion(meta, start + index));
    }
    const payload = { questions };
    const text = JSON.stringify(payload);
    const promptTokens = Math.ceil(request.prompt.length / 4);
    const completionTokens = Math.ceil(text.length / 4);
    return {
      text,
      json: payload,
      usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
    };
  }
}

function parseRequest(prompt: string): Record<string, any> {
  const match = /<generation_request>([\s\S]*?)<\/generation_request>/.exec(prompt);
  if (!match) return { count: 1, type: 'mcq', difficulty: 'متوسط', compliance: 'exact' };
  try {
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return { count: 1, type: 'mcq', difficulty: 'متوسط', compliance: 'exact' };
  }
}

function buildQuestion(meta: Record<string, any>, index: number): Record<string, any> {
  const type = meta.type === 'conceptual' || meta.type === 'combined' ? 'mcq' : meta.type || 'mcq';
  const topic = String(meta.topic || 'مبحث کتاب');
  const base = `سؤال آزمایشی ${index + 1} دربارهٔ ${topic}`;
  const explanation = `پاسخ تشریحی سؤال آزمایشی ${index + 1} بر پایهٔ متن کتاب برای ${topic}.`;
  const sources = Array.isArray(meta.sources) ? meta.sources : [];
  const sourceId = sources[0] && sources[0].sourceId ? String(sources[0].sourceId) : undefined;
  if (type === 'tf') {
    return {
      type: 'true_false',
      text: `${base}: این جمله درست است.`,
      correct: index % 2 === 0,
      explanation,
      difficulty: meta.difficulty,
      sourceId,
      sourcePage: meta.pageFrom || 1
    };
  }
  if (type === 'fill' || type === 'short') {
    return {
      type: type === 'fill' ? 'fill_blank' : 'short_answer',
      text: `${base}: پاسخ کوتاه را بنویسید.`,
      acceptedAnswers: ['پاسخ نمونه', `پاسخ ${index + 1}`],
      explanation,
      difficulty: meta.difficulty,
      sourceId,
      sourcePage: meta.pageFrom || 1
    };
  }
  if (type === 'essay') {
    return {
      type: 'essay',
      text: `${base}: توضیح دهید.`,
      explanation,
      gradingGuide: 'معیار تصحیح: اشاره به مفهوم اصلی و ارائهٔ مثال.',
      difficulty: meta.difficulty,
      sourceId,
      sourcePage: meta.pageFrom || 1
    };
  }
  if (type === 'numeric') {
    return {
      type: 'numeric',
      text: `${base}: حاصل محاسبه را بنویسید.`,
      numericAnswer: 12 + index,
      tolerance: 0.5,
      explanation,
      difficulty: meta.difficulty,
      sourceId,
      sourcePage: meta.pageFrom || 1
    };
  }
  return {
    type: 'single_choice',
    text: `${base}: کدام گزینه درست است؟`,
    options: ['گزینهٔ نخست', 'گزینهٔ دوم', 'گزینهٔ سوم', 'گزینهٔ چهارم'],
    correct: index % 4,
    explanation,
    difficulty: meta.difficulty,
    sourceId,
    sourcePage: meta.pageFrom || 1
  };
}
