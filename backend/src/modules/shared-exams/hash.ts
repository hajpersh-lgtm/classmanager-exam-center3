import { createHash } from 'node:crypto';

/**
 * The publication fingerprint of a shared exam.
 *
 * One implementation, used by the publish path and by the duplicate scan, so
 * "same content" can never mean two different things. `publishedAt` is
 * deliberately excluded: publishing the same content twice must be recognised
 * as a duplicate, not as a new version.
 */
export function stableStringify(value: any): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  if (typeof value === 'object') {
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + stableStringify(value[key]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}

export function examContentHash(snapshot: any, meta: any): string {
  const content = {
    questions: (snapshot && snapshot.questions) || [],
    title: (snapshot && snapshot.title) || '',
    description: (snapshot && snapshot.description) || '',
    type: (snapshot && snapshot.type) || '',
    durationMinutes: Number((snapshot && snapshot.durationMinutes) || 0),
    settings: (snapshot && snapshot.settings) || {},
    gradingSettings: (snapshot && snapshot.gradingSettings) || {},
    totalScore: Number((snapshot && snapshot.totalScore) || 0),
    meta: {
      title: meta.title || '',
      description: meta.description || '',
      grade: meta.grade || '',
      field: meta.field || '',
      subject: meta.subject || '',
      chapter: meta.chapter || '',
      topic: meta.topic || '',
      examType: meta.examType || '',
      difficulty: meta.difficulty || ''
    }
  };
  return createHash('sha256').update(stableStringify(content)).digest('hex');
}
