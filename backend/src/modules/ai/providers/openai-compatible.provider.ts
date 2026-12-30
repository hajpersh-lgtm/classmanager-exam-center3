import {
  AiProvider,
  AiProviderError,
  AiProviderRequest,
  AiProviderResponse,
  AiProviderUsage
} from './ai-provider';

/**
 * Small adapter for providers that implement the OpenAI Chat Completions
 * contract. Provider URLs are selected from this trusted allow-list; neither
 * the request body nor the database can supply an arbitrary URL.
 */
export const CLOUDFLARE_WORKERS_AI_PROVIDER_ID = 'cloudflare_workers_ai';
export const CLOUDFLARE_WORKERS_AI_DEFAULT_MODEL = '@cf/zai-org/glm-4.7-flash';

export function cloudflareWorkersAiEndpoint(accountId: string): string {
  const normalized = String(accountId || '').trim().toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(normalized)) throw new Error('Invalid Cloudflare account ID');
  return 'https://api.cloudflare.com/client/v4/accounts/' + normalized + '/ai/v1/chat/completions';
}

export const OPENAI_COMPATIBLE_ENDPOINTS: Readonly<Record<string, string>> = Object.freeze({
  groq: 'https://api.groq.com/openai/v1/chat/completions',
  openai: 'https://api.openai.com/v1/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  deepseek: 'https://api.deepseek.com/chat/completions'
});

export interface OpenAiCompatibleFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<any>;
}

export type OpenAiCompatibleFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  }
) => Promise<OpenAiCompatibleFetchResponse>;

interface ProviderErrorPayload {
  error?: { message?: string; type?: string; code?: string | number };
  errors?: Array<{ message?: string; code?: string | number }>;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function safeTokenCount(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number >= 0 ? Math.round(number) : undefined;
}

function parseJsonText(value: string): unknown {
  const candidates = [value];
  const fenced = value.match(new RegExp('^\\x60\\x60\\x60(?:json)?\\s*([\\s\\S]*?)\\s*\\x60\\x60\\x60$', 'i'));
  if (fenced) candidates.push(fenced[1]);
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Continue with the unfenced/fenced alternative without logging content.
    }
  }
  throw new AiProviderError('AI_INVALID_RESPONSE');
}

