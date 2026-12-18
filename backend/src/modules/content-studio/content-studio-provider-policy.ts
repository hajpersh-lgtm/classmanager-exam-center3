/**
 * Server-side provider classification for the Content Studio.
 *
 * Security decisions (paid/free, internal/external data flow) never come from
 * the request body or from the editable database row: they are derived from
 * this trusted catalog plus the server environment. Unknown providers are
 * prohibited by default, and a paid provider only becomes usable when the
 * product owner explicitly sets `AI_CONTENT_ALLOW_PAID_PROVIDER=yes`.
 */

export type ProviderKind = 'internal' | 'external' | 'unknown';

export interface ProviderClassification {
  provider: string;
  known: boolean;
  /** `internal` means the adapter never sends source text off the server. */
  kind: ProviderKind;
  isPaid: boolean;
  /** True only for free/known providers or when the server explicitly allows paid ones. */
  paidAllowed: boolean;
  /** True when the provider is known and its paid policy allows use. */
  allowed: boolean;
}

interface ProviderCatalogEntry {
  kind: 'internal' | 'external';
  isPaid: boolean;
}

const PROVIDER_CATALOG: Record<string, ProviderCatalogEntry> = {
  gemini: { kind: 'external', isPaid: false },
  openai: { kind: 'external', isPaid: true },
  anthropic: { kind: 'external', isPaid: true },
  // Test-only adapters registered when NODE_ENV=test; they never call a network.
  mock: { kind: 'internal', isPaid: false },
  'studio-test': { kind: 'internal', isPaid: false }
};

/** Exact, case-sensitive opt-in required to enable a paid provider. */
export function paidProviderAllowedByServer(): boolean {
  return process.env.AI_CONTENT_ALLOW_PAID_PROVIDER === 'yes';
}

export function classifyProvider(providerId: string): ProviderClassification {
  const provider = String(providerId || '').trim().toLowerCase();
  const entry = PROVIDER_CATALOG[provider];
  const known = !!entry;
  const isPaid = entry ? entry.isPaid : true;
  const paidAllowed = known && (!isPaid || paidProviderAllowedByServer());
  return {
    provider: provider || String(providerId || ''),
    known,
    kind: entry ? entry.kind : 'unknown',
    isPaid,
    paidAllowed,
    allowed: known && paidAllowed
  };
}

export function isExternalProvider(providerId: string): boolean {
  return classifyProvider(providerId).kind === 'external';
}
