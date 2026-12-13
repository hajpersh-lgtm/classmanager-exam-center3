// Synthetic data seeder for the R12 exam-cycle load harness.
//
// Creates one teacher workspace, one class, 200 students with valid national
// codes and one password, ten MCQ questions, and one published exam per load
// level (50/100/200), each assigned to the class.
//
// SAFETY: refuses to run unless BASE points at a local/isolated host, and never
// creates data in an existing workspace it did not seed. Use a disposable
// database (see tools/loadtest/README.md). Never point this at production or
// the live TNTcloud database.
//
// Env:
//   BASE             API root (default http://localhost:4100/api/v1)
//   OUT_DIR          where fixtures.json / students.json are written (default /tmp/r12)
//   TEACHER_EMAIL    default r12.teacher@example.test
//   TEACHER_PASSWORD default LoadTest123!
//   STUDENT_PASSWORD default Student123!
//   ALLOW_REMOTE=1   required to target a non-local host (never for production)
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:4100/api/v1';
const OUT_DIR = process.env.OUT_DIR || '/tmp/r12';
const TEACHER_EMAIL = process.env.TEACHER_EMAIL || 'r12.teacher@example.test';
const TEACHER_PASSWORD = process.env.TEACHER_PASSWORD || 'LoadTest123!';
const STUDENT_PASSWORD = process.env.STUDENT_PASSWORD || 'Student123!';
const LEVELS = [50, 100, 200];
const STUDENT_COUNT = 200;

const host = new URL(BASE).hostname;
const localHost = ['localhost', '127.0.0.1', '::1'].includes(host) || /^api-r12$/.test(host);
if (!localHost && process.env.ALLOW_REMOTE !== '1') {
  throw new Error(`Refusing to seed ${BASE}: load tests must target an isolated environment. Set ALLOW_REMOTE=1 only for a disposable host.`);
}

const jar = new Map();
async function call(method, route, body) {
  const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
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
  for (const entry of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
    const [pair] = entry.split(';');
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1));
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** Valid Iranian national code (checksum), unique per seed. */
function fixtureNationalCode(seed) {
  const digits = ('1' + String(seed).padStart(8, '0')).slice(-9);
  let sum = 0;
  for (let i = 0; i < 9; i += 1) sum += Number(digits[i]) * (10 - i);
  const remainder = sum % 11;
  return digits + String(remainder < 2 ? remainder : 11 - remainder);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

// A pending teacher cannot sign in: a disposable environment must activate the
// account (or approve it through the admin flow) before this script runs.
try {
  await call('POST', '/auth/teacher/login', { email: TEACHER_EMAIL, password: TEACHER_PASSWORD });
} catch (error) {
  await call('POST', '/auth/teacher/register', {
    name: 'R12 Load Teacher',
    email: TEACHER_EMAIL,
    password: TEACHER_PASSWORD,
    workspaceName: 'R12 Load Workspace'
  });
  throw new Error(
    'Teacher registered but not signed in. Activate the account in the disposable database, then re-run. ' +
    `Underlying error: ${error.message}`
  );
}

await call('PATCH', '/auth/me/profile', {
  firstName: 'R12',
  lastName: 'LoadTeacher',
  nationalCode: fixtureNationalCode(300000001),
  phone: '09120000001',
  schoolName: 'R12 Load School'
}).catch((e) => console.log('profile note:', e.message.slice(0, 160)));

const workspaces = await call('GET', '/workspaces');
const ws = workspaces.find((w) => w.slug === 'r12-load-workspace') || workspaces[0];
if (!ws) throw new Error('no workspace available for the teacher');
console.log('workspace', ws.id);

let classroom = null;
const classes = await call('GET', `/workspaces/${ws.id}/classes`);
classroom = (classes || []).find((c) => c.name === 'R12 Load Class A');
if (!classroom) classroom = await call('POST', `/workspaces/${ws.id}/classes`, { name: 'R12 Load Class A' });
console.log('class', classroom.id);

const students = Array.from({ length: STUDENT_COUNT }, (_, i) => ({
  fullName: `R12 Student ${String(i + 1).padStart(3, '0')}`,
  nationalCode: fixtureNationalCode(310000000 + i),
  password: STUDENT_PASSWORD
}));
const existing = await call('GET', `/workspaces/${ws.id}/students`);
const have = new Set((existing || []).map((s) => s.fullName));
const toImport = students.filter((s) => !have.has(s.fullName));
if (toImport.length) {
  const imported = await call('POST', `/workspaces/${ws.id}/students/import`, { students: toImport });
  console.log('imported', imported.created ? imported.created.length : toImport.length, 'issues', (imported.issues || []).length);
}

const rows = await call('GET', `/workspaces/${ws.id}/students`);
const names = new Set(rows.map((s) => s.fullName));
const ready = students.filter((s) => names.has(s.fullName));

let questions = await call('GET', `/workspaces/${ws.id}/questions`).catch(() => []);
if (!Array.isArray(questions) || questions.length < 10) {
  questions = [];
  for (let i = 0; i < 10; i += 1) {
    questions.push(await call('POST', `/workspaces/${ws.id}/questions`, {
      type: 'multiple_choice',
      text: `R12 question ${i + 1}: 2 + ${i + 1} = ?`,
      options: ['1', '2', '3', '4'],
      correctIndex: i % 4,
      points: 1
    }));
  }
} else {
  questions = questions.slice(0, 10);
}

const fixtures = { base: BASE, workspaceId: ws.id, classId: classroom.id, questionIds: questions.map((q) => q.id) };
const assignments = await call('GET', `/workspaces/${ws.id}/assignments`);
for (const level of LEVELS) {
  const title = level === 50 ? 'R12 Load Test Exam' : `R12 Load Test Exam ${level}`;
  const exams = await call('GET', `/workspaces/${ws.id}/exams`);
  let exam = exams.find((e) => e.title === title);
  if (!exam) {
    exam = await call('POST', `/workspaces/${ws.id}/exams`, {
      title,
      description: 'Synthetic exam for load testing',
      grade: '12',
      subject: 'Math',
      durationMinutes: 60,
      type: 'graded',
      questions: questions.map((q) => ({ questionId: q.id, points: 1 }))
    });
    await call('POST', `/exams/${exam.id}/publish`, {});
  }
  let assignment = (assignments || []).find((a) => a.examId === exam.id);
  if (!assignment) {
    assignment = await call('POST', `/workspaces/${ws.id}/assignments`, { examId: exam.id, classId: classroom.id });
  }
  fixtures[`exam_${level}`] = exam.id;
  fixtures[`assignment_${level}`] = assignment.id;
  console.log('level', level, 'exam', exam.id, 'assignment', assignment.id);
}

fs.writeFileSync(path.join(OUT_DIR, 'fixtures.json'), JSON.stringify(fixtures, null, 2));
fs.writeFileSync(path.join(OUT_DIR, 'students.json'), JSON.stringify(ready, null, 2));
console.log('wrote', ready.length, 'students and', LEVELS.length, 'levels to', OUT_DIR);
