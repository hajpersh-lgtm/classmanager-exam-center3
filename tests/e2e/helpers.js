'use strict';
/*
 * Shared infrastructure for the API-level end-to-end suite.
 *
 * The repository has no browser automation dependency (no Playwright, Puppeteer,
 * Cypress or Selenium anywhere in package.json, backend/package.json or the
 * workflow files), so these tests drive the real HTTP surface of the running
 * server instead of a DOM. Every assertion below is made against a live
 * response or against the rows the live server wrote — never against source
 * text.
 *
 * Conventions used by every suite in tests/e2e:
 *
 *  - the server under test is the running stack (see docs/E2E.md), reached at
 *    `E2E_BASE_URL` (default http://127.0.0.1:4000/api/v1, i.e. from inside the
 *    `api` container; use http://localhost:3000/api/v1 from the host);
 *  - every account is created through the application's own routes. Direct SQL
 *    is used for four things only, each because no HTTP route may do it:
 *      1. activating a teacher the public form deliberately parks as `pending`
 *         (the approval workflow needs a platform admin, which a fresh
 *         installation does not have);
 *      2. expiring a session, so "an expired session is rejected" can be
 *         proved without waiting for the real TTL;
 *      3. producing the legacy "membership without a class" row, the state the
 *         create/update routes refuse to write but old data still carries;
 *      4. switching on the platform's multi-class permission for a fixture
 *         teacher whose suite needs a second class (the switch belongs to a
 *         platform admin, which a fresh installation does not have).
 *  - everything created is deleted again at the end of the suite and the
 *    deletion is verified by counting the rows back (see `cleanup`).
 */

const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');
const path = require('node:path');
const zlib = require('node:zlib');

// `pg` is a backend dependency, not a root one: resolve it from the backend
// package so the suite runs inside the api container without an install step.
const backendRequire = createRequire(path.join(__dirname, '..', '..', 'backend', 'package.json'));
const { Client } = backendRequire('pg');

const DEFAULT_BASE = 'http://127.0.0.1:4000/api/v1';

function baseUrl() {
  return String(process.env.E2E_BASE_URL || DEFAULT_BASE).replace(/\/+$/, '');
}

function databaseUrl() {
  const url = String(process.env.E2E_DATABASE_URL || process.env.DATABASE_URL || '').trim();
  if (!url) {
    throw new Error(
      'No database URL: set DATABASE_URL (the api container already has it) or E2E_DATABASE_URL. ' +
        'The suite needs it for the four fixture steps documented in docs/E2E.md and for cleanup.'
    );
  }
  return url;
}

// --------------------------------------------------------------------- HTTP

/**
 * One HTTP conversation with its own cookie jar.
 *
 * The browser client signs in with cookies and a double-submit CSRF token, and
 * the API also accepts a bearer token (that is what the desktop/mobile clients
 * and the older integrations use). A session can therefore act either way:
 * `auth: 'bearer'` (default once a token exists) or `auth: 'cookie'`, which
 * sends only the jar exactly as a browser would.
 */
class Session {
  constructor(label) {
    this.label = label || 'anonymous';
    this.base = baseUrl();
    this.cookies = new Map();
    this.token = '';
    this.csrf = '';
  }

  cookieHeader() {
    return Array.from(this.cookies, ([name, value]) => `${name}=${value}`).join('; ');
  }

