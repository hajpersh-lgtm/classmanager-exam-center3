'use strict';
/*
 * End-to-end: a teacher permanently deletes one exam assignment together with
 * every result of that class, over the real HTTP API of the running stack.
 *
 * The scope of the delete is the assignment, never the exam: the published
 * exam, the question bank and the same exam's other assignments must survive,
 * and another student's results in another exam must not move.
 *
 * The fixtures come from the application's own routes. The one SQL statement
 * this suite writes is a temporary trigger that makes the audit insert fail, so
 * "a failure in the middle rolls everything back" is proved against the real
 * transaction instead of being asserted from the source. It is scoped to the
 * `assignment.purged` action and dropped in a finally block.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');

const H = require('./helpers');

// The lock-holder connection is the backend's own `pg` dependency, exactly as
// tests/e2e/helpers.js loads it.
const backendRequire = createRequire(path.join(__dirname, '..', '..', 'backend', 'package.json'));
const { Client } = backendRequire('pg');

function expect(response, status, label) {
  assert.equal(
    response.status,
    status,
    `${label}: expected ${status}, got ${response.status} ${JSON.stringify(response.body)}`
  );
  return response.body;
}

async function count(context, sql, args) {
  const result = await context.db.query(sql, args);
  return Number(result.rows[0].n);
}

function databaseUrl() {
  const url = String(process.env.E2E_DATABASE_URL || process.env.DATABASE_URL || '').trim();
  if (!url) throw new Error('No database URL for the lock-holder connection.');
  return url;
}

async function createAssignmentInWorkspace(session, workspaceId, examId, classId) {
  const response = await session.post(`/workspaces/${workspaceId}/assignments`, { examId, classId });
  if (response.status !== 201) {
    throw new Error(`assignment creation failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

async function activeMembership(session, workspaceId, userId) {
  const list = expect(await session.get(`/workspaces/${workspaceId}/members`), 200, 'read members');
  const rows = Array.isArray(list) ? list : list.items;
  const row = rows.find((member) => member.userId === userId && member.status === 'active');
  assert.ok(row, 'the member must be active before the purge starts');
  return row;
}

async function waitForBlockedPurge(context, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await context.db.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query ILIKE '%exam_assignments%'`
    );
    if (Number(result.rows[0].n) > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/**
 * Holds the assignment row lock while the purge is in flight, so the purge has
 * already passed its first manager check and is waiting inside its transaction.
 * `change` runs (and commits on its own connection) before the lock is
 * released, so the transaction's own revalidation must see the new state.
 */
async function purgeAcrossMembershipChange(context, assignmentId, purge, change) {
  const locker = new Client({ connectionString: databaseUrl() });
  await locker.connect();
  try {
    await locker.query('BEGIN');
    const locked = await locker.query('SELECT id FROM exam_assignments WHERE id = $1 FOR UPDATE', [assignmentId]);
    assert.equal(locked.rowCount, 1, 'the lock-holder must lock the assignment row');
    const pending = purge();
    const blocked = await waitForBlockedPurge(context);
    if (!blocked) {
      await locker.query('ROLLBACK');
      await pending;
      throw new Error('the purge never blocked on the assignment row lock');
    }
    await change();
    await locker.query('ROLLBACK');
    return await pending;
  } finally {
    await locker.end();
  }
}

/** Starts an attempt, answers the given questions and submits it. */
async function takeExam(session, assignmentId, answers) {
  const started = expect(await session.post(`/student/assignments/${assignmentId}/start`, {}), 201, 'start attempt');
  const attemptId = started.attempt.id;
  for (const [questionId, value] of Object.entries(answers)) {
    expect(
      await session.put(`/student/attempts/${attemptId}/answers/${questionId}`, { answer: value }),
      200,
      'save answer'
    );
  }
  expect(await session.post(`/student/attempts/${attemptId}/submit`, {}), 201, 'submit attempt');
  return attemptId;
}

