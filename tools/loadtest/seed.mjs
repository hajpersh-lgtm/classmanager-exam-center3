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
// OWNERSHIP — a slug is not a proof. Before its first write the seeder requires
// the server to report the signed-in load-test teacher as the workspace *owner*,
// the dedicated slug and name, and either a workspace id recorded by a previous
// run (fixtures.json) or a workspace with no content the seeder did not create.
// Otherwise it stops with zero writes. RESET and cleanup only ever touch rows
// carrying this seeder's own prefixes. See tools/loadtest/workspace-ownership.js.
//
// STUDENTS — a masked national code (`***1234`) is corroboration, never proof:
// two different codes can share their last four digits. An existing account is
// "ours" only when the manifest this seeder wrote in the same OUT_DIR records
// that exact national code for the same workspace, and every account written to
// students.json is then proven by a real sign-in keyed by national code. A row
// without that proof stops the seeder instead of emitting guessed credentials; a
// 429 stops it too, because the limiter is never retried.
//
// READS — every list the seeder decides from (classes, exams, questions,
// students, assignments) is fail-closed: a network, auth or API failure stops
// the run with the endpoint in the message and zero writes, deletes or imports.
// A list it could not read is never read as an empty list.
//
// Env:
//   BASE              API root (default http://localhost:4100/api/v1; local only)
//   LOADTEST_ENV      local (default) | staging
//   OUT_DIR           where fixtures.json / students.json / students-manifest.json
//                     are written (default /tmp/r12); the manifest is the proof of
//                     which accounts this OUT_DIR created
//   STUDENTS          number of students to seed (default 200, max 2000)
//   QUESTIONS         number of MCQ questions to seed (default 10, max 60)
//   LEVELS            comma-separated load levels (default 50,100,200)
//   RUN               run id that makes this run's exam titles unique
//                     (default: current epoch milliseconds)
//   RESET=1           archive/remove this seeder's own previous fixtures first
//   CONFIRM_RESET=1   required together with RESET=1
//   VERIFY_PAUSE_MS   pause between the per-student sign-in probes (default 500).
//                     Every emitted account is verified; a 429 is never retried.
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
import { assessWorkspaceOwnership, ownershipMessage } from './workspace-ownership.js';
import { maskNationalCode, outputRows, reconcileStudents } from './students.js';
import {
  assessStudentManifest,
  mergeManifestEntries,
  readStudentManifest,
  writeStudentManifest
} from './manifest.js';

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
const VERIFY_PAUSE_MS = Math.max(0, Number(env.VERIFY_PAUSE_MS == null ? 500 : env.VERIFY_PAUSE_MS) || 0);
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

/** The rows of one page, refusing a payload that is neither a list nor an envelope. */
function pageRows(payload, route, page) {
  if (Array.isArray(payload)) {
    if (page === 1) return payload.slice();
    throw new Error(`GET ${route} page ${page} answered with a bare array instead of a page envelope`);
  }
  if (payload && Array.isArray(payload.items)) return payload.items.slice();
  throw new Error(`GET ${route} page ${page} answered without an "items" array`);
}

/**
 * Every row of a list route, by following its page envelope. The legacy
 * unpaginated shape stops at 1000 rows, which is below the seeder's own 2000
 * student ceiling — a truncated roster would make an existing student look
 * missing and the import would then fail on the national-code clash.
 */
async function listAll(route) {
  const glue = route.indexOf('?') === -1 ? '?' : '&';
  const first = await call('GET', `${route}${glue}page=1&pageSize=100`);
  const rows = pageRows(first, route, 1);
  if (Array.isArray(first)) return rows;
  const totalPages = Number(first && first.totalPages) || 1;
  for (let page = 2; page <= totalPages; page += 1) {
    const next = await call('GET', `${route}${glue}page=${page}&pageSize=100`);
    rows.push(...pageRows(next, route, page));
  }
  return rows;
}

/**
 * A list the seeder decides from. Fail-closed: a network, auth or API failure
 * stops the run with the endpoint in the message. It is never read as "this
 * workspace has no such rows", because an ownership or delete decision made from
 * a list that could not be read is not a decision at all.
 */
