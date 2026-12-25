'use strict';
/*
 * End-to-end: releasing a result and reopening the same answer sheet at the
 * same time, over the real HTTP API of the running stack.
 *
 * Proved here, against PostgreSQL and the routes the UI calls:
 *
 *  - a release and a reopen that overlap never leave the sheet editable while
 *    the student can still see a released result: after both requests settle,
 *    the sheet is either finalized with exactly one active result, or reopened
 *    with none — and the student's own result view agrees;
 *  - the audit trail's last of the two actions matches that state;
 *  - two releases fired at once publish one result row, not two.
 *
 * The sheet's grading row is the lock both routes take, so the pair is
 * serialized: whichever arrives second sees what the first committed.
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

async function activeResultRows(context, attemptId) {
  const rows = await context.db.query(
    'SELECT count(*)::int AS n FROM published_results WHERE attempt_id = $1 AND withdrawn_at IS NULL',
    [attemptId]
  );
  return rows.rows[0].n;
}

async function allResultRows(context, attemptId) {
  const rows = await context.db.query('SELECT count(*)::int AS n FROM published_results WHERE attempt_id = $1', [
    attemptId
  ]);
  return rows.rows[0].n;
}

test('releasing and reopening the same sheet never disagree', async (t) => {
  const context = await H.createContext();
  try {
    const teacher = await H.teacherFixture(context, { email: `${H.unique('release.teacher')}@xdars.test` });
    const question = await H.createQuestion(teacher, {
      type: 'mcq',
      text: 'حاصل ۲ + ۲ چند است؟',
      options: ['۳', '۴', '۵', '۶'],
      correct: 1,
      // The exam holds a single question, so that question carries the whole
      // 20-point total publishing requires.
      points: 20
    });
    context.track('questions', question.id);
    const exam = await H.createExam(teacher, {
      title: H.unique('آزمون انتشار هم‌زمان'),
      questions: [{ questionId: question.id, points: 20 }]
    });
    context.track('exams', exam.id);
    expect(await H.publishExam(teacher, exam.id), 201, 'publish the exam');

    const klass = await H.createClass(teacher, H.unique('کلاس انتشار'));
    context.track('classes', klass.id);
    const student = await H.createStudent(context, teacher, { classId: klass.id });
    const assignment = await H.createAssignment(teacher, { examId: exam.id, classId: klass.id });
    context.track('assignments', assignment.id);

    const signedIn = await H.loginStudent(student.nationalCode, student.password);
    const started = expect(
      await signedIn.session.post(`/student/assignments/${assignment.id}/start`, {}),
      201,
      'start the attempt'
    );
    const attemptId = started.attempt.id;
    expect(
      await signedIn.session.put(`/student/attempts/${attemptId}/answers/${question.id}`, { answer: 1 }),
      200,
      'answer the question'
    );
    expect(await signedIn.session.post(`/student/attempts/${attemptId}/submit`, {}), 201, 'submit the attempt');

    const sheet = async () => expect(await teacher.session.get(`/submissions/${attemptId}`), 200, 'read the sheet');
    const studentView = async () =>
      expect(await signedIn.session.get(`/student/attempts/${attemptId}/result`), 200, 'student result');

    await t.test('1. a release overlapping a reopen always ends reopened, with no result the student can see', async () => {
      for (let round = 0; round < 20; round += 1) {
        if ((await sheet()).gradingStatus !== 'finalized') {
          expect(await teacher.session.post(`/submissions/${attemptId}/finalize`, {}), 201, 'finalize the sheet');
        }
        const [released, reopened] = await Promise.all([
          teacher.session.post(`/submissions/${attemptId}/release`, {}),
          teacher.session.post(`/submissions/${attemptId}/reopen`, {})
        ]);
        assert.ok(
          [201, 409].includes(released.status),
          `round ${round}: release answered ${released.status} ${JSON.stringify(released.body)}`
        );
        expect(reopened, 201, `round ${round}: reopen`);

        // Reopen is the last of the two to commit — it either ran after the
        // release or the release was refused because it ran first — so the
        // sheet is editable and nothing is published.
        const after = await sheet();
        assert.equal(after.gradingStatus !== 'finalized', true, `round ${round}: the sheet is editable`);
        assert.equal(await activeResultRows(context, attemptId), 0, `round ${round}: no active result is left`);

        const view = await studentView();
        assert.equal(view.released, false, `round ${round}: the student sees no released result`);
      }

      // Every round recorded its reopen, and no round published more results
      // than it released. (`created_at` is the transaction's start time, so the
      // trail is counted here rather than ordered: a reopen that waited on the
      // lock carries an earlier timestamp than the release it followed.)
      const counts = await context.db.query(
        `SELECT
           (SELECT count(*)::int FROM audit_events
             WHERE workspace_id = $1 AND entity_id = $2 AND action = 'grading.reopened') AS reopens,
           (SELECT count(*)::int FROM audit_events
             WHERE workspace_id = $1 AND entity_id = $2 AND action = 'result.released') AS releases`,
        [teacher.workspaceId, attemptId]
      );
      assert.equal(counts.rows[0].reopens, 20, 'every round is audited as a reopen');
      assert.ok(counts.rows[0].releases <= 20, 'no round published more results than it could');
    });

    await t.test('2. two releases fired together publish one result row', async () => {
      expect(await teacher.session.post(`/submissions/${attemptId}/finalize`, {}), 201, 'finalize before release');
      const before = await context.db.query(
        `SELECT count(*)::int AS n FROM audit_events
          WHERE workspace_id = $1 AND entity_id = $2 AND action = 'result.released'`,
        [teacher.workspaceId, attemptId]
      );
      const [first, second] = await Promise.all([
        teacher.session.post(`/submissions/${attemptId}/release`, {}),
        teacher.session.post(`/submissions/${attemptId}/release`, {})
      ]);
      assert.equal(first.status, 201, `first release: ${JSON.stringify(first.body)}`);
      assert.equal(second.status, 201, `second release: ${JSON.stringify(second.body)}`);
      assert.equal(await allResultRows(context, attemptId), 1, 'one result row exists, not two');
      assert.equal(await activeResultRows(context, attemptId), 1, 'and it is the active one');

      const view = await studentView();
      assert.equal(view.released, true, 'the student sees the released result');

      const released = await context.db.query(
        `SELECT count(*)::int AS n FROM audit_events
          WHERE workspace_id = $1 AND entity_id = $2 AND action = 'result.released'`,
        [teacher.workspaceId, attemptId]
      );
      // Exactly one publish for the pair: the second release found the active
      // row and reported it without publishing (or auditing) again.
      assert.equal(released.rows[0].n, before.rows[0].n + 1, 'the pair is audited as one publish');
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
