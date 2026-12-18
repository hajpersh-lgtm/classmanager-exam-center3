import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import {
  DEFAULT_PAGE_SIZE,
  LEGACY_LIST_MAX_ROWS,
  MAX_PAGE_SIZE,
  parseListWindow
} from '../common/pagination';

/**
 * Teacher-facing list endpoints: paging, a total order and a flat query cost.
 *
 * What these tests pin, and why:
 *
 *  - **Compatibility.** The workspace UI reads a bare array from
 *    `GET /workspaces/:id/{classes,students,members,exams,assignments}` and
 *    filters it in the browser. A request without `page`/`pageSize` must keep
 *    answering with that array; only an explicit paging request gets the
 *    `{ items, total, page, pageSize, totalPages }` envelope.
 *  - **A real slice with a total order.** Concatenating every page must
 *    reproduce the full list exactly once — no row shown twice, none skipped —
 *    even when many rows share a timestamp (the fixtures insert exams with one
 *    identical `created_at`, so only the id tiebreaker can order them).
 *  - **A bounded page.** `pageSize` is clamped to `MAX_PAGE_SIZE`; junk values
 *    fall back instead of returning 400, because a paging parameter must never
 *    turn a list into an error.
 *  - **A flat query cost.** The exam list used to call `view()` per row (a
 *    links query plus an attempt count each), so a 60-exam page issued 121
 *    round trips. The query counter below proves the cost no longer grows with
 *    the page.
 *  - **Authorization is untouched.** A teacher of another workspace still gets
 *    403 on every one of these routes and an anonymous caller 401.
 */

process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'teacher-lists-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'teacher-lists-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_teacher_lists_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

// ---------------------------------------------------------------------------
// The pure contract first: no database needed, so it runs in every environment.
// ---------------------------------------------------------------------------

test('list windows: absent params keep the legacy array, pageSize is capped', () => {
  const legacy = parseListWindow(undefined);
  assert.equal(legacy.paginated, false, 'no params must keep the legacy array shape');
  assert.equal(legacy.skip, 0);
  assert.equal(legacy.take, LEGACY_LIST_MAX_ROWS, 'even the legacy shape is bounded');

  const blank = parseListWindow({ page: '', pageSize: '   ' });
  assert.equal(blank.paginated, false, 'an empty value is not a paging request');

  const firstPage = parseListWindow({ page: '1', pageSize: '10' });
  assert.deepEqual(
    { paginated: firstPage.paginated, page: firstPage.page, pageSize: firstPage.pageSize, skip: firstPage.skip, take: firstPage.take },
    { paginated: true, page: 1, pageSize: 10, skip: 0, take: 10 }
  );

  const thirdPage = parseListWindow({ page: '3', pageSize: '40' });
  assert.equal(thirdPage.skip, 80, 'skip is (page - 1) * pageSize');
  assert.equal(thirdPage.take, 40);

  const capped = parseListWindow({ page: '1', pageSize: '5000' });
  assert.equal(capped.pageSize, MAX_PAGE_SIZE, 'a page can never ask for the whole table');
  assert.equal(capped.take, MAX_PAGE_SIZE);

  const junk = parseListWindow({ page: 'abc', pageSize: '-3' });
  assert.equal(junk.page, 1, 'a bad page falls back to 1 instead of throwing');
  assert.equal(junk.pageSize, DEFAULT_PAGE_SIZE, 'a bad pageSize falls back to the default');

  const zeroPage = parseListWindow({ page: '0', pageSize: '0' });
  assert.equal(zeroPage.page, 1);
  assert.equal(zeroPage.pageSize, DEFAULT_PAGE_SIZE);

  const onlyPageSize = parseListWindow({ pageSize: '5' });
  assert.equal(onlyPageSize.paginated, true, 'either parameter opts into the envelope');
  assert.equal(onlyPageSize.page, 1);
});

// ---------------------------------------------------------------------------
// Then the real routes, against real PostgreSQL through the real HTTP API.
// ---------------------------------------------------------------------------