function mapHttpError(status: number, payload: ProviderErrorPayload | null): AiProviderError {
  const upstreamErrors = Array.isArray(payload?.errors) ? payload.errors : [];
  const upstreamCodes = [payload?.error?.code, ...upstreamErrors.map((item) => item?.code)]
    .filter((value) => value !== undefined && value !== null).map((value) => String(value).trim());
  const message = [payload?.error?.message, ...upstreamErrors.map((item) => item?.message)]
    .filter((value) => typeof value === 'string' && value.trim()).join(' ').toLowerCase();
  const type = String(payload?.error?.type || '').toLowerCase();
  const code = upstreamCodes.join(' ').toLowerCase();

  // Workers AI returns numeric codes inside an `errors` array.
  if (upstreamCodes.includes('3036') || /daily free allocation|daily quota.*exhausted/.test(message)) return new AiProviderError('AI_PROVIDER_QUOTA_EXHAUSTED');
  if (upstreamCodes.includes('3040')) return new AiProviderError('AI_PROVIDER_CAPACITY_EXCEEDED');
  if (upstreamCodes.includes('5035')) return new AiProviderError('AI_PROVIDER_PAID_MODEL');
  if (['5007', '3042', '5028'].some((value) => upstreamCodes.includes(value))) return new AiProviderError('AI_PROVIDER_MODEL_NOT_FOUND');
  if (['5018', '3041', '5016', '3023'].some((value) => upstreamCodes.includes(value))) return new AiProviderError('AI_PROVIDER_ACCESS_DENIED');

  if (status === 401 || /invalid.*(api.?key|credential)|incorrect.*api.?key/.test(message)) {
    return new AiProviderError('AI_INVALID_CREDENTIALS');
  }
  if (status === 403) {
    // Provider error codes/types can carry the restriction reason even when
    // the human-readable message is generic. Inspect all three only for
    // classification; never return or persist upstream text.
    const providerHint = [type, code, message].join(' ');
    // Provider type/code values commonly use snake_case; normalize separators so
    // values such as `country_restricted` are matched as explicit geo evidence.
    const normalizedProviderHint = providerHint.replace(/[_-]+/g, ' ');
    const geographicTarget = /\b(?:country|countries|region|regions|territory|territories)\b/.test(normalizedProviderHint);
    const geographicRestriction = /\b(?:restrict(?:ed|ion)?|block(?:ed)?|den(?:y|ied|ial)|not allowed|not permitted|unsupported|unavailable|not available|prohibited)\b/.test(normalizedProviderHint);
    const explicitGeographicPolicy = /\b(?:geograph(?:ic|ical|y)|geolocation|geo\s?restrict(?:ed|ion)?|location\s?based)\b/.test(normalizedProviderHint);
    const requesterLocationRestriction = /\b(?:from|in)\s+(?:your|this|the)\s+location\b/.test(normalizedProviderHint);
    if (geographicRestriction && (geographicTarget || explicitGeographicPolicy || requesterLocationRestriction)) {
      return new AiProviderError('AI_PROVIDER_REGION_RESTRICTED');
    }
    return new AiProviderError('AI_PROVIDER_ACCESS_DENIED');
  }
  if (status === 408 || status === 504) return new AiProviderError('AI_TIMEOUT');
  if (status === 429) {
    const exhausted = /(quota|billing|insufficient.*credit|spend.*limit|usage.*limit|monthly.*limit)/.test(message) ||
      /(quota_exceeded|billing_hard_limit)/.test(code);
    return new AiProviderError(exhausted ? 'AI_PROVIDER_QUOTA_EXHAUSTED' : 'AI_RATE_LIMITED');
  }
  if (status >= 500 || type === 'server_error') return new AiProviderError('AI_UNAVAILABLE');
  // Other 4xx responses usually mean a bad model ID, unsupported parameter,
  // invalid request shape or another provider-side validation failure. They
  // must not silently trigger a different provider/model fallback.
  return new AiProviderError('AI_PROVIDER_REJECTED');
}

function buildRequestBody(request: AiProviderRequest): Record<string, unknown> {
  const settings = request.settings || {};
  const messages: Array<{ role: string; content: string }> = [];
  if (typeof request.system === 'string' && request.system.trim()) {
    messages.push({ role: 'system', content: request.system });
  }
  messages.push({ role: 'user', content: request.prompt });

  const body: Record<string, unknown> = {
    model: request.model,
    messages
  };

  const temperature = finiteNumber(settings.temperature);
  if (temperature !== undefined && temperature >= 0 && temperature <= 2) {
    // Groq documents that a value of 0 is normalized to a tiny positive value.
    body.temperature = temperature === 0 ? 1e-8 : temperature;
  }

  const topP = finiteNumber(settings.topP);
  if (topP !== undefined && topP > 0 && topP <= 1) body.top_p = topP;

  const maxTokens = request.maxTokens ?? finiteNumber(settings.maxOutputTokens);
  if (maxTokens !== undefined && Number.isFinite(maxTokens) && maxTokens > 0) {
    body.max_tokens = Math.min(Math.floor(maxTokens), 131_072);
  }

  if (Array.isArray(settings.stopSequences)) {
    const stop = settings.stopSequences.filter(
      (item): item is string => typeof item === 'string' && item.length > 0
    ).slice(0, 4);
    if (stop.length) body.stop = stop;
  }

  // GLM-4.7-Flash can spend a very small completion budget on hidden reasoning,
  // leaving message.content empty. Cloudflare documents these controls for
  // reasoning-capable Workers AI models; keep the quick probe and chat output
  // focused on user-visible text.
  if (request.model === CLOUDFLARE_WORKERS_AI_DEFAULT_MODEL) {
    body.reasoning_effort = null;
    body.chat_template_kwargs = { enable_thinking: false };
  }

  if (request.json) body.response_format = { type: 'json_object' };
  return body;
}

