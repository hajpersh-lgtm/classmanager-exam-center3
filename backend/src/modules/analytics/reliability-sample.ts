import { ExamAttempt, GradingRecord } from '../../database/entities';
import { ExamSnapshot } from '../exams/snapshot';

/** One eligible item with its score on every included answer sheet. */
export interface ReliabilityItem {
  id: string;
  points: number;
  scores: number[];
}

export interface ReliabilitySample {
  items: ReliabilityItem[];
  students: number;
}

interface SheetRow {
  earned: number | null;
  teacherScore: number | null;
  manual: boolean;
  points: number;
}

/** A persisted score, or null when the value is absent — zero is a score. */
function readScore(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const score = Number(value);
  return Number.isFinite(score) ? score : null;
}

function inRange(value: number | null, points: number): value is number {
  return value != null && value >= 0 && value <= points + 1e-9;
}

/**
 * Builds the reliability sample from persisted grading records.
 *
 * The eligible item set comes from the exam's published snapshot plus the
 * grading rows that actually scored each question, never from the items that
 * happen to be present on one sheet. A sheet with incomplete grading (a
 * pending manual score, or a missing/non-numeric item score) leaves the
 * sample as a whole, so one incomplete sheet can no longer delete an
 * otherwise eligible item for every other student. A manually graded item
 * enters the coefficient only when every included sheet carries a valid
 * teacher score for it; otherwise the item is excluded, never filled in.
 *
 * The returned arrays are dense and aligned: every item lists exactly the
 * same `students` answer sheets, so no coefficient is computed from a
 * different sample than the one it reports.
 */
export function buildReliabilitySample(
  attempts: Array<Pick<ExamAttempt, 'id'>>,
  recordByAttempt: Map<string, GradingRecord>,
  snapshot: ExamSnapshot
): ReliabilitySample {
  const meta = new Map<string, { id: string; points: number; order: number }>();
  (snapshot.questions || []).forEach((question, index) => {
    const id = String(question.id || '');
    const points = Number(question.points) || 0;
    if (!id || points <= 0 || meta.has(id)) return;
    meta.set(id, { id, points, order: index });
  });

  const sheets: Map<string, SheetRow>[] = [];
  for (const attempt of attempts) {
    const record = recordByAttempt.get(attempt.id);
    // A sheet with a pending manual score is incomplete as a whole.
    if (!record || record.status === 'pending_manual') continue;
    const details: any = record.details || {};
    const rows: any[] = Array.isArray(details.questions) ? details.questions : [];
    const sheet = new Map<string, SheetRow>();
    for (const row of rows) {
      const id = String(row.questionId || '');
      const points = Number(row.points) || 0;
      if (!id || points <= 0) continue;
      // A question missing from the published snapshot still counts when the
      // grading record scored it (an older frozen attempt).
      if (!meta.has(id)) meta.set(id, { id, points, order: meta.size });
      sheet.set(id, {
        earned: readScore(row.earned),
        teacherScore: readScore(row.teacherScore),
        manual: row.requiresManual === true,
        points
      });
    }
    sheets.push(sheet);
  }

  const eligible: Array<{ id: string; points: number; scores: Array<number | null> }> = [];
  const ordered = Array.from(meta.values()).sort((a, b) => a.order - b.order);
  for (const item of ordered) {
    // A manual item is recognised by any sheet that needed a teacher score.
    const manual = sheets.some((sheet) => (sheet.get(item.id) as SheetRow | undefined)?.manual === true);
    const scores = sheets.map((sheet) => {
      const row = sheet.get(item.id);
      if (!row) return null;
      // The auto score lives in `earned`; a manual score is authoritative only
      // through `teacherScore`, the value the teacher entered.
      const raw = manual ? row.teacherScore : row.earned;
      return inRange(raw, row.points) ? raw : null;
    });
    // A manual item is usable only when every included sheet was scored for
    // it; an auto item keeps its present scores and lets the incomplete
    // sheets drop out below.
    if (manual && scores.some((score) => score == null)) continue;
    if (scores.every((score) => score == null)) continue;
    eligible.push({ id: item.id, points: item.points, scores });
  }

  const usable = sheets
    .map((_, index) => index)
    .filter((index) => eligible.every((item) => item.scores[index] != null));
  const items = eligible.map((item) => ({
    id: item.id,
    points: item.points,
    scores: usable.map((index) => item.scores[index] as number)
  }));
  return { items, students: usable.length };
}
