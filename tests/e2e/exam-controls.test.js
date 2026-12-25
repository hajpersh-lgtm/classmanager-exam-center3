'use strict';
/*
 * End-to-end: the three exam controls, over the real HTTP API of the running
 * stack.
 *
 *   shuffle      — an exam that shuffles is shuffled once, when the attempt
 *                  starts, and that order is frozen on the attempt
 *   no going back — the server refuses a write to a question behind the
 *                  furthest one the student reached
 *   proctoring   — the student's browser reports an event, the server writes it
 *                  with its own actor and moment, and the teacher's answer
 *                  sheet shows it
 *
 * The last case proves the boundary the other way: an exam saved without the
 * controls keeps the behaviour every exam had before them — the teacher's order,
 * going back allowed, and no supervision row even if a stale tab reports one.
 *
 * Every assertion reads a real response or a row the server wrote. The records
 * created are deleted at the end and the deletion is verified.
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
 * Five single-answer questions, so a shuffle has something to move.
 *
 * Four marks each: the five-question exam adds up to exactly 20 in whole
 * quarters, the total publishing requires. The controls under test never depend
 * on a question's mark.
 */
async function fiveQuestions(context, teacher) {
  const questions = [];
  for (let index = 1; index <= 5; index += 1) {
    const question = await H.createQuestion(teacher, {
      text: 'سؤال ' + index + ' — حاصل جمع را انتخاب کنید.',
      options: ['۱', '۲', '۳', '۴'],
      correct: 0,
      points: 4
    });
    context.track('questions', question.id);
    questions.push(question);
  }
  return questions;
}

