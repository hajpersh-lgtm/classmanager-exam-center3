import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Exam versioning and approved replacement, end to end against real PostgreSQL.
 *
 * Proven here: a publication starts at version 1 and never rewrites it, a
 * re-publish with identical content creates no duplicate version, a real change
 * creates version 2 and notifies every receiving workspace, the notice is scoped
 * to its own workspace, and accepting builds a new independent draft while the
 * previous copy, its assignments, attempts, answers, grades and reports stay
 * exactly as they were. Rejecting changes nothing, and one teacher's decision
 * never touches another teacher's state.
 */
// The identity fixtures encrypt and HMAC the national code, so the keys have to
// exist before the helpers load. CI supplies no deployment secrets.
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'shared-versioning-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'shared-versioning-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_version_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('shared exam versioning — immutable versions, notices, approved replacement', async (t) => {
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

  async function teacher(name: string, firstName: string, lastName: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('version');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name,
      email,
      password,
      workspaceName: name + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName, lastName });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

  async function mcqQuestion(owner: { token: string; workspaceId: string }, text: string, correct = 1) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      { type: 'mcq', text, options: ['۳', '۴', '۵'], correct, points: 2, grade: 'ششم', subject: 'ریاضی' },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body;
  }

  async function publishExam(owner: { token: string; workspaceId: string }, body: Record<string, unknown>) {
    const response = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/shared-exams`, body, owner.token);
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body;
  }

  const designer = await teacher('Designer', 'سارا', 'کریمی');
  const receiver = await teacher('Receiver', 'رضا', 'احمدی');
  const decliner = await teacher('Decliner', 'مینا', 'رضایی');
  const editor = await teacher('Editor', 'کامران', 'نوری');
  const outsider = await teacher('Outsider', 'بابک', 'صادقی');

  const firstQuestion = await mcqQuestion(designer, 'حاصل ۲ + ۲ چند است؟');
  const sourceExam = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${designer.workspaceId}/exams`,
    {
      title: 'آزمون ریاضی پایه ششم',
      description: 'نسخه اول',
      grade: 'ششم',
      subject: 'ریاضی',
      durationMinutes: 25,
      questions: [{ questionId: firstQuestion.id, points: 2 }]
    },
    designer.token
  );
  assert.equal(sourceExam.status, 201, JSON.stringify(sourceExam.body));
  const sourceExamId = sourceExam.body.id as string;

  let entryId = '';
  let versionOneId = '';
  let receiverCopyId = '';
  let declinerCopyId = '';
  let editorCopyId = '';
  let receiverUpdateId = '';
  let declinerUpdateId = '';
  let editorUpdateId = '';
  let successorExamId = '';
  let attemptId = '';

  await t.test('the first publication is version 1', async () => {
    const published = await publishExam(designer, {
      examId: sourceExamId,
      field: 'ریاضی و فیزیک',
      chapter: 'عدد و رقم',
      topic: 'جمع',
      difficulty: 'متوسط'
    });
    entryId = published.id;
    assert.equal(published.version, 1);
    assert.equal(published.currentVersion, 1);
    assert.equal(published.versionCreated, true);

    const history = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}/versions`, undefined, designer.token);
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.equal(history.body.currentVersion, 1);
    assert.equal(history.body.items.length, 1);
    assert.equal(history.body.items[0].version, 1);
    assert.equal(history.body.items[0].current, true);
    versionOneId = history.body.items[0].id;
    assert.ok(versionOneId);

    // The public bank shows which version is published.
    const list = await helpers.api(ctx, 'GET', `/shared-exams?workspaceId=${receiver.workspaceId}`, undefined, receiver.token);
    const row = list.body.items.find((item: any) => item.id === entryId);
    assert.ok(row);
    assert.equal(row.currentVersion, 1);
  });

  await t.test('publishing the same content again creates no second version', async () => {
    const again = await publishExam(designer, { examId: sourceExamId });
    assert.equal(again.version, 1);
    assert.equal(again.versionCreated, false, 'an identical re-publish is not a new version');

    const rows = await ctx.dataSource.query('SELECT version FROM shared_exam_versions WHERE shared_exam_id = $1 ORDER BY version', [entryId]);
    assert.deepEqual(rows.map((row: any) => row.version), [1]);
  });

  await t.test('a concurrent duplicate publication still creates one version', async () => {
    const question2 = await mcqQuestion(designer, 'حاصل ۳ + ۳ چند است؟');
    const edited = await helpers.api(
      ctx,
      'PATCH',
      `/exams/${sourceExamId}`,
      {
        title: 'آزمون ریاضی پایه ششم — ویرایش دوم',
        // Version 2 has to total exactly 20 points: the receiver's copy of it
        // is published to their own students through the publish gate.
        questions: [
          { questionId: firstQuestion.id, points: 4 },
          { questionId: question2.id, points: 16 }
        ]
      },
      designer.token
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const [a, b] = await Promise.all([
      helpers.api(ctx, 'POST', `/workspaces/${designer.workspaceId}/shared-exams`, { examId: sourceExamId }, designer.token),
      helpers.api(ctx, 'POST', `/workspaces/${designer.workspaceId}/shared-exams`, { examId: sourceExamId }, designer.token)
    ]);
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.equal(b.status, 201, JSON.stringify(b.body));
    assert.equal(a.body.version, 2);
    assert.equal(b.body.version, 2, 'the second concurrent request reports the same version');
    const created = [a.body.versionCreated, b.body.versionCreated].filter(Boolean).length;
    assert.equal(created, 1, 'exactly one of the two requests created the version');

    const rows = await ctx.dataSource.query('SELECT version FROM shared_exam_versions WHERE shared_exam_id = $1 ORDER BY version', [entryId]);
    assert.deepEqual(rows.map((row: any) => row.version), [1, 2]);
  });

  await t.test('version 1 keeps its own frozen content after version 2 exists', async () => {
    const v1 = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}/versions/1`, undefined, designer.token);
    assert.equal(v1.status, 200, JSON.stringify(v1.body));
    assert.equal(v1.body.version, 1);
    assert.equal(v1.body.exam.title, 'آزمون ریاضی پایه ششم');
    assert.equal(v1.body.exam.questions.length, 1);
    assert.equal(v1.body.keys[0].points, 2);
    assert.equal(v1.body.currentVersion, 2);

    const v2 = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}/versions/2`, undefined, designer.token);
    assert.equal(v2.body.exam.questions.length, 2);
    assert.equal(v2.body.exam.title, 'آزمون ریاضی پایه ششم — ویرایش دوم');
    assert.equal(v2.body.keys[0].points, 4);
  });

  await t.test('the designer sees exactly what changed between two versions', async () => {
    const compared = await helpers.api(
      ctx,
      'GET',
      `/shared-exams/${entryId}/versions/compare?from=1&to=2`,
      undefined,
      designer.token
    );
    assert.equal(compared.status, 200, JSON.stringify(compared.body));
    const diff = compared.body.diff;
    assert.equal(diff.changed, true);
    assert.equal(diff.counts.added, 1, 'the new question is reported as added');
    assert.equal(diff.counts.modified, 1, 'the re-pointed question is reported as modified');
    assert.equal(diff.questions.added[0].text, 'حاصل ۳ + ۳ چند است؟');
    assert.equal(diff.questions.modified[0].changes[0].field, 'points');
    assert.equal(diff.questions.modified[0].changes[0].from, 2);
    assert.equal(diff.questions.modified[0].changes[0].to, 4);
    const titleChange = diff.meta.find((change: any) => change.field === 'title');
    assert.ok(titleChange, 'the title change is part of the comparison');
    assert.equal(titleChange.from, 'آزمون ریاضی پایه ششم');
  });

  await t.test('every receiving workspace gets its own notice of the new version', async () => {
    // Three teachers receive version 1 before version 2 exists — which they
    // did: version 1 was the only published version when they import.
    // Their receipts are made now against version 2, so make a separate entry
    // for the notice assertions below.
    const v1 = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}/versions/1`, undefined, designer.token);
    assert.equal(v1.status, 200);

    // Re-publish version 1's content as version 3 to give the receivers a real
    // pending notice: restore the exam to its first state, then publish.
    const restored = await helpers.api(
      ctx,
      'PATCH',
      `/exams/${sourceExamId}`,
      { title: 'آزمون ریاضی پایه ششم', questions: [{ questionId: firstQuestion.id, points: 2 }] },
      designer.token
    );
    assert.equal(restored.status, 200, JSON.stringify(restored.body));

    for (const owner of [receiver, decliner, editor]) {
      const received = await helpers.api(
        ctx,
        'POST',
        `/workspaces/${owner.workspaceId}/shared-exams/${entryId}/import`,
        {},
        owner.token
      );
      assert.equal(received.status, 201, JSON.stringify(received.body));
      assert.equal(received.body.alreadyImported, false);
      if (owner === receiver) receiverCopyId = received.body.examId;
      if (owner === decliner) declinerCopyId = received.body.examId;
      if (owner === editor) editorCopyId = received.body.examId;
    }

    const v3 = await publishExam(designer, { examId: sourceExamId, chapter: 'عدد و رقم' });
    assert.equal(v3.version, 3);
    assert.ok(v3.notifiedWorkspaces >= 3, 'one notice per receiving workspace');

    for (const owner of [receiver, decliner, editor]) {
      const notices = await helpers.api(ctx, 'GET', `/workspaces/${owner.workspaceId}/shared-updates`, undefined, owner.token);
      assert.equal(notices.status, 200, JSON.stringify(notices.body));
      const notice = notices.body.items.find((item: any) => item.sharedExamId === entryId && item.status === 'pending');
      assert.ok(notice, 'the receiving workspace sees the pending update');
      assert.equal(notice.fromVersion, 2);
      assert.equal(notice.toVersion, 3);
      assert.equal(notice.examTitle, 'آزمون ریاضی پایه ششم');
      assert.equal(notice.designerName, 'سارا کریمی');
      assert.ok(notice.publishedAt);
      if (owner === receiver) receiverUpdateId = notice.id;
      if (owner === decliner) declinerUpdateId = notice.id;
      if (owner === editor) editorUpdateId = notice.id;
    }
  });

  await t.test('the notice previews the new version with keys and a real comparison', async () => {
    const detail = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/shared-updates/${receiverUpdateId}`, undefined, receiver.token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.toVersion, 3);
    assert.equal(detail.body.exam.questions.length, 1);
    assert.equal(detail.body.keys[0].correct, 1, 'the answer key is part of the teacher preview');
    assert.equal(detail.body.previous.version, 2);
    assert.equal(detail.body.diff.changed, true);
    assert.equal(detail.body.diff.counts.removed, 1, 'the second question was removed again');
    assert.equal(detail.body.diff.questions.removed[0].text, 'حاصل ۳ + ۳ چند است؟');
    const titleChange = detail.body.diff.meta.find((change: any) => change.field === 'title');
    assert.ok(titleChange, 'the title change is reported');

    // The payload never carries the designer's private data.
    const raw = JSON.stringify(detail.body);
    for (const secret of ['nationalCode', 'phone', 'email', 'designerUserId']) {
      assert.equal(raw.includes(secret), false, `the notice leaked ${secret}`);
    }
  });

  await t.test('a teacher who already assigned the old copy keeps every student record', async () => {
    const classroom = await helpers.api(ctx, 'POST', `/workspaces/${receiver.workspaceId}/classes`, { name: 'کلاس دریافت‌کننده' }, receiver.token);
    assert.equal(classroom.status, 201, JSON.stringify(classroom.body));
    const studentNationalCode = helpers.fixtureNationalCode(880011);
    const student = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/students`,
      { fullName: 'دانش‌آموز دریافت‌کننده', classId: classroom.body.id, nationalCode: studentNationalCode, password: 'Student123' },
      receiver.token
    );
    assert.equal(student.status, 201, JSON.stringify(student.body));

    const published = await helpers.api(ctx, 'POST', `/exams/${receiverCopyId}/publish`, {}, receiver.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.status, 'published');

    const assignment = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/assignments`,
      { examId: receiverCopyId, classId: classroom.body.id },
      receiver.token
    );
    assert.equal(assignment.status, 201, JSON.stringify(assignment.body));

    const login = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode: studentNationalCode, password: 'Student123' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const studentToken = login.body.accessToken as string;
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
    // The received copy is version 2, whose first question the designer raised
    // to 4 points; the student is graded by the copy's own points.
    const graded = await ctx.dataSource.query('SELECT total FROM grading_records WHERE attempt_id = $1', [attemptId]);
    assert.equal(Number(graded[0].total), 4);
  });

  await t.test('the old copy can no longer be edited once it is published', async () => {
    const edited = await helpers.api(ctx, 'PATCH', `/exams/${receiverCopyId}`, { title: 'عنوان محلی' }, receiver.token);
    assert.equal(edited.status, 409, 'a published exam is history, not a draft');
  });

  await t.test('a teacher with a locally edited draft keeps those edits after accepting', async () => {
    const copy = await helpers.api(ctx, 'GET', `/exams/${editorCopyId}`, undefined, editor.token);
    assert.equal(copy.status, 200);
    const edited = await helpers.api(
      ctx,
      'PATCH',
      `/exams/${editorCopyId}`,
      { title: 'ویرایش محلی من', questions: [{ questionId: copy.body.questions[0].questionId, points: 7 }] },
      editor.token
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const accepted = await helpers.api(ctx, 'POST', `/workspaces/${editor.workspaceId}/shared-updates/${editorUpdateId}/accept`, {}, editor.token);
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.notEqual(accepted.body.examId, editorCopyId);

    const kept = await helpers.api(ctx, 'GET', `/exams/${editorCopyId}`, undefined, editor.token);
    assert.equal(kept.body.title, 'ویرایش محلی من', 'the local edits are untouched');
    assert.equal(kept.body.questions[0].points, 7, 'local changes are never merged or discarded');

    const fresh = await helpers.api(ctx, 'GET', `/exams/${accepted.body.examId}`, undefined, editor.token);
    assert.equal(fresh.body.title, 'آزمون ریاضی پایه ششم', 'the new copy comes from the published snapshot');
    assert.equal(fresh.body.questions[0].points, 2);
    assert.equal(fresh.body.status, 'draft', 'accepting never assigns or publishes anything');
    assert.equal(fresh.body.supersedesExamId, editorCopyId, 'the successor points at the copy it replaced');
  });

  await t.test('accepting creates an independent successor and changes no previous copy', async () => {
    const accepted = await helpers.api(ctx, 'POST', `/workspaces/${receiver.workspaceId}/shared-updates/${receiverUpdateId}/accept`, {}, receiver.token);
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    successorExamId = accepted.body.examId;
    assert.notEqual(successorExamId, receiverCopyId);
    assert.equal(accepted.body.status, 'draft');

    const successor = await helpers.api(ctx, 'GET', `/exams/${successorExamId}`, undefined, receiver.token);
    assert.equal(successor.status, 200);
    assert.equal(successor.body.status, 'draft');
    assert.equal(successor.body.title, 'آزمون ریاضی پایه ششم');
    assert.equal(successor.body.questions.length, 1);
    assert.equal(successor.body.supersedesExamId, receiverCopyId);

    // The previous copy and its student record are untouched.
    const previous = await helpers.api(ctx, 'GET', `/exams/${receiverCopyId}`, undefined, receiver.token);
    assert.equal(previous.body.status, 'published');
    // The copy the receiver holds came from version 2, so it keeps that title
    // and its own two questions; accepting changed neither.
    assert.equal(previous.body.title, 'آزمون ریاضی پایه ششم — ویرایش دوم');
    const grading = await ctx.dataSource.query('SELECT total FROM grading_records WHERE attempt_id = $1', [attemptId]);
    assert.equal(Number(grading[0].total), 4, 'the graded record keeps its score');
    const stored = await ctx.dataSource.query('SELECT snapshot FROM exam_attempts WHERE id = $1', [attemptId]);
    assert.equal(stored[0].snapshot.title, 'آزمون ریاضی پایه ششم — ویرایش دوم');
    assert.equal(stored[0].snapshot.questions.length, 2, 'the attempt keeps its own snapshot');

    // The received-copy list shows both, with the newest marked as latest.
    const mine = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/shared-exams`, undefined, receiver.token);
    const copies = mine.body.imports.filter((item: any) => item.sourceSharedExamId === entryId);
    assert.equal(copies.length, 2);
    assert.equal(copies[0].examId, successorExamId);
    assert.equal(copies[0].versionNumber, 3);
    assert.equal(copies[0].latest, true);
    assert.equal(copies[1].examId, receiverCopyId);
    assert.equal(copies[1].latest, false);
    assert.equal(copies[1].pendingUpdate, false);
  });

  await t.test('accepting twice is idempotent and concurrent accepts agree', async () => {
    const [a, b] = await Promise.all([
      helpers.api(ctx, 'POST', `/workspaces/${receiver.workspaceId}/shared-updates/${receiverUpdateId}/accept`, {}, receiver.token),
      helpers.api(ctx, 'POST', `/workspaces/${receiver.workspaceId}/shared-updates/${receiverUpdateId}/accept`, {}, receiver.token)
    ]);
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.equal(b.status, 201, JSON.stringify(b.body));
    assert.equal(a.body.examId, successorExamId);
    assert.equal(b.body.examId, successorExamId, 'a retried acceptance returns the same successor');

    const count = await ctx.dataSource.query(
      'SELECT count(*)::int AS count FROM exams WHERE workspace_id = $1 AND source_shared_exam_id = $2',
      [receiver.workspaceId, entryId]
    );
    assert.equal(Number(count[0].count), 2, 'exactly two copies exist: the original and its successor');
  });

  await t.test('editing the new copy never changes the designer’s published version', async () => {
    const copy = await helpers.api(ctx, 'GET', `/exams/${successorExamId}`, undefined, receiver.token);
    const edited = await helpers.api(
      ctx,
      'PATCH',
      `/exams/${successorExamId}`,
      { title: 'نسخه ویرایش‌شده من', questions: [{ questionId: copy.body.questions[0].questionId, points: 9 }] },
      receiver.token
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const version = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}/versions/3`, undefined, designer.token);
    assert.equal(version.status, 200);
    assert.equal(version.body.exam.title, 'آزمون ریاضی پایه ششم');
    assert.equal(version.body.exam.questions.length, 1);
  });

  await t.test('rejecting changes nothing and never affects another teacher', async () => {
    const declined = await helpers.api(ctx, 'POST', `/workspaces/${decliner.workspaceId}/shared-updates/${declinerUpdateId}/decline`, {}, decliner.token);
    assert.equal(declined.status, 201, JSON.stringify(declined.body));
    assert.equal(declined.body.status, 'declined');

    const copy = await helpers.api(ctx, 'GET', `/exams/${declinerCopyId}`, undefined, decliner.token);
    assert.equal(copy.status, 200);
    assert.equal(copy.body.status, 'draft', 'the held copy stays exactly as it was');
    assert.equal(copy.body.title, 'آزمون ریاضی پایه ششم — ویرایش دوم');

    const mine = await helpers.api(ctx, 'GET', `/workspaces/${decliner.workspaceId}/shared-exams`, undefined, decliner.token);
    assert.equal(mine.body.imports.length, 1, 'a rejection creates no successor copy');
    assert.equal(mine.body.imports[0].pendingUpdate, false);

    // Another workspace's accepted state is untouched by this decision.
    const receiverNotices = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/shared-updates`, undefined, receiver.token);
    const receiverNotice = receiverNotices.body.items.find((item: any) => item.id === receiverUpdateId);
    assert.equal(receiverNotice.status, 'accepted');

    // A declined notice cannot be accepted later.
    const late = await helpers.api(ctx, 'POST', `/workspaces/${decliner.workspaceId}/shared-updates/${declinerUpdateId}/accept`, {}, decliner.token);
    assert.equal(late.status, 409);
  });

  await t.test('the designer sees the real reach and decisions of each version', async () => {
    const history = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}/versions`, undefined, designer.token);
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.equal(history.body.items.length, 3);
    const v3 = history.body.items.find((item: any) => item.version === 3);
    assert.ok(v3);
    assert.equal(v3.current, true);
    assert.ok(v3.received >= 3, 'three workspaces received this version');
    assert.ok(v3.accepted >= 2, 'two workspaces accepted it');
    assert.ok(v3.declined >= 1, 'one workspace declined it');
  });

  await t.test('no workspace can read or accept another workspace’s notice', async () => {
    const foreignRead = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/shared-updates/${receiverUpdateId}`, undefined, outsider.token);
    assert.equal(foreignRead.status, 403);

    const foreignList = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/shared-updates`, undefined, outsider.token);
    assert.equal(foreignList.status, 403);

    const foreignAccept = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/shared-updates/${receiverUpdateId}/accept`,
      {},
      outsider.token
    );
    assert.equal(foreignAccept.status, 403);

    // Even inside its own workspace a teacher cannot pull another workspace's
    // notice into it: the path workspace and the notice must agree.
    const wrongWorkspace = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${outsider.workspaceId}/shared-updates/${declinerUpdateId}/accept`,
      {},
      outsider.token
    );
    assert.equal(wrongWorkspace.status, 404);

    // Only the publishing workspace can read the version history and comparison.
    const foreignHistory = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}/versions`, undefined, receiver.token);
    assert.equal(foreignHistory.status, 403);
    const foreignCompare = await helpers.api(ctx, 'GET', `/shared-exams/${entryId}/versions/compare?from=1&to=3`, undefined, receiver.token);
    assert.equal(foreignCompare.status, 403);
    const foreignPublish = await helpers.api(ctx, 'POST', `/workspaces/${outsider.workspaceId}/shared-exams`, { examId: sourceExamId }, outsider.token);
    assert.equal(foreignPublish.status, 404, 'another workspace’s exam is never published');
  });

  await t.test('withdrawing and removing the publication keeps every copy and version', async () => {
    const withdrawn = await helpers.api(ctx, 'POST', `/shared-exams/${entryId}/withdraw`, {}, designer.token);
    assert.equal(withdrawn.status, 201, JSON.stringify(withdrawn.body));
    assert.equal(withdrawn.body.status, 'withdrawn');

    const removed = await helpers.api(ctx, 'DELETE', `/shared-exams/${entryId}`, undefined, designer.token);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));

    const copy = await helpers.api(ctx, 'GET', `/exams/${receiverCopyId}`, undefined, receiver.token);
    assert.equal(copy.status, 200, 'the received copy survives the source removal');
    const successor = await helpers.api(ctx, 'GET', `/exams/${successorExamId}`, undefined, receiver.token);
    assert.equal(successor.status, 200);

    const grading = await ctx.dataSource.query('SELECT total FROM grading_records WHERE attempt_id = $1', [attemptId]);
    assert.equal(Number(grading[0].total), 4, 'the student record keeps its score');

    const mine = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/shared-exams`, undefined, receiver.token);
    const copies = mine.body.imports.filter((item: any) => item.sourceSharedExamId === entryId);
    assert.equal(copies.length, 2, 'both received copies keep their provenance');
    assert.equal(copies[0].sourceStatus, 'removed');

    const notices = await helpers.api(ctx, 'GET', `/workspaces/${receiver.workspaceId}/shared-updates`, undefined, receiver.token);
    const notice = notices.body.items.find((item: any) => item.id === receiverUpdateId);
    assert.equal(notice.status, 'accepted', 'the notice history survives the removal');
    assert.equal(notice.successorExamId, successorExamId);

    const versions = await ctx.dataSource.query('SELECT count(*)::int AS count FROM shared_exam_versions WHERE shared_exam_id = $1', [entryId]);
    assert.equal(Number(versions[0].count), 3, 'the version history is intact');
  });

  await t.test('the audit trail records publication, acceptance and rejection', async () => {
    const actions = await ctx.dataSource.query(
      `SELECT action, count(*)::int AS count FROM audit_events WHERE workspace_id = ANY($1::uuid[]) GROUP BY action`,
      [[designer.workspaceId, receiver.workspaceId, decliner.workspaceId, editor.workspaceId]]
    );
    const byAction = new Map<string, number>(actions.map((row: any) => [String(row.action), Number(row.count)]));
    assert.ok((byAction.get('exam.published_to_bank') || 0) >= 1, 'first publication is audited');
    assert.ok((byAction.get('exam.bank_version_published') || 0) >= 1, 'a new version is audited');
    assert.ok((byAction.get('exam.shared_update_accepted') || 0) >= 1, 'acceptance is audited');
    assert.ok((byAction.get('exam.shared_update_declined') || 0) >= 1, 'rejection is audited');

    // The audit metadata never carries an answer key or a national code.
    const rows = await ctx.dataSource.query(
      `SELECT metadata FROM audit_events WHERE action IN ('exam.shared_update_accepted', 'exam.shared_update_declined')`
    );
    rows.forEach((row: any) => {
      const raw = JSON.stringify(row.metadata);
      assert.equal(raw.includes('nationalCode'), false);
      assert.equal(raw.includes('correct'), false);
    });
  });
});
