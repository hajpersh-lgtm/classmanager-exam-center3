'use strict';
/*
 * End-to-end: the exam experience the teacher controls and the student lives in.
 *
 * Everything below is driven over the real HTTP API of the running stack and
 * checked against the rows the server wrote — never against source text:
 *
 *   graded exam    shuffle on, going back off, monitoring on, answers withheld
 *                  → one attempt, one frozen order, a refused step back, a
 *                    refused late answer, recorded evidence, no verdict in the
 *                    student's payload, no answer key before release, the key
 *                    still withheld after release;
 *   practice exam  shuffle off, going back on, monitoring off, answers released
 *                  → the teacher's own order, a verdict after each save (and
 *                    none before it), an essay left to the teacher, no
 *                    monitoring row at all;
 *   isolation      another student's sheet is not readable.
 *
 * The records this suite creates are deleted at the end and the deletion is
 * verified by the shared cleanup.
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

/** Every question id in the order the student's own attempt carries them. */
function attemptOrder(attempt) {
  return (attempt.exam.questions || []).map((question) => question.id);
}

test('exam controls — order, navigation, practice feedback, monitoring and release', async (t) => {
  const context = await H.createContext();
  let cleaned = null;
  t.after(async () => {
    if (!cleaned) await H.cleanup(context);
    await H.closeContext(context);
  });

  const teacher = await H.teacherFixture(context, { grade: 'ششم' });
  const classroom = await H.createClass(teacher, H.unique('کلاس کنترل آزمون'));
  const first = await H.createStudent(context, teacher, { classId: classroom.id, fullName: 'E2E First' });
  const second = await H.createStudent(context, teacher, { classId: classroom.id, fullName: 'E2E Second' });

  // Five questions: four auto-graded (two with an explanation) and one essay, so
  // a sheet has both an automatic mark and a manual one.
  async function buildQuestions() {
    const rows = [];
    for (let index = 1; index <= 4; index += 1) {
      const question = await H.createQuestion(teacher, {
        type: 'mcq',
        text: `سؤال شماره ${index} — حاصل ${index} + 1 چند است؟`,
        options: ['۱', '۲', '۳', '۴'],
        correct: index % 4,
        points: 2,
        explanation: `توضیح سؤال ${index}`
      });
      context.track('questions', question.id);
      rows.push(question);
    }
    const essay = await H.createQuestion(teacher, {
      type: 'essay',
      text: 'پاسخ تشریحی خود را بنویسید.',
      points: 2
    });
    context.track('questions', essay.id);
    rows.push(essay);
    return rows;
  }

  const gradedQuestions = await buildQuestions();
  const gradedExam = await H.createExam(teacher, {
    title: H.unique('آزمون نمره‌دار'),
    type: 'graded',
    settings: {
      shuffleQuestions: true,
      allowPreviousQuestion: false,
      proctoringEnabled: true,
      releaseAnswers: false,
      releaseExplanation: false,
      showScoreBeforeRelease: false
    },
    questions: gradedQuestions.map((question) => ({ questionId: question.id, points: Number(question.points) }))
  });
  context.track('exams', gradedExam.id);
  expect(await H.publishExam(teacher, gradedExam.id), 201, 'graded exam publish');
  const gradedAssignment = await H.createAssignment(teacher, { examId: gradedExam.id, classId: classroom.id });

  const practiceQuestions = await buildQuestions();
  const practiceExam = await H.createExam(teacher, {
    title: H.unique('آزمون تمرینی'),
    type: 'practice',
    settings: {
      shuffleQuestions: false,
      allowPreviousQuestion: true,
      proctoringEnabled: false,
      releaseAnswers: true,
      releaseExplanation: true
    },
    questions: practiceQuestions.map((question) => ({ questionId: question.id, points: Number(question.points) }))
  });
  context.track('exams', practiceExam.id);
  expect(await H.publishExam(teacher, practiceExam.id), 201, 'practice exam publish');
  const practiceAssignment = await H.createAssignment(teacher, { examId: practiceExam.id, classId: classroom.id });

  const firstLogin = await H.loginStudent(first.nationalCode, first.password);
  expect(firstLogin.response, 201, 'first student login');
  const secondLogin = await H.loginStudent(second.nationalCode, second.password);
  expect(secondLogin.response, 201, 'second student login');

  // ---------------------------------------------------------- graded attempt

  const gradedStart = expect(
    await firstLogin.session.post(`/student/assignments/${gradedAssignment.id}/start`),
    201,
    'graded attempt start'
  );
  const gradedAttempt = gradedStart.attempt;
  const gradedOrder = attemptOrder(gradedAttempt);
  assert.equal(gradedOrder.length, gradedQuestions.length, 'every question is in the attempt');
  assert.deepEqual(
    gradedOrder.slice().sort(),
    gradedQuestions.map((question) => question.id).sort(),
    'the attempt holds exactly the exam’s questions'
  );

  // The switches travel with the attempt, exactly as the server will enforce them.
  assert.equal(gradedAttempt.exam.settings.examType, 'graded', 'the attempt knows it is a graded exam');
  assert.equal(gradedAttempt.exam.settings.allowPreviousQuestion, false, 'going back is off');
  assert.equal(gradedAttempt.exam.settings.proctoringEnabled, true, 'monitoring is on');
  assert.equal(gradedAttempt.exam.settings.releaseAnswers, false, 'the key is not released');
  assert.equal(gradedAttempt.progress.furthestIndex, 0, 'a fresh attempt stands on the first question');

  // No verdict and no answer key may travel to the student, before or after a save.
  const gradedPayload = JSON.stringify(gradedAttempt);
  for (const forbidden of ['correctAnswer', 'explanation', 'numericAnswer', 'acceptedAnswers', '"correct"']) {
    assert.ok(!gradedPayload.includes(forbidden), `the student payload must not carry ${forbidden}`);
  }

  // The order is frozen in the attempt's own row, not recomputed per read.
  const storedSnapshot = (
    await context.db.query('SELECT snapshot FROM exam_attempts WHERE id = $1', [gradedAttempt.id])
  ).rows[0].snapshot;
  assert.ok(storedSnapshot.attempt && Array.isArray(storedSnapshot.attempt.questionOrder), 'the order is stored');
  assert.deepEqual(storedSnapshot.attempt.questionOrder, gradedOrder, 'the stored order is the one served');

  // A reload, a resume and a second read all answer the same order.
  const reread = expect(await firstLogin.session.get(`/student/attempts/${gradedAttempt.id}`), 200, 'attempt reload');
  assert.deepEqual(attemptOrder(reread), gradedOrder, 'a reload keeps the order');
  const resumed = expect(
    await firstLogin.session.post(`/student/assignments/${gradedAssignment.id}/start`),
    201,
    'attempt resume'
  );
  assert.deepEqual(attemptOrder(resumed.attempt), gradedOrder, 'a resume keeps the order');

  // Answer question 3 (index 2) — allowed — then try to go back to the first.
  const third = gradedAttempt.exam.questions[2];
  const saveThird = expect(
    await firstLogin.session.put(`/student/attempts/${gradedAttempt.id}/answers/${third.id}`, { answer: 0 }),
    200,
    'answer the third question'
  );
  assert.equal(saveThird.feedback, null, 'a graded exam returns no verdict');

  const backToFirst = await firstLogin.session.put(
    `/student/attempts/${gradedAttempt.id}/answers/${gradedAttempt.exam.questions[0].id}`,
    { answer: 0 }
  );
  assert.equal(backToFirst.status, 409, 'answering a previous question is refused');

  const backPosition = await firstLogin.session.post(`/student/attempts/${gradedAttempt.id}/position`, { index: 0 });
  assert.equal(backPosition.status, 409, 'moving back is refused');

  const forwardPosition = expect(
    await firstLogin.session.post(`/student/attempts/${gradedAttempt.id}/position`, { index: 4 }),
    201,
    'moving forward'
  );
  assert.equal(forwardPosition.furthestIndex, 4, 'the marker follows the student forward');

  // Monitoring: a browser event is kept, with the server's clock and no content.
  const hidden = expect(
    await firstLogin.session.post(`/student/attempts/${gradedAttempt.id}/events`, { kind: 'tab_hidden' }),
    201,
    'tab hidden event'
  );
  assert.equal(hidden.recorded, true, 'the event is recorded');
  expect(
    await firstLogin.session.post(`/student/attempts/${gradedAttempt.id}/events`, {
      kind: 'tab_visible',
      durationMs: 45000
    }),
    201,
    'tab visible event'
  );
  expect(
    await firstLogin.session.post(`/student/attempts/${gradedAttempt.id}/events`, { kind: 'paste' }),
    201,
    'paste event'
  );
  const unknownKind = await firstLogin.session.post(`/student/attempts/${gradedAttempt.id}/events`, {
    kind: 'clipboard_text'
  });
  assert.equal(unknownKind.status, 400, 'an unknown event kind is refused');

  const eventRows = await context.db.query(
    'SELECT kind, duration_ms, occurred_at FROM exam_proctoring_events WHERE attempt_id = $1 ORDER BY occurred_at',
    [gradedAttempt.id]
  );
  assert.equal(eventRows.rows.length, 3, 'exactly the three accepted events are stored');
  assert.deepEqual(
    eventRows.rows.map((row) => row.kind),
    ['tab_hidden', 'tab_visible', 'paste'],
    'the stored kinds are the ones sent'
  );
  assert.equal(eventRows.rows[1].duration_ms, 45000, 'the duration is kept');

  // The table has no place for clipboard text or page content: only the fact,
  // the time and the extent are stored.
  const columns = await context.db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'exam_proctoring_events' ORDER BY column_name`
  );
  assert.deepEqual(
    columns.rows.map((row) => row.column_name),
    ['attempt_id', 'created_at', 'duration_ms', 'id', 'kind', 'occurred_at', 'workspace_id'],
    'no column could hold what the student copied'
  );

  // The cap: once the attempt holds the maximum, further events are refused
  // instead of filling the table.
  await context.db.query(
    `INSERT INTO exam_proctoring_events (attempt_id, workspace_id, kind, occurred_at)
       SELECT $1, $2, 'paste', now() FROM generate_series(1, 197)`,
    [gradedAttempt.id, teacher.workspaceId]
  );
  const capped = expect(
    await firstLogin.session.post(`/student/attempts/${gradedAttempt.id}/events`, { kind: 'paste' }),
    201,
    'event past the cap'
  );
  assert.equal(capped.recorded, false, 'an event past the cap is not stored');
  assert.equal(capped.reason, 'capped', 'the answer says why');
  const afterCap = await context.db.query(
    'SELECT count(*)::int AS n FROM exam_proctoring_events WHERE attempt_id = $1',
    [gradedAttempt.id]
  );
  assert.equal(afterCap.rows[0].n, 200, 'the table stops at the cap');

  // A late answer, after the sheet is submitted, is refused and recorded.
  expect(await firstLogin.session.post(`/student/attempts/${gradedAttempt.id}/submit`), 201, 'graded submit');
  const late = await firstLogin.session.put(
    `/student/attempts/${gradedAttempt.id}/answers/${gradedAttempt.exam.questions[1].id}`,
    { answer: 0 }
  );
  assert.equal(late.status, 409, 'an answer after submission is refused');

  // Another student can not read this sheet.
  const foreign = await secondLogin.session.get(`/student/attempts/${gradedAttempt.id}`);
  assert.equal(foreign.status, 403, 'another student’s sheet is not readable');

  // The teacher sees the monitoring summary, the flags and no automatic verdict.
  const sheet = expect(await teacher.session.get(`/submissions/${gradedAttempt.id}`), 200, 'teacher sheet');
  assert.equal(sheet.proctoring.enabled, true, 'the sheet reports that monitoring was on');
  assert.equal(sheet.proctoring.summary.tabHidden, 1, 'one hidden tab is counted');
  assert.equal(sheet.proctoring.summary.paste, 198, 'every stored paste is counted');
  assert.equal(sheet.proctoring.summary.awayMs, 45000, 'the time away is summed');
  assert.ok(sheet.proctoring.summary.violations >= 2, 'the refused writes are counted');
  assert.equal(sheet.proctoring.suspicious, true, 'the thresholds raise attention');
  // The evidence is a flag, never a verdict on the student.
  assert.equal(sheet.released, false, 'nothing is published yet');
  assert.deepEqual(
    sheet.questions.map((row) => row.questionId),
    gradedOrder,
    'the teacher’s sheet follows the student’s own order'
  );

  // Grade the essay, finalize and release.
  const essayRow = sheet.questions.find((row) => row.requiresManual);
  assert.ok(essayRow, 'the essay waits for the teacher');
  const essayIndex = sheet.questions.indexOf(essayRow);
  const scores = {};
  scores[essayIndex] = 2;
  expect(
    await teacher.session.patch(`/submissions/${gradedAttempt.id}/grade`, {
      scores,
      feedback: 'پاسخ‌هایت منظم بود.'
    }),
    200,
    'teacher grading with an overall note'
  );
  expect(await teacher.session.post(`/submissions/${gradedAttempt.id}/finalize`), 201, 'finalize');
  expect(await teacher.session.post(`/submissions/${gradedAttempt.id}/release`), 201, 'release');

  const released = expect(
    await firstLogin.session.get(`/student/attempts/${gradedAttempt.id}/result`),
    200,
    'student result'
  );
  assert.equal(released.released, true, 'the result is visible after release');
  assert.ok(released.result.answers.length > 0, 'the answer sheet travels with the result');
  for (const row of released.result.answers) {
    assert.equal(row.correctAnswer, undefined, 'the key stays withheld when releaseAnswers is off');
    assert.equal(row.explanation, undefined, 'the explanation stays withheld when releaseExplanation is off');
  }
  assert.ok(
    released.result.answers.some((row) => row.feedback === 'پاسخ‌هایت منظم بود.'),
    'the teacher’s overall note reaches the student with the result'
  );

  // -------------------------------------------------------- practice attempt

  const practiceStart = expect(
    await secondLogin.session.post(`/student/assignments/${practiceAssignment.id}/start`),
    201,
    'practice attempt start'
  );
  const practiceAttempt = practiceStart.attempt;
  const teacherView = expect(await teacher.session.get(`/exams/${practiceExam.id}`), 200, 'teacher exam view');
  assert.deepEqual(
    attemptOrder(practiceAttempt),
    teacherView.questions.map((row) => row.questionId),
    'with the shuffle off the teacher’s own order is served'
  );
  assert.equal(practiceAttempt.exam.settings.examType, 'practice', 'the attempt knows it is a practice exam');
  assert.equal(practiceAttempt.exam.settings.allowPreviousQuestion, true, 'going back is allowed');

  // Nothing is revealed before an answer is saved.
  const firstQuestion = practiceAttempt.exam.questions[0];
  assert.equal(firstQuestion.correctAnswer, undefined, 'no key before the answer');
  assert.equal(firstQuestion.explanation, undefined, 'no explanation before the answer');

  const sourceFirst = practiceQuestions.find((question) => question.id === firstQuestion.id);
  const correctIndex = Number(sourceFirst.correct);
  const right = expect(
    await secondLogin.session.put(`/student/attempts/${practiceAttempt.id}/answers/${firstQuestion.id}`, {
      answer: correctIndex
    }),
    200,
    'practice answer'
  );
  assert.equal(right.feedback.practice, true, 'a practice exam answers the question');
  assert.equal(right.feedback.isCorrect, true, 'a correct answer is confirmed');
  assert.ok(right.feedback.correctAnswer, 'the key is shown because releaseAnswers is on');
  assert.ok(right.feedback.explanation, 'the explanation is shown because releaseExplanation is on');

  const wrongIndex = (correctIndex + 1) % sourceFirst.options.length;
  const wrong = expect(
    await secondLogin.session.put(`/student/attempts/${practiceAttempt.id}/answers/${firstQuestion.id}`, {
      answer: wrongIndex
    }),
    200,
    'practice answer changed'
  );
  assert.equal(wrong.feedback.isCorrect, false, 'a wrong answer is confirmed as wrong');

  // The essay is never scored by the machine, even in a practice exam.
  const essayQuestion = practiceAttempt.exam.questions.find((question) => question.type === 'essay');
  const essayAnswer = expect(
    await secondLogin.session.put(`/student/attempts/${practiceAttempt.id}/answers/${essayQuestion.id}`, {
      answer: 'پاسخ تشریحی من'
    }),
    200,
    'practice essay'
  );
  assert.equal(essayAnswer.feedback.requiresManual, true, 'the essay waits for the teacher');
  assert.equal(essayAnswer.feedback.isCorrect, null, 'the essay gets no automatic verdict');

  // Going back is allowed here: the third question, then the first again.
  const thirdPractice = practiceAttempt.exam.questions[2];
  expect(
    await secondLogin.session.put(`/student/attempts/${practiceAttempt.id}/answers/${thirdPractice.id}`, {
      answer: 0
    }),
    200,
    'practice third question'
  );
  expect(
    await secondLogin.session.post(`/student/attempts/${practiceAttempt.id}/position`, { index: 0 }),
    201,
    'going back is allowed'
  );
  expect(
    await secondLogin.session.put(`/student/attempts/${practiceAttempt.id}/answers/${firstQuestion.id}`, {
      answer: correctIndex
    }),
    200,
    'an earlier question can still be answered'
  );

  // Monitoring is off, so nothing is stored — and the answer says so.
  const offEvent = expect(
    await secondLogin.session.post(`/student/attempts/${practiceAttempt.id}/events`, { kind: 'paste' }),
    201,
    'event on an unmonitored exam'
  );
  assert.equal(offEvent.recorded, false, 'nothing is recorded when monitoring is off');
  assert.equal(offEvent.reason, 'disabled', 'the answer says why');
  const practiceEvents = await context.db.query(
    'SELECT count(*)::int AS n FROM exam_proctoring_events WHERE attempt_id = $1',
    [practiceAttempt.id]
  );
  assert.equal(practiceEvents.rows[0].n, 0, 'an unmonitored exam stores no event');

  // -------------------------------------------------------------- cleanup

  cleaned = await H.cleanup(context);
  assert.equal(cleaned.exam_attempts, 0, 'every attempt is gone');
  assert.equal(cleaned.exam_proctoring_events, 0, 'every monitoring event is gone');
  assert.equal(cleaned.exams, 0, 'every exam is gone');
});