async function readList(route, what) {
  try {
    return await listAll(route);
  } catch (error) {
    throw new Error(
      `could not read ${what} from GET ${route}: ${error.message}. ` +
        'The seeder stops before any write, delete or import: a list it could not read is not an empty list.'
    );
  }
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

// ------------------------------------------------- workspace ownership gate
/** The workspace id a previous run recorded as its own, if any. */
function readMarkerWorkspaceId(dir) {
  const file = path.join(dir, 'fixtures.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // No marker at all is a first run in this OUT_DIR; anything else is a read
    // failure and must not be read as "no marker".
    if (error && error.code === 'ENOENT') return null;
    throw new Error(`could not read the workspace marker ${file}: ${error.message}. Nothing was written.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `the workspace marker ${file} is not valid JSON (${error.message}); the seeder will not read it as "no marker". Nothing was written.`
    );
  }
  if (!parsed || typeof parsed.workspaceId !== 'string' || !parsed.workspaceId) {
    throw new Error(
      `the workspace marker ${file} carries no workspaceId; the seeder will not read it as "no marker". Nothing was written.`
    );
  }
  return parsed.workspaceId;
}

const workspaces = await call('GET', '/workspaces');
const ws = (workspaces || []).find((row) => row && row.slug === WORKSPACE_SLUG) || null;
const markerWorkspaceId = readMarkerWorkspaceId(OUT_DIR);
// Fail-closed: every inventory read either answers or stops the run. Treating a
// failed read as "nothing here" would turn a network or permission error into a
// clean ownership verdict.
const inventory = ws
  ? {
      classes: await readList(`/workspaces/${ws.id}/classes`, 'the workspace classes'),
      exams: await readList(`/workspaces/${ws.id}/exams`, 'the workspace exams'),
      questions: await readList(`/workspaces/${ws.id}/questions`, 'the question bank'),
      students: await readList(`/workspaces/${ws.id}/students`, 'the student roster')
    }
  : { classes: [], exams: [], questions: [], students: [] };
const ownership = assessWorkspaceOwnership({ workspace: ws, markerWorkspaceId, inventory });
if (!ownership.owned) throw new Error(ownershipMessage(ownership, ws));
if (ownership.foreign.length) {
  console.log(`ownership: workspace ${ws.id} carries ${ownership.foreign.length} foreign row(s); they are never read, reset or deleted`);
}
console.log('workspace', ws.id, markerWorkspaceId ? '(recorded marker)' : '(first run, no foreign content)');

// -------------------------------------------------------------- reset first
if (RESET) {
  // Every list is read before the first delete: a read failure has to leave the
  // workspace untouched, not half-cleaned. A failed read is never an empty list.
  const exams = await readList(`/workspaces/${ws.id}/exams`, 'the workspace exams');
  const assignments = await readList(`/workspaces/${ws.id}/assignments`, 'the workspace assignments');
  const questions = await readList(`/workspaces/${ws.id}/questions`, 'the question bank');
  const mine = exams.filter(
    (exam) => exam && typeof exam.title === 'string' && exam.title.startsWith(EXAM_TITLE_PREFIX)
  );
  const mineIds = new Set(mine.map((exam) => exam.id));
  let removedAssignments = 0;
  for (const assignment of assignments) {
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
  let archivedQuestions = 0;
  for (const question of questions) {
    if (!question || typeof question.text !== 'string' || !question.text.startsWith(QUESTION_TEXT_PREFIX)) continue;
    await call('DELETE', `/questions/${question.id}`)
      .then(() => { archivedQuestions += 1; })
      .catch((error) => console.log('question kept:', String(error.message).slice(0, 140)));
  }
  console.log(`reset: ${removedExams} exams, ${removedAssignments} assignments, ${archivedQuestions} questions`);
}

// -------------------------------------------------------------------- class
const classes = await readList(`/workspaces/${ws.id}/classes`, 'the workspace classes');
let classroom = classes.find((row) => row && row.name === CLASS_NAME);
if (!classroom) classroom = await call('POST', `/workspaces/${ws.id}/classes`, { name: CLASS_NAME });
console.log('class', classroom.id);

// ----------------------------------------------------------------- students
const rows = studentRows(STUDENT_COUNT, STUDENT_PASSWORD);

/**
 * Proves every student's sign-in before its credentials are handed to the
 * harness.
 *
 * A mask is not a password, and a sample is not a proof: the only evidence that
 * students.json carries the right credentials for an account is that those
 * credentials sign in. So every emitted account is probed — there is no sample
 * size that makes an unverified credential safe.
 *
 * The probe carries no cookie jar: it must not touch the teacher's session. It
 * also never retries a 429 — the limiter is the server's, and working around it
 * would be exactly the bypass this seeder must not perform. A refusal stops the
 * run instead, before students.json exists.
 */
async function verifyStudentLogins(list, label) {
  const proven = [];
  for (const row of list) {
    const res = await fetch(`${BASE}/auth/student/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nationalCode: row.nationalCode, password: row.password })
    });
    const text = await res.text().catch(() => '');
    if (res.status === 429) {
      throw new Error(
        `sign-in verification for ${row.fullName} was rate limited (429) after ${proven.length} of ${list.length} ${label} probes. ` +
          'The seeder never retries past the limiter: every emitted account has to be proven, so this run stops. ' +
          'Wait for the auth window to reset, raise VERIFY_PAUSE_MS, and re-run. No students.json was written.'
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `sign-in for ${row.fullName} (national code ${maskNationalCode(row.nationalCode)}) was refused (${res.status}). ` +
          'An existing account with this name does not hold this national code and password, so the seeder ' +
          'will not emit credentials it could not confirm. No students.json was written. ' +
          (text ? `Server said: ${text.slice(0, 160)}` : '')
      );
    }
    if (!res.ok) {
      throw new Error(
        `sign-in probe for ${row.fullName} answered ${res.status}, which is neither a confirmation nor a refusal. ` +
          'Fix the API before seeding; no students.json was written.'
      );
    }
    proven.push(row.fullName);
    if (VERIFY_PAUSE_MS) await sleep(VERIFY_PAUSE_MS);
  }
  if (proven.length) console.log(`verified all ${proven.length} ${label} student sign-ins`);
  return proven;
}