function readUsage(value: any): AiProviderUsage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const promptTokens = safeTokenCount(value.prompt_tokens);
  const completionTokens = safeTokenCount(value.completion_tokens);
  const totalTokens = safeTokenCount(value.total_tokens) ??
    (promptTokens !== undefined || completionTokens !== undefined
      ? (promptTokens || 0) + (completionTokens || 0)
      : undefined);
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) return undefined;
  return { promptTokens, completionTokens, totalTokens };
}

/**
 * Shared OpenAI-compatible adapter. Concrete providers receive a fixed ID and
 * endpoint from the trusted registry; no user-controlled base URL is allowed.
 */
export class OpenAiCompatibleProvider implements AiProvider {
  readonly requiresApiKey = true;

  private readonly endpoint: string;

  constructor(
    readonly id: string,
    endpoint?: string,
    private readonly fetchImpl: OpenAiCompatibleFetch = globalThis.fetch as unknown as OpenAiCompatibleFetch
  ) {
    const resolvedEndpoint = endpoint || OPENAI_COMPATIBLE_ENDPOINTS[id];
    if (!/^[a-z0-9_-]{2,60}$/.test(id) || !resolvedEndpoint) {
      throw new Error('Unsupported OpenAI-compatible provider configuration');
    }
    this.endpoint = resolvedEndpoint;
  }

  async generate(request: AiProviderRequest): Promise<AiProviderResponse> {
    const model = String(request.model || '').trim();
    if (!request.apiKey) throw new AiProviderError('AI_INVALID_CREDENTIALS');
    if (!model || !request.prompt || !Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0) {
      throw new AiProviderError('AI_INVALID_RESPONSE');
    }
    if (request.signal.aborted) throw new AiProviderError('AI_TIMEOUT');

    const controller = new AbortController();
    const abort = () => controller.abort();
    request.signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.max(1, request.timeoutMs));

    let response: OpenAiCompatibleFetchResponse;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${request.apiKey}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify(buildRequestBody({ ...request, model })),
        signal: controller.signal
      });
    } catch {
      if (controller.signal.aborted) throw new AiProviderError('AI_TIMEOUT');
      throw new AiProviderError('AI_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', abort);
    }

    let payload: any = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok) throw mapHttpError(response.status, payload);

    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : undefined;
    const finishReason = String(choice?.finish_reason || '').toLowerCase();
    const refusal = choice?.message?.refusal;
    if ((typeof refusal === 'string' && refusal.trim()) || ['content_filter', 'safety'].includes(finishReason)) {
      throw new AiProviderError('AI_CONTENT_BLOCKED');
    }
    const content = choice?.message?.content;
    const text = typeof content === 'string'
      ? content.trim()
      : Array.isArray(content)
        ? content.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('').trim()
        : '';
    if (!text) throw new AiProviderError('AI_INVALID_RESPONSE');

    const usage = readUsage(payload?.usage);
    if (request.json) {
      return { text, json: parseJsonText(text), usage };
    }
    return { text, usage };
  }
}

/** Groq Cloud exposes an OpenAI-compatible Chat Completions endpoint. */
export class GroqProvider extends OpenAiCompatibleProvider {
  constructor(fetchImpl?: OpenAiCompatibleFetch) {
    super('groq', OPENAI_COMPATIBLE_ENDPOINTS.groq, fetchImpl);
  }
}

/** OpenAI uses the same wire contract but has a separate trusted endpoint. */
export class OpenAiProvider extends OpenAiCompatibleProvider {
  constructor(fetchImpl?: OpenAiCompatibleFetch) {
    super('openai', OPENAI_COMPATIBLE_ENDPOINTS.openai, fetchImpl);
  }
}


/** OpenRouter exposes a catalog of models through one OpenAI-compatible API. */
export class OpenRouterProvider extends OpenAiCompatibleProvider {
  constructor(fetchImpl?: OpenAiCompatibleFetch) {
    super('openrouter', OPENAI_COMPATIBLE_ENDPOINTS.openrouter, fetchImpl);
  }
}

/** DeepSeek's chat completion API accepts the OpenAI request shape. */
export class DeepSeekProvider extends OpenAiCompatibleProvider {
  constructor(fetchImpl?: OpenAiCompatibleFetch) {
    super('deepseek', OPENAI_COMPATIBLE_ENDPOINTS.deepseek, fetchImpl);
  }
}
