import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * Exam analytics, end to end against real PostgreSQL on its own throwaway
 * database.
 *
 * Proven here: the class summary (mean, median, extremes, distribution and
 * participation) is computed from submitted answer sheets only, the per-question
 * analysis counts correct/incorrect/unanswered answers and names the weak topic,
 * the per-student analysis links every answer to its taxonomy and to that
 * student's own previous exam, the teaching plan only suggests measured
 * weaknesses, and a teacher can never read another workspace's analytics.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'analytics-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'analytics-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_analytics_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('exam analytics — class, question, student and teaching analysis', async (t) => {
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

  async function teacher(name: string, firstName: string, lastName: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('analytics');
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

  type Owner = { token: string; workspaceId: string; userId: string };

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

  // ------------------------------------------------------------------ fixtures

  const owner = await teacher('Analytics Teacher', 'زهرا', 'محمدی');
  const outsider = await teacher('Other Teacher', 'رضا', 'کاظمی');

  const classA = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name: 'ششم الف', grade: 'ششم' }, owner.token);
  const classB = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name: 'ششم ب', grade: 'ششم' }, owner.token);
  assert.equal(classA.status, 201, JSON.stringify(classA.body));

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
    subject: 'ریاضی',
    grade: 'ششم',
    chapter: 'هندسه',
    topic: 'محیط'
  });

  // A previous exam of the same class, so the trend has a real history.
  const historyQuestion = await createQuestion(owner, {
    type: 'mcq',
    text: 'حاصل ۲ + ۲ چند است؟',
    options: ['۳', '۴', '۵', '۶'],
    correct: 1,
    points: 2,
    subject: 'ریاضی',
    grade: 'ششم',
    chapter: 'عدد',
    topic: 'جمع'
  });
  // One question carrying the whole 20 points: publishing requires exactly 20.
  const historyExam = await createExam(owner, 'آزمون پایه', [{ questionId: historyQuestion.id, points: 20 }]);
  const historyAssignment = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/assignments`,
    { examId: historyExam.id, classId: classA.body.id },
    owner.token
  );
  assert.equal(historyAssignment.status, 201, JSON.stringify(historyAssignment.body));

  // 7 + 7 + 6 = 20, the exact total a published exam must have. q1 (the
  // question everyone answers) carries 7, so a sheet with only q1 right scores
  // 35% and one with q1 and q3 right scores 65%.
  const exam = await createExam(owner, 'آزمون ریاضی ششم', [
    { questionId: q1.id, points: 7 },
    { questionId: q2.id, points: 7 },
    { questionId: q3.id, points: 6 }
  ]);
  const assignment = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/assignments`,
    { examId: exam.id, classId: classA.body.id },
    owner.token
  );
  assert.equal(assignment.status, 201, JSON.stringify(assignment.body));

  const students = [];
  for (let index = 1; index <= 7; index += 1) {
    students.push(await createStudent(owner, `دانش‌آموز ${index}`, classA.body.id));
  }
  const [strong1, strong2, strong3, medium1, medium2, weak, absent] = students;

  const right = { [q1.id]: 0, [q2.id]: 1, [q3.id]: true };
  const medium = { [q1.id]: 0, [q2.id]: 0, [q3.id]: true };
  const weakAnswers = { [q1.id]: 0, [q2.id]: 0, [q3.id]: false };

  // Everyone sat the previous exam and scored full marks there.
  for (const student of [strong1, strong2, strong3, medium1, medium2, weak]) {
    await runAttempt(student, historyAssignment.body.id, { [historyQuestion.id]: 1 });
  }
  for (const student of [strong1, strong2, strong3]) await runAttempt(student, assignment.body.id, right);
  for (const student of [medium1, medium2]) await runAttempt(student, assignment.body.id, medium);
  await runAttempt(weak, assignment.body.id, weakAnswers);
  // Started but never submitted: counted as started, never as a sample.
  await runAttempt(absent, assignment.body.id, { [q1.id]: 0 }, false);

  const snapshotBefore = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [exam.id]);

  // ------------------------------------------------------------- the dashboard

  const dashboard = await helpers.api(ctx, 'GET', `/analytics/exams/${exam.id}`, undefined, owner.token);
  assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body));
  const report = dashboard.body;

  assert.equal(report.exam.id, exam.id);
  assert.equal(report.exam.questionCount, 3);
  assert.equal(report.exam.totalScore, 20);

  // Only submitted answer sheets count as a sample.
  assert.equal(report.validity.attempts, 7);
  assert.equal(report.validity.validAttempts, 6);
  assert.equal(report.validity.graded, 6);
  assert.equal(report.validity.lowSample, false);

  assert.equal(report.class.scores.count, 6);
  // Three perfect sheets (100%), two sheets with q1+q3 right (13 of 20 = 65%)
  // and one with only q1 right (7 of 20 = 35%).
  assert.equal(report.class.scores.mean, 77.5);
  assert.equal(report.class.scores.median, 82.5);
  assert.equal(report.class.scores.max, 100);
  assert.equal(report.class.scores.min, 35);

  // 35% in 20–40, two 65% in 60–80, three 100% in 80–100.
  assert.deepEqual(report.class.distribution.map((band: any) => band.count), [0, 1, 0, 2, 3]);
  assert.equal(report.class.participation.eligible, 7);
  assert.equal(report.class.participation.submitted, 6);
  assert.equal(report.class.participation.started, 7);
  assert.equal(report.class.participation.percent, 85.7);

  // The class's own previous exam is the comparison, and the current exam is last.
  assert.equal(report.class.trend.available, true);
  assert.equal(report.class.trend.points.length, 2);
  assert.equal(report.class.trend.points[0].percentage, 100);
  assert.equal(report.class.trend.points[1].percentage, 77.5);
  assert.equal(report.class.trend.points[1].current, true);
  assert.equal(report.class.trend.delta, -22.5);
  assert.equal(report.class.trend.direction, 'down');

  // ---------------------------------------------------------- question analysis

  const [first, second, third] = report.questions;
  assert.equal(first.questionId, q1.id);
  assert.equal(first.correct, 6);
  assert.equal(first.incorrect, 0);
  assert.equal(first.unanswered, 0);
  assert.equal(first.accuracy, 100);
  assert.equal(first.difficulty, 'easy');
  assert.equal(first.taxonomy.chapter, 'کسرها');
  assert.equal(first.taxonomy.topic, 'جمع کسرها');

  assert.equal(second.correct, 3);
  assert.equal(second.incorrect, 3);
  assert.equal(second.accuracy, 50);
  assert.equal(second.difficulty, 'medium');
  assert.equal(second.discrimination, 1, 'only the strongest answer sheets got this question right');
  assert.equal(second.topWrong[0].label, '۰٫۵', 'the most chosen wrong option is named');
  assert.equal(second.topWrong[0].count, 3);
  assert.equal(second.ambiguous, true, 'a distractor chosen by half the class is reported');
  assert.match(second.ambiguityHints.join(' '), /۰٫۵/);

  assert.equal(third.accuracy, 83.3);
  assert.equal(third.answered, 6);

  // Every student's cell is present for the heat map.
  assert.equal(second.cells.length, 6);
  assert.equal(second.cells.filter((cell: any) => cell.isCorrect === true).length, 3);

  // ------------------------------------------------------------ per-student view

  const ranked = report.students;
  assert.equal(ranked.length, 6);
  assert.equal(ranked[0].percentage, 100);
  assert.equal(ranked[0].rank, 1);
  const weakRow = ranked.find((row: any) => row.studentId === weak.id);
  assert.ok(weakRow, 'the weakest answer sheet is listed');
  assert.equal(weakRow.percentage, 35);
  assert.equal(weakRow.rank, 6);
  assert.deepEqual(weakRow.strengths.map((topic: any) => topic.topic), ['جمع کسرها']);
  assert.deepEqual(weakRow.weaknesses.map((topic: any) => topic.topic).sort(), ['ضرب اعشاری', 'محیط'].sort());

  const detail = await helpers.api(ctx, 'GET', `/analytics/exams/${exam.id}/students/${weak.id}`, undefined, owner.token);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.score.percentage, 35);
  assert.equal(detail.body.questions.length, 3);
  const secondAnswer = detail.body.questions.find((row: any) => row.questionId === q2.id);
  assert.equal(secondAnswer.isCorrect, false);
  assert.equal(secondAnswer.answerText, '۰٫۵', 'the student answer is rendered in the wording they saw');
  assert.equal(secondAnswer.correctText, '۰٫۶', 'the teacher sees the answer key');
  assert.equal(secondAnswer.taxonomy.topic, 'ضرب اعشاری');
  assert.deepEqual(detail.body.weaknesses.map((row: any) => row.topic).sort(), ['ضرب اعشاری', 'محیط'].sort());
  assert.equal(detail.body.comparison.previous.examId, historyExam.id);
  assert.equal(detail.body.comparison.delta, -65, 'the student is compared with their own previous result');
  assert.equal(detail.body.history.length, 2);

  // ------------------------------------------------------------ teaching plan

  assert.equal(report.teaching.confidence, 'قابل اتکا');
  assert.deepEqual(report.teaching.suggestions.map((row: any) => row.topic), ['ضرب اعشاری']);
  assert.equal(report.teaching.suggestions[0].accuracy, 50);
  assert.match(report.teaching.suggestions[0].reason, /۳ پاسخ نادرست از ۶ پاسخ/);
  assert.deepEqual(report.teaching.limitations, []);
  const topicRow = report.teaching.topics.find((row: any) => row.topic === 'محیط');
  assert.equal(topicRow.accuracy, 83.3, 'a topic the class understood is not suggested for review');

  // ------------------------------------------------------------ filters & limits

  const otherClass = await helpers.api(
    ctx,
    'GET',
    `/analytics/exams/${exam.id}?classId=${classB.body.id}`,
    undefined,
    owner.token
  );
  assert.equal(otherClass.status, 200, JSON.stringify(otherClass.body));
  assert.equal(otherClass.body.class.participation.submitted, 0);
  assert.equal(otherClass.body.class.participation.eligible, 0);

  const inClass = await helpers.api(
    ctx,
    'GET',
    `/analytics/exams/${exam.id}?classId=${classA.body.id}`,
    undefined,
    owner.token
  );
  assert.equal(inClass.body.class.participation.submitted, 6);

  const otherSubject = await helpers.api(
    ctx,
    'GET',
    `/analytics/exams/${exam.id}?subject=${encodeURIComponent('فیزیک')}`,
    undefined,
    owner.token
  );
  assert.equal(otherSubject.body.class.trend.available, false, 'a subject filter drops exams of other subjects');
  assert.deepEqual(otherSubject.body.class.trend.points, []);
  const sameSubject = await helpers.api(
    ctx,
    'GET',
    `/analytics/exams/${exam.id}?subject=${encodeURIComponent('ریاضی')}`,
    undefined,
    owner.token
  );
  assert.equal(sameSubject.body.class.trend.points.length, 2, 'the same subject keeps the real comparison');

  const future = await helpers.api(ctx, 'GET', `/analytics/exams/${exam.id}?from=2099-01-01`, undefined, owner.token);
  assert.equal(future.body.validity.validAttempts, 0, 'a date range outside the exam removes the samples');
  assert.match(future.body.validity.notes.join(' '), /پاسخ‌برگ/);
  assert.deepEqual(future.body.teaching.suggestions, [], 'no data means no teaching suggestion');

  // --------------------------------------------------------- empty & malformed

  const draft = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/exams`,
    { title: 'آزمون پیش‌نویس', grade: 'ششم', subject: 'ریاضی', questions: [{ questionId: q1.id, points: 2 }] },
    owner.token
  );
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const emptyReport = await helpers.api(ctx, 'GET', `/analytics/exams/${draft.body.id}`, undefined, owner.token);
  assert.equal(emptyReport.status, 200, JSON.stringify(emptyReport.body));
  assert.equal(emptyReport.body.validity.validAttempts, 0);
  assert.equal(emptyReport.body.class.participation.eligible, 0);
  assert.equal(emptyReport.body.teaching.confidence, 'بدون داده');

  assert.equal((await helpers.api(ctx, 'GET', '/analytics/exams/not-a-uuid', undefined, owner.token)).status, 404);

  // -------------------------------------------------------------- permissions

  const foreign = await helpers.api(ctx, 'GET', `/analytics/exams/${exam.id}`, undefined, outsider.token);
  assert.equal(foreign.status, 403, 'another workspace cannot read this exam');
  const foreignStudent = await helpers.api(
    ctx,
    'GET',
    `/analytics/exams/${exam.id}/students/${weak.id}`,
    undefined,
    outsider.token
  );
  assert.equal(foreignStudent.status, 403);
  assert.equal(
    (await helpers.api(ctx, 'GET', `/analytics/exams/${exam.id}`, undefined, weak.token)).status,
    403,
    'a student session cannot open the teacher dashboard'
  );
  assert.equal(
    (await helpers.api(ctx, 'GET', `/analytics/exams/${exam.id}/students/${absent.id}`, undefined, owner.token)).status,
    404,
    'a student who never took the exam has no analysis'
  );

  // --------------------------------------------- the analysis never mutates data

  const snapshotAfter = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [exam.id]);
  assert.deepEqual(snapshotAfter[0].published_snapshot, snapshotBefore[0].published_snapshot, 'the published snapshot is untouched');
  const gradedCount = await ctx.dataSource.query('SELECT count(*)::int AS n FROM grading_records');
  assert.equal(gradedCount[0].n, 12, 'every grading record still exists (6 + 6)');
});
