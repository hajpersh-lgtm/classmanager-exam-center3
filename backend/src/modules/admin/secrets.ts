import crypto from 'node:crypto';

/**
 * Constant-time comparison for the bootstrap secret.
 *
 * Both sides are hashed first, so the comparison takes the same time for any
 * input length and never leaks the configured secret's length through timing.
 */
export function secretsMatch(provided: string | null | undefined, expected: string | null | undefined): boolean {
  if (!provided || !expected) return false;
  const providedDigest = crypto.createHash('sha256').update(String(provided)).digest();
  const expectedDigest = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}
