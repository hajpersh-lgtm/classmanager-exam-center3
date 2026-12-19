import test from 'node:test';
import assert from 'node:assert/strict';
import crypto, { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { config } from '../config';
import { BackupRunner } from '../modules/backup/backup-runner.service';
import { MIGRATIONS } from '../database/migrations';
import {
  abandonedStagingSchemas,
  applicationSchemaVersion,
  dropStagingSchema,
  executeForwardRestore,
  planForwardRestore,
  registeredMigrations,
  stagingSchemaName
} from '../modules/backup/backup-restore-forward';
import { exportSnapshot } from '../modules/backup/backup.snapshot';
import { readJsonLines } from '../modules/backup/backup.crypto';
import {
  backupFile,
  buildHistoricalDatabase,
  copyUsers,
  createDatabase,
  registerBackup,
  rewriteArchive,
  withDatabase
} from './backup-history.fixtures';

/**
 * Historical backup restore (Phase 2, P1-1).
 *
 * A backup taken before a later migration used to be refused outright, because
 * the restore centre demanded an exact schema-version match — one shipped
 * migration turned every existing recovery point into a dead file.
 *
 * Proven here, against real PostgreSQL and real archives:
 *
 *  - a genuine backup built at schema 33 (before `CmqImportApproval`) and one
 *    at schema 32 (before the backup tables themselves existed) are restored by
 *    replaying this repository's own migrations in an isolated staging schema,
 *    validating the result and promoting it inside one transaction;
 *  - the live schema version does not move, the restored data is the backup's
 *    data, and no staging schema survives;
 *  - a backup from a newer schema, from an unknown schema boundary, from a
 *    truncated archive, from data that breaks tenant boundaries, or one whose
 *    promotion violates a live constraint is refused, and the active database
 *    is left exactly as it was;
 *  - a forward migration that fails rolls back and leaves no staging schema;
 *  - abandoned staging schemas are swept, and nothing outside the module's own
 *    namespace is ever dropped.
 */

const BASE_URL = process.env.DATABASE_URL_TEST || process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:55432/cmec_test';
const DB_NAME = `cmec_hist_${process.pid}_${randomBytes(3).toString('hex')}_test`;
const BACKUP_DIR = path.join('/tmp', `xdars-hist-backup-${process.pid}-${randomBytes(2).toString('hex')}`);
const BOOTSTRAP_SECRET = 'historical-restore-bootstrap-secret-2026-very-long';
const ADMIN_PASSWORD = 'HistoricalRestore123!';

process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'historical-restore-hmac-key-2026-abcdef';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'historical-restore-enc-key-2026-abcdef';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;
process.env.BACKUP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.BACKUP_DIR = BACKUP_DIR;
process.env.BACKUP_SCHEDULER = '0';

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ------------------------------------------------------------------ unit plans

const REGISTERED_STEPS = registeredMigrations(MIGRATIONS as unknown as any[]);
const MIGRATIONS_AFTER_3300 = REGISTERED_STEPS.filter((step) => step.timestamp > 1700000003300).map((step) => step.name);
const MIGRATIONS_AFTER_3200 = REGISTERED_STEPS.filter((step) => step.timestamp > 1700000003200).map((step) => step.name);

test('the restore plan accepts older schemas and refuses newer or unknown ones', () => {
  const current = applicationSchemaVersion();
  assert.equal(current, REGISTERED_STEPS[REGISTERED_STEPS.length - 1].timestamp, 'the registry ends at the latest migration');

  const same = planForwardRestore(current, current);
  assert.equal(same.supported, true);
  assert.equal(same.mode, 'current');
  assert.equal(same.steps.length, 0);

  const forward = planForwardRestore(1700000003300, current);
  assert.equal(forward.supported, true);
  assert.equal(forward.mode, 'forward');
  assert.deepEqual(
    forward.steps.map((step) => step.name),
    MIGRATIONS_AFTER_3300
  );

  const deeper = planForwardRestore(1700000003200, current);
  assert.equal(deeper.mode, 'forward');
  assert.equal(deeper.steps.length, MIGRATIONS_AFTER_3200.length, 'all later migrations are planned');

  const ahead = planForwardRestore(current + 100, current);
  assert.equal(ahead.supported, false);
  assert.equal(ahead.code, 'SCHEMA_AHEAD');
  assert.match(ahead.message, /قدیمی‌تر/);

  const unknown = planForwardRestore(1234, current);
  assert.equal(unknown.supported, false);
  assert.equal(unknown.code, 'UNKNOWN_SCHEMA_VERSION');

  const stale = planForwardRestore(1700000003300, 1700000003300);
  assert.equal(stale.supported, false);
  assert.equal(stale.code, 'SCHEMA_NOT_CURRENT');

  const zero = planForwardRestore(0, current);
  assert.equal(zero.supported, false);
  assert.equal(zero.code, 'INVALID_SCHEMA_VERSION');
});

test('a staging schema name is bounded to this module own namespace', async () => {
  const name = stagingSchemaName(randomUUID());
  assert.match(name, /^cmec_restore_[0-9a-f]{12}$/);
  assert.throws(() => stagingSchemaName('not-a-uuid'));
  // Nothing outside the namespace is ever dropped.
  assert.equal(await dropStagingSchema({ query: async () => undefined }, 'public'), false);
  assert.equal(await dropStagingSchema({ query: async () => undefined }, 'cmec_restore_XYZ'), false);
});

test('a multi-byte character split across decryption chunks is not corrupted', async () => {
  // The decrypted stream arrives in arbitrary chunks. Splitting a two-byte
  // Persian character across two of them used to replace it with two U+FFFD
  // characters, which changed the row, failed its table checksum and would have
  // been restored as mojibake.
  const row = { type: 'row', table: 'students', row: { full_name: 'دانش‌آموز آزمون' } };
  const bytes = Buffer.from(JSON.stringify(row) + '\n', 'utf8');
  const at = bytes.indexOf(Buffer.from('دانش‌آموز', 'utf8'));
  assert.ok(at > 0, 'the fixture contains the Persian word');
  const cut = at + 1;
  const chunks = (async function* () {
    yield bytes.subarray(0, cut);
    yield bytes.subarray(cut);
  })();

  const parsed: any[] = [];
  for await (const line of readJsonLines(chunks, crypto.createHash('sha256'))) parsed.push(line);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].row.full_name, 'دانش‌آموز آزمون');
  assert.equal(parsed[0].row.full_name.includes('\uFFFD'), false);
});

