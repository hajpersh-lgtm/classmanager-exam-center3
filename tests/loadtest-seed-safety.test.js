'use strict';
/*
 * Seeder safety against a failing or hostile server.
 *
 * Three audit findings are pinned here:
 *
 *   1. an inventory read that failed was turned into an empty list, so a network,
 *      permission or API error read as "this workspace holds nothing foreign" —
 *      and the run then wrote, reset or imported;
 *   2. student credentials were emitted for accounts whose identity was only
 *      "the last four digits of the national code match", and only a sample of
 *      them ever signed in;
 *   3. the seeder changed data before its ownership gate: it registered the
 *      teacher account and PATCHed the teacher profile with the error swallowed,
 *      both in front of the read and ownership checks.
 *
 * Request classes are therefore counted separately below, never lumped into one
 * "auth" bucket: a session request (sign-in), an account write (register or
 * profile) and a workspace write are three different things, and only the first
 * is allowed to precede the ownership gate.
 *
 * Every test stubs `fetch` and runs the real `tools/loadtest/seed.mjs` as a fresh
 * module, so the assertions are about the seeder's own behaviour and not a copy
 * of it. No request leaves the process.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SEED_URL = pathToFileURL(path.join(__dirname, '..', 'tools', 'loadtest', 'seed.mjs')).href;
const WS_PATH = '/workspaces/ws-1';

let fixtures = null;
let manifestModule = null;
let seedManifestModule = null;
before(async () => {
  fixtures = await import(pathToFileURL(path.join(__dirname, '..', 'tools', 'loadtest', 'fixtures.js')).href);
  manifestModule = await import(pathToFileURL(path.join(__dirname, '..', 'tools', 'loadtest', 'manifest.js')).href);
  seedManifestModule = await import(
    pathToFileURL(path.join(__dirname, '..', 'tools', 'loadtest', 'seed-manifest.js')).href
  );
});

// --------------------------------------------------------------- the stub

const workspace = () => ({
  id: 'ws-1',
  slug: fixtures.WORKSPACE_SLUG,
  name: fixtures.WORKSPACE_NAME,
  ownerUserId: 'user-1',
  role: 'owner'
});

const mask = (code) => `***${String(code).slice(-4)}`;
const envelope = (items) => ({ items: items, page: 1, pageSize: 100, total: items.length, totalPages: 1 });

function response(status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status: status,
    headers: { getSetCookie: () => [] },
    text: async () => text
  };
}

const rosterRow = (row, index) => ({
  id: `student-${index}`,
  fullName: row.fullName,
  nationalCodeMasked: mask(row.nationalCode),
  hasNationalCode: true
});

/** A stand-in API: real routes, real envelopes, no socket. */
function createServer(options, requests) {
  const settings = options || {};
  const state = {
    classes: settings.classes || [{ id: 'class-1', name: fixtures.CLASS_NAME }],
    roster: (settings.roster || []).slice(),
    exams: (settings.exams || []).slice(),
    assignments: (settings.assignments || []).slice(),
    questions: (settings.questions || []).slice(),
    registered: 0,
    profileWrites: 0,
    profileComplete: settings.profileComplete === true
  };

  return async function fetchStub(input, init) {
    const request = init || {};
    const route = new URL(String(input)).pathname.replace(/^\/api\/v1/, '');
    const method = String(request.method || 'GET').toUpperCase();
    const body = request.body ? JSON.parse(request.body) : undefined;
    const record = { method: method, route: route, url: String(input), body: body };
    requests.push(record);

    if (settings.fail) {
      const failure = settings.fail(record, requests);
      if (failure && failure.network) throw new Error(failure.network);
      if (failure) return response(failure.status, failure.body);
    }

    if (method === 'POST' && route === '/auth/teacher/login') {
      if (settings.teacherLogin) return settings.teacherLogin(body, state);
      return response(200, { user: { id: 'teacher-1' } });
    }
    if (method === 'POST' && route === '/auth/teacher/register') {
      state.registered += 1;
      if (settings.register) return settings.register(body, state);
      return response(201, { approved: true });
    }
    if (method === 'GET' && route === '/auth/me') return response(200, { profileComplete: state.profileComplete === true });
    if (method === 'PATCH' && route === '/auth/me/profile') {
      state.profileWrites += 1;
      state.profileComplete = true;
      return response(200, {});
    }
    if (method === 'GET' && route === '/workspaces') return response(200, [workspace()]);

    if (method === 'GET' && route === `${WS_PATH}/classes`) return response(200, envelope(state.classes));
    if (method === 'GET' && route === `${WS_PATH}/exams`) return response(200, envelope(state.exams));
    if (method === 'GET' && route === `${WS_PATH}/questions`) return response(200, envelope(state.questions));
    if (method === 'GET' && route === `${WS_PATH}/students`) return response(200, envelope(state.roster));
    if (method === 'GET' && route === `${WS_PATH}/assignments`) return response(200, envelope(state.assignments));

    if (method === 'POST' && route === `${WS_PATH}/students/import`) {
      const incoming = Array.isArray(body && body.students) ? body.students : [];
      for (const row of incoming) state.roster.push(rosterRow(row, state.roster.length));
      return response(200, { created: incoming.length, skipped: 0, errors: [] });
    }

    if (method === 'POST' && route === `${WS_PATH}/questions`) {
      const question = Object.assign({ id: `question-${state.questions.length + 1}` }, body);
      state.questions.push(question);
      return response(201, question);
    }

    if (method === 'POST' && route === `${WS_PATH}/exams`) {
      const exam = { id: `exam-${state.exams.length + 1}`, title: body.title, status: 'draft' };
      state.exams.push(exam);
      return response(201, exam);
    }

    if (method === 'POST' && /^\/exams\/[^/]+\/publish$/.test(route)) {
      const id = route.split('/')[2];
      const exam = state.exams.find((row) => row.id === id);
      if (!exam) return response(404, { error: 'no such exam' });
      exam.status = 'published';
      return response(200, Object.assign({}, exam));
    }

    if (method === 'POST' && route === `${WS_PATH}/assignments`) {
      const assignment = { id: `assignment-${state.assignments.length + 1}`, examId: body.examId, classId: body.classId };
      state.assignments.push(assignment);
      return response(201, assignment);
    }

    if (method === 'POST' && route === '/auth/student/login') {
      if (settings.studentLogin) return settings.studentLogin(body, state);
      return response(200, { user: { id: 'student-1' } });
    }

    if (method === 'DELETE') return response(200, { ok: true });

    return response(404, { error: `unexpected ${method} ${route}` });
  };
}

