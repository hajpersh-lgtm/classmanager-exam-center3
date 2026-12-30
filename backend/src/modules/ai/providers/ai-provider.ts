/**
 * The one contract every AI provider adapter implements.
 *
 * Business logic (features, quotas, usage records) talks to this interface
 * only; swapping providers is a server configuration change, never a feature
 * rewrite. Adapters receive the credential per call and must never log it.
 */

export interface AiProviderUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /** Monetary cost, either reported by the provider or estimated from pricing. */
  cost?: number;
  currency?: string;
  /** True when `cost` was estimated locally, not reported by the provider. */
  costEstimated?: boolean;
}

export interface AiProviderRequest {
  model: string;
  /** Handed to the adapter only; never returned to a caller or logged. */
  apiKey: string;
  system?: string;
  prompt: string;
  /** Ask the provider for a structured JSON answer when it supports it. */
  json: boolean;
  maxTokens?: number;
  timeoutMs: number;
  settings: Record<string, unknown>;
  signal: AbortSignal;
}

export interface AiProviderResponse {
  text: string;
  /** Present when the adapter can return structured output directly. */
  json?: unknown;
  usage?: AiProviderUsage;
}

/** The only surface business logic knows about; adapters live behind it. */
export interface AiProvider {
  readonly id: string;
  /** Adapters that authenticate with a secret declare it; the mock adapter does not. */
  readonly requiresApiKey: boolean;
  generate(request: AiProviderRequest): Promise<AiProviderResponse>;
}

export type AiProviderErrorCode =
  | 'AI_INVALID_CREDENTIALS'
  | 'AI_PROVIDER_ACCESS_DENIED'
  | 'AI_PROVIDER_REGION_RESTRICTED'
  | 'AI_UNAVAILABLE'
  | 'AI_TIMEOUT'
  | 'AI_RATE_LIMITED'
  | 'AI_PROVIDER_QUOTA_EXHAUSTED'
  | 'AI_PROVIDER_CAPACITY_EXCEEDED'
  | 'AI_PROVIDER_MODEL_NOT_FOUND'
  | 'AI_PROVIDER_PAID_MODEL'
  | 'AI_PROVIDER_REJECTED'
  | 'AI_CONTENT_BLOCKED'
  | 'AI_INVALID_RESPONSE';

/** Adapters throw this so the gateway can map failures without leaking details. */
export class AiProviderError extends Error {
  constructor(public readonly code: AiProviderErrorCode) {
    super(code);
    this.name = 'AiProviderError';
  }
}
