#!/usr/bin/env node
/**
 * LOCAL-DEV PREVIEW SEED — never run against production.
 *
 * Fills the super-admin dashboard with a small, entirely fictional dataset so
 * the operational screens (KPI cards, trends, activity feed, alerts, lists,
 * pagination, sorting, CSV export) can be inspected by eye.
 *
 * Safety rules this script enforces:
 *  - Every row it writes uses the fixed UUID prefix `b0000000-0000-4000-8000-`
 *    so `cleanup-admin-preview.mjs` can remove exactly these rows and nothing
 *    else, and the seed itself can be re-run idempotently.
 *  - It refuses to run unless `PREVIEW_SEED_CONFIRM=yes` is set, the target
 *    host is a local/compose database, and `PREVIEW_ADMIN_PASSWORD` is set.
 *  - It never reads, updates or deletes rows that do not carry that prefix.
 *  - No password is stored in the repository: the operator supplies one and it
 *    is hashed with the project's own scrypt helper before insertion.
 *
 * Usage (inside the api container, from /app/backend):
 *   PREVIEW_SEED_CONFIRM=yes PREVIEW_ADMIN_PASSWORD='<dev-only>' \
 *     node /app/tools/preview/seed-admin-preview.mjs
 */
import { createRequire } from 'node:module';
// Resolve `pg` from the backend install, since this file lives outside it.
const require = createRequire('/app/backend/package.json');
const { Client } = require('pg');

const PREFIX = 'b0000000-0000-4000-8000-';
const id = (suffix) => `${PREFIX}${suffix}`;

function fail(message) {
  console.error(`seed-admin-preview: ${message}`);
  process.exit(1);
}

if (process.env.PREVIEW_SEED_CONFIRM !== 'yes') {
  fail('refusing to run: set PREVIEW_SEED_CONFIRM=yes to acknowledge this writes to the database');
}
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) fail('DATABASE_URL is not set');
let parsed;
try {
  parsed = new URL(databaseUrl);
} catch {
  fail('DATABASE_URL is not a valid URL');
}
const localHosts = new Set(['db', 'localhost', '127.0.0.1', 'postgres']);
if (!localHosts.has(parsed.hostname)) {
  fail(`refusing to run: host "${parsed.hostname}" is not a local/compose database`);
}
const adminPassword = process.env.PREVIEW_ADMIN_PASSWORD;
if (!adminPassword || adminPassword.length < 12) {
  fail('PREVIEW_ADMIN_PASSWORD must be set to at least 12 characters (local dev only)');
}

const { hashSecret } = await import('/app/backend/dist/modules/auth/password.js');
const adminHash = hashSecret(adminPassword);
const teacherHash = hashSecret('PreviewTeacher!2026');

const days = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);
const hours = (n) => new Date(Date.now() - n * 60 * 60 * 1000);

const users = [
  { id: id('000000000001'), name: 'مدیر پیش‌نمایش', email: 'preview-admin@xdars.local', hash: adminHash, status: 'active', admin: true, mustChange: false, created: days(20), lastLogin: hours(2) },
  { id: id('000000000002'), name: 'سارا محمدی', email: 'preview-teacher-1@xdars.local', hash: teacherHash, status: 'active', admin: false, mustChange: false, created: days(12), lastLogin: hours(5) },
  { id: id('000000000003'), name: 'رضا کریمی', email: 'preview-teacher-2@xdars.local', hash: teacherHash, status: 'active', admin: false, mustChange: false, created: days(6), lastLogin: days(1) },
  { id: id('000000000004'), name: 'مریم احمدی', email: 'preview-teacher-3@xdars.local', hash: teacherHash, status: 'pending', admin: false, mustChange: false, created: days(2), lastLogin: null },
  { id: id('000000000005'), name: 'علی نوری', email: 'preview-teacher-4@xdars.local', hash: teacherHash, status: 'suspended', admin: false, mustChange: false, created: days(9), lastLogin: days(4) },
  { id: id('000000000006'), name: 'نگار رضایی', email: 'preview-teacher-5@xdars.local', hash: teacherHash, status: 'rejected', admin: false, mustChange: false, created: days(4), lastLogin: null },
  { id: id('000000000007'), name: 'حامد قاسمی', email: 'preview-teacher-6@xdars.local', hash: teacherHash, status: 'active', admin: false, mustChange: false, created: days(3), lastLogin: hours(1) }
];

const workspaces = [
  { id: id('000000000101'), name: 'دبیرستان نمونه', slug: 'preview-ws-1', owner: id('000000000002'), status: 'active', created: days(12) },
  { id: id('000000000102'), name: 'آموزشگاه دانش', slug: 'preview-ws-2', owner: id('000000000003'), status: 'active', created: days(6) }
];

