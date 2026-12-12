/**
 * The approved participation-title ladder.
 *
 * A student's title depends on one number only: how many assigned exams they
 * actually delivered a final answer sheet for. The ladder moves every ten
 * delivered exams and stays at the last title from 80 upward. Scores, pass or
 * fail, subjects, grades and time spent never enter the calculation, and a
 * title is never compared between students — it is a personal encouragement,
 * not a ranking.
 */
export interface ParticipationTitle {
  key: string;
  label: string;
  /** First delivered-exam count that carries this title. */
  min: number;
  /** Last count that carries this title; null for the open-ended last title. */
  max: number | null;
}

export const PARTICIPATION_TITLES: readonly ParticipationTitle[] = Object.freeze([
  { key: 'newcomer', label: 'تازه‌وارد', min: 0, max: 9 },
  { key: 'seeker', label: 'جوینده', min: 10, max: 19 },
  { key: 'explorer', label: 'کاشف', min: 20, max: 29 },
  { key: 'adventurer', label: 'ماجراجو', min: 30, max: 39 },
  { key: 'pathfinder', label: 'راه‌بلد', min: 40, max: 49 },
  { key: 'conqueror', label: 'فاتح', min: 50, max: 59 },
  { key: 'champion', label: 'قهرمان', min: 60, max: 69 },
  { key: 'legend', label: 'افسانه‌ای', min: 70, max: 79 },
  { key: 'immortal', label: 'جاودانه', min: 80, max: null }
]);

/** The title for a delivered-exam count; a broken count is read as zero. */
export function titleForCount(delivered: number): ParticipationTitle {
  const count = Number.isFinite(delivered) && delivered > 0 ? Math.floor(delivered) : 0;
  const tier = PARTICIPATION_TITLES.find((row) => row.max === null || count <= row.max);
  return tier || PARTICIPATION_TITLES[PARTICIPATION_TITLES.length - 1];
}

/** The title after this one, or null at the top of the ladder. */
export function nextTitleAfter(tier: ParticipationTitle): ParticipationTitle | null {
  const index = PARTICIPATION_TITLES.findIndex((row) => row.key === tier.key);
  return index >= 0 && index + 1 < PARTICIPATION_TITLES.length ? PARTICIPATION_TITLES[index + 1] : null;
}

export interface ParticipationTitleState {
  deliveredExams: number;
  title: { key: string; label: string; min: number; max: number | null };
  /** The next title and how many more delivered exams unlock it; null at the top. */
  next: { label: string; at: number; remaining: number } | null;
}

/** Everything the student panel shows, derived from the delivered count alone. */
export function participationTitleState(delivered: number): ParticipationTitleState {
  const count = Number.isFinite(delivered) && delivered > 0 ? Math.floor(delivered) : 0;
  const tier = titleForCount(count);
  const next = nextTitleAfter(tier);
  return {
    deliveredExams: count,
    title: { key: tier.key, label: tier.label, min: tier.min, max: tier.max },
    next: next ? { label: next.label, at: next.min, remaining: Math.max(0, next.min - count) } : null
  };
}
