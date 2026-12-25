import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { verifyRegistrySignature } from '../modules/questions/cmq-question-registry';

/**
 * Restoring a workspace backup into a second workspace — the question-id remap.
 *
 * A question id is the database's primary key for the whole server, so a backup
 * of one workspace restored into another of the same installation carries ids
 * that are still in use. The restore can neither drop those rows (the old
 * `orIgnore()` behaviour reported success while writing none of the questions)
 * nor move the other workspace's rows: it writes the incoming question under a
 * fresh id and moves every reference in the same file onto it.
 *
 * The remap is the moment a CMQ question could be laundered, so it is the
 * moment this suite attacks. A re-keyed row is a *different* row on this server,
 * which means:
 *
 *   - the source workspace's row and every student record stay exactly as they
 *     were — a restore never moves another workspace's data;
 *   - the registry record the manifest carried was signed for the old workspace
 *     and the old id, so it proves nothing about the new row. The new row gets
 *     its own record, `cmq` when the signed file said so, but always
 *     `needs_review`: nobody has checked this copy against a document in *this*
 *     workspace;
 *   - the teacher's approval and the confirmation were signed for the old row
 *     too, so they are dropped rather than carried across, and the copy can not
 *     reach a publishable exam until it is grounded and approved again;
 *   - the manifest itself is consumed only after it verified in full, and a
 *     failure anywhere in the remap rolls the whole restore back.
 *
 * The suite runs against real PostgreSQL through the real HTTP API, and every
 * assertion reads what the database actually stored.
 */

process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-remap-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-remap-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_remap_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

const PACKAGE_HASH = 'c'.repeat(64);

/** The CMQ draft this suite imports through the real review → approval flow. */
function cmqQuestion() {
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
      sourceFile: 'remap-source.pdf',
      questionId: 'q-1',
      originalType: 'single_choice',
      page: 3,
      provenance: 'explicit',
      confidence: { overall: 0.9 }
    }
  };
}

const clone = (value: unknown) => JSON.parse(JSON.stringify(value));

/**
 * The id the restore derives for a row whose source id is taken: a mirror of
 * `restoredId` in the data controller, kept here so a test can name the exact
 * row a restore will write — and occupy it — before the restore runs.
 */
