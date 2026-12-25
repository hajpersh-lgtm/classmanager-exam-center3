'use strict';
/*
 * End-to-end: the teacher's note on an answer sheet, over the real HTTP API.
 *
 * Proved here, against PostgreSQL and the routes the UI calls:
 *
 *  - the note is bounded: a note longer than the limit is refused with a Persian
 *    message instead of being cut short, and a value that is not text is refused
 *    instead of being coerced;
 *  - every create, update and clear of the note is audited with the teacher, the
 *    moment and the operation, and the note's own text is not copied into the
 *    audit trail;
 *  - nothing about the note reaches the student before the result is released;
 *  - a released grouped true/false answer carries its statements — each with its
 *    text, the student's answer, its verdict and its own mark — and the
 *    question's mark is the sum of them.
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

async function buildExam(context, teacher) {
  const mcq = await H.createQuestion(teacher, {
    type: 'mcq',
    text: 'حاصل ۳ × ۳ چند است؟',
    options: ['۶', '۹', '۱۲', '۱۵'],
    correct: 1,
    // 5 + 15 = exactly 20 in whole quarters: the total publishing requires.
    points: 5
  });
  context.track('questions', mcq.id);
  const tf = await H.createQuestion(teacher, {
    type: 'tf',
    text: 'گزاره‌های زیر را درست یا نادرست مشخص کنید.',
    points: 15,
    statements: [
      { text: 'آب در فشار معمولی در ۱۰۰ درجه می‌جوشد.', correct: true, points: 5 },
      { text: 'خورشید به دور زمین می‌گردد.', correct: false, points: 5 },
      { text: 'یخ حالت جامد آب است.', correct: true, points: 5 }
    ]
  });
  context.track('questions', tf.id);
  const exam = await H.createExam(teacher, {
    title: H.unique('آزمون بازخورد'),
    questions: [
      { questionId: mcq.id, points: 5 },
      { questionId: tf.id, points: 15 }
    ]
  });
  context.track('exams', exam.id);
  expect(await H.publishExam(teacher, exam.id), 201, 'publish exam');
  const fullTf = expect(await teacher.session.get('/questions/' + tf.id), 200, 'read grouped question');
  return { mcq, tf, tfStatements: fullTf.statements || [], examId: exam.id };
}

test('teacher feedback — bounds, audit trail and statement-level delivery', async (t) => {
  const context = await H.createContext();
  try {
    const teacher = await H.teacherFixture(context, { email: `${H.unique('feedback.teacher')}@xdars.test` });
    const built = await buildExam(context, teacher);
    assert.equal(built.tfStatements.length, 3, 'the grouped question keeps its three statements');

    const klass = await H.createClass(teacher, H.unique('کلاس بازخورد'));
    context.track('classes', klass.id);
    const student = await H.createStudent(context, teacher, { classId: klass.id });
    const assignment = await H.createAssignment(teacher, { examId: built.examId, classId: klass.id });
    context.track('assignments', assignment.id);

    // The student answers the multiple-choice question right and the second
    // statement of the grouped question wrong.
    const signedIn = await H.loginStudent(student.nationalCode, student.password);
    expect(signedIn.response, 201, 'student login');
    const started = expect(
      await signedIn.session.post(`/student/assignments/${assignment.id}/start`, {}),
      201,
      'start attempt'
    );
    const attemptId = started.attempt.id;
    expect(
      await signedIn.session.put(`/student/attempts/${attemptId}/answers/${built.mcq.id}`, { answer: 1 }),
      200,
      'answer mcq'
    );
    const given = {};
    built.tfStatements.forEach((statement, index) => {
      given[statement.id] = index === 1 ? true : statement.correct;
    });
    expect(
      await signedIn.session.put(`/student/attempts/${attemptId}/answers/${built.tf.id}`, {
        answer: { statements: given }
      }),
      200,
      'answer grouped question'
    );
    expect(await signedIn.session.post(`/student/attempts/${attemptId}/submit`, {}), 201, 'submit attempt');

    let sheet = expect(await teacher.session.get(`/submissions/${attemptId}`), 200, 'read sheet');
    const tfIndex = sheet.questions.findIndex((row) => row.type === 'tf');
    const grade = (body) => teacher.session.patch(`/submissions/${attemptId}/grade`, body);
    const firstNote = 'پاسخ‌هایت دقیق بود؛ گزارهٔ دوم را دوباره بخوان.';
    const editedNote = 'پاسخ‌هایت دقیق بود؛ فقط گزارهٔ دوم نادرست بود.';
    const auditRows = async () => {
      const rows = await context.db.query(
        `SELECT action, actor_user_id, created_at, metadata
           FROM audit_events
          WHERE workspace_id = $1 AND entity_id = $2 AND action = 'grading.saved'
          ORDER BY created_at ASC`,
        [teacher.workspaceId, attemptId]
      );
      return rows.rows;
    };

    await t.test('1. a note longer than the limit is refused, not cut short', async () => {
      const tooLong = await grade({ scores: {}, feedback: 'ا'.repeat(2001) });
      assert.equal(tooLong.status, 422, JSON.stringify(tooLong.body));
      assert.match(JSON.stringify(tooLong.body), /بازخورد/, 'the refusal names the note');
      assert.match(JSON.stringify(tooLong.body), /نویسه/, 'the refusal states the limit');
      sheet = expect(await teacher.session.get(`/submissions/${attemptId}`), 200, 'read sheet after the refusal');
      assert.equal(sheet.questions.every((row) => row.feedback === ''), true, 'nothing was stored by the refused save');
      assert.equal((await auditRows()).length, 0, 'a refused save leaves no audit row');
    });

    await t.test('2. a value that is not text is refused instead of being coerced', async () => {
      const numeric = await grade({ scores: {}, feedback: 42 });
      assert.equal(numeric.status, 422, JSON.stringify(numeric.body));
      assert.match(JSON.stringify(numeric.body), /متن/, 'the refusal says the note must be text');
      const list = await grade({ scores: {}, feedback: ['نظر'] });
      assert.equal(list.status, 422, JSON.stringify(list.body));
    });

    await t.test('3. creating the note is audited without copying its text', async () => {
      const note = firstNote;
      sheet = expect(await grade({ scores: {}, feedback: note }), 200, 'save note');
      assert.equal(sheet.questions.every((row) => row.feedback === note), true, 'the note is on every row of the sheet');
      const events = await auditRows();
      assert.equal(events.length, 1, 'the save is audited');
      const event = events[0];
      assert.equal(event.actor_user_id, teacher.userId, 'the teacher is recorded on the event');
      assert.ok(event.created_at instanceof Date, 'the moment is recorded on the event');
      const changes = event.metadata.feedback;
      assert.ok(Array.isArray(changes) && changes.length === 2, 'both rows that took the note are recorded');
      changes.forEach((row) => {
        assert.equal(row.operation, 'created', 'the operation is a creation');
        assert.equal(row.previousLength, 0, 'there was no note before');
        assert.equal(row.length, note.length, 'the stored length is recorded');
      });
      assert.equal(
        JSON.stringify(event.metadata).includes(note),
        false,
        'the note text is not copied into the audit trail'
      );
    });

    await t.test('4. editing and clearing the note are audited as their own operations', async () => {
      const edited = editedNote;
      sheet = expect(await grade({ scores: {}, feedback: edited }), 200, 'edit note');
      let events = await auditRows();
      let changes = events[events.length - 1].metadata.feedback;
      assert.equal(changes.length, 2, 'the edit is recorded on the rows');
      changes.forEach((row) => {
        assert.equal(row.operation, 'updated', 'the operation is an update');
        assert.equal(row.previousLength, firstNote.length, 'the previous length is recorded');
        assert.equal(row.length, edited.length, 'the new length is recorded');
      });

      sheet = expect(await grade({ scores: {}, feedback: '' }), 200, 'clear note');
      assert.equal(sheet.questions.every((row) => row.feedback === ''), true, 'the note is gone');
      events = await auditRows();
      changes = events[events.length - 1].metadata.feedback;
      assert.equal(changes.length, 2, 'the clear is recorded on the rows');
      changes.forEach((row) => {
        assert.equal(row.operation, 'cleared', 'the operation is a clear');
        assert.equal(row.length, 0, 'nothing is left');
      });
    });

    await t.test('5. the note reaches the student only with the released result', async () => {
      const note = 'گزارهٔ دوم را دوباره بخوان.';
      expect(await grade({ scores: {}, feedback: note }), 200, 'save note for release');

      const beforeRelease = expect(
        await signedIn.session.get(`/student/attempts/${attemptId}/result`),
        200,
        'result before release'
      );
      assert.equal(beforeRelease.released, false, 'nothing is released yet');
      assert.equal(JSON.stringify(beforeRelease).includes(note), false, 'the note is not sent before release');
      assert.equal(Array.isArray(beforeRelease.answers), false, 'no answer sheet is sent before release');

      expect(await teacher.session.post(`/submissions/${attemptId}/finalize`, {}), 201, 'finalize');
      expect(await teacher.session.post(`/submissions/${attemptId}/release`, {}), 201, 'release');

      const released = expect(
        await signedIn.session.get(`/student/attempts/${attemptId}/result`),
        200,
        'released result'
      );
      assert.equal(released.released, true, 'the result is released');
      assert.equal(
        released.result.answers.every((row) => row.feedback === note),
        true,
        'the note is shown with the released sheet'
      );

      const tfRow = released.result.answers.find((row) => row.questionId === built.tf.id);
      assert.ok(Array.isArray(tfRow.statements) && tfRow.statements.length === 3, 'the statements travel with the result');
      assert.deepEqual(
        tfRow.statements.map((row) => row.text),
        built.tfStatements.map((row) => row.text),
        'each statement keeps its own text'
      );
      assert.deepEqual(
        tfRow.statements.map((row) => row.points),
        [5, 5, 5],
        'each statement carries its own mark'
      );
      assert.deepEqual(
        tfRow.statements.map((row) => row.earned),
        [5, 0, 5],
        'each statement carries the mark it earned'
      );
      assert.deepEqual(
        tfRow.statements.map((row) => row.answer),
        [true, true, true],
        'the student answer is shown statement by statement'
      );
      assert.deepEqual(
        tfRow.statements.map((row) => row.isCorrect),
        [true, false, true],
        'each statement carries its own verdict'
      );
      assert.equal(tfRow.earned, 10, 'the question mark is the sum of its statements');
      assert.equal(
        released.result.score,
        released.result.answers.reduce((sum, row) => sum + Number(row.earned), 0),
        'the sheet total is the sum of the released marks'
      );
    });
  } finally {
    const leftover = await H.cleanup(context);
    assert.deepEqual(
      Object.entries(leftover).filter(([key, value]) => key !== 'audit_trigger_enabled' && value !== 0),
      [],
      'the fixture left nothing behind'
    );
    assert.equal(leftover.audit_trigger_enabled, true, 'the append-only guard is back in place');
    await H.closeContext(context);
  }
});
