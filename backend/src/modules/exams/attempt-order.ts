import { randomInt } from 'node:crypto';

/**
 * The question order one attempt runs in.
 *
 * The order is decided **once**, on the server, when the attempt starts, and is
 * then frozen inside the attempt's own snapshot. Every later read — the
 * student's page after a refresh, a resume after a dropped connection, the
 * grading record, the released result — is built from that stored order, so the
 * questions can never move under a student mid-exam.
 *
 * The shuffle is a Fisher–Yates pass over the question ids with a
 * cryptographically random source: every permutation is reachable and none is
 * favoured, and two students get independent orders. The ids themselves are
 * shuffled, never the questions' content, so points, options, the answer key
 * and the grading rules are untouched.
 *
 * Only the top-level questions move. A grouped true/false question keeps its
 * statements inside it, in the order the teacher wrote them, because they are
 * one question with its own internal structure — the same rule for any future
 * question whose parts are not independent.
 */

/** A source of uniformly random integers in `[0, maxExclusive)`. */
export type Rng = (maxExclusive: number) => number;

export const cryptoRng: Rng = (maxExclusive) => randomInt(maxExclusive);

/** A uniformly random permutation of `ids`, without mutating the input. */
export function shuffledIds(ids: string[], rng: Rng = cryptoRng): string[] {
  const out = ids.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = rng(i + 1);
    const held = out[i];
    out[i] = out[j];
    out[j] = held;
  }
  return out;
}

/**
 * The questions in the attempt's stored order.
 *
 * Ids the stored order does not name (a snapshot written by an older version)
 * keep their relative order at the end, and an id the order names but the
 * snapshot no longer holds is skipped, so a mismatched order can never drop or
 * duplicate a question.
 */
export function orderByIds<T extends { id: string }>(questions: T[], order: string[] | null | undefined): T[] {
  if (!Array.isArray(order) || !order.length) return questions.slice();
  const byId = new Map(questions.map((question) => [question.id, question]));
  const out: T[] = [];
  const seen = new Set<string>();
  for (const id of order) {
    const question = byId.get(id);
    if (!question || seen.has(id)) continue;
    seen.add(id);
    out.push(question);
  }
  for (const question of questions) {
    if (!seen.has(question.id)) out.push(question);
  }
  return out;
}
