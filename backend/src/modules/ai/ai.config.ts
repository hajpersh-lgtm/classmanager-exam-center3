/**
 * Server-side configuration for the central AI gateway.
 *
 * Everything is read on access (not frozen at import) so tests can point the
 * gateway at their own provider and a deployment can rotate a value without a
 * code change. No credential ever leaves this module: it is only handed to the
 * active provider adapter.
 */

export interface AiConfig {
  provider: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
  providerSettings: Record<string, unknown>;
  dailyRequestLimit: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_DAILY_REQUEST_LIMIT = 50;

function trimmed(value: string | undefined): string {
  return String(value == null ? '' : value).trim();
}

function parseSettings(raw: string | undefined): Record<string, unknown> {
  if (!raw || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    // A malformed settings blob is ignored; its content is never logged.
    return {};
  }
}

function resolveTimeoutMs(): number {
  const value = Number(process.env.AI_TIMEOUT_MS);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(value), 1_000), 120_000);
}

function resolveDailyRequestLimit(): number {
  const raw = process.env.AI_DAILY_REQUEST_LIMIT;
  if (raw === undefined || raw.trim() === '') return DEFAULT_DAILY_REQUEST_LIMIT;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_DAILY_REQUEST_LIMIT;
}

/** Read on every call so tests and runtime rotation are honoured. */
export function getAiConfig(): AiConfig {
  return {
    provider: trimmed(process.env.AI_PROVIDER),
    model: trimmed(process.env.AI_MODEL),
    apiKey: trimmed(process.env.AI_API_KEY),
    timeoutMs: resolveTimeoutMs(),
    providerSettings: parseSettings(process.env.AI_PROVIDER_SETTINGS),
    dailyRequestLimit: resolveDailyRequestLimit()
  };
}