// The identity manifest: what this seeder created in this OUT_DIR. A mask is the
// last four digits only, so it can never prove which account a row is; the
// manifest records the exact national-code hash, bound to this workspace.
let manifest = readStudentManifest(OUT_DIR);
const manifestCheck = assessStudentManifest(manifest, ws.id);
if (!manifestCheck.usable) throw new Error(manifestCheck.message);

let roster = await readList(`/workspaces/${ws.id}/students`, 'the student roster');
let plan = reconcileStudents({ desired: rows, roster: roster, manifest: manifest, workspaceId: ws.id });
if (plan.conflicts.length) {
  throw new Error(
    `student reconciliation stopped before any write:\n- ${plan.conflicts.map((conflict) => conflict.message).join('\n- ')}\n` +
      'Fix the workspace or seed into a fresh disposable database.'
  );
}
console.log('roster', roster.length, 'students;', plan.owned.length, 'proven ours,', plan.missing.length, 'missing');

const ownedBefore = new Set(plan.owned.map((row) => row.fullName));

// Existing students are proven *before* the import, so a wrong password stops
// the run with zero writes.
const proven = await verifyStudentLogins(plan.owned, 'existing');

let imported = 0;
for (const batch of chunk(plan.missing, 500)) {
  const result = await call('POST', `/workspaces/${ws.id}/students/import`, { students: batch });
  // The import contract: `created` and `skipped` are counts, `errors` carries
  // the per-row issues. Reading them is what stops a partial cohort from
  // reaching the exam build.
  const errors = (result && result.errors) || [];
  if (errors.length) {
    throw new Error(
      `import reported ${errors.length} issue(s), first: ${JSON.stringify(errors[0])} — fix the data, do not continue with a partial cohort`
    );
  }
  const createdCount = Number(result && result.created) || 0;
  const skippedCount = Number(result && result.skipped) || 0;
  if (createdCount + skippedCount !== batch.length) {
    throw new Error(
      `import accounted for ${createdCount + skippedCount} of ${batch.length} rows (created ${createdCount}, skipped ${skippedCount})`
    );
  }
  imported += createdCount;
}
console.log('imported', imported, 'of', rows.length, 'students');

