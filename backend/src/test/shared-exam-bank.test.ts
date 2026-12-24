import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The shared exam bank («بانک آزمون همکاران»), end to end against real
 * PostgreSQL. It runs on its own throwaway database, so it never touches the
 * main integration suite's schema and can run alongside it.
 *
 * Proven here: publishing freezes a copy, another teacher previews and receives
 * it, both sides stay independent in either direction, a received copy
 * publishes to its own students, and withdrawing or deleting the source never
 * changes a copy or an existing student record.
 */
// The identity fixtures encrypt and HMAC the national code, so the keys have to
// exist before the helpers load. CI supplies no deployment secrets.
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'shared-bank-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'shared-bank-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://cmec@localhost:55432/cmec_test';
const DB_NAME = `cmec_shared_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('shared exam bank — publish, preview, receive, stay independent', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  // The helpers read these when they load, so they must be set before the import.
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

  async function teacher(name: string, firstName: string, lastName: string, displayName?: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('bank');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name,
      email,
      password,
      workspaceName: name + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName, lastName, displayName });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

  async function mcqQuestion(owner: { token: string; workspaceId: string }, text: string) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      { type: 'mcq', text, options: ['۳', '۴'], correct: 1, points: 2, grade: 'ششم', subject: 'ریاضی' },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body;
  }

  const designer = await teacher('Designer', 'سارا', 'کریمی');
  const receiver = await teacher('Receiver', 'رضا', 'احمدی');
  const outsider = await teacher('Outsider', 'مینا', 'رضایی');

  const question = await mcqQuestion(designer, 'حاصل ۲ + ۲ چند است؟');
  const exam = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/exams`,
    { title: 'آزمون ریاضی پایه ششم', description: 'آزمون آزمایشی', grade: 'ششم', subject: 'ریاضی', durationMinutes: 25, questions: [{ questionId: question.id, points: 2 }] },
    designer.token
  );
  assert.equal(exam.status, 201, JSON.stringify(exam.body));
  const sourceExamId = exam.body.id as string;

  let entryId = '';
  let copyExamId = '';
  let attemptId = '';
  let studentToken = '';

  await t.test('a teacher publishes their own exam to the bank', async () => {
    const published = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${designer.workspaceId}/shared-exams`,
      { examId: sourceExamId, field: 'ریاضی و فیزیک', chapter: 'عدد و رقم', topic: 'جمع', difficulty: 'متوسط', description: 'آزمون کوتاه جمع' },
      designer.token
    );
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.questionCount, 1);
    assert.equal(published.body.totalScore, 2);
    assert.equal(published.body.designer.name, 'سارا کریمی');
    assert.equal(published.body.status, 'published');
    entryId = published.body.id;
  });

  await t.test('the bank hides the designer’s private data', async () => {
    const list = await helpers.api(ctx, 'GET', `/shared-exams?workspaceId=${receiver.workspaceId}`, undefined, receiver.token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const row = list.body.items.find((item: any) => item.id === entryId);
    assert.ok(row, 'the published exam is in the bank');
    assert.equal(row.designer.name, 'سارا کریمی');
    const raw = JSON.stringify(list.body);
    for (const secret of ['nationalCode', 'phone', 'email', 'designerUserId', 'workspaceId']) {
      assert.equal(raw.includes(`"${secret}"`), false, `bank list leaked ${secret}`);
    }
    const detail = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}`, undefined, receiver.token);
    assert.equal(detail.status, 200);
    assert.equal(JSON.stringify(detail.body).includes('nationalCode'), false);
    assert.equal(JSON.stringify(detail.body).includes('@example.com'), false);
  });

  await t.test('the bank shows the display name, never the real first + last name', async () => {
    const penName = await teacher('PenName', 'زهرا', 'مخفی‌کننده', 'دبیر ناشناس');
    const question = await mcqQuestion(penName, 'حاصل ۵ + ۵ چند است؟');
    const exam = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${penName.workspaceId}/exams`,
      { title: 'آزمون با نام نمایشی', grade: 'پنجم', subject: 'ریاضی', durationMinutes: 10, questions: [{ questionId: question.id, points: 1 }] },
      penName.token
    );
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    const published = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${penName.workspaceId}/shared-exams`,
      { examId: exam.body.id, difficulty: 'آسان' },
      penName.token
    );
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.designer.name, 'دبیر ناشناس');
    // The receiving teacher sees the same display name in the bank list, and
    // the real first + last name never leaves the designer's account.
    const list = await helpers.api(ctx, 'GET', `/shared-exams?workspaceId=${receiver.workspaceId}`, undefined, receiver.token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const row = list.body.items.find((item: any) => item.id === published.body.id);
    assert.ok(row, 'the display-name exam is in the bank');
    assert.equal(row.designer.name, 'دبیر ناشناس');
    assert.equal(JSON.stringify(list.body).includes('زهرا مخفی‌کننده'), false, 'the real first + last name leaked to the bank');
    // A bank search by the display name still finds the exam.
    const search = await helpers.api(
      ctx,
      'GET',
      `/shared-exams?workspaceId=${receiver.workspaceId}&q=${encodeURIComponent('ناشناس')}`,
      undefined,
      receiver.token
    );
    assert.equal(search.status, 200, JSON.stringify(search.body));
    assert.ok(search.body.items.some((item: any) => item.id === published.body.id), 'searching the display name finds the exam');
  });

  await t.test('the full question text and answer key are previewed before receiving', async () => {
    const detail = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}?workspaceId=${receiver.workspaceId}`, undefined, receiver.token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.exam.questions.length, 1);
    assert.equal(detail.body.exam.questions[0].text, 'حاصل ۲ + ۲ چند است؟');
    assert.equal(detail.body.keys[0].correct, 1);
    assert.deepEqual(detail.body.keys[0].options, ['۳', '۴']);
    assert.equal(detail.body.imported, false);
  });

  await t.test('a private exam is neither listed nor readable by another workspace', async () => {
    const draftQuestion = await mcqQuestion(designer, 'سؤال خصوصی');
    const draft = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${designer.workspaceId}/exams`,
      { title: 'آزمون خصوصی', questions: [{ questionId: draftQuestion.id, points: 1 }] },
      designer.token
    );
    assert.equal(draft.status, 201);
    const list = await helpers.api(ctx, 'GET', '/shared-exams', undefined, receiver.token);
    assert.equal(list.body.items.some((item: any) => item.title === 'آزمون خصوصی'), false);
    const read = await helpers.api(ctx, 'GET', `/exams/${draft.body.id}`, undefined, receiver.token);
    assert.equal(read.status, 403, 'a workspace id in the path is never enough to read a foreign exam');
  });

  await t.test('receiving the exam creates an independent, editable draft', async () => {
    const received = await helpers.api(ctx, 'POST', `/workspaces/${receiver.workspaceId}/shared-exams/${entryId}/import`, {}, receiver.token);
    assert.equal(received.status, 201, JSON.stringify(received.body));
    assert.equal(received.body.alreadyImported, false);
    copyExamId = received.body.examId;

    const copy = await helpers.api(ctx, 'GET', `/exams/${copyExamId}`, undefined, receiver.token);
    assert.equal(copy.status, 200);
    assert.equal(copy.body.status, 'draft');
    assert.equal(copy.body.title, 'آزمون ریاضی پایه ششم');
    assert.equal(copy.body.durationMinutes, 25);
    assert.equal(copy.body.questions.length, 1);
    assert.equal(copy.body.questions[0].points, 2);
    assert.notEqual(copy.body.questions[0].questionId, question.id, 'the copy owns brand-new questions');

    const again = await helpers.api(ctx, 'POST', `/workspaces/${receiver.workspaceId}/shared-exams/${entryId}/import`, {}, receiver.token);
    assert.equal(again.status, 201);
    assert.equal(again.body.alreadyImported, true);
    assert.equal(again.body.examId, copyExamId);

    const mine = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/shared-exams`, undefined, receiver.token);
    assert.equal(mine.body.imports.length, 1);
    assert.equal(mine.body.imports[0].sourceSharedExamId, entryId);
    assert.equal(mine.body.published.length, 0);
  });

  await t.test('editing the copy never changes the bank entry', async () => {
    const copy = await helpers.api(ctx, 'GET', `/exams/${copyExamId}`, undefined, receiver.token);
    const edited = await helpers.api(
      ctx,
      'PATCH',
      `/exams/${copyExamId}`,
      // The copy has to total exactly 20 points before it can be published to
      // the receiver's own students.
      { title: 'آزمون ویرایش‌شده من', questions: [{ questionId: copy.body.questions[0].questionId, points: 20 }] },
      receiver.token
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.title, 'آزمون ویرایش‌شده من');
    assert.equal(edited.body.questions[0].points, 20);

    const detail = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}`, undefined, designer.token);
    assert.equal(detail.body.title, 'آزمون ریاضی پایه ششم');
    assert.equal(detail.body.totalScore, 2);
    assert.equal(detail.body.keys[0].points, 2);
  });

  await t.test('editing the source exam never changes the bank entry or a received copy', async () => {
    const question2 = await mcqQuestion(designer, 'حاصل ۳ + ۳ چند است؟');
    const editedSource = await helpers.api(
      ctx,
      'PATCH',
      `/exams/${sourceExamId}`,
      { title: 'آزمون اصلی ویرایش‌شده', questions: [{ questionId: question2.id, points: 9 }] },
      designer.token
    );
    assert.equal(editedSource.status, 200, JSON.stringify(editedSource.body));

    const detail = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}`, undefined, receiver.token);
    assert.equal(detail.body.title, 'آزمون ریاضی پایه ششم', 'the frozen bank entry ignores source edits');

    const copy = await helpers.api(ctx, 'GET', `/exams/${copyExamId}`, undefined, receiver.token);
    assert.equal(copy.body.questions[0].points, 20, 'the received copy keeps the teacher’s own points');
  });

  await t.test('a teacher cannot act on another workspace’s bank entry', async () => {
    const foreignPublish = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${outsider.workspaceId}/shared-exams`,
      { examId: sourceExamId },
      outsider.token
    );
    assert.equal(foreignPublish.status, 404, 'another workspace’s exam is never published');

    const foreignWithdraw = await helpers.api(ctx, 'POST', `/shared-exams/${entryId}/withdraw`, {}, outsider.token);
    assert.equal(foreignWithdraw.status, 403, 'only the publishing workspace can withdraw');

    const foreignRemove = await helpers.api(ctx, 'DELETE', `/shared-exams/${entryId}`, undefined, outsider.token);
    assert.equal(foreignRemove.status, 403);

    const foreignImport = await helpers.api(ctx, 'POST', `/workspaces/${receiver.workspaceId}/shared-exams/${entryId}/import`, {}, outsider.token);
    assert.equal(foreignImport.status, 403, 'importing needs a manager role in the receiving workspace');
  });

  await t.test('publishing validates the exam and the bank metadata', async () => {
    const empty = await helpers.api(ctx, 'POST', `/workspaces/${designer.workspaceId}/exams`, { title: 'بدون سؤال' }, designer.token);
    assert.equal(empty.status, 201);
    const noQuestions = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${designer.workspaceId}/shared-exams`,
      { examId: empty.body.id },
      designer.token
    );
    assert.equal(noQuestions.status, 422, 'an exam without questions never enters the bank');

    const badDifficulty = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${designer.workspaceId}/shared-exams`,
      { examId: sourceExamId, difficulty: 'خیلی سخت' },
      designer.token
    );
    assert.equal(badDifficulty.status, 422);

    const foreignExam = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${designer.workspaceId}/shared-exams`,
      { examId: copyExamId },
      designer.token
    );
    assert.equal(foreignExam.status, 404, 'a copy of another workspace is not publishable here');
  });

  await t.test('a received copy publishes to its own students', async () => {
    const classroom = await helpers.api(ctx, 'POST', `/workspaces/${receiver.workspaceId}/classes`, { name: 'کلاس دریافت‌کننده' }, receiver.token);
    assert.equal(classroom.status, 201);
    // The production sign-in contract is national code + password; the legacy
    // teacher-chosen username is a migration flag this suite never turns on.
    const studentNationalCode = helpers.fixtureNationalCode(770001);
    const student = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/students`,
      { fullName: 'دانش‌آموز دریافت‌کننده', classId: classroom.body.id, nationalCode: studentNationalCode, password: 'Student123' },
      receiver.token
    );
    assert.equal(student.status, 201, JSON.stringify(student.body));

    const published = await helpers.api(ctx, 'POST', `/exams/${copyExamId}/publish`, {}, receiver.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.status, 'published');
    assert.equal(published.body.snapshot.totalScore, 20);

    const assignment = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/assignments`,
      { examId: copyExamId, classId: classroom.body.id },
      receiver.token
    );
    assert.equal(assignment.status, 201, JSON.stringify(assignment.body));

    const login = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode: studentNationalCode, password: 'Student123' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    studentToken = login.body.accessToken;
    const start = await helpers.api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, studentToken);
    assert.equal(start.status, 201, JSON.stringify(start.body));
    attemptId = start.body.attempt.id;

    const answer = await helpers.api(
      ctx,
      'PUT',
      `/student/attempts/${attemptId}/answers/${start.body.attempt.exam.questions[0].id}`,
      { answer: 1 },
      studentToken
    );
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const submit = await helpers.api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, studentToken);
    assert.equal(submit.status, 201, JSON.stringify(submit.body));
    const graded = await ctx.dataSource.query('SELECT total FROM grading_records WHERE attempt_id = $1', [attemptId]);
    assert.equal(Number(graded[0].total), 20, 'the received copy grades with its own points');
  });

  await t.test('withdrawing and removing the source leaves the copy and the record intact', async () => {
    const withdrawn = await helpers.api(ctx, 'POST', `/shared-exams/${entryId}/withdraw`, {}, designer.token);
    assert.equal(withdrawn.status, 201, JSON.stringify(withdrawn.body));
    assert.equal(withdrawn.body.status, 'withdrawn');

    const list = await helpers.api(ctx, 'GET', '/shared-exams', undefined, receiver.token);
    assert.equal(list.body.items.some((item: any) => item.id === entryId), false, 'a withdrawn entry leaves the bank');

    const hidden = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}`, undefined, receiver.token);
    assert.equal(hidden.status, 403, 'a withdrawn entry is visible only to its own workspace');

    const removed = await helpers.api(ctx, 'DELETE', `/shared-exams/${entryId}`, undefined, designer.token);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));

    const copy = await helpers.api(ctx, 'GET', `/exams/${copyExamId}`, undefined, receiver.token);
    assert.equal(copy.status, 200, 'the received copy survives the source removal');
    assert.equal(copy.body.title, 'آزمون ویرایش‌شده من');

    const preview = await helpers.api(ctx, 'GET', `/exams/${copyExamId}/preview`, undefined, receiver.token);
    assert.equal(preview.body.exam.questions[0].text, 'حاصل ۲ + ۲ چند است؟');
    assert.equal(preview.body.exam.totalScore, 20);

    const grading = await ctx.dataSource.query('SELECT total FROM grading_records WHERE attempt_id = $1', [attemptId]);
    assert.equal(Number(grading[0].total), 20, 'the student record keeps its score');
    const stored = await ctx.dataSource.query('SELECT snapshot FROM exam_attempts WHERE id = $1', [attemptId]);
    assert.equal(stored[0].snapshot.title, 'آزمون ویرایش‌شده من', 'the attempt keeps its own snapshot');
    assert.equal(stored[0].snapshot.questions[0].text, 'حاصل ۲ + ۲ چند است؟');
    const attempt = await helpers.api(ctx, 'GET', `/student/attempts/${attemptId}`, undefined, studentToken);
    assert.equal(attempt.status, 200);
    assert.equal(attempt.body.exam.title, 'آزمون ویرایش‌شده من');

    const mine = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/shared-exams`, undefined, receiver.token);
    assert.equal(mine.body.imports.length, 1);
    assert.equal(mine.body.imports[0].sourceStatus, 'removed', 'the provenance row keeps the source state after removal');
    assert.equal(mine.body.imports[0].examTitle, 'آزمون ویرایش‌شده من');
  });
});
