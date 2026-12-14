import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReliabilitySample } from '../modules/analytics/reliability-sample';
import { ExamSnapshot } from '../modules/exams/snapshot';
import { shared } from '../shared/engine';

/**
 * R4 sampling regression. These fixtures pin the rule the roadmap promised:
 * an incomplete answer sheet leaves the reliability sample as a whole, instead
 * of deleting an otherwise eligible item because one sheet lacked its score.
 * The coefficients are hand-calculated from the matrices below (KR-20 with
 * p*q / population variance, alpha with item and total variances), never taken
 * from the implementation.
 */

const A = shared.analytics;

const IDS = ['q1', 'q2', 'q3', 'q4'];

/** Twelve answer sheets, four dichotomous items; KR-20 = 0.550. */
const KR_COLUMNS = [
  [1, 1, 1, 1, 1, 0, 1, 1, 0, 0, 1, 0],
  [1, 1, 1, 1, 0, 1, 1, 0, 1, 0, 1, 0],
  [1, 1, 1, 0, 1, 1, 0, 0, 0, 0, 1, 1],
  [1, 1, 0, 1, 1, 1, 0, 1, 0, 0, 1, 0]
];

/** The same twelve sheets plus one 2-point essay; alpha = 0.766. */
const ESSAY = [2, 2, 1, 1, 1, 1, 0, 0, 0, 0, 2, 0];

function snapshot(ids: string[], points: number[]): ExamSnapshot {
  return {
    questions: ids.map((id, index) => ({ id, order: index, type: 'mcq', text: id, points: points[index] }))
  } as any;
}

interface Row {
  id: string;
  earned?: number | null;
  teacherScore?: number | null;
  manual?: boolean;
  points?: number;
}

function record(rows: Row[], status = 'graded') {
  return {
    status,
    details: {
      questions: rows.map((row, index) => ({
        questionId: row.id,
        points: row.points == null ? 1 : row.points,
        earned: row.earned,
        teacherScore: row.teacherScore == null ? null : row.teacherScore,
        requiresManual: row.manual === true,
        order: index
      }))
    }
  } as any;
}

function sample(columns: number[][], ids: string[], points?: number[], essay?: number[]) {
  const allColumns = essay ? columns.concat([essay]) : columns;
  const allIds = essay ? ids.concat(['essay']) : ids;
  const allPoints = essay ? (points || ids.map(() => 1)).concat([2]) : points || ids.map(() => 1);
  const sheets = columns[0].length;
  const attempts = Array.from({ length: sheets }, (_, index) => ({ id: 'a' + index }));
  const records = new Map<string, any>();
  attempts.forEach((attempt, sheet) => {
    records.set(
      attempt.id,
      record(
        allIds.map((id, item) => ({
          id,
          earned: allColumns[item][sheet],
          teacherScore: essay && item === allIds.length - 1 ? allColumns[item][sheet] : null,
          manual: !!essay && item === allIds.length - 1,
          points: allPoints[item]
        }))
      )
    );
  });
  return { attempts, records, snapshot: snapshot(allIds, allPoints) };
}

test('one sheet missing an item score drops that sheet, never the item', () => {
  const built = sample(KR_COLUMNS, IDS);
  // The fourth sheet never stored a score for q1.
  const details: any = built.records.get('a3').details;
  details.questions = details.questions.filter((row: any) => row.questionId !== 'q1');

  const result = buildReliabilitySample(built.attempts, built.records, built.snapshot);
  assert.equal(result.items.length, 4, 'q1 stays eligible for the other eleven sheets');
  assert.equal(result.students, 11);
  result.items.forEach((item) => assert.equal(item.scores.length, 11, 'all arrays cover the same sheets'));

  const reliability = A.reliability(result.items, result.students);
  assert.equal(reliability.available, true);
  assert.equal(reliability.metric, 'kr20');
  assert.equal(reliability.coefficient, 0.595);
  assert.equal(reliability.students, 11);
  assert.equal(reliability.items, 4);
});

test('two sheets missing different items leave both sheets out and keep every item', () => {
  const built = sample(KR_COLUMNS, IDS);
  const fourth: any = built.records.get('a3').details;
  fourth.questions = fourth.questions.filter((row: any) => row.questionId !== 'q1');
  const eighth: any = built.records.get('a7').details;
  eighth.questions = eighth.questions.filter((row: any) => row.questionId !== 'q3');

  const result = buildReliabilitySample(built.attempts, built.records, built.snapshot);
  assert.equal(result.items.length, 4);
  assert.equal(result.students, 10);
  const reliability = A.reliability(result.items, result.students);
  assert.equal(reliability.available, true);
  assert.equal(reliability.coefficient, 0.677);
});