// Record the accounts this run created before probing them: if the limiter stops
// the run here, the next attempt can prove its own rows instead of refusing them
// as unproven. The manifest carries no password, only the national-code hash.
if (plan.missing.length) {
  manifest = mergeManifestEntries(manifest, ws.id, plan.missing);
  writeStudentManifest(OUT_DIR, manifest);
}

// Verify the cohort really exists — by name, mask and manifest — before any exam
// is assigned to it.
roster = await readList(`/workspaces/${ws.id}/students`, 'the student roster');
plan = reconcileStudents({ desired: rows, roster: roster, manifest: manifest, workspaceId: ws.id });
if (plan.conflicts.length) {
  throw new Error(
    `post-import reconciliation failed:\n- ${plan.conflicts.map((conflict) => conflict.message).join('\n- ')}`
  );
}
if (plan.missing.length) {
  throw new Error(`only ${rows.length - plan.missing.length} of ${rows.length} students are in the workspace after import`);
}
// The import accepted the password, but the harness is about to use it: every
// imported account signs in before it reaches students.json.
const importedRows = plan.owned.filter((row) => !ownedBefore.has(row.fullName));
proven.push(...(await verifyStudentLogins(importedRows, 'imported')));

// students.json may only carry accounts this run proved by sign-in.
const provenNames = new Set(proven);
const unproven = rows.filter((row) => !provenNames.has(row.fullName));
if (unproven.length) {
  throw new Error(
    `${unproven.length} of ${rows.length} students were not proven by sign-in (first: ${unproven[0].fullName}), ` +
      'so students.json is not written: the harness must never receive credentials nobody confirmed.'
  );
}

// ---------------------------------------------------------------- questions
// The contract is `correct` (an option index) — not `correctIndex`.
const wanted = [];
for (let i = 0; i < QUESTION_COUNT; i += 1) wanted.push(questionDraft(i));
const bank = await readList(`/workspaces/${ws.id}/questions`, 'the question bank');
const byText = new Map(bank.map((question) => [question.text, question]));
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
      `question ${draft.text} stored correct=${created.correct}, expected ${draft.correct} — the answer-key contract drifted`
    );
  }
  questions.push(created);
}
console.log('questions ready', questions.length);

// ------------------------------------------------------- exams + assignments
const fixtures = {
  base: BASE,
  run: RUN,
  // The ownership marker: a later run of this seeder in this OUT_DIR must find
  // this same workspace, or it stops instead of touching another one.
  workspaceId: ws.id,
  classId: classroom.id,
  questionIds: questions.map((question) => question.id),
  generatedAt: new Date().toISOString()
};
const assignments = await readList(`/workspaces/${ws.id}/assignments`, 'the workspace assignments');

for (const level of LEVELS) {
  const title = examTitle(level, RUN);
  const exams = await readList(`/workspaces/${ws.id}/exams`, 'the workspace exams');
  let exam = exams.find((row) => row && row.title === title);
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

  let assignment = assignments.find((row) => row && row.examId === exam.id && row.classId === classroom.id);
  if (!assignment) {
    assignment = await call('POST', `/workspaces/${ws.id}/assignments`, { examId: exam.id, classId: classroom.id });
  }
  if (!assignment || !assignment.id) throw new Error(`assignment for ${title} was not created`);

  fixtures[`exam_${level}`] = exam.id;
  fixtures[`assignment_${level}`] = assignment.id;
  console.log('level', level, 'exam', exam.id, 'assignment', assignment.id);
}

// -------------------------------------------------------------------- output
// Only confirmed rows are written: every one of them matched name + national
// code in the roster, was recorded in this OUT_DIR's manifest, and signed in.
const verified = outputRows(rows.filter((row) => provenNames.has(row.fullName)));
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'fixtures.json'), JSON.stringify(fixtures, null, 2));
fs.writeFileSync(path.join(OUT_DIR, 'students.json'), JSON.stringify(verified, null, 2));
console.log('wrote', verified.length, 'students and', LEVELS.length, 'levels to', OUT_DIR);