// --------------------------------------------------------------- the runner

const ENV_KEYS = [
  'BASE',
  'LOADTEST_ENV',
  'ALLOW_REMOTE',
  'CONFIRM_REMOTE_TARGET',
  'RESET',
  'CONFIRM_RESET',
  'OUT_DIR',
  'STUDENTS',
  'QUESTIONS',
  'LEVELS',
  'RUN',
  'VERIFY_PAUSE_MS',
  'TEACHER_EMAIL',
  'TEACHER_PASSWORD',
  'STUDENT_PASSWORD'
];

let caseId = 0;

/** Runs the real seeder against the stub and returns what it did. */
async function runSeed(options) {
  const settings = options || {};
  const dir = settings.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-seed-'));
  if (settings.prepare) settings.prepare(dir);

  const requests = [];
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  const savedFetch = globalThis.fetch;
  const savedLog = console.log;

  Object.assign(process.env, {
    BASE: 'http://127.0.0.1:4100/api/v1',
    OUT_DIR: dir,
    STUDENTS: '3',
    QUESTIONS: '2',
    LEVELS: '5',
    RUN: 'test-run',
    VERIFY_PAUSE_MS: '0'
  });
  if (settings.env) Object.assign(process.env, settings.env);

  globalThis.fetch = createServer(settings, requests);
  const logs = [];
  console.log = (...parts) => logs.push(parts.join(' '));
  let error = null;
  try {
    await import(`${SEED_URL}?case=${++caseId}`);
  } catch (thrown) {
    error = thrown;
  } finally {
    globalThis.fetch = savedFetch;
    console.log = savedLog;
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
  return { error: error, requests: requests, dir: dir, logs: logs };
}

/**
 * Requests that only establish a session. They change no workspace or account
 * data, and the seeder has to make one before it can read anything — so a login
 * is not a write. Nothing else is excused this way.
 */
const SESSION_ROUTES = new Set(['/auth/teacher/login', '/auth/student/login']);
/** Account bootstrap: creating the teacher account or changing its profile. */
const ACCOUNT_ROUTES = new Set(['/auth/teacher/register', '/auth/me/profile']);
/** Every request that would change data, session establishment excepted. */
const mutations = (requests) => requests.filter((row) => row.method !== 'GET' && !SESSION_ROUTES.has(row.route));
/** Account-level writes: bootstrap only, never part of a seeder run. */
const accountWrites = (requests) => mutations(requests).filter((row) => ACCOUNT_ROUTES.has(row.route));
/** Workspace data writes: classes, students, exams, questions, assignments, imports, deletes. */
const workspaceWrites = (requests) => mutations(requests).filter((row) => !ACCOUNT_ROUTES.has(row.route));
const registrations = (requests) => requests.filter((row) => row.route === '/auth/teacher/register');
const profileWrites = (requests) => requests.filter((row) => row.route === '/auth/me/profile');
const deletes = (requests) => requests.filter((row) => row.method === 'DELETE');
const probes = (requests) => requests.filter((row) => row.route === '/auth/student/login');

function writeManifest(dir, workspaceId, rows) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, manifestModule.STUDENT_MANIFEST_FILE),
    JSON.stringify(
      {
        workspaceId: workspaceId,
        students: rows.map((row) => ({
          fullName: row.fullName,
          nationalCodeHash: manifestModule.nationalCodeHash(row.nationalCode)
        }))
      },
      null,
      2
    )
  );
}