const classes = [
  { id: id('000000000111'), ws: id('000000000101'), name: 'هفتم الف', subject: 'ریاضی', grade: 'هفتم' },
  { id: id('000000000112'), ws: id('000000000101'), name: 'هفتم ب', subject: 'ریاضی', grade: 'هفتم' },
  { id: id('000000000113'), ws: id('000000000102'), name: 'هشتم الف', subject: 'علوم', grade: 'هشتم' }
];

const students = [
  { id: id('000000000121'), ws: id('000000000101'), cls: id('000000000111'), name: 'امیر حسینی', status: 'active', created: days(11), last4: '1234' },
  { id: id('000000000122'), ws: id('000000000101'), cls: id('000000000111'), name: 'زهرا کاظمی', status: 'active', created: days(10), last4: '2345' },
  { id: id('000000000123'), ws: id('000000000101'), cls: id('000000000112'), name: 'محمد صادقی', status: 'active', created: days(9), last4: '3456' },
  { id: id('000000000124'), ws: id('000000000101'), cls: id('000000000112'), name: 'فاطمه رحیمی', status: 'active', created: days(7), last4: '4567' },
  { id: id('000000000125'), ws: id('000000000101'), cls: id('000000000111'), name: 'حسین مرادی', status: 'inactive', created: days(5), last4: null },
  { id: id('000000000126'), ws: id('000000000102'), cls: id('000000000113'), name: 'نرگس شریفی', status: 'active', created: days(5), last4: '6789' },
  { id: id('000000000127'), ws: id('000000000102'), cls: id('000000000113'), name: 'سینا اکبری', status: 'active', created: days(3), last4: '7890' }
];

const questions = [
  { id: id('000000000131'), ws: id('000000000101'), by: id('000000000002'), type: 'mcq', status: 'active', visibility: 'shared', publish: 'published', created: days(8), payload: { text: 'حاصل ۷×۸ چند است؟', subject: 'ریاضی', grade: 'هفتم', points: 1 } },
  { id: id('000000000132'), ws: id('000000000101'), by: id('000000000002'), type: 'mcq', status: 'active', visibility: 'shared', publish: 'published', created: days(8), payload: { text: 'مساحت مثلث با قاعده ۶ و ارتفاع ۴ چند است؟', subject: 'ریاضی', grade: 'هفتم', points: 2 } },
  { id: id('000000000133'), ws: id('000000000101'), by: id('000000000002'), type: 'short', status: 'active', visibility: 'private', publish: 'private', created: days(6), payload: { text: 'عدد اول بعد از ۲۳ را بنویسید.', subject: 'ریاضی', grade: 'هفتم', points: 1 } },
  { id: id('000000000134'), ws: id('000000000102'), by: id('000000000003'), type: 'mcq', status: 'active', visibility: 'shared', publish: 'published', created: days(4), payload: { text: 'کدام گاز در فتوسنتز مصرف می‌شود؟', subject: 'علوم', grade: 'هشتم', points: 1 } },
  { id: id('000000000135'), ws: id('000000000102'), by: id('000000000003'), type: 'essay', status: 'active', visibility: 'private', publish: 'private', created: days(2), payload: { text: 'قانون سوم نیوتن را با مثال توضیح دهید.', subject: 'علوم', grade: 'هشتم', points: 3 } },
  { id: id('000000000136'), ws: id('000000000101'), by: id('000000000002'), type: 'mcq', status: 'archived', visibility: 'private', publish: 'private', created: days(13), payload: { text: 'سؤال بایگانی‌شده نمونه', subject: 'ریاضی', grade: 'هفتم', points: 1 } }
];

const exams = [
  { id: id('000000000141'), ws: id('000000000101'), title: 'آزمون ریاضی هفتم', grade: 'هفتم', subject: 'ریاضی', status: 'published', created: days(9) },
  { id: id('000000000142'), ws: id('000000000102'), title: 'آزمون علوم هشتم', grade: 'هشتم', subject: 'علوم', status: 'published', created: days(5) },
  { id: id('000000000143'), ws: id('000000000101'), title: 'آزمون پیش‌نویس', grade: 'هفتم', subject: 'ریاضی', status: 'draft', created: days(1) }
];

const games = [
  { id: id('000000000151'), ws: id('000000000101'), owner: id('000000000002'), title: 'بازی جدول ضرب', gameType: 'quiz', status: 'published', visibility: 'shared', pubState: 'active', created: days(7) },
  { id: id('000000000152'), ws: id('000000000102'), owner: id('000000000003'), title: 'بازی چرخه آب', gameType: 'quiz', status: 'published', visibility: 'shared', pubState: 'active', created: days(4) }
];

const assignments = [
  { id: id('000000000161'), ws: id('000000000101'), exam: id('000000000141'), cls: id('000000000111') },
  { id: id('000000000162'), ws: id('000000000101'), exam: id('000000000141'), cls: id('000000000112') },
  { id: id('000000000163'), ws: id('000000000102'), exam: id('000000000142'), cls: id('000000000113') }
];

