/**
 * Server-side provider classification for the Content Studio.
 *
 * Security decisions (cost, internal/external data flow) never come from the
 * request body or from the editable database row: they are derived from this
 * trusted catalog plus the server environment. Unknown providers are
 * prohibited by default. Cost is classified in three explicit states:
 *
 *   - confirmed_free — proven free by this catalog (e.g. internal test adapters)
 *   - paid           — known to incur cost
 *   - unknown        — cost depends on model/account/quota/billing and is NOT
 *                      assumed free (Groq, Gemini and OpenRouter are classified here)
 *
 * Any provider that is not confirmed free is fail-closed and only becomes
 * usable when the product owner explicitly sets
 * the provider-specific opt-in variable on the server.
 */

export type ProviderKind = 'internal' | 'external' | 'unknown';
export type ProviderCostStatus = 'confirmed_free' | 'paid' | 'unknown';

export const PROVIDER_COST_LABELS: Record<ProviderCostStatus, string> = {
  confirmed_free: 'رایگان تأییدشده',
  paid: 'هزینه‌دار',
  unknown: 'هزینه نامشخص / مشروط'
};

export interface ProviderClassification {
  provider: string;
  known: boolean;
  /** `internal` means the adapter never sends source text off the server. */
  kind: ProviderKind;
  /** True only for providers explicitly classified as paid. */
  isPaid: boolean;
  costStatus: ProviderCostStatus;
  costLabel: string;
  /** True when the cost is not confirmed free and therefore needs server opt-in. */
  requiresOptIn: boolean;
  /** True only when the server opt-in environment variable is exactly `yes`. */
  optInEnabled: boolean;
  /** True only for confirmed-free providers or when the server explicitly allows them. */
  paidAllowed: boolean;
  /** True when the provider is known and its cost policy allows use. */
  allowed: boolean;
}

interface ProviderCatalogEntry {
  kind: 'internal' | 'external';
  costStatus: ProviderCostStatus;
}

const PROVIDER_CATALOG: Record<string, ProviderCatalogEntry> = {
  // Gemini's real cost depends on model, account, quota and billing state, so
  // it is never assumed free without server-side evidence/opt-in.
  gemini: { kind: 'external', costStatus: 'unknown' },
  // Groq's cost depends on the selected model and the account's current plan/quota.
  groq: { kind: 'external', costStatus: 'unknown' },
  openai: { kind: 'external', costStatus: 'paid' },
  openrouter: { kind: 'external', costStatus: 'unknown' },
  deepseek: { kind: 'external', costStatus: 'paid' },
  anthropic: { kind: 'external', costStatus: 'paid' },
  // Test-only adapters registered when NODE_ENV=test; they never call a network.
  mock: { kind: 'internal', costStatus: 'confirmed_free' },
  'studio-test': { kind: 'internal', costStatus: 'confirmed_free' }
};

/**
 * Provider-specific, exact opt-in variables. The legacy global
 * AI_CONTENT_ALLOW_PAID_PROVIDER flag is intentionally ignored so enabling
 * one provider can never implicitly authorize another.
 */
const PROVIDER_OPT_IN_ENV: Readonly<Record<string, string>> = Object.freeze({
  gemini: 'AI_PROVIDER_ALLOW_GEMINI',
  groq: 'AI_PROVIDER_ALLOW_GROQ',
  openai: 'AI_PROVIDER_ALLOW_OPENAI',
  openrouter: 'AI_PROVIDER_ALLOW_OPENROUTER',
  deepseek: 'AI_PROVIDER_ALLOW_DEEPSEEK'
});

export function providerOptInEnvironmentName(providerId: string): string | null {
  const provider = String(providerId || '').trim().toLowerCase();
  return PROVIDER_OPT_IN_ENV[provider] || null;
}

/** Exact, case-sensitive opt-in for this provider only. */
export function providerOptInAllowedByServer(providerId: string): boolean {
  const envName = providerOptInEnvironmentName(providerId);
  return !!envName && process.env[envName] === 'yes';
}

export function classifyProvider(providerId: string): ProviderClassification {
  const provider = String(providerId || '').trim().toLowerCase();
  const entry = PROVIDER_CATALOG[provider];
  const known = !!entry;
  const costStatus: ProviderCostStatus = entry ? entry.costStatus : 'unknown';
  const optInEnabled = providerOptInAllowedByServer(provider);
  const requiresOptIn = known && costStatus !== 'confirmed_free';
  const paidAllowed = known && (!requiresOptIn || optInEnabled);
  return {
    provider: provider || String(providerId || ''),
    known,
    kind: entry ? entry.kind : 'unknown',
    isPaid: known && costStatus === 'paid',
    costStatus,
    costLabel: PROVIDER_COST_LABELS[costStatus],
    requiresOptIn,
    optInEnabled,
    paidAllowed,
    allowed: known && paidAllowed
  };
}

export function isExternalProvider(providerId: string): boolean {
  return classifyProvider(providerId).kind === 'external';
}
