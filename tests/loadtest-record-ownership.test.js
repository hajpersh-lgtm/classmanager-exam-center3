'use strict';
/*
 * Record ownership before RESET.
 *
 * The seeder used to decide what RESET may delete from the R12 prefixes: an exam
 * titled `R12 Load Test Exam …` or a question whose text starts with `R12
 * question` was treated as its own. A prefix is a label any teacher can type, so
 * that was a delete decision made from a name.
 *
 * The policy pinned here:
 *
 *   - every id the server returns to a create is written to `seed-manifest.json`
 *     in OUT_DIR before the next create, and the write is read back;
 *   - RESET deletes a row only when its id is recorded in that manifest for the
 *     same workspace;
 *   - a foreign row carrying the R12 prefix is left untouched;
 *   - a missing, corrupt, incomplete or unknown-version manifest stops RESET
 *     before its first DELETE, and so does a failed list read;
 *   - a refused DELETE is never counted or reported as a successful one.
 *
 * Every integration test stubs `fetch` and runs the real `seed.mjs` as a fresh
 * module: no request leaves the process, and no production or staging target is
 * contacted.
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
let seedManifestModule = null;
before(async () => {
  fixtures = await import(pathToFileURL(path.join(__dirname, '..', 'tools', 'loadtest', 'fixtures.js')).href);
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
const rosterRow = (row, index) => ({
  id: `student-${index + 1}`,
  fullName: row.fullName,
  nationalCodeMasked: mask(row.nationalCode),
  hasNationalCode: true
});

function response(status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status: status,
    headers: { getSetCookie: () => [] },
    text: async () => text
  };
}

/** A stand-in API: real routes, real envelopes, no socket. */
function createServer(options, requests) {
  const settings = options || {};
  const state = {
    classes: settings.classes ? settings.classes.slice() : [{ id: 'class-1', name: fixtures.CLASS_NAME }],
    roster: (settings.roster || []).slice(),
    exams: (settings.exams || []).slice(),
    assignments: (settings.assignments || []).slice(),
    questions: (settings.questions || []).slice()
  };
  const seq = { class: 0, question: 0, exam: 0, assignment: 0, student: state.roster.length };

  return async function fetchStub(input, init) {
    const request = init || {};
    const route = new URL(String(input)).pathname.replace(/^\/api\/v1/, '');
    const method = String(request.method || 'GET').toUpperCase();
    const body = request.body ? JSON.parse(request.body) : undefined;
    requests.push({ method: method, route: route, body: body });

    if (settings.fail) {
      const failure = settings.fail({ method: method, route: route, body: body }, requests);
      if (failure && failure.network) throw new Error(failure.network);
      if (failure) return response(failure.status, failure.body);
    }

    if (method === 'POST' && route === '/auth/teacher/login') return response(200, { user: { id: 'teacher-1' } });
    if (method === 'GET' && route === '/workspaces') return response(200, [workspace()]);
    if (method === 'GET' && route === `${WS_PATH}/classes`) return response(200, envelope(state.classes));
    if (method === 'GET' && route === `${WS_PATH}/exams`) return response(200, envelope(state.exams));
    if (method === 'GET' && route === `${WS_PATH}/questions`) return response(200, envelope(state.questions));
    if (method === 'GET' && route === `${WS_PATH}/students`) return response(200, envelope(state.roster));
    if (method === 'GET' && route === `${WS_PATH}/assignments`) return response(200, envelope(state.assignments));

    if (method === 'POST' && route === '/auth/student/login') return response(200, { user: { id: 'student-1' } });

    if (method === 'POST' && route === `${WS_PATH}/classes`) {
      const created = { id: `class-new-${++seq.class}`, name: body.name };
      state.classes.push(created);
      return response(201, created);
    }

    if (method === 'POST' && route === `${WS_PATH}/students/import`) {
      const incoming = Array.isArray(body && body.students) ? body.students : [];
      for (const row of incoming) state.roster.push(rosterRow(row, seq.student++));
      return response(200, { created: incoming.length, skipped: 0, errors: [] });
    }

    if (method === 'POST' && route === `${WS_PATH}/questions`) {
      const created = Object.assign({ id: `question-new-${++seq.question}` }, body);
      state.questions.push(created);
      return response(201, created);
    }

    if (method === 'POST' && route === `${WS_PATH}/exams`) {
      const created = { id: `exam-new-${++seq.exam}`, title: body.title, status: 'draft' };
      state.exams.push(created);
      return response(201, created);
    }

    if (method === 'POST' && /^\/exams\/[^/]+\/publish$/.test(route)) {
      const id = route.split('/')[2];
      const exam = state.exams.find((row) => row.id === id);
      if (!exam) return response(404, { error: 'no such exam' });
      exam.status = 'published';
      return response(200, Object.assign({}, exam));
    }

    if (method === 'POST' && route === `${WS_PATH}/assignments`) {
      const created = { id: `assignment-new-${++seq.assignment}`, examId: body.examId, classId: body.classId };
      state.assignments.push(created);
      return response(201, created);
    }

    if (method === 'DELETE') {
      const parts = route.split('/').filter(Boolean);
      const list =
        parts[0] === 'exams' ? state.exams : parts[0] === 'questions' ? state.questions : parts[0] === 'assignments' ? state.assignments : null;
      if (!list) return response(404, { error: `unexpected DELETE ${route}` });
      const at = list.findIndex((row) => row.id === parts[1]);
      if (at === -1) return response(404, { error: 'not found' });
      list.splice(at, 1);
      return response(200, { ok: true });
    }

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
  const dir = settings.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-record-'));
  if (settings.prepare) settings.prepare(dir);

  const requests = [];
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  const savedFetch = globalThis.fetch;
  const savedLog = console.log;

  Object.assign(process.env, {
    BASE: 'http://127.0.0.1:4100/api/v1',
    OUT_DIR: dir,
    STUDENTS: '1',
    QUESTIONS: '1',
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

const deletes = (requests) => requests.filter((row) => row.method === 'DELETE');
const deletedRoutes = (requests) => deletes(requests).map((row) => row.route);
const outputFile = (dir, name) => path.join(dir, name);
const cleanup = (t, dir) => t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function writeMarker(dir, workspaceId) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outputFile(dir, 'fixtures.json'), JSON.stringify({ workspaceId: workspaceId }, null, 2));
}

function writeSeedManifestFile(dir, workspaceId, ids) {
  const list = ids || {};
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    outputFile(dir, seedManifestModule.SEED_MANIFEST_FILE),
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

const readSeedManifestFile = (dir) =>
  JSON.parse(fs.readFileSync(outputFile(dir, seedManifestModule.SEED_MANIFEST_FILE), 'utf8'));

// ------------------------------------------- 1. the manifest module itself

test('a missing manifest is null, but a corrupt, incomplete or unknown-version one is refused', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-record-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = outputFile(dir, seedManifestModule.SEED_MANIFEST_FILE);

  assert.equal(seedManifestModule.readSeedManifest(dir), null, 'no file is "no manifest yet", not a crash');

  fs.writeFileSync(file, '{not json');
  assert.throws(() => seedManifestModule.readSeedManifest(dir), /can not be trusted/);

  writeSeedManifestFile(dir, 'ws-1', {});
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  parsed.version = 99;
  fs.writeFileSync(file, JSON.stringify(parsed));
  assert.throws(() => seedManifestModule.readSeedManifest(dir), /unknown version 99/);

  writeSeedManifestFile(dir, 'ws-1', {});
  const incomplete = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete incomplete.examIds;
  fs.writeFileSync(file, JSON.stringify(incomplete));
  assert.throws(() => seedManifestModule.readSeedManifest(dir), /examIds is not an array/);
});

test('an id is recorded and read back before the next create', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-record-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let manifest = seedManifestModule.newSeedManifest('ws-1', 'run-1');
  seedManifestModule.writeSeedManifest(dir, manifest);
  manifest = seedManifestModule.recordSeedRecords(dir, manifest, 'examIds', ['exam-1']);

  const onDisk = seedManifestModule.readSeedManifest(dir);
  assert.deepEqual(onDisk.examIds, ['exam-1']);
  assert.equal(onDisk.workspaceId, 'ws-1');
  assert.equal(onDisk.runId, 'run-1');
  assert.equal(onDisk.version, seedManifestModule.SEED_MANIFEST_VERSION);
  assert.ok(onDisk.createdAt, 'the manifest carries when it was written');

  assert.throws(
    () => seedManifestModule.recordSeedRecords(dir, manifest, 'examIds', ['']),
    /no usable id/,
    'an empty id is never recorded'
  );
  assert.throws(
    () => seedManifestModule.createdRecordId({}, 'the exam'),
    /returned no usable id/,
    'a create without an id stops the run'
  );
});

test('a manifest without a matching workspace is refused, and RESET requires one at all', () => {
  const missing = seedManifestModule.assessSeedManifest(null, 'ws-1', { requireManifest: true });
  assert.equal(missing.usable, false);
  assert.match(missing.message, /safe RESET is impossible/);

  const other = seedManifestModule.assessSeedManifest(
    seedManifestModule.newSeedManifest('ws-other', 'run-1'),
    'ws-1',
    { requireManifest: true }
  );
  assert.equal(other.usable, false);
  assert.match(other.message, /belongs to workspace ws-other, not ws-1/);

  const firstRun = seedManifestModule.assessSeedManifest(null, 'ws-1', {});
  assert.equal(firstRun.usable, true, 'a first run without a manifest is allowed to create one');
});

// -------------------------------- 2. every created id reaches the manifest

test('a successful run records the class, question, exam and assignment it created', async (t) => {
  const run = await runSeed({ classes: [] });
  cleanup(t, run.dir);
  assert.equal(run.error, null, run.error && run.error.message);

  const manifest = readSeedManifestFile(run.dir);
  assert.equal(manifest.workspaceId, 'ws-1');
  assert.equal(manifest.runId, 'test-run');
  assert.equal(manifest.version, seedManifestModule.SEED_MANIFEST_VERSION);
  assert.deepEqual(manifest.classIds, ['class-new-1']);
  assert.deepEqual(manifest.questionIds, ['question-new-1']);
  assert.deepEqual(manifest.examIds, ['exam-new-1']);
  assert.deepEqual(manifest.assignmentIds, ['assignment-new-1']);
});

// ------------------------- 3. RESET deletes manifest ids and nothing else

test('RESET deletes the records the manifest proves and leaves every foreign row', async (t) => {
  const run = await runSeed({
    env: { RESET: '1', CONFIRM_RESET: '1' },
    prepare: (dir) => {
      writeMarker(dir, 'ws-1');
      writeSeedManifestFile(dir, 'ws-1', {
        classIds: ['class-1'],
        questionIds: ['question-ours'],
        examIds: ['exam-ours'],
        assignmentIds: ['assignment-ours']
      });
    },
    classes: [{ id: 'class-1', name: fixtures.CLASS_NAME }],
    exams: [
      { id: 'exam-ours', title: fixtures.examTitle(50, 'old-run'), status: 'published' },
      // Foreign, but its title carries the seeder's prefix.
      { id: 'exam-foreign-prefix', title: fixtures.examTitle(99, 'someone-else'), status: 'published' },
      { id: 'exam-foreign-plain', title: 'Final term exam', status: 'published' }
    ],
    assignments: [
      { id: 'assignment-ours', examId: 'exam-ours', classId: 'class-1' },
      // Foreign, and attached to an R12-prefixed exam.
      { id: 'assignment-foreign-prefix', examId: 'exam-ours', classId: 'class-1' },
      { id: 'assignment-unrecorded', examId: 'exam-foreign-prefix', classId: 'class-1' }
    ],
    questions: [
      Object.assign({ id: 'question-ours' }, fixtures.questionDraft(0)),
      // Foreign, but its text carries the seeder's prefix.
      { id: 'question-foreign-prefix', text: 'R12 question 99: foreign' },
      { id: 'question-foreign-plain', text: 'What is a cell?' }
    ]
  });
  cleanup(t, run.dir);
  assert.equal(run.error, null, run.error && run.error.message);

  const deleted = deletedRoutes(run.requests).sort();
  assert.deepEqual(deleted, ['/assignments/assignment-ours', '/exams/exam-ours', '/questions/question-ours']);
  for (const foreign of [
    '/exams/exam-foreign-prefix',
    '/exams/exam-foreign-plain',
    '/questions/question-foreign-prefix',
    '/questions/question-foreign-plain',
    '/assignments/assignment-foreign-prefix',
    '/assignments/assignment-unrecorded'
  ]) {
    assert.equal(deleted.includes(foreign), false, `${foreign} is not in the manifest and must not be deleted`);
  }

  // The pruned manifest no longer claims the deleted rows.
  const manifest = readSeedManifestFile(run.dir);
  assert.equal(manifest.examIds.includes('exam-ours'), false);
  assert.equal(manifest.questionIds.includes('question-ours'), false);
  assert.equal(manifest.assignmentIds.includes('assignment-ours'), false);
});

test('RESET deletes every assignment before every exam before every question, in list order', async (t) => {
  const run = await runSeed({
    env: { RESET: '1', CONFIRM_RESET: '1' },
    prepare: (dir) => {
      writeMarker(dir, 'ws-1');
      writeSeedManifestFile(dir, 'ws-1', {
        classIds: ['class-1'],
        questionIds: ['question-a', 'question-b'],
        examIds: ['exam-a', 'exam-b'],
        assignmentIds: ['assignment-a', 'assignment-b']
      });
    },
    classes: [{ id: 'class-1', name: fixtures.CLASS_NAME }],
    // The server returns each list in an order the delete order does not follow,
    // so a test that sorted the routes before comparing could not pass this.
    exams: [
      { id: 'exam-b', title: fixtures.examTitle(100, 'old-run'), status: 'published' },
      { id: 'exam-a', title: fixtures.examTitle(50, 'old-run'), status: 'published' }
    ],
    assignments: [
      { id: 'assignment-b', examId: 'exam-b', classId: 'class-1' },
      { id: 'assignment-a', examId: 'exam-a', classId: 'class-1' }
    ],
    questions: [
      Object.assign({ id: 'question-b' }, fixtures.questionDraft(1)),
      Object.assign({ id: 'question-a' }, fixtures.questionDraft(0))
    ]
  });
  cleanup(t, run.dir);
  assert.equal(run.error, null, run.error && run.error.message);

  const order = deletedRoutes(run.requests);
  assert.deepEqual(
    order,
    [
      '/assignments/assignment-b',
      '/assignments/assignment-a',
      '/exams/exam-b',
      '/exams/exam-a',
      '/questions/question-b',
      '/questions/question-a'
    ],
    'the DELETE order is assignments, then exams, then questions — read in list order and never sorted'
  );

  // The same rule as boundaries, so a failure names the type that moved: an exam
  // an assignment still points at would be refused or cascade.
  const positions = (prefix) =>
    order.map((route, at) => (route.startsWith(prefix) ? at : -1)).filter((at) => at >= 0);
  const assignments = positions('/assignments/');
  const exams = positions('/exams/');
  const questions = positions('/questions/');
  assert.equal(assignments.length, 2, 'both proven assignments are deleted');
  assert.equal(exams.length, 2, 'both proven exams are deleted');
  assert.equal(questions.length, 2, 'both proven questions are deleted');
  assert.ok(Math.max(...assignments) < Math.min(...exams), 'every assignment is deleted before the first exam');
  assert.ok(Math.max(...exams) < Math.min(...questions), 'every exam is deleted before the first question');
});

test('a manifest from another workspace stops RESET before the first delete', async (t) => {
  const run = await runSeed({
    env: { RESET: '1', CONFIRM_RESET: '1' },
    prepare: (dir) => {
      writeMarker(dir, 'ws-1');
      writeSeedManifestFile(dir, 'ws-other', {
        classIds: ['class-1'],
        questionIds: ['question-ours'],
        examIds: ['exam-ours'],
        assignmentIds: ['assignment-ours']
      });
    },
    exams: [{ id: 'exam-ours', title: fixtures.examTitle(50, 'old-run'), status: 'published' }],
    questions: [Object.assign({ id: 'question-ours' }, fixtures.questionDraft(0))]
  });
  cleanup(t, run.dir);

  assert.ok(run.error);
  assert.match(run.error.message, /belongs to workspace ws-other, not ws-1/);
  assert.equal(deletes(run.requests).length, 0, 'zero deletes');
});

for (const [label, mutate] of [
  ['corrupt', (dir) => fs.writeFileSync(outputFile(dir, seedManifestModule.SEED_MANIFEST_FILE), '{not json')],
  [
    'unknown version',
    (dir) => {
      const file = outputFile(dir, seedManifestModule.SEED_MANIFEST_FILE);
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      parsed.version = 99;
      fs.writeFileSync(file, JSON.stringify(parsed));
    }
  ],
  [
    'incomplete',
    (dir) => {
      const file = outputFile(dir, seedManifestModule.SEED_MANIFEST_FILE);
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete parsed.questionIds;
      fs.writeFileSync(file, JSON.stringify(parsed));
    }
  ]
]) {
  test(`a ${label} manifest stops RESET before the first delete`, async (t) => {
    const run = await runSeed({
      env: { RESET: '1', CONFIRM_RESET: '1' },
      prepare: (dir) => {
        writeMarker(dir, 'ws-1');
        writeSeedManifestFile(dir, 'ws-1', {
          classIds: ['class-1'],
          questionIds: ['question-ours'],
          examIds: ['exam-ours'],
          assignmentIds: ['assignment-ours']
        });
        mutate(dir);
      },
      exams: [{ id: 'exam-ours', title: fixtures.examTitle(50, 'old-run'), status: 'published' }],
      questions: [Object.assign({ id: 'question-ours' }, fixtures.questionDraft(0))]
    });
    cleanup(t, run.dir);

    assert.ok(run.error, `the ${label} manifest must stop the run`);
    assert.match(run.error.message, /can not be trusted/);
    assert.equal(deletes(run.requests).length, 0, `no delete with a ${label} manifest`);
  });
}

test('a failed list read in the reset path deletes nothing even with a manifest', async (t) => {
  let seen = 0;
  const run = await runSeed({
    env: { RESET: '1', CONFIRM_RESET: '1' },
    prepare: (dir) => {
      writeMarker(dir, 'ws-1');
      writeSeedManifestFile(dir, 'ws-1', {
        classIds: ['class-1'],
        questionIds: ['question-ours'],
        examIds: ['exam-ours'],
        assignmentIds: ['assignment-ours']
      });
    },
    fail: (request) => {
      if (request.method !== 'GET' || request.route !== `${WS_PATH}/exams`) return null;
      seen += 1;
      // The ownership gate reads exams once; the reset re-read fails.
      return seen === 2 ? { status: 500, body: { error: 'reset list unavailable' } } : null;
    },
    exams: [{ id: 'exam-ours', title: fixtures.examTitle(50, 'old-run'), status: 'published' }],
    questions: [Object.assign({ id: 'question-ours' }, fixtures.questionDraft(0))]
  });
  cleanup(t, run.dir);

  assert.ok(run.error);
  assert.match(run.error.message, /exams/);
  assert.equal(deletes(run.requests).length, 0, 'a list it could not read authorizes no delete');
});

test('without a manifest RESET refuses instead of trusting the prefix', async (t) => {
  const run = await runSeed({
    env: { RESET: '1', CONFIRM_RESET: '1' },
    prepare: (dir) => writeMarker(dir, 'ws-1'),
    exams: [{ id: 'exam-prefixed', title: fixtures.examTitle(50, 'old-run'), status: 'published' }],
    questions: [Object.assign({ id: 'question-prefixed' }, fixtures.questionDraft(0))]
  });
  cleanup(t, run.dir);

  assert.ok(run.error);
  assert.match(run.error.message, /record ownership manifest/);
  assert.match(run.error.message, /safe RESET is impossible/);
  assert.equal(deletes(run.requests).length, 0, 'a prefix is not ownership');
});

// ---------------------- 4. an interrupted run keeps the ownership it recorded

test('a run interrupted after a create keeps that record deletable in the next run', async (t) => {
  const first = await runSeed({
    classes: [],
    fail: (request) =>
      request.method === 'POST' && /^\/exams\/[^/]+\/publish$/.test(request.route)
        ? { status: 500, body: { error: 'publish unavailable' } }
        : null
  });
  cleanup(t, first.dir);

  assert.ok(first.error, 'the run stops at publish');
  const interrupted = readSeedManifestFile(first.dir);
  assert.deepEqual(interrupted.classIds, ['class-new-1']);
  assert.deepEqual(interrupted.questionIds, ['question-new-1']);
  assert.deepEqual(interrupted.examIds, ['exam-new-1'], 'the exam id survived the crash');
  assert.equal(fs.existsSync(outputFile(first.dir, 'fixtures.json')), false, 'the run never reached its output step');

  const student = fixtures.studentRows(1, 'Student123!')[0];
  const second = await runSeed({
    dir: first.dir,
    env: { RESET: '1', CONFIRM_RESET: '1' },
    classes: [{ id: 'class-new-1', name: fixtures.CLASS_NAME }],
    roster: [rosterRow(student, 0)],
    exams: [{ id: 'exam-new-1', title: fixtures.examTitle(5, 'test-run'), status: 'published' }],
    questions: [Object.assign({ id: 'question-new-1' }, fixtures.questionDraft(0))]
  });

  assert.equal(second.error, null, second.error && second.error.message);
  const deleted = deletedRoutes(second.requests);
  assert.ok(deleted.includes('/exams/exam-new-1'), 'the next run still proves the exam the interrupted run made');
  assert.ok(deleted.includes('/questions/question-new-1'), 'and its question');
});

// --------------------------- 5. a refused delete is never a reported success

test('a delete the server refuses stays in the manifest and is not counted as removed', async (t) => {
  const run = await runSeed({
    env: { RESET: '1', CONFIRM_RESET: '1' },
    prepare: (dir) => {
      writeMarker(dir, 'ws-1');
      writeSeedManifestFile(dir, 'ws-1', {
        classIds: ['class-1'],
        questionIds: [],
        examIds: ['exam-ours', 'exam-kept'],
        assignmentIds: []
      });
    },
    fail: (request) =>
      request.method === 'DELETE' && request.route === '/exams/exam-kept'
        ? { status: 409, body: { error: 'exam has attempts' } }
        : null,
    exams: [
      { id: 'exam-ours', title: fixtures.examTitle(50, 'old-run'), status: 'published' },
      { id: 'exam-kept', title: fixtures.examTitle(100, 'old-run'), status: 'published' }
    ]
  });
  cleanup(t, run.dir);
  assert.equal(run.error, null, run.error && run.error.message);

  const deleted = deletedRoutes(run.requests);
  assert.ok(deleted.includes('/exams/exam-ours'), 'the proven record is deleted');
  assert.ok(deleted.includes('/exams/exam-kept'), 'the proven record is attempted too, and the server refuses it');
  assert.ok(
    run.logs.some((line) => line.includes('exam kept')),
    'the refused delete is logged as kept'
  );
  assert.ok(
    run.logs.some((line) => line.startsWith('reset: 1 exams')),
    `the reset counts one removed exam, not two: ${run.logs.join(' | ')}`
  );

  const manifest = readSeedManifestFile(run.dir);
  assert.equal(manifest.examIds.includes('exam-kept'), true, 'a refused delete keeps its proof for a retry');
  assert.equal(manifest.examIds.includes('exam-ours'), false, 'the confirmed delete is pruned');
});