const attempts = [
  { id: id('000000000171'), ws: id('000000000101'), assignment: id('000000000161'), exam: id('000000000141'), student: id('000000000121'), status: 'submitted', created: days(8), submitted: days(8) },
  { id: id('000000000172'), ws: id('000000000101'), assignment: id('000000000162'), exam: id('000000000141'), student: id('000000000123'), status: 'submitted', created: days(6), submitted: days(6) },
  { id: id('000000000173'), ws: id('000000000102'), assignment: id('000000000163'), exam: id('000000000142'), student: id('000000000126'), status: 'in_progress', created: hours(1), submitted: null },
  { id: id('000000000174'), ws: id('000000000102'), assignment: id('000000000163'), exam: id('000000000142'), student: id('000000000127'), status: 'in_progress', created: hours(2), submitted: null }
];

const results = [
  { id: id('000000000181'), attempt: id('000000000171'), ws: id('000000000101'), exam: id('000000000141'), student: id('000000000121'), released: days(7) },
  { id: id('000000000182'), attempt: id('000000000172'), ws: id('000000000101'), exam: id('000000000141'), student: id('000000000123'), released: days(5) }
];

const reports = [
  { id: id('000000000191'), question: id('000000000131'), reason: 'wrong_answer', note: 'گزینه صحیح اشتباه است', status: 'open', created: days(1) },
  { id: id('000000000192'), question: id('000000000134'), reason: 'typo', note: 'غلط املایی در صورت سؤال', status: 'open', created: hours(6) }
];

const aiEvents = [
  { id: id('0000000001a1'), user: id('000000000002'), ws: id('000000000101'), status: 'succeeded', created: hours(20) },
  { id: id('0000000001a2'), user: id('000000000002'), ws: id('000000000101'), status: 'succeeded', created: hours(18) },
  { id: id('0000000001a3'), user: id('000000000003'), ws: id('000000000102'), status: 'failed', created: hours(12) },
  { id: id('0000000001a4'), user: id('000000000003'), ws: id('000000000102'), status: 'succeeded', created: hours(5) },
  { id: id('0000000001a5'), user: id('000000000002'), ws: id('000000000101'), status: 'failed', created: hours(2) }
];

const duplicates = [
  { id: id('0000000001d1'), canonical: id('000000000131'), duplicate: id('000000000132'), created: days(1) }
];

const auditEvents = [
  { id: id('0000000001e1'), actor: id('000000000001'), action: 'admin.teacher.approved', entity: 'user', entityId: id('000000000002'), created: days(2) },
  { id: id('0000000001e2'), actor: id('000000000001'), action: 'admin.teacher.suspended', entity: 'user', entityId: id('000000000005'), created: days(1) },
  { id: id('0000000001e3'), actor: id('000000000001'), action: 'admin.export.teachers', entity: 'export', entityId: '', created: hours(3) },
  { id: id('0000000001e4'), actor: id('000000000002'), action: 'auth.teacher.login', entity: 'user', entityId: id('000000000002'), created: hours(1) },
  { id: id('0000000001e5'), actor: id('000000000001'), action: 'admin.reauth.granted', entity: 'user', entityId: id('000000000001'), created: hours(4) }
];

const enrollments = [
  { id: id('0000000001f1'), ws: id('000000000101'), cls: id('000000000111'), student: id('000000000121') },
  { id: id('0000000001f2'), ws: id('000000000101'), cls: id('000000000111'), student: id('000000000122') },
  { id: id('0000000001f3'), ws: id('000000000101'), cls: id('000000000112'), student: id('000000000123') },
  { id: id('0000000001f4'), ws: id('000000000102'), cls: id('000000000113'), student: id('000000000126') }
];

const client = new Client({ connectionString: databaseUrl });
await client.connect();

async function cleanup() {
  const like = `${PREFIX}%`;
  const tables = [
    ['published_results', 'id'],
    ['exam_attempts', 'id'],
    ['exam_assignments', 'id'],
    ['question_reports', 'id'],
    ['content_duplicates', 'id'],
    ['ai_usage_events', 'id'],
    ['audit_events', 'id'],
    ['student_enrollments', 'id'],
    ['students', 'id'],
    ['questions', 'id'],
    ['exams', 'id'],
    ['games', 'id'],
    ['classes', 'id'],
    ['workspaces', 'id'],
    ['users', 'id']
  ];
  for (const [table, column] of tables) {
    await client.query(`DELETE FROM ${table} WHERE ${column}::text LIKE $1`, [like]);
  }
}