function writeMarker(dir, workspaceId) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fixtures.json'), JSON.stringify({ workspaceId: workspaceId }, null, 2));
}

/** The record ownership manifest this seeder would have written. */
function writeSeedManifest(dir, workspaceId, ids) {
  const list = ids || {};
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, seedManifestModule.SEED_MANIFEST_FILE),
    JSON.stringify(
      {
        version: seedManifestModule.SEED_MANIFEST_VERSION,
        workspaceId: workspaceId,
        runId: 'old-run',
        createdAt: new Date().toISOString(),
        classIds: list.classIds || [],
        questionIds: list.questionIds || [],
        examIds: list.examIds || [],
        assignmentIds: list.assignmentIds || []
      },
      null,
      2
    )
  );
}

const outputFile = (dir, name) => path.join(dir, name);
const cleanup = (t, dir) => t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

// ------------------------------------------------- 1. fail-closed inventory

for (const endpoint of ['classes', 'exams', 'questions', 'students']) {
  test(`a failed ${endpoint} inventory read stops the seeder with zero writes`, async (t) => {
    const run = await runSeed({
      fail: (request) =>
        request.method === 'GET' && request.route === `${WS_PATH}/${endpoint}`
          ? { status: 500, body: { error: 'inventory unavailable' } }
          : null
    });
    cleanup(t, run.dir);

    assert.ok(run.error, `the seeder must stop when ${endpoint} can not be read`);
    assert.match(run.error.message, new RegExp(`${WS_PATH}/${endpoint}`), 'the message names the endpoint');
    assert.match(run.error.message, /could not read/);
    assert.match(run.error.message, /500/, 'the message carries the reason');
    assert.equal(mutations(run.requests).length, 0, 'no write, import or reset after a failed inventory read');
    assert.equal(accountWrites(run.requests).length, 0, 'not one account write either: no register, no profile change');
    assert.equal(workspaceWrites(run.requests).length, 0, 'no workspace, student, exam or question write');
    assert.equal(deletes(run.requests).length, 0);
    assert.equal(fs.existsSync(outputFile(run.dir, 'students.json')), false);
    assert.equal(fs.existsSync(outputFile(run.dir, 'fixtures.json')), false);
    assert.equal(fs.existsSync(outputFile(run.dir, manifestModule.STUDENT_MANIFEST_FILE)), false);
  });
}

