import { createHash } from 'node:crypto';
import { shared } from '../shared/engine';

/**
 * Normalized content hashes for duplicate detection.
 *
 * The canonical form of a question/exam/game comes from the shared engine
 * (src/core/duplicates.js), so the browser and the backend agree on what
 * «the same content» means. Only the hash is stored: a SHA-256 of that
 * canonical text, indexed per table.
 */
function sha256(canonical: string): string {
  return createHash('sha256').update(String(canonical || ''), 'utf8').digest('hex');
}

export function questionContentHash(question: any): string {
  return sha256(shared.duplicates.canonicalQuestion(question || {}));
}

export function examContentHash(exam: any, questions: any[]): string {
  return sha256(shared.duplicates.canonicalExam(exam || {}, questions || []));
}

export function gameContentHash(game: any): string {
  return sha256(shared.duplicates.canonicalGame(game || {}));
}