test('teacher list endpoints: stable pages, capped size, flat query cost, same authorization', async (t) => {
  if (!BASE_URL) {
    t.skip('DATABASE_URL_TEST is not set');
    return;
  }
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  // The database-level client is excluded from the query counter below.
  (admin as any).__listTestAdmin = true;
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

  async function teacher(name: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('lists');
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
      userId: registered.body.user.id as string,
      workspaceId: registered.body.workspace.id as string
    };
  }

  // ---- fixture -------------------------------------------------------------
  const owner = await teacher('مالک فهرست');
  const outsider = await teacher('معلم دیگر');
  const ws = owner.workspaceId;

  async function createClass(name: string) {
    const res = await helpers.api(ctx, 'POST', `/workspaces/${ws}/classes`, { name }, owner.token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  const mainClass = await createClass('کلاس اصلی');
  const otherClass = await createClass('کلاس دوم');
  // Ten more classes, so the class list has enough rows to page.
  for (let i = 0; i < 10; i += 1) await createClass('کلاس ' + String(i + 2).padStart(2, '0'));

  // One student through the real API (proves the write path still matches the
  // list shape), the rest inserted directly with controlled names.
  const apiStudent = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${ws}/students`,
    { fullName: 'آرمین احمدی', classId: mainClass, nationalCode: helpers.uniqueNationalCode(), password: 'Student123' },
    owner.token
  );
  assert.equal(apiStudent.status, 201, JSON.stringify(apiStudent.body));

  const STUDENT_ROWS = 60;
  // Every name is used by two students, so a name-only sort leaves half the
  // roster ambiguous: only the id tiebreaker can order those pairs.
  await ctx.dataSource.query(
    `WITH created AS (
       INSERT INTO students (workspace_id, class_id, code, full_name, status)
       SELECT $1::uuid, $2::uuid, 'ST' || lpad(g::text, 5, '0'),
              'دانش‌آموز ' || lpad((((g - 1) / 2) + 1)::text, 3, '0'), 'active'
       FROM generate_series(1, $3::int) g
       RETURNING id
     )
     INSERT INTO student_enrollments (student_id, workspace_id, class_id, local_code, status, approved_at)
     SELECT id, $1::uuid, $2::uuid, 'LC' || right(id::text, 10), 'active', now() FROM created`,
    [ws, mainClass, STUDENT_ROWS]
  );
  // Three of them move to the second class, so `?classId=` is exercised.
  await ctx.dataSource.query(
    `UPDATE student_enrollments SET class_id = $1
      WHERE id IN (SELECT id FROM student_enrollments WHERE workspace_id = $2 ORDER BY id LIMIT 3)`,
    [otherClass, ws]
  );

  const questions: string[] = [];
  for (const text of ['۲ + ۲ چند است؟', 'پایتخت ایران کجاست؟']) {
    const question = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${ws}/questions`,
      { type: 'mcq', text, options: ['۱', '۴', '۵', '۶'], correct: 1, points: 1, subject: 'ریاضی', grade: 'ششم' },
      owner.token
    );
    assert.equal(question.status, 201, JSON.stringify(question.body));
    questions.push(question.body.id as string);
  }

  // 130 exams written by one statement: they share `created_at` exactly, which
  // is what makes the id tiebreaker observable in the assertions below.
  const EXAM_ROWS = 130;
  await ctx.dataSource.query(
    `INSERT INTO exams (workspace_id, title, description, grade, subject, duration_minutes, type, settings, status, created_by)
     SELECT $1::uuid, 'آزمون ' || lpad(g::text, 3, '0'), '', 'ششم', 'ریاضی', 30, 'graded', '{}'::jsonb, 'draft', $2::uuid
     FROM generate_series(1, $3::int) g`,
    [ws, owner.userId, EXAM_ROWS]
  );

  const examIds: string[] = (
    await ctx.dataSource.query(`SELECT id FROM exams WHERE workspace_id = $1 ORDER BY title ASC`, [ws])
  ).map((row: any) => row.id);
  assert.equal(examIds.length, EXAM_ROWS);

  // Two questions on the first three exams, so the batched links lookup has to
  // return the right rows per exam (not merely a non-empty list).
  for (const examId of examIds.slice(0, 3)) {
    for (let position = 0; position < questions.length; position += 1) {
      await ctx.dataSource.query(
        `INSERT INTO exam_questions (exam_id, question_id, position, points) VALUES ($1, $2, $3, $4)`,
        [examId, questions[position], position, position === 0 ? 1 : 2.5]
      );
    }
  }

  // 30 assignments; the first one carries two attempts so the batched attempt
  // count is proven against a real number, not just zero.
  const assignmentIds: string[] = [];
  for (let i = 0; i < 30; i += 1) {
    const inserted = await ctx.dataSource.query(
      `INSERT INTO exam_assignments (workspace_id, exam_id, class_id, type, active, created_by)
       VALUES ($1, $2, $3, 'graded', true, $4) RETURNING id`,
      [ws, examIds[i], mainClass, owner.userId]
    );
    assignmentIds.push(inserted[0].id);
  }
  const attemptStudents: string[] = (
    await ctx.dataSource.query(
      `SELECT student_id FROM student_enrollments WHERE workspace_id = $1 ORDER BY id LIMIT 2`,
      [ws]
    )
  ).map((row: any) => row.student_id);
  for (const studentId of attemptStudents) {
    await ctx.dataSource.query(
      `INSERT INTO exam_attempts (workspace_id, assignment_id, exam_id, student_id, status, started_at, last_seen_at, snapshot)
       VALUES ($1, $2, $3, $4, 'submitted', now(), now(), '{}'::jsonb)`,
      [ws, assignmentIds[0], examIds[0], studentId]
    );
  }

  // ---- query counter -------------------------------------------------------
  const pg = await import('pg');
  const counter = { count: 0 };
  const proto = (pg as any).Client.prototype;
  const originalQuery = proto.query;
  proto.query = function patched(this: any, ...args: any[]) {
    if (!this.__listTestAdmin) counter.count += 1;
    return originalQuery.apply(this, args);
  };
  t.after(() => {
    proto.query = originalQuery;
  });

  async function counted<T>(fn: () => Promise<T>): Promise<{ value: T; queries: number }> {
    counter.count = 0;
    const value = await fn();
    return { value, queries: counter.count };
  }

  async function get(path: string, token = owner.token) {
    return helpers.api(ctx, 'GET', path, undefined, token);
  }

  /** Concatenates every page of a paginated list and checks the envelope. */
  async function allPages(path: string, pageSize: number, key = 'id') {
    const first = await get(`${path}?page=1&pageSize=${pageSize}`);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.ok(Array.isArray(first.body.items), 'a paged request returns the items envelope');
    const total = first.body.total as number;
    assert.equal(first.body.page, 1);
    assert.equal(first.body.pageSize, pageSize);
    assert.equal(first.body.totalPages, Math.max(1, Math.ceil(total / pageSize)));
    const pages = Math.ceil(total / pageSize);
    const seen: string[] = [];
    const slices: string[][] = [];
    for (let page = 1; page <= pages; page += 1) {
      const res = page === 1 ? first : await get(`${path}?page=${page}&pageSize=${pageSize}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.page, page);
      assert.equal(res.body.total, total, 'the total must not change between pages');
      const ids = res.body.items.map((row: any) => row[key] as string);
      slices.push(ids);
      seen.push(...ids);
    }
    return { total, ids: seen, slices };
  }

  // ---------------------------------------------------------------- exams

  await t.test('exams: pages reproduce the full list once, in a total order', async () => {
    const expected: string[] = (
      await ctx.dataSource.query(`SELECT id FROM exams WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC`, [ws])
    ).map((row: any) => row.id);

    const paged = await allPages(`/workspaces/${ws}/exams`, 25);
    assert.equal(paged.total, EXAM_ROWS);
    assert.deepEqual(paged.ids, expected, 'the concatenated pages must equal the ordered list');
    assert.equal(new Set(paged.ids).size, EXAM_ROWS, 'no exam may appear on two pages');
    assert.deepEqual(paged.slices.map((slice) => slice.length), [25, 25, 25, 25, 25, 5]);

    // The same request twice must answer identically: the order is total, so
    // an offset page can never drift.
    const repeat = await get(`/workspaces/${ws}/exams?page=3&pageSize=25`);
    assert.deepEqual(
      repeat.body.items.map((row: any) => row.id),
      paged.slices[2],
      'page 3 must be identical on a repeat request'
    );

    // The batched lookups still produce the per-row values.
    const all = await get(`/workspaces/${ws}/exams`);
    const linked = all.body.find((row: any) => row.id === examIds[0]);
    assert.ok(linked, 'the linked exam is in the list');
    assert.equal(linked.questions.length, 2, 'the exam links must survive the batching');
    assert.deepEqual(linked.questions.map((row: any) => row.position), [0, 1]);
    assert.equal(Number(linked.questions[1].points), 2.5);
  });

  await t.test('exams: the legacy array shape is unchanged when no paging is asked for', async () => {
    const legacy = await get(`/workspaces/${ws}/exams`);
    assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
    assert.ok(Array.isArray(legacy.body), 'without paging the route still answers with a bare array');
    assert.equal(legacy.body.length, EXAM_ROWS);
    const withAttempts = legacy.body.find((row: any) => row.id === examIds[0]);
    assert.equal(withAttempts.attemptCount, 2, 'the attempt count is batched, not per-row');
    assert.equal(typeof legacy.body[0].title, 'string');
  });

  await t.test('exams: pageSize is capped and junk paging falls back', async () => {
    const capped = await get(`/workspaces/${ws}/exams?page=1&pageSize=5000`);
    assert.equal(capped.status, 200, JSON.stringify(capped.body));
    assert.equal(capped.body.pageSize, MAX_PAGE_SIZE, 'a page can never exceed the cap');
    assert.equal(capped.body.items.length, MAX_PAGE_SIZE);
    assert.equal(capped.body.total, EXAM_ROWS);

    const junk = await get(`/workspaces/${ws}/exams?page=abc&pageSize=-9`);
    assert.equal(junk.status, 200, 'a junk paging value must not become a 400');
    assert.equal(junk.body.page, 1);
    assert.equal(junk.body.pageSize, DEFAULT_PAGE_SIZE);
    assert.equal(junk.body.items.length, DEFAULT_PAGE_SIZE);

    const beyond = await get(`/workspaces/${ws}/exams?page=999&pageSize=10`);
    assert.equal(beyond.status, 200);
    assert.deepEqual(beyond.body.items, [], 'a page past the end is an empty slice, not an error');
    assert.equal(beyond.body.total, EXAM_ROWS);
  });

  await t.test('exams: a 60-row page costs a flat, small number of queries', async () => {
    const small = await counted(async () => {
      const res = await get(`/workspaces/${ws}/exams?page=1&pageSize=10`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.items.length, 10);
      return res.body.items.length;
    });
    const large = await counted(async () => {
      const res = await get(`/workspaces/${ws}/exams?page=1&pageSize=60`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.items.length, 60);
      return res.body.items.length;
    });
    t.diagnostic(`exams list: ${small.queries} queries for 10 rows → ${large.queries} for 60 rows`);
    // The pre-fix shape was 1 + 2 per row: 121 queries for a 60-exam page.
    assert.ok(
      large.queries <= 20,
      `a 60-exam page must not cost a query per row (measured ${large.queries})`
    );
    assert.ok(
      large.queries - small.queries <= 2,
      `the cost must not grow with the page (${small.queries} → ${large.queries} for 50 extra rows)`
    );
  });

  // -------------------------------------------------------------- students

  await t.test('students: pages reproduce the roster once, ordered by name then id', async () => {
    const expected: string[] = (
      await ctx.dataSource.query(
        `SELECT e.id FROM student_enrollments e JOIN students s ON s.id = e.student_id
          WHERE e.workspace_id = $1 AND e.status IN ('active', 'inactive')
          ORDER BY s.full_name ASC, e.id ASC`,
        [ws]
      )
    ).map((row: any) => row.id);

    const paged = await allPages(`/workspaces/${ws}/students`, 7, 'enrollmentId');
    assert.equal(paged.total, STUDENT_ROWS + 1, 'the API-created student is part of the roster');
    assert.deepEqual(paged.ids, expected, 'name order with the enrollment id as tiebreaker');
    assert.equal(new Set(paged.ids).size, paged.ids.length, 'no student may appear on two pages');

    const legacy = await get(`/workspaces/${ws}/students`);
    assert.ok(Array.isArray(legacy.body), 'without paging the route still answers with a bare array');
    assert.equal(legacy.body.length, STUDENT_ROWS + 1);
    assert.deepEqual(legacy.body.map((row: any) => row.enrollmentId), expected);
    assert.ok('nationalCodeMasked' in legacy.body[0], 'the list shape is unchanged');
  });

  await t.test('students: the class filter and the page cap still apply', async () => {
    const filtered = await get(`/workspaces/${ws}/students?classId=${otherClass}&pageSize=100`);
    assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
    assert.equal(filtered.body.total, 3, 'only the three students in the second class');
    assert.ok(filtered.body.items.every((row: any) => row.classId === otherClass));

    const capped = await get(`/workspaces/${ws}/students?page=1&pageSize=9999`);
    assert.equal(capped.body.pageSize, MAX_PAGE_SIZE);
    assert.ok(capped.body.items.length <= MAX_PAGE_SIZE);
  });

  await t.test('students: a 60-row page costs a flat, small number of queries', async () => {
    const small = await counted(async () => {
      const res = await get(`/workspaces/${ws}/students?page=1&pageSize=5`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.items.length;
    });
    const large = await counted(async () => {
      const res = await get(`/workspaces/${ws}/students?page=1&pageSize=60`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.items.length, 60);
      return res.body.items.length;
    });
    t.diagnostic(`students list: ${small.queries} queries for 5 rows → ${large.queries} for 60 rows`);
    assert.ok(large.queries <= 20, `a 60-student page must not cost a query per row (measured ${large.queries})`);
    assert.ok(
      large.queries - small.queries <= 2,
      `the cost must not grow with the page (${small.queries} → ${large.queries})`
    );
  });

  // --------------------------------------------------------------- classes

  await t.test('classes: pages are stable and capped', async () => {
    const expected: string[] = (
      await ctx.dataSource.query(`SELECT id FROM classes WHERE workspace_id = $1 ORDER BY created_at ASC, id ASC`, [ws])
    ).map((row: any) => row.id);

    const paged = await allPages(`/workspaces/${ws}/classes`, 5);
    assert.equal(paged.total, 12);
    assert.deepEqual(paged.ids, expected);
    assert.deepEqual(paged.slices.map((slice) => slice.length), [5, 5, 2]);

    const legacy = await get(`/workspaces/${ws}/classes`);
    assert.ok(Array.isArray(legacy.body), 'without paging the route still answers with a bare array');
    assert.deepEqual(legacy.body.map((row: any) => row.id), expected);

    const capped = await get(`/workspaces/${ws}/classes?page=1&pageSize=1000`);
    assert.equal(capped.body.pageSize, MAX_PAGE_SIZE);
  });

  // ----------------------------------------------------------- assignments

  await t.test('assignments: pages are stable and the batched lookups still fill each row', async () => {
    const expected: string[] = (
      await ctx.dataSource.query(
        `SELECT id FROM exam_assignments WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC`,
        [ws]
      )
    ).map((row: any) => row.id);

    const paged = await allPages(`/workspaces/${ws}/assignments`, 7);
    assert.equal(paged.total, 30);
    assert.deepEqual(paged.ids, expected);
    assert.deepEqual(paged.slices.map((slice) => slice.length), [7, 7, 7, 7, 2]);

    const first = await get(`/workspaces/${ws}/assignments?page=1&pageSize=30`);
    assert.equal(first.body.items.length, 30);
    assert.ok(first.body.items.every((row: any) => row.examTitle && row.className), 'the exam and class names are resolved');
    const withAttempts = first.body.items.find((row: any) => row.id === assignmentIds[0]);
    assert.equal(withAttempts.attemptCount, 2, 'the grouped attempt count is per assignment');

    const legacy = await get(`/workspaces/${ws}/assignments`);
    assert.ok(Array.isArray(legacy.body), 'without paging the route still answers with a bare array');
    assert.equal(legacy.body.length, 30);

    const measured = await counted(async () => {
      const res = await get(`/workspaces/${ws}/assignments?page=1&pageSize=30`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.items.length;
    });
    t.diagnostic(`assignments list: ${measured.queries} queries for 30 rows`);
    assert.ok(measured.queries <= 20, `the assignment page must stay batched (measured ${measured.queries})`);
  });

  // ---------------------------------------------------------- members + auth

  await t.test('members: the list is paged with the same contract', async () => {
    const paged = await get(`/workspaces/${ws}/members?page=1&pageSize=1`);
    assert.equal(paged.status, 200, JSON.stringify(paged.body));
    assert.equal(paged.body.total, 1);
    assert.equal(paged.body.items.length, 1);
    assert.equal(paged.body.items[0].role, 'owner');
    assert.ok(paged.body.items[0].email, 'the member shape is unchanged');

    const legacy = await get(`/workspaces/${ws}/members`);
    assert.ok(Array.isArray(legacy.body));
    assert.equal(legacy.body.length, 1);
  });

  await t.test('authorization is enforced on every list route, paged or not', async () => {
    const routes = ['exams', 'students', 'classes', 'assignments', 'members'];
    for (const route of routes) {
      for (const suffix of ['', '?page=1&pageSize=5']) {
        const anonymous = await helpers.api(ctx, 'GET', `/workspaces/${ws}/${route}${suffix}`);
        assert.equal(anonymous.status, 401, `${route}${suffix} must require a session`);
        const forbidden = await get(`/workspaces/${ws}/${route}${suffix}`, outsider.token);
        assert.equal(forbidden.status, 403, `${route}${suffix} must stay closed to another workspace`);
      }
    }
    // The outsider's own workspace is unaffected and empty, not leaking rows.
    const own = await get(`/workspaces/${outsider.workspaceId}/exams?page=1&pageSize=5`, outsider.token);
    assert.equal(own.status, 200);
    assert.equal(own.body.total, 0);
    assert.deepEqual(own.body.items, []);
  });
});
