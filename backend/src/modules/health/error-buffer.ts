/**
 * A bounded, in-memory record of recent operational (5xx) errors.
 *
 * The purpose is a short "what just went wrong" list on the health centre, not
 * a log store: at most 25 distinct errors are kept in the process, repeated
 * identical errors collapse into one entry with a counter, and nothing is ever
 * written to disk. Keeping it in memory also means it can never grow the
 * database during an outage.
 *
 * Only the method, the path without its query string, the HTTP status and the
 * error code are stored. No request body, header, cookie, stack trace or
 * exception message is kept, so a token or a national code in a payload can
 * never appear here.
 */
export interface OperationalErrorSample {
  /** First occurrence, ISO 8601. */
  at: string;
  /** Most recent occurrence, ISO 8601. */
  lastAt: string;
  method: string;
  path: string;
  status: number;
  code: string;
  /** How many identical errors collapsed into this entry. */
  count: number;
}

const MAX_SAMPLES = 25;

const samples: OperationalErrorSample[] = [];

/**
 * Strips everything that could carry user input: the query string, the
 * fragment, UUIDs (they identify records) and any control character. What is
 * left is the route shape, which is all the dashboard needs.
 */
export function sanitizePath(raw: unknown): string {
  let value = String(raw == null ? '' : raw);
  const query = value.indexOf('?');
  if (query >= 0) value = value.slice(0, query);
  const hash = value.indexOf('#');
  if (hash >= 0) value = value.slice(0, hash);
  value = value.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id');
  value = value.replace(/[^\x20-\x7e\u0600-\u06FF/:._-]/g, '');
  return value.slice(0, 160) || '/';
}

export function recordOperationalError(input: {
  method?: unknown;
  path?: unknown;
  status?: unknown;
  code?: unknown;
  at?: Date;
}): void {
  const at = (input.at || new Date()).toISOString();
  const sample: OperationalErrorSample = {
    at,
    lastAt: at,
    method: String(input.method == null ? 'GET' : input.method).toUpperCase().slice(0, 10),
    path: sanitizePath(input.path),
    status: Number(input.status) || 500,
    code: String(input.code == null ? 'INTERNAL' : input.code).slice(0, 40),
    count: 1
  };
  const existing = samples.find(
    (item) =>
      item.method === sample.method &&
      item.path === sample.path &&
      item.status === sample.status &&
      item.code === sample.code
  );
  if (existing) {
    existing.count += 1;
    existing.lastAt = at;
    return;
  }
  samples.unshift(sample);
  if (samples.length > MAX_SAMPLES) samples.length = MAX_SAMPLES;
}

export function recentOperationalErrors(limit = 10): OperationalErrorSample[] {
  const count = Math.max(1, Math.min(Number(limit) || 10, MAX_SAMPLES));
  return samples.slice(0, count).map((item) => ({ ...item }));
}

/** Test seam: clears the buffer so one assertion never sees another's errors. */
export function clearOperationalErrors(): void {
  samples.length = 0;
}