function derivedId(workspaceId: string, sourceId: string): string {
  const hex = createHash('sha256')
    .update(`cmec-restore:${workspaceId}:${sourceId}`)
    .digest('hex')
    .slice(0, 32)
    .split('');
  hex[12] = '8';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

test('a CMQ question restored into another workspace is re-keyed and re-proven, never laundered', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the restore-remap test database (${error?.code || error?.message})`);
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  const api = helpers.api;

  async function teacher(label: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('cmqremap');
    const password = 'Secret12345';
    const registered = await api(ctx, 'POST', '/auth/teacher/register', {
      name: label,
      email,
      password,
      workspaceName: label + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

  /** The registry record as the server stores it, for one workspace and id. */
  async function registryRow(workspaceId: string, questionId: string) {
    const rows = await ctx.dataSource.query(
      `SELECT question_id AS "questionId", workspace_id AS "workspaceId", classification,
              classification_source AS "classificationSource", source_document_id AS "sourceDocumentId",
              source_document_hash AS "sourceDocumentHash", content_fingerprint AS "contentFingerprint",
              review_status AS "reviewStatus", schema_version AS "schemaVersion", signature, lifecycle
         FROM cmq_question_registry WHERE workspace_id = $1 AND question_id = $2`,
      [workspaceId, questionId]
    );
    return rows[0] || null;
  }

  /**
   * Imports one question through the real CMQ review → approval → import flow,
   * so the fixture carries the source evidence and the approval signature a
   * genuine CMQ question has. The document the evidence names is written
   * directly, because this suite is about the restore, not the upload path.
   */
  async function importCmq(actor: { token: string; workspaceId: string; userId: string }, question: any) {
    const [document] = await ctx.dataSource.query(
      `INSERT INTO cmq_source_documents
         (workspace_id, uploaded_by, file_name, file_hash, byte_size, page_count, extraction_status, pages)
       VALUES ($1, $2, 'remap-source.pdf', $3, 2048, 6, 'complete', $4::jsonb)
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
    const opened = await api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceDocumentId: document.id },
      actor.token
    );
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const approved = await api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${opened.body.review.id}/approvals`,
      { draftKey: 'q-1', question, position: 0 },
      actor.token
    );
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions/import`,
      { reviewId: opened.body.review.id, questions: [{ draftKey: 'q-1', question }] },
      actor.token
    );
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    return { questionId: imported.body.questions[0].id as string, documentId: document.id as string };
  }

  const importInto = (actor: { token: string; workspaceId: string }, backup: any) =>
    api(ctx, 'POST', `/workspaces/${actor.workspaceId}/import`, { confirm: true, backup }, actor.token);

  // ------------------------------------------------------------- the fixture

  // The source workspace: a CMQ question grounded in its own document, a
  // published exam built from it, and a student who answered it. Everything is
  // created through the public API, so the backup carries what a real one does.
  const owner = await teacher('Remap Owner');
  const { questionId: sourceQuestionId, documentId: sourceDocumentId } = await importCmq(owner, cmqQuestion());

  const ownerClass = await api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/classes`,
    { name: 'Remap Owner class' },
    owner.token
  );
  assert.equal(ownerClass.status, 201, JSON.stringify(ownerClass.body));
  const nationalCode = helpers.uniqueNationalCode();
  const studentPassword = 'Student123';
  const student = await api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/students`,
    { fullName: 'Remap Owner student', classId: ownerClass.body.id, nationalCode, password: studentPassword },
    owner.token
  );
  assert.equal(student.status, 201, JSON.stringify(student.body));
  const studentLogin = await api(ctx, 'POST', '/auth/student/login', { nationalCode, password: studentPassword });
  assert.equal(studentLogin.status, 201, JSON.stringify(studentLogin.body));
  const studentToken = studentLogin.body.accessToken as string;

  const exam = await api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/exams`,
    // A publishable exam totals exactly 20 points.
    { title: 'آزمون منبع CMQ', durationMinutes: 30, questions: [{ questionId: sourceQuestionId, points: 20 }] },
    owner.token
  );
  assert.equal(exam.status, 201, JSON.stringify(exam.body));
  assert.equal((await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, owner.token)).status, 201);
  const assignment = await api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/assignments`,
    { examId: exam.body.id, classId: ownerClass.body.id },
    owner.token
  );
  assert.equal(assignment.status, 201, JSON.stringify(assignment.body));
  const started = await api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, studentToken);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const attemptId = started.body.attempt.id as string;
  const answered = await api(
    ctx,
    'PUT',
    `/student/attempts/${attemptId}/answers/${sourceQuestionId}`,
    { answer: 0 },
    studentToken
  );
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  const submitted = await api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, studentToken);
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  // Finalizing publishes the score, which is the row a restore has to carry
  // without changing the student's grade.
  const finalized = await api(ctx, 'POST', `/submissions/${attemptId}/finalize`, {}, owner.token);
  assert.equal(finalized.status, 201, JSON.stringify(finalized.body));
  const released = await api(ctx, 'POST', `/submissions/${attemptId}/release`, {}, owner.token);
  assert.equal(released.status, 201, JSON.stringify(released.body));

  const ownerRegistry = await registryRow(owner.workspaceId, sourceQuestionId);
  assert.ok(ownerRegistry, 'the source question has a registry record');
  assert.equal(ownerRegistry.classification, 'cmq');
  assert.ok(ownerRegistry.signature, 'the source record is signed');

  const exported = await api(ctx, 'GET', `/workspaces/${owner.workspaceId}/export`, undefined, owner.token);
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  const backup = exported.body;
  assert.equal(backup.version, 3, 'a signed export uses format version 3');
  assert.ok(backup.manifest, 'the export carries a signed manifest');
  const ownerPayload = clone(backup.questions.find((row: any) => row.id === sourceQuestionId).payload);
  const ownerApproval = ownerPayload?.cmq?.sourceEvidence?.approval;
  assert.ok(ownerApproval, 'the exported question carries its approval');
  assert.ok(ownerApproval.signature, 'the approval is signed for the source row');

  // ------------------------------------------------- the restore into a second workspace

  const receiver = await teacher('Remap Receiver');
  const restored = await importInto(receiver, backup);

  await t.test('the restore succeeds and writes the question under a fresh id', async () => {
    assert.equal(restored.status, 201, JSON.stringify(restored.body));
    assert.equal(restored.body.imported.manifestVerified, true, 'the signed manifest verified before the write');
    assert.equal(restored.body.imported.questions, 1, 'the question was written, not dropped');

    const rows = await ctx.dataSource.query('SELECT id FROM questions WHERE workspace_id = $1', [
      receiver.workspaceId
    ]);
    assert.equal(rows.length, 1, 'the receiver holds exactly one question');
    assert.notEqual(rows[0].id, sourceQuestionId, 'the row took a fresh id instead of the source workspace’s');
  });

  const targetQuestionId = (
    await ctx.dataSource.query('SELECT id FROM questions WHERE workspace_id = $1', [receiver.workspaceId])
  )[0].id as string;
  // The exam and the attempt are re-keyed the same way, because their ids are
  // the same server-wide primary keys. They are read from this workspace rather
  // than by the file's ids, which is the whole point of the remap.
  const [targetExam] = await ctx.dataSource.query(
    'SELECT id, status, published_snapshot, published_at FROM exams WHERE workspace_id = $1',
    [receiver.workspaceId]
  );
  const [targetAttempt] = await ctx.dataSource.query(
    'SELECT id, snapshot FROM exam_attempts WHERE workspace_id = $1',
    [receiver.workspaceId]
  );

  await t.test('the content and the source block survive the remap', async () => {
    const [row] = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [targetQuestionId]);
    assert.equal(row.payload.text, ownerPayload.text);
    assert.deepEqual(row.payload.options, ownerPayload.options);
    assert.equal(row.payload.correct, ownerPayload.correct);
    const evidence = row.payload.cmq?.sourceEvidence;
    assert.ok(evidence, 'the source block is kept');
    assert.equal(evidence.fileHash, ownerPayload.cmq.sourceEvidence.fileHash, 'the source hash still names the file');
    assert.equal(row.payload.cmq.page, ownerPayload.cmq.page, 'the cited page is kept');
    assert.equal(row.payload.cmq.questionId, ownerPayload.cmq.questionId);
  });

  await t.test('the approval and the confirmation of the old identity are not carried over', async () => {
    const [row] = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [targetQuestionId]);
    assert.equal(
      row.payload.cmq.sourceEvidence.approval,
      null,
      'an approval signed for the old row proves nothing about the new one'
    );
    assert.equal(
      restored.body.imported.approvalsDropped,
      1,
      'the dropped approval is reported, not silently ignored'
    );
    assert.equal(restored.body.imported.approvalsRestored, 0, 'no approval is claimed as restored');
    // The audit trail records nothing for a dropped approval.
    const approvalEvents = await ctx.dataSource.query(
      `SELECT count(*)::int AS n FROM audit_events
        WHERE action = 'cmq.question_source_approval_restored' AND entity_id = $1`,
      [targetQuestionId]
    );
    assert.equal(approvalEvents[0].n, 0, 'a dropped approval writes no approval audit row');
  });

  await t.test('the new registry record keeps the CMQ classification but needs review', async () => {
    const row = await registryRow(receiver.workspaceId, targetQuestionId);
    assert.ok(row, 'the restored row has its own registry record');
    assert.equal(row.classification, 'cmq', 'the signed file said CMQ, and the copy stays CMQ');
    assert.equal(row.classificationSource, 'restore');
    assert.equal(row.reviewStatus, 'needs_review', 'nobody has reviewed this copy in this workspace');
    assert.equal(row.sourceDocumentId, null, 'the source document does not travel with the backup');
    assert.equal(
      row.sourceDocumentHash,
      ownerRegistry.sourceDocumentHash,
      'the hash is kept as the reference the re-review needs'
    );
    assert.equal(row.lifecycle, 'active');
    assert.ok(row.signature, 'the record is signed for its new identity');
    assert.equal(
      verifyRegistrySignature(row),
      true,
      'the new signature verifies against the new workspace and the new question id'
    );
  });

  await t.test('the source signature can not be replayed onto the new identity', async () => {
    const row = await registryRow(receiver.workspaceId, targetQuestionId);
    assert.notEqual(row.signature, ownerRegistry.signature, 'the copy is not the old signature');
    // The old signature, presented as the new row's own record, must not verify.
    assert.equal(
      verifyRegistrySignature({ ...row, signature: ownerRegistry.signature }),
      false,
      'a signature issued for another workspace and question id authorizes nothing here'
    );
    // Nor does the old identity verify when moved to this workspace.
    assert.equal(
      verifyRegistrySignature({ ...ownerRegistry, workspaceId: receiver.workspaceId, signature: ownerRegistry.signature }),
      false,
      'moving the workspace field voids the signature'
    );
    assert.equal(
      verifyRegistrySignature({ ...ownerRegistry, questionId: targetQuestionId, signature: ownerRegistry.signature }),
      false,
      'moving the question id voids the signature'
    );
    // The control: the source record still verifies for its own identity, so the
    // three refusals above are the signature binding, not a broken fixture.
    assert.equal(verifyRegistrySignature(ownerRegistry), true);
  });

  await t.test('the remapped question can not reach a publishable exam before it is reviewed again', async () => {
    const attempted = await api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/exams`,
      { title: 'آزمون پس از بازیابی', durationMinutes: 30, questions: [{ questionId: targetQuestionId, points: 20 }] },
      receiver.token
    );
    assert.equal(attempted.status, 422, JSON.stringify(attempted.body));
    assert.match(String(attempted.body.error?.message || ''), /سند منبع|بازبینی|تأیید/);

    // Even a draft that already holds the row can not be published with it: the
    // gate is re-evaluated at publish, not only at attach.
    const draft = await api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/exams`,
      { title: 'پیش‌نویس پس از بازیابی', durationMinutes: 30, questions: [] },
      receiver.token
    );
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    await ctx.dataSource.query(
      // A full 20-point mark, so the refusal below is the CMQ gate and not the
      // score table.
      `INSERT INTO exam_questions (exam_id, question_id, position, points) VALUES ($1, $2, 0, 20)`,
      [draft.body.id, targetQuestionId]
    );
    const published = await api(ctx, 'POST', `/exams/${draft.body.id}/publish`, {}, receiver.token);
    assert.equal(published.status, 422, JSON.stringify(published.body));
  });

  await t.test('the restored exam carries no publication and the attempt snapshot names the new question id', async () => {
    assert.ok(targetExam, 'the exam travelled with the backup');
    assert.notEqual(targetExam.id, exam.body.id, 'the exam row was re-keyed instead of colliding with the source');
    // A restore never carries a publication: the exam arrives as a draft whose
    // snapshot is empty, so publishing it again has to pass the publish gate
    // (which re-reads the CMQ registry) instead of inheriting an approval the
    // file merely claims.
    assert.equal(targetExam.status, 'draft', 'the restored exam is a draft');
    assert.equal(targetExam.published_snapshot, null, 'the file’s published snapshot is not restored');
    assert.equal(targetExam.published_at, null, 'the file’s publication moment is not restored');

    assert.ok(targetAttempt, 'the attempt travelled with the backup');
    assert.notEqual(targetAttempt.id, attemptId, 'the attempt row was re-keyed too');
    const attemptSnapshotIds = (targetAttempt.snapshot.questions || []).map((question: any) => question.id);
    assert.deepEqual(attemptSnapshotIds, [targetQuestionId], 'the attempt snapshot points at the restored row');
    assert.equal(attemptSnapshotIds.includes(sourceQuestionId), false, 'the attempt snapshot names no old id');
  });

  await t.test('student answers follow the question to its new id, and the sheet is unchanged', async () => {
    assert.ok(targetAttempt, 'the attempt travelled with the backup');
    const answers = await ctx.dataSource.query('SELECT question_id, answer FROM exam_answers WHERE attempt_id = $1', [
      targetAttempt.id
    ]);
    assert.equal(answers.length, 1, 'the student’s answer survived the restore');
    assert.equal(answers[0].question_id, targetQuestionId, 'the answer points at the restored row');
    assert.equal(answers[0].answer, 0, 'the answer itself is untouched');
    // No answer in this workspace names the source workspace's question.
    const orphans = await ctx.dataSource.query(
      `SELECT count(*)::int AS n FROM exam_answers
        WHERE question_id = $1 AND attempt_id IN (SELECT id FROM exam_attempts WHERE workspace_id = $2)`,
      [sourceQuestionId, receiver.workspaceId]
    );
    assert.equal(orphans[0].n, 0, 'no answer in the receiver names the source workspace’s question');
    // Grading and the published result still describe this attempt. An
    // auto-graded sheet writes no manual grading row, so the file's own count is
    // the expectation: nothing is invented and nothing is lost.
    const grading = await ctx.dataSource.query('SELECT count(*)::int AS n FROM grading_records WHERE attempt_id = $1', [
      targetAttempt.id
    ]);
    assert.equal(grading[0].n, backup.grading.length, 'every grading record in the file follows the attempt');
    const results = await ctx.dataSource.query(
      'SELECT count(*)::int AS n FROM published_results WHERE attempt_id = $1',
      [targetAttempt.id]
    );
    assert.equal(results[0].n, 1, 'the published result travelled with the attempt');
  });

  await t.test('the source workspace keeps its question, its document and its student data', async () => {
    const [sourceRow] = await ctx.dataSource.query('SELECT workspace_id FROM questions WHERE id = $1', [
      sourceQuestionId
    ]);
    assert.equal(sourceRow.workspace_id, owner.workspaceId, 'the source row was never moved or rewritten');
    const [sourceRegistry] = await ctx.dataSource.query(
      'SELECT classification, review_status, signature FROM cmq_question_registry WHERE workspace_id = $1 AND question_id = $2',
      [owner.workspaceId, sourceQuestionId]
    );
    assert.equal(sourceRegistry.classification, 'cmq');
    assert.equal(sourceRegistry.signature, ownerRegistry.signature, 'the source registry record is untouched');
    const [document] = await ctx.dataSource.query('SELECT workspace_id FROM cmq_source_documents WHERE id = $1', [
      sourceDocumentId
    ]);
    assert.equal(document.workspace_id, owner.workspaceId, 'the source document still belongs to its workspace');
    const sourceAnswers = await ctx.dataSource.query('SELECT question_id FROM exam_answers WHERE attempt_id = $1', [
      attemptId
    ]);
    assert.equal(sourceAnswers.length, 1, 'the source attempt keeps its answer');
    assert.equal(sourceAnswers[0].question_id, sourceQuestionId, 'the source answer still names the source question');
  });

  await t.test('a failure in the middle of the remap rolls the whole restore back', async () => {
    // The destination already holds an unrelated exam row at the id the remap
    // derives for the file's exam. The questions and their registry records are
    // written before the exams, so the restore refuses there — after the remap
    // has already written rows: the whole transaction must disappear, not just
    // the refused statement, and the occupant must be left untouched. The
    // refusal is the application's own guard, so nothing is written that
    // PostgreSQL would then reject.
    const third = await teacher('Remap Rollback');
    const occupantId = derivedId(third.workspaceId, backup.exams[0].id);
    await ctx.dataSource.query(
      `INSERT INTO exams (id, workspace_id, title, status, duration_minutes)
       VALUES ($1, $2, 'آزمون از پیش موجود', 'draft', 10)`,
      [occupantId, third.workspaceId]
    );

    const failed = await importInto(third, backup);
    assert.notEqual(failed.status, 201, 'a restore that fails half-way is not reported as success');

    const questions = await ctx.dataSource.query('SELECT count(*)::int AS n FROM questions WHERE workspace_id = $1', [
      third.workspaceId
    ]);
    assert.equal(questions[0].n, 0, 'the questions written before the failure are rolled back');
    const registry = await ctx.dataSource.query(
      'SELECT count(*)::int AS n FROM cmq_question_registry WHERE workspace_id = $1',
      [third.workspaceId]
    );
    assert.equal(registry[0].n, 0, 'no registry record survives the rolled-back restore');
    const exams = await ctx.dataSource.query('SELECT count(*)::int AS n FROM exams WHERE workspace_id = $1', [
      third.workspaceId
    ]);
    assert.equal(exams[0].n, 1, 'only the unrelated row that refused the restore is left');
    const [occupant] = await ctx.dataSource.query('SELECT title, status FROM exams WHERE id = $1', [occupantId]);
    assert.equal(occupant.title, 'آزمون از پیش موجود', 'the occupant is neither overwritten nor removed');
    assert.equal(occupant.status, 'draft', 'the occupant keeps its own status');
  });
});
