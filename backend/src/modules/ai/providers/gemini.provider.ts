import {
  AiProvider,
  AiProviderError,
  AiProviderRequest,
  AiProviderResponse,
  AiProviderUsage
} from './ai-provider';

/**
 * Google Gemini adapter for the central AI gateway.
 *
 * It talks to the official Gemini API over HTTPS with the REST contract, using
 * the `x-goog-api-key` header so the credential never appears in a URL, a log
 * line or an error. Business logic stays in AiGatewayService: this class only
 * translates the gateway request into a Gemini call and maps failures to the
 * gateway's standard error codes.
 *
 * Nothing here is enabled implicitly: the adapter is registered in the provider
 * registry, but it only becomes active when `AI_PROVIDER=gemini`, `AI_MODEL` and
 * `AI_API_KEY` are configured on the server.
 */

/** Official endpoint. No base-URL override exists, so no proxy or bypass path. */
export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

/** Minimal fetch surface, so tests can inject a stub without a network call. */
export interface GeminiFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<any>;
}

export type GeminiFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  }
) => Promise<GeminiFetchResponse>;

interface GeminiPart {
  text?: string;
}

interface GeminiCandidate {
  content?: { parts?: GeminiPart[] };
  finishReason?: string;
}

interface GeminiPayload {
  candidates?: GeminiCandidate[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: { code?: number; message?: string; status?: string };
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function tokenCount(value: unknown): number | undefined {
  const number = asFiniteNumber(value);
  return number !== undefined && number >= 0 ? Math.round(number) : undefined;
}

function clampNumber(value: unknown, min: number, max: number): number | undefined {
  const number = asFiniteNumber(value);
  if (number === undefined) return undefined;
  return Math.min(Math.max(number, min), max);
}

/**
 * Only documented, harmless generation settings are forwarded. Arbitrary
 * settings are ignored on purpose: safety settings and similar controls must
 * not be overridden through an environment blob.
 */
function buildGenerationConfig(request: AiProviderRequest): Record<string, unknown> {
  const settings = request.settings || {};
  const config: Record<string, unknown> = {};

  const temperature = clampNumber(settings.temperature, 0, 2);
  if (temperature !== undefined) config.temperature = temperature;

  const topP = clampNumber(settings.topP, 0, 1);
  if (topP !== undefined) config.topP = topP;

  const topK = clampNumber(settings.topK, 1, 100);
  if (topK !== undefined) config.topK = Math.round(topK);

  const maxOutputTokens = request.maxTokens ?? clampNumber(settings.maxOutputTokens, 1, 65_536);
  if (maxOutputTokens !== undefined) config.maxOutputTokens = Math.round(maxOutputTokens);

  if (Array.isArray(settings.stopSequences)) {
    const stopSequences = settings.stopSequences.filter(
      (value): value is string => typeof value === 'string' && value.length > 0
    );
    if (stopSequences.length) config.stopSequences = stopSequences.slice(0, 5);
  }

  if (request.json) {
    config.responseMimeType = 'application/json';
    if (settings.responseSchema && typeof settings.responseSchema === 'object' && !Array.isArray(settings.responseSchema)) {
      config.responseSchema = settings.responseSchema;
    }
  }

  const thinkingBudget = clampNumber(settings.thinkingBudget, 0, 65_536);
  if (thinkingBudget !== undefined) config.thinkingConfig = { thinkingBudget: Math.round(thinkingBudget) };

  return config;
}

/** Gemini may wrap JSON in a markdown fence even when asked for raw JSON. */
function parseStructuredText(text: string): unknown {
  const attempts = [text];
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) attempts.push(fenced[1]);
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt);
    } catch {
      // Try the next form; a failure never includes the provider text.
    }
  }
  throw new AiProviderError('AI_INVALID_RESPONSE');
}

function mapStatus(status: number, body: GeminiPayload | null): AiProviderError {
  const message = String(body?.error?.message || '').toLowerCase();
  const reason = String(body?.error?.status || '').toUpperCase();

  if (status === 401 || status === 403) return new AiProviderError('AI_INVALID_CREDENTIALS');
  if (status === 400 && (reason === 'UNAUTHENTICATED' || reason === 'PERMISSION_DENIED' || message.includes('api key'))) {
    return new AiProviderError('AI_INVALID_CREDENTIALS');
  }
  if (status === 408 || status === 504) return new AiProviderError('AI_TIMEOUT');
  if (status === 429) {
    // 429 covers both per-minute throttling and an exhausted project quota;
    // only an explicit quota/billing/spend message is treated as exhaustion.
    const quota = reason === 'RESOURCE_EXHAUSTED' && /(quota|billing|spend)/.test(message);
    return new AiProviderError(quota ? 'AI_PROVIDER_QUOTA_EXHAUSTED' : 'AI_RATE_LIMITED');
  }
  if (status >= 500) return new AiProviderError('AI_UNAVAILABLE');
  return new AiProviderError('AI_PROVIDER_REJECTED');
}

