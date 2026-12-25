'use strict';
/*
 * Every Xdars exam is worth exactly 20 points.
 *
 * A table that adds up to something else is rescaled in proportion — never
 * silently rounded, never left at 19.5 — and the rescale is refused when the
 * structure cannot fit the target. A published exam is frozen: its marks are
 * not rewritten by the builder, and the same rule gates exam publishing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM, setup } = require('./support/harness');

const scoring = () => CM.scoring;

function sum(rows) {
  return Math.round(rows.reduce((total, row) => total + (Number(row.points) || 0), 0) * 100) / 100;
}

function statementSum(row) {
  return Math.round((row.statements || []).reduce((total, statement) => total + (Number(statement.points) || 0), 0) * 100) / 100;
}

// -------------------------------------------------------------- the rescale
test('total 20 — a table below 20 is rescaled to exactly 20 in whole quarters', () => {
  setup();
  const items = [
    { id: 'a', points: 2 },
    { id: 'b', points: 6 },
    { id: 'c', points: 1.5 }
  ];
  const plan = scoring().allocateTotal(items, 20);
  assert.equal(plan.ok, true);
  assert.equal(plan.total, 20);
  assert.equal(sum(plan.items), 20);
  plan.items.forEach((row) => {
    assert.ok(scoring().isQuarter(row.points), row.id + ' must be a whole quarter');
    assert.ok(row.points >= scoring().MIN_POINTS, row.id + ' must not fall below a quarter');
  });
  // The teacher sees what moved, and the input rows are never edited in place.
  assert.equal(plan.changes.length, 3);
  assert.deepEqual(plan.items.map((row) => row.id), ['a', 'b', 'c']);
  assert.deepEqual(items.map((row) => row.points), [2, 6, 1.5]);
});

test('total 20 — a table above 20 is brought back to exactly 20', () => {
  setup();
  const items = [
    { id: 'a', points: 10 },
    { id: 'b', points: 15 }
  ];
  const plan = scoring().allocateTotal(items, 20);
  assert.equal(plan.ok, true);
  assert.equal(sum(plan.items), 20);
  assert.ok(plan.items[1].points > plan.items[0].points, 'the larger question keeps the larger share');
  assert.deepEqual(plan.changes.map((change) => change.from), [10, 15]);
  assert.deepEqual(plan.changes.map((change) => change.to), [8, 12]);
});

test('total 20 — a table that already adds up to 20 is left exactly as it was', () => {
  setup();
  const items = [
    { id: 'a', points: 5 },
    { id: 'b', points: 15 }
  ];
  const plan = scoring().allocateTotal(items, 20);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.items, items);
  assert.deepEqual(plan.changes, []);
  assert.deepEqual(items.map((row) => row.points), [5, 15]);
});

test('total 20 — every mark is a quarter, and a target that is not one is refused', () => {
  setup();
  const S = scoring();
  // A mark between two quarters cannot be honoured; the rescale replaces it
  // with quarters instead of rounding each question on its own.
  const plan = S.allocateTotal([{ id: 'a', points: 10.1 }, { id: 'b', points: 9.9 }], 20);
  assert.equal(plan.ok, true);
  assert.equal(sum(plan.items), 20);
  assert.ok(plan.items.every((row) => S.isQuarter(row.points)));
  assert.equal(S.allocateTotal([{ id: 'a', points: 2 }], 20.1).reason, 'TARGET_NOT_QUARTER');
  assert.equal(S.allocateTotal([{ id: 'a', points: 2 }], 0).reason, 'TARGET_INVALID');
  assert.equal(S.allocateTotal([], 20).reason, 'NO_ITEMS');
});

test('total 20 — a grouped question’s statements add up to its mark and the exam adds up to 20', () => {
  setup();
  const S = scoring();
  const items = [
    {
      id: 'grouped',
      points: 4,
      statements: [
        { id: 's1', points: 1 },
        { id: 's2', points: 1 },
        { id: 's3', points: 2 }
      ]
    },
    { id: 'plain', points: 2 },
    { id: 'small', points: 0.25 }
  ];
  const plan = S.allocateTotal(items, 20);
  assert.equal(plan.ok, true);
  assert.equal(sum(plan.items), 20, 'the question marks add up to exactly 20');
  plan.items.forEach((row) => {
    assert.ok(S.isQuarter(row.points), row.id + ' must be a whole quarter');
    (row.statements || []).forEach((statement) => {
      assert.ok(S.isQuarter(statement.points), 'every statement mark is a whole quarter');
      assert.ok(statement.points >= S.MIN_POINTS, 'no statement is left without a mark');
    });
    if (row.statements) {
      assert.equal(statementSum(row), row.points, 'the statements add up to the question mark');
    }
  });
  // The adjusted table is what the save/publish gate accepts.
  assert.deepEqual(S.totalIssues(plan.items, 20), []);
  // The statement marks of the input are not edited in place.
  assert.deepEqual(items[0].statements.map((statement) => statement.points), [1, 1, 2]);
});

test('total 20 — the rescale keeps the current proportions as far as quarters allow', () => {
  setup();
  const S = scoring();
  const plan = S.allocateTotal([{ id: 'small', points: 2 }, { id: 'large', points: 6 }], 20);
  assert.equal(plan.ok, true);
  const small = plan.items[0].points;
  const large = plan.items[1].points;
  assert.ok(large > small);
  assert.ok(Math.abs(small / large - 2 / 6) < 0.1, 'a question worth three times another stays about three times as large');

  const lopsided = S.allocateTotal([{ id: 'one', points: 1 }, { id: 'ten', points: 10 }], 20);
  assert.ok(lopsided.items[1].points > lopsided.items[0].points * 8, 'the tenfold question stays far larger');

  // Same proportions, same result: 2:6 and 5:15 are the same table.
  assert.deepEqual(S.allocateTotal([{ id: 'a', points: 5 }, { id: 'b', points: 15 }], 20).items.map((row) => row.points), [5, 15]);
});

test('total 20 — a structure that cannot fit the target is refused with the offending items', () => {
  setup();
  const S = scoring();
  // 81 marks cannot each receive at least a quarter out of 20 points.
  const tooMany = Array.from({ length: 81 }, (_, index) => ({ id: 'q-' + (index + 1), points: 1 }));
  const plan = S.allocateTotal(tooMany, 20);
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, 'TARGET_TOO_LOW');
  assert.equal(plan.items.length, 81);
  assert.ok(plan.items.every((row) => row.leaves === 1));
  assert.match(plan.message, /۸۱/);

  // The limit itself is still reachable: 80 questions, a quarter each.
  const exact = S.allocateTotal(tooMany.slice(0, 80), 20);
  assert.equal(exact.ok, true);
  assert.equal(sum(exact.items), 20);
  assert.ok(exact.items.every((row) => row.points === 0.25));

  // Statements count as marks too: 27 questions with three statements each.
  const grouped = Array.from({ length: 27 }, (_, index) => ({
    id: 'g-' + (index + 1),
    points: 1,
    statements: [{ points: 0.25 }, { points: 0.25 }, { points: 0.5 }]
  }));
  assert.equal(S.allocateTotal(grouped, 20).reason, 'TARGET_TOO_LOW');
});

// ------------------------------------------------------------- the save gate
test('total 20 — the save/publish gate accepts 20 in quarters and names what is wrong', () => {
  setup();
  const S = scoring();
  assert.deepEqual(S.totalIssues([{ points: 10 }, { points: 5 }, { points: 5 }], 20), []);
  assert.deepEqual(S.totalIssues([{ points: 10 }, { points: 10 }]), []);

  const low = S.totalIssues([{ points: 10 }, { points: 5 }]);
  assert.deepEqual(low.map((issue) => issue.code), ['TOTAL_MISMATCH']);
  assert.match(low[0].message, /۲۰/);
  assert.equal(S.totalIssues([{ points: 12 }, { points: 10 }])[0].code, 'TOTAL_MISMATCH');
  assert.deepEqual(S.totalIssues([{ points: 10.1 }, { points: 9.9 }]).map((issue) => issue.code),
    ['MARK_NOT_QUARTER', 'MARK_NOT_QUARTER', 'TOTAL_MISMATCH']);
  assert.equal(S.totalIssues([{ points: 20 }], 25)[0].code, 'TOTAL_MISMATCH');

  // A grouped question whose statements do not add up is not publishable even
  // when the exam total is 20.
  const brokenGroup = S.totalIssues([{ points: 20, statements: [{ points: 5 }, { points: 10 }] }], 20);
  assert.deepEqual(brokenGroup.map((issue) => issue.code), ['STATEMENT_TOTAL']);
});

// ------------------------------------------------------- published is frozen
test('total 20 — a published exam is never re-scored by the builder', () => {
  setup();
  const S = scoring();
  const bank = CM.Service.saveQuestion({
    text: 'حاصل ۲+۲ چند است؟',
    type: 'mcq',
    subject: 'ریاضی',
    grade: 'ششم',
    options: ['۳', '۴', '۵', '۶'],
    correct: 1,
    difficulty: 'آسان'
  });
  const exam = CM.Service.saveExam({
    title: 'آزمون منتشرشده',
    subject: 'ریاضی',
    grade: 'ششم',
    type: 'graded',
    duration: 30,
    status: 'published',
    questions: [CM.schema.snapshotFromBankQuestion(bank, 10)]
  });
  assert.equal(exam.totalScore, 10);

  // Rescaling is pure: a copy reaches 20, the stored published exam does not move.
  const plan = S.allocateTotal(CM.Service.getExam(exam.id).questions, 20);
  assert.equal(plan.ok, true);
  assert.equal(plan.items[0].points, 20);
  const stored = CM.Service.getExam(exam.id);
  assert.equal(stored.totalScore, 10, 'the published exam keeps its own total');
  assert.equal(stored.questions[0].points, 10, 'the published mark is not rewritten');

  // The builder only proposes a rescale for a draft, and the exam list refuses
  // to publish a table that is not exactly 20.
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'teacher-exams.js'), 'utf8');
  assert.match(source, /CM\.scoring\.allocateTotal\(draft\.questions, goal\)/);
  assert.match(source, /const alreadyPublished = !!\(stored && stored\.status === 'published'\)/);
  assert.match(source, /if \(alreadyPublished\) \{[\s\S]{0,500}?return;/);
  assert.match(source, /CM\.scoring\.totalOf\(exam\.questions \|\| \[\]\)[\s\S]{0,400}?setExamStatus\(exam\.id, 'published'\)/);
});
