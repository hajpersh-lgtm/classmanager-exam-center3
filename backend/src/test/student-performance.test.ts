import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * «عملکرد من» — the student's own performance overview, end to end against real
 * PostgreSQL on its own throwaway database.
 *
 * Proven here: only released (and not withdrawn) results feed the analysis; an
 * unfinished, unreleased or withdrawn sheet is counted honestly and left out of
 * the numbers; correct/wrong/blank/manual answers are separated; a question with
 * an incomplete taxonomy is never attributed to an "unknown" topic; the trend
 * only claims a direction with enough exams; suggestions come from measured
 * buckets; a corrected mark updates the analysis; the same exam is never counted
 * twice; a student can never read another student's performance, and a student
 * of two teachers sees each workspace and can narrow to one.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'performance-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'performance-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://cmec:cmec@localhost:55432/cmec_test';
const DB_NAME = `cmec_performance_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('student performance — released results only, taxonomy analysis and isolation', async (t) => {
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

  async function teacher(name: string, firstName: string, lastName: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('performance');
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
      userId: registered.body.user.id as string,
      workspaceName: name + ' workspace'
    };
  }

  type Owner = { token: string; workspaceId: string; userId: string; workspaceName: string };

  async function createQuestion(owner: Owner, payload: Record<string, unknown>) {
    const created = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/questions`, payload, owner.token);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body;
  }

  async function createExam(owner: Owner, title: string, questionIds: Array<{ questionId: string; points: number }>) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      { title, grade: 'ششم', subject: 'ریاضی', durationMinutes: 30, questions: questionIds },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return created.body;
  }

  async function assign(owner: Owner, examId: string, classId: string) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId, classId },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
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
      const saved = await helpers.api(
        ctx,
        'PUT',
        `/student/attempts/${attemptId}/answers/${questionId}`,
        { answer },
        student.token
      );
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
    }
    if (!submit) return attemptId;
    const done = await helpers.api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, student.token);
    assert.equal(done.status, 201, JSON.stringify(done.body));
    return attemptId;
  }

  async function finalizeAndRelease(owner: Owner, attemptId: string, scores?: Record<string, number>) {
    if (scores) {
      const graded = await helpers.api(ctx, 'PATCH', `/submissions/${attemptId}/grade`, { scores }, owner.token);
      assert.equal(graded.status, 200, JSON.stringify(graded.body));
    }
    const finalized = await helpers.api(ctx, 'POST', `/submissions/${attemptId}/finalize`, {}, owner.token);
    assert.equal(finalized.status, 201, JSON.stringify(finalized.body));
    const released = await helpers.api(ctx, 'POST', `/submissions/${attemptId}/release`, {}, owner.token);
    assert.equal(released.status, 201, JSON.stringify(released.body));
  }

  async function performance(token: string, query = '') {
    const response = await helpers.api(ctx, 'GET', '/student/performance' + query, undefined, token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  }

  const owner = await teacher('Performance Teacher', 'زهرا', 'محمدی');
  const other = await teacher('Second Teacher', 'رضا', 'کاظمی');

  const classA = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/classes`,
    { name: 'ششم الف', grade: 'ششم' },
    owner.token
  );
  assert.equal(classA.status, 201, JSON.stringify(classA.body));
  const classB = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${other.workspaceId}/classes`,
    { name: 'ششم ب', grade: 'ششم' },
    other.token
  );
  assert.equal(classB.status, 201, JSON.stringify(classB.body));

  const q1 = await createQuestion(owner, {
    type: 'mcq',
    text: 'حاصل ۱/۲ + ۱/۴ چند است؟',
    options: ['۳/۴', '۲/۶', '۱/۶', '۲/۴'],
    correct: 0,
    points: 2,
    subject: 'ریاضی',
    grade: 'ششم',
    chapter: 'کسرها',
    topic: 'جمع کسرها'
  });
  const q2 = await createQuestion(owner, {
    type: 'mcq',
    text: 'حاصل ۰٫۳ × ۲ چند است؟',
    options: ['۰٫۵', '۰٫۶', '۶', '۰٫۰۶'],
    correct: 1,
    points: 2,
    subject: 'ریاضی',
    grade: 'ششم',
    chapter: 'اعشار',
    topic: 'ضرب اعشاری'
  });
  const q3 = await createQuestion(owner, {
    type: 'tf',
    text: 'محیط مربع با ضلع ۳ برابر ۱۲ است.',
    correct: true,
    points: 2,
    subject: 'علوم',
    grade: 'ششم',
    chapter: 'گرما',
    topic: 'انتقال گرما'
  });
  // Deliberately without subject/chapter/topic: an incomplete taxonomy must never
  // be attributed to an "unknown" topic.
  const untagged = await createQuestion(owner, {
    type: 'mcq',
    text: 'حاصل ۲ × ۲ چند است؟',
    options: ['۳', '۴', '۵', '۶'],
    correct: 1,
    points: 2
  });
  const essay = await createQuestion(owner, {
    type: 'essay',
    text: 'محیط یک مثلث را توضیح دهید.',
    points: 4,
    subject: 'ریاضی',
    grade: 'ششم',
    chapter: 'هندسه',
    topic: 'محیط'
  });

  // A published exam must total exactly 20 points. exam1 spreads them evenly
  // over its five questions (5 × 4), so every percentage below is the same as
  // it would be on a 10-point exam. exam2/exam3 have three questions, so the
  // total is 7 + 6.5 + 6.5 — q1, the question this student always answers,
  // carries 7 and a sheet with only q1 right scores 35%.
  const exam1 = await createExam(owner, 'آزمون جامع', [
    { questionId: q1.id, points: 4 },
    { questionId: q2.id, points: 4 },
    { questionId: q3.id, points: 4 },
    { questionId: untagged.id, points: 4 },
    { questionId: essay.id, points: 4 }
  ]);
  const exam2 = await createExam(owner, 'آزمون دوم', [
    { questionId: q1.id, points: 7 },
    { questionId: q2.id, points: 6.5 },
    { questionId: q3.id, points: 6.5 }
  ]);
  const exam3 = await createExam(owner, 'آزمون سوم', [
    { questionId: q1.id, points: 7 },
    { questionId: q2.id, points: 6.5 },
    { questionId: q3.id, points: 6.5 }
  ]);
  const exam4 = await createExam(owner, 'آزمون ناتمام', [{ questionId: q1.id, points: 20 }]);
  const exam5 = await createExam(owner, 'آزمون تصحیح‌نشده', [{ questionId: q1.id, points: 20 }]);

  const assignment1 = await assign(owner, exam1.id, classA.body.id);
  const assignment2 = await assign(owner, exam2.id, classA.body.id);
  const assignment3 = await assign(owner, exam3.id, classA.body.id);
  const assignment4 = await assign(owner, exam4.id, classA.body.id);
  const assignment5 = await assign(owner, exam5.id, classA.body.id);

  const student = await createStudent(owner, 'سارا احمدی', classA.body.id);
  const classmate = await createStudent(owner, 'مینا رضایی', classA.body.id);
  const empty = await createStudent(owner, 'نیما کریمی', classA.body.id);

  // ------------------------------------------- 1. a student with no attempts

  const emptyReport = await performance(empty.token);
  assert.equal(emptyReport.summary.attempts, 0);
  assert.equal(emptyReport.summary.analyzable, 0);
  assert.equal(emptyReport.summary.averagePercentage, null);
  assert.deepEqual(emptyReport.timeline, []);
  assert.deepEqual(emptyReport.exams, []);
  assert.equal(emptyReport.trend.available, false);
  assert.match(emptyReport.trend.message, /منتشرشده/);
  assert.match(emptyReport.recommendations.note, /پیشنهاد/);

  // ------------------- 2. an attempt that is still open and one left unreleased

  const inProgress = await runAttempt(student, assignment4.id, { [q1.id]: 0 }, false);
  assert.ok(inProgress);
  const attempt5 = await runAttempt(student, assignment5.id, { [q1.id]: 0 });
  // Finalized but never released: a real result the student may not see yet.
  const finalizedOnly = await helpers.api(ctx, 'POST', `/submissions/${attempt5}/finalize`, {}, owner.token);
  assert.equal(finalizedOnly.status, 201, JSON.stringify(finalizedOnly.body));

  // ------------------------ 3. one corrected exam, not yet released by teacher

  const attempt1 = await runAttempt(student, assignment1.id, {
    [q1.id]: 0,
    [q2.id]: 0,
    // A correct answer on the question that has no taxonomy at all.
    [untagged.id]: 1,
    [essay.id]: 'محیط مثلث مجموع سه ضلع است.'
  });
  const beforeRelease = await performance(student.token);
  assert.equal(beforeRelease.summary.attempts, 3, 'every attempt is counted, including the unfinished one');
  assert.equal(beforeRelease.summary.inProgress, 1);
  assert.equal(beforeRelease.summary.pendingManual, 1);
  assert.equal(beforeRelease.summary.analyzable, 0, 'an unreleased sheet is never analysed');
  assert.deepEqual(beforeRelease.timeline, []);
  assert.match(beforeRelease.notes.join(' '), /منتشر نشده/);

  // The essay is worth 4 of the exam's 20 points; the teacher awards it fully.
  await finalizeAndRelease(owner, attempt1, { 4: 4 });

  const firstRelease = await performance(student.token);
  assert.equal(firstRelease.summary.analyzable, 1);
  assert.equal(firstRelease.summary.graded, 2, 'both corrected sheets count as corrected, only the released one is analysed');
  assert.equal(firstRelease.summary.averagePercentage, 60, '12 of 20 points');
  assert.equal(firstRelease.summary.averageSuccessRate, 50, '2 correct out of 4 gradable questions');
  assert.equal(firstRelease.summary.correct, 2);
  assert.equal(firstRelease.summary.wrong, 1);
  assert.equal(firstRelease.summary.blank, 1);
  assert.equal(firstRelease.summary.manual, 1, 'the essay is counted but never as correct/incorrect');
  assert.equal(firstRelease.exams[0].percentage, 60);
  assert.equal(firstRelease.exams[0].examTitle, 'آزمون جامع');
  assert.equal(firstRelease.timeline.length, 1);
  assert.equal(firstRelease.trend.available, false, 'one exam cannot show a trend');
  assert.match(firstRelease.trend.message, /دست‌کم/);

  // An incomplete taxonomy is reported, never bucketed as "unknown".
  assert.equal(firstRelease.taxonomy.missing.topic, 1);
  assert.equal(firstRelease.taxonomy.missing.subject, 1);
  assert.ok(
    firstRelease.taxonomy.topics.every((row: any) => row.name && row.name !== 'نامعلوم'),
    'no unknown bucket is created'
  );
  assert.deepEqual(firstRelease.strengths.topics, [], 'one question is not enough to call a topic strong');
  assert.deepEqual(firstRelease.weaknesses.topics, []);
  assert.deepEqual(firstRelease.recommendations.items, [], 'no suggestion from a single-sample topic');
  assert.match(firstRelease.recommendations.note, /نمونه/);
  assert.match(firstRelease.taxonomy.limitations.join(' '), /مبحث/);

  // ---------------------------------------- 4. more exams: averages and trend

  const attempt2 = await runAttempt(student, assignment2.id, {
    [q1.id]: 0,
    [q2.id]: 1,
    [q3.id]: true
  });
  await finalizeAndRelease(owner, attempt2);

  const attempt3 = await runAttempt(student, assignment3.id, {
    [q1.id]: 0,
    [q2.id]: 0,
    [q3.id]: false
  });
  await finalizeAndRelease(owner, attempt3);

  const threeExams = await performance(student.token);
  assert.equal(threeExams.summary.analyzable, 3);
  assert.equal(threeExams.summary.averagePercentage, 65, '(60 + 100 + 35) / 3');
  assert.equal(threeExams.timeline.length, 3);
  assert.deepEqual(
    threeExams.timeline.map((point: any) => point.examTitle),
    ['آزمون جامع', 'آزمون دوم', 'آزمون سوم'],
    'the timeline is chronological'
  );
  assert.equal(threeExams.trend.available, true);
  assert.equal(threeExams.trend.samples, 3);
  assert.equal(threeExams.trend.delta, -25);
  assert.equal(threeExams.trend.direction, 'down');
  assert.match(threeExams.trend.message, /افت/);

  const topic = (name: string) => threeExams.taxonomy.topics.find((row: any) => row.name === name);
  assert.equal(topic('جمع کسرها').samples, 3);
  assert.equal(topic('جمع کسرها').accuracy, 100);
  assert.equal(topic('ضرب اعشاری').accuracy, 33.3);
  assert.equal(topic('انتقال گرما').accuracy, 33.3);
  assert.equal(topic('محیط').samples, 0, 'a manually graded question has no accuracy');
  assert.ok(
    threeExams.strengths.topics.some((row: any) => row.name === 'جمع کسرها'),
    'a well-answered topic is a strength'
  );
  assert.ok(
    threeExams.weaknesses.topics.some((row: any) => row.name === 'ضرب اعشاری'),
    'a weak topic is named'
  );
  assert.ok(
    threeExams.recommendations.items.some((item: any) => item.title.indexOf('ضرب اعشاری') >= 0),
    'a measured weakness becomes a suggestion'
  );
  assert.ok(
    threeExams.recommendations.items.some((item: any) => item.title.indexOf('جمع کسرها') >= 0),
    'a measured strength is encouraged'
  );

  // The unfinished attempt is still only counted, never analysed.
  assert.equal(threeExams.summary.inProgress, 1);
  assert.equal(threeExams.summary.pendingRelease, 1, 'the finalized but unreleased sheet is reported');
  assert.equal(threeExams.summary.submitted, 4, 'the unreleased sheet is counted as submitted, never as analysed');

  // ---------------------------- 5. a corrected mark updates the analysis again

  const reopened = await helpers.api(ctx, 'POST', `/submissions/${attempt1}/reopen`, {}, owner.token);
  assert.equal(reopened.status, 201, JSON.stringify(reopened.body));
  const withdrawn = await performance(student.token);
  assert.equal(withdrawn.summary.analyzable, 2, 'a withdrawn release leaves the analysis');
  assert.match(withdrawn.notes.join(' '), /پس گرفته/);

  await finalizeAndRelease(owner, attempt1, { 4: 0 });
  const corrected = await performance(student.token);
  assert.equal(corrected.summary.analyzable, 3);
  const correctedFirst = corrected.exams.find((row: any) => row.examTitle === 'آزمون جامع');
  assert.equal(correctedFirst.score, 8, 'the corrected essay score is reflected (8 of 20 without it)');
  assert.equal(correctedFirst.percentage, 40);
  assert.equal(corrected.summary.averagePercentage, 58.3, '(40 + 100 + 35) / 3');

  // ------------------------------- 6. a second teacher: real multi-workspace

  await ctx.dataSource.query(
    `INSERT INTO student_enrollments (student_id, workspace_id, class_id, status, requested_at, approved_at)
     VALUES ($1, $2, $3, 'active', now(), now())`,
    [student.id, other.workspaceId, classB.body.id]
  );

  const physicsQuestion = await createQuestion(other, {
    type: 'mcq',
    text: 'نور در کدام محیط سریع‌تر حرکت می‌کند؟',
    options: ['خلأ', 'آب', 'شیشه', 'الماس'],
    correct: 0,
    points: 2,
    subject: 'فیزیک',
    grade: 'ششم',
    chapter: 'نور',
    topic: 'بازتاب'
  });
  const otherExam = await createExam(other, 'آزمون فیزیک', [{ questionId: physicsQuestion.id, points: 20 }]);
  const otherAssignment = await assign(other, otherExam.id, classB.body.id);
  const otherAttempt = await runAttempt(student, otherAssignment.id, { [physicsQuestion.id]: 0 });
  await finalizeAndRelease(other, otherAttempt);

  const bothWorkspaces = await performance(student.token);
  assert.equal(bothWorkspaces.summary.analyzable, 4, 'the second workspace is part of the student own history');
  assert.ok(
    bothWorkspaces.exams.some((row: any) => row.workspaceName === other.workspaceName),
    'the exam of the second teacher is listed'
  );

  const onlySecond = await performance(student.token, `?workspaceId=${other.workspaceId}`);
  assert.equal(onlySecond.summary.analyzable, 1);
  assert.ok(onlySecond.exams.every((row: any) => row.workspaceName === other.workspaceName));

  const onlyFirst = await performance(student.token, `?workspaceId=${owner.workspaceId}`);
  assert.equal(onlyFirst.summary.analyzable, 3);

  const foreign = await helpers.api(
    ctx,
    'GET',
    `/student/performance?workspaceId=${owner.workspaceId}`,
    undefined,
    classmate.token
  );
  assert.equal(foreign.status, 200, 'a student may only narrow to their own workspace');
  assert.equal(foreign.body.summary.analyzable, 0, 'and never sees another student results through it');

  // ----------------------------- 7. isolation between students and roles

  const classmateAttempt = await runAttempt(classmate, assignment2.id, {
    [q1.id]: 0,
    [q2.id]: 0,
    [q3.id]: false
  });
  await finalizeAndRelease(owner, classmateAttempt);
  const classmateReport = await performance(classmate.token);
  assert.equal(classmateReport.summary.analyzable, 1);
  assert.equal(classmateReport.summary.correct, 1);

  const stillStudent = await performance(student.token);
  assert.equal(stillStudent.summary.analyzable, 4, 'another student result never leaks into this history');
  const ownSecond = stillStudent.exams.find((row: any) => row.examTitle === 'آزمون دوم');
  assert.equal(ownSecond.correct, 3, 'this student own answer sheet is the one analysed, not the classmate one');

  const injected = await performance(student.token, `?studentId=${classmate.id}`);
  assert.equal(injected.summary.analyzable, stillStudent.summary.analyzable, 'a student id in the request is ignored');
  assert.deepEqual(
    injected.exams.map((row: any) => row.attemptId),
    stillStudent.exams.map((row: any) => row.attemptId)
  );

  assert.equal(
    (await helpers.api(ctx, 'GET', '/student/performance', undefined, owner.token)).status,
    403,
    'a teacher session cannot open the student performance'
  );
  assert.equal((await helpers.api(ctx, 'GET', '/student/performance')).status, 401);
  assert.equal(
    (await helpers.api(ctx, 'GET', '/student/performance?workspaceId=00000000-0000-4000-8000-000000000000', undefined, student.token))
      .status,
    404,
    'a workspace the student does not belong to is not found'
  );

  // -------------------------------- 8. the same exam is never counted twice

  const secondSitting = await assign(owner, exam1.id, classA.body.id);
  const attempt1Again = await runAttempt(student, secondSitting.id, {
    [q1.id]: 0,
    [q2.id]: 1,
    [q3.id]: true,
    [untagged.id]: 1,
    [essay.id]: 'پاسخ دوم'
  });
  await finalizeAndRelease(owner, attempt1Again, { 4: 4 });

  const deduped = await performance(student.token);
  assert.equal(deduped.summary.analyzable, 4, 'one exam is one point of the history');
  assert.equal(
    deduped.exams.filter((row: any) => row.examTitle === 'آزمون جامع').length,
    1,
    'the repeated sitting does not add a second exam'
  );
  assert.equal(deduped.exams.find((row: any) => row.examTitle === 'آزمون جامع').percentage, 100, 'the latest sitting is kept');
  assert.match(deduped.notes.join(' '), /تلاش تکراری/);
  assert.equal(deduped.summary.attempts, 7, 'five own exams, the second sitting and the other teacher exam');

  // --------------------------------------- 9. reading never mutates the data

  const before = await ctx.dataSource.query(
    'SELECT count(*)::int AS n FROM published_results WHERE withdrawn_at IS NULL'
  );
  await performance(student.token);
  const after = await ctx.dataSource.query(
    'SELECT count(*)::int AS n FROM published_results WHERE withdrawn_at IS NULL'
  );
  assert.equal(after[0].n, before[0].n, 'the overview is read-only');
  const snapshot = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [exam1.id]);
  assert.ok(snapshot[0].published_snapshot, 'the published snapshot is untouched');
});
