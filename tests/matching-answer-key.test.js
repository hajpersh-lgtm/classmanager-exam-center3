'use strict';
/*
 * Audit C1 — a matching question must never ship its answer key to the student.
 *
 * The right column carries its own opaque id, unrelated to the pair id. The
 * student payload lists the two columns separately, so neither the ids nor the
 * order tell a student which right item completes which left item; the answer
 * is stored and graded as the right-column id, and a payload that echoes the
 * pair id back earns nothing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM, setup, now } = require('./support/harness');

function matchingQuestion(pairs) {
  return CM.Service.saveQuestion({
    text: 'هر ماده را به فرمول آن وصل کنید.',
    type: 'matching',
    subject: 'علوم',
    grade: 'هشتم',
    pairs: pairs || [
      { left: 'آب', right: 'H2O' },
      { left: 'نمک', right: 'NaCl' },
      { left: 'اکسیژن', right: 'O2' }
    ]
  });
}

function publishedExam(question) {
  const classroom = CM.Service.createClass({ name: 'هشتم الف', grade: 'هشتم' });
  const student = CM.Service.createStudent({ firstName: 'مریم', lastName: 'کریمی', classIds: [classroom.id] });
  const exam = CM.Service.saveExam({
    title: 'آزمون تطبیق',
    subject: 'علوم',
    grade: 'هشتم',
    type: 'graded',
    duration: 60,
    status: 'draft',
    questions: [CM.schema.snapshotFromBankQuestion(question, 2)]
  });
  CM.Service.setExamStatus(exam.id, 'published');
  const saved = CM.Service.getExam(exam.id);
  const assignment = CM.Service.createAssignment({
    examId: exam.id,
    classId: classroom.id,
    type: 'graded',
    startsAt: now(-60000),
    dueAt: null,
    active: true
  });
  return { classroom, student, exam: saved, assignment };
}

function studentMatchingQuestion(exam) {
  return exam.questions.find((q) => q.type === 'matching');
}

test('the right column has its own id, never the pair id', () => {
  setup();
  const question = matchingQuestion();
  const pairIds = question.pairs.map((pair) => pair.id);
  question.pairs.forEach((pair) => {
    assert.ok(pair.rightId, 'every pair carries a right-column id');
    assert.ok(!pairIds.includes(pair.rightId), 'the right-column id is not a pair id');
  });
  assert.equal(new Set(question.pairs.map((pair) => pair.rightId)).size, question.pairs.length);
});

test('the student payload never links a left item to the right item that completes it', () => {
  setup();
  const s = publishedExam(matchingQuestion());
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  const question = studentMatchingQuestion(started.attempt.examSnapshot);
  const pairIds = new Set(question.pairs.map((pair) => pair.id));

  question.pairs.forEach((pair) => {
    assert.deepEqual(Object.keys(pair).sort(), ['id', 'left'], 'a left row carries no right text and no right id');
  });
  question.rightOptions.forEach((option) => {
    assert.ok(!pairIds.has(option.id), 'a right option is not keyed by a pair id');
  });
  assert.equal(JSON.stringify(question).includes('rightId'), false, 'no pairing field reaches the student');
});

test('a payload that echoes the pair ids back earns nothing', () => {
  setup();
  const question = matchingQuestion();
  const guessed = {};
  question.pairs.forEach((pair) => {
    guessed[pair.id] = pair.id;
  });
  const result = CM.grading.gradeAnswer(question, guessed, {});
  assert.equal(result.earned, 0);
  assert.equal(result.isCorrect, false);

  // Guessing "the right option at the same position" is the same attack.
  const positional = {};
  question.pairs.forEach((pair, index) => {
    positional[pair.id] = question.pairs[(index + 1) % question.pairs.length].rightId;
  });
  assert.equal(CM.grading.gradeAnswer(question, positional, {}).isCorrect, false);
});

test('the right-column id earns full credit and partial credit stays proportional', () => {
  setup();
  const question = matchingQuestion();
  const correct = {};
  question.pairs.forEach((pair) => {
    correct[pair.id] = pair.rightId;
  });
  const full = CM.grading.gradeAnswer(question, correct, {});
  assert.equal(full.earned, question.points);
  assert.equal(full.isCorrect, true);

  const partial = { [question.pairs[0].id]: question.pairs[0].rightId };
  const half = CM.grading.gradeAnswer(question, partial, {});
  assert.ok(half.earned > 0 && half.earned < question.points);
  assert.equal(half.isCorrect, false);
});

test('a guessed value is dropped before it is stored, never scored', () => {
  setup();
  const s = publishedExam(matchingQuestion());
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  const question = studentMatchingQuestion(started.attempt.examSnapshot);
  const pairId = question.pairs[0].id;

  const saved = CM.Service.saveAttemptAnswer(started.attempt.id, question.id, { [pairId]: pairId }, s.student.id);
  assert.deepEqual(saved.value, {}, 'the pair id is not a valid answer value');
  const stored = CM.Service.getAttempt(started.attempt.id, s.student.id);
  assert.deepEqual(stored.attempt.answers[question.id], {});

  const real = CM.Service.saveAttemptAnswer(
    started.attempt.id,
    question.id,
    { [pairId]: question.rightOptions[0].id },
    s.student.id
  );
  assert.deepEqual(real.value, { [pairId]: question.rightOptions[0].id });
});

test('the teacher review still shows the wording the student chose', () => {
  setup();
  const s = publishedExam(matchingQuestion());
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  const question = studentMatchingQuestion(started.attempt.examSnapshot);
  const pairId = question.pairs[0].id;
  const chosen = question.rightOptions.find((option) => option.text === 'H2O');
  // The teacher reads the frozen snapshot (which keeps the pairing), never the
  // student projection.
  const frozen = s.exam.questions.find((q) => q.type === 'matching');
  const text = CM.Service.displayAnswerText(frozen, { [pairId]: chosen.id });
  assert.match(text, /آب/);
  assert.match(text, /H2O/);
});

function assertIndependentIds(pairs) {
  const ids = pairs.map((pair) => pair.id);
  const rights = pairs.map((pair) => pair.rightId);
  assert.equal(new Set(ids).size, ids.length, 'every pair id is unique');
  assert.equal(new Set(rights).size, rights.length, 'every right id is unique');
  rights.forEach((rightId) => {
    assert.ok(rightId, 'every pair carries a right-column id');
    assert.ok(!ids.includes(rightId), 'no right id repeats any pair id of the question');
  });
}

test('a right id that echoes its own pair id is replaced', () => {
  setup();
  const pairs = CM.schema.normalizeMatchingPairs([
    { id: 'p1', rightId: 'p1', left: 'آب', right: 'H2O' },
    { id: 'p2', rightId: 'r2', left: 'نمک', right: 'NaCl' }
  ]);
  assertIndependentIds(pairs);
  assert.equal(pairs[1].rightId, 'r2', 'a healthy right id is kept as it is');
});

test('a right id that echoes another row\'s pair id is replaced', () => {
  setup();
  const pairs = CM.schema.normalizeMatchingPairs([
    { id: 'p1', rightId: 'p2', left: 'آب', right: 'H2O' },
    { id: 'p2', rightId: 'r2', left: 'نمک', right: 'NaCl' }
  ]);
  assertIndependentIds(pairs);
  assert.equal(pairs[1].rightId, 'r2');
});

test('duplicate right ids and duplicate pair ids are all made unique', () => {
  setup();
  const pairs = CM.schema.normalizeMatchingPairs([
    { id: 'p1', rightId: 'same', left: 'آب', right: 'H2O' },
    { id: 'p1', rightId: 'same', left: 'نمک', right: 'NaCl' },
    { id: 'p3', rightId: 'same', left: 'اکسیژن', right: 'O2' }
  ]);
  assertIndependentIds(pairs);
});

test('freezing a stored question also refuses any pair-id echo', () => {
  setup();
  const legacy = {
    type: 'matching',
    points: 2,
    pairs: [
      { id: 'p1', rightId: 'p1', left: 'آب', right: 'H2O' },
      { id: 'p2', rightId: 'p1', left: 'نمک', right: 'NaCl' },
      { id: 'p3', rightId: 'r3', left: 'اکسیژن', right: 'O2' }
    ]
  };
  const frozen = CM.schema.ensureMatchingRightIds(legacy);
  assertIndependentIds(frozen.pairs);
  assert.equal(frozen.pairs[2].rightId, 'r3', 'a valid right id is not rewritten');
});

test('legacy pairs without any right id still get independent ids', () => {
  setup();
  const normalized = CM.schema.normalizeMatchingPairs([
    { id: 'p1', left: 'آب', right: 'H2O' },
    { id: 'p2', left: 'نمک', right: 'NaCl' }
  ]);
  assertIndependentIds(normalized);
  const frozen = CM.schema.ensureMatchingRightIds({
    type: 'matching',
    points: 2,
    pairs: [
      { id: 'p1', left: 'آب', right: 'H2O' },
      { id: 'p2', left: 'نمک', right: 'NaCl' }
    ]
  });
  assertIndependentIds(frozen.pairs);
  // The legacy answer sheet, keyed by pair id, keeps grading as it did.
  assert.equal(CM.grading.gradeAnswer({ type: 'matching', points: 2, pairs: [
    { id: 'p1', left: 'آب', right: 'H2O' },
    { id: 'p2', left: 'نمک', right: 'NaCl' }
  ] }, { p1: 'p1', p2: 'p2' }, {}).earned, 2);
});

test('an echoing right id never reaches the student payload', () => {
  setup();
  const s = publishedExam(matchingQuestion([
    { id: 'p1', rightId: 'p2', left: 'آب', right: 'H2O' },
    { id: 'p2', rightId: 'p1', left: 'نمک', right: 'NaCl' }
  ]));
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  const question = studentMatchingQuestion(started.attempt.examSnapshot);
  const pairIds = new Set(question.pairs.map((pair) => pair.id));
  question.rightOptions.forEach((option) => {
    assert.ok(!pairIds.has(option.id), 'no right option is keyed by a pair id');
  });
});

test('a snapshot written before the split still grades, and freezing it closes the leak', () => {
  setup();
  // A published snapshot from before right-column ids existed.
  const legacy = {
    type: 'matching',
    points: 2,
    pairs: [
      { id: 'p1', left: 'آب', right: 'H2O' },
      { id: 'p2', left: 'نمک', right: 'NaCl' }
    ]
  };
  assert.equal(CM.grading.gradeAnswer(legacy, { p1: 'p1', p2: 'p2' }, {}).earned, 2, 'old sheets stay scoreable');

  const frozen = CM.schema.ensureMatchingRightIds(legacy);
  const pairIds = frozen.pairs.map((pair) => pair.id);
  frozen.pairs.forEach((pair) => {
    assert.ok(pair.rightId && !pairIds.includes(pair.rightId), 'freezing gives the right column its own id');
  });
  assert.equal(CM.grading.gradeAnswer(frozen, { p1: 'p1', p2: 'p2' }, {}).earned, 0, 'the old guess no longer scores');
  const correct = {};
  frozen.pairs.forEach((pair) => {
    correct[pair.id] = pair.rightId;
  });
  assert.equal(CM.grading.gradeAnswer(frozen, correct, {}).earned, 2);
});

test('the right column is never published in the answer order', () => {
  // A fixed (unshuffled) right column is the default, and the pairs are stored
  // in the order the teacher entered them: showing that order would let a
  // student read the pairing off the positions, whatever the ids say.
  [false, true].forEach((shuffleRight) => {
    setup();
    const question = matchingQuestion();
    question.shuffleRight = shuffleRight;
    const s = publishedExam(question);
    const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
    const shown = studentMatchingQuestion(started.attempt.examSnapshot);
    const answerByPairId = new Map(question.pairs.map((pair) => [pair.id, pair.rightId]));
    const aligned = shown.pairs.filter((pair, index) => {
      const option = shown.rightOptions[index];
      return option && option.id === answerByPairId.get(pair.id);
    });
    assert.equal(aligned.length, 0, `no left row is answered by the option in its own position (shuffleRight: ${shuffleRight})`);
    assert.equal(shown.rightOptions.length, shown.pairs.length, 'every right item is still offered');
    assert.equal(new Set(shown.rightOptions.map((option) => option.id)).size, shown.rightOptions.length, 'the right column has no duplicate');
  });
});

test('a stored right order is kept, so a resumed attempt never moves', () => {
  setup();
  const s = publishedExam(matchingQuestion());
  const started = CM.Service.startAttempt(s.assignment.id, s.student.id);
  const first = studentMatchingQuestion(started.attempt.examSnapshot);
  const resumed = CM.Service.getAttempt(started.attempt.id, s.student.id);
  const again = studentMatchingQuestion(resumed.attempt.examSnapshot);
  assert.deepEqual(
    again.rightOptions.map((option) => option.id),
    first.rightOptions.map((option) => option.id),
    'the right column keeps its order across a resume'
  );
});
