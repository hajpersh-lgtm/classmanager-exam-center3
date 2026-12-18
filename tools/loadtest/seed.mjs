// Synthetic data seeder for the Xdars exam-cycle load harness.
//
// Creates (or reuses) one teacher workspace, one class, a configurable number of
// students with valid national codes and one password, a set of MCQ questions
// with a real answer key, and one published exam per load level, each assigned
// to the class.
//
// SAFETY — the target guard runs before the first request:
//   - the production zone xdars.ir (including exam.xdars.ir) is refused and no
//     environment variable can allow it;
//   - a remote host needs LOADTEST_ENV=staging, ALLOW_REMOTE=1 and
//     CONFIRM_REMOTE_TARGET=<exact host>;
//   - reset/cleanup additionally needs RESET=1 *and* CONFIRM_RESET=1.
// See tools/loadtest/guard.js.
//
// The seeder only ever writes into the workspace it owns (`r12-load-workspace`).
// If that workspace is not the signed-in teacher's, it stops instead of
// inventing data inside somebody else's workspace.
//
// Env:
//   BASE              API root (default http://localhost:4100/api/v1; local only)
//   LOADTEST_ENV      local (default) | staging
//   OUT_DIR           where fixtures.json / students.json are written (default /tmp/r12)
//   STUDENTS          number of students to seed (default 200, max 2000)
//   QUESTIONS         number of MCQ questions to seed (default 10, max 60)
//   LEVELS            comma-separated load levels (default 50,100,200)
//   RUN               run id that makes this run's exam titles unique
//                     (default: current epoch milliseconds)
//   RESET=1           archive/remove this seeder's own previous fixtures first
//   CONFIRM_RESET=1   required together with RESET=1
//   TEACHER_EMAIL     default r12.teacher@example.test
//   TEACHER_PASSWORD  default LoadTest123!
//   STUDENT_PASSWORD  default Student123!
import fs from 'node:fs';
import path from 'node:path';
import { resolveTarget, describeTarget, assertDestructiveAllowed } from './guard.js';
import {
  CLASS_NAME,
  DEFAULT_LEVELS,
  DEFAULT_QUESTION_COUNT,
  DEFAULT_STUDENT_COUNT,
  EXAM_TITLE_PREFIX,
  MAX_QUESTIONS,
  MAX_STUDENTS,
  QUESTION_TEXT_PREFIX,
  WORKSPACE_NAME,
  WORKSPACE_SLUG,
  chunk,
  examTitle,
  fixtureNationalCode,
  parseLevels,
  questionDraft,
  studentRows
} from './fixtures.js';

const env = process.env;

// Authorization first: a refused target throws before any request is built.
const target = resolveTarget(env);
const BASE = target.base;

const OUT_DIR = env.OUT_DIR || '/tmp/r12';
const TEACHER_EMAIL = env.TEACHER_EMAIL || 'r12.teacher@example.test';
const TEACHER_PASSWORD = env.TEACHER_PASSWORD || 'LoadTest123!';
const STUDENT_PASSWORD = env.STUDENT_PASSWORD || 'Student123!';
const LEVELS = parseLevels(env.LEVELS || DEFAULT_LEVELS.join(','));
const RUN = String(env.RUN || Date.now()).trim() || String(Date.now());
/** A positive integer from the environment, refusing junk instead of guessing. */
function countFromEnv(value, fallback, max, name) {
  const raw = String(value == null ? '' : value).trim();
  const parsed = raw ? Number(raw) : fallback;
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  if (parsed > max) throw new Error(`${name} is limited to ${max}, got ${parsed}`);
  return parsed;
}

const STUDENT_COUNT = countFromEnv(env.STUDENTS, DEFAULT_STUDENT_COUNT, MAX_STUDENTS, 'STUDENTS');
const QUESTION_COUNT = countFromEnv(env.QUESTIONS, DEFAULT_QUESTION_COUNT, MAX_QUESTIONS, 'QUESTIONS');
const RESET = String(env.RESET || '') === '1';

if (RESET) assertDestructiveAllowed(target, env);

console.log(`seed target ${describeTarget(target)} run=${RUN} students=${STUDENT_COUNT} questions=${QUESTION_COUNT} levels=${LEVELS.join(',')}`);

// ------------------------------------------------------------------- client
const jar = new Map();