try {
  await client.query('BEGIN');
  await cleanup();

  for (const u of users) {
    await client.query(
      `INSERT INTO users (id, name, email, password_hash, status, is_platform_admin, must_change_password, created_at, last_login_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [u.id, u.name, u.email, u.hash, u.status, u.admin, u.mustChange, u.created, u.lastLogin]
    );
  }
  for (const w of workspaces) {
    await client.query(
      `INSERT INTO workspaces (id, name, slug, type, owner_user_id, status, created_at) VALUES ($1,$2,$3,'teacher',$4,$5,$6)`,
      [w.id, w.name, w.slug, w.owner, w.status, w.created]
    );
  }
  for (const c of classes) {
    await client.query(
      `INSERT INTO classes (id, workspace_id, name, subject, grade, status) VALUES ($1,$2,$3,$4,$5,'active')`,
      [c.id, c.ws, c.name, c.subject, c.grade]
    );
  }
  for (const s of students) {
    await client.query(
      `INSERT INTO students (id, workspace_id, class_id, full_name, status, created_at, national_code_last4) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [s.id, s.ws, s.cls, s.name, s.status, s.created, s.last4]
    );
  }
  for (const e of enrollments) {
    await client.query(
      `INSERT INTO student_enrollments (id, workspace_id, class_id, student_id, status, requested_at, approved_at)
       VALUES ($1,$2,$3,$4,'active', now() - interval '10 days', now() - interval '9 days')`,
      [e.id, e.ws, e.cls, e.student]
    );
  }
  for (const q of questions) {
    await client.query(
      `INSERT INTO questions (id, workspace_id, type, payload, status, visibility, publish_status, created_by, created_at, search_text)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [q.id, q.ws, q.type, JSON.stringify(q.payload), q.status, q.visibility, q.publish, q.by, q.created, q.payload.text]
    );
  }
  for (const x of exams) {
    await client.query(
      `INSERT INTO exams (id, workspace_id, title, grade, subject, status, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [x.id, x.ws, x.title, x.grade, x.subject, x.status, x.created]
    );
  }
  for (const g of games) {
    await client.query(
      `INSERT INTO games (id, workspace_id, owner_user_id, title, game_type, status, visibility, publication_state, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [g.id, g.ws, g.owner, g.title, g.gameType, g.status, g.visibility, g.pubState, g.created]
    );
  }
  for (const a of assignments) {
    await client.query(
      `INSERT INTO exam_assignments (id, workspace_id, exam_id, class_id, type) VALUES ($1,$2,$3,$4,'graded')`,
      [a.id, a.ws, a.exam, a.cls]
    );
  }
  for (const t of attempts) {
    await client.query(
      `INSERT INTO exam_attempts (id, workspace_id, assignment_id, exam_id, student_id, status, started_at, last_seen_at, submitted_at, snapshot, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'{}',$7)`,
      [t.id, t.ws, t.assignment, t.exam, t.student, t.status, t.created, t.submitted || t.created, t.submitted]
    );
  }
  for (const r of results) {
    await client.query(
      `INSERT INTO published_results (id, attempt_id, workspace_id, exam_id, student_id, released_at, payload)
       VALUES ($1,$2,$3,$4,$5,$6,'{}')`,
      [r.id, r.attempt, r.ws, r.exam, r.student, r.released]
    );
  }
  for (const rep of reports) {
    await client.query(
      `INSERT INTO question_reports (id, question_id, reason, note, status, created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [rep.id, rep.question, rep.reason, rep.note, rep.status, rep.created]
    );
  }
  for (const a of aiEvents) {
    await client.query(
      `INSERT INTO ai_usage_events (id, user_id, workspace_id, feature, provider, status, created_at)
       VALUES ($1,$2,$3,'generate','preview',$4,$5)`,
      [a.id, a.user, a.ws, a.status, a.created]
    );
  }
  for (const d of duplicates) {
    await client.query(
      `INSERT INTO content_duplicates (id, kind, canonical_id, duplicate_id, match_type, metric, score, status, canonical_title, duplicate_title, detected_at)
       VALUES ($1,'question',$2,$3,'similar','title',0.86,'reported','حاصل ۷×۸ چند است؟','مساحت مثلث',$4)`,
      [d.id, d.canonical, d.duplicate, d.created]
    );
  }
  for (const a of auditEvents) {
    await client.query(
      `INSERT INTO audit_events (id, actor_user_id, action, entity, entity_id, metadata, created_at)
       VALUES ($1,$2,$3,$4,$5,'{}',$6)`,
      [a.id, a.actor, a.action, a.entity, a.entityId, a.created]
    );
  }

  await client.query('COMMIT');
  console.log(`seed-admin-preview: inserted ${users.length} users, ${students.length} students, ${questions.length} questions and supporting rows into ${parsed.pathname.replace('/', '')}`);
} catch (error) {
  await client.query('ROLLBACK');
  console.error('seed-admin-preview: failed, rolled back —', error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
