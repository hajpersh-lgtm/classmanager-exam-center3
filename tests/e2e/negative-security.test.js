'use strict';
/*
 * End-to-end: the boundaries of the teacher/student workflow, over the real
 * HTTP API of the running stack.
 *
 *   - the browser's cookie session needs the double-submit CSRF token;
 *   - an expired session is refused;
 *   - a student reaches only their own workspace's assignment and attempt;
 *   - a student can never fetch the answer key;
 *   - a student without a valid class can neither list nor start an exam;
 *   - concurrent starts create exactly one attempt;
 *   - concurrent submits grade the sheet once;
 *   - a disallowed upload type is refused, a real image is stored privately;
 *   - the photo consent checkbox is a client-side gate only (documented gap).
 *
 * Three SQL fixture steps are used, each documented in docs/E2E.md and marked
 * where it happens: approving a teacher, expiring a session, and producing the
 * legacy "membership without a class" row the API refuses to write.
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

test('negative and security boundaries — over the running API', async (t) => {
  const context = await H.createContext();
  let cleaned = null;
  t.after(async () => {
    if (!cleaned) await H.cleanup(context);
    await H.closeContext(context);
  });

  await t.test('public API responses do not disclose the Express framework', async () => {
    const response = await new H.Session('security-headers').get('/health/ready');
    expect(response, 200, 'public readiness probe');
    assert.equal(response.headers.get('x-powered-by'), null, 'Express identification header is disabled');
  });

  // Two independent teachers, each with their own workspace, class, student and
  // published exam: the cross-workspace boundary needs a real second tenant.
  const teacherA = await H.teacherFixture(context, { name: 'E2E Security A' });
  const teacherB = await H.teacherFixture(context, { name: 'E2E Security B' });

  // Subtest 1 proves the cookie/CSRF contract by creating one more class for
  // teacherA, so the platform's one-class default is raised for that fixture
  // account (the admin's permission, not a test-only bypass).
  await H.allowMultipleClasses(context, teacherA);

  const classA = await H.createClass(teacherA, 'کلاس امنیت الف');
  context.track('classes', classA.id);
  const classB = await H.createClass(teacherB, 'کلاس امنیت ب');
  context.track('classes', classB.id);

  const studentA = await H.createStudent(context, teacherA, { fullName: 'دانش‌آموز الف', classId: classA.id });
  const studentB = await H.createStudent(context, teacherB, { fullName: 'دانش‌آموز ب', classId: classB.id });

  const examA = await H.publishedExamWithQuestions(context, teacherA, { title: 'آزمون امنیت الف' });
  const examB = await H.publishedExamWithQuestions(context, teacherB, { title: 'آزمون امنیت ب' });
  const assignmentA = await H.createAssignment(teacherA, { examId: examA.examId, classId: classA.id });
  const assignmentB = await H.createAssignment(teacherB, { examId: examB.examId, classId: classB.id });
  context.track('assignments', assignmentA.id);
  context.track('assignments', assignmentB.id);

  const sessionA = (await H.loginStudent(studentA.nationalCode, studentA.password)).session;
  const sessionB = (await H.loginStudent(studentB.nationalCode, studentB.password)).session;

  // ------------------------------------------------------------------------
  // 1. The browser contract: cookies alone are not enough for a write
  // ------------------------------------------------------------------------
  await t.test('1. a cookie-session write without the CSRF token is refused; with it, it succeeds', async () => {
    const withoutToken = await teacherA.session.post(
      `/workspaces/${teacherA.workspaceId}/classes`,
      { name: 'کلاس بدون توکن' },
      { auth: 'cookie', skipCsrf: true }
    );
    expect(withoutToken, 403, 'cookie write without CSRF');
    assert.equal(withoutToken.body.error.code, 'FORBIDDEN', 'the refusal names the CSRF protection');

    const withToken = await teacherA.session.post(
      `/workspaces/${teacherA.workspaceId}/classes`,
      { name: 'کلاس با توکن' },
      { auth: 'cookie' }
    );
    const created = expect(withToken, 201, 'cookie write with CSRF');
    context.track('classes', created.id);
    assert.equal(created.name, 'کلاس با توکن', 'the class was really created');
  });

  // ------------------------------------------------------------------------
  // 2. An expired session is refused
  // ------------------------------------------------------------------------
  await t.test('2. an expired session is rejected with 401', async () => {
    // A session of its own, so expiring it cannot disturb the rest of the suite.
    const expiring = await H.loginTeacher(context, teacherA.email, teacherA.password);
    expect(await expiring.session.get('/auth/me'), 200, 'session read before expiry');

    // Fixture step 2 (docs/E2E.md): move the stored access expiry into the past
    // instead of waiting out the real TTL. The guard reads the row, so this is
    // the same check a genuinely old session meets.
    const updated = await context.db.query(
      `UPDATE refresh_sessions SET expires_at = now() - interval '1 second' WHERE access_hash = $1`,
      [H.sha256(expiring.session.token)]
    );
    assert.equal(updated.rowCount, 1, 'exactly one session row was expired');

    const refused = await expiring.session.get('/auth/me');
    expect(refused, 401, 'session read after expiry');
    assert.equal(refused.body.error.code, 'UNAUTHORIZED', 'the API reports an unauthenticated caller');
  });

  // ------------------------------------------------------------------------
  // 3. Cross-workspace isolation
  // ------------------------------------------------------------------------
  await t.test('3. a student sees only their own workspace assignments', async () => {
    const list = expect(await sessionA.get('/student/assignments'), 200, 'student A assignment list');
    assert.equal(list.length, 1, 'exactly one assignment is visible');
    assert.equal(list[0].assignmentId, assignmentA.id, 'it is the assignment of the student own workspace');
    assert.equal(
      list.some((row) => row.assignmentId === assignmentB.id),
      false,
      'the other workspace assignment is not listed'
    );
  });

  await t.test('4. a student cannot start another workspace assignment', async () => {
    const refused = await sessionA.post(`/student/assignments/${assignmentB.id}/start`, {});
    expect(refused, 404, 'start of a foreign assignment');
    assert.equal(refused.body.error.code, 'NOT_FOUND', 'the assignment is reported as not found');
    const rows = await context.db.query(
      'SELECT count(*)::int AS n FROM exam_attempts WHERE assignment_id = $1 AND student_id = $2',
      [assignmentB.id, studentA.student.id]
    );
    assert.equal(rows.rows[0].n, 0, 'the refused start created no attempt');
  });

  await t.test('5. a student cannot read another student attempt', async () => {
    const startedB = expect(
      await sessionB.post(`/student/assignments/${assignmentB.id}/start`, {}),
      201,
      'student B starts their own attempt'
    );
    const attemptB = startedB.attempt.id;

    const refused = await sessionA.get(`/student/attempts/${attemptB}`);
    expect(refused, 403, 'foreign attempt read');
    assert.equal(refused.body.error.code, 'FORBIDDEN', 'the attempt belongs to another student');

    const refusedSave = await sessionA.put(`/student/attempts/${attemptB}/answers/${examB.mcq.id}`, { answer: 1 });
    expect(refusedSave, 403, 'foreign attempt answer write');

    const refusedSubmit = await sessionA.post(`/student/attempts/${attemptB}/submit`, {});
    expect(refusedSubmit, 403, 'foreign attempt submit');
  });

  await t.test('6. a student cannot use the teacher routes of another workspace', async () => {
    const exams = await sessionA.get(`/workspaces/${teacherB.workspaceId}/exams`);
    expect(exams, 403, 'student reading another workspace exams');

    const roster = await sessionA.get(`/workspaces/${teacherB.workspaceId}/students`);
    expect(roster, 403, 'student reading another workspace roster');

    const dashboard = await sessionA.get(`/workspaces/${teacherB.workspaceId}/dashboard`);
    expect(dashboard, 403, 'student reading another workspace dashboard');
  });

  await t.test('7. a teacher cannot reach another workspace records', async () => {
    const exam = await teacherA.session.get(`/exams/${examB.examId}`);
    expect(exam, 403, 'teacher A reading teacher B exam');
    assert.equal(exam.body.error.code, 'FORBIDDEN', 'the workspace gate refuses the read');

    const roster = await teacherA.session.get(`/workspaces/${teacherB.workspaceId}/students`);
    expect(roster, 403, 'teacher A reading teacher B roster');

    const created = await teacherA.session.post(`/workspaces/${teacherB.workspaceId}/classes`, { name: 'نفوذ' });
    expect(created, 403, 'teacher A writing into teacher B workspace');

    const report = await teacherA.session.get(`/exams/${examB.examId}/report`);
    expect(report, 403, 'teacher A reading teacher B exam report');

    const submissions = await teacherA.session.get(`/exams/${examB.examId}/submissions`);
    expect(submissions, 403, 'teacher A reading teacher B submissions');
  });

  // ------------------------------------------------------------------------
  // 4. The answer key never reaches a student
  // ------------------------------------------------------------------------
  await t.test('8. a student cannot fetch the answer key through the teacher routes', async () => {
    const preview = await sessionA.get(`/exams/${examA.examId}/preview`);
    expect(preview, 403, 'student reading the exam preview (which carries the keys)');

    const exam = await sessionA.get(`/exams/${examA.examId}`);
    expect(exam, 403, 'student reading the published snapshot directly');

    const question = await sessionA.get(`/questions/${examA.mcq.id}`);
    expect(question, 403, 'student reading a bank question');

    const teacherPreview = expect(
      await teacherA.session.get(`/exams/${examA.examId}/preview`),
      200,
      'the same preview as the owning teacher'
    );
    assert.equal(
      teacherPreview.keys.some((row) => row.correct !== undefined),
      true,
      'the preview really does carry the answer key for the teacher'
    );
  });

  await t.test('9. the student paper itself carries no answer key', async () => {
    const started = expect(
      await sessionA.post(`/student/assignments/${assignmentA.id}/start`, {}),
      201,
      'student A starts the exam'
    );
    const attempt = started.attempt;
    const serialized = JSON.stringify(attempt.exam.questions);
    assert.equal(serialized.includes('"correct"'), false, 'no `correct` field travels to the student');
    assert.equal(serialized.includes('correctAnswer'), false, 'no `correctAnswer` field travels to the student');
    assert.equal(serialized.includes('explanation'), false, 'no explanation travels before the release');

    const result = expect(
      await sessionA.get(`/student/attempts/${attempt.id}/result`),
      200,
      'result before release'
    );
    assert.equal(result.released, false, 'the result is not released');
    assert.equal(result.score, undefined, 'no score is exposed');
  });

  // ------------------------------------------------------------------------
  // 5. A student without a valid class has no operational path
  // ------------------------------------------------------------------------
  await t.test('10. a student without a valid class can neither list nor start an exam', async () => {
    const classless = await H.createStudent(context, teacherA, { fullName: 'دانش‌آموز بدون کلاس', classId: classA.id });
    const classlessSession = (await H.loginStudent(classless.nationalCode, classless.password)).session;
    const assignment = await H.createAssignment(teacherA, { examId: examA.examId, classId: classA.id });
    context.track('assignments', assignment.id);

    const before = expect(await classlessSession.get('/student/assignments'), 200, 'list with a class');
    assert.equal(
      before.some((row) => row.assignmentId === assignment.id),
      true,
      'with a class the assignment is listed'
    );

    // Fixture step 3 (docs/E2E.md): the legacy row the create/update routes
    // refuse to write but old data still carries.
    await context.db.query('UPDATE students SET class_id = NULL WHERE id = $1', [classless.student.id]);
    await context.db.query('UPDATE student_enrollments SET class_id = NULL WHERE student_id = $1', [
      classless.student.id
    ]);

    const after = expect(await classlessSession.get('/student/assignments'), 200, 'list without a class');
    assert.deepEqual(after, [], 'a student without a class sees no assignment at all');

    const refused = await classlessSession.post(`/student/assignments/${assignment.id}/start`, {});
    expect(refused, 403, 'start without a class');
    // The refusal is what matters, and no attempt may be created. The exact code
    // is in flux in the product: the class boundary currently answers FORBIDDEN,
    // and a dedicated CLASS_REQUIRED code is being introduced (it exists in
    // backend/src/common/errors.ts and backend/src/test/attempt-start-race.test.ts).
    assert.ok(
      ['FORBIDDEN', 'CLASS_REQUIRED'].includes(refused.body.error.code),
      `the class boundary refuses the start (got ${refused.body.error.code})`
    );

    const rows = await context.db.query('SELECT count(*)::int AS n FROM exam_attempts WHERE assignment_id = $1', [
      assignment.id
    ]);
    assert.equal(rows.rows[0].n, 0, 'the refused start created no attempt');
  });

  // ------------------------------------------------------------------------
  // 6. Concurrency: one attempt, one grading record
  // ------------------------------------------------------------------------
  const racer = await H.createStudent(context, teacherA, { fullName: 'دانش‌آموز هم‌زمانی', classId: classA.id });
  const racerSession = (await H.loginStudent(racer.nationalCode, racer.password)).session;
  const raceAssignment = await H.createAssignment(teacherA, { examId: examA.examId, classId: classA.id });
  context.track('assignments', raceAssignment.id);

  await t.test('11. eight simultaneous starts create exactly one attempt', async () => {
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => racerSession.post(`/student/assignments/${raceAssignment.id}/start`, {}))
    );
    for (const response of responses) {
      assert.ok(
        response.status === 200 || response.status === 201,
        `a concurrent start answers 200/201, got ${response.status} ${JSON.stringify(response.body)}`
      );
      assert.equal(response.body.expired, undefined, 'no start was answered as expired');
    }
    const ids = new Set(
      responses.map((response) => (response.body.attempt ? response.body.attempt.id : response.body.attemptId))
    );
    assert.equal(ids.size, 1, `every caller got the same attempt (got ${Array.from(ids).join(', ')})`);

    const rows = await context.db.query(
      'SELECT count(*)::int AS n FROM exam_attempts WHERE assignment_id = $1 AND student_id = $2',
      [raceAssignment.id, racer.student.id]
    );
    assert.equal(rows.rows[0].n, 1, 'exactly one attempt row exists for the pair');
  });

  await t.test('12. two simultaneous submits grade the sheet exactly once', async () => {
    const attemptId = (
      await context.db.query('SELECT id FROM exam_attempts WHERE assignment_id = $1 AND student_id = $2', [
        raceAssignment.id,
        racer.student.id
      ])
    ).rows[0].id;

    await racerSession.put(`/student/attempts/${attemptId}/answers/${examA.mcq.id}`, { answer: 1 });

    const responses = await Promise.all([
      racerSession.post(`/student/attempts/${attemptId}/submit`, {}),
      racerSession.post(`/student/attempts/${attemptId}/submit`, {})
    ]);
    const duplicates = responses.map((response) => response.body.duplicate).sort();
    assert.deepEqual(duplicates, [false, true], `exactly one submit did the work (got ${JSON.stringify(duplicates)})`);

    const rows = await context.db.query('SELECT count(*)::int AS n FROM grading_records WHERE attempt_id = $1', [
      attemptId
    ]);
    assert.equal(rows.rows[0].n, 1, 'exactly one grading record exists');
  });

  // ------------------------------------------------------------------------
  // 7. Uploads: type validation, private storage, the consent gap
  // ------------------------------------------------------------------------
  const uploader = await H.createStudent(context, teacherA, { fullName: 'دانش‌آموز عکس', classId: classA.id });
  const photoPath = `/students/${uploader.student.id}/photo`;

  await t.test('13. a disallowed upload type is rejected before anything is stored', async () => {
    const text = await teacherA.session.put(photoPath, {
      original: 'data:text/plain;base64,' + Buffer.from('this is not an image').toString('base64')
    });
    expect(text, 422, 'text upload');
    assert.equal(text.body.error.code, 'VALIDATION_FAILED', 'the API reports a validation failure');

    const mismatched = await teacherA.session.put(photoPath, {
      // A real PNG byte stream, but declared as a different image type.
      original: H.dataUrlPng(8, 8).replace('data:image/png', 'data:image/jpeg')
    });
    expect(mismatched, 422, 'mime mismatch');

    const rows = await context.db.query('SELECT count(*)::int AS n FROM student_photos WHERE student_id = $1', [
      uploader.student.id
    ]);
    assert.equal(rows.rows[0].n, 0, 'no photo row was written by a rejected upload');
  });

  await t.test('14. a real image is stored and served privately', async () => {
    const uploaded = expect(
      await teacherA.session.put(photoPath, { original: H.dataUrlPng(16, 16) }),
      200,
      'valid png upload'
    );
    assert.equal(uploaded.hasPhoto, true, 'the photo is stored');
    assert.ok(uploaded.photoUpdatedAt, 'the stored version is reported');

    const photo = await teacherA.session.get(photoPath);
    expect(photo, 200, 'photo read');
    assert.equal(photo.headers.get('content-type'), 'image/webp', 'the server re-encoded the image');
    assert.equal(photo.headers.get('cache-control'), 'private, no-store', 'the photo is never cached');
    assert.equal(photo.headers.get('x-content-type-options'), 'nosniff', 'the bytes are not sniffable');

    const anonymous = await new H.Session('anonymous').get(photoPath);
    expect(anonymous, 401, 'anonymous photo read');

    const otherTenant = await teacherB.session.get(photoPath);
    expect(otherTenant, 403, 'photo read from another workspace');

    const removed = expect(await teacherA.session.del(photoPath), 200, 'photo delete');
    assert.equal(removed.hasPhoto, false, 'the photo is gone');
    expect(await teacherA.session.get(photoPath), 404, 'photo read after delete');
  });

  await t.test('15. the photo consent checkbox is a client-side gate only (documented gap)', async () => {
    // src/ui/server-teacher.js refuses to send the file until the teacher ticks
    // the consent box, but the API body is untyped: it neither requires nor
    // records a consent flag. This asserts the server's real behaviour so the
    // gap is visible in CI output instead of only in a document. If server-side
    // consent enforcement is added, this test must flip to expecting a refusal.
    const withoutConsent = expect(
      await teacherA.session.put(photoPath, { original: H.dataUrlPng(8, 8) }),
      200,
      'upload with no consent field'
    );
    assert.equal(withoutConsent.hasPhoto, true, 'the API stored a photo with no consent flag at all');

    const explicitlyDeclined = expect(
      await teacherA.session.put(photoPath, { original: H.dataUrlPng(8, 8), consent: false }),
      200,
      'upload with consent:false'
    );
    assert.equal(
      explicitlyDeclined.hasPhoto,
      true,
      'the API also stored a photo when the caller explicitly sent consent:false — a real gap'
    );
    await teacherA.session.del(photoPath);
  });

  // ------------------------------------------------------------------------
  // 8. Cleanup, verified
  // ------------------------------------------------------------------------
  const leftover = await H.cleanup(context);
  cleaned = leftover;
  await t.test('16. every record the suite created is deleted again', async () => {
    for (const [table, count] of Object.entries(leftover)) {
      if (table === 'audit_trigger_enabled') continue;
      assert.equal(count, 0, `${table} still holds ${count} row(s) created by this suite`);
    }
    assert.equal(leftover.audit_trigger_enabled, true, 'the append-only audit trigger is enabled again');

    // The session tokens are still in this process's memory; the rows behind
    // them are gone, so the guard must refuse them. A refused session read is
    // not a sign-in, so it leaves no rate-limit bucket or auth event behind.
    expect(await sessionA.get('/auth/me'), 401, 'the deleted student session');
    expect(await sessionB.get('/auth/me'), 401, 'the deleted second student session');
    expect(await teacherB.session.get('/auth/me'), 401, 'the deleted teacher session');
  });
});