test('a network failure on an inventory read is not an empty list', async (t) => {
  const run = await runSeed({
    fail: (request) =>
      request.method === 'GET' && request.route === `${WS_PATH}/questions`
        ? { network: 'connect ECONNREFUSED 127.0.0.1:4100' }
        : null
  });
  cleanup(t, run.dir);

  assert.ok(run.error);
  assert.match(run.error.message, /ECONNREFUSED/);
  assert.match(run.error.message, new RegExp(`${WS_PATH}/questions`));
  assert.equal(mutations(run.requests).length, 0);
});

test('a permission failure on the roster is not an empty roster', async (t) => {
  const run = await runSeed({
    fail: (request) =>
      request.method === 'GET' && request.route === `${WS_PATH}/students`
        ? { status: 403, body: { error: 'forbidden' } }
        : null
  });
  cleanup(t, run.dir);

  assert.ok(run.error);
  assert.match(run.error.message, /403/);
  assert.equal(mutations(run.requests).length, 0);
  assert.equal(fs.existsSync(outputFile(run.dir, 'students.json')), false);
});

for (const endpoint of ['exams', 'assignments', 'questions']) {
  test(`a failed ${endpoint} read in the reset path deletes nothing`, async (t) => {
    let seen = 0;
    const run = await runSeed({
      env: { RESET: '1', CONFIRM_RESET: '1' },
      prepare: (dir) =>
        writeSeedManifest(dir, 'ws-1', {
          classIds: ['class-1'],
          questionIds: ['question-ours'],
          examIds: ['exam-ours'],
          assignmentIds: ['assignment-ours']
        }),
      fail: (request) => {
        if (request.method !== 'GET' || request.route !== `${WS_PATH}/${endpoint}`) return null;
        seen += 1;
        // The ownership gate reads exams and questions once; the reset re-read fails.
        const failAt = endpoint === 'assignments' ? 1 : 2;
        return seen === failAt ? { status: 500, body: { error: 'reset list unavailable' } } : null;
      }
    });
    cleanup(t, run.dir);

    assert.ok(run.error, 'the reset must stop');
    assert.match(run.error.message, new RegExp(endpoint));
    assert.equal(deletes(run.requests).length, 0, 'not one delete after a failed reset read');
    assert.equal(mutations(run.requests).length, 0);
  });
}

test('a reset still deletes only its own rows when every read succeeds', async (t) => {
  const rows = fixtures.studentRows(3, 'Student123!');
  const run = await runSeed({
    env: { RESET: '1', CONFIRM_RESET: '1' },
    prepare: (dir) => {
      writeMarker(dir, 'ws-1');
      writeManifest(dir, 'ws-1', rows);
      writeSeedManifest(dir, 'ws-1', {
        classIds: ['class-1'],
        questionIds: ['question-ours'],
        examIds: ['exam-ours'],
        assignmentIds: ['assignment-ours']
      });
    },
    exams: [
      { id: 'exam-ours', title: fixtures.examTitle(50, 'old-run') },
      { id: 'exam-foreign', title: 'Final term exam' }
    ],
    assignments: [
      { id: 'assignment-ours', examId: 'exam-ours', classId: 'class-1' },
      { id: 'assignment-foreign', examId: 'exam-foreign', classId: 'class-1' }
    ],
    questions: [
      Object.assign({ id: 'question-ours' }, fixtures.questionDraft(0)),
      { id: 'question-foreign', text: 'What is a cell?' }
    ],
    roster: rows.map(rosterRow)
  });
  cleanup(t, run.dir);
  assert.equal(run.error, null, run.error && run.error.message);

  const deleted = deletes(run.requests).map((row) => row.route);
  assert.deepEqual(deleted.sort(), ['/assignments/assignment-ours', '/exams/exam-ours', '/questions/question-ours']);
});

// ---------------------------------------- 2. student identity and credentials