async function call(method, route, body) {
  const cookie = [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
  const csrf = jar.get('cmec_csrf') || '';
  const res = await fetch(BASE + route, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
      ...(csrf ? { 'x-csrf-token': csrf } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const entry of setCookies) {
    const [pair] = entry.split(';');
    const at = pair.indexOf('=');
    if (at > 0) jar.set(pair.slice(0, at), pair.slice(at + 1));
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

// ------------------------------------------------------------------ teacher
// Sign in if the account exists; otherwise register it. Registration is only
// auto-activated when the server's own policy allows it (`registration.policy`
// = `open`), and the seeder reads that answer instead of working around it.
let teacherSession = null;
try {
  teacherSession = await call('POST', '/auth/teacher/login', {
    email: TEACHER_EMAIL,
    password: TEACHER_PASSWORD
  });
} catch (loginError) {
  let registered;
  try {
    registered = await call('POST', '/auth/teacher/register', {
      name: 'R12 Load Teacher',
      email: TEACHER_EMAIL,
      password: TEACHER_PASSWORD,
      workspaceName: WORKSPACE_NAME
    });
  } catch (registerError) {
    throw new Error(
      `Teacher ${TEACHER_EMAIL} can neither sign in nor register. ` +
        `Login: ${loginError.message} | Register: ${registerError.message}. ` +
        'On a disposable environment, approve the account through the platform admin or set ' +
        '`registration.policy` to `open`, then re-run.'
    );
  }
  if (registered && registered.approved === true) {
    teacherSession = await call('POST', '/auth/teacher/login', { email: TEACHER_EMAIL, password: TEACHER_PASSWORD });
  } else {
    throw new Error(
      'Teacher registered but the server kept it pending, so no session was issued. ' +
        'On the disposable environment either set the platform setting `registration.policy` to `open` ' +
        'before seeding, or approve this account through the admin surface (POST /admin/teachers/:id/approve), ' +
        'then re-run. The seeder never bypasses that decision.'
    );
  }
}
if (!teacherSession) throw new Error('teacher sign-in produced no session');

await call('PATCH', '/auth/me/profile', {
  firstName: 'R12',
  lastName: 'LoadTeacher',
  nationalCode: fixtureNationalCode(300000001),
  phone: '09120000001',
  schoolName: 'R12 Load School'
}).catch((error) => console.log('profile note:', String(error.message).slice(0, 160)));

const workspaces = await call('GET', '/workspaces');
const ws = (workspaces || []).find((row) => row && row.slug === WORKSPACE_SLUG);
if (!ws) {
  throw new Error(
    `This teacher owns no "${WORKSPACE_SLUG}" workspace, so the seeder will not write into an existing workspace it did not create. ` +
      'Point it at a disposable database, or register the load teacher there first.'
  );
}
console.log('workspace', ws.id);

// -------------------------------------------------------------- reset first
if (RESET) {
  const exams = await call('GET', `/workspaces/${ws.id}/exams`).catch(() => []);
  const mine = (Array.isArray(exams) ? exams : []).filter(
    (exam) => exam && typeof exam.title === 'string' && exam.title.startsWith(EXAM_TITLE_PREFIX)
  );
  const assignments = await call('GET', `/workspaces/${ws.id}/assignments`).catch(() => []);
  const mineIds = new Set(mine.map((exam) => exam.id));
  let removedAssignments = 0;
  for (const assignment of Array.isArray(assignments) ? assignments : []) {
    if (!assignment || !mineIds.has(assignment.examId)) continue;
    await call('DELETE', `/assignments/${assignment.id}`)
      .then(() => { removedAssignments += 1; })
      .catch((error) => console.log('assignment kept:', String(error.message).slice(0, 140)));
  }
  let removedExams = 0;
  for (const exam of mine) {
    await call('DELETE', `/exams/${exam.id}`)
      .then(() => { removedExams += 1; })
      // An exam that already has attempts refuses deletion by design; it stays.
      .catch((error) => console.log('exam kept:', String(error.message).slice(0, 140)));
  }
  const questions = await call('GET', `/workspaces/${ws.id}/questions`).catch(() => []);
  let archivedQuestions = 0;
  for (const question of Array.isArray(questions) ? questions : []) {
    if (!question || typeof question.text !== 'string' || !question.text.startsWith(QUESTION_TEXT_PREFIX)) continue;
    await call('DELETE', `/questions/${question.id}`)
      .then(() => { archivedQuestions += 1; })
      .catch((error) => console.log('question kept:', String(error.message).slice(0, 140)));
  }
  console.log(`reset: ${removedExams} exams, ${removedAssignments} assignments, ${archivedQuestions} questions`);
}

// -------------------------------------------------------------------- class
const classes = await call('GET', `/workspaces/${ws.id}/classes`);
let classroom = (classes || []).find((row) => row && row.name === CLASS_NAME);
if (!classroom) classroom = await call('POST', `/workspaces/${ws.id}/classes`, { name: CLASS_NAME });
console.log('class', classroom.id);

// ----------------------------------------------------------------- students
const rows = studentRows(STUDENT_COUNT, STUDENT_PASSWORD);
const existing = await call('GET', `/workspaces/${ws.id}/students`);
const have = new Set((existing || []).map((row) => row && row.fullName));
const missing = rows.filter((row) => !have.has(row.fullName));
let imported = 0;
for (const batch of chunk(missing, 500)) {
  const result = await call('POST', `/workspaces/${ws.id}/students/import`, { students: batch });
  imported += result && result.created ? result.created.length : batch.length;
  const issues = (result && result.issues) || [];
  if (issues.length) {
    throw new Error(
      `import reported ${issues.length} issue(s), first: ${JSON.stringify(issues[0])} — fix the data, do not continue with a partial cohort`
    );
  }
}
console.log('imported', imported, 'of', rows.length, 'students');

// Verify the cohort really exists before any exam is assigned to it.
const roster = await call('GET', `/workspaces/${ws.id}/students`);
const names = new Set((roster || []).map((row) => row && row.fullName));
const ready = rows.filter((row) => names.has(row.fullName));
if (ready.length !== rows.length) {
  throw new Error(`only ${ready.length} of ${rows.length} students are in the workspace after import`);
}

// ---------------------------------------------------------------- questions
// The contract is `correct` (an option index) — not `correctIndex`.
const wanted = [];
for (let i = 0; i < QUESTION_COUNT; i += 1) wanted.push(questionDraft(i));
const bank = await call('GET', `/workspaces/${ws.id}/questions`).catch(() => []);
const byText = new Map((Array.isArray(bank) ? bank : []).map((question) => [question.text, question]));
const questions = [];
for (const draft of wanted) {
  let created = byText.get(draft.text);
  if (!created) {
    created = await call('POST', `/workspaces/${ws.id}/questions`, draft);
  }
  // Verify what the server stored, not what we sent: this is the check that
  // catches a drifted answer-key field.
  if (created.type !== 'mcq') throw new Error(`question ${draft.text} stored as "${created.type}", expected mcq`);
  if (!Array.isArray(created.options) || created.options.length !== draft.options.length) {
    throw new Error(`question ${draft.text} stored ${(created.options || []).length} options, expected ${draft.options.length}`);
  }
  if (Number(created.correct) !== draft.correct) {
    throw new Error(
      `question ${draft.text} stored correct=${created.correct}, expected ${draft.correct} — the answer key contract drifted`
    );
  }
  questions.push(created);
}
console.log('questions ready', questions.length);

// ------------------------------------------------------- exams + assignments
const fixtures = {
  base: BASE,
  run: RUN,
  workspaceId: ws.id,
  classId: classroom.id,
  questionIds: questions.map((question) => question.id),
  generatedAt: new Date().toISOString()
};
const assignments = await call('GET', `/workspaces/${ws.id}/assignments`);

for (const level of LEVELS) {
  const title = examTitle(level, RUN);
  const exams = await call('GET', `/workspaces/${ws.id}/exams`);
  let exam = (exams || []).find((row) => row && row.title === title);
  if (!exam) {
    exam = await call('POST', `/workspaces/${ws.id}/exams`, {
      title: title,
      description: 'Synthetic exam for load testing',
      grade: '12',
      subject: 'Math',
      durationMinutes: 60,
      type: 'graded',
      questions: questions.map((question) => ({ questionId: question.id, points: 1 }))
    });
  }
  if (exam.status !== 'published') {
    const published = await call('POST', `/exams/${exam.id}/publish`, {});
    if (!published || published.status !== 'published') {
      throw new Error(`exam ${title} did not publish (status ${published && published.status})`);
    }
    exam = published;
  }

  let assignment = (assignments || []).find((row) => row && row.examId === exam.id && row.classId === classroom.id);
  if (!assignment) {
    assignment = await call('POST', `/workspaces/${ws.id}/assignments`, { examId: exam.id, classId: classroom.id });
  }
  if (!assignment || !assignment.id) throw new Error(`assignment for ${title} was not created`);

  fixtures[`exam_${level}`] = exam.id;
  fixtures[`assignment_${level}`] = assignment.id;
  console.log('level', level, 'exam', exam.id, 'assignment', assignment.id);
}

// -------------------------------------------------------------------- output
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'fixtures.json'), JSON.stringify(fixtures, null, 2));
fs.writeFileSync(path.join(OUT_DIR, 'students.json'), JSON.stringify(ready, null, 2));
console.log('wrote', ready.length, 'students and', LEVELS.length, 'levels to', OUT_DIR);