test('exam controls — shuffle, previous-question lock and proctoring', async (t) => {
  const context = await H.createContext();
  let cleaned = null;
  // Safety net: a failed assertion mid-flow must still remove the records this
  // suite created. `cleanup` is idempotent, so the verified cleanup at the end
  // of the test and this net can both run.
  t.after(async () => {
    if (!cleaned) await H.cleanup(context);
    await H.closeContext(context);
  });

  const teacher = await H.teacherFixture(context, { name: 'E2E Controls Teacher' });
  const classroom = await H.createClass(teacher, H.unique('کلاس کنترل'));
  context.track('classes', classroom.id);
  const questions = await fiveQuestions(context, teacher);

  const controlled = await H.createExam(teacher, {
    title: H.unique('آزمون کنترل‌شده'),
    settings: { shuffleQuestions: true, allowPreviousQuestion: false, proctoring: true },
    questions: questions.map((question) => ({ questionId: question.id, points: 4 }))
  });
  context.track('exams', controlled.id);

  await t.test('1. the three controls are stored as the teacher set them', async () => {
    const view = expect(await teacher.session.get('/exams/' + controlled.id), 200, 'exam view');
    assert.equal(view.settings.shuffleQuestions, true, 'shuffle is stored');
    assert.equal(view.settings.allowPreviousQuestion, false, 'the previous-question lock is stored');
    assert.equal(view.settings.proctoring, true, 'proctoring is stored');
  });

  expect(await H.publishExam(teacher, controlled.id), 201, 'publish the controlled exam');
  const assignment = await H.createAssignment(teacher, { examId: controlled.id, classId: classroom.id });
  context.track('assignments', assignment.id);

  const created = await H.createStudent(context, teacher, {
    classId: classroom.id,
    fullName: 'E2E Controls Student'
  });
  const studentLogin = await H.loginStudent(created.nationalCode, created.password);
  expect(studentLogin.response, 201, 'student sign-in');
  const student = studentLogin.session;

  const started = expect(
    await student.post('/student/assignments/' + assignment.id + '/start'),
    201,
    'start the attempt'
  );
  const attempt = started.attempt;
  const attemptId = attempt.id;
  const order = attempt.exam.questions.map((question) => question.id);

  await t.test('2. the attempt is frozen under the controls, in a stable order', async () => {
    assert.deepEqual(
      attempt.controls,
      { shuffleQuestions: true, allowPreviousQuestion: false, proctoring: true },
      'the sheet is told the controls the attempt was started under'
    );
    assert.equal(attempt.furthestIndex, 0, 'a new attempt has not moved past the first question');
    assert.equal(order.length, 5, 'every question is in the attempt');
    assert.deepEqual(
      order.slice().sort(),
      questions.map((question) => question.id).sort(),
      'the order is a permutation of exactly the exam questions'
    );
    const reloaded = expect(await student.get('/student/attempts/' + attemptId), 200, 'reload the attempt');
    assert.deepEqual(
      reloaded.exam.questions.map((question) => question.id),
      order,
      'the order is stored on the attempt, so a reload cannot reshuffle it'
    );
    assert.equal(
      reloaded.furthestIndex,
      0,
      'a reloaded sheet reads its progress from the server, not from the browser'
    );
  });

  await t.test('3. an answer already given behind the furthest question is refused', async () => {
    const third = expect(
      await student.put('/student/attempts/' + attemptId + '/answers/' + order[2], { answer: 0 }),
      200,
      'answer the third question'
    );
    assert.equal(third.furthestIndex, 2, 'the server records how far the student moved');
    assert.equal(third.answered, true, 'the server reports the question as answered');

    // The two questions the student skipped are blank, so they stay writable:
    // opening the third one must never lock them for good (the F1 defect).
    const blankFirst = expect(
      await student.put('/student/attempts/' + attemptId + '/answers/' + order[0], { answer: 1 }),
      200,
      'a blank question behind the furthest one still accepts an answer'
    );
    assert.equal(blankFirst.furthestIndex, 2, 'answering it does not pull the counter back');
    const blankSecond = expect(
      await student.put('/student/attempts/' + attemptId + '/answers/' + order[1], { answer: 2 }),
      200,
      'and so does every other blank question behind it'
    );
    assert.equal(blankSecond.answered, true, 'the stored answer counts as an answer');

    // Now the first question carries an answer, so it is locked like any other
    // answered question the student has left behind.
    const rewrite = await student.put('/student/attempts/' + attemptId + '/answers/' + order[0], { answer: 3 });
    assert.equal(
      rewrite.status,
      409,
      'rewriting an answered question behind the furthest one is refused: ' + JSON.stringify(rewrite.body)
    );

    const after = expect(await student.get('/student/attempts/' + attemptId), 200, 'reload after the refusal');
    assert.equal(after.answers[order[0]], 1, 'the refused write left the stored answer untouched');
    assert.equal(after.furthestIndex, 2, 'a refused write does not move the counter');
    assert.deepEqual(
      after.answeredIds.slice().sort(),
      [order[0], order[1], order[2]].sort(),
      'the server reports exactly the questions it holds an answer for'
    );

    const fourth = expect(
      await student.put('/student/attempts/' + attemptId + '/answers/' + order[3], { answer: 0 }),
      200,
      'answer the fourth question'
    );
    assert.equal(fourth.furthestIndex, 3, 'moving forward is still allowed');

    const resumed = expect(await student.get('/student/attempts/' + attemptId), 200, 're-enter the attempt');
    assert.equal(resumed.furthestIndex, 3, 're-entering the exam reports the last question the student may open');
    assert.equal(resumed.answers[order[0]], 1, 'the answer given later is still there after re-entering');
  });

  await t.test('4. a supervision event is recorded server-side and reaches the teacher', async () => {
    const recorded = expect(
      await student.post('/student/attempts/' + attemptId + '/proctoring', { type: 'focus_lost' }),
      201,
      'report a supervision event'
    );
    assert.equal(recorded.recorded, true, 'the event was stored');

    const invalid = await student.post('/student/attempts/' + attemptId + '/proctoring', { type: 'nonsense' });
    // 422 is the API's status for a body it validated and refused.
    assert.equal(invalid.status, 422, 'an unknown event type is refused: ' + JSON.stringify(invalid.body));

    const rows = await context.db.query(
      `SELECT type, student_id, workspace_id, metadata, occurred_at
         FROM exam_proctoring_events WHERE attempt_id = $1`,
      [attemptId]
    );
    assert.equal(rows.rows.length, 1, 'exactly one row, and the refused type wrote none');
    const row = rows.rows[0];
    assert.equal(row.type, 'focus_lost');
    assert.equal(row.student_id, created.student.id, 'the actor is the signed-in student');
    assert.equal(row.workspace_id, teacher.workspaceId, 'the workspace is the attempt\'s own');
    assert.equal(Number(row.metadata.question), 4, 'the question comes from the server progress counter');
    assert.ok(row.occurred_at instanceof Date, 'the moment is the server clock');

    const sheet = expect(await teacher.session.get('/submissions/' + attemptId), 200, 'answer sheet');
    assert.equal(sheet.proctoring.length, 1, 'the teacher sees the event');
    assert.equal(sheet.proctoring[0].type, 'focus_lost');
    assert.equal(sheet.proctoring[0].question, 4);
  });

  await t.test('5. an exam saved without the controls keeps the old behaviour', async () => {
    const plain = await H.createExam(teacher, {
      title: H.unique('آزمون آزاد'),
      settings: {},
      // Three questions carrying the 20-point total between them (7 + 7 + 6):
      // the exam mark is the exam's own, not the bank row's.
      questions: questions.slice(0, 3).map((question, index) => ({ questionId: question.id, points: [7, 7, 6][index] }))
    });
    context.track('exams', plain.id);
    expect(await H.publishExam(teacher, plain.id), 201, 'publish the plain exam');
    const plainAssignment = await H.createAssignment(teacher, { examId: plain.id, classId: classroom.id });
    context.track('assignments', plainAssignment.id);

    const plainStart = expect(
      await student.post('/student/assignments/' + plainAssignment.id + '/start'),
      201,
      'start the plain attempt'
    );
    const plainAttempt = plainStart.attempt;
    assert.deepEqual(
      plainAttempt.controls,
      { shuffleQuestions: false, allowPreviousQuestion: true, proctoring: false },
      'a missing key means the permissive default'
    );
    assert.deepEqual(
      plainAttempt.exam.questions.map((question) => question.id),
      questions.slice(0, 3).map((question) => question.id),
      'without shuffle the teacher order is kept exactly'
    );

    // Going back is allowed: an earlier question still accepts a write after a
    // later one was answered.
    const plainOrder = plainAttempt.exam.questions.map((question) => question.id);
    expect(
      await student.put('/student/attempts/' + plainAttempt.id + '/answers/' + plainOrder[2], { answer: 0 }),
      200,
      'answer the third plain question'
    );
    expect(
      await student.put('/student/attempts/' + plainAttempt.id + '/answers/' + plainOrder[0], { answer: 0 }),
      200,
      'an earlier plain question still accepts a write'
    );

    // Proctoring off: the call is accepted and stores nothing, so a stale tab
    // reporting an event is not turned into an error the student sees.
    const ignored = expect(
      await student.post('/student/attempts/' + plainAttempt.id + '/proctoring', { type: 'focus_lost' }),
      201,
      'report on an unproctored attempt'
    );
    assert.equal(ignored.recorded, false, 'nothing is recorded while proctoring is off');
    const rows = await context.db.query('SELECT count(*)::int AS n FROM exam_proctoring_events WHERE attempt_id = $1', [
      plainAttempt.id
    ]);
    assert.equal(rows.rows[0].n, 0, 'the unproctored attempt carries no supervision row');
  });

  cleaned = await H.cleanup(context);
});
