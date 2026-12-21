import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { registerQuestion } from '../modules/questions/cmq-question-registry';

/**
 * The signed workspace backup — format version 3.
 *
 * A version 1/2 backup is a JSON file a teacher can edit before uploading it,
 * and its questions carried no evidence of their own. Version 3 adds a manifest
 * signed with a key that never leaves the server, covering the origin workspace,
 * every section and, per question, its payload digest and registry record.
 *
 * These tests attack the file the way a workspace manager could: remove the
 * marker, edit the payload, change an id, re-label the workspace, delete the
 * manifest or one of its entries, or forge a signature. Every one must be
 * refused before anything is written, and the untouched file must restore with
 * the classification the server recorded at export time.
 */

process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-backup-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-backup-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://user@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_backup_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

const clone = (value: unknown) => JSON.parse(JSON.stringify(value));

test('a workspace backup is signed, and every edit to it is refused before a write', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the backup manifest test database (${error?.code || error?.message})`);
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  async function teacher(label: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('cmqbkp');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: label,
      email,
      password,
      workspaceName: label + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

  async function createQuestion(actor: { token: string; workspaceId: string }, text: string) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions`,
      { type: 'mcq', text, grade: 'ششم', subject: 'مطالعات', options: ['الف', 'ب', 'ج'], correct: 0, points: 1 },
      actor.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return String(created.body.id);
  }

  const importInto = (actor: { token: string; workspaceId: string }, backup: any) =>
    helpers.api(ctx, 'POST', `/workspaces/${actor.workspaceId}/import`, { confirm: true, backup }, actor.token);

  const registryRow = async (workspaceId: string, questionId: string) => {
    const rows = await ctx.dataSource.query(
      'SELECT classification, classification_source, review_status, signature FROM cmq_question_registry WHERE workspace_id = $1 AND question_id = $2',
      [workspaceId, questionId]
    );
    return rows[0] || null;
  };

  // --- the export carries a manifest -------------------------------------
  const owner = await teacher('Backup Manifest Owner');
  const ordinaryId = await createQuestion(owner, 'پایتخت ایران کدام شهر است؟');
  // A question the registry holds as CMQ, carrying the marker a CMQ question
  // has. Registering it directly is the state the CMQ import path produces;
  // this suite is about the file, not that path.
  await ctx.dataSource.query(
    `UPDATE questions
        SET payload = payload || jsonb_build_object('cmq', jsonb_build_object(
              'packageHash', repeat('c', 64), 'sourceFile', 'manifest-source.pdf',
              'questionId', 'q-1', 'page', 3, 'provenance', 'explicit'))
      WHERE id = $1`,
    [ordinaryId]
  );
  await registerQuestion(ctx.dataSource.manager, {
    questionId: ordinaryId,
    workspaceId: owner.workspaceId,
    classification: 'cmq',
    classificationSource: 'import',
    reviewStatus: 'needs_review'
  });

  const exported = await helpers.api(ctx, 'GET', `/workspaces/${owner.workspaceId}/export`, undefined, owner.token);
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  const backup = exported.body;
  assert.equal(backup.version, 3, 'a signed export uses format version 3');
  assert.ok(backup.manifest, 'the export carries a manifest');
  assert.equal(backup.manifest.format, 'cmec-backup-manifest');
  assert.equal(backup.manifest.workspaceId, owner.workspaceId, 'the manifest names the origin workspace');
  assert.equal(backup.manifest.questions.length, 1);
  assert.equal(backup.manifest.questions[0].id, ordinaryId);
  assert.equal(backup.manifest.questions[0].registry.classification, 'cmq');
  assert.ok(backup.manifest.questions[0].registry.signature, 'the registry record travels with its own signature');
  assert.match(String(backup.manifest.signature), /^[a-f0-9]{64}$/i);

  // The id has to be free on this server for the clean restore to be possible.
  await ctx.dataSource.query('DELETE FROM questions WHERE id = $1', [ordinaryId]);

  const receiver = await teacher('Backup Manifest Receiver');
  const questionCount = async (workspaceId: string) => {
    const rows = await ctx.dataSource.query('SELECT count(*)::int AS n FROM questions WHERE workspace_id = $1', [workspaceId]);
    return rows[0].n;
  };

  // --- every edit is refused --------------------------------------------
  const tampered: Array<{ label: string; mutate: (file: any) => void; pattern: RegExp }> = [
    {
      label: 'the manifest is deleted',
      mutate: (file) => {
        delete file.manifest;
      },
      pattern: /Manifest/
    },
    {
      label: 'the manifest signature is forged',
      mutate: (file) => {
        file.manifest.signature = 'f'.repeat(64);
      },
      pattern: /امضا/
    },
    {
      label: 'the workspace is re-labelled',
      mutate: (file) => {
        file.workspace.id = receiver.workspaceId;
      },
      pattern: /فضای کاری/
    },
    {
      label: 'the CMQ marker is stripped from the payload',
      mutate: (file) => {
        delete file.questions[0].payload.cmq;
      },
      pattern: /دست‌کاری|یکسان نیست/
    },
    {
      label: 'the question text is edited',
      mutate: (file) => {
        file.questions[0].payload.text = 'متن جعلی';
      },
      pattern: /دست‌کاری|یکسان نیست/
    },
    {
      label: 'the question id is changed',
      mutate: (file) => {
        file.questions[0].id = '00000000-0000-4000-8000-0000000000ff';
      },
      pattern: /سؤال|دست‌کاری/
    },
    {
      label: 'a question is removed from the file',
      mutate: (file) => {
        file.questions = [];
      },
      pattern: /بخش|سؤال|دست‌کاری/
    },
    {
      label: 'a manifest question entry is removed',
      mutate: (file) => {
        file.manifest.questions = [];
      },
      pattern: /سؤال|Manifest/
    }
  ];

  for (const attack of tampered) {
    const file = clone(backup);
    attack.mutate(file);
    const refused = await importInto(receiver, file);
    assert.equal(refused.status, 422, `${attack.label}: ${JSON.stringify(refused.body)}`);
    assert.match(String(refused.body.error?.message || ''), attack.pattern, attack.label);
    assert.equal(await questionCount(receiver.workspaceId), 0, `${attack.label}: nothing was written`);
    assert.equal(
      (await registryRow(receiver.workspaceId, ordinaryId)),
      null,
      `${attack.label}: no registry row was written`
    );
  }

  // --- the untouched file restores, with the signed classification ------
  const restored = await importInto(receiver, clone(backup));
  assert.equal(restored.status, 201, JSON.stringify(restored.body));
  assert.equal(restored.body.imported.questions, 1);
  assert.equal(restored.body.imported.manifestVerified, true, 'the summary says the manifest verified');
  const row = await registryRow(receiver.workspaceId, ordinaryId);
  assert.ok(row, 'the restore writes a registry row');
  assert.equal(row.classification, 'cmq', 'the signed classification survives the round trip');
  assert.equal(row.classification_source, 'restore');
  assert.equal(
    row.review_status,
    'needs_review',
    'the source document does not travel, so a restored CMQ question is never verified'
  );
  assert.ok(row.signature, 'the restored row is signed by this server');

  // It may sit in a draft but can not reach a publishable exam until a teacher
  // re-approves its source on this server.
  const exam = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${receiver.workspaceId}/exams`,
    { title: 'آزمون بازیابی امضاشده', questions: [{ questionId: ordinaryId, points: 1 }] },
    receiver.token
  );
  assert.equal(exam.status, 422, 'a restored CMQ question can not join an exam without a fresh source check');

  // Re-importing the same signed file is still idempotent.
  const again = await importInto(receiver, clone(backup));
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.imported.questions, 0);
});
