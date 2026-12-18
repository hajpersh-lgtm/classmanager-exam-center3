import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The teacher lists at real size.
 *
 * The pagination contract itself is pinned in `teacher-list-pagination.test.ts`;
 * this suite proves the three things that only show up with a lot of data:
 *
 *  - **Nothing is hidden behind a response cap.** More than 1000 students are
 *    read back through pages, and the union of the pages is the whole roster
 *    exactly once — the old bare array stopped at 1000 rows.
 *  - **Persian order survives paging.** The roster is ordered by the natural
 *    Persian alphabet (see `common/persian-sort.ts`), not by the database's
 *    code-point collation, and every page continues that order with the id
 *    tiebreaker — so no student is shown twice or skipped.
 *  - **Answer sheets are paged, the report is not.** The submissions list is a
 *    real slice of the exam, while the report's counts and average are computed
 *    over every attempt, not over the page the teacher happens to see.
 */

process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'large-lists-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'large-lists-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_large_lists_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/** The natural Persian alphabet, as the ordering rule documents it. */
const PERSIAN_NAMES = [
  'ابراهیم',
  'آرش',
  'امیر',
  'بابک',
  'بهنام',
  'پرویز',
  'تارا',
  'ثریا',
  'جواد',
  'چنگیز',
  'حسین',
  'خسرو',
  'داوود',
  'رها',
  'زهرا',
  'ژاله',
  'سارا',
  'شیرین',
  'صبا',
  'طاهره',
  'ظفر',
  'علی',
  'غزال',
  'فرهاد',
  'قاسم',
  'کاوه',
  'گلناز',
  'لیلا',
  'مهدی',
  'نیما',
  'وحید',
  'هانیه',
  'یاسر'
];

