'use strict';
/*
 * End-to-end: the «no going back» lock never buries an unanswered question.
 *
 * The defect (F1): the sheet let a student open the next question before
 * answering the current one, and the server counted that move as reaching it.
 * The blank question then sat behind `furthest_index`, where every write was
 * refused with 409 — it could never be answered again.
 *
 * The rule the fix pins, over the real HTTP API of the running stack:
 *   1. a question the student already answered and left behind stays locked;
 *   2. a question left blank stays writable, however far ahead the student
 *      moved, so opening a later question can never lock it for good;
 *   3. a refused write changes nothing — not the stored answer, not the
 *      progress counter, and it never counts as an answered question;
 *   4. a reload reads the whole navigation state (progress and answered
 *      questions) from the server, not from the browser.
 *
 * Every assertion reads a real response. The records created are deleted at the
 * end and the deletion is verified.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const H = require('./helpers');

function expect(response, status, label) {
  assert.equal(
    response.status,
    status,
    `${label}: expected ${status}, got ${response.status} ${JSON.stringify(response.body)}`
  );
  return response.body;
}

/**
 * Three single-answer questions in a fixed order (no shuffle).
 *
 * The marks add up to exactly 20 in whole quarters (7 + 7 + 6), the total
 * publishing requires; navigation never depends on a question's mark.
 */
const NAV_MARKS = [7, 7, 6];

async function threeQuestions(context, teacher) {
  const questions = [];
  for (let index = 1; index <= 3; index += 1) {
    const question = await H.createQuestion(teacher, {
      text: 'سؤال ' + index + ' — گزینهٔ درست را انتخاب کنید.',
      options: ['۱', '۲', '۳', '۴'],
      correct: 0,
      points: NAV_MARKS[index - 1]
    });
    context.track('questions', question.id);
    questions.push(question);
  }
  return questions;
}

test('exam navigation — a blank question is never locked behind the furthest one', async (t) => {
  const context = await H.createContext();
  let cleaned = null;
  t.after(async () => {
    if (!cleaned) await H.cleanup(context);
    await H.closeContext(context);
  });

  const teacher = await H.teacherFixture(context, { name: 'E2E Nav Lock Teacher' });
  const classroom = await H.createClass(teacher, H.unique('کلاس قفل ناوبری'));
  context.track('classes', classroom.id);
  const questions = await threeQuestions(context, teacher);

  const exam = await H.createExam(teacher, {
    title: H.unique('آزمون بدون بازگشت'),
    // The defect only exists under the lock: without it every question is open.
    settings: { allowPreviousQuestion: false },
    questions: questions.map((question, index) => ({ questionId: question.id, points: NAV_MARKS[index] }))
  });
  context.track('exams', exam.id);
  expect(await H.publishExam(teacher, exam.id), 201, 'publish the locked exam');
  const assignment = await H.createAssignment(teacher, { examId: exam.id, classId: classroom.id });
  context.track('assignments', assignment.id);

  async function startFor(fullName) {
    const created = await H.createStudent(context, teacher, { classId: classroom.id, fullName: fullName });
    const login = await H.loginStudent(created.nationalCode, created.password);
    expect(login.response, 201, 'student sign-in');
    const started = expect(
      await login.session.post('/student/assignments/' + assignment.id + '/start'),
      201,
      'start the attempt'
    );
    const order = started.attempt.exam.questions.map((question) => question.id);
    return { student: created, session: login.session, attempt: started.attempt, order };
  }

  await t.test('1. answering a question unlocks the next one', async () => {
    const { session, attempt, order } = await startFor('E2E Nav Ordered Student');
    assert.equal(attempt.furthestIndex, 0, 'a new attempt has reached only the first question');
    assert.deepEqual(attempt.answeredIds, [], 'and holds no answer yet');

    const first = expect(
      await session.put('/student/attempts/' + attempt.id + '/answers/' + order[0], { answer: 0 }),
      200,
      'answer the first question'
    );
    assert.equal(first.answered, true, 'the server reports the question as answered');
    assert.equal(first.furthestIndex, 0, 'answering it does not move past it');

    const second = expect(
      await session.put('/student/attempts/' + attempt.id + '/answers/' + order[1], { answer: 1 }),
      200,
      'the next question accepts the answer once the first one is saved'
    );
    assert.equal(second.furthestIndex, 1, 'the server records the move forward');

    const reloaded = expect(await session.get('/student/attempts/' + attempt.id), 200, 'reload the attempt');
    assert.equal(reloaded.furthestIndex, 1, 'a reload reads progress from the server');
    assert.deepEqual(
      reloaded.answeredIds.slice().sort(),
      [order[0], order[1]].sort(),
      'and reads which questions the server holds an answer for'
    );
  });

  await t.test('2. a question skipped and then answered again stays writable', async () => {
    const { session, attempt, order } = await startFor('E2E Nav Skipped Student');

    // The F1 gesture: question 2 answered while question 1 is still blank.
    const skipped = expect(
      await session.put('/student/attempts/' + attempt.id + '/answers/' + order[1], { answer: 2 }),
      200,
      'answer the second question while the first one is blank'
    );
    assert.equal(skipped.furthestIndex, 1, 'the student is now past the first question');

    const reloaded = expect(await session.get('/student/attempts/' + attempt.id), 200, 'reload after the skip');
    assert.equal(reloaded.furthestIndex, 1, 'the reload reports the same progress');
    assert.deepEqual(reloaded.answeredIds, [order[1]], 'only the answered question is marked answered');
    assert.equal(reloaded.answers[order[0]], undefined, 'the skipped question holds no answer');

    // Before the fix this write was answered with 409 and the question was
    // locked for the rest of the attempt.
    const late = expect(
      await session.put('/student/attempts/' + attempt.id + '/answers/' + order[0], { answer: 3 }),
      200,
      'the skipped question still accepts an answer'
    );
    assert.equal(late.answered, true, 'the late answer is stored as an answer');
    assert.equal(late.furthestIndex, 1, 'answering it does not pull the counter back');

    const confirmed = expect(await session.get('/student/attempts/' + attempt.id), 200, 'reload after the late answer');
    assert.equal(confirmed.answers[order[0]], 3, 'the answer given after the skip is stored');
    assert.deepEqual(
      confirmed.answeredIds.slice().sort(),
      [order[0], order[1]].sort(),
      'both questions now count as answered'
    );
  });

  await t.test('3. an answered question behind the furthest one stays locked', async () => {
    const { session, attempt, order } = await startFor('E2E Nav Locked Student');
    expect(
      await session.put('/student/attempts/' + attempt.id + '/answers/' + order[0], { answer: 0 }),
      200,
      'answer the first question'
    );
    expect(
      await session.put('/student/attempts/' + attempt.id + '/answers/' + order[1], { answer: 1 }),
      200,
      'answer the second question'
    );

    const rewrite = await session.put('/student/attempts/' + attempt.id + '/answers/' + order[0], { answer: 2 });
    assert.equal(rewrite.status, 409, 'rewriting it is refused: ' + JSON.stringify(rewrite.body));

    const after = expect(await session.get('/student/attempts/' + attempt.id), 200, 'reload after the refusal');
    assert.equal(after.answers[order[0]], 0, 'the refused write left the stored answer untouched');
    assert.equal(after.furthestIndex, 1, 'a refused write does not move the counter');
    assert.deepEqual(
      after.answeredIds.slice().sort(),
      [order[0], order[1]].sort(),
      'a refused write never marks a question answered'
    );
  });

  cleaned = await H.cleanup(context);
});