test('an existing mask-matching student without manifest proof stops the seeder', async (t) => {
  const rows = fixtures.studentRows(3, 'Student123!');
  const run = await runSeed({ roster: [rosterRow(rows[0], 0)] });
  cleanup(t, run.dir);

  assert.ok(run.error, 'a mask match alone is not proof');
  assert.match(run.error.message, /last four digits/);
  assert.match(run.error.message, /can not prove the credentials belong to it/);
  assert.equal(mutations(run.requests).length, 0);
  assert.equal(probes(run.requests).length, 0, 'no sign-in probe for a row it refuses');
  assert.equal(fs.existsSync(outputFile(run.dir, 'students.json')), false);
});

test('an existing account whose password does not work stops the seeder', async (t) => {
  const rows = fixtures.studentRows(3, 'Student123!');
  const run = await runSeed({
    prepare: (dir) => writeManifest(dir, 'ws-1', rows),
    roster: rows.map(rosterRow),
    studentLogin: () => response(401, { error: 'invalid credentials' })
  });
  cleanup(t, run.dir);

  assert.ok(run.error);
  assert.match(run.error.message, /refused \(401\)/);
  assert.match(run.error.message, /No students\.json was written/);
  assert.equal(mutations(run.requests).length, 0, 'nothing is written after a refused password');
  assert.equal(fs.existsSync(outputFile(run.dir, 'students.json')), false);
});

test('a manifest from another environment stops the seeder before any write', async (t) => {
  const rows = fixtures.studentRows(3, 'Student123!');
  const run = await runSeed({
    prepare: (dir) => writeManifest(dir, 'ws-other', rows),
    roster: rows.map(rosterRow)
  });
  cleanup(t, run.dir);

  assert.ok(run.error);
  assert.match(run.error.message, /belongs to workspace ws-other, not ws-1/);
  assert.equal(mutations(run.requests).length, 0);
  assert.equal(deletes(run.requests).length, 0);
  assert.equal(fs.existsSync(outputFile(run.dir, 'students.json')), false);
});

test('a 429 stops the run, is never retried and emits nothing', async (t) => {
  const rows = fixtures.studentRows(3, 'Student123!');
  const run = await runSeed({
    prepare: (dir) => writeManifest(dir, 'ws-1', rows),
    roster: rows.map(rosterRow),
    studentLogin: () => response(429, { error: 'too many attempts' })
  });
  cleanup(t, run.dir);

  assert.ok(run.error);
  assert.match(run.error.message, /429/);
  assert.match(run.error.message, /never retries past the limiter/);
  assert.equal(probes(run.requests).length, 1, 'a 429 is never retried');
  assert.equal(mutations(run.requests).length, 0);
  assert.equal(fs.existsSync(outputFile(run.dir, 'students.json')), false);
});

test('a 429 during the first import still writes no students.json', async (t) => {
  const run = await runSeed({ studentLogin: () => response(429, { error: 'too many attempts' }) });
  cleanup(t, run.dir);

  assert.ok(run.error);
  assert.match(run.error.message, /429/);
  assert.equal(probes(run.requests).length, 1);
  assert.equal(fs.existsSync(outputFile(run.dir, 'students.json')), false);
  // The manifest records what this run created, so the next attempt can prove it.
  const manifest = JSON.parse(fs.readFileSync(outputFile(run.dir, manifestModule.STUDENT_MANIFEST_FILE), 'utf8'));
  assert.equal(manifest.workspaceId, 'ws-1');
  assert.equal(manifest.students.length, 3);
});

test('a rerun proves existing accounts from the manifest and verifies every one', async (t) => {
  const rows = fixtures.studentRows(3, 'Student123!');
  const run = await runSeed({
    prepare: (dir) => writeManifest(dir, 'ws-1', rows),
    roster: rows.map(rosterRow)
  });
  cleanup(t, run.dir);

  assert.equal(run.error, null, run.error && run.error.message);
  assert.equal(
    run.requests.filter((row) => row.route === `${WS_PATH}/students/import`).length,
    0,
    'nothing to import: the manifest proves the accounts'
  );
  assert.equal(probes(run.requests).length, 3, 'every emitted account signed in');
  assert.equal(JSON.parse(fs.readFileSync(outputFile(run.dir, 'students.json'), 'utf8')).length, 3);
});

