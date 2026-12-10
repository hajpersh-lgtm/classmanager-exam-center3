import { correctAnswerText } from '../exams/snapshot';

/**
 * Snapshot comparison for the shared exam bank's versions.
 *
 * Two versions are compared by their content, never by their number or date:
 * the caller passes the two frozen snapshots and this module says exactly which
 * questions were added, removed, modified or reordered, and which metadata
 * fields changed. It is pure so the rules are unit-testable without a database.
 */

export interface VersionMeta {
  title?: string;
  description?: string;
  grade?: string;
  field?: string;
  subject?: string;
  chapter?: string;
  topic?: string;
  examType?: string;
  difficulty?: string;
  durationMinutes?: number;
  questionCount?: number;
  totalScore?: number | string;
}

export interface VersionContent {
  snapshot?: any;
  meta?: VersionMeta;
}

/** The bank metadata a version row carries, as the comparison expects it. */
export function metaOfVersion(row: {
  title?: string;
  description?: string;
  grade?: string;
  field?: string;
  subject?: string;
  chapter?: string;
  topic?: string;
  examType?: string;
  difficulty?: string;
}): VersionMeta {
  return {
    title: row.title || '',
    description: row.description || '',
    grade: row.grade || '',
    field: row.field || '',
    subject: row.subject || '',
    chapter: row.chapter || '',
    topic: row.topic || '',
    examType: row.examType || '',
    difficulty: row.difficulty || ''
  };
}

export interface DiffChange {
  field: string;
  from: any;
  to: any;
}

export interface DiffQuestion {
  id: string;
  text: string;
  index: number;
}

export interface DiffModifiedQuestion extends DiffQuestion {
  changes: DiffChange[];
}

export interface DiffReorderedQuestion {
  id: string;
  text: string;
  from: number;
  to: number;
}

export interface VersionDiff {
  changed: boolean;
  meta: DiffChange[];
  questions: {
    added: DiffQuestion[];
    removed: DiffQuestion[];
    modified: DiffModifiedQuestion[];
    reordered: DiffReorderedQuestion[];
  };
  counts: { added: number; removed: number; modified: number; reordered: number; meta: number };
}

/** The metadata fields the comparison reports, in the order the UI shows them. */
const META_FIELDS: Array<[keyof VersionMeta, string]> = [
  ['title', 'title'],
  ['description', 'description'],
  ['grade', 'grade'],
  ['field', 'field'],
  ['subject', 'subject'],
  ['chapter', 'chapter'],
  ['topic', 'topic'],
  ['examType', 'type'],
  ['difficulty', 'difficulty'],
  ['durationMinutes', 'durationMinutes'],
  ['questionCount', 'questionCount'],
  ['totalScore', 'totalScore']
];

function normalize(value: any): any {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    Object.keys(value)
      .sort()
      .forEach((key) => {
        out[key] = normalize(value[key]);
      });
    return out;
  }
  return value;
}

function same(a: any, b: any): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function text(value: any, max = 240): string {
  const clean = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

function questionsOf(snapshot: any): any[] {
  const list = snapshot && Array.isArray(snapshot.questions) ? snapshot.questions : [];
  return list.filter((row) => row && typeof row === 'object');
}

function pairsText(question: any): string[] {
  return (question.pairs || [])
    .filter((pair: any) => pair && pair.left != null)
    .map((pair: any) => String(pair.left) + ' ← ' + String(pair.right == null ? '' : pair.right));
}

/** The fields a teacher would call "the question changed", grouped for display. */
function questionChanges(previous: any, next: any): DiffChange[] {
  const changes: DiffChange[] = [];
  if (!same(previous.type, next.type)) changes.push({ field: 'type', from: previous.type, to: next.type });
  if (!same(previous.text, next.text)) changes.push({ field: 'text', from: text(previous.text), to: text(next.text) });
  if (!same(Number(previous.points) || 0, Number(next.points) || 0)) {
    changes.push({ field: 'points', from: Number(previous.points) || 0, to: Number(next.points) || 0 });
  }
  if (!same(previous.options || [], next.options || [])) {
    changes.push({ field: 'options', from: (previous.options || []).slice(), to: (next.options || []).slice() });
  }
  if (!same(previous.pairs || [], next.pairs || [])) {
    changes.push({ field: 'pairs', from: pairsText(previous), to: pairsText(next) });
  }
  const keyBefore = correctAnswerText(previous as any);
  const keyAfter = correctAnswerText(next as any);
  if (keyBefore !== keyAfter) changes.push({ field: 'correct', from: keyBefore, to: keyAfter });
  if (!same(previous.explanation || '', next.explanation || '')) {
    changes.push({ field: 'explanation', from: text(previous.explanation), to: text(next.explanation) });
  }
  if (!same(previous.mediaUrl || '', next.mediaUrl || '')) {
    changes.push({ field: 'mediaUrl', from: previous.mediaUrl || '', to: next.mediaUrl || '' });
  }
  return changes;
}

/**
 * Which questions really changed place.
 *
 * Absolute positions alone cannot answer that: inserting a question at the top
 * pushes every later question down one index without reordering anything. So
 * only the questions both versions share are compared, and a question counts as
 * moved when the set of shared questions in front of it changed — exactly the
 * difference between "the list shifted" and "this question was dragged".
 */
function reorderedIds(commonBefore: string[], commonAfter: string[]): Set<string> {
  const moved = new Set<string>();
  if (commonBefore.length < 2) return moved;
  if (commonBefore.every((id, index) => id === commonAfter[index])) return moved;

  const predecessors = new Map<string, Set<string>>();
  const seenBefore = new Set<string>();
  commonBefore.forEach((id) => {
    predecessors.set(id, new Set(seenBefore));
    seenBefore.add(id);
  });
  const seenAfter = new Set<string>();
  commonAfter.forEach((id) => {
    const before = predecessors.get(id) || new Set<string>();
    const sameSet = before.size === seenAfter.size && Array.from(before).every((other) => seenAfter.has(other));
    if (!sameSet) moved.add(id);
    seenAfter.add(id);
  });
  return moved;
}

/** The shared question ids, in each version's order, without duplicates. */
function commonOrder(list: any[], known: Map<string, unknown>): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  list.forEach((row) => {
    const id = String(row.id);
    if (seen.has(id) || !known.has(id)) return;
    seen.add(id);
    order.push(id);
  });
  return order;
}

