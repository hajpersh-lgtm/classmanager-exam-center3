import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * R4 — exam reliability, end to end against real PostgreSQL.
 *
 * Two exams are seeded from the same hand-calculated matrices used by the
 * shared-engine unit fixtures: four dichotomous items (KR-20 = 0.55) and three
 * partial-credit matching items (alpha = 0.955). Every published exam totals
 * exactly 20 points — the four dichotomous items are worth 5 each and the
 * matching items 7 + 7 + 6. KR-20 only reads whether an item was answered
 * correctly, so it stays 0.55 at any mark; the three matching items' partial
 * credits (3.5, 3.5, 3) recompute alpha to 0.9546, still 0.955 after rounding.
 * The dashboard must report
 * those exact coefficients, the eligible student/item counts, and the same
 * tenant boundary as the rest of the analytics module. A sheet that never
 * finished, and a sample below the documented minimum, must not produce a
 * coefficient.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'reliability-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'reliability-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://postgres:postgres@localhost:55432/cmec_test';
const DB_NAME = `cmec_reliability_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('exam reliability — KR-20 and alpha from real answer sheets', async (t) => {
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

  type Owner = { token: string; workspaceId: string; userId: string };

  async function teacher(label: string): Promise<Owner> {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail(label);
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: 'Teacher ' + label,
      email,
      password,
      workspaceName: 'Workspace ' + label
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName: 'آزمون', lastName: 'پایایی' });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { token: login.body.accessToken, workspaceId: registered.body.workspace.id, userId: registered.body.user.id };
  }

  async function createQuestion(owner: Owner, payload: Record<string, unknown>) {
    const created = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/questions`, payload, owner.token);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body;
  }

  async function createExam(owner: Owner, title: string, questions: Array<{ questionId: string; points: number }>) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      { title, grade: 'ششم', subject: 'ریاضی', durationMinutes: 30, questions },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return created.body;
  }

  async function createStudent(owner: Owner, fullName: string, classId: string) {
    const nationalCode = helpers.uniqueNationalCode();
    const password = 'Student123';
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName, classId, nationalCode, password },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { id: created.body.id as string, token: login.body.accessToken as string, fullName };
  }

  async function runAttempt(student: { token: string }, assignmentId: string, answers: Record<string, unknown>, submit = true) {
    const start = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentId}/start`, {}, student.token);
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const attemptId = start.body.attempt.id as string;
    for (const [questionId, answer] of Object.entries(answers)) {
      const saved = await helpers.api(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${questionId}`, { answer }, student.token);
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
    }
    if (!submit) return attemptId;
    const done = await helpers.api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, student.token);
    assert.equal(done.status, 201, JSON.stringify(done.body));
    return attemptId;
  }

  const owner = await teacher('reliability');
  const outsider = await teacher('reliability-outsider');
  const classroom = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name: 'ششم الف', grade: 'ششم' }, owner.token);
  assert.equal(classroom.status, 201, JSON.stringify(classroom.body));
  const classId = classroom.body.id as string;

  // Four dichotomous items. Column j is the correctness vector for item j.
  const krColumns = [
    [1, 1, 1, 1, 1, 0, 1, 1, 0, 0, 1, 0],
    [1, 1, 1, 1, 0, 1, 1, 0, 1, 0, 1, 0],
    [1, 1, 1, 0, 1, 1, 0, 0, 0, 0, 1, 1],
    [1, 1, 0, 1, 1, 1, 0, 1, 0, 0, 1, 0]
  ];
  const krQuestions = [];
  for (let index = 0; index < 4; index += 1) {
    krQuestions.push(
      await createQuestion(owner, {
        type: 'mcq',
        text: `سؤال دوگزینه‌ای ${index + 1}`,
        options: ['درست', 'نادرست'],
        correct: 0,
        points: 1,
        grade: 'ششم',
        subject: 'ریاضی'
      })
    );
  }
  // 4 × 5 = 20: the total a published exam must have. KR-20 reads only whether
  // each item was answered correctly, so the coefficient is scale-free.
  const krExam = await createExam(
    owner,
    'آزمون KR-20',
    krQuestions.map((question) => ({ questionId: question.id, points: 5 }))
  );
  const krAssignment = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/assignments`,
    { examId: krExam.id, classId },
    owner.token
  );
  assert.equal(krAssignment.status, 201, JSON.stringify(krAssignment.body));

  const students = [];
  for (let index = 1; index <= 12; index += 1) students.push(await createStudent(owner, `دانش‌آموز ${index}`, classId));
  const krAttemptIds: string[] = [];
  for (let column = 0; column < 12; column += 1) {
    const answers: Record<string, unknown> = {};
    krQuestions.forEach((question, item) => {
      answers[question.id] = krColumns[item][column] === 1 ? 0 : 1;
    });
    krAttemptIds.push(await runAttempt(students[column], krAssignment.body.id, answers));
  }
  // A sheet that was started and never submitted must not enter the sample.
  const unfinished = await createStudent(owner, 'دانش‌آموز ناتمام', classId);
  await runAttempt(unfinished, krAssignment.body.id, { [krQuestions[0].id]: 0 }, false);

  // Three partial-credit matching items (0, 1 or 2 of two pairs).
  const alphaColumns = [
    [2, 2, 1, 1, 1, 1, 0, 0, 0, 0, 2, 0],
    [2, 2, 2, 1, 1, 1, 1, 0, 0, 0, 2, 0],
    [2, 2, 1, 1, 0, 0, 0, 0, 0, 0, 2, 0]
  ];
  const alphaQuestions = [];
  for (let index = 0; index < 3; index += 1) {
    alphaQuestions.push(
      await createQuestion(owner, {
        type: 'matching',
        text: `سؤال تطبیق ${index + 1}`,
        pairs: [
          { id: 'a', left: 'آب', right: 'H2O' },
          { id: 'b', left: 'نمک', right: 'NaCl' }
        ],
        points: 2,
        grade: 'ششم',
        subject: 'ریاضی'
      })
    );
  }
  // 7 + 7 + 6 = 20. Each matching item's partial credit is half its mark
  // (3.5, 3.5, 3), so the answer columns keep the proportions of the original
  // 2-point fixture and alpha stays at 0.955.
  const alphaPoints = [7, 7, 6];
  const alphaExam = await createExam(
    owner,
    'آزمون آلفا',
    alphaQuestions.map((question, index) => ({ questionId: question.id, points: alphaPoints[index] }))
  );
  const alphaAssignment = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/assignments`,
    { examId: alphaExam.id, classId },
    owner.token
  );
  assert.equal(alphaAssignment.status, 201, JSON.stringify(alphaAssignment.body));
  // The right column is keyed by its own opaque id, so the fixture reads it
  // from the teacher's published snapshot instead of reusing the pair id.
  const alphaPreview = await helpers.api(ctx, 'GET', `/exams/${alphaExam.id}/preview`, undefined, owner.token);
  assert.equal(alphaPreview.status, 200, JSON.stringify(alphaPreview.body));
  const alphaRightIds = new Map<string, { a: string; b: string }>();
  for (const question of alphaQuestions) {
    const key = (alphaPreview.body.keys || []).find((entry: any) => entry.id === question.id);
    assert.ok(key && key.type === 'matching', 'the preview carries the matching key');
    const byPair: Record<string, string> = {};
    for (const pair of key.pairs) byPair[pair.id] = pair.rightId;
    assert.ok(byPair.a && byPair.b, 'every right item has its own id');
    assert.notEqual(byPair.a, 'a', 'the right id never repeats the pair id');
    assert.notEqual(byPair.b, 'b', 'the right id never repeats the pair id');
    alphaRightIds.set(question.id, { a: byPair.a, b: byPair.b });
  }
  function matchingAnswer(score: number, rightIds: { a: string; b: string }) {
    if (score === 2) return { a: rightIds.a, b: rightIds.b };
    // b points at the other (valid but wrong) right item, so exactly one pair matches.
    if (score === 1) return { a: rightIds.a, b: rightIds.a };
    return {};
  }
  for (let column = 0; column < 12; column += 1) {
    const answers: Record<string, unknown> = {};
    alphaQuestions.forEach((question, item) => {
      const rightIds = alphaRightIds.get(question.id);
      assert.ok(rightIds, 'the fixture knows the right ids of every matching question');
      answers[question.id] = matchingAnswer(alphaColumns[item][column], rightIds as { a: string; b: string });
    });
    await runAttempt(students[column], alphaAssignment.body.id, answers);
  }

  // Mixed exam: the same four automatic items plus one essay graded by hand.
  // The marks add up to 20 (4 × 4 + 4); the essay keeps the same share of the
  // total as in the 1/1/1/1/2 fixture, so its scores are written out of 4.
  // Alpha over the five items is 0.738; with one pending sheet it is 0.764
  // over the remaining eleven sheets, because the essay is complete for them.
  const essay = await createQuestion(owner, {
    type: 'essay',
    text: 'پاسخ تشریحی',
    points: 4,
    grade: 'ششم',
    subject: 'ریاضی'
  });
  const mixedExam = await createExam(owner, 'آزمون ترکیبی', [
    { questionId: krQuestions[0].id, points: 4 },
    { questionId: krQuestions[1].id, points: 4 },
    { questionId: krQuestions[2].id, points: 4 },
    { questionId: krQuestions[3].id, points: 4 },
    { questionId: essay.id, points: 4 }
  ]);
  const mixedAssignment = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/assignments`,
    { examId: mixedExam.id, classId },
    owner.token
  );
  assert.equal(mixedAssignment.status, 201, JSON.stringify(mixedAssignment.body));
  // Out of the essay's 4 points: full, full, half, half, … as in the fixture.
  const essayScores = [4, 4, 2, 2, 2, 2, 0, 0, 0, 0, 4, 0];
  const mixedAttemptIds: string[] = [];
  for (let column = 0; column < 12; column += 1) {
    const answers: Record<string, unknown> = {};
    krQuestions.forEach((question, item) => {
      answers[question.id] = krColumns[item][column] === 1 ? 0 : 1;
    });
    answers[essay.id] = 'پاسخ ' + (column + 1);
    const attemptId = await runAttempt(students[column], mixedAssignment.body.id, answers);
    const graded = await helpers.api(ctx, 'PATCH', `/submissions/${attemptId}/grade`, { scores: { 4: essayScores[column] } }, owner.token);
    assert.equal(graded.status, 200, JSON.stringify(graded.body));
    mixedAttemptIds.push(attemptId);
  }

  async function withGradingDetails(attemptId: string, change: (details: any) => void, run: () => Promise<void>) {
    const rows = await ctx.dataSource.query('SELECT details FROM grading_records WHERE attempt_id = $1', [attemptId]);
    assert.equal(rows.length, 1);
    const original = JSON.stringify(rows[0].details);
    const details = JSON.parse(original);
    change(details);
    await ctx.dataSource.query('UPDATE grading_records SET details = $1 WHERE attempt_id = $2', [JSON.stringify(details), attemptId]);
    try {
      await run();
    } finally {
      await ctx.dataSource.query('UPDATE grading_records SET details = $1 WHERE attempt_id = $2', [original, attemptId]);
    }
  }

  await t.test('KR-20 is reported with the hand-calculated coefficient and counts', async () => {
    const response = await helpers.api(ctx, 'GET', `/analytics/exams/${krExam.id}`, undefined, owner.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const reliability = response.body.reliability;
    assert.equal(reliability.available, true);
    assert.equal(reliability.metric, 'kr20');
    assert.equal(reliability.coefficient, 0.55);
    assert.equal(reliability.students, 12, 'the unfinished sheet is excluded');
    assert.equal(reliability.items, 4);
    assert.equal(reliability.interpretation.level, 'low');
  });

  await t.test("Cronbach's alpha is reported for partial-credit items", async () => {
    const response = await helpers.api(ctx, 'GET', `/analytics/exams/${alphaExam.id}`, undefined, owner.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const reliability = response.body.reliability;
    assert.equal(reliability.available, true);
    assert.equal(reliability.metric, 'cronbach');
    assert.equal(reliability.coefficient, 0.955);
    assert.equal(reliability.students, 12);
    assert.equal(reliability.items, 3);
    assert.equal(reliability.interpretation.level, 'very_high');
    assert.ok(Number.isFinite(reliability.coefficient));
  });

  await t.test('a sheet missing one item score is excluded instead of deleting the item', async () => {
    await withGradingDetails(
      krAttemptIds[3],
      (details) => {
        details.questions = details.questions.filter((row: any) => row.questionId !== krQuestions[0].id);
      },
      async () => {
        const response = await helpers.api(ctx, 'GET', `/analytics/exams/${krExam.id}`, undefined, owner.token);
        assert.equal(response.status, 200, JSON.stringify(response.body));
        const reliability = response.body.reliability;
        assert.equal(reliability.available, true);
        assert.equal(reliability.items, 4, 'the item stays eligible for the other sheets');
        assert.equal(reliability.students, 11);
        assert.equal(reliability.coefficient, 0.595);
      }
    );
  });

  await t.test('a zero score is counted, never treated as a missing score', async () => {
    await withGradingDetails(
      krAttemptIds[3],
      (details) => {
        const row = details.questions.find((entry: any) => entry.questionId === krQuestions[0].id);
        row.earned = 0;
      },
      async () => {
        const response = await helpers.api(ctx, 'GET', `/analytics/exams/${krExam.id}`, undefined, owner.token);
        assert.equal(response.status, 200, JSON.stringify(response.body));
        const reliability = response.body.reliability;
        assert.equal(reliability.available, true);
        assert.equal(reliability.students, 12, 'zero is a real score');
        assert.equal(reliability.items, 4);
        assert.equal(reliability.coefficient, 0.529);
      }
    );
  });

  await t.test('class and date filters restrict the reliability sample', async () => {
    const filtered = await helpers.api(ctx, 'GET', `/analytics/exams/${krExam.id}?classId=${classId}`, undefined, owner.token);
    assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
    assert.equal(filtered.body.reliability.students, 12);
    assert.equal(filtered.body.reliability.coefficient, 0.55);

    const future = encodeURIComponent(new Date(Date.now() + 86400000).toISOString());
    const empty = await helpers.api(ctx, 'GET', `/analytics/exams/${krExam.id}?from=${future}`, undefined, owner.token);
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.equal(empty.body.reliability.available, false);
    assert.equal(empty.body.reliability.students, 0);
    assert.equal(empty.body.reliability.items, 0);
  });

  await t.test('a complete manual item joins automatic items in the alpha sample', async () => {
    const response = await helpers.api(ctx, 'GET', `/analytics/exams/${mixedExam.id}`, undefined, owner.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const reliability = response.body.reliability;
    assert.equal(reliability.available, true);
    assert.equal(reliability.metric, 'cronbach');
    assert.equal(reliability.coefficient, 0.738);
    assert.equal(reliability.students, 12);
    assert.equal(reliability.items, 5);
  });

  await t.test('a pending-manual sheet leaves the sample while the manual item stays', async () => {
    await ctx.dataSource.query(
      `UPDATE grading_records SET status = 'pending_manual', details = jsonb_set(details, '{questions,4,teacherScore}', 'null'::jsonb) WHERE attempt_id = $1`,
      [mixedAttemptIds[3]]
    );
    try {
      const response = await helpers.api(ctx, 'GET', `/analytics/exams/${mixedExam.id}`, undefined, owner.token);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const reliability = response.body.reliability;
      assert.equal(reliability.students, 11);
      assert.equal(reliability.items, 5);
      assert.equal(reliability.coefficient, 0.764);
    } finally {
      await ctx.dataSource.query(
        `UPDATE grading_records SET status = 'graded', details = jsonb_set(details, '{questions,4,teacherScore}', '2'::jsonb) WHERE attempt_id = $1`,
        [mixedAttemptIds[3]]
      );
    }
  });

  await t.test('a manual item without a score on every included sheet is excluded', async () => {
    await ctx.dataSource.query(
      `UPDATE grading_records SET details = jsonb_set(details, '{questions,4,teacherScore}', 'null'::jsonb) WHERE attempt_id = $1`,
      [mixedAttemptIds[3]]
    );
    try {
      const response = await helpers.api(ctx, 'GET', `/analytics/exams/${mixedExam.id}`, undefined, owner.token);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const reliability = response.body.reliability;
      assert.equal(reliability.students, 12, 'the automatic items are complete on every sheet');
      assert.equal(reliability.items, 4, 'the essay is excluded, never filled in');
      assert.equal(reliability.metric, 'kr20');
      assert.equal(reliability.coefficient, 0.55);
    } finally {
      await ctx.dataSource.query(
        `UPDATE grading_records SET details = jsonb_set(details, '{questions,4,teacherScore}', '2'::jsonb) WHERE attempt_id = $1`,
        [mixedAttemptIds[3]]
      );
    }
  });

  await t.test('the reliability block never carries an answer key or student identity', async () => {
    const response = await helpers.api(ctx, 'GET', `/analytics/exams/${krExam.id}`, undefined, owner.token);
    const serialized = JSON.stringify(response.body.reliability);
    assert.doesNotMatch(serialized, /correct|answer|accepted|studentId|studentName/i);
  });

  await t.test('another teacher cannot read the reliability of this exam', async () => {
    const forbidden = await helpers.api(ctx, 'GET', `/analytics/exams/${krExam.id}`, undefined, outsider.token);
    assert.equal(forbidden.status, 403, JSON.stringify(forbidden.body));
  });

  await t.test('a student session cannot read exam reliability', async () => {
    const forbidden = await helpers.api(ctx, 'GET', `/analytics/exams/${krExam.id}`, undefined, students[0].token);
    assert.equal(forbidden.status, 403, JSON.stringify(forbidden.body));
  });

  await t.test('a sample below the documented minimum returns a structured unavailable result', async () => {
    const smallClass = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name: 'کلاس کوچک', grade: 'ششم' }, owner.token);
    assert.equal(smallClass.status, 201, JSON.stringify(smallClass.body));
    const smallExam = await createExam(owner, 'آزمون کوچک', [
      { questionId: krQuestions[0].id, points: 7 },
      { questionId: krQuestions[1].id, points: 7 },
      { questionId: krQuestions[2].id, points: 6 }
    ]);
    const smallAssignment = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId: smallExam.id, classId: smallClass.body.id },
      owner.token
    );
    assert.equal(smallAssignment.status, 201, JSON.stringify(smallAssignment.body));
    for (let index = 0; index < 3; index += 1) {
      const student = await createStudent(owner, `دانش‌آموز کوچک ${index + 1}`, smallClass.body.id);
      await runAttempt(student, smallAssignment.body.id, {
        [krQuestions[0].id]: 0,
        [krQuestions[1].id]: 0,
        [krQuestions[2].id]: 0
      });
    }
    const response = await helpers.api(ctx, 'GET', `/analytics/exams/${smallExam.id}`, undefined, owner.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const reliability = response.body.reliability;
    assert.equal(reliability.available, false);
    assert.equal(reliability.coefficient, null);
    assert.equal(reliability.students, 3);
    assert.equal(reliability.items, 3);
    assert.match(reliability.reason, /۱۰ پاسخ‌برگ/);
  });
});