test('a successful run emits only proven accounts and records them in the manifest', async (t) => {
  const run = await runSeed({});
  cleanup(t, run.dir);
  assert.equal(run.error, null, run.error && run.error.message);

  const written = JSON.parse(fs.readFileSync(outputFile(run.dir, 'students.json'), 'utf8'));
  assert.equal(written.length, 3);
  const expected = fixtures.studentRows(3, 'Student123!');
  assert.deepEqual(written.map((row) => row.fullName), expected.map((row) => row.fullName));

  const manifest = JSON.parse(fs.readFileSync(outputFile(run.dir, manifestModule.STUDENT_MANIFEST_FILE), 'utf8'));
  assert.equal(manifest.workspaceId, 'ws-1');
  assert.deepEqual(
    manifest.students.map((row) => row.nationalCodeHash),
    expected.map((row) => manifestModule.nationalCodeHash(row.nationalCode))
  );

  const fixturesJson = JSON.parse(fs.readFileSync(outputFile(run.dir, 'fixtures.json'), 'utf8'));
  assert.equal(fixturesJson.workspaceId, 'ws-1');
  assert.ok(fixturesJson.exam_5);
  assert.ok(fixturesJson.assignment_5);

  assert.equal(probes(run.requests).length, 3, 'every emitted account was proven by sign-in, not a sample');
  const imports = run.requests.filter((row) => row.route === `${WS_PATH}/students/import`);
  assert.equal(imports.length, 1);
  assert.equal(imports[0].body.students.length, 3);
  assert.equal(deletes(run.requests).length, 0);
});

// --------------------------------- 3. no write before the ownership gate

test('a seeder run signs in only and writes nothing before the ownership gate', async (t) => {
  const run = await runSeed({});
  cleanup(t, run.dir);
  assert.equal(run.error, null, run.error && run.error.message);

  assert.equal(registrations(run.requests).length, 0, 'the seeder never registers the teacher account');
  assert.equal(profileWrites(run.requests).length, 0, 'the seeder never changes the teacher profile');
  assert.equal(accountWrites(run.requests).length, 0);

  // The gate reads every inventory list; no data-changing request may precede it.
  const gateReads = ['classes', 'exams', 'questions', 'students'].map((name) =>
    run.requests.findIndex((row) => row.method === 'GET' && row.route === `${WS_PATH}/${name}`)
  );
  assert.ok(gateReads.every((index) => index >= 0), 'the gate read every inventory list');
  const gateEnd = Math.max(...gateReads);
  const firstMutation = run.requests.findIndex((row) => mutations([row]).length === 1);
  assert.ok(firstMutation > gateEnd, `the first data-changing request (index ${firstMutation}) follows the gate (index ${gateEnd})`);

  // The only request in front of the gate is the sign-in that authorizes it.
  const beforeGate = run.requests.slice(0, gateReads[0]).filter((row) => row.method !== 'GET');
  assert.deepEqual(
    beforeGate.map((row) => `${row.method} ${row.route}`),
    ['POST /auth/teacher/login'],
    'sign-in is the only non-read request before the first inventory read'
  );
});

test('a teacher account that can not sign in stops the seeder with zero writes', async (t) => {
  const run = await runSeed({ teacherLogin: () => response(401, { error: 'invalid credentials' }) });
  cleanup(t, run.dir);

  assert.ok(run.error, 'a missing or wrong account stops the run');
  assert.match(run.error.message, /bootstrap-teacher\.mjs/, 'it names the separate bootstrap step');
  assert.match(run.error.message, /never registers an account/);
  assert.equal(registrations(run.requests).length, 0, 'the seeder never registers instead');
  assert.equal(mutations(run.requests).length, 0, 'no write of any kind, account or workspace');
  assert.equal(fs.existsSync(outputFile(run.dir, 'fixtures.json')), false);
  assert.equal(fs.existsSync(outputFile(run.dir, 'students.json')), false);
});