/**
 * Compares two published versions. Question identity is the snapshot question
 * id — the same row keeps its id across versions — so an edited question is
 * reported as modified, not as one removal plus one addition.
 */
export function diffVersions(previous: VersionContent, next: VersionContent): VersionDiff {
  const before = previous || {};
  const after = next || {};

  const meta: DiffChange[] = [];
  META_FIELDS.forEach(([key, field]) => {
    const from = (before.meta || {})[key];
    const to = (after.meta || {})[key];
    if (same(from, to)) return;
    const numeric = key === 'durationMinutes' || key === 'questionCount' || key === 'totalScore';
    meta.push({
      field,
      from: numeric ? Number(from) || 0 : text(from),
      to: numeric ? Number(to) || 0 : text(to)
    });
  });
  // The frozen snapshot carries the exam's own title/description/timing too;
  // a difference there counts even when the bank metadata was not retyped.
  const snapshotMeta: Array<[string, any, any]> = [
    ['title', before.snapshot?.title, after.snapshot?.title],
    ['description', before.snapshot?.description, after.snapshot?.description],
    ['durationMinutes', before.snapshot?.durationMinutes, after.snapshot?.durationMinutes],
    ['totalScore', before.snapshot?.totalScore, after.snapshot?.totalScore],
    ['type', before.snapshot?.type, after.snapshot?.type]
  ];
  snapshotMeta.forEach(([field, from, to]) => {
    if (same(from, to)) return;
    if (meta.some((row) => row.field === field)) return;
    const numeric = field === 'durationMinutes' || field === 'totalScore';
    meta.push({ field, from: numeric ? Number(from) || 0 : text(from), to: numeric ? Number(to) || 0 : text(to) });
  });

  const previousQuestions = questionsOf(before.snapshot);
  const nextQuestions = questionsOf(after.snapshot);
  const previousById = new Map(previousQuestions.map((row, index) => [String(row.id), { row, index }]));
  const nextById = new Map(nextQuestions.map((row, index) => [String(row.id), { row, index }]));

  const added: DiffQuestion[] = [];
  const removed: DiffQuestion[] = [];
  const modified: DiffModifiedQuestion[] = [];
  const reordered: DiffReorderedQuestion[] = [];

  const moved = reorderedIds(commonOrder(previousQuestions, nextById), commonOrder(nextQuestions, previousById));

  nextQuestions.forEach((row, index) => {
    const id = String(row.id);
    const before0 = previousById.get(id);
    if (!before0) {
      added.push({ id, text: text(row.text, 160), index });
      return;
    }
    const changes = questionChanges(before0.row, row);
    if (changes.length) modified.push({ id, text: text(row.text, 160), index, changes });
    if (moved.has(id)) {
      reordered.push({ id, text: text(row.text, 160), from: before0.index, to: index });
    }
  });
  previousQuestions.forEach((row, index) => {
    const id = String(row.id);
    if (!nextById.has(id)) removed.push({ id, text: text(row.text, 160), index });
  });

  const counts = {
    added: added.length,
    removed: removed.length,
    modified: modified.length,
    reordered: reordered.length,
    meta: meta.length
  };
  return {
    changed: counts.added + counts.removed + counts.modified + counts.reordered + counts.meta > 0,
    meta,
    questions: { added, removed, modified, reordered },
    counts
  };
}
