'use strict';
/*
 * The CMQ 3.0 contract, measured rather than trusted — at the core level.
 *
 *  - the authoritative option rules: a single-answer question has exactly four
 *    options and one correct answer; a multiple-answer question has four or five
 *    options, at least two correct and at least one wrong. A package written
 *    against the older 1.0.0 schema keeps the wider rule it was written for;
 *  - grouped true/false: every statement carries its own id, answer and mark,
 *    the statement marks add up to the question's mark, and grading awards
 *    partial credit statement by statement;
 *  - quarter-point scores: 0.25 is the smallest mark, a value between two
 *    quarters is refused instead of rounded, and a teacher adjustment keeps the
 *    automatic mark beside it;
 *  - a 3.0 package adds up to exactly 20 points.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

function manifest(overrides) {
  return Object.assign({
    format: 'classmanager-cmq',
    schemaVersion: '1.1.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'riazi.pdf', pageCount: 4, subject: 'ریاضی', grade: 'ششم', language: 'fa' },
    totalScore: 20,
    assetCount: 0
  }, overrides || {});
}

const OPTIONS = [
  { id: 'a', text: 'الف' },
  { id: 'b', text: 'ب' },
  { id: 'c', text: 'ج' },
  { id: 'd', text: 'د' }
];

function question(id, number, type, text, answer, extra) {
  return Object.assign({
    id: id,
    number: String(number),
    type: type,
    text: text,
    options: [],
    answer: answer || { value: null, provenance: 'explicit' },
    score: 1,
    subject: 'ریاضی',
    chapter: 'فصل اول',
    difficulty: 'medium',
    page: 1,
    assets: [],
    confidence: { overall: 0.95, text: 0.95, answer: 0.95, score: 0.95 },
    warnings: []
  }, extra || {});
}

function buildPackage(questions, overrides) {
  const manifestJson = JSON.stringify(manifest(Object.assign({ questionCount: questions.length }, overrides || {})));
  const questionsJson = JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.1.0', questions: questions });
  return buildZip([entry('manifest.json', manifestJson), entry('questions.json', questionsJson)]);
}

async function validate(questions, overrides) {
  return CM.CMQ.validatePackage(buildPackage(questions, overrides));
}

async function validateOk(questions, overrides) {
  const result = await validate(questions, overrides);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  return result;
}

function codes(result) {
  return (result.errors || []).map((row) => row.code);
}

/** A single-answer question whose mark is given, so a package can total 20. */
function mcq(id, number, points) {
  return question(id, number, 'single_choice', 'حاصل ۲+۲ چند است؟', { value: 'b', provenance: 'explicit' }, {
    options: OPTIONS,
    score: points
  });
}

test('a single-answer question in a 3.0 package has exactly four options', async () => {
  const four = await validateOk([mcq('q-1', 1, 20)]);
  assert.deepEqual(four.questions[0].structure, []);

  const three = await validate([
    question('q-1', 1, 'single_choice', 'حاصل ۲+۲ چند است؟', { value: 'b', provenance: 'explicit' }, {
      options: OPTIONS.slice(0, 3),
      score: 20
    })
  ]);
  assert.equal(three.ok, false);
  assert.ok(codes(three).includes('MCQ_OPTION_COUNT'), codes(three).join(','));

  const five = await validate([mcq('q-1', 1, 20)].map((q) => Object.assign(q, {
    options: OPTIONS.concat([{ id: 'e', text: 'ه' }])
  })));
  assert.ok(codes(five).includes('MCQ_OPTION_COUNT'), codes(five).join(','));
});

test('a single-answer question has exactly one correct answer', async () => {
  const missing = await validate([question('q-1', 1, 'single_choice', 'پرسش', { value: null, provenance: 'unknown' }, {
    options: OPTIONS,
    score: 20
  })]);
  assert.ok(codes(missing).includes('MCQ_ANSWER_INVALID'), codes(missing).join(','));
});

