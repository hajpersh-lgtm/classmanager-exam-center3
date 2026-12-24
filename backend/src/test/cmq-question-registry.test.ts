import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import {
  effectiveClassification,
  signRegistryRow,
  verifyRegistrySignature,
  classificationFromPayload
} from '../modules/questions/cmq-question-registry';
import { cmqExamVerdict } from '../modules/exams/exam-question-policy';

/**
 * The CMQ question registry — the server's own record of what a question is.
 *
 * Before this table existed, "is this question CMQ?" was answered by looking for
 * a `payload.cmq` key. That is fail-open: the payload is editable JSON, so
 * removing one key turned a source-grounded question into an ordinary one and
 * walked it into a publishable exam. Every test here attacks that rule.
 *
 * The suite runs against real PostgreSQL through the real HTTP API, and the
 * assertions read what the database actually stored.
 */

process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-registry-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-registry-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://user@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_registry_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

const PACKAGE_HASH = 'c'.repeat(64);

function cmqQuestion(overrides: Record<string, any> = {}) {
  return {
    type: 'mcq',
    text: 'نیروی وارد بر جسم برابر است با',
    grade: 'ششم',
    subject: 'ریاضی',
    chapter: 'فصل اول',
    topic: 'نیرو',
    difficulty: 'آسان',
    points: 2,
    options: ['جرم × شتاب', 'جرم ÷ شتاب', 'شتاب ÷ جرم'],
    correct: 0,
    cmq: {
      packageHash: PACKAGE_HASH,
      sourceFile: 'registry-source.pdf',
      questionId: 'q-1',
      originalType: 'single_choice',
      page: 3,
      provenance: 'explicit',
      confidence: { overall: 0.9 }
    },
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// Unit rules. These need no database and pin the decision itself.
// ---------------------------------------------------------------------------

test('a payload alone can never establish that a question is ordinary', () => {
  // The one fact an attacker removes is the marker. Absence of it is not proof.
  assert.equal(classificationFromPayload({ text: 'سؤال' }), 'legacy_unclassified');
  assert.equal(classificationFromPayload({ text: 'سؤال', cmq: null }), 'cmq');
  assert.equal(classificationFromPayload({ text: 'سؤال', cmq: 'forged' }), 'cmq');
  assert.equal(classificationFromPayload({ text: 'سؤال', cmq: 7 }), 'cmq');
  assert.equal(classificationFromPayload({ text: 'سؤال', cmq: [] }), 'cmq');
  // No row at all: unclassified, never ordinary.
  assert.equal(effectiveClassification(null, { text: 'سؤال' }, 'ws'), 'legacy_unclassified');
  assert.equal(effectiveClassification(undefined, { text: 'سؤال', cmq: null }, 'ws'), 'cmq');
});

test('a registry row is believed only when its signature verifies', () => {
  const row = {
    questionId: randomUUID(),
    workspaceId: randomUUID(),
    classification: 'ordinary' as const,
    classificationSource: 'server_create' as const,
    sourceDocumentId: null,
    sourceDocumentHash: null,
    contentFingerprint: null,
    reviewStatus: 'approved',
    schemaVersion: 1
  };
  const signature = signRegistryRow(row);
  assert.ok(signature, 'a signing key is configured for the test suite');
  assert.equal(verifyRegistrySignature({ ...row, signature }), true);

  // A hand-written row with no signature proves nothing.
  assert.equal(verifyRegistrySignature({ ...row, signature: null }), false);
  // Every field the signature covers is bound: editing any of them voids it.
  for (const tampered of [
    { ...row, classification: 'cmq' },
    { ...row, workspaceId: randomUUID() },
    { ...row, questionId: randomUUID() },
    { ...row, classificationSource: 'teacher_classification' as const },
    { ...row, reviewStatus: 'needs_review' },
    { ...row, schemaVersion: 2 },
    { ...row, contentFingerprint: 'd'.repeat(64) }
  ]) {
    assert.equal(
      verifyRegistrySignature({ ...tampered, signature }),
      false,
      `a signature must not survive a change to ${JSON.stringify(tampered)}`
    );
  }
  // A signature lifted from another row authorizes nothing here.
  const other = { ...row, questionId: randomUUID() };
  assert.equal(verifyRegistrySignature({ ...other, signature }), false);
});

test('an unsigned row can not claim ordinary, and a signed ordinary row contradicts a CMQ marker', () => {
  const workspaceId = randomUUID();
  const questionId = randomUUID();
  const base = {
    questionId,
    workspaceId,
    classificationSource: 'server_create' as const,
    sourceDocumentId: null,
    sourceDocumentHash: null,
    contentFingerprint: null,
    reviewStatus: 'approved',
    schemaVersion: 1
  };
  // Unsigned "ordinary" is ignored: the payload fallback answers instead.
  assert.equal(
    effectiveClassification({ ...base, classification: 'ordinary', signature: null }, { text: 'x' }, workspaceId),
    'legacy_unclassified'
  );
  // A signed ordinary row whose payload still claims CMQ resolves against the row.
  const signature = signRegistryRow({ ...base, classification: 'ordinary' })!;
  assert.equal(
    effectiveClassification({ ...base, classification: 'ordinary', signature }, { text: 'x', cmq: {} }, workspaceId),
    'cmq'
  );
  // A row from another workspace is not this workspace's answer.
  assert.equal(
    effectiveClassification(
      { ...base, classification: 'ordinary', signature },
      { text: 'x' },
      randomUUID()
    ),
    'legacy_unclassified'
  );
  // A tombstoned row authorizes nothing.
  assert.equal(
    effectiveClassification(
      { ...base, classification: 'ordinary', signature, lifecycle: 'tombstoned' },
      { text: 'x' },
      workspaceId
    ),
    'legacy_unclassified'
  );
});

test('the exam gate refuses a CMQ row whose marker was removed, and an unclassified row', () => {
  const id = randomUUID();
  // A CMQ row with no provable approval is `needs_approval`: the gate asks for
  // the teacher's signed approval, never for a source-document verdict.
  assert.equal(cmqExamVerdict({ text: 'x' }, null, id, 'cmq'), 'needs_approval');
  assert.equal(cmqExamVerdict({ text: 'x' }, null, id, 'legacy_unclassified'), 'unclassified');
  assert.equal(cmqExamVerdict({ text: 'x' }, null, id, 'ordinary'), 'not_cmq');
  // A caller with no registry answer is never allowed to call it ordinary.
  assert.equal(cmqExamVerdict({ text: 'x' }, null, id), 'unclassified');
});

// ---------------------------------------------------------------------------
// Real API + real PostgreSQL.
// ---------------------------------------------------------------------------

test('CMQ registry — a question keeps its identity when its payload does not', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ registry test database (${error?.code || error?.message})`);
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
    const email = helpers.uniqueEmail('cmqreg');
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

  async function registryRow(workspaceId: string, questionId: string) {
    const rows = await ctx.dataSource.query(
      'SELECT classification, classification_source, signature, lifecycle FROM cmq_question_registry WHERE workspace_id = $1 AND question_id = $2',
      [workspaceId, questionId]
    );
    return rows[0] || null;
  }

  async function createExam(actor: { token: string; workspaceId: string }, questionIds: string[], title: string) {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/exams`,
      // The publish gate requires the whole exam to add up to exactly 20 points.
      { title, questions: questionIds.map((questionId) => ({ questionId, points: 20 })) },
      actor.token
    );
  }

  /** Imports one question through the real CMQ review → approval → import flow. */
  async function importCmq(actor: { token: string; workspaceId: string; userId: string }, question: any) {
    const [document] = await ctx.dataSource.query(
      `INSERT INTO cmq_source_documents
         (workspace_id, uploaded_by, file_name, file_hash, byte_size, page_count, extraction_status, pages)
       VALUES ($1, $2, 'registry-source.pdf', $3, 2048, 6, 'complete', $4::jsonb)
       RETURNING id`,
      [
        actor.workspaceId,
        actor.userId,
        randomBytes(32).toString('hex'),
        JSON.stringify(
          Array.from({ length: 6 }, (_, index) => ({
            page: index + 1,
            // The server re-reads this document to prove the question, so every
            // part of the question has to be in the page it cites.
            text:
              index + 1 === Number(question.cmq.page)
                ? [question.text, ...(question.options || [])].join(' ')
                : ''
          }))
        )
      ]
    );
    const opened = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceDocumentId: document.id },
      actor.token
    );
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const reviewId = opened.body.review.id as string;
    const approved = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/approvals`,
      { draftKey: 'q-1', question, position: 0 },
      actor.token
    );
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions/import`,
      { reviewId, questions: [{ draftKey: 'q-1', question }] },
      actor.token
    );
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    return imported.body.questions[0].id as string;
  }

  const owner = await teacher('Registry Owner');

  // 1. An ordinary question created through the API is registered ordinary, and
  //    the ordinary path keeps working end to end (regression guard).
  await t.test('an ordinary question is registered as ordinary and can be published in an exam', async () => {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      {
        type: 'mcq',
        text: 'پایتخت ایران کدام شهر است؟',
        grade: 'ششم',
        subject: 'مطالعات',
        options: ['تهران', 'شیراز', 'تبریز'],
        correct: 0,
        points: 1
      },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const row = await registryRow(owner.workspaceId, created.body.id);
    assert.ok(row, 'creating a question writes its registry row');
    assert.equal(row.classification, 'ordinary');
    assert.equal(row.classification_source, 'server_create');
    assert.ok(row.signature, 'the registry row is signed by the server');

    const exam = await createExam(owner, [created.body.id], 'آزمون عادی');
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
  });

  // 2. The core attack: strip the marker from an imported CMQ question.
  let cmqId = '';
  await t.test('an imported CMQ question is registered cmq', async () => {
    cmqId = await importCmq(owner, cmqQuestion());
    const row = await registryRow(owner.workspaceId, cmqId);
    assert.ok(row, 'the import writes a registry row');
    assert.equal(row.classification, 'cmq');
    assert.equal(row.classification_source, 'import');
    assert.ok(row.signature);
  });

  await t.test('removing the whole cmq block does not turn the question into an ordinary one', async () => {
    // Exactly what an edit body, a hand-written payload or a stripped backup
    // does: the key is gone and nothing in the payload claims CMQ any more.
    await ctx.dataSource.query("UPDATE questions SET payload = payload - 'cmq' WHERE id = $1", [cmqId]);
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [cmqId]);
    assert.equal(Object.prototype.hasOwnProperty.call(stored[0].payload, 'cmq'), false, 'the marker is gone');

    const row = await registryRow(owner.workspaceId, cmqId);
    assert.equal(row.classification, 'cmq', 'the registry still says what the question is');

    const exam = await createExam(owner, [cmqId], 'آزمون بدون نشانگر');
    assert.equal(exam.status, 422, 'a CMQ question without its grounding block is refused at attach');
    assert.match(String(exam.body.error?.message || ''), /تأیید معلم/, 'the refusal asks for the teacher’s signed approval');
  });

  await t.test('replacing the marker with null, a string, a number or an array still fails closed', async () => {
    for (const marker of ['null', "'forged'", '7', "'[]'::jsonb", 'false']) {
      await ctx.dataSource.query(`UPDATE questions SET payload = payload || jsonb_build_object('cmq', ${marker}) WHERE id = $1`, [
        cmqId
      ]);
      const exam = await createExam(owner, [cmqId], 'آزمون نشانگر جعلی');
      assert.equal(exam.status, 422, `marker ${marker} must not become an ordinary question`);
    }
  });

  await t.test('the registry row can not be deleted or downgraded through the database either', async () => {
    await assert.rejects(
      () => ctx.dataSource.query('DELETE FROM cmq_question_registry WHERE question_id = $1', [cmqId]),
      /can not be deleted/,
      'an untombstoned registry row refuses deletion'
    );
    await assert.rejects(
      () =>
        ctx.dataSource.query(
          "UPDATE cmq_question_registry SET classification = 'ordinary' WHERE question_id = $1",
          [cmqId]
        ),
      /can not be reclassified/,
      'a cmq classification refuses a downgrade'
    );
    const row = await registryRow(owner.workspaceId, cmqId);
    assert.equal(row.classification, 'cmq');
    assert.equal(row.lifecycle, 'active');
  });

  await t.test('deleting the question leaves its classification behind as a tombstone', async () => {
    const spare = await importCmq(
      owner,
      cmqQuestion({ text: 'سؤال پشتیبان برای حذف', cmq: { ...cmqQuestion().cmq, questionId: 'q-delete', page: 4 } })
    );
    await ctx.dataSource.query('DELETE FROM questions WHERE id = $1', [spare]);
    const row = await registryRow(owner.workspaceId, spare);
    assert.ok(row, 'the registry row survives the question');
    assert.equal(row.lifecycle, 'tombstoned');
  });

  // 3. An unsigned legacy backup must not manufacture publishable questions.
  await t.test('a backup with no cmq block restores as unclassified, not ordinary', async () => {
    const backupOwner = await teacher('Registry Backup');
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${backupOwner.workspaceId}/questions`,
      {
        type: 'mcq',
        text: 'کدام گزینه درست است؟',
        grade: 'ششم',
        subject: 'مطالعات',
        options: ['الف', 'ب', 'ج'],
        correct: 0,
        points: 1
      },
      backupOwner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const backup = await helpers.api(ctx, 'GET', `/workspaces/${backupOwner.workspaceId}/export`, undefined, backupOwner.token);
    assert.equal(backup.status, 200, JSON.stringify(backup.body));
    assert.equal(backup.body.questions.length, 1);
    assert.equal(
      Object.prototype.hasOwnProperty.call(backup.body.questions[0].payload, 'cmq'),
      false,
      'the exported question carries no cmq marker'
    );
    // The signed format is covered by cmq-backup-v3.test.ts. This case is the
    // *unsigned* file a teacher may still hold: version 2, no manifest, so the
    // file itself proves nothing about its questions.
    const unsigned = JSON.parse(JSON.stringify(backup.body));
    unsigned.version = 2;
    delete unsigned.manifest;

    // The clean-restore case: the source question is deleted after the backup
    // was taken, so its id is free on this server. The restore must write the
    // question under the id the file carries — that is the identity the file's
    // provenance and approval are signed over. (Its registry row in the source
    // workspace stays behind as a tombstone, which is the audit trail.)
    await ctx.dataSource.query('DELETE FROM questions WHERE id = $1', [backup.body.questions[0].id]);

    const receiver = await teacher('Registry Receiver');
    const restored = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/import`,
      { confirm: true, backup: unsigned },
      receiver.token
    );
    assert.equal(restored.status, 201, JSON.stringify(restored.body));
    assert.equal(restored.body.imported.questions, 1, 'a free id restores the question under its own id');
    assert.equal(restored.body.imported.manifestVerified, false, 'the file carries no signature to verify');

    const restoredId = String(backup.body.questions[0].id);
    // Importing the same file again is idempotent: nothing is inserted and the
    // registry entry the first import wrote is not rewritten.
    const again = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/import`,
      { confirm: true, backup: unsigned },
      receiver.token
    );
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.imported.questions, 0, 'a re-import of the same file inserts nothing');
    const row = await registryRow(receiver.workspaceId, restoredId);
    assert.ok(row, 'the restore writes a registry row');
    assert.equal(
      row.classification,
      'legacy_unclassified',
      'an unsigned backup can not prove a question is ordinary'
    );

    // It may sit in a draft — the teacher can keep working — but it can not be
    // published until the classification is a recorded decision.
    const exam = await createExam(receiver, [restoredId], 'آزمون بازیابی‌شده');
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    const refused = await helpers.api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, receiver.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /طبقه‌بندی/);

    // The managed resolution: one explicit, audited decision.
    const classified = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/questions/classify-legacy`,
      { questionIds: [restoredId] },
      receiver.token
    );
    assert.equal(classified.status, 201, JSON.stringify(classified.body));
    assert.equal(classified.body.classified, 1);
    const after = await registryRow(receiver.workspaceId, restoredId);
    assert.equal(after.classification, 'ordinary');
    assert.equal(after.classification_source, 'teacher_classification');
    assert.ok(after.signature);

    const published = await helpers.api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, receiver.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
  });

  await t.test('a question id owned by another workspace is re-keyed, never stolen and never dropped', async () => {
    // A question id is the server-wide primary key, so a backup restored into a
    // second workspace of the same installation carries an id that is still in
    // use. Silently dropping the row (the old `orIgnore()` behaviour) reported a
    // successful restore that wrote none of its questions. The restore now
    // writes the row under a fresh id, leaves the source workspace's row
    // untouched, and gives the copy its own registry record; the cross-workspace
    // remap rules are proven in cmq-restore-remap.test.ts.
    const source = await teacher('Registry Collision Source');
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${source.workspaceId}/questions`,
      {
        type: 'mcq',
        text: 'سؤال فضای کاری مبدأ',
        grade: 'ششم',
        subject: 'مطالعات',
        options: ['الف', 'ب', 'ج'],
        correct: 0,
        points: 1
      },
      source.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const backup = await helpers.api(ctx, 'GET', `/workspaces/${source.workspaceId}/export`, undefined, source.token);
    assert.equal(backup.status, 200, JSON.stringify(backup.body));

    const target = await teacher('Registry Collision Target');
    const restored = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${target.workspaceId}/import`,
      { confirm: true, backup: backup.body },
      target.token
    );
    assert.equal(restored.status, 201, JSON.stringify(restored.body));
    assert.equal(restored.body.imported.questions, 1, 'the restore writes the question instead of dropping it');

    const targetQuestions = await ctx.dataSource.query('SELECT id FROM questions WHERE workspace_id = $1', [
      target.workspaceId
    ]);
    assert.equal(targetQuestions.length, 1, 'the target workspace holds exactly one row');
    assert.notEqual(targetQuestions[0].id, created.body.id, 'the restored row takes a fresh id');
    // The source workspace still owns its row under its own id: a restore never
    // moves or rewrites another workspace's question.
    const sourceQuestion = await ctx.dataSource.query('SELECT workspace_id FROM questions WHERE id = $1', [
      created.body.id
    ]);
    assert.equal(sourceQuestion[0].workspace_id, source.workspaceId);

    const restoredRow = await registryRow(target.workspaceId, targetQuestions[0].id);
    assert.ok(restoredRow, 'the restored row has its own registry record');
    assert.ok(restoredRow.signature, 'the record is signed for its new identity');
    assert.equal(
      await registryRow(target.workspaceId, created.body.id),
      null,
      'no registry record is written under the other workspace’s id'
    );
  });

  await t.test('classifying a CMQ question as ordinary is refused', async () => {
    const refused = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/classify-legacy`,
      { questionIds: [cmqId] },
      owner.token
    );
    assert.equal(refused.status, 201, JSON.stringify(refused.body));
    assert.equal(refused.body.classified, 0, 'nothing was reclassified');
    assert.equal(refused.body.skipped[0].reason, 'cmq');
    const row = await registryRow(owner.workspaceId, cmqId);
    assert.equal(row.classification, 'cmq', 'the CMQ row is untouched');
  });

  await t.test('a copy of a CMQ question stays CMQ even when its block is stripped first', async () => {
    await ctx.dataSource.query("UPDATE questions SET payload = payload - 'cmq' WHERE id = $1", [cmqId]);
    const copied = await helpers.api(ctx, 'POST', `/questions/${cmqId}/duplicate`, {}, owner.token);
    assert.equal(copied.status, 201, JSON.stringify(copied.body));
    const row = await registryRow(owner.workspaceId, copied.body.id);
    assert.ok(row, 'the copy is registered');
    assert.equal(row.classification, 'cmq', 'a copy can not launder a CMQ question into an ordinary one');
    assert.equal(row.classification_source, 'copy');

    const exam = await createExam(owner, [copied.body.id], 'آزمون کپی');
    assert.equal(exam.status, 422, 'the copy keeps the gate too');
  });
});
