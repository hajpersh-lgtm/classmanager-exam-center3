'use strict';
/*
 * End-to-end: a teacher adjusts the marks of an answer sheet over the real HTTP
 * API of the running stack, exactly as the grading dialog does.
 *
 * Proved here, against PostgreSQL and the routes the UI calls:
 *
 *  - the automatic mark stays on the row (`autoEarned`) while the teacher's mark
 *    (`earned` / `teacherScore`) becomes the one that counts;
 *  - a grouped true/false question is adjusted statement by statement, and
 *    changing one statement never touches the others;
 *  - only a whole quarter within the row's own mark is accepted — a value
 *    between two quarters, a negative one, one above the mark and a statement id
 *    that is not on the question are all refused;
 *  - the audit entry keeps the history: the previous mark, the new mark, the
 *    teacher and the moment;
 *  - a finalized sheet is closed to both grading routes until it is reopened;
 *  - a save whose audit row cannot be written leaves the mark exactly as it was.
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
 * A published exam with one multiple-choice question and one grouped true/false.
 *
 * 5 + 15 = exactly 20 in whole quarters, the total publishing requires. The
 * grouped question's three statements share its 15 marks equally (5 each), so a
 * statement adjustment is still a readable fraction of the question.
 */
async function buildExam(context, teacher) {
  const mcq = await H.createQuestion(teacher, {
    type: 'mcq',
    text: 'حاصل ۲ + ۲ چند است؟',
    options: ['۳', '۴', '۵', '۶'],
    correct: 1,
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
    title: H.unique('آزمون تصحیح دستی'),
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

test('manual score adjustment — statements, limits and history', async (t) => {
  const context = await H.createContext();
  try {
    const teacher = await H.teacherFixture(context, { email: `${H.unique('manual.teacher')}@xdars.test` });
    const built = await buildExam(context, teacher);
    assert.equal(built.tfStatements.length, 3, 'the grouped question keeps its three statements');

    const klass = await H.createClass(teacher, H.unique('کلاس تصحیح'));
    context.track('classes', klass.id);
    const student = await H.createStudent(context, teacher, { classId: klass.id });
    const assignment = await H.createAssignment(teacher, { examId: built.examId, classId: klass.id });
    context.track('assignments', assignment.id);

    // The student answers the multiple-choice question correctly and gets the
    // second statement of the grouped question wrong.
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
    const mcqIndex = sheet.questions.findIndex((row) => row.type === 'mcq');
    const statementMarks = () => sheet.questions[tfIndex].statements.map((row) => row.earned);

    await t.test('1. the automatic marks are already the row marks, with no teacher action', () => {
      assert.equal(sheet.questions[mcqIndex].earned, 5, 'the automatic multiple-choice mark stands');
      assert.equal(sheet.questions[mcqIndex].teacherScore, null, 'no teacher adjustment is recorded yet');
      assert.deepEqual(statementMarks(), [5, 0, 5], 'each statement carries its own automatic mark');
      assert.equal(sheet.questions[tfIndex].earned, 10, 'the grouped question sums its statements');
      assert.equal(sheet.questions[tfIndex].autoEarned, 10, 'the automatic mark is kept beside the row mark');
      assert.equal(sheet.autoScore, 15, 'the sheet keeps the automatic score on its own');
      assert.equal(sheet.manualScore, 0, 'nothing has been adjusted by hand yet');
      assert.equal(sheet.score, 15, 'the sheet total is the automatic total');
    });

    const grade = (scores) => teacher.session.patch(`/submissions/${attemptId}/grade`, { scores });
    const statement = built.tfStatements[1];

    await t.test('2. a value between two quarters is refused, not rounded', async () => {
      const refused = await grade({ [mcqIndex]: 0.3 });
      assert.equal(refused.status, 422, JSON.stringify(refused.body));
      assert.match(JSON.stringify(refused.body), /۰٫۲۵/, 'the refusal names the quarter rule');
    });

    await t.test('3. a negative mark and one above the row mark are refused', async () => {
      assert.equal((await grade({ [mcqIndex]: -1 })).status, 422, 'a negative mark is refused');
      assert.equal((await grade({ [mcqIndex]: 6 })).status, 422, 'a mark above the question mark is refused');
      assert.equal(
        (await grade({ [tfIndex]: { statements: { [statement.id]: 6 } } })).status,
        422,
        'a statement mark above its own mark is refused'
      );
      assert.equal(
        (await grade({ [tfIndex]: 3 })).status,
        422,
        'one number for a grouped question is refused: it is marked statement by statement'
      );
      assert.equal(
        (await grade({ [mcqIndex]: true })).status,
        422,
        'a boolean is refused instead of being coerced into a mark of 1'
      );
      assert.equal(
        (await grade({ [mcqIndex]: ['1'] })).status,
        422,
        'an array is refused instead of being coerced into a mark of 1'
      );
    });

    await t.test('4. a question index and a statement id that are not on the sheet are refused', async () => {
      const unknownIndex = await grade({ 99: 1 });
      assert.equal(unknownIndex.status, 422, JSON.stringify(unknownIndex.body));
      const foreignStatement = await grade({ [tfIndex]: { statements: { stmt_not_on_this_question: 1 } } });
      assert.equal(foreignStatement.status, 422, JSON.stringify(foreignStatement.body));
      assert.match(JSON.stringify(foreignStatement.body), /گزاره/, 'the refusal names the statement');
      sheet = expect(await teacher.session.get(`/submissions/${attemptId}`), 200, 'read sheet after refusals');
      assert.deepEqual(statementMarks(), [5, 0, 5], 'no refused request changed a statement');
    });

    await t.test('5. the teacher adjusts one statement and one automatic question', async () => {
      const saved = expect(
        await grade({ [mcqIndex]: 1.75, [tfIndex]: { statements: { [statement.id]: 1.5 } } }),
        200,
        'save adjustment'
      );
      sheet = saved;
      assert.deepEqual(statementMarks(), [5, 1.5, 5], 'only the adjusted statement moved');
      assert.equal(sheet.questions[tfIndex].earned, 11.5, 'the grouped mark is recomputed from its statements');
      assert.equal(sheet.questions[tfIndex].autoEarned, 10, 'the automatic mark is still on the row');
      assert.equal(sheet.questions[mcqIndex].earned, 1.75, 'the teacher mark replaces the automatic one');
      assert.equal(sheet.questions[mcqIndex].autoEarned, 5, 'the automatic multiple-choice mark is preserved');
      assert.equal(sheet.autoScore, 15, 'the automatic score is unchanged by the adjustment');
      // The manual part is the net difference the teacher made: −3.25 on the
      // multiple-choice question and +1.5 on the statement, which had earned
      // nothing automatically because the student answered it wrong.
      assert.equal(sheet.manualScore, -1.75, 'the manual part is the difference the teacher made');
      assert.equal(sheet.score, 13.25, 'the total follows the adjusted marks');
    });

    await t.test('6. the audit entry keeps the previous mark, the new one, the teacher and the moment', async () => {
      const rows = await context.db.query(
        `SELECT action, actor_user_id, created_at, metadata
           FROM audit_events
          WHERE workspace_id = $1 AND entity_id = $2 AND action = 'grading.saved'
          ORDER BY created_at DESC LIMIT 1`,
        [teacher.workspaceId, attemptId]
      );
      assert.equal(rows.rows.length, 1, 'the save is audited');
      const event = rows.rows[0];
      assert.equal(event.actor_user_id, teacher.userId, 'the teacher is recorded on the event');
      assert.ok(event.created_at instanceof Date, 'the moment is recorded on the event');
      const changes = event.metadata && event.metadata.changes;
      assert.ok(Array.isArray(changes) && changes.length === 2, 'both adjusted rows are recorded');
      const tfChange = changes.find((row) => row.questionId === built.tf.id);
      const mcqChange = changes.find((row) => row.questionId === built.mcq.id);
      assert.equal(tfChange.previousEarned, 10, 'the grouped previous mark is kept');
      assert.equal(tfChange.earned, 11.5, 'the grouped new mark is kept');
      assert.deepEqual(
        tfChange.statements.map((row) => [row.previousEarned, row.earned]),
        [[0, 1.5]],
        'only the adjusted statement is listed, with its previous mark'
      );
      assert.equal(mcqChange.previousEarned, 5, 'the automatic previous mark is kept');
      assert.equal(mcqChange.earned, 1.75, 'the teacher new mark is kept');
    });

    await t.test('7. the single-question route refuses the same values and records the same history', async () => {
      const route = (questionId, body) =>
        teacher.session.patch(`/submissions/${attemptId}/questions/${questionId}/score`, body);
      assert.equal((await route(built.mcq.id, { score: 0.3 })).status, 422, 'a between-quarters value is refused');
      assert.equal((await route(built.mcq.id, { score: 6 })).status, 422, 'a value above the mark is refused');
      assert.equal(
        (await route(built.tf.id, { statements: { stmt_not_on_this_question: 1 } })).status,
        422,
        'an unknown statement id is refused'
      );
      assert.equal(
        (await route(built.tf.id, { score: 3 })).status,
        422,
        'a single number for a grouped question is refused here too'
      );
      const saved = expect(await route(built.mcq.id, { score: 2 }), 200, 'adjust one question');
      sheet = saved;
      assert.equal(sheet.questions[mcqIndex].earned, 2, 'the row takes the adjusted mark');
      const rows = await context.db.query(
        `SELECT actor_user_id, metadata
           FROM audit_events
          WHERE workspace_id = $1 AND entity_id = $2 AND action = 'grading.question_adjusted'
          ORDER BY created_at DESC LIMIT 1`,
        [teacher.workspaceId, attemptId]
      );
      const event = rows.rows[0];
      assert.equal(event.actor_user_id, teacher.userId, 'the teacher is recorded on the single adjustment');
      assert.equal(event.metadata.previousEarned, 1.75, 'the previous mark is recorded');
      assert.equal(event.metadata.earned, 2, 'the new mark is recorded');
    });

    await t.test('8. two simultaneous adjustments of the same question leave one consistent mark and both audit rows', async () => {
      const route = (questionId, body) =>
        teacher.session.patch(`/submissions/${attemptId}/questions/${questionId}/score`, body);
      // Both requests read the same sheet and write the same row. Without the
      // record's own row lock the second save would start from the sheet the
      // first one read, overwriting its mark, and one audit row would describe a
      // mark that never existed.
      const auditCount = async () => {
        const rows = await context.db.query(
          `SELECT metadata
             FROM audit_events
            WHERE workspace_id = $1 AND entity_id = $2 AND action = 'grading.question_adjusted'
              AND metadata->>'questionId' = $3
            ORDER BY created_at ASC`,
          [teacher.workspaceId, attemptId, built.mcq.id]
        );
        return rows.rows.map((row) => row.metadata);
      };
      const before = (await auditCount()).length;
      const [first, second] = await Promise.all([
        route(built.mcq.id, { score: 1.5 }),
        route(built.mcq.id, { score: 1.75 })
      ]);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(second.status, 200, JSON.stringify(second.body));

      sheet = expect(await teacher.session.get(`/submissions/${attemptId}`), 200, 'read sheet after the race');
      const finalMark = sheet.questions[mcqIndex].earned;
      assert.ok([1.5, 1.75].includes(finalMark), 'the sheet keeps one of the two marks, not a mix');
      assert.ok(sheet.score <= sheet.total, 'the total never passes the ceiling');

      const events = await auditCount();
      assert.equal(events.length, before + 2, 'both saves are audited');
      const forMcq = events.slice(-2);
      const last = forMcq.find((row) => row.earned === finalMark);
      const other = forMcq.find((row) => row !== last);
      assert.ok(last && other, 'the final mark is one of the two audited marks');
      assert.equal(last.previousEarned, other.earned, 'the two saves are a chain, not two branches of the same read');
      assert.equal(sheet.questions[mcqIndex].teacherScore, finalMark, 'the stored teacher mark is the audited one');
    });

    await t.test('9. two simultaneous statement adjustments both survive', async () => {
      const route = (body) => teacher.session.patch(`/submissions/${attemptId}/questions/${built.tf.id}/score`, body);
      // Two different statements of the same grouped question, written at the
      // same moment: each save must see the other's statement, not the sheet the
      // other request read.
      const [first, second] = await Promise.all([
        route({ statements: { [built.tfStatements[0].id]: 1.5 } }),
        route({ statements: { [built.tfStatements[2].id]: 0.5 } })
      ]);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(second.status, 200, JSON.stringify(second.body));

      sheet = expect(await teacher.session.get(`/submissions/${attemptId}`), 200, 'read sheet after the statement race');
      assert.deepEqual(
        sheet.questions[tfIndex].statements.map((row) => row.earned),
        [1.5, 1.5, 0.5],
        'neither statement adjustment overwrote the other'
      );
      assert.equal(sheet.questions[tfIndex].earned, 3.5, 'the grouped mark sums both adjustments');
      assert.ok(sheet.score <= sheet.total, 'the total stays within the exam ceiling');

      const rows = await context.db.query(
        `SELECT metadata
           FROM audit_events
          WHERE workspace_id = $1 AND entity_id = $2 AND action = 'grading.question_adjusted'
            AND metadata->>'questionId' = $3`,
        [teacher.workspaceId, attemptId, built.tf.id]
      );
      assert.equal(rows.rows.length, 2, 'both statement saves are audited');
      const changed = rows.rows.map((row) => row.metadata.statements.map((statement) => statement.id)).flat();
      assert.deepEqual(
        changed.sort(),
        [built.tfStatements[0].id, built.tfStatements[2].id].sort(),
        'each audit row names the statement it changed'
      );
    });

    await t.test('10. a save whose audit row cannot be written leaves the mark untouched', async () => {
      sheet = expect(await teacher.session.get(`/submissions/${attemptId}`), 200, 'read sheet before the failure');
      const before = sheet.questions[mcqIndex].earned;
      const attempted = before === 1.5 ? 1.75 : 1.5;
      const auditRows = async () => {
        const rows = await context.db.query(
          `SELECT count(*)::int AS n FROM audit_events WHERE workspace_id = $1 AND entity_id = $2`,
          [teacher.workspaceId, attemptId]
        );
        return rows.rows[0].n;
      };
      const audited = await auditRows();

      // The trail is part of the same transaction as the mark, so a trail that
      // cannot be written must take the mark down with it. The trigger fails the
      // audit insert for THIS answer sheet only, so suites running beside this
      // one keep writing their own events.
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      assert.ok(uuid.test(attemptId), 'the attempt id is a uuid');
      await context.db.query(
        "CREATE OR REPLACE FUNCTION test_audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit store unavailable'; END $$"
      );
      await context.db.query(
        `CREATE TRIGGER test_audit_fail BEFORE INSERT ON audit_events FOR EACH ROW
           WHEN (NEW.entity_id = '${attemptId}')
           EXECUTE FUNCTION test_audit_fail()`
      );
      try {
        const failed = await teacher.session.patch(`/submissions/${attemptId}/questions/${built.mcq.id}/score`, {
          score: attempted
        });
        assert.ok(failed.status >= 500, `the save fails when its audit row cannot be written (got ${failed.status})`);
      } finally {
        await context.db.query('DROP TRIGGER IF EXISTS test_audit_fail ON audit_events');
        await context.db.query('DROP FUNCTION IF EXISTS test_audit_fail()');
      }

      sheet = expect(await teacher.session.get(`/submissions/${attemptId}`), 200, 'read sheet after the failure');
      assert.equal(sheet.questions[mcqIndex].earned, before, 'the refused save left the stored mark as it was');
      assert.equal(await auditRows(), audited, 'the refused save left no audit row behind');
    });

    let lockedMark = null;
    await t.test('11. a finalized sheet refuses both grading routes until it is reopened', async () => {
      expect(await teacher.session.post(`/submissions/${attemptId}/finalize`, {}), 201, 'finalize the sheet');
      sheet = expect(await teacher.session.get(`/submissions/${attemptId}`), 200, 'read the finalized sheet');
      assert.equal(sheet.gradingStatus, 'finalized', 'the sheet is finalized');
      lockedMark = sheet.questions[mcqIndex].earned;

      const batch = await teacher.session.patch(`/submissions/${attemptId}/grade`, { scores: { [mcqIndex]: 2 } });
      assert.equal(batch.status, 409, 'the whole-sheet route refuses a finalized sheet');
      const single = await teacher.session.patch(`/submissions/${attemptId}/questions/${built.mcq.id}/score`, {
        score: 2
      });
      assert.equal(single.status, 409, 'the single-question route refuses a finalized sheet');

      sheet = expect(await teacher.session.get(`/submissions/${attemptId}`), 200, 'read after the refusals');
      assert.equal(sheet.questions[mcqIndex].earned, lockedMark, 'a refused save did not move the locked mark');
      assert.equal(sheet.gradingStatus, 'finalized', 'a refused save did not reopen the sheet');

      const reopened = expect(await teacher.session.post(`/submissions/${attemptId}/reopen`, {}), 201, 'reopen');
      assert.equal(reopened.gradingStatus, 'graded', 'the reopened sheet is editable again');
      const saved = expect(
        await teacher.session.patch(`/submissions/${attemptId}/questions/${built.mcq.id}/score`, { score: 2 }),
        200,
        'adjust after reopen'
      );
      assert.equal(saved.questions[mcqIndex].earned, 2, 'the adjustment is accepted once the sheet is reopened');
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