test('a multiple-answer question takes four or five options, two or more correct, one wrong', async () => {
  const fourOptions = (correct) => question('q-1', 1, 'multiple_select', 'کدام موارد درست‌اند؟', { value: correct, provenance: 'explicit' }, {
    options: OPTIONS,
    score: 20
  });

  const ok = await validateOk([fourOptions(['a', 'c'])]);
  assert.deepEqual(ok.questions[0].structure, []);

  const okFive = await validateOk([
    question('q-1', 1, 'multiple_select', 'کدام موارد درست‌اند؟', { value: ['a', 'd'], provenance: 'explicit' }, {
      options: OPTIONS.concat([{ id: 'e', text: 'ه' }]),
      score: 20
    })
  ]);
  assert.deepEqual(okFive.questions[0].structure, []);

  const three = await validate([
    question('q-1', 1, 'multiple_select', 'کدام موارد درست‌اند؟', { value: ['a', 'b'], provenance: 'explicit' }, {
      options: OPTIONS.slice(0, 3),
      score: 20
    })
  ]);
  assert.ok(codes(three).includes('MULTI_OPTION_COUNT'), codes(three).join(','));

  const six = await validate([
    question('q-1', 1, 'multiple_select', 'کدام موارد درست‌اند؟', { value: ['a', 'b'], provenance: 'explicit' }, {
      options: OPTIONS.concat([{ id: 'e', text: 'ه' }, { id: 'f', text: 'و' }]),
      score: 20
    })
  ]);
  assert.ok(codes(six).includes('MULTI_OPTION_COUNT'), codes(six).join(','));

  const single = await validate([fourOptions(['a'])]);
  assert.ok(codes(single).includes('MULTI_ANSWER_COUNT'), codes(single).join(','));

  const allCorrect = await validate([fourOptions(['a', 'b', 'c', 'd'])]);
  assert.ok(codes(allCorrect).includes('MULTI_NO_INCORRECT'), codes(allCorrect).join(','));
});

test('a package written against 1.0.0 keeps the wider option rule', async () => {
  const legacy = await validate([
    question('q-1', 1, 'single_choice', 'حاصل ۲+۲ چند است؟', { value: 'b', provenance: 'explicit' }, {
      options: OPTIONS.slice(0, 3),
      score: 20
    })
  ], { schemaVersion: '1.0.0', totalScore: undefined });
  assert.equal(legacy.ok, true, JSON.stringify(legacy.errors));
  assert.ok(!codes(legacy).includes('MCQ_OPTION_COUNT'));
  assert.equal(legacy.questions[0].structureStrict, false);
});

test('a 3.0 package adds up to exactly 20 points', async () => {
  const exact = await validateOk([mcq('q-1', 1, 12), mcq('q-2', 2, 8)]);
  assert.deepEqual(exact.questions.map((q) => q.points), [12, 8]);

  const declared = await validate([mcq('q-1', 1, 20)], { totalScore: 18 });
  assert.ok(codes(declared).includes('TOTAL_SCORE_POLICY'), codes(declared).join(','));

  const short = await validate([mcq('q-1', 1, 19.75)]);
  assert.ok(codes(short).includes('TOTAL_SCORE_MISMATCH'), codes(short).join(','));

  const quarter = await validate([mcq('q-1', 1, 20.1)]);
  assert.ok(codes(quarter).includes('SCORE_INVALID'), codes(quarter).join(','));
});

function groupedQuestion(overrides) {
  return question('q-1', 1, 'true_false', 'هر گزاره را درست یا نادرست بخوانید.', { value: null, provenance: 'explicit' }, Object.assign({
    score: 20,
    statements: [
      { id: 's-1', text: 'آب در ۱۰۰ درجه می‌جوشد.', answer: true, score: 5 },
      { id: 's-2', text: 'زمین گرد است.', answer: true, score: 5 },
      { id: 's-3', text: 'خورشید به دور زمین می‌گردد.', answer: false, score: 5 },
      { id: 's-4', text: 'یخ سنگین‌تر از آب است.', answer: false, score: 5 }
    ]
  }, overrides || {}));
}

test('grouped true/false parses with statement ids, answers and marks', async () => {
  const result = await validateOk([groupedQuestion()]);
  const draft = result.questions[0];
  assert.equal(draft.type, 'tf');
  assert.equal(draft.correct, null, 'a grouped question is never one boolean claim');
  assert.deepEqual(draft.statements.map((row) => row.id), ['s-1', 's-2', 's-3', 's-4']);
  assert.deepEqual(draft.statements.map((row) => row.correct), [true, true, false, false]);
  assert.equal(draft.statements.reduce((sum, row) => sum + row.points, 0), 20);
  assert.deepEqual(draft.structure, []);
  // The grade travels in the package manifest and is stamped at import; every
  // other mandatory field, statements included, is already complete.
  assert.deepEqual(CM.CMQ.missingMandatoryFields(draft).map((row) => row.field), ['grade']);
});