// -------------------------------------------------------------- end to end

test('historical backups restore by replaying forward migrations', async (t) => {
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

  const state: { adminToken: string; adminUserId: string } = { adminToken: '', adminUserId: '' };
  const live = { workspaceId: randomUUID(), classId: randomUUID(), studentId: randomUUID() };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر بازیابی', email: helpers.uniqueEmail('history-admin'), password: 'BootstrapSecret12345!' },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    state.adminUserId = created.body.user.id;
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: 'BootstrapSecret12345!'
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: 'BootstrapSecret12345!', newPassword: ADMIN_PASSWORD },
      login.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const fresh = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: ADMIN_PASSWORD
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    state.adminToken = fresh.body.accessToken;
  }

  async function seedLive() {
    await ctx.dataSource.query(
      `INSERT INTO workspaces (id, name, slug, owner_user_id) VALUES ($1,'کارگاه فعال','live-workspace',$2)`,
      [live.workspaceId, state.adminUserId]
    );
    await ctx.dataSource.query(
      `INSERT INTO classes (id, workspace_id, name, subject, grade) VALUES ($1,$2,'کلاس فعال','ریاضی','ششم')`,
      [live.classId, live.workspaceId]
    );
    await ctx.dataSource.query(
      `INSERT INTO students (id, workspace_id, class_id, code, full_name) VALUES ($1,$2,$3,'L001','LIVE-STUDENT')`,
      [live.studentId, live.workspaceId, live.classId]
    );
  }

  async function reauth(scope: string) {
    const grant = await helpers.api(ctx, 'POST', '/admin/reauth', { password: ADMIN_PASSWORD, scope }, state.adminToken);
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    return grant.body.token as string;
  }

  async function waitForRestore(id: string, timeoutMs = 180_000) {
    const started = Date.now();
    for (;;) {
      const response = await helpers.api(ctx, 'GET', `/admin/backups/restores/${id}`, undefined, state.adminToken);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      if (['completed', 'failed', 'rolled_back'].includes(response.body.status)) return response.body;
      if (Date.now() - started > timeoutMs) throw new Error(`restore ${id} stayed ${response.body.status}`);
      await sleep(250);
    }
  }

  async function startRestore(backupId: string, reason: string) {
    const preflight = await helpers.api(
      ctx,
      'GET',
      `/admin/backups/${backupId}/restore-preflight`,
      undefined,
      state.adminToken
    );
    assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
    const grant = await reauth('backup.restore');
    const started = await helpers.api(
      ctx,
      'POST',
      `/admin/backups/${backupId}/restore`,
      { reason, target: preflight.body.environment },
      state.adminToken,
      { 'x-admin-reauth': grant }
    );
    return { preflight: preflight.body, started };
  }

  /**
   * A genuine backup of a database built at `version`: the real migrations run
   * up to that version, the data is written there, and the product's own
   * exporter produces the archive.
   */
  async function buildHistorical(version: number, options: { tenantMismatch?: boolean } = {}) {
    const name = `cmec_hist_v${version}_${randomBytes(3).toString('hex')}_test`;
    if (!(await createDatabase(admin, name))) throw new Error('cannot create a disposable database');
    const url = withDatabase(BASE_URL, name);
    const historical = await buildHistoricalDatabase(url, version);
    const ids = {
      workspaceA: randomUUID(),
      workspaceB: randomUUID(),
      classA: randomUUID(),
      classB: randomUUID(),
      student: randomUUID(),
      question: randomUUID(),
      exam: randomUUID()
    };
    try {
      await copyUsers(ctx.dataSource, historical);
      await historical.query(
        `INSERT INTO workspaces (id, name, slug, owner_user_id) VALUES ($1,'کارگاه تاریخی','historical-workspace',$2)`,
        [ids.workspaceA, state.adminUserId]
      );
      await historical.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1,'کارگاه دوم','historical-second')`, [
        ids.workspaceB
      ]);
      await historical.query(
        `INSERT INTO classes (id, workspace_id, name, subject, grade) VALUES ($1,$2,'کلاس تاریخی','ریاضی','ششم')`,
        [ids.classA, ids.workspaceA]
      );
      await historical.query(`INSERT INTO classes (id, workspace_id, name) VALUES ($1,$2,'کلاس دوم')`, [
        ids.classB,
        ids.workspaceB
      ]);
      // The tenant-boundary fixture: this student sits in another workspace's class.
      const classId = options.tenantMismatch ? ids.classB : ids.classA;
      await historical.query(
        `INSERT INTO students (id, workspace_id, class_id, code, full_name) VALUES ($1,$2,$3,'H001','HISTORICAL-STUDENT')`,
        [ids.student, ids.workspaceA, classId]
      );
      await historical.query(
        `INSERT INTO questions (id, workspace_id, type, payload, created_by) VALUES ($1,$2,'mcq','{"text":"سوال تاریخی"}'::jsonb,$3)`,
        [ids.question, ids.workspaceA, state.adminUserId]
      );
      await historical.query(
        `INSERT INTO exams (id, workspace_id, title, status, created_by) VALUES ($1,$2,'آزمون تاریخی','draft',$3)`,
        [ids.exam, ids.workspaceA, state.adminUserId]
      );

      const backupId = randomUUID();
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
      const filePath = path.join(BACKUP_DIR, backupFile(backupId));
      const result = await exportSnapshot(historical, {
        backupId,
        appVersion: config.version,
        filePath,
        key: config.backupEncryptionKey!
      });
      assert.equal(Number(result.manifest.schemaVersion), version, 'the fixture really is that old schema');
      await registerBackup(ctx.dataSource, {
        id: backupId,
        fileName: backupFile(backupId),
        manifest: result.manifest,
        fileChecksum: result.fileChecksum,
        plaintextChecksum: result.plaintextChecksum,
        sizeBytes: result.fileSize,
        appVersion: config.version,
        createdBy: state.adminUserId
      });
      return { backupId, filePath, manifest: result.manifest, result };
    } finally {
      await historical.destroy();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  }

  async function stagingSchemas(): Promise<string[]> {
    const rows = await ctx.dataSource.query(
      `SELECT nspname FROM pg_namespace WHERE nspname ~ '^cmec_restore_[0-9a-f]{12}$'`
    );
    return (rows as any[]).map((row) => String(row.nspname));
  }

  async function liveStudentName(): Promise<string | null> {
    const rows = await ctx.dataSource.query(`SELECT full_name FROM students ORDER BY created_at LIMIT 1`);
    return rows.length ? String(rows[0].full_name) : null;
  }

  await t.test('bootstrap and live data', async () => {
    await bootstrapAdmin();
    await seedLive();
    assert.equal(await liveStudentName(), 'LIVE-STUDENT');
  });

  await t.test('a backup from a newer schema is refused and nothing changes', async () => {
    const fixture = await buildHistorical(1700000003300);
    // Rewrite the archive's schema metadata to a version this release has never
    // seen, exactly as a backup taken by a later release would carry.
    const tamperedId = randomUUID();
    const tamperedPath = path.join(BACKUP_DIR, backupFile(tamperedId));
    const future = 9999999999999;
    const rewritten = await rewriteArchive(
      fixture.filePath,
      tamperedPath,
      config.backupEncryptionKey!,
      fixture.backupId,
      tamperedId,
      (lines) =>
        lines.map((text) => {
          const line = JSON.parse(text);
          if (line.type === 'header') return JSON.stringify({ ...line, schemaVersion: future });
          if (line.type === 'footer') return JSON.stringify({ ...line, manifest: { ...line.manifest, schemaVersion: future } });
          return text;
        })
    );
    await registerBackup(ctx.dataSource, {
      id: tamperedId,
      fileName: backupFile(tamperedId),
      manifest: fixture.manifest,
      fileChecksum: rewritten.fileChecksum,
      plaintextChecksum: rewritten.plaintextChecksum,
      sizeBytes: rewritten.bytes,
      appVersion: config.version,
      schemaVersion: future,
      createdBy: state.adminUserId
    });

    const { preflight, started } = await startRestore(tamperedId, 'آزمون پشتیبان جدیدتر از برنامه');
    assert.equal(preflight.compatible, false);
    assert.equal(preflight.planCode, 'SCHEMA_AHEAD');
    assert.ok(preflight.blockers.join(' ').includes('قدیمی‌تر'));
    assert.equal(started.status, 409, JSON.stringify(started.body));
    assert.equal(await liveStudentName(), 'LIVE-STUDENT');
  });

  await t.test('a backup from an unknown schema boundary is refused', async () => {
    const fixture = await buildHistorical(1700000003300);
    const unknownId = randomUUID();
    const unknownPath = path.join(BACKUP_DIR, backupFile(unknownId));
    const boundary = 1700000001234;
    const rewritten = await rewriteArchive(
      fixture.filePath,
      unknownPath,
      config.backupEncryptionKey!,
      fixture.backupId,
      unknownId,
      (lines) =>
        lines.map((text) => {
          const line = JSON.parse(text);
          if (line.type === 'header') return JSON.stringify({ ...line, schemaVersion: boundary });
          if (line.type === 'footer') return JSON.stringify({ ...line, manifest: { ...line.manifest, schemaVersion: boundary } });
          return text;
        })
    );
    await registerBackup(ctx.dataSource, {
      id: unknownId,
      fileName: backupFile(unknownId),
      manifest: fixture.manifest,
      fileChecksum: rewritten.fileChecksum,
      plaintextChecksum: rewritten.plaintextChecksum,
      sizeBytes: rewritten.bytes,
      appVersion: config.version,
      schemaVersion: boundary,
      createdBy: state.adminUserId
    });
    const { preflight, started } = await startRestore(unknownId, 'آزمون نسخهٔ شِمای ناشناخته');
    assert.equal(preflight.compatible, false);
    assert.equal(preflight.planCode, 'UNKNOWN_SCHEMA_VERSION');
    assert.equal(started.status, 409, JSON.stringify(started.body));
    assert.equal(await liveStudentName(), 'LIVE-STUDENT');
  });

  await t.test('a truncated archive fails the restore and leaves the database untouched', async () => {
    const fixture = await buildHistorical(1700000003300);
    const truncatedId = randomUUID();
    const truncatedPath = path.join(BACKUP_DIR, backupFile(truncatedId));
    const bytes = fs.readFileSync(fixture.filePath);
    fs.writeFileSync(truncatedPath, bytes.subarray(0, bytes.length - 24));
    const truncatedChecksum = crypto.createHash('sha256').update(fs.readFileSync(truncatedPath)).digest('hex');
    await registerBackup(ctx.dataSource, {
      id: truncatedId,
      fileName: backupFile(truncatedId),
      manifest: fixture.manifest,
      fileChecksum: truncatedChecksum,
      plaintextChecksum: fixture.result.plaintextChecksum,
      sizeBytes: bytes.length - 24,
      appVersion: config.version,
      createdBy: state.adminUserId
    });

    const { started } = await startRestore(truncatedId, 'آزمون فایل ناقص پشتیبان');
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const job = await waitForRestore(started.body.id);
    assert.equal(job.status, 'failed', JSON.stringify(job));
    assert.ok(job.error && job.error.code, 'the failure carries a stable code');
    assert.equal(await liveStudentName(), 'LIVE-STUDENT', 'the active database was not replaced');
    assert.deepEqual(await stagingSchemas(), []);
  });

  await t.test('a promotion that violates a live constraint rolls back and keeps the data', async () => {
    const fixture = await buildHistorical(1700000003300);
    await ctx.dataSource.query(
      `ALTER TABLE students ADD CONSTRAINT students_history_probe CHECK (full_name <> 'HISTORICAL-STUDENT')`
    );
    try {
      const { preflight, started } = await startRestore(fixture.backupId, 'آزمون شکست تعویض نهایی');
      assert.equal(preflight.compatible, true, JSON.stringify(preflight.blockers));
      assert.equal(preflight.restoreMode, 'forward');
      assert.equal(started.status, 202, JSON.stringify(started.body));
      const job = await waitForRestore(started.body.id);
      assert.equal(job.status, 'rolled_back', JSON.stringify(job));
      assert.equal(await liveStudentName(), 'LIVE-STUDENT', 'the previous rows are still there');
      assert.deepEqual(await stagingSchemas(), [], 'the staging schema was removed after the rollback');
    } finally {
      await ctx.dataSource.query(`ALTER TABLE students DROP CONSTRAINT students_history_probe`);
    }
  });

  await t.test('a backup from before CmqImportApproval restores by forward migration', async () => {
    const fixture = await buildHistorical(1700000003300);
    const { preflight, started } = await startRestore(fixture.backupId, 'بازگردانی پشتیبان پیش از مهاجرت تأیید واردات');
    assert.equal(preflight.compatible, true, JSON.stringify(preflight.blockers));
    assert.equal(preflight.restoreMode, 'forward');
    assert.deepEqual(preflight.forwardMigrations, MIGRATIONS_AFTER_3300);
    assert.equal(preflight.backupSchemaVersion, 1700000003300);
    assert.equal(started.status, 202, JSON.stringify(started.body));

    const job = await waitForRestore(started.body.id);
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.equal(job.validation.restoreMode, 'forward');
    assert.equal(Number(job.validation.fromSchema), 1700000003300);
    assert.equal(Number(job.validation.toSchema), applicationSchemaVersion());
    assert.deepEqual(job.validation.forwardMigrations, MIGRATIONS_AFTER_3300);
    assert.ok(job.safetyBackupId, 'a verified safety backup was taken first');

    // The restored rows are the backup's rows.
    assert.equal(await liveStudentName(), 'HISTORICAL-STUDENT');
    const liveWorkspaces = await ctx.dataSource.query(`SELECT slug FROM workspaces ORDER BY slug`);
    assert.deepEqual(
      (liveWorkspaces as any[]).map((row) => row.slug),
      ['historical-second', 'historical-workspace']
    );
    const liveStudents = await ctx.dataSource.query(`SELECT count(*)::int AS total FROM students WHERE full_name = 'LIVE-STUDENT'`);
    assert.equal(liveStudents[0].total, 0, 'the rows that were not in the backup are gone');

    // The forward migration really ran: its tables exist and are usable.
    const cmq = await ctx.dataSource.query(
      `SELECT to_regclass('public.cmq_import_approvals') AS approvals, to_regclass('public.cmq_import_reviews') AS reviews`
    );
    assert.ok(cmq[0].approvals && cmq[0].reviews, 'the migration created its tables');

    // The live schema version did not move: the restore migrated the data, not the database.
    const [version] = await ctx.dataSource.query(`SELECT max(timestamp)::bigint AS value FROM migrations`);
    assert.equal(Number(version.value), applicationSchemaVersion());

    assert.deepEqual(await stagingSchemas(), [], 'no staging schema is left behind');

    const audit = await ctx.dataSource.query(
      `SELECT action FROM audit_events WHERE action LIKE 'admin.backup.restore.%' ORDER BY action`
    );
    const actions = (audit as any[]).map((row) => row.action);
    assert.ok(actions.includes('admin.backup.restore.requested'));
    assert.ok(actions.includes('admin.backup.restore.completed'));
  });

  await t.test('a backup from before the backup tables existed also restores', async () => {
    const fixture = await buildHistorical(1700000003200);
    const { preflight, started } = await startRestore(fixture.backupId, 'بازگردانی پشتیبان پیش از ایجاد مرکز پشتیبان');
    assert.equal(preflight.compatible, true, JSON.stringify(preflight.blockers));
    assert.deepEqual(preflight.forwardMigrations, MIGRATIONS_AFTER_3200);
    const job = await waitForRestore(started.body.id);
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.equal(await liveStudentName(), 'HISTORICAL-STUDENT');
    // The backup history itself was not replaced by the older archive.
    const records = await ctx.dataSource.query(`SELECT count(*)::int AS total FROM backup_records WHERE deleted_at IS NULL`);
    assert.ok(records[0].total >= 2, 'the backup history survived the restore');
    assert.deepEqual(await stagingSchemas(), []);
  });

  await t.test('a backup whose data breaks tenant boundaries is refused', async () => {
    const fixture = await buildHistorical(1700000003300, { tenantMismatch: true });
    const { preflight, started } = await startRestore(fixture.backupId, 'آزمون پشتیبان با داده بین‌کارگاهی');
    // The archive itself is valid; the refusal happens after the staged load,
    // inside the cutover transaction, so it is a rollback, not a plain failure.
    assert.equal(preflight.compatible, true, JSON.stringify(preflight.blockers));
    const job = await waitForRestore(started.body.id);
    assert.equal(job.status, 'rolled_back', JSON.stringify(job));
    assert.equal(job.error.code, 'TENANT_MISMATCH');
    assert.equal(await liveStudentName(), 'HISTORICAL-STUDENT', 'the previous restore is still the active data');
    assert.deepEqual(await stagingSchemas(), []);
  });

  await t.test('an archive carrying an unexpected table is refused', async () => {
    const fixture = await buildHistorical(1700000003300);
    const ghostId = randomUUID();
    const ghostPath = path.join(BACKUP_DIR, backupFile(ghostId));
    const ghostRow = { id: randomUUID(), note: 'not part of this schema' };
    const ghostChecksum = crypto
      .createHash('sha256')
      .update(JSON.stringify(ghostRow))
      .update('\n')
      .digest('hex');
    const ghostTable = { name: 'ghost_restore_probe', rows: 1, checksum: ghostChecksum };
    const rewritten = await rewriteArchive(
      fixture.filePath,
      ghostPath,
      config.backupEncryptionKey!,
      fixture.backupId,
      ghostId,
      (lines) => {
        const out: string[] = [];
        for (const text of lines) {
          const line = JSON.parse(text);
          if (line.type === 'header') {
            out.push(JSON.stringify({ ...line, tableOrder: [...line.tableOrder, ghostTable.name] }));
            continue;
          }
          if (line.type === 'footer') {
            out.push(JSON.stringify({ type: 'row', table: ghostTable.name, row: ghostRow }));
            out.push(JSON.stringify({ type: 'table-end', table: ghostTable.name, rows: 1, checksum: ghostChecksum }));
            out.push(
              JSON.stringify({
                ...line,
                manifest: { ...line.manifest, tables: [...line.manifest.tables, ghostTable] }
              })
            );
            continue;
          }
          out.push(text);
        }
        return out;
      }
    );
    await registerBackup(ctx.dataSource, {
      id: ghostId,
      fileName: backupFile(ghostId),
      manifest: { ...fixture.manifest, tables: [...fixture.manifest.tables, ghostTable] } as any,
      fileChecksum: rewritten.fileChecksum,
      plaintextChecksum: rewritten.plaintextChecksum,
      sizeBytes: rewritten.bytes,
      appVersion: config.version,
      createdBy: state.adminUserId
    });

    const { preflight, started } = await startRestore(ghostId, 'آزمون پشتیبان با جدول ناشناخته');
    assert.equal(preflight.compatible, true, JSON.stringify(preflight.blockers));
    const job = await waitForRestore(started.body.id);
    assert.equal(job.status, 'rolled_back', JSON.stringify(job));
    assert.equal(job.error.code, 'INCOMPATIBLE');
    assert.equal(await liveStudentName(), 'HISTORICAL-STUDENT');
    assert.deepEqual(await stagingSchemas(), []);
  });

  await t.test('a current-schema backup takes the same-version path', async () => {
    const created = await helpers.api(ctx, 'POST', '/admin/backups', {}, state.adminToken);
    assert.equal(created.status, 202, JSON.stringify(created.body));
    let record;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const response = await helpers.api(ctx, 'GET', `/admin/backups/${created.body.id}`, undefined, state.adminToken);
      if (['completed', 'failed', 'corrupted'].includes(response.body.status)) {
        record = response.body;
        break;
      }
      await sleep(200);
    }
    assert.ok(record, 'the backup finished');
    assert.equal(record.status, 'completed', JSON.stringify(record.error));

    const { preflight, started } = await startRestore(record.id, 'بازگردانی پشتیبان هم‌نسخه');
    assert.equal(preflight.compatible, true, JSON.stringify(preflight.blockers));
    assert.equal(preflight.restoreMode, 'current');
    assert.deepEqual(preflight.forwardMigrations, []);
    const job = await waitForRestore(started.body.id);
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.equal(job.validation.restoreMode, 'current');
    assert.equal(await liveStudentName(), 'HISTORICAL-STUDENT');
  });

  await t.test('a forward migration that fails rolls back and drops its staging schema', async () => {
    const fixture = await buildHistorical(1700000003300);
    const before = await liveStudentName();
    const schema = stagingSchemaName(randomUUID());
    const queryRunner = ctx.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const plan = {
        supported: true as const,
        mode: 'forward' as const,
        code: 'FORWARD',
        message: '',
        from: 1700000003300,
        to: 1700000003400,
        steps: [
          {
            name: 'BrokenForward1700000003400',
            timestamp: 1700000003400,
            migration: class {
              async up() {
                throw new Error('injected migration failure');
              }
            }
          }
        ]
      };
      await assert.rejects(
        () =>
          executeForwardRestore(queryRunner, {
            schema,
            filePath: fixture.filePath,
            key: config.backupEncryptionKey!,
            backupId: fixture.backupId,
            manifest: fixture.manifest,
            plan
          }),
        /forward migration BrokenForward1700000003400 failed/
      );
      await queryRunner.rollbackTransaction();
    } finally {
      await queryRunner.release();
    }
    assert.equal(await liveStudentName(), before, 'the active data was not touched');
    assert.deepEqual(await stagingSchemas(), [], 'the rolled-back schema left nothing behind');
  });

  await t.test('abandoned staging schemas are swept and a live one is kept', async () => {
    const abandoned = stagingSchemaName(randomUUID());
    const active = stagingSchemaName(randomUUID());
    const activeSuffix = active.replace('cmec_restore_', '');
    // The job id whose first twelve hex digits name that schema.
    const activeId = `${activeSuffix.slice(0, 8)}-${activeSuffix.slice(8, 12)}-4000-8000-000000000000`;
    await ctx.dataSource.query(`CREATE SCHEMA ${abandoned}`);
    await ctx.dataSource.query(`CREATE SCHEMA ${active}`);
    await ctx.dataSource.query(
      `INSERT INTO backup_restore_jobs (id, backup_id, status, stage, progress, reason, target_environment)
       VALUES ($1, (SELECT id FROM backup_records ORDER BY created_at LIMIT 1), 'queued', 'queued', 0, 'آزمون تمیزکاری', 'development')`,
      [activeId]
    );
    try {
      const listed = await abandonedStagingSchemas(ctx.dataSource);
      assert.ok(listed.includes(abandoned), 'the schema with no live job is listed');
      assert.equal(listed.includes(active), false, 'the schema of an active restore is not listed');

      const runner = ctx.app.get(BackupRunner);
      await runner.recoverInterrupted();
      const remaining = await stagingSchemas();
      assert.equal(remaining.includes(abandoned), false, 'the runner swept the abandoned schema');
    } finally {
      await ctx.dataSource.query(`DELETE FROM backup_restore_jobs WHERE id = $1`, [activeId]);
      await ctx.dataSource.query(`DROP SCHEMA IF EXISTS ${active} CASCADE`);
      await ctx.dataSource.query(`DROP SCHEMA IF EXISTS ${abandoned} CASCADE`);
    }
  });
});