  absorbCookies(response) {
    const list = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
    for (const raw of list) {
      const [pair] = String(raw).split(';');
      const index = pair.indexOf('=');
      if (index <= 0) continue;
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  /** Takes the tokens out of a sign-in body, exactly as the SPA does. */
  adopt(body) {
    if (!body || typeof body !== 'object') return body;
    if (typeof body.accessToken === 'string' && body.accessToken) this.token = body.accessToken;
    if (typeof body.csrfToken === 'string' && body.csrfToken) this.csrf = body.csrfToken;
    return body;
  }

  async request(method, urlPath, options = {}) {
    const target = this.base + (urlPath.startsWith('/') ? urlPath : '/' + urlPath);
    const headers = Object.assign({}, options.headers);
    const auth = options.auth || (this.token ? 'bearer' : 'none');
    if (auth === 'bearer' && this.token) headers.authorization = `Bearer ${this.token}`;
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie;
    const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    if (mutating && this.csrf && !options.skipCsrf) headers['x-csrf-token'] = this.csrf;

    let payload;
    if (options.raw !== undefined) {
      payload = options.raw;
      if (!headers['content-type'] && options.contentType) headers['content-type'] = options.contentType;
    } else if (options.body !== undefined) {
      headers['content-type'] = headers['content-type'] || 'application/json';
      payload = JSON.stringify(options.body);
    }

    // A stalled API request must fail this suite instead of keeping the
    // GitHub Actions runner alive indefinitely. 20s is below the per-test
    // timeout configured by the CI command, leaving time for finally/cleanup.
    const signal = options.signal || AbortSignal.timeout(20_000);
    const response = await fetch(target, { method, headers, body: payload, signal });
    this.absorbCookies(response);
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: response.status, body, headers: response.headers, text };
  }

  get(urlPath, options) {
    return this.request('GET', urlPath, options);
  }

  post(urlPath, body, options) {
    return this.request('POST', urlPath, Object.assign({ body }, options));
  }

  put(urlPath, body, options) {
    return this.request('PUT', urlPath, Object.assign({ body }, options));
  }

  patch(urlPath, body, options) {
    return this.request('PATCH', urlPath, Object.assign({ body }, options));
  }

  del(urlPath, options) {
    return this.request('DELETE', urlPath, options);
  }
}

// ------------------------------------------------------------- national codes

/** The official Iranian national-code check digit for nine given digits. */
function nationalCodeFrom(prefix9) {
  const digits = String(prefix9).replace(/\D/g, '').padStart(9, '0').slice(-9);
  let sum = 0;
  for (let i = 0; i < 9; i += 1) sum += Number(digits[i]) * (10 - i);
  const remainder = sum % 11;
  return digits + String(remainder < 2 ? remainder : 11 - remainder);
}

/** A random, valid national code: fresh identities never collide between runs. */
function uniqueNationalCode() {
  const base = String(100000000 + Math.floor(Math.random() * 800000000));
  return nationalCodeFrom(base);
}

/** True when a ten-digit code carries the official check digit. */
function isNationalCodeValid(code) {
  return /^\d{10}$/.test(String(code)) && nationalCodeFrom(String(code).slice(0, 9)) === String(code);
}

// ------------------------------------------------------------------ fixtures

let crcTable = null;

function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/**
 * A real, decodable PNG. The server re-encodes every stored photo with sharp,
 * so a header-only stub (what the unit fixtures use) would be refused; this
 * writes proper IHDR/IDAT/IEND chunks for a solid colour.
 */
function png(width = 8, height = 8, rgba = [64, 128, 192, 255]) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const pixel = rowStart + 1 + x * 4;
      raw[pixel] = rgba[0];
      raw[pixel + 1] = rgba[1];
      raw[pixel + 2] = rgba[2];
      raw[pixel + 3] = rgba[3];
    }
  }
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function dataUrlPng(width = 8, height = 8) {
  return 'data:image/png;base64,' + png(width, height).toString('base64');
}