test('teacher lists at real size: no row hidden, Persian order kept, report aggregated', async (t) => {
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

  await helpers.resetAuthLimits(ctx);
  const email = helpers.uniqueEmail('large-lists');
  const password = 'Secret12345';
  const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
    name: 'معلم فهرست بزرگ',
    email,
    password,
    workspaceName: 'فضای فهرست بزرگ'
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
  const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
  assert.equal(login.status, 201, JSON.stringify(login.body));
  const token = login.body.accessToken as string;
  const ws = registered.body.workspace.id as string;

  const get = (path: string) => helpers.api(ctx, 'GET', path, undefined, token);

  const classRow = await helpers.api(ctx, 'POST', `/workspaces/${ws}/classes`, { name: 'کلاس بزرگ' }, token);
  assert.equal(classRow.status, 201, JSON.stringify(classRow.body));
  const classId = classRow.body.id as string;

  // ---------------------------------------------------------------- > 1000 rows

  // 1205 students, written by one statement. The old unpaginated shape stopped
  // at LEGACY_LIST_MAX_ROWS (1000), so anything past that was invisible.
  const ROSTER_ROWS = 1205;
  await ctx.dataSource.query(
    `WITH created AS (
       INSERT INTO students (workspace_id, class_id, code, full_name, status)
       SELECT $1::uuid, $2::uuid, 'LG' || lpad(g::text, 6, '0'),
              'دانش‌آموز ' || lpad(g::text, 5, '0'), 'active'
       FROM generate_series(1, $3::int) g
       RETURNING id
     )
     INSERT INTO student_enrollments (student_id, workspace_id, class_id, local_code, status, approved_at)
     SELECT id, $1::uuid, $2::uuid, 'LC' || right(id::text, 10), 'active', now() FROM created`,
    [ws, classId, ROSTER_ROWS]
  );

  await t.test('every student is reachable through pages, past the old 1000-row cap', async () => {
    const first = await get(`/workspaces/${ws}/students?page=1&pageSize=100`);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.total, ROSTER_ROWS, 'the envelope reports the whole roster');
    assert.equal(first.body.totalPages, Math.ceil(ROSTER_ROWS / 100));
    assert.equal(first.body.items.length, 100);

    const seen = new Set<string>();
    const names: string[] = [];
    for (let page = 1; page <= first.body.totalPages; page += 1) {
      const res = await get(`/workspaces/${ws}/students?page=${page}&pageSize=100`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.page, page);
      for (const row of res.body.items) {
        assert.ok(!seen.has(row.id), `student ${row.id} appeared on two pages`);
        seen.add(row.id);
        names.push(row.fullName);
      }
    }
    assert.equal(seen.size, ROSTER_ROWS, 'the pages together hold every student exactly once');

    // The legacy shape is still a bare array, and it is bounded — which is why
    // the UI no longer uses it for the roster.
    const legacy = await get(`/workspaces/${ws}/students`);
    assert.ok(Array.isArray(legacy.body));
    assert.equal(legacy.body.length, 1000, 'the legacy array stays capped at 1000 rows');
  });

  // ------------------------------------------------------------- Persian order

  const orderEmail = helpers.uniqueEmail('persian-order');
  const orderWorkspace = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
    name: 'معلم ترتیب فارسی',
    email: orderEmail,
    password,
    workspaceName: 'فضای ترتیب فارسی'
  });
  assert.equal(orderWorkspace.status, 201, JSON.stringify(orderWorkspace.body));
  await helpers.activateTeacherFixture(ctx, orderWorkspace.body.user.id, orderWorkspace.body.workspace.id);
  const orderLogin = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: orderEmail, password });
  assert.equal(orderLogin.status, 201, JSON.stringify(orderLogin.body));
  const orderToken = orderLogin.body.accessToken as string;
  const orderWs = orderWorkspace.body.workspace.id as string;
  const orderClass = await helpers.api(ctx, 'POST', `/workspaces/${orderWs}/classes`, { name: 'کلاس ترتیب' }, orderToken);
  assert.equal(orderClass.status, 201, JSON.stringify(orderClass.body));
  const orderClassId = orderClass.body.id as string;

  // Inserted in a shuffled order, so only the sort can produce the expected
  // sequence. The last four rows are the spelling variants that must fold into
  // the same letter: Arabic kaf/yeh, a space and a نیم‌فاصله.
  const inserted = PERSIAN_NAMES.slice().reverse();
  const variants = ['كاوه', 'كيوان', 'علی رضا', 'علیرضا'];
  const allNames = inserted.concat(variants);
  for (const fullName of allNames) {
    await ctx.dataSource.query(
      `INSERT INTO students (workspace_id, class_id, code, full_name, status)
       VALUES ($1::uuid, $2::uuid, 'PN' || lpad((floor(random() * 1000000))::text, 6, '0'), $3, 'active')`,
      [orderWs, orderClassId, fullName]
    );
  }
  await ctx.dataSource.query(
    `INSERT INTO student_enrollments (student_id, workspace_id, class_id, local_code, status, approved_at)
     SELECT id, $1::uuid, $2::uuid, 'LC' || right(id::text, 10), 'active', now()
       FROM students WHERE workspace_id = $1::uuid AND code LIKE 'PN%'`,
    [orderWs, orderClassId]
  );

  await t.test('the roster is ordered by the Persian alphabet and every page continues it', async () => {
    const collected: string[] = [];
    let page = 1;
    let totalPages = 1;
    do {
      const res = await helpers.api(ctx, 'GET', `/workspaces/${orderWs}/students?page=${page}&pageSize=5`, undefined, orderToken);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      totalPages = res.body.totalPages;
      collected.push(...res.body.items.map((row: any) => row.fullName));
      page += 1;
    } while (page <= totalPages);

    // The expected sequence is the Persian alphabet itself.
    const variants = ['كاوه', 'کاوه', 'كيوان', 'علی رضا', 'علیرضا'];
    assert.deepEqual(
      collected.filter((name) => !variants.includes(name)),
      PERSIAN_NAMES.filter((name) => !variants.includes(name)),
      'the roster follows the Persian alphabet, not code-point order'
    );

    // A spelling variant folds into the same letter, so it sits next to its
    // twin (the id tiebreaker decides which of the two comes first).
    const indexOf = (name: string) => collected.indexOf(name);
    assert.equal(Math.abs(indexOf('كاوه') - indexOf('کاوه')), 1, 'Arabic kaf sorts with Persian kaf');
    assert.equal(
      Math.abs(indexOf('علی رضا') - indexOf('علیرضا')),
      1,
      'a space does not change the order of a name'
    );
    assert.ok(indexOf('علی') < indexOf('علی رضا'), 'a shorter name comes before its extension');
    assert.ok(indexOf('کاوه') > indexOf('قاسم') && indexOf('کاوه') < indexOf('گلناز'), 'ک sits between ق and گ');
  });

  // --------------------------------------------------- answer sheets + report

  const examRow = await ctx.dataSource.query(
    `INSERT INTO exams (workspace_id, title, description, grade, subject, duration_minutes, type, settings, status, created_by, published_snapshot)
     VALUES ($1::uuid, 'آزمون بزرگ', '', 'ششم', 'ریاضی', 30, 'graded', '{}'::jsonb, 'published', $2::uuid, $3::jsonb)
     RETURNING id`,
    [ws, registered.body.user.id, JSON.stringify({ title: 'آزمون بزرگ', totalScore: 20 })]
  );
  const examId = examRow[0].id as string;
  const assignmentRow = await ctx.dataSource.query(
    `INSERT INTO exam_assignments (workspace_id, exam_id, class_id, type, active, created_by)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'graded', true, $4::uuid) RETURNING id`,
    [ws, examId, classId, registered.body.user.id]
  );
  const assignmentId = assignmentRow[0].id as string;
  const roster: { id: string }[] = await ctx.dataSource.query(
    `SELECT id FROM students WHERE workspace_id = $1::uuid AND code LIKE 'LG%' ORDER BY code LIMIT 120`,
    [ws]
  );
  assert.equal(roster.length, 120);

  // Every attempt shares one `started_at`, so only the id tiebreaker can order
  // them — exactly the case a page boundary used to be able to duplicate.
  const attempts: { id: string; studentId: string }[] = [];
  for (const student of roster) {
    const row = await ctx.dataSource.query(
      `INSERT INTO exam_attempts (workspace_id, assignment_id, exam_id, student_id, status, started_at, last_seen_at, submitted_at, snapshot)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'submitted', '2026-01-01T00:00:00Z', now(), now(), '{}'::jsonb)
       RETURNING id`,
      [ws, assignmentId, examId, student.id]
    );
    attempts.push({ id: row[0].id, studentId: student.id });
  }

  // 100 graded sheets (totals 0..20), 20 without a grading record; 10 of the
  // graded ones still wait for a manual score; 10 results are released.
  const totals: number[] = [];
  for (let index = 0; index < attempts.length; index += 1) {
    if (index >= 100) continue;
    const total = index % 21;
    totals.push(total);
    const status = index < 10 ? 'pending_manual' : 'graded';
    await ctx.dataSource.query(
      `INSERT INTO grading_records (attempt_id, workspace_id, auto_score, total, max_score, status, details)
       VALUES ($1::uuid, $2::uuid, $3, $3, 20, $4, '{}'::jsonb)`,
      [attempts[index].id, ws, total, status]
    );
  }
  for (let index = 0; index < 10; index += 1) {
    await ctx.dataSource.query(
      `INSERT INTO published_results (attempt_id, workspace_id, exam_id, student_id, released_at, payload)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, now(), '{}'::jsonb)`,
      [attempts[index].id, ws, examId, attempts[index].studentId]
    );
  }
  const expectedAverage = Math.round((totals.reduce((sum, value) => sum + value, 0) / totals.length) * 100) / 100;

  await t.test('the answer-sheet list is a real slice with a total order', async () => {
    const first = await get(`/exams/${examId}/submissions?page=1&pageSize=25`);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.total, 120);
    assert.equal(first.body.totalPages, 5);
    assert.equal(first.body.items.length, 25);

    const seen = new Set<string>();
    for (let page = 1; page <= first.body.totalPages; page += 1) {
      const res = await get(`/exams/${examId}/submissions?page=${page}&pageSize=25`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.items.length, Math.min(25, 120 - (page - 1) * 25));
      for (const row of res.body.items) {
        assert.ok(!seen.has(row.attemptId), `attempt ${row.attemptId} appeared on two pages`);
        seen.add(row.attemptId);
      }
    }
    assert.equal(seen.size, 120);

    // Compatibility: no paging parameters still answers with the bare array.
    const legacy = await get(`/exams/${examId}/submissions`);
    assert.ok(Array.isArray(legacy.body));
    assert.equal(legacy.body.length, 120);
  });

  await t.test('the report aggregates the whole exam, not the visible page', async () => {
    const report = await get(`/exams/${examId}/report`);
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.equal(report.body.attempts, 120, 'all participants, not the first page');
    assert.equal(report.body.graded, 100, 'every graded sheet counts');
    assert.equal(report.body.pendingManual, 10);
    assert.equal(report.body.released, 10);
    assert.equal(report.body.average, expectedAverage, 'the average covers every graded sheet');
    // The compatibility rows are one page, with their own meta so a client can
    // never mistake them for the whole exam.
    assert.equal(report.body.rows.length, 25);
    assert.equal(report.body.rowsTotal, 120);
    assert.equal(report.body.rowsTotalPages, 5);
  });
});
