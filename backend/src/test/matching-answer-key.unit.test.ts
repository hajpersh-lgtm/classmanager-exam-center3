import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSnapshot, correctAnswerText, ensureSnapshotRightIds, studentAnswerText, toStudentSnapshot } from '../modules/exams/snapshot';
import { AttemptsService } from '../modules/attempts/attempts.service';
import { shared } from '../shared/engine';

/**
 * Audit C1 — a matching question must never hand its answer key to the student.
 *
 * The right column carries its own opaque id; the student projection lists the
 * two columns separately; grading only credits the right-column id, so a
 * payload that echoes the pair id back scores nothing.
 */

function snapshotFor(payload: Record<string, unknown>) {
  return buildSnapshot(
    { id: 'exam-1', title: 'آزمون', description: '', type: 'graded', durationMinutes: 30, settings: {} } as any,
    [{ questionId: 'q1', points: 2, position: 0 }] as any,
    [{ id: 'q1', payload: { type: 'matching', text: 'وصل کنید', ...payload } }] as any
  );
}

const pairs = [
  { left: 'آب', right: 'H2O' },
  { left: 'نمک', right: 'NaCl' }
];

test('a published snapshot gives every right-column item its own id', () => {
  const snapshot = snapshotFor({ pairs });
  const question = snapshot.questions[0] as any;
  const pairIds = question.pairs.map((pair: any) => pair.id);
  for (const pair of question.pairs) {
    assert.ok(pair.rightId, 'the right column has an id');
    assert.ok(!pairIds.includes(pair.rightId), 'the right-column id is not a pair id');
  }
});

test('the student projection never links a left item to its right item', () => {
  const snapshot = snapshotFor({ pairs });
  const question = (toStudentSnapshot(snapshot).questions as any[])[0];
  const pairIds = new Set(question.pairs.map((pair: any) => pair.id));
  for (const pair of question.pairs) {
    assert.deepEqual(Object.keys(pair).sort(), ['id', 'left'], 'a left row carries no right text and no right id');
  }
  for (const option of question.rightOptions) {
    assert.ok(!pairIds.has(option.id), 'a right option is not keyed by a pair id');
  }
  assert.equal(JSON.stringify(question).includes('rightId'), false, 'no pairing field reaches the student');
});

test('echoing the pair ids back earns nothing, the right-column id earns full credit', () => {
  const snapshot = snapshotFor({ pairs });
  const question = snapshot.questions[0] as any;
  const guessed: Record<string, string> = {};
  for (const pair of question.pairs) guessed[pair.id] = pair.id;
  const wrong = shared.grading.gradeAnswer(question, guessed, {});
  assert.equal(wrong.earned, 0);
  assert.equal(wrong.isCorrect, false);

  const correct: Record<string, string> = {};
  for (const pair of question.pairs) correct[pair.id] = pair.rightId;
  const full = shared.grading.gradeAnswer(question, correct, {});
  assert.equal(full.earned, 2);
  assert.equal(full.isCorrect, true);
});

test('a snapshot published before the split still grades and is re-keyed on demand', () => {
  const legacy: any = {
    examId: 'exam-legacy',
    title: 'آزمون',
    description: '',
    type: 'graded',
    durationMinutes: 30,
    settings: {},
    gradingSettings: {},
    totalScore: 2,
    publishedAt: '2026-01-01T00:00:00.000Z',
    questions: [
      {
        id: 'q1',
        order: 0,
        type: 'matching',
        text: 'وصل کنید',
        points: 2,
        pairs: [
          { id: 'p1', left: 'آب', right: 'H2O' },
          { id: 'p2', left: 'نمک', right: 'NaCl' }
        ]
      }
    ]
  };
  assert.equal(shared.grading.gradeAnswer(legacy.questions[0], { p1: 'p1', p2: 'p2' }, {}).earned, 2);

  const rekeyed = ensureSnapshotRightIds(legacy);
  const pairIds = rekeyed.questions[0].pairs!.map((pair: any) => pair.id);
  for (const pair of rekeyed.questions[0].pairs!) {
    assert.ok((pair as any).rightId && !pairIds.includes((pair as any).rightId));
  }
  assert.equal(shared.grading.gradeAnswer(rekeyed.questions[0], { p1: 'p1', p2: 'p2' }, {}).earned, 0);
  const correct: Record<string, string> = {};
  for (const pair of rekeyed.questions[0].pairs!) correct[pair.id] = (pair as any).rightId;
  assert.equal(shared.grading.gradeAnswer(rekeyed.questions[0], correct, {}).earned, 2);
});

function assertIndependentIds(pairs: any[]) {
  const ids = pairs.map((pair) => pair.id);
  const rights = pairs.map((pair) => pair.rightId);
  assert.equal(new Set(ids).size, ids.length, 'every pair id is unique');
  assert.equal(new Set(rights).size, rights.length, 'every right id is unique');
  for (const rightId of rights) {
    assert.ok(rightId, 'every pair carries a right-column id');
    assert.ok(!ids.includes(rightId), 'no right id repeats any pair id of the question');
  }
}

test('a published snapshot replaces a right id that echoes a pair id', () => {
  const snapshot = snapshotFor({
    pairs: [
      { id: 'p1', rightId: 'p1', left: 'آب', right: 'H2O' },
      { id: 'p2', rightId: 'p1', left: 'نمک', right: 'NaCl' },
      { id: 'p3', rightId: 'r3', left: 'اکسیژن', right: 'O2' }
    ]
  });
  const pairsOut = (snapshot.questions[0] as any).pairs;
  assertIndependentIds(pairsOut);
  assert.equal(pairsOut[2].rightId, 'r3', 'a valid right id is not rewritten');
});

