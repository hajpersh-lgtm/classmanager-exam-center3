import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Student portal — the boundary suite (round 6), end to end against real
 * PostgreSQL through the real HTTP API on its own throwaway database.
 *
 * Proven here, one subtest per scenario:
 *  1. an assignment deadline is a hard stop: an attempt started minutes before
 *     `dueAt` never expires later than `dueAt`, whatever the exam duration is;
 *  2. a game attempt belongs to the workspace that assigned the game, so the
 *     student's own (legacy) teacher cannot read its result while the assigning
 *     teacher can — the regression test for
 *     `workspaceId: assignment.workspaceId` in GamesService.startGame;
 *  3. a signed-in teacher is refused by every student route;
 *  4. another student cannot deliver someone else's game result even when the
 *     body carries the victim's real bridge nonce, and the victim's attempt is
 *     left untouched;
 *  5. three parallel submits of one attempt deliver exactly one sheet (one
 *     grading record, stable status) and five parallel answer saves all succeed
 *     with a readable last value — this scenario currently reports two real
 *     product defects (see the two comments inside it: the answer save and the
 *     submit both race), so it is red whenever the race is lost;
 *  6. an attempt that expires without a submit is not a participation: the
 *     server closes and grades it on the next read and the title counter stays
 *     where it was.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'student-portal-r6-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'student-portal-r6-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_student_portal_r6_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:password@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('student portal R6 — hard deadlines, workspace tenancy, role and concurrency boundaries', async (t) => {
  if (!BASE_URL) {
    t.skip('DATABASE_URL_TEST is not set');
    return;
  }
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    if (error?.code === '42P04') return;
    t.skip(`cannot create a test database (${error?.code || error?.message})`);
    return;
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  // ------------------------------------------------------------------ fixtures

  type Owner = { token: string; workspaceId: string; userId: string };

  async function teacher(name: string): Promise<Owner> {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('r6');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name,
      email,
      password,
      workspaceName: name + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

  async function createClass(owner: Owner, name: string) {
    const res = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name }, owner.token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  async function createStudent(owner: Owner, fullName: string, classId: string, nationalCode: string) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName, classId, nationalCode, password: 'Student123' },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  async function signInStudent(nationalCode: string) {
    await helpers.resetAuthLimits(ctx);
    const res = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.accessToken as string;
  }

  async function createQuestion(owner: Owner, text: string, options: string[], correct: number, points: number) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      { type: 'mcq', text, options, correct, points, subject: 'ریاضی', grade: 'ششم' },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  async function publishExam(
    owner: Owner,
    title: string,
    durationMinutes: number,
    rows: Array<{ questionId: string; points: number }>
  ) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      { title, grade: 'ششم', subject: 'ریاضی', durationMinutes, questions: rows },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return created.body.id as string;
  }

  async function assignExam(owner: Owner, examId: string, classId: string, extra: Record<string, unknown> = {}) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, classId, ...extra },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  }

  async function createNativeGame(owner: Owner, title: string) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/games`,
      {
        type: 'mcq',
        title,
        description: 'بازی آزمایشی',
        grade: 'ششم',
        subject: 'ریاضی',
        difficulty: 'آسان',
        instructions: 'پاسخ درست را انتخاب کنید.',
        estimatedMinutes: 5,
        settings: { timeLimitSeconds: 600, showScore: true },
        content: { stages: [{ prompt: '۲ + ۲ چند است؟', options: ['۳', '۴', '۵'], correctIndex: 1, points: 4 }] }
      },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  }

  async function publishGame(owner: Owner, gameId: string) {
    const res = await helpers.api(ctx, 'POST', `/games/${gameId}/publish`, {}, owner.token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  async function assignGame(owner: Owner, gameId: string, classIds: string[]) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/game-assignments`,
      { gameId, classIds },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  }

  const teacherA = await teacher('R6 Teacher A');
  const teacherB = await teacher('R6 Teacher B');
  const classA = await createClass(teacherA, 'کلاس الف');
  const classB = await createClass(teacherB, 'کلاس ب');

  const codeS1 = helpers.fixtureNationalCode(960001);
  const codeS2 = helpers.fixtureNationalCode(960002);
  const codeS3 = helpers.fixtureNationalCode(960003);
  const studentS1 = await createStudent(teacherA, 'سارا احمدی', classA, codeS1);
  const studentS2 = await createStudent(teacherA, 'نگار موسوی', classA, codeS2);
  const studentS3 = await createStudent(teacherA, 'پویا رستمی', classA, codeS3);
  const tokenS1 = await signInStudent(codeS1);
  const tokenS2 = await signInStudent(codeS2);
  const tokenS3 = await signInStudent(codeS3);

  // The same global account now belongs to a second teacher's workspace too.
  // There is no self-service "join a teacher" route that a fixture can drive
  // without the student's own invite flow, so the second membership is inserted
  // exactly as an accepted enrollment row (the shape the enrollment API writes).
  await ctx.dataSource.query(
    `INSERT INTO student_enrollments (student_id, workspace_id, class_id, local_code, status, approved_at)
     VALUES ($1, $2, $3, 'R6-1', 'active', now())`,
    [studentS1, teacherB.workspaceId, classB]
  );

  // Ids the role-boundary scenario needs from earlier scenarios.
  let examAttemptId = '';
  let gameAttemptId = '';

  // ------------------------------------------------ 1. the deadline is a stop

  await t.test('1. an assignment deadline is a hard stop for the attempt expiry', async () => {
    const question = await createQuestion(teacherA, 'حاصل ۲ + ۳ چند است؟', ['۴', '۵', '۶'], 1, 2);
    // Three hours of exam time against a deadline three minutes away.
    const examId = await publishExam(teacherA, 'آزمون با مهلت نزدیک', 180, [{ questionId: question, points: 2 }]);
    const dueAt = new Date(Date.now() + 3 * 60 * 1000);
    const assignment = await assignExam(teacherA, examId, classA, { dueAt: dueAt.toISOString() });
    assert.equal(
      new Date(assignment.dueAt).getTime(),
      dueAt.getTime(),
      'the assignments API stores the deadline itself (no SQL fallback was needed)'
    );

    const started = await helpers.api(ctx, 'POST', `/student/assignments/${assignment.id}/start`, undefined, tokenS1);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const attempt = started.body.attempt;
    examAttemptId = attempt.id;
    assert.ok(attempt.expiresAt, 'the attempt carries an expiry');
    const startedAt = new Date(attempt.startedAt).getTime();
    const expiresAt = new Date(attempt.expiresAt).getTime();

    assert.ok(
      expiresAt <= dueAt.getTime(),
      `expiresAt ${new Date(expiresAt).toISOString()} must not pass the teacher's deadline ${dueAt.toISOString()}`
    );
    assert.ok(
      expiresAt < startedAt + 180 * 60 * 1000 - 60 * 60 * 1000,
      `expiresAt ${new Date(expiresAt).toISOString()} is the deadline, not start + the 180 minute duration`
    );
    assert.ok(
      Math.abs(expiresAt - dueAt.getTime()) <= 1000,
      'the attempt expires exactly at the assignment deadline'
    );
    assert.ok(
      attempt.remainingSeconds <= 3 * 60 + 5,
      `the client is told only the remaining minutes (got ${attempt.remainingSeconds}s)`
    );

    // The student's own list reports the same stop.
    const list = await helpers.api(ctx, 'GET', '/student/assignments', undefined, tokenS1);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const row = list.body.find((item: any) => item.assignmentId === assignment.id);
    assert.ok(row, 'the assignment is listed for the student');
    assert.equal(new Date(row.expiresAt).getTime(), expiresAt, 'the listing agrees with the started attempt');
  });

  // ------------------------------------- 2. the attempt's workspace is the assigner's

  await t.test('2. a game attempt belongs to the workspace that assigned the game', async () => {
    const game = await createNativeGame(teacherB, 'بازی هم‌زمانی');
    await publishGame(teacherB, game.id);
    const assignment = await assignGame(teacherB, game.id, [classB]);

    const started = await helpers.api(ctx, 'POST', `/student/games/${assignment.id}/start`, {}, tokenS1);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const attemptId = started.body.attempt.id as string;
    gameAttemptId = attemptId;

    const rows = await ctx.dataSource.query('SELECT workspace_id, student_id FROM game_attempts WHERE id = $1', [
      attemptId
    ]);
    assert.equal(rows[0].workspace_id, teacherB.workspaceId, 'the attempt belongs to the assigning workspace');
    assert.notEqual(rows[0].workspace_id, teacherA.workspaceId);
    assert.equal(rows[0].student_id, studentS1);
    // The fixture is only meaningful if the student's own legacy workspace is
    // the other teacher's: that is the row the bug used to copy.
    const studentRow = await ctx.dataSource.query('SELECT workspace_id FROM students WHERE id = $1', [studentS1]);
    assert.equal(studentRow[0].workspace_id, teacherA.workspaceId, 'the student was created in workspace A');

    // Teacher A is a manager of the student's own workspace, and still must not
    // read a result produced in workspace B.
    const foreign = await helpers.api(ctx, 'GET', `/game-attempts/${attemptId}/result`, undefined, teacherA.token);
    assert.ok(
      [403, 404].includes(foreign.status),
      `teacher A must be refused the result of a workspace B attempt, got ${foreign.status} ${JSON.stringify(foreign.body)}`
    );
    assert.equal(foreign.body?.attemptId, undefined, 'the refusal carries no result payload');
    assert.equal(foreign.body?.studentId, undefined);

    const own = await helpers.api(ctx, 'GET', `/game-attempts/${attemptId}/result`, undefined, teacherB.token);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.attemptId, attemptId);
    assert.equal(own.body.studentId, studentS1);
    assert.equal(own.body.assignmentId, assignment.id);

    // Sanity: teacher A's refusal above is about this attempt, not a broken session.
    const ownWorkspace = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${teacherA.workspaceId}/game-reports`,
      undefined,
      teacherA.token
    );
    assert.equal(ownWorkspace.status, 200, JSON.stringify(ownWorkspace.body));
  });

  // ------------------------------------------------ 3. a teacher is not a student

  await t.test('3. a signed-in teacher is refused by every student route', async () => {
    const routes: Array<[string, string]> = [
      ['GET', '/student/assignments'],
      ['GET', `/student/attempts/${examAttemptId}`],
      ['GET', '/student/games'],
      ['GET', `/student/game-attempts/${gameAttemptId}`]
    ];
    for (const [method, path] of routes) {
      const res = await helpers.api(ctx, method, path, undefined, teacherA.token);
      assert.equal(res.status, 403, `${method} ${path} must answer 403 for a teacher, got ${res.status}`);
      assert.equal(res.body?.error?.code, 'FORBIDDEN', `${method} ${path} must answer FORBIDDEN`);
    }
    // The same routes stay open to the owning student, so the 403 is about the role.
    for (const path of ['/student/assignments', '/student/games', `/student/attempts/${examAttemptId}`]) {
      const res = await helpers.api(ctx, 'GET', path, undefined, tokenS1);
      assert.equal(res.status, 200, `GET ${path} must answer 200 for the student, got ${res.status}`);
    }
  });

  // ------------------------------------ 4. one student's result is not another's

  await t.test('4. another student cannot deliver the game result, even with the real nonce', async () => {
    const bridgeHtml = [
      '<!doctype html><html dir="rtl"><head><meta charset="utf-8"><title>بازی پل</title></head><body>',
      '<script>',
      'var p = new URLSearchParams(location.search);',
      'window.parent.postMessage({ channel: "xdars-game", version: 1, type: "game_completed",',
      '  nonce: p.get("nonce"), attemptId: p.get("attemptId"), payload: { score: 8, maxScore: 10 } }, "*");',
      '</script></body></html>'
    ].join('\n');
    const uploaded = await helpers.apiRaw(
      ctx,
      'POST',
      `/workspaces/${teacherA.workspaceId}/game-packages?resultMode=self_reported`,
      Buffer.from(bridgeHtml, 'utf8'),
      'text/html',
      teacherA.token,
      { 'x-file-name': encodeURIComponent('bridge-game.html') }
    );
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
    assert.equal(uploaded.body.validation.ok, true);

    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${teacherA.workspaceId}/games`,
      {
        type: 'html5',
        packageId: uploaded.body.id,
        resultMode: 'self_reported',
        title: 'بازی HTML5 پل',
        subject: 'ریاضی',
        grade: 'ششم',
        instructions: 'تا پایان بازی کنید.'
      },
      teacherA.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    await publishGame(teacherA, created.body.id);
    const assignment = await assignGame(teacherA, created.body.id, [classA]);

    const started = await helpers.api(ctx, 'POST', `/student/games/${assignment.id}/start`, {}, tokenS1);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const attempt = started.body.attempt;
    assert.ok(
      attempt.html5 && typeof attempt.html5.nonce === 'string' && attempt.html5.nonce.length > 0,
      'the attempt carries a real bridge nonce for its own student'
    );

    // Student Y replays the victim's own nonce: ownership, not the nonce, must stop it.
    const body = {
      type: 'game_completed',
      nonce: attempt.html5.nonce,
      score: 10,
      maxScore: 10,
      summary: 'پایان بازی'
    };
    const attacker = await helpers.api(ctx, 'POST', `/student/game-attempts/${attempt.id}/result`, body, tokenS2);
    assert.ok(
      [403, 404].includes(attacker.status),
      `student Y must be refused, got ${attacker.status} ${JSON.stringify(attacker.body)}`
    );
    assert.equal(attacker.body?.duplicate, undefined, 'no delivery result is handed to student Y');
    assert.equal(attacker.body?.result, undefined);

    const untouched = await ctx.dataSource.query(
      'SELECT status, result, score, max_score FROM game_attempts WHERE id = $1',
      [attempt.id]
    );
    assert.equal(untouched[0].status, 'in_progress', "student X's attempt is untouched");
    assert.equal(untouched[0].result, null);
    assert.equal(untouched[0].score, null);
    assert.equal(untouched[0].max_score, null);

    const asVictim = await helpers.api(ctx, 'GET', `/student/game-attempts/${attempt.id}`, undefined, tokenS1);
    assert.equal(asVictim.status, 200, JSON.stringify(asVictim.body));
    assert.equal(asVictim.body.status, 'in_progress');

    // The owner sends exactly the same message: accepted, so the refusal above
    // was ownership and not a rejected nonce.
    const owner = await helpers.api(ctx, 'POST', `/student/game-attempts/${attempt.id}/result`, body, tokenS1);
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    assert.equal(owner.body.duplicate, false);
    assert.equal(owner.body.status, 'submitted');
  });

  // ------------------------------------------------ 5. concurrent writes are safe

  await t.test('5. parallel saves and submits deliver exactly one stable sheet', async () => {
    const qa = await createQuestion(teacherA, 'حاصل ۴ + ۴ چند است؟', ['۶', '۷', '۸', '۹'], 2, 2);
    const qb = await createQuestion(teacherA, 'حاصل ۳ + ۳ چند است؟', ['۵', '۶', '۷', '۸'], 1, 2);
    const examId = await publishExam(teacherA, 'آزمون هم‌زمانی', 60, [
      { questionId: qa, points: 2 },
      { questionId: qb, points: 2 }
    ]);
    const assignment = await assignExam(teacherA, examId, classA);
    const started = await helpers.api(ctx, 'POST', `/student/assignments/${assignment.id}/start`, undefined, tokenS2);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const attemptId = started.body.attempt.id as string;

    // Five parallel writes of the same answer.
    // Product defect found here (kept as a failing assertion on purpose):
    // AttemptsService.saveAnswer reads the answer row and then inserts it, so
    // when several first-time saves for one question run at once they collide on
    // `exam_answers (attempt_id, question_id)` and one caller gets 409 CONFLICT
    // ("این داده با یک محدودیت پایگاه داده در تضاد است") instead of a saved
    // answer. A repeat of an answer that already exists only takes the update
    // path, which is why a single sequential save never shows it.
    const values = [0, 1, 2, 3, 0];
    const saves = await Promise.all(
      values.map((value) =>
        helpers.api(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${qa}`, { answer: value }, tokenS2)
      )
    );
    const saveStatuses = saves.map((res) => res.status);
    assert.deepEqual(
      saveStatuses,
      [200, 200, 200, 200, 200],
      `every parallel answer save must succeed, got ${JSON.stringify(saves.map((res) => ({ status: res.status, body: res.body })))}`
    );
    const afterSaves = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, tokenS2);
    assert.equal(afterSaves.status, 200, JSON.stringify(afterSaves.body));
    const stored = afterSaves.body.answers[qa];
    assert.ok(values.includes(stored), `the stored answer is one of the written values (got ${JSON.stringify(stored)})`);

    // The last value written is the one a reader sees.
    const lastSave = await helpers.api(
      ctx,
      'PUT',
      `/student/attempts/${attemptId}/answers/${qa}`,
      { answer: 3 },
      tokenS2
    );
    assert.equal(lastSave.status, 200, JSON.stringify(lastSave.body));
    const readBack = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, tokenS2);
    assert.equal(readBack.body.answers[qa], 3, 'the last written value is readable');

    // Three parallel submits of the very same attempt.
    const submits = await Promise.all(
      [1, 2, 3].map(() =>
        helpers.api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, undefined, tokenS2)
      )
    );
    for (const res of submits) {
      const ok = (res.status >= 200 && res.status < 300) || res.status === 409;
      assert.ok(
        ok,
        `a concurrent submit must answer 2xx or 409, got ${res.status} ${JSON.stringify(res.body)}`
      );
    }
    // The durable state is checked first, so a failing contract assertion below
    // still reports whether the database itself was damaged.
    const records = await ctx.dataSource.query('SELECT id, total, status FROM grading_records WHERE attempt_id = $1', [
      attemptId
    ]);
    assert.equal(records.length, 1, 'one attempt keeps exactly one grading record (never double graded)');
    const row = await ctx.dataSource.query('SELECT status FROM exam_attempts WHERE id = $1', [attemptId]);
    assert.equal(row[0].status, 'submitted', 'the attempt is delivered exactly once');

    const again = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, tokenS2);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, 'submitted', 'the final status is stable on a later read');

    // Product defect found here (kept as a failing assertion on purpose):
    // POST /student/attempts/:id/submit has no row lock and no atomic state
    // transition. Every concurrent request reads `in_progress` first and then
    // runs a full grading pass of its own, so more than one caller is told it
    // delivered the sheet (observed: all three answered 201 with
    // `duplicate: false`), and the requests that instead collide on the
    // `grading_records.attempt_id` unique index reach the client as 409
    // CONFLICT ("این داده با یک محدودیت پایگاه داده در تضاد است") instead of a
    // duplicate. The row itself is protected by that unique index, so the damage
    // is a wrong answer and a spurious error, not a duplicated grading record.
    const firstDeliveries = submits.filter((res) => res.body && res.body.duplicate === false);
    assert.equal(
      firstDeliveries.length,
      1,
      `exactly one submit may be the first delivery, got ${firstDeliveries.length}: ` +
        JSON.stringify(submits.map((res) => ({ status: res.status, body: res.body })))
    );
  });

  // --------------------------- 6. an abandoned sheet is not a participation

  await t.test('6. an attempt that expires without a submit is not a participation', async () => {
    const before = await helpers.api(ctx, 'GET', '/student/titles', undefined, tokenS3);
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(before.body.deliveredExams, 0, 'the fixture student starts with no delivered exam');

    const question = await createQuestion(teacherA, 'حاصل ۱ + ۱ چند است؟', ['۱', '۲', '۳'], 1, 2);
    const examId = await publishExam(teacherA, 'آزمون رهاشده', 60, [{ questionId: question, points: 2 }]);
    const assignment = await assignExam(teacherA, examId, classA);
    const started = await helpers.api(ctx, 'POST', `/student/assignments/${assignment.id}/start`, undefined, tokenS3);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const attemptId = started.body.attempt.id as string;

    // Only the clock is moved through SQL; the server itself must notice, close
    // and grade the abandoned sheet on the next real read.
    await ctx.dataSource.query("UPDATE exam_attempts SET expires_at = now() - interval '1 minute' WHERE id = $1", [
      attemptId
    ]);
    const read = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, tokenS3);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.expired, true, 'the server expired the attempt');
    assert.equal(read.body.status, 'expired');

    const row = await ctx.dataSource.query('SELECT status FROM exam_attempts WHERE id = $1', [attemptId]);
    assert.equal(row[0].status, 'expired');
    const records = await ctx.dataSource.query('SELECT status FROM grading_records WHERE attempt_id = $1', [
      attemptId
    ]);
    assert.equal(records.length, 1, 'the server graded the abandoned sheet on expiry');

    const after = await helpers.api(ctx, 'GET', '/student/titles', undefined, tokenS3);
    assert.equal(after.status, 200, JSON.stringify(after.body));
    assert.equal(after.body.deliveredExams, 0, 'an expired sheet is not a participation');
    assert.equal(after.body.title.label, 'تازه‌وارد');
    assert.deepEqual(after.body.next, { label: 'جوینده', at: 10, remaining: 10 });
  });
});
