/*
 * One canonical JSON form for every digest this server computes.
 *
 * A hash or an HMAC is only as trustworthy as the bytes it is computed over. If
 * two call sites serialize the same object differently — key order, an
 * `undefined` that one drops and the other keeps, an array that one flattens —
 * the same logical value produces two different digests and a signature that
 * verified a moment ago stops verifying for no visible reason.
 *
 * So there is exactly one implementation, and every CMQ digest uses it:
 * `questionContentFingerprint`, `approvalContentHash`, the confirmation and
 * content-approval signatures, the question-registry signature and the backup
 * manifest. This is the algorithm those digests have always used, moved here
 * unchanged, so every digest stored before this module existed still verifies.
 *
 * The rules, in full:
 *   - `null`, booleans, strings and numbers are `JSON.stringify`d; a value that
 *     stringifies to nothing (a function, a symbol) becomes the text `null`.
 *   - an array is `[` + its items, each canonicalized, joined by `,` + `]`;
 *     a hole or `undefined` therefore becomes `null`, so positions never shift.
 *   - an object is `{` + its own enumerable keys, sorted by code unit, with
 *     `undefined`-valued keys dropped, each rendered as `"key":<value>`, joined
 *     by `,` + `}`.
 *
 * Deliberately NOT part of the form: `undefined` object values (dropped, so an
 * omitted field and an explicit `undefined` agree), property order, prototype
 * members, and anything non-JSON. Numbers keep JavaScript's own `JSON.stringify`
 * rendering — this is a canonical *ordering* form, not RFC 8785 JCS, and
 * documents that rely on JCS's number rules must not be signed with it.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}';
}
