/**
 * A bounded, in-memory record of recent operational (5xx) errors.
 *
 * The purpose is a short "what just went wrong" list on the health centre, not
 * a log store: at most 25 distinct errors are kept in the process, repeated
 * identical errors collapse into one entry with a counter, and nothing is ever
 * written to disk. Keeping it in memory also means it can never grow the
 * database during an outage.
 *
 * Only the method, the sanitized route shape, the HTTP status and the error
 * code are stored. No request body, header, cookie, stack trace or exception
 * message is kept, and `sanitizePath` removes query strings, fragments, UUIDs
 * and numeric identifiers before the sample is created, so a token, a national
 * code or a phone number can never appear here — not even after the UI.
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

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/**
 * Six or more consecutive digits. This covers a ten-digit national ID, an
 * eleven-digit phone number and any other long numeric identifier, while a
 * year, a page number or a short slug stays readable in the route shape.
 */
const LONG_NUMBER = /[0-9]{6,}/g;
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i;

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // A literal `%` that is not an escape is not an encoding error worth
    // failing over; the raw text is sanitized as it is.
    return value;
  }
}

/**
 * Reduces a request path to its route shape before anything is stored.
 *
 * Everything that could carry user input is removed here, not in the UI: the
 * query string, the fragment, an absolute URL's scheme and host, UUIDs, any
 * numeric identifier of six digits or more (national IDs and phone numbers
 * included) and every control character. Percent-encoding is decoded first —
 * twice, so a double-encoded digit cannot slip past the numeric redaction —
 * and the query/fragment are stripped after decoding, so `%3Ftoken=…` cannot
 * smuggle a secret back in. What is left is the route shape, which is all the
 * dashboard needs.
 */
export function sanitizePath(raw: unknown): string {
  let value = String(raw == null ? '' : raw);
  value = value.replace(ABSOLUTE_URL, '');
  value = decodeOnce(decodeOnce(value));
  const hash = value.indexOf('#');
  if (hash >= 0) value = value.slice(0, hash);
  const query = value.indexOf('?');
  if (query >= 0) value = value.slice(0, query);
  // A delimiter that is still encoded after both passes belongs to a query
  // string or fragment that was encoded more than twice; cut there so nesting
  // cannot smuggle parameters into the stored route.
  const encodedDelimiter = value.search(/%(3f|23)/i);
  if (encodedDelimiter >= 0) value = value.slice(0, encodedDelimiter);
  // Nothing percent-encoded is kept: a remaining escape is unresolvable here
  // and only a caller could turn it back into an identifier or a secret.
  value = value.replace(/%[0-9a-f]{2}/gi, '');
  value = value.replace(UUID, ':id');
  // Capability tokens (backup downloads, game content) are long random strings
  // that the digit/UUID rules above do not catch; a 32+ character run of token
  // characters in a path is an identifier, never part of a route name.
  value = value.replace(/[A-Za-z0-9_-]{32,}/g, ':token');
  value = value.replace(LONG_NUMBER, ':id');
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