function unique(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

// ------------------------------------------------------------------- context

/**
 * One suite's context: the database connection, the ids it created and the
 * cleanup that deletes them again.
 */
async function createContext() {
  const db = new Client({ connectionString: databaseUrl() });
  await db.connect();
  const ids = { users: [], workspaces: [], students: [], classes: [], exams: [], questions: [], assignments: [] };
  const context = {
    db,
    base: baseUrl(),
    ids,
    track(kind, id) {
      if (id && Array.isArray(ids[kind]) && !ids[kind].includes(id)) ids[kind].push(id);
      return id;
    },
    /** The rate-limit keys that already existed before this suite charged any. */
    rateLimitKeys: new Set()
  };

  const health = await new Session('preflight').get('/health/ready');
  if (health.status !== 200) {
    await db.end();
    throw new Error(
      `the API at ${context.base} is not ready (GET /health/ready → ${health.status} ${JSON.stringify(health.body)}). ` +
        'Start the dev stack first; see docs/E2E.md.'
    );
  }

  const rows = await db.query('SELECT key FROM auth_rate_limits');
  for (const row of rows.rows) context.rateLimitKeys.add(row.key);
  // The two address-scoped buckets the suite charges (`register:<ip>` allows 10
  // registrations per 15 minutes, `failed:<ip>` 100 failures) are reset before
  // the first request, so running the suite several times in one window does
  // not throttle it with its own history. Per-identity buckets are left alone.
  await db.query(`DELETE FROM auth_rate_limits WHERE key LIKE 'register:%' OR key LIKE 'failed:%'`);
  return context;
}

// ---------------------------------------------------------------- fixtures

/**
 * Registers a teacher through the public form — the only way a teacher account
 * can be created — and returns the pending account. The suite asserts the
 * pending state itself; `activateTeacher` then unblocks the rest of the run.
 */
async function registerTeacher(context, options = {}) {
  const http = new Session('registration');
  const email = options.email || `${unique('e2e.teacher')}@xdars.test`;
  const password = options.password || 'E2eTeacher!2026';
  const response = await http.post('/auth/teacher/register', {
    name: options.name || 'E2E Teacher',
    email,
    password,
    // A unique workspace name keeps every suite's slug apart. The suites run in
    // parallel and the registration route picks a slug by checking for a free
    // one before inserting, so two suites registering with the same name at the
    // same moment could collide on `workspaces_slug_uq` and fail with a 409.
    workspaceName: options.workspaceName || unique('E2E Workspace')
  });
  return { http, email, password, response };
}

/**
 * Fixture step 1 (documented in docs/E2E.md): the public form parks a new
 * teacher as `pending` and only a platform admin can approve them. A fresh
 * installation has no admin, so the suite approves its own fixture account.
 */
async function activateTeacher(context, userId, workspaceId) {
  await context.db.query(`UPDATE users SET status = 'active', approved_at = now() WHERE id = $1`, [userId]);
  await context.db.query(`UPDATE workspaces SET status = 'active' WHERE id = $1`, [workspaceId]);
}

/**
 * Fixture step 4 (documented in docs/E2E.md): one active class per teacher is
 * the platform default, and only the platform administrator can raise it. A
 * suite that needs a second class for the same teacher turns the permission on
 * for its own fixture account — the same column the admin's switch writes.
 */
async function allowMultipleClasses(context, teacher) {
  await context.db.query(`UPDATE teacher_profiles SET allow_multiple_classes = true WHERE user_id = $1`, [teacher.userId]);
}

async function loginTeacher(context, email, password) {
  const session = new Session(`teacher:${email}`);
  const response = await session.post('/auth/teacher/login', { email, password });
  session.adopt(response.body);
  return { session, response };
}

/** A complete teacher profile, written through the real PATCH route. */
async function completeTeacherProfile(session, options = {}) {
  const nationalCode = options.nationalCode || uniqueNationalCode();
  const response = await session.patch('/auth/me/profile', {
    firstName: options.firstName || 'E2E',
    lastName: options.lastName || 'Teacher',
    nationalCode,
    phone: options.phone || '09120000000',
    grade: options.grade || 'ششم'
  });
  return { response, nationalCode };
}

/** A ready-to-use teacher: registered, activated, signed in, profile complete. */
async function teacherFixture(context, options = {}) {
  const registered = await registerTeacher(context, options);
  const response = registered.response;
  if (response.status !== 201 || !response.body || !response.body.user) {
    throw new Error(`teacher registration failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  context.track('users', response.body.user.id);
  context.track('workspaces', response.body.workspace.id);
  await activateTeacher(context, response.body.user.id, response.body.workspace.id);
  const { session, response: login } = await loginTeacher(context, registered.email, registered.password);
  if (login.status !== 201) {
    throw new Error(`teacher login failed: ${login.status} ${JSON.stringify(login.body)}`);
  }
  const profile = await completeTeacherProfile(session, options.profile);
  if (profile.response.status !== 200) {
    throw new Error(`profile completion failed: ${profile.response.status} ${JSON.stringify(profile.response.body)}`);
  }
  return {
    session,
    email: registered.email,
    password: registered.password,
    userId: response.body.user.id,
    workspaceId: response.body.workspace.id,
    nationalCode: profile.nationalCode
  };
}

async function createClass(teacher, name) {
  const response = await teacher.session.post(`/workspaces/${teacher.workspaceId}/classes`, {
    name: name || unique('کلاس'),
    grade: 'ششم',
    subject: 'ریاضی'
  });
  if (response.status !== 201) {
    throw new Error(`class creation failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

async function createStudent(context, teacher, options = {}) {
  const nationalCode = options.nationalCode || uniqueNationalCode();
  const response = await teacher.session.post(`/workspaces/${teacher.workspaceId}/students`, {
    fullName: options.fullName || 'E2E Student',
    classId: options.classId,
    nationalCode,
    password: options.password || 'Student!2026'
  });
  if (response.status !== 201) {
    throw new Error(`student creation failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  context.track('students', response.body.id);
  return { student: response.body, nationalCode, password: options.password || 'Student!2026' };
}

async function loginStudent(nationalCode, password) {
  const session = new Session(`student:${nationalCode}`);
  const response = await session.post('/auth/student/login', { nationalCode, password });
  session.adopt(response.body);
  return { session, response };
}

async function createQuestion(teacher, overrides = {}) {
  const response = await teacher.session.post(`/workspaces/${teacher.workspaceId}/questions`, {
    type: 'mcq',
    text: 'حاصل ۲ + ۳ چند است؟',
    options: ['۴', '۵', '۶', '۷'],
    correct: 1,
    points: 2,
    subject: 'ریاضی',
    grade: 'ششم',
    ...overrides
  });
  if (response.status !== 201) {
    throw new Error(`question creation failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

async function createExam(teacher, options = {}) {
  const response = await teacher.session.post(`/workspaces/${teacher.workspaceId}/exams`, {
    title: options.title || unique('آزمون'),
    grade: 'ششم',
    subject: 'ریاضی',
    durationMinutes: options.durationMinutes === undefined ? 30 : options.durationMinutes,
    type: 'graded',
    settings: options.settings || {},
    questions: options.questions || []
  });
  if (response.status !== 201) {
    throw new Error(`exam creation failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

async function publishExam(teacher, examId) {
  const response = await teacher.session.post(`/exams/${examId}/publish`, {});
  return response;
}

async function createAssignment(teacher, options) {
  const response = await teacher.session.post(`/workspaces/${teacher.workspaceId}/assignments`, {
    examId: options.examId,
    classId: options.classId,
    studentId: options.studentId,
    dueAt: options.dueAt
  });
  if (response.status !== 201) {
    throw new Error(`assignment creation failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

/**
 * A published exam with one auto-graded MCQ and one essay, so both the automatic
 * score and the "pending manual" state are real.
 *
 * The marks add up to exactly 20 in whole quarters (8 + 12), because publishing
 * refuses any other total: the server's score gate is a rule, not a form hint.
 * The 2:3 ratio of the original 2 + 3 fixture is kept, so a suite that asserts a
 * percentage still reads the same number.
 */
async function publishedExamWithQuestions(context, teacher, options = {}) {
  const mcq = await createQuestion(teacher, {
    type: 'mcq',
    text: 'حاصل ۲ + ۳ چند است؟',
    options: ['۴', '۵', '۶', '۷'],
    correct: 1,
    points: 8
  });
  context.track('questions', mcq.id);
  const essay = await createQuestion(teacher, {
    type: 'essay',
    text: 'قانون نیوتن را توضیح دهید.',
    points: 12
  });
  context.track('questions', essay.id);
  const exam = await createExam(teacher, {
    title: options.title,
    questions: [
      { questionId: mcq.id, points: 8 },
      { questionId: essay.id, points: 12 }
    ]
  });
  context.track('exams', exam.id);
  const published = await publishExam(teacher, exam.id);
  if (published.status !== 201 && published.status !== 200) {
    throw new Error(`exam publish failed: ${published.status} ${JSON.stringify(published.body)}`);
  }
  return { exam: published.body, mcq, essay, examId: exam.id };
}

// ------------------------------------------------------------------ cleanup

/**
 * The append-only guard on `audit_events` is switched off for the length of the
 * cleanup transaction only, because its foreign keys to workspaces/users/
 * students are NO ACTION: without deleting the audit rows this suite wrote, the
 * records it created could never be deleted. Postgres DDL is transactional, so
 * a failed cleanup rolls the trigger back into place.
 */
const CLEANUP_DDL = [
  `ALTER TABLE audit_events DISABLE TRIGGER audit_events_no_mutation`,
  `ALTER TABLE audit_events ENABLE TRIGGER audit_events_no_mutation`
];

/**
 * Each step names the id sets its placeholders stand for, in order, so a
 * statement that needs one set never sends unused bind parameters (Postgres
 * refuses to guess the type of a parameter the statement does not use).
 */
const CLEANUP_STEPS = [
  {
    sql: `DELETE FROM audit_events
            WHERE workspace_id = ANY($1::uuid[]) OR actor_user_id = ANY($2::uuid[]) OR actor_student_id = ANY($3::uuid[])`,
    args: ['workspaces', 'users', 'students']
  },
  {
    sql: `DELETE FROM auth_events WHERE user_id = ANY($1::uuid[]) OR student_id = ANY($2::uuid[])`,
    args: ['users', 'students']
  },
  { sql: `DELETE FROM published_results WHERE workspace_id = ANY($1::uuid[])`, args: ['workspaces'] },
  { sql: `DELETE FROM grading_records WHERE workspace_id = ANY($1::uuid[])`, args: ['workspaces'] },
  {
    sql: `DELETE FROM exam_answers WHERE attempt_id IN (SELECT id FROM exam_attempts WHERE workspace_id = ANY($1::uuid[]))`,
    args: ['workspaces']
  },
  { sql: `DELETE FROM exam_attempts WHERE workspace_id = ANY($1::uuid[])`, args: ['workspaces'] },
  { sql: `DELETE FROM exam_assignments WHERE workspace_id = ANY($1::uuid[])`, args: ['workspaces'] },
  {
    sql: `DELETE FROM exam_questions WHERE exam_id IN (SELECT id FROM exams WHERE workspace_id = ANY($1::uuid[]))`,
    args: ['workspaces']
  },
  { sql: `DELETE FROM exams WHERE workspace_id = ANY($1::uuid[])`, args: ['workspaces'] },
  { sql: `DELETE FROM questions WHERE workspace_id = ANY($1::uuid[])`, args: ['workspaces'] },
  {
    sql: `DELETE FROM refresh_sessions WHERE user_id = ANY($1::uuid[]) OR student_id = ANY($2::uuid[])`,
    args: ['users', 'students']
  },
  { sql: `DELETE FROM student_photos WHERE student_id = ANY($1::uuid[])`, args: ['students'] },
  { sql: `DELETE FROM student_credentials WHERE student_id = ANY($1::uuid[])`, args: ['students'] },
  {
    sql: `DELETE FROM student_enrollments WHERE workspace_id = ANY($1::uuid[]) OR student_id = ANY($2::uuid[])`,
    args: ['workspaces', 'students']
  },
  { sql: `DELETE FROM students WHERE id = ANY($1::uuid[])`, args: ['students'] },
  { sql: `DELETE FROM teacher_profiles WHERE user_id = ANY($1::uuid[])`, args: ['users'] },
  { sql: `DELETE FROM classes WHERE workspace_id = ANY($1::uuid[])`, args: ['workspaces'] },
  { sql: `DELETE FROM workspace_memberships WHERE workspace_id = ANY($1::uuid[])`, args: ['workspaces'] },
  { sql: `DELETE FROM workspaces WHERE id = ANY($1::uuid[])`, args: ['workspaces'] },
  { sql: `DELETE FROM users WHERE id = ANY($1::uuid[])`, args: ['users'] }
];

const LEFTOVER_QUERIES = {
  users: { sql: `SELECT count(*)::int AS n FROM users WHERE id = ANY($1::uuid[])`, args: ['users'] },
  workspaces: { sql: `SELECT count(*)::int AS n FROM workspaces WHERE id = ANY($1::uuid[])`, args: ['workspaces'] },
  teacher_profiles: {
    sql: `SELECT count(*)::int AS n FROM teacher_profiles WHERE user_id = ANY($1::uuid[])`,
    args: ['users']
  },
  workspace_memberships: {
    sql: `SELECT count(*)::int AS n FROM workspace_memberships WHERE workspace_id = ANY($1::uuid[])`,
    args: ['workspaces']
  },
  students: { sql: `SELECT count(*)::int AS n FROM students WHERE id = ANY($1::uuid[])`, args: ['students'] },
  student_enrollments: {
    sql: `SELECT count(*)::int AS n FROM student_enrollments WHERE workspace_id = ANY($1::uuid[]) OR student_id = ANY($2::uuid[])`,
    args: ['workspaces', 'students']
  },
  student_credentials: {
    sql: `SELECT count(*)::int AS n FROM student_credentials WHERE student_id = ANY($1::uuid[])`,
    args: ['students']
  },
  student_photos: {
    sql: `SELECT count(*)::int AS n FROM student_photos WHERE student_id = ANY($1::uuid[])`,
    args: ['students']
  },
  classes: { sql: `SELECT count(*)::int AS n FROM classes WHERE workspace_id = ANY($1::uuid[])`, args: ['workspaces'] },
  questions: { sql: `SELECT count(*)::int AS n FROM questions WHERE workspace_id = ANY($1::uuid[])`, args: ['workspaces'] },
  exams: { sql: `SELECT count(*)::int AS n FROM exams WHERE workspace_id = ANY($1::uuid[])`, args: ['workspaces'] },
  exam_questions: {
    sql: `SELECT count(*)::int AS n FROM exam_questions WHERE exam_id IN (SELECT id FROM exams WHERE workspace_id = ANY($1::uuid[]))`,
    args: ['workspaces']
  },
  exam_assignments: {
    sql: `SELECT count(*)::int AS n FROM exam_assignments WHERE workspace_id = ANY($1::uuid[])`,
    args: ['workspaces']
  },
  exam_attempts: {
    sql: `SELECT count(*)::int AS n FROM exam_attempts WHERE workspace_id = ANY($1::uuid[])`,
    args: ['workspaces']
  },
  exam_answers: {
    sql: `SELECT count(*)::int AS n FROM exam_answers WHERE attempt_id IN (SELECT id FROM exam_attempts WHERE workspace_id = ANY($1::uuid[]))`,
    args: ['workspaces']
  },
  grading_records: {
    sql: `SELECT count(*)::int AS n FROM grading_records WHERE workspace_id = ANY($1::uuid[])`,
    args: ['workspaces']
  },
  published_results: {
    sql: `SELECT count(*)::int AS n FROM published_results WHERE workspace_id = ANY($1::uuid[])`,
    args: ['workspaces']
  },
  refresh_sessions: {
    sql: `SELECT count(*)::int AS n FROM refresh_sessions WHERE user_id = ANY($1::uuid[]) OR student_id = ANY($2::uuid[])`,
    args: ['users', 'students']
  },
  audit_events: {
    sql: `SELECT count(*)::int AS n FROM audit_events
            WHERE workspace_id = ANY($1::uuid[]) OR actor_user_id = ANY($2::uuid[]) OR actor_student_id = ANY($3::uuid[])`,
    args: ['workspaces', 'users', 'students']
  },
  auth_events: {
    sql: `SELECT count(*)::int AS n FROM auth_events WHERE user_id = ANY($1::uuid[]) OR student_id = ANY($2::uuid[])`,
    args: ['users', 'students']
  }
};

const NO_MATCH = '00000000-0000-0000-0000-000000000000';

/** Runs one statement with the id sets its placeholders name. */
function runStatement(db, step, sets) {
  return db.query(step.sql, step.args.map((name) => sets[name]));
}

/**
 * Deletes every row this suite created and returns the counts that remain
 * (all zero). Also drops the authentication rate-limit buckets the suite
 * charged, so a repeated run is not throttled by its own previous run, and
 * confirms the append-only audit trigger is back in place.
 */
async function cleanup(context) {
  const sets = {
    workspaces: context.ids.workspaces.length ? context.ids.workspaces : [NO_MATCH],
    users: context.ids.users.length ? context.ids.users : [NO_MATCH],
    students: context.ids.students.length ? context.ids.students : [NO_MATCH]
  };

  await context.db.query('BEGIN');
  try {
    // DDL cannot carry bind parameters; the two statements are fixed text and
    // the delete they wrap is parameterised below.
    await context.db.query(CLEANUP_DDL[0]);
    for (const step of CLEANUP_STEPS) await runStatement(context.db, step, sets);
    await context.db.query(CLEANUP_DDL[1]);
    // Only the buckets this run charged: the snapshot taken at start tells the
    // suite which keys are new, so another process's budget is left alone. The
    // two address-scoped buckets are always cleared, because the final
    // "the deleted account can no longer sign in" checks charge them again.
    const current = await context.db.query('SELECT key FROM auth_rate_limits');
    const added = current.rows.map((row) => row.key).filter((key) => !context.rateLimitKeys.has(key));
    if (added.length) {
      await context.db.query('DELETE FROM auth_rate_limits WHERE key = ANY($1::varchar[])', [added]);
    }
    await context.db.query(`DELETE FROM auth_rate_limits WHERE key LIKE 'register:%' OR key LIKE 'failed:%'`);
    await context.db.query('COMMIT');
  } catch (error) {
    await context.db.query('ROLLBACK');
    throw error;
  }

  const leftover = {};
  for (const [name, step] of Object.entries(LEFTOVER_QUERIES)) {
    const result = await runStatement(context.db, step, sets);
    leftover[name] = Number(result.rows[0].n);
  }
  const trigger = await context.db.query(
    `SELECT tgenabled FROM pg_trigger WHERE tgname = 'audit_events_no_mutation'`
  );
  leftover.audit_trigger_enabled = trigger.rows.length === 1 && trigger.rows[0].tgenabled === 'O';
  return leftover;
}

async function closeContext(context) {
  await context.db.end();
}

module.exports = {
  Session,
  createContext,
  closeContext,
  cleanup,
  registerTeacher,
  activateTeacher,
  allowMultipleClasses,
  loginTeacher,
  completeTeacherProfile,
  teacherFixture,
  createClass,
  createStudent,
  loginStudent,
  createQuestion,
  createExam,
  publishExam,
  createAssignment,
  publishedExamWithQuestions,
  nationalCodeFrom,
  uniqueNationalCode,
  isNationalCodeValid,
  png,
  dataUrlPng,
  unique,
  sha256
};