test('grouped statements must add up to the question mark', async () => {
  const broken = await validate([
    groupedQuestion({
      statements: [
        { id: 's-1', text: 'آب در ۱۰۰ درجه می‌جوشد.', answer: true, score: 5 },
        { id: 's-2', text: 'زمین گرد است.', answer: true, score: 5 }
      ]
    })
  ]);
  assert.ok(codes(broken).includes('STATEMENT_SCORE_TOTAL'), codes(broken).join(','));
});

test('a statement mark that is not a quarter is refused, never rounded', async () => {
  const broken = await validate([
    groupedQuestion({
      statements: [
        { id: 's-1', text: 'آب در ۱۰۰ درجه می‌جوشد.', answer: true, score: 6.1 },
        { id: 's-2', text: 'زمین گرد است.', answer: true, score: 4.9 },
        { id: 's-3', text: 'خورشید به دور زمین می‌گردد.', answer: false, score: 4.5 },
        { id: 's-4', text: 'یخ سنگین‌تر از آب است.', answer: false, score: 4.5 }
      ]
    })
  ]);
  assert.ok(codes(broken).includes('STATEMENT_SCORE_INVALID'), codes(broken).join(','));
});

test('a statement without its own answer is refused', async () => {
  const broken = await validate([
    groupedQuestion({
      statements: [
        { id: 's-1', text: 'آب در ۱۰۰ درجه می‌جوشد.', score: 5 },
        { id: 's-2', text: 'زمین گرد است.', answer: true, score: 5 },
        { id: 's-3', text: 'خورشید به دور زمین می‌گردد.', answer: false, score: 5 },
        { id: 's-4', text: 'یخ سنگین‌تر از آب است.', answer: false, score: 5 }
      ]
    })
  ]);
  assert.ok(codes(broken).includes('STATEMENT_ANSWER_MISSING'), codes(broken).join(','));
});

