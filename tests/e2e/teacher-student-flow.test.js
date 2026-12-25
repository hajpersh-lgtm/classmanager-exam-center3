'use strict';
/*
 * End-to-end: the teacher's whole workflow and the student's whole workflow,
 * driven over the real HTTP API of the running stack.
 *
 *   teacher: register → (approval) → login → dashboard → create class →
 *            register student → build an exam from the question bank → publish →
 *            assign → review the submission → grade the essay → finalize →
 *            release the result → read the exam report
 *   student: login (national code + password) → list allowed assignments →
 *            start an attempt → save answers → reload (GET the attempt again) →
 *            submit → (duplicate submit is idempotent) → view the released result
 *
 * Every step is a real request to the running server; every assertion reads a
 * real response or a row the server wrote. Nothing here inspects source text.
 * The records created are deleted at the end and the deletion is verified.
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

test('teacher and student workflow — end to end over the running API', async (t) => {
  const context = await H.createContext();
  let cleaned = null;
  // Safety net: a failed assertion mid-flow must still remove the records this
  // suite created. `cleanup` is idempotent, so the verified cleanup at the end
  // of the test and this net can both run.
  t.after(async () => {
    if (!cleaned) await H.cleanup(context);
    await H.closeContext(context);
  });

  // ------------------------------------------------------------------------
  // 1. Teacher registration, approval gate and sign-in
  // ------------------------------------------------------------------------
  const registration = await H.registerTeacher(context, {
    name: 'E2E Flow Teacher',
    workspaceName: 'E2E Flow Workspace'
  });
  const registered = expect(registration.response, 201, 'teacher registration');

  await t.test('1. the public form parks a new teacher for approval and issues no session', () => {
    assert.equal(registered.pending, true, 'a new teacher is pending');
    assert.equal(registered.approved, false, 'a new teacher is not auto-approved');
    assert.ok(registered.user && registered.user.id, 'the account row is returned');
    assert.ok(registered.workspace && registered.workspace.id, 'the workspace row is returned');
    assert.equal(registered.accessToken, undefined, 'no session token is issued before approval');
    context.track('users', registered.user.id);
    context.track('workspaces', registered.workspace.id);
  });

  await t.test('2. a pending teacher cannot sign in', async () => {
    const pending = await H.loginTeacher(context, registration.email, registration.password);
    expect(pending.response, 403, 'pending sign-in');
    assert.equal(pending.response.body.error.code, 'FORBIDDEN', 'the refusal carries the API error code');
    assert.equal(pending.session.token, '', 'no token is handed out');
  });

  // Fixture step (see docs/E2E.md): approving an account needs a platform admin,
  // which a fresh installation does not have yet.
  await H.activateTeacher(context, registered.user.id, registered.workspace.id);

  const login = await H.loginTeacher(context, registration.email, registration.password);
  const session = login.session;
  const signedIn = expect(login.response, 201, 'teacher sign-in');

  await t.test('3. an approved teacher signs in and receives a session and their workspace', () => {
    assert.ok(signedIn.accessToken, 'an access token is issued');
    assert.ok(signedIn.csrfToken, 'a CSRF token is issued for the browser client');
    assert.equal(signedIn.user.email, registration.email, 'the session belongs to the registered account');
    assert.equal(signedIn.workspace.id, registered.workspace.id, 'the owned workspace comes back with the session');
    assert.ok(session.cookies.get('cmec_at'), 'the httpOnly access cookie is set');
  });

  // ------------------------------------------------------------------------
  // 2. Workspace/dashboard, gated on a complete teacher profile
  // ------------------------------------------------------------------------
  await t.test('4. the workspace APIs stay closed until the teacher profile is complete', async () => {
    const blocked = await session.get(`/workspaces/${registered.workspace.id}/dashboard`);
    expect(blocked, 403, 'dashboard before profile');
    assert.equal(blocked.body.error.code, 'PROFILE_INCOMPLETE', 'the API says the profile is the missing piece');
  });

  const teacher = {
    session,
    email: registration.email,
    password: registration.password,
    userId: registered.user.id,
    workspaceId: registered.workspace.id
  };
  const profile = await H.completeTeacherProfile(session, { firstName: 'مهراد', lastName: 'آزمون' });
  expect(profile.response, 200, 'profile completion');

  await t.test('5. after the profile is complete the dashboard opens with real counts', async () => {
    const me = expect(await session.get('/auth/me'), 200, 'session read');
    assert.equal(me.user.id, teacher.userId, 'the session identity is the signed-in teacher');
    assert.equal(me.profile.complete, true, 'the profile reads as complete');
    assert.ok(Array.isArray(me.workspaces), 'the session carries the workspace list for the boot path');
    const ownFromMe = me.workspaces.find((row) => row.id === teacher.workspaceId);
    assert.ok(ownFromMe, 'the teacher sees their own workspace in the session payload');
    assert.equal(ownFromMe.role, 'owner', 'the creator is the owner in the session payload');

    const dashboard = expect(
      await session.get(`/workspaces/${teacher.workspaceId}/dashboard`),
      200,
      'dashboard'
    );
    assert.deepEqual(
      {
        classes: dashboard.counts.classes,
        students: dashboard.counts.students,
        exams: dashboard.counts.exams,
        assignments: dashboard.counts.assignments,
        attempts: dashboard.counts.attempts
      },
      { classes: 0, students: 0, exams: 0, assignments: 0, attempts: 0 },
      'a fresh workspace starts empty'
    );

    const workspaces = expect(await session.get('/workspaces'), 200, 'workspace list');
    const own = workspaces.find((row) => row.id === teacher.workspaceId);
    assert.ok(own, 'the teacher sees their own workspace');
    assert.equal(own.role, 'owner', 'the creator is the owner');
    assert.deepEqual(me.workspaces, workspaces, 'the session payload and GET /workspaces answer the same list');
  });

  // ------------------------------------------------------------------------
  // 3. Create a class and register a student
  // ------------------------------------------------------------------------
  const classroom = await H.createClass(teacher, 'کلاس ششم الف');
  context.track('classes', classroom.id);

  const created = await H.createStudent(context, teacher, {
    fullName: 'نیلوفر آزمون',
    classId: classroom.id
  });

  await t.test('6. a class and a student are created through the workspace API', async () => {
    assert.equal(classroom.name, 'کلاس ششم الف', 'the class keeps the name it was given');
    assert.equal(classroom.workspaceId, teacher.workspaceId, 'the class belongs to the workspace');

    assert.ok(created.student.id, 'the student row is returned');
    assert.equal(created.student.fullName, 'نیلوفر آزمون', 'the student keeps the name it was given');
    assert.equal(created.student.hasNationalCode, true, 'the national code is stored');
    assert.match(created.student.nationalCodeMasked, /^\d{4}\*+\d{4}$|^[*\d]+$/, 'the code comes back masked');
    assert.equal(
      JSON.stringify(created.student).includes(created.nationalCode),
      false,
      'the raw national code never travels back to the teacher'
    );

    const roster = expect(
      await session.get(`/workspaces/${teacher.workspaceId}/students`),
      200,
      'student roster'
    );
    assert.equal(roster.length, 1, 'the roster lists the one student');
    assert.equal(roster[0].id, created.student.id, 'the roster row is the created student');
  });

  // ------------------------------------------------------------------------
  // 4. Build an exam from the question bank and publish it
  // ------------------------------------------------------------------------
  const built = await H.publishedExamWithQuestions(context, teacher, { title: 'آزمون ریاضی ششم' });
  const examId = built.examId;

  await t.test('7. an exam built from the question bank publishes with a frozen snapshot', async () => {
    const exam = expect(await session.get(`/exams/${examId}`), 200, 'exam read');
    assert.equal(exam.status, 'published', 'the exam is published');
    assert.equal(exam.questions.length, 2, 'both questions are linked');
    assert.equal(exam.snapshot.totalScore, 20, 'the snapshot freezes the total score');
    assert.equal(exam.snapshot.questions.length, 2, 'the snapshot carries both questions');
    assert.equal(exam.attemptCount, 0, 'nobody has taken it yet');
    // The teacher's own snapshot is the answer key: the correct option is here.
    const snapshotMcq = exam.snapshot.questions.find((row) => row.type === 'mcq');
    assert.equal(snapshotMcq.correct, 1, 'the published snapshot keeps the answer key for the teacher');
  });

  const assignment = await H.createAssignment(teacher, { examId, classId: classroom.id });
  context.track('assignments', assignment.id);

  // ------------------------------------------------------------------------
  // 5. The student signs in by national code and sees the assignment
  // ------------------------------------------------------------------------
  const studentLogin = await H.loginStudent(created.nationalCode, created.password);
  const studentSession = studentLogin.session;
  const studentSignedIn = expect(studentLogin.response, 201, 'student sign-in');

  await t.test('8. a student signs in with the national code and the password only', () => {
    assert.ok(studentSignedIn.accessToken, 'the student receives a session');
    assert.equal(studentSignedIn.student.id, created.student.id, 'the session is the created student');
    assert.equal(studentSignedIn.student.hasNationalCode, true, 'the identity is the national code');
    const active = (studentSignedIn.enrollments || []).filter((row) => row.status === 'active');
    assert.equal(active.length, 1, 'the student has exactly one active membership');
    assert.equal(active[0].workspaceId, teacher.workspaceId, 'the membership is the teacher workspace');
    assert.equal(active[0].classId, classroom.id, 'the membership carries the class');
  });

  await t.test('9. the assignment is listed for the student and is startable', async () => {
    const list = expect(await studentSession.get('/student/assignments'), 200, 'student assignment list');
    assert.equal(list.length, 1, 'exactly the one assignment is visible');
    const row = list[0];
    assert.equal(row.assignmentId, assignment.id, 'the listed assignment is the created one');
    assert.equal(row.examId, examId, 'the listed exam is the published one');
    assert.equal(row.examTitle, 'آزمون ریاضی ششم', 'the title is the real exam title');
    assert.equal(row.canStart, true, 'the student may start it');
    assert.equal(row.canResume, false, 'nothing to resume before starting');
    assert.equal(row.released, false, 'no result is released yet');
    assert.equal(row.attemptId, null, 'no attempt exists yet');
  });

  // ------------------------------------------------------------------------
  // 6. Start, answer, reload, submit
  // ------------------------------------------------------------------------
  const started = expect(
    await studentSession.post(`/student/assignments/${assignment.id}/start`, {}),
    201,
    'start attempt'
  );

  await t.test('10. starting the attempt returns the paper without the answer key', () => {
    assert.equal(started.resumed, false, 'this is a new attempt');
    const attempt = started.attempt;
    assert.ok(attempt && attempt.id, 'the attempt is returned');
    assert.equal(attempt.status, 'in_progress', 'the attempt is in progress');
    assert.equal(attempt.exam.questions.length, 2, 'the whole paper is delivered');
    assert.ok(attempt.remainingSeconds > 0 && attempt.remainingSeconds <= 30 * 60, 'the remaining time is real');
    for (const question of attempt.exam.questions) {
      assert.equal('correct' in question, false, `no answer key in the student paper (question ${question.id})`);
      assert.equal('correctAnswer' in question, false, `no correct answer text in the student paper (question ${question.id})`);
      assert.equal('explanation' in question, false, `no explanation in the student paper (question ${question.id})`);
    }
  });

  const attemptId = started.attempt.id;
  const mcqId = built.mcq.id;
  const essayId = built.essay.id;

  const savedMcq = expect(
    await studentSession.put(`/student/attempts/${attemptId}/answers/${mcqId}`, { answer: 1 }),
    200,
    'save mcq answer'
  );
  const savedEssay = expect(
    await studentSession.put(`/student/attempts/${attemptId}/answers/${essayId}`, {
      answer: 'هر جسم تا وقتی نیرویی بر آن اثر نکند در حالت خود می‌ماند.'
    }),
    200,
    'save essay answer'
  );

  await t.test('11. saving an answer is acknowledged with the value that was stored', () => {
    assert.equal(savedMcq.value, 1, 'the chosen option index is what the server stored');
    assert.ok(savedMcq.savedAt, 'the save is timestamped by the server');
    assert.match(savedEssay.value, /قانون|جسم|نیرو/, 'the essay text is stored');
  });

  await t.test('12. a reload (GET the attempt again) returns the saved answers and the remaining time', async () => {
    const resumed = expect(
      await studentSession.get(`/student/attempts/${attemptId}`),
      200,
      'reload attempt'
    );
    assert.equal(resumed.id, attemptId, 'the reload is the same attempt');
    assert.equal(resumed.status, 'in_progress', 'the attempt is still open');
    assert.equal(resumed.answers[mcqId], 1, 'the multiple-choice answer survived the reload');
    assert.match(resumed.answers[essayId], /نیرو/, 'the essay answer survived the reload');
    assert.ok(resumed.remainingSeconds > 0, 'the server still reports time left');
    assert.equal(resumed.exam.questions.length, 2, 'the paper is delivered again');
  });

  const submitted = expect(
    await studentSession.post(`/student/attempts/${attemptId}/submit`, {}),
    201,
    'submit attempt'
  );

  await t.test('13. submitting grades the automatic part and parks the essay for the teacher', () => {
    assert.equal(submitted.duplicate, false, 'this is the first submit');
    assert.equal(submitted.status, 'pending_manual', 'the essay keeps the sheet pending');
    assert.equal(submitted.submission.pendingManual, 1, 'exactly one question needs a teacher score');
  });

  await t.test('14. a duplicate submit is idempotent and grades nothing twice', async () => {
    const again = expect(
      await studentSession.post(`/student/attempts/${attemptId}/submit`, {}),
      201,
      'duplicate submit'
    );
    assert.equal(again.duplicate, true, 'the second submit reports a duplicate');
    assert.equal(again.status, 'submitted', 'the attempt keeps the state the first submit gave it');
    // The mark is the teacher's to publish: a repeated submit answers in the
    // student's own shape and carries no score before the result is released.
    assert.equal(again.submission.score, undefined, 'no score leaks on a duplicate submit');
    assert.equal(again.submission.total, undefined, 'no total leaks on a duplicate submit');
    const rows = await context.db.query('SELECT count(*)::int AS n FROM grading_records WHERE attempt_id = $1', [
      attemptId
    ]);
    assert.equal(rows.rows[0].n, 1, 'exactly one grading record exists for the attempt');
  });

  await t.test('15. the result stays hidden until the teacher releases it', async () => {
    const result = expect(
      await studentSession.get(`/student/attempts/${attemptId}/result`),
      200,
      'result before release'
    );
    assert.equal(result.released, false, 'nothing is released yet');
    assert.equal(result.status, 'pending_manual', 'the sheet is waiting for the teacher');
    assert.equal(result.score, undefined, 'no score leaks before the release');
  });

  // ------------------------------------------------------------------------
  // 7. Teacher reviews, grades the essay, finalizes and releases
  // ------------------------------------------------------------------------
  await t.test('16. the teacher sees the submission, including the answer key', async () => {
    const submissions = expect(
      await session.get(`/exams/${examId}/submissions`),
      200,
      'submission list'
    );
    assert.equal(submissions.length, 1, 'one student submitted');
    assert.equal(submissions[0].attemptId, attemptId, 'the row is this attempt');
    assert.equal(submissions[0].studentName, 'نیلوفر آزمون', 'the row names the real student');
    assert.equal(submissions[0].pendingManual, true, 'the essay is pending');

    const sheet = expect(await session.get(`/submissions/${attemptId}`), 200, 'submission detail');
    assert.equal(sheet.gradingStatus, 'pending_manual', 'the sheet is pending manual grading');
    assert.equal(sheet.questions.length, 2, 'both questions are on the sheet');
    const mcqRow = sheet.questions.find((row) => row.questionId === mcqId);
    assert.equal(mcqRow.isCorrect, true, 'the automatic part is already graded');
    assert.equal(mcqRow.correctAnswer, '۵', 'the teacher sees the correct option');
    const essayRow = sheet.questions.find((row) => row.questionId === essayId);
    assert.equal(essayRow.requiresManual, true, 'the essay needs a teacher score');
    assert.equal(essayRow.teacherScore, null, 'it has no score yet');
  });

  await t.test('17. finalizing is refused while a manual score is missing', async () => {
    const refused = await session.post(`/submissions/${attemptId}/finalize`, {});
    expect(refused, 409, 'finalize with a pending manual score');
    assert.equal(refused.body.error.code, 'CONFLICT', 'the API explains the conflict');
  });

  const graded = expect(
    await session.patch(`/submissions/${attemptId}/grade`, { scores: { 1: 12 }, feedback: 'پاسخ کامل بود.' }),
    200,
    'manual grade'
  );

  await t.test('18. the teacher grades the essay and the sheet becomes gradable', () => {
    assert.equal(graded.gradingStatus, 'graded', 'nothing is pending any more');
    assert.equal(graded.score, 20, 'the automatic and the manual score add up');
    assert.equal(graded.total, 20, 'the total is the frozen snapshot total');
    const essayRow = graded.questions.find((row) => row.questionId === essayId);
    assert.equal(essayRow.teacherScore, 12, 'the teacher score is stored');
    assert.equal(essayRow.feedback, 'پاسخ کامل بود.', 'the feedback is stored');
  });

  const finalized = expect(
    await session.post(`/submissions/${attemptId}/finalize`, {}),
    201,
    'finalize'
  );

  const released = expect(
    await session.post(`/submissions/${attemptId}/release`, {}),
    201,
    'release result'
  );

  await t.test('19. finalizing then releasing publishes the result', () => {
    assert.equal(finalized.gradingStatus, 'finalized', 'the sheet is finalized');
    assert.equal(released.released, true, 'the result is released');
    assert.equal(released.result.score, 20, 'the released payload carries the score');
    assert.equal(released.result.percentage, 100, 'the percentage is computed from the total');
  });

  // ------------------------------------------------------------------------
  // 8. The student now sees the released result
  // ------------------------------------------------------------------------
  await t.test('20. the student sees the released score, the answers and the key', async () => {
    const result = expect(
      await studentSession.get(`/student/attempts/${attemptId}/result`),
      200,
      'released result'
    );
    assert.equal(result.released, true, 'the result is released');
    assert.equal(result.result.score, 20, 'the score is the teacher-approved total');
    assert.equal(result.result.total, 20, 'the total is the frozen snapshot total');
    assert.equal(result.result.percentage, 100, 'the percentage is correct');
    assert.equal(result.result.answers.length, 2, 'every question is in the released sheet');
    const mcqRow = result.result.answers.find((row) => row.questionId === mcqId);
    assert.equal(mcqRow.isCorrect, true, 'the correct answer is marked');
    assert.equal(mcqRow.correctAnswer, '۵', 'the key is released with the result (releaseAnswers defaults on)');
    const essayRow = result.result.answers.find((row) => row.questionId === essayId);
    assert.equal(essayRow.earned, 12, 'the manual score reaches the student');
    assert.equal(essayRow.feedback, 'پاسخ کامل بود.', 'the feedback reaches the student');

    const list = expect(await studentSession.get('/student/assignments'), 200, 'assignment list after release');
    assert.equal(list[0].released, true, 'the assignment list reports the released result');
    assert.equal(list[0].attemptStatus, 'graded', 'the attempt is graded');
    assert.equal(list[0].gradingStatus, 'finalized', 'the sheet is finalized');
    assert.equal(list[0].canStart, false, 'the student cannot retake it');
    assert.equal(list[0].canResume, false, 'nothing is in progress any more');
  });

  await t.test('21. the teacher report aggregates the real submission', async () => {
    const report = expect(await session.get(`/exams/${examId}/report`), 200, 'exam report');
    assert.equal(report.attempts, 1, 'one attempt is counted');
    assert.equal(report.graded, 1, 'one sheet is graded');
    assert.equal(report.released, 1, 'one result is released');
    assert.equal(report.average, 20, 'the average is the real score');
    assert.equal(report.questions.length, 2, 'both questions have analytics');
    const mcqStats = report.questions.find((row) => row.questionId === mcqId);
    assert.equal(mcqStats.correct, 1, 'the automatic question was answered correctly');
    assert.equal(mcqStats.accuracy, 100, 'its accuracy is 100%');
  });

  // ------------------------------------------------------------------------
  // 9. Cleanup, verified
  // ------------------------------------------------------------------------
  const leftover = await H.cleanup(context);
  cleaned = leftover;
  await t.test('22. every record the suite created is deleted again', async () => {
    for (const [table, count] of Object.entries(leftover)) {
      if (table === 'audit_trigger_enabled') continue;
      assert.equal(count, 0, `${table} still holds ${count} row(s) created by this suite`);
    }
    assert.equal(leftover.audit_trigger_enabled, true, 'the append-only audit trigger is enabled again');

    // The session token is still in this process's memory; the row behind it is
    // gone, so the guard must refuse it. A refused session read is not a
    // sign-in, so it leaves no rate-limit bucket or auth event behind.
    const after = await session.get('/auth/me');
    expect(after, 401, 'the deleted account session');
    assert.equal(after.body.error.code, 'UNAUTHORIZED', 'the deleted session is refused');
  });
});