test('a rate limited teacher sign-in stops the seeder without registering', async (t) => {
  const run = await runSeed({ teacherLogin: () => response(429, { error: 'too many attempts' }) });
  cleanup(t, run.dir);

  assert.ok(run.error);
  assert.match(run.error.message, /429/);
  assert.equal(registrations(run.requests).length, 0);
  assert.equal(mutations(run.requests).length, 0);
});

// ------------------------------------ 4. the separate account bootstrap step

const BOOTSTRAP_URL = pathToFileURL(path.join(__dirname, '..', 'tools', 'loadtest', 'bootstrap-teacher.mjs')).href;

/** Runs the real bootstrap script against the stub and returns what it did. */
async function runBootstrap(options) {
  const settings = options || {};
  const requests = [];
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  const savedFetch = globalThis.fetch;
  const savedLog = console.log;

  Object.assign(process.env, {
    BASE: 'http://127.0.0.1:4100/api/v1',
    TEACHER_EMAIL: 'r12.teacher@example.test',
    TEACHER_PASSWORD: 'LoadTest123!'
  });

  globalThis.fetch = createServer(settings, requests);
  console.log = () => {};
  let error = null;
  try {
    await import(`${BOOTSTRAP_URL}?case=${++caseId}`);
  } catch (thrown) {
    error = thrown;
  } finally {
    globalThis.fetch = savedFetch;
    console.log = savedLog;
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
  return { error: error, requests: requests };
}

test('the bootstrap step registers a missing teacher and completes its profile once', async (t) => {
  let signedUp = false;
  const run = await runBootstrap({
    teacherLogin: () => (signedUp ? response(200, { user: { id: 'teacher-1' } }) : response(401, { error: 'no such account' })),
    register: () => {
      signedUp = true;
      return response(201, { approved: true });
    }
  });

  assert.equal(run.error, null, run.error && run.error.message);
  assert.equal(registrations(run.requests).length, 1);
  assert.equal(profileWrites(run.requests).length, 1, 'the profile is written once, by the bootstrap only');
  assert.equal(run.requests.filter((row) => row.route === '/auth/me').length, 2, 'written, then re-read to prove it');
  assert.equal(workspaceWrites(run.requests).length, 0, 'the bootstrap touches no workspace data');
});

test('the bootstrap step changes nothing for an account that is already ready', async (t) => {
  const run = await runBootstrap({ profileComplete: true });

  assert.equal(run.error, null, run.error && run.error.message);
  assert.equal(registrations(run.requests).length, 0);
  assert.equal(profileWrites(run.requests).length, 0, 'a ready account is left untouched');
  assert.equal(mutations(run.requests).length, 0);
});

test('a pending registration stops the bootstrap before any profile write', async (t) => {
  const run = await runBootstrap({
    teacherLogin: () => response(401, { error: 'no such account' }),
    register: () => response(201, { approved: false })
  });

  assert.ok(run.error, 'a pending account gets no session and no profile');
  assert.match(run.error.message, /pending/);
  assert.equal(profileWrites(run.requests).length, 0);
  assert.deepEqual(
    mutations(run.requests).map((row) => `${row.method} ${row.route}`),
    ['POST /auth/teacher/register'],
    'registering the account is the only write; nothing followed it'
  );
});

// ------------------------------- 5. owner-only, atomic credential output

const modeOf = (target) => fs.statSync(target).mode & 0o777;
const octal = (mode) => `0${mode.toString(8).padStart(3, '0')}`;

test('a successful run leaves OUT_DIR at 0700 and every output file at 0600', async (t) => {
  const run = await runSeed({});
  cleanup(t, run.dir);
  assert.equal(run.error, null, run.error && run.error.message);

  assert.equal(modeOf(run.dir), 0o700, `OUT_DIR must be 0700, not ${octal(modeOf(run.dir))}`);
  for (const name of [
    'fixtures.json',
    'students.json',
    manifestModule.STUDENT_MANIFEST_FILE,
    seedManifestModule.SEED_MANIFEST_FILE
  ]) {
    const file = outputFile(run.dir, name);
    assert.ok(fs.existsSync(file), `${name} exists`);
    assert.equal(modeOf(file), 0o600, `${name} must be 0600, not ${octal(modeOf(file))}`);
  }
  // students.json is the credential file: nothing else in OUT_DIR may be
  // readable by another local account either.
  for (const name of fs.readdirSync(run.dir)) {
    assert.equal(modeOf(outputFile(run.dir, name)) & 0o077, 0, `${name} grants no group or other access`);
  }
  assert.deepEqual(
    fs.readdirSync(run.dir).filter((name) => name.endsWith('.tmp')),
    [],
    'the atomic write leaves no staged file behind'
  );
});

test('a permissive OUT_DIR and an existing 0644 students.json are tightened by the run', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-seed-'));
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(outputFile(dir, 'students.json'), 'stale credentials');
  fs.chmodSync(outputFile(dir, 'students.json'), 0o644);
  const run = await runSeed({ dir: dir });
  cleanup(t, run.dir);
  assert.equal(run.error, null, run.error && run.error.message);

  assert.equal(modeOf(run.dir), 0o700, 'an existing OUT_DIR is secured, not inherited');
  assert.equal(modeOf(outputFile(run.dir, 'students.json')), 0o600, 'the old world-readable file is replaced at 0600');
  assert.notEqual(fs.readFileSync(outputFile(run.dir, 'students.json'), 'utf8'), 'stale credentials');
});