test('zero is a real score; only an absent value counts as missing', () => {
  const zeroed = KR_COLUMNS.map((column) => column.slice());
  zeroed[0][3] = 0; // the fourth sheet scored q1 wrong instead of right
  const built = sample(zeroed, IDS);
  const result = buildReliabilitySample(built.attempts, built.records, built.snapshot);
  assert.equal(result.items.length, 4);
  assert.equal(result.students, 12, 'a zero keeps the sheet in the sample');
  assert.equal(result.items[0].scores[3], 0);
  const reliability = A.reliability(result.items, result.students);
  assert.equal(reliability.coefficient, 0.529);

  const missing = KR_COLUMNS.map((column) => column.slice());
  missing[0][3] = null as any;
  const dropped = sample(missing, IDS);
  const droppedResult = buildReliabilitySample(dropped.attempts, dropped.records, dropped.snapshot);
  assert.equal(droppedResult.students, 11, 'null is missing, not zero');
});

test('a complete manual item joins the alpha calculation with automatic items', () => {
  const built = sample(KR_COLUMNS, IDS, undefined, ESSAY);
  const result = buildReliabilitySample(built.attempts, built.records, built.snapshot);
  assert.equal(result.items.length, 5);
  assert.equal(result.students, 12);
  const reliability = A.reliability(result.items, result.students);
  assert.equal(reliability.available, true);
  assert.equal(reliability.metric, 'cronbach');
  assert.equal(reliability.coefficient, 0.766);
  assert.equal(reliability.items, 5);
});

test('a pending-manual sheet is excluded while the manual item stays eligible', () => {
  const built = sample(KR_COLUMNS, IDS, undefined, ESSAY);
  const fourth: any = built.records.get('a3');
  fourth.status = 'pending_manual';
  fourth.details.questions[4].teacherScore = null;

  const result = buildReliabilitySample(built.attempts, built.records, built.snapshot);
  assert.equal(result.students, 11);
  assert.equal(result.items.length, 5, 'the essay is complete on every included sheet');
  const reliability = A.reliability(result.items, result.students);
  assert.equal(reliability.available, true);
  assert.equal(reliability.metric, 'cronbach');
  assert.equal(reliability.coefficient, 0.783);
});

test('a manual item with an invalid or missing teacher score is excluded, never guessed', () => {
  const built = sample(KR_COLUMNS, IDS, undefined, ESSAY);
  const fourth: any = built.records.get('a3');
  fourth.details.questions[4].teacherScore = null; // the record still claims to be graded

  const result = buildReliabilitySample(built.attempts, built.records, built.snapshot);
  assert.equal(result.students, 12, 'the auto items are complete on every sheet');
  assert.equal(result.items.length, 4, 'the essay cannot enter without a score on every sheet');
  const reliability = A.reliability(result.items, result.students);
  assert.equal(reliability.metric, 'kr20');
  assert.equal(reliability.coefficient, 0.55);

  const outOfRange = sample(KR_COLUMNS, IDS, undefined, ESSAY);
  const sixth: any = outOfRange.records.get('a5');
  sixth.details.questions[4].teacherScore = 5; // above the item's two points
  const excluded = buildReliabilitySample(outOfRange.attempts, outOfRange.records, outOfRange.snapshot);
  assert.equal(excluded.items.length, 4);
});

test('a filtered attempt list only contributes the sheets it contains', () => {
  const built = sample(KR_COLUMNS, IDS);
  // Class filter: only the first six sheets belong to the class.
  const filtered = buildReliabilitySample(built.attempts.slice(0, 6), built.records, built.snapshot);
  assert.equal(filtered.items.length, 4);
  assert.equal(filtered.students, 6);
  const reliability = A.reliability(filtered.items, filtered.students);
  assert.equal(reliability.available, false, 'below the ten-sheet minimum');
  assert.equal(reliability.students, 6);
  assert.equal(reliability.items, 4);
});

test('no included sheets or no scored items yields an empty, honest sample', () => {
  const built = sample(KR_COLUMNS, IDS);
  assert.deepEqual(buildReliabilitySample([], built.records, built.snapshot), { items: [], students: 0 });

  const blank = new Map<string, any>();
  built.attempts.forEach((attempt) => blank.set(attempt.id, record([])));
  const noItems = buildReliabilitySample(built.attempts, blank, built.snapshot);
  assert.equal(noItems.items.length, 0);
  assert.equal(noItems.students, 12, 'the sheets are finalised but carry no usable item score');
});