export class GeminiProvider implements AiProvider {
  readonly id = 'gemini';
  readonly requiresApiKey = true;

  constructor(private readonly fetchImpl: GeminiFetch = globalThis.fetch as unknown as GeminiFetch) {}

  async generate(request: AiProviderRequest): Promise<AiProviderResponse> {
    const model = String(request.model || '')
      .trim()
      .replace(/^models\//, '');
    if (!request.apiKey) throw new AiProviderError('AI_INVALID_CREDENTIALS');
    if (!model) throw new AiProviderError('AI_INVALID_RESPONSE');

    const body: Record<string, unknown> = {
      contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
      generationConfig: buildGenerationConfig(request)
    };
    if (request.system && request.system.trim()) {
      body.systemInstruction = { parts: [{ text: request.system }] };
    }

    const controller = new AbortController();
    const abort = () => controller.abort();
    if (request.signal.aborted) throw new AiProviderError('AI_TIMEOUT');
    request.signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.max(1, request.timeoutMs));

    let response: GeminiFetchResponse;
    try {
      response = await this.fetchImpl(
        `${GEMINI_API_BASE}/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // Header auth keeps the key out of URLs, proxies and access logs.
            'x-goog-api-key': request.apiKey
          },
          body: JSON.stringify(body),
          signal: controller.signal
        }
      );
    } catch {
      if (controller.signal.aborted) throw new AiProviderError('AI_TIMEOUT');
      throw new AiProviderError('AI_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', abort);
    }

    // An error body is not guaranteed to be JSON; the HTTP status still maps to
    // a standard gateway code when it is not.
    let payload: GeminiPayload | null = null;
    try {
      payload = (await response.json()) as GeminiPayload;
    } catch {
      payload = null;
    }

    if (!response.ok) throw mapStatus(response.status, payload);
    if (!payload) throw new AiProviderError('AI_INVALID_RESPONSE');

    if (payload.promptFeedback?.blockReason) throw new AiProviderError('AI_CONTENT_BLOCKED');

    const candidate = Array.isArray(payload?.candidates) ? payload.candidates[0] : undefined;
    const finishReason = String(candidate?.finishReason || '').toUpperCase();
    if (['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'RECITATION'].includes(finishReason)) {
      throw new AiProviderError('AI_CONTENT_BLOCKED');
    }
    const text = (candidate?.content?.parts || [])
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('')
      .trim();
    if (!text) throw new AiProviderError('AI_INVALID_RESPONSE');

    const usage = this.toUsage(payload.usageMetadata, request.settings);
    if (request.json) {
      return { text, json: parseStructuredText(text), usage };
    }
    return { text, usage };
  }

  /**
   * Gemini reports token counts, not a price. When the operator supplies the
   * current per-million-token prices in `AI_PROVIDER_SETTINGS.pricing`, the
   * cost is estimated locally and explicitly labelled as an estimate.
   */
  private toUsage(
    metadata: GeminiPayload['usageMetadata'],
    settings: Record<string, unknown>
  ): AiProviderUsage | undefined {
    if (!metadata) return undefined;
    const promptTokens = tokenCount(metadata.promptTokenCount);
    const completionTokens = tokenCount(metadata.candidatesTokenCount);
    const reportedTotal = tokenCount(metadata.totalTokenCount);
    const totalTokens =
      reportedTotal ?? (promptTokens !== undefined || completionTokens !== undefined
        ? (promptTokens || 0) + (completionTokens || 0)
        : undefined);
    if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) return undefined;

    const usage: AiProviderUsage = { promptTokens, completionTokens, totalTokens };
    const pricing = settings?.pricing as { inputPerMillion?: unknown; outputPerMillion?: unknown; currency?: unknown } | undefined;
    const inputPrice = asFiniteNumber(pricing?.inputPerMillion);
    const outputPrice = asFiniteNumber(pricing?.outputPerMillion);
    if (inputPrice !== undefined && outputPrice !== undefined && inputPrice >= 0 && outputPrice >= 0) {
      const cost =
        ((promptTokens || 0) / 1_000_000) * inputPrice + ((completionTokens || 0) / 1_000_000) * outputPrice;
      usage.cost = Math.round(cost * 1_000_000) / 1_000_000;
      usage.currency = typeof pricing?.currency === 'string' && pricing.currency.trim()
        ? pricing.currency.trim().toUpperCase()
        : 'USD';
      usage.costEstimated = true;
    }
    return usage;
  }
}