test('an OUT_DIR that can not be secured stops the seeder before its first request', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-seed-'));
  const blocked = outputFile(dir, 'r12');
  fs.writeFileSync(blocked, 'not a directory');
  const run = await runSeed({ dir: blocked });
  cleanup(t, dir);

  assert.ok(run.error, 'the seeder stops');
  assert.match(run.error.message, /output directory/);
  assert.match(run.error.message, /Nothing was written/);
  assert.equal(run.requests.length, 0, 'not one request: the output location is checked before the sign-in');
  assert.equal(mutations(run.requests).length, 0);
  assert.equal(fs.readFileSync(blocked, 'utf8'), 'not a directory');
});

test('a symlinked OUT_DIR stops the seeder and leaves the linked directory untouched', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-seed-'));
  const target = outputFile(base, 'shared');
  fs.mkdirSync(target);
  fs.chmodSync(target, 0o755);
  fs.writeFileSync(outputFile(target, 'other-project.json'), '{}');
  const link = outputFile(base, 'r12');
  fs.symlinkSync(target, link);
  const run = await runSeed({ dir: link });
  cleanup(t, base);

  assert.ok(run.error, 'the seeder stops');
  assert.match(run.error.message, /symbolic link/);
  assert.match(run.error.message, /no chmod was applied/);
  assert.equal(run.requests.length, 0, 'not one request: the output path is checked before the sign-in');
  assert.equal(mutations(run.requests).length, 0);
  assert.equal(modeOf(target), 0o755, 'the linked directory keeps its 0755 mode');
  assert.deepEqual(fs.readdirSync(target), ['other-project.json'], 'the linked directory keeps its content');
  assert.equal(fs.readFileSync(outputFile(target, 'other-project.json'), 'utf8'), '{}');
  assert.equal(fs.existsSync(outputFile(target, 'students.json')), false, 'no credential file reached the linked directory');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test('no log line carries a national code or a password', async (t) => {
  const run = await runSeed({});
  cleanup(t, run.dir);
  assert.equal(run.error, null, run.error && run.error.message);

  const logs = run.logs.join('\n');
  const rows = fixtures.studentRows(3, 'Student123!');
  for (const row of rows) {
    assert.equal(logs.includes(row.nationalCode), false, `the log must not carry a national code (${row.fullName})`);
  }
  assert.equal(logs.includes('Student123!'), false, 'the log must not carry the student password');
  assert.equal(logs.includes('LoadTest123!'), false, 'the log must not carry the teacher password');
  assert.ok(logs.includes('students and'), 'the run still reports its result');
});