function gradedGrouped() {
  return {
    id: 'q-1',
    type: 'tf',
    text: 'هر گزاره را درست یا نادرست بخوانید.',
    points: 1,
    statements: [
      { id: 's-1', text: 'آب در ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.25 },
      { id: 's-2', text: 'زمین گرد است.', correct: true, points: 0.25 },
      { id: 's-3', text: 'خورشید به دور زمین می‌گردد.', correct: false, points: 0.25 },
      { id: 's-4', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 0.25 }
    ]
  };
}

test('grading a grouped question awards partial credit statement by statement', () => {
  const G = CM.grading;
  const partial = G.gradeAnswer(gradedGrouped(), { statements: { 's-1': true, 's-2': true, 's-3': true, 's-4': null } }, {});
  assert.equal(partial.earned, 0.5);
  assert.equal(partial.isCorrect, false);
  assert.equal(partial.requiresManual, false);
  assert.deepEqual(partial.statements.map((row) => row.isCorrect), [true, true, false, false]);

  const all = G.gradeAnswer(gradedGrouped(), { statements: { 's-1': true, 's-2': true, 's-3': false, 's-4': false } }, {});
  assert.equal(all.earned, 1);
  assert.equal(all.isCorrect, true);

  const blank = G.gradeAnswer(gradedGrouped(), { statements: {} }, {});
  assert.equal(blank.earned, 0);
  assert.equal(blank.isCorrect, false);
  assert.equal(G.isAnswered({ statements: {} }), false);
  assert.equal(G.isAnswered({ statements: { 's-1': true } }), true);
});

test('a teacher adjustment of a grouped question keeps the automatic mark', () => {
  const [answer] = CM.grading.gradeAttemptQuestions([gradedGrouped()], {
    'q-1': { statements: { 's-1': true, 's-2': true, 's-3': true, 's-4': true } }
  });
  assert.equal(answer.earned, 0.5, 'two of four statements are correct');
  assert.equal(answer.autoEarned, 0.5);

  // The teacher accepts the two statements the student got wrong.
  const [adjusted] = CM.grading.applyManualScores([answer], {
    0: { statements: { 's-3': 0.25, 's-4': 0.25 } }
  });
  assert.equal(adjusted.autoEarned, 0.5, 'the automatic result is preserved');
  assert.equal(adjusted.earned, 1);
  assert.equal(adjusted.teacherScore, 1);
  assert.equal(adjusted.statements.find((row) => row.id === 's-3').earned, 0.25);
  assert.equal(adjusted.statements.find((row) => row.id === 's-3').autoEarned, 0);
});

test('quarter-point marks are enforced on every question and every adjustment', () => {
  const S = CM.scoring;
  assert.equal(S.isQuarter(0.25), true);
  assert.equal(S.isQuarter(1.5), true);
  assert.equal(S.isQuarter(0.3), false);
  assert.equal(S.readScore(1.1).state, 'invalid');
  assert.equal(S.readScore(1.1).reason, 'QUARTER');
  assert.equal(S.roundToQuarter(0.3), 0.25);
  assert.equal(S.roundToQuarter(0.4), 0.5);

  const answer = { questionId: 'q-1', questionText: 'پرسش', points: 2, earned: 2, autoEarned: 2 };
  assert.throws(() => CM.grading.applyManualScores([answer], { 0: 1.1 }), /۰٫۲۵/);
  const [adjusted] = CM.grading.applyManualScores([answer], { 0: 1.75 });
  assert.equal(adjusted.earned, 1.75);
  assert.equal(adjusted.autoEarned, 2);
});

test('the answer summary reads a grouped question instead of one boolean', () => {
  assert.equal(
    CM.schema.tfAnswerSummary(gradedGrouped()),
    'آب در ۱۰۰ درجه می‌جوشد. ← درست؛ زمین گرد است. ← درست؛ خورشید به دور زمین می‌گردد. ← نادرست؛ یخ سنگین‌تر از آب است. ← نادرست'
  );
  assert.equal(CM.schema.tfAnswerSummary({ type: 'tf', correct: true }), 'درست');
  assert.equal(CM.schema.tfAnswerSummary({ type: 'tf', correct: false }), 'نادرست');
});

test('the approval gate accepts a complete grouped question and names a broken statement', () => {
  setup();
  const complete = CM.CMQ.createDraftQuestion({
    type: 'tf',
    text: 'هر گزاره را درست یا نادرست بخوانید.',
    grade: 'ششم',
    subject: 'ریاضی',
    chapter: 'فصل اول',
    difficulty: 'آسان',
    points: 1,
    statements: [
      { id: 's-1', text: 'زمین گرد است.', correct: true, points: 0.5 },
      { id: 's-2', text: 'خورشید به دور زمین می‌گردد.', correct: false, points: 0.25 },
      { id: 's-3', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 0.25 }
    ]
  });
  complete.grade = 'ششم';
  assert.equal(CM.CMQ.isTeacherApprovable(complete), true, JSON.stringify(CM.CMQ.missingMandatoryFields(complete)));

  const broken = CM.CMQ.createDraftQuestion({
    type: 'tf',
    text: 'هر گزاره را درست یا نادرست بخوانید.',
    grade: 'ششم',
    subject: 'ریاضی',
    chapter: 'فصل اول',
    difficulty: 'آسان',
    points: 1,
    statements: [
      { id: 's-1', text: 'زمین گرد است.', correct: true, points: 0.25 },
      { id: 's-2', text: 'خورشید به دور زمین می‌گردد.', correct: false, points: 0.25 },
      { id: 's-3', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 0.25 }
    ]
  });
  broken.grade = 'ششم';
  const brokenFields = CM.CMQ.missingMandatoryFields(broken);
  assert.equal(CM.CMQ.isTeacherApprovable(broken), false, 'statement marks that do not add up are never approved');
  assert.ok(brokenFields.some((row) => /مجموع بارم گزاره/.test(row.message)), JSON.stringify(brokenFields));
});

test('the statement marks travel into the server payload', async () => {
  const result = await validateOk([groupedQuestion()]);
  const payload = CM.CMQ.toServerPayload(result.questions[0], result.manifest, { packageHash: 'a'.repeat(64) });
  assert.deepEqual(payload.statements, [
    { id: 's-1', text: 'آب در ۱۰۰ درجه می‌جوشد.', correct: true, points: 5 },
    { id: 's-2', text: 'زمین گرد است.', correct: true, points: 5 },
    { id: 's-3', text: 'خورشید به دور زمین می‌گردد.', correct: false, points: 5 },
    { id: 's-4', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 5 }
  ]);
  assert.equal(payload.correct, null);
  assert.equal(payload.cmq.contract, '3.0');
});