test('permanent assignment deletion — over the running API', async (t) => {
  const context = await H.createContext();
  let cleaned = null;
  t.after(async () => {
    if (!cleaned) await H.cleanup(context);
    await H.closeContext(context);
  });

  const teacher = await H.teacherFixture(context, { name: 'E2E Purge Owner' });
  const stranger = await H.teacherFixture(context, { name: 'E2E Purge Stranger' });
  // A second `teacher` in the *same* workspace: the manager gate lets them in,
  // so only the ownership check can refuse them.
  const colleague = await H.teacherFixture(context, { name: 'E2E Purge Colleague' });

  const classroom = await H.createClass(teacher, 'کلاس حذف');
  const siblingClass = await H.createClass(teacher, 'کلاس هم‌آزمون');
  const emptyClass = await H.createClass(teacher, 'کلاس بدون دانش‌آموز');
  for (const klass of [classroom, siblingClass, emptyClass]) context.track('classes', klass.id);

  const exam = await H.publishedExamWithQuestions(context, teacher, { title: 'آزمون حذف دائمی' });
  const otherExam = await H.publishedExamWithQuestions(context, teacher, { title: 'آزمون دیگر' });

  const first = await H.createStudent(context, teacher, { fullName: 'دانش‌آموز یک', classId: classroom.id });
  const second = await H.createStudent(context, teacher, { fullName: 'دانش‌آموز دو', classId: classroom.id });
  const sibling = await H.createStudent(context, teacher, { fullName: 'دانش‌آموز کلاس دیگر', classId: siblingClass.id });

  const target = await H.createAssignment(teacher, { examId: exam.examId, classId: classroom.id });
  const siblingAssignment = await H.createAssignment(teacher, { examId: exam.examId, classId: siblingClass.id });
  const otherExamAssignment = await H.createAssignment(teacher, { examId: otherExam.examId, classId: classroom.id });
  for (const row of [target, siblingAssignment, otherExamAssignment]) context.track('assignments', row.id);

  const firstSession = (await H.loginStudent(first.nationalCode, first.password)).session;
  const secondSession = (await H.loginStudent(second.nationalCode, second.password)).session;
  const siblingSession = (await H.loginStudent(sibling.nationalCode, sibling.password)).session;

  // Two participants in the target assignment with different results, and one
  // participant in each of the two assignments that must survive.
  const firstAttempt = await takeExam(firstSession, target.id, {
    [exam.mcq.id]: 1,
    [exam.essay.id]: 'قانون اول نیوتن'
  });
  const secondAttempt = await takeExam(secondSession, target.id, {
    [exam.mcq.id]: 0,
    [exam.essay.id]: 'پاسخ نادرست'
  });
  const siblingAttempt = await takeExam(siblingSession, siblingAssignment.id, {
    [exam.mcq.id]: 1,
    [exam.essay.id]: 'قانون دوم نیوتن'
  });
  const otherExamAttempt = await takeExam(firstSession, otherExamAssignment.id, {
    [otherExam.mcq.id]: 1,
    [otherExam.essay.id]: 'پاسخ آزمون دیگر'
  });

  // A published result on the first sheet, so the purge must remove a
  // `published_results` row too and not only attempts and answers.
  const sheet = expect(await teacher.session.get(`/submissions/${firstAttempt}`), 200, 'read answer sheet');
  const manualIndex = (sheet.questions || []).findIndex((row) => row.requiresManual);
  assert.ok(manualIndex >= 0, 'the fixture exam must carry one manually graded question');
  expect(
    await teacher.session.patch(`/submissions/${firstAttempt}/grade`, { scores: { [manualIndex]: 3 } }),
    200,
    'grade the manual question'
  );
  expect(await teacher.session.post(`/submissions/${firstAttempt}/finalize`, {}), 201, 'finalize the sheet');
  expect(await teacher.session.post(`/submissions/${firstAttempt}/release`, {}), 201, 'release the result');
  assert.equal(
    await count(context, 'SELECT count(*)::int AS n FROM published_results WHERE attempt_id = $1', [firstAttempt]),
    1,
    'the released result must exist before the purge'
  );

  // ------------------------------------------------------------------------
  // 1. No participant at all — the explicit confirmation is the only gate
  // ------------------------------------------------------------------------
  await t.test('1. an assignment nobody took is deleted with its record only', async () => {
    const empty = await H.createAssignment(teacher, { examId: exam.examId, classId: emptyClass.id });
    context.track('assignments', empty.id);
    const body = expect(await teacher.session.del(`/assignments/${empty.id}/permanent`), 200, 'purge empty assignment');
    assert.equal(body.deleted, true);
    assert.equal(body.attempts, 0);
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_assignments WHERE id = $1', [empty.id]),
      0,
      'the assignment row is gone'
    );
  });

  // ------------------------------------------------------------------------
  // 5. and 6. Ownership: another teacher and a student are refused
  // ------------------------------------------------------------------------
  await t.test('5. a teacher of another workspace cannot delete the assignment', async () => {
    const refused = await stranger.session.del(`/assignments/${target.id}/permanent`);
    assert.equal(refused.status, 403, `stranger: got ${refused.status} ${JSON.stringify(refused.body)}`);
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_assignments WHERE id = $1', [target.id]),
      1,
      'a refused delete must leave the assignment in place'
    );
  });

  await t.test('6. a student cannot delete an assignment', async () => {
    const refused = await firstSession.del(`/assignments/${target.id}/permanent`);
    assert.equal(refused.status, 403, `student: got ${refused.status} ${JSON.stringify(refused.body)}`);
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_attempts WHERE assignment_id = $1', [target.id]),
      2,
      'a refused delete must leave both attempts in place'
    );
  });

  await t.test('6b. a teacher in the same workspace cannot delete a colleague’s assignment', async () => {
    const invited = await teacher.session.post(`/workspaces/${teacher.workspaceId}/members`, {
      email: colleague.email,
      role: 'teacher'
    });
    assert.equal(invited.status, 201, `invite colleague: got ${invited.status} ${JSON.stringify(invited.body)}`);
    assert.equal(invited.body.role, 'teacher');

    // The colleague really is a manager of this workspace: the list opens for
    // them, so the refusal below comes from ownership and not from the tenant
    // gate.
    assert.equal(
      (await colleague.session.get(`/workspaces/${teacher.workspaceId}/assignments`)).status,
      200,
      'the colleague can read the workspace assignment list'
    );

    const refused = await colleague.session.del(`/assignments/${target.id}/permanent`);
    assert.equal(refused.status, 403, `colleague: got ${refused.status} ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body?.error?.code, 'FORBIDDEN', 'the refusal is an authorization error');

    // Nothing moved: the assignment, both attempts, their answers and the
    // released result are all still there.
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_assignments WHERE id = $1', [target.id]),
      1,
      'a refused delete must leave the assignment in place'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_attempts WHERE assignment_id = $1', [target.id]),
      2,
      'a refused delete must leave both attempts in place'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_answers WHERE attempt_id = ANY($1::uuid[])', [
        [firstAttempt, secondAttempt]
      ]),
      4,
      'a refused delete must leave every answer in place'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM published_results WHERE attempt_id = $1', [firstAttempt]),
      1,
      'a refused delete must leave the released result in place'
    );
  });

  // ------------------------------------------------------------------------
  // 6c. and 6d. The manager gate is re-read inside the purge transaction
  // ------------------------------------------------------------------------
  await t.test('6c. a membership removed after the first check refuses the purge inside the transaction', async () => {
    // The colleague is a teacher of this workspace and creates the assignment,
    // so the initial manager check and the ownership rule both pass.
    const owned = await createAssignmentInWorkspace(
      colleague.session,
      teacher.workspaceId,
      otherExam.examId,
      classroom.id
    );
    context.track('assignments', owned.id);
    const attemptId = await takeExam(firstSession, owned.id, {
      [otherExam.mcq.id]: 1,
      [otherExam.essay.id]: 'پاسخ برای آزمون لغو عضویت'
    });
    const membership = await activeMembership(teacher.session, teacher.workspaceId, colleague.userId);

    const refused = await purgeAcrossMembershipChange(
      context,
      owned.id,
      () => colleague.session.del(`/assignments/${owned.id}/permanent`),
      async () => {
        const removed = await teacher.session.del(
          `/workspaces/${teacher.workspaceId}/members/${membership.id}`
        );
        assert.equal(removed.status, 200, `remove membership: ${removed.status} ${JSON.stringify(removed.body)}`);
      }
    );

    assert.equal(refused.status, 403, `revoked: got ${refused.status} ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body?.error?.code, 'FORBIDDEN', 'the refusal is an authorization error');
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_assignments WHERE id = $1', [owned.id]),
      1,
      'a refused delete must leave the assignment in place'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_attempts WHERE assignment_id = $1', [owned.id]),
      1,
      'a refused delete must leave the attempt in place'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_answers WHERE attempt_id = $1', [attemptId]),
      2,
      'a refused delete must leave both answers in place'
    );

    // Restore the colleague as a teacher of this workspace for the next case.
    const restored = await teacher.session.post(`/workspaces/${teacher.workspaceId}/members`, {
      email: colleague.email,
      role: 'teacher'
    });
    assert.equal(restored.status, 201, `restore colleague: ${restored.status} ${JSON.stringify(restored.body)}`);
  });

  await t.test('6d. a role lowered to assistant after the first check refuses the purge inside the transaction', async () => {
    const owned = await createAssignmentInWorkspace(
      colleague.session,
      teacher.workspaceId,
      otherExam.examId,
      classroom.id
    );
    context.track('assignments', owned.id);
    const attemptId = await takeExam(firstSession, owned.id, {
      [otherExam.mcq.id]: 0,
      [otherExam.essay.id]: 'پاسخ برای آزمون تغییر نقش'
    });
    const membership = await activeMembership(teacher.session, teacher.workspaceId, colleague.userId);

    const refused = await purgeAcrossMembershipChange(
      context,
      owned.id,
      () => colleague.session.del(`/assignments/${owned.id}/permanent`),
      async () => {
        const removed = await teacher.session.del(
          `/workspaces/${teacher.workspaceId}/members/${membership.id}`
        );
        assert.equal(removed.status, 200, `remove membership: ${removed.status} ${JSON.stringify(removed.body)}`);
        const invited = await teacher.session.post(`/workspaces/${teacher.workspaceId}/members`, {
          email: colleague.email,
          role: 'assistant'
        });
        assert.equal(invited.status, 201, `invite as assistant: ${invited.status} ${JSON.stringify(invited.body)}`);
        assert.equal(invited.body.role, 'assistant');
      }
    );

    assert.equal(refused.status, 403, `assistant: got ${refused.status} ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body?.error?.code, 'FORBIDDEN', 'the refusal is an authorization error');
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_assignments WHERE id = $1', [owned.id]),
      1,
      'a refused delete must leave the assignment in place'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_attempts WHERE assignment_id = $1', [owned.id]),
      1,
      'a refused delete must leave the attempt in place'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_answers WHERE attempt_id = $1', [attemptId]),
      2,
      'a refused delete must leave both answers in place'
    );

    // Restore the colleague as a teacher of this workspace.
    const assistant = await activeMembership(teacher.session, teacher.workspaceId, colleague.userId);
    const removed = await teacher.session.del(`/workspaces/${teacher.workspaceId}/members/${assistant.id}`);
    assert.equal(removed.status, 200);
    const restored = await teacher.session.post(`/workspaces/${teacher.workspaceId}/members`, {
      email: colleague.email,
      role: 'teacher'
    });
    assert.equal(restored.status, 201, `restore colleague: ${restored.status} ${JSON.stringify(restored.body)}`);
  });

  // ------------------------------------------------------------------------
  // 6e. The workspace owner and the platform administrator keep the access
  // the current policy gives them
  // ------------------------------------------------------------------------
  await t.test('6e. the workspace owner and the platform administrator keep their current access', async () => {
    // The workspace owner created this assignment, so the purge succeeds.
    const ownerOwned = await H.createAssignment(teacher, { examId: otherExam.examId, classId: classroom.id });
    context.track('assignments', ownerOwned.id);
    const ownerPurged = expect(
      await teacher.session.del(`/assignments/${ownerOwned.id}/permanent`),
      200,
      'workspace owner purge'
    );
    assert.equal(ownerPurged.deleted, true);

    // A platform administrator is exempt from the ownership rule, as before,
    // and still passes the workspace gate through an active membership.
    const admin = await H.teacherFixture(context, { name: 'E2E Purge Platform Admin' });
    await context.db.query('UPDATE users SET is_platform_admin = true WHERE id = $1', [admin.userId]);
    try {
      const invited = await teacher.session.post(`/workspaces/${teacher.workspaceId}/members`, {
        email: admin.email,
        role: 'teacher'
      });
      assert.equal(invited.status, 201, `invite platform admin: ${invited.status} ${JSON.stringify(invited.body)}`);
      const colleagueOwned = await H.createAssignment(teacher, { examId: otherExam.examId, classId: classroom.id });
      context.track('assignments', colleagueOwned.id);
      const adminPurged = expect(
        await admin.session.del(`/assignments/${colleagueOwned.id}/permanent`),
        200,
        'platform admin purge'
      );
      assert.equal(adminPurged.deleted, true);
    } finally {
      await context.db.query('UPDATE users SET is_platform_admin = false WHERE id = $1', [admin.userId]);
    }
  });

  // ------------------------------------------------------------------------
  // 11. A failure inside the transaction rolls the whole purge back
  // ------------------------------------------------------------------------
  await t.test('11. a failure mid-operation leaves nothing half-deleted', async () => {
    const rollbackAssignment = await H.createAssignment(teacher, { examId: exam.examId, classId: classroom.id });
    context.track('assignments', rollbackAssignment.id);
    const rollbackAttempt = await takeExam(secondSession, rollbackAssignment.id, {
      [exam.mcq.id]: 1,
      [exam.essay.id]: 'پاسخ برای آزمون بازگشتی'
    });

    await context.db.query(`
      CREATE OR REPLACE FUNCTION e2e_block_purge_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'assignment.purged' THEN
          RAISE EXCEPTION 'e2e: blocked purge audit' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql`);
    await context.db.query(
      `CREATE TRIGGER e2e_block_purge_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION e2e_block_purge_audit()`
    );
    try {
      const failed = await teacher.session.del(`/assignments/${rollbackAssignment.id}/permanent`);
      assert.equal(failed.status, 409, `blocked purge: got ${failed.status} ${JSON.stringify(failed.body)}`);
      assert.match(String(failed.body?.error?.message || ''), /محدودیت پایگاه داده/, 'the client sees a generic message');
      assert.equal(
        JSON.stringify(failed.body || {}).includes('e2e: blocked'),
        false,
        'no internal detail may leak to the teacher'
      );
      assert.equal(
        await count(context, 'SELECT count(*)::int AS n FROM exam_assignments WHERE id = $1', [rollbackAssignment.id]),
        1,
        'the assignment is still there after the rollback'
      );
      assert.equal(
        await count(context, 'SELECT count(*)::int AS n FROM exam_attempts WHERE assignment_id = $1', [
          rollbackAssignment.id
        ]),
        1,
        'the attempt is still there after the rollback'
      );
      assert.equal(
        await count(
          context,
          'SELECT count(*)::int AS n FROM exam_answers WHERE attempt_id = $1',
          [rollbackAttempt]
        ),
        2,
        'both answers are still there after the rollback'
      );
      assert.equal(
        await count(context, 'SELECT count(*)::int AS n FROM grading_records WHERE attempt_id = $1', [rollbackAttempt]),
        1,
        'the grading record is still there after the rollback'
      );
    } finally {
      await context.db.query('DROP TRIGGER IF EXISTS e2e_block_purge_audit ON audit_events');
      await context.db.query('DROP FUNCTION IF EXISTS e2e_block_purge_audit()');
    }

    // With the block removed the same request succeeds, so the rollback left a
    // usable assignment behind rather than a wedged one.
    expect(
      await teacher.session.del(`/assignments/${rollbackAssignment.id}/permanent`),
      200,
      'purge after the rollback'
    );
  });

  // ------------------------------------------------------------------------
  // 2. and 3. and 7–10, 13. The real purge of an assignment with results
  // ------------------------------------------------------------------------
  const purgeBody = expect(await teacher.session.del(`/assignments/${target.id}/permanent`), 200, 'purge the assignment');

  await t.test('2 and 3. the assignment, its attempts, answers, grades and results are gone', async () => {
    assert.equal(purgeBody.deleted, true);
    assert.equal(purgeBody.attempts, 2, 'both participants are counted');
    assert.ok(purgeBody.answers >= 4, `expected at least four answers, got ${purgeBody.answers}`);
    assert.equal(purgeBody.gradings, 2);
    assert.equal(purgeBody.results, 1);

    const attemptIds = [firstAttempt, secondAttempt];
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_assignments WHERE id = $1', [target.id]),
      0,
      'the assignment row is gone'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_attempts WHERE assignment_id = $1', [target.id]),
      0,
      'no attempt of the assignment is left'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_answers WHERE attempt_id = ANY($1::uuid[])', [attemptIds]),
      0,
      'no answer is left'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM grading_records WHERE attempt_id = ANY($1::uuid[])', [
        attemptIds
      ]),
      0,
      'no grading record is left'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM published_results WHERE attempt_id = ANY($1::uuid[])', [
        attemptIds
      ]),
      0,
      'no published result is left'
    );
  });

  await t.test('7 and 8. the exam and its questions survive', async () => {
    expect(await teacher.session.get(`/exams/${exam.examId}`), 200, 'the exam still exists');
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM questions WHERE id = ANY($1::uuid[])', [
        [exam.mcq.id, exam.essay.id]
      ]),
      2,
      'both questions are still in the bank'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_questions WHERE exam_id = $1', [exam.examId]),
      2,
      'the exam still holds its questions'
    );
  });

  await t.test('9. the same exam assigned to another class keeps its assignment and results', async () => {
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_assignments WHERE id = $1', [siblingAssignment.id]),
      1,
      'the other assignment of the same exam is untouched'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_attempts WHERE assignment_id = $1', [
        siblingAssignment.id
      ]),
      1,
      'the other class still has its attempt'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_answers WHERE attempt_id = $1', [siblingAttempt]),
      2,
      'the other class still has its answers'
    );
  });

  await t.test('10. the same student’s results in another exam survive', async () => {
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_attempts WHERE id = $1', [otherExamAttempt]),
      1,
      'the attempt in the other exam is untouched'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM exam_answers WHERE attempt_id = $1', [otherExamAttempt]),
      2,
      'the answers in the other exam are untouched'
    );
    assert.equal(
      await count(context, 'SELECT count(*)::int AS n FROM grading_records WHERE attempt_id = $1', [otherExamAttempt]),
      1,
      'the grading record in the other exam is untouched'
    );
  });

  await t.test('13. the deleted assignment and its results left every ordinary list', async () => {
    const list = expect(await teacher.session.get(`/workspaces/${teacher.workspaceId}/assignments`), 200, 'assignment list');
    const rows = Array.isArray(list) ? list : list.items;
    assert.equal(rows.some((row) => row.id === target.id), false, 'the assignment is not listed');
    assert.equal(rows.some((row) => row.id === siblingAssignment.id), true, 'the sibling assignment is still listed');

    const report = expect(await teacher.session.get(`/exams/${exam.examId}/report`), 200, 'exam report');
    assert.equal(report.attempts, 1, 'only the surviving class counts in the report');

    const studentList = expect(await firstSession.get('/student/assignments'), 200, 'student assignment list');
    const studentRows = Array.isArray(studentList) ? studentList : studentList.items || studentList.assignments || [];
    assert.equal(
      studentRows.some((row) => (row.assignmentId || row.id || (row.assignment && row.assignment.id)) === target.id),
      false,
      'the deleted assignment is not offered to the student'
    );
  });

  // ------------------------------------------------------------------------
  // 12. A repeated request is refused, not run twice
  // ------------------------------------------------------------------------
  await t.test('12. a second delete of the same assignment is refused', async () => {
    const again = await teacher.session.del(`/assignments/${target.id}/permanent`);
    assert.equal(again.status, 404, `repeat: got ${again.status} ${JSON.stringify(again.body)}`);
    assert.equal(again.body?.error?.code, 'NOT_FOUND');
  });

  // ------------------------------------------------------------------------
  // 7. The administrative record is minimal and real
  // ------------------------------------------------------------------------
  await t.test('7b. one minimal audit event records the deletion', async () => {
    const rows = await context.db.query(
      `SELECT actor_user_id, entity, entity_id, metadata, created_at
         FROM audit_events WHERE action = 'assignment.purged' AND entity_id = $1`,
      [target.id]
    );
    assert.equal(rows.rowCount, 1, 'exactly one audit event for the deletion');
    const event = rows.rows[0];
    assert.equal(event.actor_user_id, teacher.userId, 'the teacher is recorded');
    assert.equal(event.entity, 'assignment');
    assert.equal(event.metadata.classId, classroom.id, 'the class is recorded');
    assert.equal(event.metadata.attempts, 2, 'only the aggregate count is recorded');
    const serialized = JSON.stringify(event.metadata);
    assert.equal(/answer|score|payload|sheet/i.test(serialized), false, 'no answer, score or sheet content is stored');
  });

  // ------------------------------------------------------------------------
  // Cleanup, verified
  // ------------------------------------------------------------------------
  cleaned = await H.cleanup(context);
  await t.test('every record the suite created is deleted again', async () => {
    for (const [table, rows] of Object.entries(cleaned)) {
      if (table === 'audit_trigger_enabled') continue;
      assert.equal(rows, 0, `${table} still holds ${rows} row(s) created by this suite`);
    }
    assert.equal(cleaned.audit_trigger_enabled, true, 'the append-only audit trigger is enabled again');
  });
});