test('duplicate pair ids and duplicate right ids are made unique', () => {
  const snapshot = snapshotFor({
    pairs: [
      { id: 'p1', rightId: 'same', left: 'آب', right: 'H2O' },
      { id: 'p1', rightId: 'same', left: 'نمک', right: 'NaCl' }
    ]
  });
  assertIndependentIds((snapshot.questions[0] as any).pairs);
});

test('re-keying a stored snapshot refuses a right id that echoes another row', () => {
  const stored: any = {
    examId: 'exam-echo',
    title: 'آزمون',
    description: '',
    type: 'graded',
    durationMinutes: 30,
    settings: {},
    gradingSettings: {},
    totalScore: 2,
    publishedAt: '2026-01-01T00:00:00.000Z',
    questions: [
      {
        id: 'q1',
        order: 0,
        type: 'matching',
        text: 'وصل کنید',
        points: 2,
        pairs: [
          { id: 'p1', rightId: 'p2', left: 'آب', right: 'H2O' },
          { id: 'p2', rightId: 'p1', left: 'نمک', right: 'NaCl' }
        ]
      }
    ]
  };
  const rekeyed = ensureSnapshotRightIds(stored);
  assertIndependentIds(rekeyed.questions[0].pairs as any[]);
});

test('the teacher view renders the chosen right item', () => {
  const snapshot = snapshotFor({ pairs });
  const question = snapshot.questions[0] as any;
  const chosen = question.pairs[0].rightId;
  assert.equal(studentAnswerText(question, { [question.pairs[0].id]: chosen }), 'آب ← H2O؛ نمک ← —');
});

test('the answer endpoint refuses a pair id as a value', () => {
  const service = new AttemptsService(
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any
  );
  const snapshot = snapshotFor({ pairs });
  const question = snapshot.questions[0] as any;
  const pairId = question.pairs[0].id;
  const rightId = question.pairs[0].rightId;

  assert.throws(() => (service as any).validateAnswer(question, { [pairId]: pairId }), /معتبر نیست/);
  assert.throws(() => (service as any).validateAnswer(question, { [pairId]: 'guess' }), /معتبر نیست/);
  assert.deepEqual((service as any).validateAnswer(question, { [pairId]: rightId }), { [pairId]: rightId });
});

test('grouped true/false snapshot preserves the answer key server-side and hides it from students', () => {
  const statements = ['زمین یک سیاره است.', 'خورشید یک ستاره است.', 'ماه به دور زمین می‌چرخد.', 'آب از اکسیژن و هیدروژن تشکیل شده است.'];
  const snapshot = buildSnapshot(
    { id: 'exam-group', title: 'آزمون گروهی', description: '', type: 'graded', durationMinutes: 30, settings: {} } as any,
    [{ questionId: 'q-group', points: 4, position: 0 }] as any,
    [{
      id: 'q-group',
      payload: {
        type: 'tf_group',
        text: 'عبارت‌ها را درست یا نادرست مشخص کنید.',
        statements,
        correctValues: [true, false, true, true]
      }
    }] as any
  );
  const frozen = snapshot.questions[0] as any;
  assert.equal(frozen.type, 'tf_group');
  assert.deepEqual(frozen.statements, statements);
  assert.deepEqual(frozen.correctValues, [true, false, true, true]);

  const student = toStudentSnapshot(snapshot);
  const studentQuestion = student.questions[0] as any;
  assert.deepEqual(studentQuestion.statements, statements);
  assert.equal(Object.prototype.hasOwnProperty.call(studentQuestion, 'correctValues'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(studentQuestion, 'correct'), false);

  assert.equal(
    studentAnswerText(frozen, [true, false, null, true]),
    'زمین یک سیاره است. — درست؛ خورشید یک ستاره است. — نادرست؛ ماه به دور زمین می‌چرخد. — بی‌پاسخ؛ آب از اکسیژن و هیدروژن تشکیل شده است. — درست'
  );
  assert.equal(
    correctAnswerText(frozen),
    'زمین یک سیاره است. — درست؛ خورشید یک ستاره است. — نادرست؛ ماه به دور زمین می‌چرخد. — درست؛ آب از اکسیژن و هیدروژن تشکیل شده است. — درست'
  );

  const partial = shared.grading.gradeAnswer(frozen, [true, true, true, null], {});
  assert.equal(partial.auto, true);
  assert.equal(partial.earned, 2);
});

test('server accepts only a same-length boolean/null response for grouped true/false', () => {
  const service = Object.create(AttemptsService.prototype);
  const question = {
    type: 'tf_group',
    statements: ['عبارت اول', 'عبارت دوم', 'عبارت سوم', 'عبارت چهارم'],
    correctValues: [true, false, true, false]
  } as any;
  assert.deepEqual((service as any).validateAnswer(question, [true, false, null, true]), [true, false, null, true]);
  assert.throws(() => (service as any).validateAnswer(question, [true, false, true]), /برای هر گزاره/);
  assert.throws(() => (service as any).validateAnswer(question, [true, false, 'true', null]), /برای هر گزاره/);
  assert.throws(() => (service as any).validateAnswer(Object.assign({}, question, { statements: ['الف', 'ب'] }), [true, false]), /برای هر گزاره/);
});

