import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The bulk question-bank operations, the multi-student assignment and the
 * per-question answer key — end to end against real PostgreSQL through the real
 * HTTP API, each run on its own throwaway database.
 *
 * Proven here, one subtest per behaviour:
 *  1. `POST …/questions/bulk-archive` archives exactly the selected rows and
 *     leaves the published snapshot of an exam that used them untouched, so a
 *     deleted question can never rewrite history; a foreign id refuses the whole
 *     batch (nothing archived), a repeated id is one question, and a malformed
 *     body is refused;
 *  2. `POST …/questions/bulk-publish` publishes the teacher's own questions once,
 *     reports an already-published one as a duplicate instead of publishing it
 *     twice, and refuses a question of another workspace without touching it;
 *  3. `POST …/assignments` with `studentIds` writes one assignment per student,
 *     reports a student who already holds the exam as skipped, refuses a student
 *     outside the workspace before storing anything, and refuses an out-of-range
 *     hour/minute;
 *  4. a student added to a class after the class assignment still receives it —
 *     the assignment is resolved for the class's current members, not frozen at
 *     creation time;
 *  5. the correct answer of a question travels back only after the server stored
 *     an answer for that same question, only when the assignment turned the
 *     option on, and a reload rebuilds the keys of answered questions only.
 *
 * The suites run against the compose stack from the api service:
 *   cd /app/backend
 *   DATABASE_URL_TEST="$(printf '%s' "$DATABASE_URL" | sed 's#/cmec$#/cmec_test#')" \
 *     node --test dist/test/bulk-bank-and-assignment.test.js
 * The suite creates and drops its own database, so it never touches the one the
 * running stack uses.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'bulk-bank-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'bulk-bank-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_bulk_bank_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('bulk bank operations, multi-student assignment and the per-question answer key', async (t) => {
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
    await admin.query('DROP DATABASE IF EXISTS ' + DB_NAME + ' WITH (FORCE)');
    await admin.end();
  });

  // ------------------------------------------------------------------ fixtures

  type Owner = { token: string; workspaceId: string; userId: string };

  async function teacher(name: string): Promise<Owner> {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('bulkbank');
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

  async function createClass(owner: Owner, name: string): Promise<string> {
    const res = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name }, owner.token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  async function createStudent(owner: Owner, fullName: string, classId: string | null, nationalCode: string) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName, nationalCode, password: 'Student123', ...(classId ? { classId } : {}) },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  async function signInStudent(nationalCode: string): Promise<string> {
    await helpers.resetAuthLimits(ctx);
    const res = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.accessToken as string;
  }

  let questionSeq = 0;
  /** One ordinary (non-CMQ) question in the teacher's own bank. */
  async function createQuestion(owner: Owner, text?: string): Promise<string> {
    questionSeq += 1;
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      {
        type: 'mcq',
        text: text || 'سؤال شمارهٔ ' + questionSeq + ' این آزمون آزمایشی است.',
        options: ['گزینهٔ الف', 'گزینهٔ ب', 'گزینهٔ ج', 'گزینهٔ د'],
        correct: 1,
        points: 10,
        subject: 'ریاضی',
        grade: 'ششم'
      },
      owner.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  /** A published exam holding exactly the given questions (10 points each). */
  async function publishExam(owner: Owner, title: string, questionIds: string[]): Promise<string> {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      {
        title,
        grade: 'ششم',
        subject: 'ریاضی',
        durationMinutes: 30,
        questions: questionIds.map((questionId) => ({ questionId, points: 20 / questionIds.length }))
      },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return created.body.id as string;
  }

  async function questionRows(ids: string[]) {
    return ctx.dataSource.query(
      'SELECT id, status, visibility, publish_status FROM questions WHERE id = ANY($1::uuid[]) ORDER BY id',
      [ids]
    );
  }

  // ------------------------------------------- 1. bulk delete of bank questions

  await t.test('1. bulk archive removes the selection and leaves the published snapshot untouched', async () => {
    const owner = await teacher('حذف گروهی');
    const q1 = await createQuestion(owner, 'حاصل ۲ + ۲ چند است؟');
    const q2 = await createQuestion(owner, 'حاصل ۳ + ۳ چند است؟');
    const examId = await publishExam(owner, 'آزمون منتشرشده', [q1, q2]);

    const archived = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/bulk-archive`,
      { ids: [q1, q2] },
      owner.token
    );
    assert.equal(archived.status, 201, JSON.stringify(archived.body));
    assert.equal(archived.body.archivedCount, 2);
    assert.deepEqual([...archived.body.ids].sort(), [q1, q2].sort());

    const rows = await questionRows([q1, q2]);
    assert.deepEqual(
      rows.map((row: any) => [row.status, row.visibility, row.publish_status]),
      [
        ['archived', 'private', 'private'],
        ['archived', 'private', 'private']
      ]
    );

    // The published exam keeps its own frozen copy: the questions it was built
    // from are gone from the bank, and every answer and report about that exam
    // still reads the text the student actually sat with.
    const examRows = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [examId]);
    const snapshot = examRows[0].published_snapshot;
    assert.deepEqual(
      snapshot.questions.map((question: any) => question.text),
      ['حاصل ۲ + ۲ چند است؟', 'حاصل ۳ + ۳ چند است؟']
    );

    // A repeated id is one question, not two removals.
    const q3 = await createQuestion(owner);
    const repeated = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/bulk-archive`,
      { ids: [q3, q3] },
      owner.token
    );
    assert.equal(repeated.status, 201, JSON.stringify(repeated.body));
    assert.equal(repeated.body.archivedCount, 1);

    // One id from another workspace refuses the whole batch: the valid question
    // of the batch must still be there, so a selection is never half-applied.
    const other = await teacher('مالک دیگر');
    const foreignId = await createQuestion(other);
    const q4 = await createQuestion(owner);
    const refused = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/bulk-archive`,
      { ids: [q4, foreignId] },
      owner.token
    );
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body?.error?.message || ''), /هیچ سؤالی حذف نشد/);
    const afterRefusal = await questionRows([q4, foreignId]);
    assert.deepEqual(
      afterRefusal.map((row: any) => row.status),
      ['active', 'active'],
      'nothing was archived by the refused batch'
    );

    // A malformed body is refused before anything is read.
    const empty = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/bulk-archive`,
      { ids: [] },
      owner.token
    );
    assert.equal(empty.status, 422, JSON.stringify(empty.body));
    const malformed = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/bulk-archive`,
      { ids: ['not-a-question-id'] },
      owner.token
    );
    assert.equal(malformed.status, 422, JSON.stringify(malformed.body));
  });

  // --------------------------------------- 2. bulk publish to the shared bank

  await t.test('2. bulk publish publishes once, reports duplicates and refuses a foreign question', async () => {
    const owner = await teacher('انتشار گروهی');
    const q1 = await createQuestion(owner);
    const q2 = await createQuestion(owner);

    const first = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/bulk-publish`,
      { ids: [q1, q2] },
      owner.token
    );
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.ok, true);
    assert.equal(first.body.publishedCount, 2);
    assert.equal(first.body.duplicateCount, 0);
    assert.equal(first.body.failedCount, 0);

    const publishedRows = await questionRows([q1, q2]);
    assert.deepEqual(
      publishedRows.map((row: any) => [row.publish_status, row.visibility]),
      [
        ['published', 'shared'],
        ['published', 'shared']
      ]
    );

    // Publishing the same selection again adds nothing: both rows are already in
    // the shared bank, and the answer says so instead of claiming a publication.
    const again = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/bulk-publish`,
      { ids: [q1, q2] },
      owner.token
    );
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.publishedCount, 0);
    assert.equal(again.body.duplicateCount, 2);

    // A question of another workspace is never published on this teacher's
    // behalf, and its own row is left exactly as it was.
    const other = await teacher('مالک بانک دیگر');
    const foreignId = await createQuestion(other);
    const mixed = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/bulk-publish`,
      { ids: [foreignId] },
      owner.token
    );
    assert.equal(mixed.status, 201, JSON.stringify(mixed.body));
    assert.equal(mixed.body.ok, false);
    assert.equal(mixed.body.publishedCount, 0);
    assert.equal(mixed.body.failedCount, 1);
    assert.match(String(mixed.body.failed[0].message), /در بانک شما نیست/);
    const foreignRow = await questionRows([foreignId]);
    assert.equal(foreignRow[0].publish_status, 'private', 'the foreign question was not published');
  });

  // ------------------------------------- 3. one exam to several students at once

  await t.test('3. a batch assignment writes one row per student and never twice', async () => {
    const owner = await teacher('تخصیص گروهی');
    const classroom = await createClass(owner, 'کلاس ششم ب');
    const s1 = await createStudent(owner, 'سارا احمدی', classroom, helpers.fixtureNationalCode(981001));
    const s2 = await createStudent(owner, 'نگار موسوی', classroom, helpers.fixtureNationalCode(981002));
    const examId = await publishExam(owner, 'آزمون گروهی', [await createQuestion(owner)]);

    const startsAt = '2026-01-01T09:00:00.000Z';
    const dueAt = '2026-01-01T10:00:00.000Z';
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, studentIds: [s1, s2], startsAt, dueAt, durationMinutes: 45, settings: { showAnswerAfterEachQuestion: true } },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.ok, true);
    assert.equal(created.body.created.length, 2);
    assert.deepEqual(created.body.skipped, []);

    const rows = await ctx.dataSource.query(
      'SELECT id, student_id, class_id, duration_minutes, settings FROM exam_assignments WHERE exam_id = $1 ORDER BY student_id',
      [examId]
    );
    assert.equal(rows.length, 2, 'one assignment row per selected student');
    assert.deepEqual(
      rows.map((row: any) => row.student_id).sort(),
      [s1, s2].sort()
    );
    rows.forEach((row: any) => {
      assert.equal(row.class_id, null, 'a per-student assignment carries no class');
      assert.equal(Number(row.duration_minutes), 45);
      assert.equal(row.settings.showAnswerAfterEachQuestion, true);
    });

    // The same selection again creates nothing and names both students as skipped.
    const repeated = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, studentIds: [s1, s2] },
      owner.token
    );
    assert.equal(repeated.status, 201, JSON.stringify(repeated.body));
    assert.equal(repeated.body.ok, false);
    assert.equal(repeated.body.created.length, 0);
    assert.equal(repeated.body.skipped.length, 2);
    const afterRepeat = await ctx.dataSource.query('SELECT count(*)::int AS n FROM exam_assignments WHERE exam_id = $1', [
      examId
    ]);
    assert.equal(Number(afterRepeat[0].n), 2, 'no duplicate row was created');

    // A student outside the workspace refuses the batch before anything is stored.
    const stranger = await teacher('معلم دیگر');
    const strangerClass = await createClass(stranger, 'کلاس دیگر');
    const outsider = await createStudent(stranger, 'دانش‌آموز بیرونی', strangerClass, helpers.fixtureNationalCode(981003));
    const withOutsider = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, studentIds: [outsider] },
      owner.token
    );
    assert.equal(withOutsider.status, 422, JSON.stringify(withOutsider.body));
    assert.match(String(withOutsider.body?.error?.message || ''), /فضای کاری نیستند|فضای کاری نیست/);

    // A class and a student list in one body is two different targets.
    const both = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, classId: classroom, studentIds: [s1] },
      owner.token
    );
    assert.equal(both.status, 422, JSON.stringify(both.body));

    // The hour/minute range is enforced on the server, not only in the picker.
    const badHour = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, classId: classroom, startsAt: '2026-01-01T24:10:00.000Z' },
      owner.token
    );
    assert.equal(badHour.status, 422, JSON.stringify(badHour.body));
    assert.match(String(badHour.body?.error?.message || ''), /ساعت باید بین/);
    const badMinute = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, classId: classroom, startsAt: '2026-01-01T10:60:00.000Z' },
      owner.token
    );
    assert.equal(badMinute.status, 422, JSON.stringify(badMinute.body));
  });

  // --------------------------- 4. a class assignment reaches a later member too

  await t.test('4. a student added to the class after the assignment still receives it', async () => {
    const owner = await teacher('عضو تازه');
    const classroom = await createClass(owner, 'کلاس ششم الف');
    const examId = await publishExam(owner, 'آزمون کلاس', [await createQuestion(owner)]);
    const assignment = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, classId: classroom },
      owner.token
    );
    assert.equal(assignment.status, 201, JSON.stringify(assignment.body));
    const assignmentId = assignment.body.id as string;

    // The student joins the class after the assignment was written.
    const code = helpers.fixtureNationalCode(981010);
    await createStudent(owner, 'امیر رضایی', classroom, code);
    const token = await signInStudent(code);

    const list = await helpers.api(ctx, 'GET', '/student/assignments', undefined, token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.length, 1, 'the class assignment is resolved for the current members');
    assert.equal(list.body[0].assignmentId, assignmentId);
    assert.equal(list.body[0].canStart, true);

    const started = await helpers.api(ctx, 'POST', `/student/assignments/${assignmentId}/start`, undefined, token);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.ok(started.body.attempt?.id, 'the new member can start the exam');
  });

  // ------------------------------------------ 5. the answer key after answering

  await t.test('5. the correct answer travels only for the answered question, and only when enabled', async () => {
    const owner = await teacher('پاسخ صحیح');
    const classroom = await createClass(owner, 'کلاس پاسخ');
    const q1 = await createQuestion(owner, 'کدام گزینه درست است؟');
    const q2 = await createQuestion(owner, 'کدام گزینه نادرست است؟');
    const examId = await publishExam(owner, 'آزمون پاسخ صحیح', [q1, q2]);

    const code = helpers.fixtureNationalCode(981020);
    await createStudent(owner, 'مریم کریمی', classroom, code);
    const token = await signInStudent(code);

    const on = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, classId: classroom, settings: { showAnswerAfterEachQuestion: true } },
      owner.token
    );
    assert.equal(on.status, 201, JSON.stringify(on.body));
    const started = await helpers.api(ctx, 'POST', `/student/assignments/${on.body.id}/start`, undefined, token);
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const attempt = started.body.attempt;
    const attemptId = attempt.id as string;
    const [first, second] = attempt.exam.questions;
    assert.equal(first.id, q1);
    assert.equal(second.id, q2);

    // The key arrives with the save of that question only.
    const saved = await helpers.api(
      ctx,
      'PUT',
      `/student/attempts/${attemptId}/answers/${q1}`,
      { answer: 1 },
      token
    );
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.answered, true);
    assert.equal(saved.body.correctAnswer.questionId, q1);
    assert.equal(saved.body.correctAnswer.text, 'گزینهٔ ب');

    // A reload rebuilds the key of the answered question — and of no other.
    const reloaded = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, token);
    assert.equal(reloaded.status, 200, JSON.stringify(reloaded.body));
    assert.deepEqual(reloaded.body.answeredIds, [q1]);
    assert.deepEqual(Object.keys(reloaded.body.revealedAnswers), [q1]);
    assert.equal(reloaded.body.revealedAnswers[q1].text, 'گزینهٔ ب');

    // A save the server refuses stores nothing, so it reveals nothing either:
    // the key never travels for a question the server did not accept.
    const rejected = await helpers.api(
      ctx,
      'PUT',
      `/student/attempts/${attemptId}/answers/${q2}`,
      { answer: 99 },
      token
    );
    assert.equal(rejected.status, 422, JSON.stringify(rejected.body));
    assert.equal(rejected.body?.correctAnswer, undefined, 'a refused save carries no key');
    const afterRejection = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, token);
    assert.deepEqual(Object.keys(afterRejection.body.revealedAnswers), [q1], 'the unanswered question revealed no key');

    // The default is off: the same exam under an assignment without the option
    // sends no key at all, neither on the save nor on a reload.
    const offCode = helpers.fixtureNationalCode(981021);
    await createStudent(owner, 'حسین نوری', classroom, offCode);
    const offToken = await signInStudent(offCode);
    const off = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, classId: classroom },
      owner.token
    );
    assert.equal(off.status, 201, JSON.stringify(off.body));
    assert.notEqual(off.body.id, on.body.id);
    const offStarted = await helpers.api(ctx, 'POST', `/student/assignments/${off.body.id}/start`, undefined, offToken);
    assert.equal(offStarted.status, 201, JSON.stringify(offStarted.body));
    const offAttemptId = offStarted.body.attempt.id as string;
    const offSaved = await helpers.api(
      ctx,
      'PUT',
      `/student/attempts/${offAttemptId}/answers/${q1}`,
      { answer: 1 },
      offToken
    );
    assert.equal(offSaved.status, 200, JSON.stringify(offSaved.body));
    assert.equal(offSaved.body.answered, true);
    assert.equal(offSaved.body.correctAnswer, null, 'an assignment without the option never sends a key');
    const offReloaded = await helpers.api(ctx, 'GET', `/student/attempts/${offAttemptId}`, undefined, offToken);
    assert.deepEqual(offReloaded.body.revealedAnswers, {});
  });
});
