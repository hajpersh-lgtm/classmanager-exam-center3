import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';

/**
 * D1 — the workspace backup carries the student answer sheets, and a restore
 * puts every answer back on its own attempt and question.
 *
 * Everything here runs against a real PostgreSQL database through the real HTTP
 * API: the export is produced by the server, the rows are removed, and the
 * restore is the server's own import endpoint. Nothing is mocked, so the
 * assertions read what the database and the grading endpoints actually return.
 */
// Both keys are set unconditionally (like the integration suite): the server
// validates the HMAC key length, and a short inherited value would fail here
// instead of exercising the restore.
process.env.NATIONAL_CODE_HMAC_KEY = 'restore-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = 'restore-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_restore_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('workspace restore — student answers survive export and import', async (t) => {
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

  const api = helpers.api;

  /** An approved teacher with their own workspace and a working session. */
  async function teacher(label: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('restore');
    const password = 'Secret12345';
    const registered = await api(ctx, 'POST', '/auth/teacher/register', {
      name: label,
      email,
      password,
      workspaceName: label + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const userId = registered.body.user.id as string;
    await helpers.activateTeacherFixture(ctx, userId, registered.body.workspace.id);
    const login = await api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { userId, workspaceId: registered.body.workspace.id as string, token: login.body.accessToken as string };
  }

  /**
   * A complete workspace: class, student, question bank, a published exam, an
   * assignment and a started attempt — built only through the public API.
   */
  async function scenario(label: string, drafts: any[]) {
    const owner = await teacher(label);
    const cls = await api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name: label + ' class' }, owner.token);
    assert.equal(cls.status, 201, JSON.stringify(cls.body));

    const nationalCode = helpers.uniqueNationalCode();
    const password = 'Student123';
    const student = await api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName: label + ' student', classId: cls.body.id, nationalCode, password },
      owner.token
    );
    assert.equal(student.status, 201, JSON.stringify(student.body));
    const login = await api(ctx, 'POST', '/auth/student/login', { nationalCode, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const studentToken = login.body.accessToken as string;

    const questions: any[] = [];
    for (const draft of drafts) {
      const created = await api(ctx, 'POST', `/workspaces/${owner.workspaceId}/questions`, draft, owner.token);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      questions.push(created.body);
    }

    const exam = await api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      {
        title: label + ' exam',
        durationMinutes: 30,
        questions: questions.map((question) => ({ questionId: question.id, points: Number(question.points) || 1 }))
      },
      owner.token
    );
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    assert.equal((await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, owner.token)).status, 201);
    const assignment = await api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId: exam.body.id, classId: cls.body.id },
      owner.token
    );
    assert.equal(assignment.status, 201, JSON.stringify(assignment.body));
    const started = await api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, studentToken);
    assert.equal(started.status, 201, JSON.stringify(started.body));

    return {
      teacher: owner,
      classId: cls.body.id as string,
      studentId: student.body.id as string,
      studentToken,
      questions,
      examId: exam.body.id as string,
      assignmentId: assignment.body.id as string,
      attemptId: started.body.attempt.id as string
    };
  }

  async function saveAnswer(token: string, attemptId: string, questionId: string, value: unknown) {
    const res = await api(ctx, 'PUT', `/student/attempts/${attemptId}/answers/${questionId}`, { answer: value }, token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }

  const imported = async (workspaceId: string, token: string, backup: any) =>
    api(ctx, 'POST', `/workspaces/${workspaceId}/import`, { backup, confirm: true }, token);

  /**
   * An exported file turned into the unsigned version 2 shape these cases need:
   * a backup taken before the manifest existed, or a file a workspace manager
   * edited by hand. A signed version 3 file can not be edited — its manifest
   * detects that — so these cases downgrade it first, which is exactly the file
   * an attacker would present.
   */
  const unsigned = (file: any) => {
    const copy = JSON.parse(JSON.stringify(file));
    copy.version = 2;
    delete copy.manifest;
    return copy;
  };

  const answersOf = (attemptIds: string[]) =>
    ctx.dataSource.query(
      `SELECT attempt_id, question_id, answer, flagged FROM exam_answers
        WHERE attempt_id = ANY($1::uuid[]) ORDER BY question_id`,
      [attemptIds]
    );

  // ------------------------------------------------------------ the fixture

  // Publishing needs a score table of exactly 20 points in whole quarters, so
  // the three questions are marked 6 + 6 + 8.
  const owner = await scenario('owner', [
    { type: 'mcq', text: '۲ + ۲ = ?', options: ['۳', '۴'], correct: 1, points: 6 },
    { type: 'multi', text: 'کدام گزینه‌ها زوج‌اند؟', options: ['۲', '۳', '۴'], correctIndexes: [0, 2], points: 6 },
    { type: 'essay', text: 'انرژی جنبشی را توضیح دهید.', points: 8 }
  ]);
  const [mcq, multi, essay] = owner.questions;
  const essayText = 'انرژی جنبشی به جرم و مربع سرعت بستگی دارد.';

  await saveAnswer(owner.studentToken, owner.attemptId, mcq.id, 1);
  await saveAnswer(owner.studentToken, owner.attemptId, multi.id, [0, 2]);
  await saveAnswer(owner.studentToken, owner.attemptId, essay.id, essayText);
  const submitted = await api(ctx, 'POST', `/student/attempts/${owner.attemptId}/submit`, {}, owner.studentToken);
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  const graded = await api(ctx, 'PATCH', `/submissions/${owner.attemptId}/grade`, { scores: { '2': 8 } }, owner.teacher.token);
  assert.equal(graded.status, 200, JSON.stringify(graded.body));
  assert.equal(graded.body.score, 20);
  assert.equal((await api(ctx, 'POST', `/submissions/${owner.attemptId}/finalize`, {}, owner.teacher.token)).status, 201);

  // A second, still-running attempt proves the resume path too.
  const liveExam = await api(
    ctx,
    'POST',
    `/workspaces/${owner.teacher.workspaceId}/exams`,
    { title: 'live exam', durationMinutes: 30, questions: [{ questionId: mcq.id, points: 20 }] },
    owner.teacher.token
  );
  assert.equal(liveExam.status, 201, JSON.stringify(liveExam.body));
  assert.equal((await api(ctx, 'POST', `/exams/${liveExam.body.id}/publish`, {}, owner.teacher.token)).status, 201);
  const liveAssignment = await api(
    ctx,
    'POST',
    `/workspaces/${owner.teacher.workspaceId}/assignments`,
    { examId: liveExam.body.id, classId: owner.classId },
    owner.teacher.token
  );
  assert.equal(liveAssignment.status, 201, JSON.stringify(liveAssignment.body));
  const liveStart = await api(ctx, 'POST', `/student/assignments/${liveAssignment.body.id}/start`, {}, owner.studentToken);
  assert.equal(liveStart.status, 201, JSON.stringify(liveStart.body));
  const liveAttemptId = liveStart.body.attempt.id as string;
  await saveAnswer(owner.studentToken, liveAttemptId, mcq.id, 1);

  // A second workspace, so a crafted file can be checked against a foreign sheet.
  const stranger = await scenario('stranger', [{ type: 'mcq', text: '۱ + ۱ = ?', options: ['۱', '۲'], correct: 1, points: 20 }]);
  const strangerQuestion = stranger.questions[0];
  await saveAnswer(stranger.studentToken, stranger.attemptId, strangerQuestion.id, 0);

  const ownerAttempts = [owner.attemptId, liveAttemptId];

  await t.test('the export carries every answer with its attempt and question', async () => {
    const exported = await api(ctx, 'GET', `/workspaces/${owner.teacher.workspaceId}/export`, undefined, owner.teacher.token);
    assert.equal(exported.status, 200);
    assert.ok(Array.isArray(exported.body.answers), 'the backup has an answers section');
    assert.equal(exported.body.answers.length, 4);

    const find = (attemptId: string, questionId: string) =>
      exported.body.answers.find((row: any) => row.attemptId === attemptId && row.questionId === questionId);
    assert.equal(find(owner.attemptId, mcq.id)?.answer, 1);
    assert.deepEqual(find(owner.attemptId, multi.id)?.answer, [0, 2]);
    assert.equal(find(owner.attemptId, essay.id)?.answer, essayText);
    assert.equal(find(liveAttemptId, mcq.id)?.answer, 1);
    // Only this workspace's sheets travel.
    assert.equal(find(stranger.attemptId, strangerQuestion.id), undefined);
  });

  await t.test('restore puts every answer back on its own attempt and question', async () => {
    const exported = await api(ctx, 'GET', `/workspaces/${owner.teacher.workspaceId}/export`, undefined, owner.teacher.token);
    await ctx.dataSource.query('DELETE FROM exam_answers WHERE attempt_id = ANY($1::uuid[])', [ownerAttempts]);
    const gone = await api(ctx, 'GET', `/student/attempts/${liveAttemptId}`, undefined, owner.studentToken);
    assert.deepEqual(gone.body.answers, {}, 'the sheet really is empty before the restore');

    const restored = await imported(owner.teacher.workspaceId, owner.teacher.token, exported.body);
    assert.equal(restored.status, 201, JSON.stringify(restored.body));
    assert.equal(restored.body.imported.answers, 4);

    const rows = await answersOf(ownerAttempts);
    assert.equal(rows.length, 4);
    const essayRow = rows.find((row: any) => row.question_id === essay.id && row.attempt_id === owner.attemptId);
    assert.equal(essayRow.answer, essayText, 'the free-text answer keeps its exact wording');
    const multiRow = rows.find((row: any) => row.question_id === multi.id);
    assert.deepEqual(multiRow.answer, [0, 2], 'the structured answer keeps its shape');
    const mcqRow = rows.find((row: any) => row.question_id === mcq.id && row.attempt_id === owner.attemptId);
    assert.equal(mcqRow.answer, 1);

    // The student's own attempt view is rebuilt from the restored rows.
    const resumed = await api(ctx, 'GET', `/student/attempts/${liveAttemptId}`, undefined, owner.studentToken);
    assert.equal(resumed.status, 200);
    assert.deepEqual(resumed.body.answers, { [mcq.id]: 1 });
  });

  await t.test('the grading view and the grading pipeline see the restored answers', async () => {
    const sheet = await api(ctx, 'GET', `/submissions/${owner.attemptId}`, undefined, owner.teacher.token);
    assert.equal(sheet.status, 200);
    assert.equal(sheet.body.score, 20, 'the restored score is untouched');
    assert.equal(sheet.body.gradingStatus, 'finalized');
    assert.equal(sheet.body.status, 'graded', 'the attempt status is untouched');
    const byQuestion = new Map<string, any>(sheet.body.questions.map((row: any) => [row.questionId, row]));
    assert.equal(byQuestion.get(mcq.id).answer, 1);
    assert.equal(byQuestion.get(mcq.id).answerText, '۴');
    assert.deepEqual(byQuestion.get(multi.id).answer, [0, 2]);
    assert.equal(byQuestion.get(multi.id).answerText, '۲ / ۴');
    assert.equal(byQuestion.get(essay.id).answer, essayText);
    assert.equal(byQuestion.get(essay.id).answerText, essayText);

    // Submitting the live attempt grades it from the restored rows.
    const submitted = await api(ctx, 'POST', `/student/attempts/${liveAttemptId}/submit`, {}, owner.studentToken);
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
    const liveSheet = await api(ctx, 'GET', `/submissions/${liveAttemptId}`, undefined, owner.teacher.token);
    assert.equal(liveSheet.body.score, 20, 'the restored answer was graded as correct');
    assert.equal(liveSheet.body.questions[0].answer, 1);
    assert.equal(liveSheet.body.questions[0].answerText, '۴');
  });

  await t.test('importing the same backup twice never duplicates an answer', async () => {
    const exported = await api(ctx, 'GET', `/workspaces/${owner.teacher.workspaceId}/export`, undefined, owner.teacher.token);
    const again = await imported(owner.teacher.workspaceId, owner.teacher.token, exported.body);
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.imported.answers, 0);
    const rows = await answersOf(ownerAttempts);
    assert.equal(rows.length, 4);
  });

  await t.test('a merge restore keeps the answer already on the server', async () => {
    const exported = await api(ctx, 'GET', `/workspaces/${owner.teacher.workspaceId}/export`, undefined, owner.teacher.token);
    await ctx.dataSource.query('UPDATE exam_answers SET answer = $1::jsonb WHERE attempt_id = $2 AND question_id = $3', [
      '0',
      owner.attemptId,
      mcq.id
    ]);
    const merged = await imported(owner.teacher.workspaceId, owner.teacher.token, exported.body);
    assert.equal(merged.status, 201, JSON.stringify(merged.body));
    assert.equal(merged.body.imported.answers, 0, 'nothing is re-inserted over an existing answer');
    const rows = await ctx.dataSource.query(
      'SELECT answer FROM exam_answers WHERE attempt_id = $1 AND question_id = $2',
      [owner.attemptId, mcq.id]
    );
    assert.equal(rows[0].answer, 0, 'the local answer wins and is never overwritten');

    await ctx.dataSource.query('UPDATE exam_answers SET answer = $1::jsonb WHERE attempt_id = $2 AND question_id = $3', [
      '1',
      owner.attemptId,
      mcq.id
    ]);
  });

  await t.test('a backup made before the fix still imports and deletes nothing', async () => {
    const exported = await api(ctx, 'GET', `/workspaces/${owner.teacher.workspaceId}/export`, undefined, owner.teacher.token);
    const legacy = unsigned(exported.body);
    delete legacy.answers;
    const result = await imported(owner.teacher.workspaceId, owner.teacher.token, legacy);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.imported.answers, 0);
    const rows = await answersOf(ownerAttempts);
    assert.equal(rows.length, 4, 'an existing answer sheet is never removed');
    assert.equal(rows.find((row: any) => row.question_id === essay.id).answer, essayText);
  });

  await t.test('an answer for another workspace’s attempt is refused', async () => {
    const exported = await api(ctx, 'GET', `/workspaces/${owner.teacher.workspaceId}/export`, undefined, owner.teacher.token);
    const crafted = unsigned(exported.body);
    crafted.answers.push({
      id: randomUUID(),
      attemptId: stranger.attemptId,
      questionId: strangerQuestion.id,
      answer: 1,
      flagged: false
    });
    await ctx.dataSource.query('DELETE FROM exam_answers WHERE attempt_id = ANY($1::uuid[])', [ownerAttempts]);

    const result = await imported(owner.teacher.workspaceId, owner.teacher.token, crafted);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.imported.answers, 4, 'only this workspace’s own answers are restored');
    assert.ok(result.body.imported.rejected >= 1, 'the foreign row is reported as rejected');

    const foreign = await answersOf([stranger.attemptId]);
    assert.equal(foreign.length, 1, 'the other workspace’s sheet is untouched');
    assert.equal(foreign[0].answer, 0);
    assert.equal((await answersOf(ownerAttempts)).length, 4);
  });

  await t.test('a failing import rolls the whole restore back', async () => {
    const exported = await api(ctx, 'GET', `/workspaces/${owner.teacher.workspaceId}/export`, undefined, owner.teacher.token);
    const broken = unsigned(exported.body);
    const newClassId = randomUUID();
    broken.classes.push({ id: newClassId, workspaceId: owner.teacher.workspaceId, name: 'Rolled back class' });
    // The students insert happens before the answers: an id that is not a uuid
    // aborts the transaction mid-file, so nothing may survive from this import.
    broken.students.push({ id: 'not-a-uuid', workspaceId: owner.teacher.workspaceId, fullName: 'Broken row' });
    await ctx.dataSource.query('DELETE FROM exam_answers WHERE attempt_id = ANY($1::uuid[])', [ownerAttempts]);

    const result = await imported(owner.teacher.workspaceId, owner.teacher.token, broken);
    assert.ok(result.status >= 400, `the import is refused (${result.status})`);

    const classes = await ctx.dataSource.query('SELECT id FROM classes WHERE id = $1', [newClassId]);
    assert.equal(classes.length, 0, 'a row written before the failure is rolled back');
    assert.equal((await answersOf(ownerAttempts)).length, 0, 'the answer insert is rolled back too');

    const repaired = await imported(owner.teacher.workspaceId, owner.teacher.token, exported.body);
    assert.equal(repaired.status, 201, JSON.stringify(repaired.body));
    assert.equal((await answersOf(ownerAttempts)).length, 4);
  });
});
