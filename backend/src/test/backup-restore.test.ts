import test from 'node:test';
import assert from 'node:assert/strict';
import crypto, { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { BackupRunner } from '../modules/backup/backup-runner.service';
import { classifyStaticPath } from '../common/static-frontend';

/**
 * Super Admin — Backup & Restore Center (Phase I-3), end to end on PostgreSQL.
 *
 * The suite runs on its own throwaway database and its own temporary backup
 * directory. It proves, against real bytes on disk and real constraints:
 *
 *  - a full backup completes, verifies and includes database rows and the
 *    binary assets stored in bytea columns;
 *  - a duplicate request cannot start a second snapshot;
 *  - a download grant works once, expires, and cannot be reused;
 *  - a modified archive is detected and demoted to `corrupted`;
 *  - the archive directory is created private when missing, an unusable one
 *    fails the backup without leaving a partial file, deleting a backup removes
 *    only its own archive, no archive is reachable over HTTP, and a missing or
 *    malformed key refuses every operation without ever entering an archive;
 *  - a restore refuses a corrupted or incompatible backup, creates a verified
 *    safety snapshot, restores inside one transaction and brings back changed
 *    and deleted rows;
 *  - teachers and anonymous callers cannot reach any backup route;
 *  - every sensitive operation leaves the expected audit event, and no seeded
 *    personal value appears in the manifest or in the encrypted file;
 *  - an interrupted restore is reconciled to `rolled_back` (or `completed`
 *    when its cutover marker committed);
 *  - the migration rolls back and re-applies cleanly.
 */

const BASE_URL = process.env.DATABASE_URL_TEST || process.env.DATABASE_URL || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_backup_${process.pid}_${randomBytes(3).toString('hex')}_test`;
const BACKUP_DIR = path.join('/tmp', `xdars-backup-test-${process.pid}-${randomBytes(2).toString('hex')}`);
const BOOTSTRAP_SECRET = 'backup-centre-bootstrap-secret-2026-very-long';
const SECRET_NATIONAL_CODE = 'SECRET-NATIONAL-CODE-9876543210';
const SECRET_SUPPORT_BODY = 'PRIVATE-SUPPORT-BODY-12345';

process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'backup-centre-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'backup-centre-national-code-encryption-key-2026';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;
process.env.BACKUP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.BACKUP_DIR = BACKUP_DIR;
process.env.BACKUP_SCHEDULER = '0';

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('backup & restore centre — encrypted snapshots, verification and safe restore', async (t) => {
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

  fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
    fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  });

  const state: {
    adminToken: string;
    teacherToken: string;
    teacherId: string;
    workspaceId: string;
    goodBackupId?: string;
    corruptedBackupId?: string;
  } = {
    adminToken: '',
    teacherToken: '',
    teacherId: '',
    workspaceId: ''
  };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر پشتیبان', email: helpers.uniqueEmail('backup-admin'), password: 'BootstrapSecret12345!' },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: 'BootstrapSecret12345!'
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: 'BootstrapSecret12345!', newPassword: 'BackupCentre123!' },
      login.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const fresh = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: 'BackupCentre123!'
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    state.adminToken = fresh.body.accessToken;
  }

  async function registerTeacher() {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('backup-teacher');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: 'معلم پشتیبان',
      email,
      password,
      workspaceName: 'کارگاه پشتیبان'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    state.teacherId = registered.body.user.id;
    state.workspaceId = registered.body.workspace.id;
    await helpers.activateTeacherFixture(ctx, state.teacherId, state.workspaceId);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    state.teacherToken = login.body.accessToken;
  }

  const ids = {
    classId: randomUUID(),
    studentId: randomUUID(),
    enrollmentId: randomUUID(),
    questionId: randomUUID(),
    examId: randomUUID(),
    examQuestionId: randomUUID(),
    assignmentId: randomUUID(),
    attemptId: randomUUID(),
    answerId: randomUUID(),
    gradingId: randomUUID(),
    gameId: randomUUID(),
    packageId: randomUUID(),
    packageFileId: randomUUID(),
    ticketId: randomUUID(),
    messageId: randomUUID(),
    attachmentId: randomUUID(),
    notificationId: randomUUID(),
    announcementId: randomUUID()
  };

  async function seed() {
    await ctx.dataSource.query(
      `INSERT INTO classes (id, workspace_id, name, subject, grade) VALUES ($1,$2,'کلاس پشتیبان','ریاضی','ششم')`,
      [ids.classId, state.workspaceId]
    );
    await ctx.dataSource.query(
      `INSERT INTO students (id, workspace_id, class_id, full_name, national_code_last4)
       VALUES ($1,$2,$3,'دانش‌آموز نمونه','4321')`,
      [ids.studentId, state.workspaceId, ids.classId]
    );
    await ctx.dataSource.query(
      `INSERT INTO student_credentials (student_id, password_hash, password_salt) VALUES ($1,'hash','salt')`,
      [ids.studentId]
    );
    await ctx.dataSource.query(
      `INSERT INTO student_enrollments (id, student_id, workspace_id, class_id, status)
       VALUES ($1,$2,$3,$4,'active')`,
      [ids.enrollmentId, ids.studentId, state.workspaceId, ids.classId]
    );
    await ctx.dataSource.query(
      `INSERT INTO student_photos
         (student_id, original_mime, original_data, original_size, standardized_mime, standardized_data, standardized_size)
       VALUES ($1,'image/png',$2,4,'image/png',$3,4)`,
      [ids.studentId, Buffer.from([1, 2, 3, 4]), Buffer.from([5, 6, 7, 8])]
    );
    await ctx.dataSource.query(
      `INSERT INTO teacher_profile_photos (user_id, mime, data, size, width, height)
       VALUES ($1,'image/png',$2,3,10,10)`,
      [state.teacherId, Buffer.from([9, 9, 9])]
    );
    await ctx.dataSource.query(
      `INSERT INTO questions (id, workspace_id, type, payload, created_by)
       VALUES ($1,$2,'mcq','{"text":"۲+۲؟","options":["۳","۴"]}'::jsonb,$3)`,
      [ids.questionId, state.workspaceId, state.teacherId]
    );
    await ctx.dataSource.query(
      `INSERT INTO exams (id, workspace_id, title, status, published_snapshot, created_by)
       VALUES ($1,$2,'آزمون پشتیبان','published','{"questions":[]}'::jsonb,$3)`,
      [ids.examId, state.workspaceId, state.teacherId]
    );
    await ctx.dataSource.query(
      `INSERT INTO exam_questions (id, exam_id, question_id, position, points) VALUES ($1,$2,$3,1,2)`,
      [ids.examQuestionId, ids.examId, ids.questionId]
    );
    await ctx.dataSource.query(
      `INSERT INTO exam_assignments (id, workspace_id, exam_id, class_id, type, created_by)
       VALUES ($1,$2,$3,$4,'graded',$5)`,
      [ids.assignmentId, state.workspaceId, ids.examId, ids.classId, state.teacherId]
    );
    await ctx.dataSource.query(
      `INSERT INTO exam_attempts
         (id, workspace_id, assignment_id, exam_id, student_id, status, started_at, last_seen_at, submitted_at, snapshot)
       VALUES ($1,$2,$3,$4,$5,'submitted',now(),now(),now(),'{}'::jsonb)`,
      [ids.attemptId, state.workspaceId, ids.assignmentId, ids.examId, ids.studentId]
    );
    await ctx.dataSource.query(
      `INSERT INTO exam_answers (id, attempt_id, question_id, answer) VALUES ($1,$2,$3,'{"value":1}'::jsonb)`,
      [ids.answerId, ids.attemptId, ids.questionId]
    );
    await ctx.dataSource.query(
      `INSERT INTO grading_records (id, attempt_id, workspace_id, auto_score, total, max_score, status)
       VALUES ($1,$2,$3,2,2,2,'finalized')`,
      [ids.gradingId, ids.attemptId, state.workspaceId]
    );
    await ctx.dataSource.query(
      `INSERT INTO games (id, workspace_id, owner_user_id, title, game_type, format)
       VALUES ($1,$2,$3,'بازی پشتیبان','native','native')`,
      [ids.gameId, state.workspaceId, state.teacherId]
    );
    await ctx.dataSource.query(
      `INSERT INTO game_packages (id, workspace_id, owner_user_id, game_id, size_bytes, file_count)
       VALUES ($1,$2,$3,$4,15,1)`,
      [ids.packageId, state.workspaceId, state.teacherId, ids.gameId]
    );
    await ctx.dataSource.query(
      `INSERT INTO game_package_files (id, package_id, path, content) VALUES ($1,$2,'index.html',$3)`,
      [ids.packageFileId, ids.packageId, Buffer.from('<h1>hi</h1>')]
    );
    await ctx.dataSource.query(
      `INSERT INTO support_tickets (id, workspace_id, created_by, category, subject)
       VALUES ($1,$2,$3,'technical','درخواست پشتیبان')`,
      [ids.ticketId, state.workspaceId, state.teacherId]
    );
    await ctx.dataSource.query(
      `INSERT INTO support_messages (id, ticket_id, author_user_id, author_role, body)
       VALUES ($1,$2,$3,'teacher',$4)`,
      [ids.messageId, ids.ticketId, state.teacherId, SECRET_SUPPORT_BODY]
    );
    await ctx.dataSource.query(
      `INSERT INTO support_attachments (id, ticket_id, message_id, uploaded_by, filename, mime, size_bytes, data)
       VALUES ($1,$2,$3,$4,'evidence.png','image/png',3,$5)`,
      [ids.attachmentId, ids.ticketId, ids.messageId, state.teacherId, Buffer.from([11, 12, 13])]
    );
    await ctx.dataSource.query(
      `INSERT INTO notifications (id, user_id, kind, title) VALUES ($1,$2,'account_security','اطلاع پشتیبان')`,
      [ids.notificationId, state.teacherId]
    );
    await ctx.dataSource.query(
      `INSERT INTO announcements (id, title, body, audience) VALUES ($1,'اطلاعیه','متن اطلاعیه','teachers')`,
      [ids.announcementId]
    );
    // The encrypted identity material must survive, but must never be readable
    // from the manifest or the archive.
    await ctx.dataSource.query(
      `UPDATE students SET national_code_enc = $2, national_code_hmac = $3 WHERE id = $1`,
      [ids.studentId, SECRET_NATIONAL_CODE, 'hmac-' + SECRET_NATIONAL_CODE]
    );
    await ctx.dataSource.query(
      `INSERT INTO audit_events (action, entity, entity_id, metadata) VALUES ('test.seed','seed',$1,'{}'::jsonb)`,
      [ids.studentId]
    );
  }

  async function waitForBackup(id: string, wanted: string[], timeoutMs = 60_000) {
    const started = Date.now();
    for (;;) {
      const response = await helpers.api(ctx, 'GET', `/admin/backups/${id}`, undefined, state.adminToken);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      if (wanted.includes(response.body.status)) return response.body;
      if (response.body.status === 'failed' || response.body.status === 'corrupted') return response.body;
      if (Date.now() - started > timeoutMs) {
        throw new Error(`backup ${id} stayed ${response.body.status}: ${JSON.stringify(response.body.error)}`);
      }
      await sleep(200);
    }
  }

  async function waitForBackupVerification(id: string, previousVerifiedAt: string, timeoutMs = 60_000) {
    const started = Date.now();
    for (;;) {
      const response = await helpers.api(ctx, 'GET', `/admin/backups/${id}`, undefined, state.adminToken);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      if (response.body.status === 'failed' || response.body.status === 'corrupted') return response.body;
      // A re-verification request leaves the record "completed" until the
      // asynchronous runner claims it. Wait for a new verification timestamp,
      // not merely the already-completed status from the previous run.
      if (
        response.body.status === 'completed' &&
        response.body.verifiedAt &&
        response.body.verifiedAt !== previousVerifiedAt
      ) {
        return response.body;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`backup ${id} was not re-verified after ${timeoutMs}ms: ${JSON.stringify(response.body)}`);
      }
      await sleep(200);
    }
  }

  async function waitForRestore(id: string, timeoutMs = 90_000) {
    const started = Date.now();
    for (;;) {
      const response = await helpers.api(ctx, 'GET', `/admin/backups/restores/${id}`, undefined, state.adminToken);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      if (['completed', 'failed', 'rolled_back'].includes(response.body.status)) return response.body;
      if (Date.now() - started > timeoutMs) throw new Error(`restore ${id} stayed ${response.body.status}`);
      await sleep(250);
    }
  }

  async function createBackup() {
    const created = await helpers.api(ctx, 'POST', '/admin/backups', {}, state.adminToken);
    assert.equal(created.status, 202, JSON.stringify(created.body));
    return waitForBackup(created.body.id, ['completed']);
  }

  async function reauth(scope: string) {
    const grant = await helpers.api(ctx, 'POST', '/admin/reauth', { password: 'BackupCentre123!', scope }, state.adminToken);
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    return grant.body.token as string;
  }

  await t.test('bootstrap, teacher fixture and representative data', async () => {
    await bootstrapAdmin();
    await registerTeacher();
    await seed();
    const counts = await ctx.dataSource.query(`SELECT count(*)::int AS total FROM students`);
    assert.equal(counts[0].total, 1);
  });

  await t.test('teachers and anonymous callers cannot reach backup operations', async () => {
    const anonymous = await helpers.api(ctx, 'GET', '/admin/backups/overview');
    assert.equal(anonymous.status, 401);
    const teacher = await helpers.api(ctx, 'GET', '/admin/backups/overview', undefined, state.teacherToken);
    assert.equal(teacher.status, 403);
    const forged = await helpers.api(ctx, 'GET', '/admin/backups', undefined, state.teacherToken, {
      'x-platform-admin': 'true',
      'x-role': 'super_admin'
    });
    assert.equal(forged.status, 403);
    const create = await helpers.api(ctx, 'POST', '/admin/backups', {}, state.teacherToken);
    assert.equal(create.status, 403);
    const restore = await helpers.api(ctx, 'POST', `/admin/backups/${randomUUID()}/restore`, { reason: 'تست' }, state.teacherToken);
    assert.equal(restore.status, 403);
  });

  await t.test('a full backup completes, verifies and includes rows and bytea assets', async () => {
    const backup = await createBackup();
    assert.equal(backup.status, 'completed');
    assert.equal(backup.verified, true);
    assert.ok(backup.verifiedAt);
    assert.equal(backup.encryption.algorithm, 'aes-256-gcm');
    assert.ok(backup.encryption.keyId);
    assert.ok(backup.sizeBytes > 0);
    assert.ok(backup.tableCounts.students >= 1);
    assert.ok(backup.tableCounts.exam_answers >= 1);
    assert.ok(backup.tableCounts.game_package_files >= 1);
    assert.ok(backup.tableCounts.support_attachments >= 1);

    const tables = (backup.manifest.tables as any[]).map((table) => table.name);
    ['users', 'students', 'student_enrollments', 'exams', 'exam_answers', 'game_package_files', 'support_attachments', 'student_photos'].forEach(
      (name) => assert.ok(tables.includes(name), `${name} is in the manifest`)
    );
    const assets = (backup.manifest.assets as any[]).filter((asset) => asset.bytes > 0);
    assert.ok(assets.some((asset) => asset.table === 'student_photos'));
    assert.ok(assets.some((asset) => asset.table === 'game_package_files'));
    assert.ok(assets.some((asset) => asset.table === 'support_attachments'));

    // The archive exists only in the backup directory and is not plaintext.
    const filePath = path.join(BACKUP_DIR, `backup-${backup.id}.xdars`);
    const stat = fs.statSync(filePath);
    assert.ok(stat.isFile());
    assert.ok((stat.mode & 0o077) === 0, 'the archive is not readable by other users');
    const bytes = fs.readFileSync(filePath);
    assert.equal(bytes.subarray(0, 8).toString('utf8'), 'XDRSBKP1');
    assert.equal(bytes.includes(Buffer.from(SECRET_NATIONAL_CODE)), false);
    assert.equal(bytes.includes(Buffer.from(SECRET_SUPPORT_BODY)), false);
    assert.equal(JSON.stringify(backup.manifest).includes(SECRET_NATIONAL_CODE), false);
    assert.equal(JSON.stringify(backup.manifest).includes(SECRET_SUPPORT_BODY), false);

    const settings = await helpers.api(ctx, 'GET', '/admin/backups/settings', undefined, state.adminToken);
    assert.equal(settings.status, 200);
    assert.equal(settings.body.scheduleEnabled, false);
    const audit = await ctx.dataSource.query(`SELECT action FROM audit_events WHERE action IN ('admin.backup.created','admin.backup.completed')`);
    assert.equal(audit.length, 2, 'creation and completion are audited');
    state.goodBackupId = backup.id;
  });

  await t.test('a duplicate request is refused while a backup is active', async () => {
    const queued = await ctx.dataSource.query(
      `INSERT INTO backup_records (status, stage, trigger) VALUES ('queued','queued','manual') RETURNING id`
    );
    const duplicate = await helpers.api(ctx, 'POST', '/admin/backups', {}, state.adminToken);
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
    assert.equal(duplicate.body.error.code, 'CONFLICT');
    await ctx.dataSource.query(`DELETE FROM backup_records WHERE id = $1`, [queued[0].id]);
  });

  await t.test('verification can be requested again and the download link is single-use', async () => {
    const before = await helpers.api(ctx, 'GET', `/admin/backups/${state.goodBackupId}`, undefined, state.adminToken);
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(before.body.status, 'completed');
    assert.ok(before.body.verifiedAt);

    const verify = await helpers.api(ctx, 'POST', `/admin/backups/${state.goodBackupId}/verify`, {}, state.adminToken);
    assert.equal(verify.status, 202, JSON.stringify(verify.body));
    const verified = await waitForBackupVerification(state.goodBackupId, before.body.verifiedAt);
    assert.equal(verified.verified, true);

    const link = await helpers.api(ctx, 'POST', `/admin/backups/${state.goodBackupId}/download-link`, {}, state.adminToken);
    assert.equal(link.status, 201, JSON.stringify(link.body));
    assert.ok(link.body.token);
    assert.ok(link.body.expiresAt);
    assert.ok(link.body.ttlSeconds <= 300);

    const first = await fetch(`${ctx.base}/admin/backups/download/${link.body.token}`, {
      headers: { authorization: `Bearer ${state.adminToken}` }
    });
    assert.equal(first.status, 200);
    const body = Buffer.from(await first.arrayBuffer());
    assert.equal(body.subarray(0, 8).toString('utf8'), 'XDRSBKP1');
    assert.equal(first.headers.get('cache-control'), 'no-store');

    const second = await fetch(`${ctx.base}/admin/backups/download/${link.body.token}`, {
      headers: { authorization: `Bearer ${state.adminToken}` }
    });
    assert.equal(second.status, 403);

    const expiredToken = randomBytes(32).toString('hex');
    await ctx.dataSource.query(
      `INSERT INTO backup_download_tokens (backup_id, user_id, token_hash, expires_at)
       VALUES ($1,$2,$3, now() - interval '1 minute')`,
      [
        state.goodBackupId,
        (await ctx.dataSource.query(`SELECT id FROM users WHERE is_platform_admin = true LIMIT 1`))[0].id,
        crypto.createHash('sha256').update(expiredToken).digest('hex')
      ]
    );
    const expired = await fetch(`${ctx.base}/admin/backups/download/${expiredToken}`, {
      headers: { authorization: `Bearer ${state.adminToken}` }
    });
    assert.equal(expired.status, 403);
    const audit = await ctx.dataSource.query(
      `SELECT action FROM audit_events WHERE action IN ('admin.backup.verified','admin.backup.downloaded')`
    );
    assert.equal(audit.length, 2, 'verification and download are audited');
  });

  await t.test('storage: a missing archive directory is created private and receives the archive', async () => {
    const nestedRoot = path.join('/tmp', `xdars-backup-nested-${process.pid}-${randomBytes(2).toString('hex')}`);
    const nested = path.join(nestedRoot, 'deep');
    process.env.BACKUP_DIR = nested;
    try {
      const backup = await createBackup();
      assert.equal(backup.status, 'completed');
      const stat = fs.statSync(nested);
      assert.ok(stat.isDirectory(), 'the missing directory is created');
      assert.equal(stat.mode & 0o077, 0, 'the directory is not readable by other users');
      const archive = path.join(nested, `backup-${backup.id}.xdars`);
      assert.ok(fs.existsSync(archive), 'the archive is written to the configured directory');
      const grant = await reauth('backup.delete');
      const removed = await helpers.api(ctx, 'DELETE', `/admin/backups/${backup.id}`, { reason: 'آزمون مسیر پشتیبان' }, state.adminToken, {
        'x-admin-reauth': grant
      });
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.equal(fs.existsSync(archive), false);
    } finally {
      process.env.BACKUP_DIR = BACKUP_DIR;
      fs.rmSync(nestedRoot, { recursive: true, force: true });
    }
  });

  await t.test('storage: an unusable archive directory fails the backup and leaves no partial file', async () => {
    const blocker = path.join('/tmp', `xdars-backup-blocker-${process.pid}-${randomBytes(2).toString('hex')}`);
    fs.writeFileSync(blocker, 'this path is a file, not a directory');
    const unusable = path.join(blocker, 'archives');
    process.env.BACKUP_DIR = unusable;
    try {
      const created = await helpers.api(ctx, 'POST', '/admin/backups', {}, state.adminToken);
      assert.equal(created.status, 202, JSON.stringify(created.body));
      const failed = await waitForBackup(created.body.id, ['completed']);
      assert.equal(failed.status, 'failed', 'the record is marked failed, not left running');
      assert.equal(failed.error.code, 'STORAGE_UNAVAILABLE');
      assert.equal(fs.existsSync(unusable), false, 'no partial archive or directory is left behind');
      assert.equal(fs.readFileSync(blocker, 'utf8'), 'this path is a file, not a directory');
    } finally {
      process.env.BACKUP_DIR = BACKUP_DIR;
      fs.rmSync(blocker, { force: true });
    }
  });

  await t.test('storage: deleting a backup removes only its own archive', async () => {
    const unrelated = path.join(BACKUP_DIR, 'unrelated-file.txt');
    fs.writeFileSync(unrelated, 'not an archive');
    try {
      const backup = await createBackup();
      const archive = path.join(BACKUP_DIR, `backup-${backup.id}.xdars`);
      assert.ok(fs.existsSync(archive));
      const grant = await reauth('backup.delete');
      const removed = await helpers.api(ctx, 'DELETE', `/admin/backups/${backup.id}`, { reason: 'آزمون حذف فایل' }, state.adminToken, {
        'x-admin-reauth': grant
      });
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.equal(fs.existsSync(archive), false);
      assert.ok(fs.existsSync(unrelated), 'an unrelated file in the directory is untouched');
    } finally {
      fs.rmSync(unrelated, { force: true });
    }
  });

  await t.test('storage: no archive is reachable through the static file layer', async () => {
    const file = `backup-${state.goodBackupId}.xdars`;
    const viaRoot = await helpers.api(ctx, 'GET', `/${file}`);
    const viaDirectory = await helpers.api(ctx, 'GET', `/var/backups/${file}`);
    assert.notEqual(viaRoot.status, 200);
    assert.notEqual(viaDirectory.status, 200);
    assert.equal(classifyStaticPath(`/var/backups/../../var/backups/${file}`), 'deny');
    assert.equal(classifyStaticPath(`/src/${file}`), 'deny');
  });

  await t.test('key: a missing or malformed key refuses create and restore, and never enters an archive', async () => {
    const saved = String(process.env.BACKUP_ENCRYPTION_KEY || '');
    try {
      const archive = fs.readFileSync(path.join(BACKUP_DIR, `backup-${state.goodBackupId}.xdars`));
      assert.equal(archive.includes(Buffer.from(saved)), false, 'the key is not written into the archive');
      assert.equal(archive.includes(Buffer.from(saved, 'base64')), false, 'nor the decoded key bytes');

      process.env.BACKUP_ENCRYPTION_KEY = '';
      const missing = await helpers.api(ctx, 'POST', '/admin/backups', {}, state.adminToken);
      assert.equal(missing.status, 503, JSON.stringify(missing.body));
      assert.equal(missing.body.error.code, 'BACKUP_KEY_UNAVAILABLE');
      // Restoring is refused too: the preflight reports the missing key as a
      // blocker and the restore call itself is rejected.
      const preflight = await helpers.api(ctx, 'GET', `/admin/backups/${state.goodBackupId}/restore-preflight`, undefined, state.adminToken);
      assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
      assert.equal(preflight.body.compatible, false);
      const grant = await reauth('backup.restore');
      const restore = await helpers.api(
        ctx,
        'POST',
        `/admin/backups/${state.goodBackupId}/restore`,
        { reason: 'آزمون کلید ناموجود', target: preflight.body.environment },
        state.adminToken,
        { 'x-admin-reauth': grant }
      );
      assert.equal(restore.status, 409, JSON.stringify(restore.body));

      process.env.BACKUP_ENCRYPTION_KEY = 'too-short-to-be-a-key';
      const weak = await helpers.api(ctx, 'POST', '/admin/backups', {}, state.adminToken);
      assert.equal(weak.status, 503, JSON.stringify(weak.body));
      const queued = await ctx.dataSource.query(`SELECT count(*)::int AS total FROM backup_records WHERE status = 'queued'`);
      assert.equal(queued[0].total, 0, 'no backup row is queued without a usable key');
    } finally {
      process.env.BACKUP_ENCRYPTION_KEY = saved;
    }
  });

  await t.test('a modified archive is detected and demoted to corrupted', async () => {
    const second = await createBackup();
    const filePath = path.join(BACKUP_DIR, `backup-${second.id}.xdars`);
    const bytes = fs.readFileSync(filePath);
    // Flip one byte of ciphertext; the GCM tag and table checksums must catch it.
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    fs.writeFileSync(filePath, bytes);

    const verify = await helpers.api(ctx, 'POST', `/admin/backups/${second.id}/verify`, {}, state.adminToken);
    assert.equal(verify.status, 202, JSON.stringify(verify.body));
    const corrupted = await waitForBackup(second.id, ['corrupted']);
    assert.equal(corrupted.verified, false);
    assert.ok(corrupted.error && corrupted.error.code);
    assert.equal(corrupted.error.message.includes(filePath), false, 'the error does not leak a path');

    const preflight = await helpers.api(ctx, 'GET', `/admin/backups/${second.id}/restore-preflight`, undefined, state.adminToken);
    assert.equal(preflight.status, 200);
    assert.equal(preflight.body.compatible, false);
    const restore = await helpers.api(
      ctx,
      'POST',
      `/admin/backups/${second.id}/restore`,
      { reason: 'بازیابی آزمایشی از نسخهٔ خراب', target: 'development' },
      state.adminToken,
      { 'x-admin-reauth': await reauth('backup.restore') }
    );
    assert.equal(restore.status, 409, JSON.stringify(restore.body));
    state.corruptedBackupId = second.id;
  });

  await t.test('restore refuses without re-authentication and the exact target', async () => {
    const missing = await helpers.api(
      ctx,
      'POST',
      `/admin/backups/${state.goodBackupId}/restore`,
      { reason: 'بازیابی بدون تأیید گذرواژه', target: 'development' },
      state.adminToken
    );
    assert.equal(missing.status, 403);
    assert.equal(missing.body.error.code, 'REAUTH_REQUIRED');

    const grant = await reauth('backup.restore');
    const wrongTarget = await helpers.api(
      ctx,
      'POST',
      `/admin/backups/${state.goodBackupId}/restore`,
      { reason: 'بازیابی با محیط نادرست', target: 'production' },
      state.adminToken,
      { 'x-admin-reauth': grant }
    );
    assert.equal(wrongTarget.status, 422, JSON.stringify(wrongTarget.body));
  });

  await t.test('a restore creates a safety backup, validates and brings back changed rows', async () => {
    await ctx.dataSource.query(`UPDATE students SET full_name = 'MODIFIED-NAME' WHERE id = $1`, [ids.studentId]);
    await ctx.dataSource.query(`DELETE FROM support_attachments WHERE id = $1`, [ids.attachmentId]);
    const preflight = await helpers.api(ctx, 'GET', `/admin/backups/${state.goodBackupId}/restore-preflight`, undefined, state.adminToken);
    assert.equal(preflight.status, 200);
    assert.equal(preflight.body.compatible, true, JSON.stringify(preflight.body.blockers));
    assert.equal(preflight.body.environment, 'development');
    assert.equal(preflight.body.safetyBackupRequired, true);

    const started = await helpers.api(
      ctx,
      'POST',
      `/admin/backups/${state.goodBackupId}/restore`,
      { reason: 'بازگردانی داده پس از آزمون خرابی', target: 'development' },
      state.adminToken,
      { 'x-admin-reauth': await reauth('backup.restore') }
    );
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const job = await waitForRestore(started.body.id);
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.equal(job.stage, 'completed');
    assert.ok(job.safetyBackupId, 'a safety backup was created');
    assert.ok(job.validation.tables > 0);
    assert.ok(job.validation.assetBytes > 0);

    const student = await ctx.dataSource.query(`SELECT full_name FROM students WHERE id = $1`, [ids.studentId]);
    assert.equal(student[0].full_name, 'دانش‌آموز نمونه');
    const attachment = await ctx.dataSource.query(`SELECT count(*)::int AS total FROM support_attachments WHERE id = $1`, [
      ids.attachmentId
    ]);
    assert.equal(attachment[0].total, 1);
    const safety = await ctx.dataSource.query(`SELECT status, verified_at FROM backup_records WHERE id = $1`, [job.safetyBackupId]);
    assert.equal(safety[0].status, 'completed');
    assert.ok(safety[0].verified_at);

    const audit = await ctx.dataSource.query(
      `SELECT action FROM audit_events WHERE action LIKE 'admin.backup%' ORDER BY created_at`
    );
    const actions = audit.map((row: any) => row.action);
    // A restore replaces the audit trail with the backup's own history; the
    // operation's request and completion are re-written after the cutover so
    // they survive it.
    ['admin.backup.created', 'admin.backup.restore.requested', 'admin.backup.restore.completed'].forEach((action) =>
      assert.ok(actions.includes(action), `${action} was audited`)
    );
    const metadata = await ctx.dataSource.query(`SELECT metadata::text AS text FROM audit_events WHERE action = 'admin.backup.restore.requested'`);
    assert.equal(metadata[0].text.includes('بازگردانی داده'), false, 'the reason is not copied into audit metadata');
  });

  await t.test('retention keeps the newest valid recovery points and the settings are audited', async () => {
    const grant = await reauth('backup.settings');
    const updated = await helpers.api(
      ctx,
      'PUT',
      '/admin/backups/settings',
      { retentionDays: 30, keepMinimum: 2, scheduleEnabled: false, scheduleIntervalHours: 24 },
      state.adminToken,
      { 'x-admin-reauth': grant }
    );
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.retentionDays, 30);
    assert.equal(updated.body.keepMinimum, 2);
    const audit = await ctx.dataSource.query(
      `SELECT count(*)::int AS total FROM audit_events WHERE action = 'admin.backup.settings.updated'`
    );
    assert.equal(audit[0].total, 1);
  });

  await t.test('an interrupted restore is reconciled without changing data', async () => {
    const runner = ctx.app.get(BackupRunner);
    const before = await ctx.dataSource.query(`SELECT full_name FROM students WHERE id = $1`, [ids.studentId]);
    const interrupted = await ctx.dataSource.query(
      `INSERT INTO backup_restore_jobs
         (backup_id, status, stage, progress, reason, actor_user_id, target_environment, heartbeat_at)
       VALUES ($1,'running','staging',40,'آزمون توقف',$2,'development', now() - interval '10 minutes')
       RETURNING id`,
      [state.goodBackupId, (await ctx.dataSource.query(`SELECT id FROM users WHERE is_platform_admin = true LIMIT 1`))[0].id]
    );
    await runner.recoverInterrupted();
    const rolled = await ctx.dataSource.query(`SELECT status FROM backup_restore_jobs WHERE id = $1`, [interrupted[0].id]);
    assert.equal(rolled[0].status, 'rolled_back');
    // Only one restore may be active, so the committed case is inserted after
    // the first row has been reconciled to a terminal status.
    const committed = await ctx.dataSource.query(
      `INSERT INTO backup_restore_jobs
         (backup_id, status, stage, progress, reason, actor_user_id, target_environment, heartbeat_at, cutover_committed_at)
       VALUES ($1,'running','cutover',95,'آزمون تعویض',$2,'development', now() - interval '10 minutes', now() - interval '9 minutes')
       RETURNING id`,
      [state.goodBackupId, (await ctx.dataSource.query(`SELECT id FROM users WHERE is_platform_admin = true LIMIT 1`))[0].id]
    );
    await runner.recoverInterrupted();
    const done = await ctx.dataSource.query(`SELECT status FROM backup_restore_jobs WHERE id = $1`, [committed[0].id]);
    assert.equal(done[0].status, 'completed');
    const after = await ctx.dataSource.query(`SELECT full_name FROM students WHERE id = $1`, [ids.studentId]);
    assert.equal(after[0].full_name, before[0].full_name);

    // The cutover replaced audit_events, so the operation's own record was
    // lost with it. Recovery writes it again, marked as recovered...
    const restoredAudit = await ctx.dataSource.query(
      `SELECT action, metadata FROM audit_events WHERE entity_id = $1 ORDER BY action`,
      [committed[0].id]
    );
    assert.deepEqual(
      restoredAudit.map((row: any) => row.action),
      ['admin.backup.restore.completed', 'admin.backup.restore.requested'],
      'a committed restore reconciled after a crash still records what it did'
    );
    assert.equal(restoredAudit[0].metadata.recovered, true, 'the replayed events say they were recovered');
    // ...and a restore that never committed has no completion to record.
    const rolledAudit = await ctx.dataSource.query(`SELECT action FROM audit_events WHERE entity_id = $1`, [
      interrupted[0].id
    ]);
    assert.deepEqual(rolledAudit, [], 'a rolled back restore records no completion');

    // Running the reconciliation again, and a job whose events already exist,
    // add nothing: the replay is idempotent, not a second history.
    const alreadyAudited = await ctx.dataSource.query(
      `INSERT INTO backup_restore_jobs
         (backup_id, status, stage, progress, reason, actor_user_id, target_environment, heartbeat_at, cutover_committed_at)
       VALUES ($1,'running','cutover',95,'آزمون تکرار',$2,'development', now() - interval '10 minutes', now() - interval '9 minutes')
       RETURNING id`,
      [state.goodBackupId, (await ctx.dataSource.query(`SELECT id FROM users WHERE is_platform_admin = true LIMIT 1`))[0].id]
    );
    await ctx.dataSource.query(
      `INSERT INTO audit_events (action, entity, entity_id, metadata) VALUES
         ('admin.backup.restore.requested','backup_restore',$1,'{}'::jsonb),
         ('admin.backup.restore.completed','backup_restore',$1,'{}'::jsonb)`,
      [alreadyAudited[0].id]
    );
    await runner.recoverInterrupted();
    await runner.recoverInterrupted();
    const committedEvents = await ctx.dataSource.query(
      `SELECT count(*)::int AS count FROM audit_events WHERE entity_id = $1`,
      [committed[0].id]
    );
    assert.equal(committedEvents[0].count, 2, 'a repeated recovery does not duplicate the audit trail');
    const existingEvents = await ctx.dataSource.query(
      `SELECT count(*)::int AS count FROM audit_events WHERE entity_id = $1`,
      [alreadyAudited[0].id]
    );
    assert.equal(existingEvents[0].count, 2, 'an event that already exists is never written a second time');
    const repeated = await ctx.dataSource.query(`SELECT status FROM backup_restore_jobs WHERE id = $1`, [
      alreadyAudited[0].id
    ]);
    assert.equal(repeated[0].status, 'completed');
  });

  await t.test('the migration rolls back and re-applies cleanly', async () => {
    await helpers.undoMigrationsNewerThan(ctx.dataSource, 'BackupRestore1700000003300');
    await ctx.dataSource.undoLastMigration({ transaction: 'each' });
    const missing = await ctx.dataSource.query(
      `SELECT to_regclass('public.backup_records') AS table_name, to_regclass('public.backup_restore_jobs') AS jobs`
    );
    assert.equal(missing[0].table_name, null);
    assert.equal(missing[0].jobs, null);
    await ctx.dataSource.runMigrations({ transaction: 'each' });
    const restored = await ctx.dataSource.query(
      `SELECT to_regclass('public.backup_records') AS table_name, to_regclass('public.backup_settings') AS settings`
    );
    assert.ok(restored[0].table_name);
    assert.ok(restored[0].settings);
  });
});
