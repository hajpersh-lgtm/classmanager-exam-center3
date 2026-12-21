import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { questionContentFingerprint } from '../modules/questions/cmq-import-approval';
import { cmqContentApproved } from '../modules/questions/cmq-source-verify';
import { verifyContentApprovalSignature } from '../modules/questions/cmq-provenance';

/**
 * CMQ questions inside exams.
 *
 * A question that sits in the bank is not automatically fit for an exam. This
 * suite pins the server-side rule at every path that attaches a question to an
 * exam — create, update, duplicate and publish:
 *
 *  - only a question whose CMQ verdict is `verified` for exactly its current
 *    content may be attached,
 *  - a `needs_review` question is refused even when a row carrying that verdict
 *    already exists in the bank (an import made under an older policy, a
 *    restored backup), so the exam route never inherits a weaker decision,
 *  - an archived question is refused,
 *  - an edit is re-grounded against the same document: a correction the file
 *    still supports keeps its verdict, and one it can not prove is refused
 *    until the question is reviewed and verified again,
 *  - and the ordinary verified flow still creates, publishes and scores an exam.
 *
 * The checks run over real HTTP against the real app and a real PostgreSQL
 * database, because the rule lives on the server and the client is not trusted.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-exam-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-exam-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-exam-confirmation-signing-root-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_exam_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/** UTF-16BE with a BOM, the encoding a PDF uses for non-Latin text runs. */
function utf16Hex(text: string): string {
  const bytes: number[] = [0xfe, 0xff];
  for (const ch of text) {
    const code = ch.codePointAt(0) || 0;
    bytes.push((code >> 8) & 0xff, code & 0xff);
  }
  return Buffer.from(bytes).toString('hex');
}

/** A one-page PDF whose single text run carries `persianText`. */
function textPdf(persianText: string): Buffer {
  const content = `BT /F1 12 Tf 72 720 Td <${utf16Hex(persianText)}> Tj ET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`
  ];
  return Buffer.from(`%PDF-1.4\n${objects.join('')}trailer\n<< /Root 1 0 R >>\n%%EOF\n`, 'latin1');
}

const PDF_TEXT =
  'نیروی وارد بر جسم برابر است با جرم ضربدر شتاب. گزینه‌ها: جرم ضربدر شتاب، جرم تقسیم بر شتاب، شتاب تقسیم بر جرم.';

/** A question the uploaded document really contains. */
function groundedQuestion(overrides: Record<string, any> = {}) {
  return {
    type: 'mcq',
    text: 'نیروی وارد بر جسم برابر است با',
    grade: 'ششم',
    subject: 'ریاضی',
    chapter: 'فصل اول',
    topic: 'نیرو',
    difficulty: 'آسان',
    points: 2,
    options: ['جرم ضربدر شتاب', 'جرم تقسیم بر شتاب', 'شتاب تقسیم بر جرم'],
    correct: 0,
    cmq: {
      sourceFile: 'physics-final.pdf',
      questionId: 'q-1',
      originalType: 'single_choice',
      page: 1,
      provenance: 'explicit',
      confidence: { overall: 0.93, text: 0.95, options: 0.92, answer: 0.9, score: 0.88 }
    },
    ...overrides
  };
}

test('CMQ questions can only join an exam while their source verdict holds', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ exam test database (${error?.code || error?.message})`);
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
    const email = helpers.uniqueEmail('cmqexam');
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

  type Actor = { token: string; workspaceId: string; userId: string };

  const pdf = textPdf(PDF_TEXT);
  const pdfHash = createHash('sha256').update(pdf).digest('hex');

  async function uploadSource(actor: Actor) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-source-documents`,
      { fileName: 'physics-final.pdf', dataBase64: pdf.toString('base64') },
      actor.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.document.id as string;
  }

  /** Uploads the file, opens a review, approves the question and imports it. */
  async function importVerifiedQuestion(actor: Actor): Promise<string> {
    const documentId = await uploadSource(actor);
    const opened = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceFile: 'physics-final.pdf', sourceDocumentId: documentId },
      actor.token
    );
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const reviewId = opened.body.review.id;
    const question = groundedQuestion();
    const approved = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/approvals`,
      { draftKey: 'q-1', question },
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
    assert.equal(imported.body.created, 1);
    return imported.body.questions[0].id as string;
  }

  /**
   * A question the document contains but can not place on a page: the text,
   * every option and the explanation are in the file, only the page number is
   * the extractor's own uncertainty. Its verdict is `needs_review`, so it is
   * approvable — and, until a teacher approves it, not usable in an exam.
   */
  async function importNeedsReviewQuestion(actor: Actor): Promise<string> {
    const documentId = await uploadSource(actor);
    const opened = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceFile: 'physics-final.pdf', sourceDocumentId: documentId },
      actor.token
    );
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const reviewId = opened.body.review.id;
    const question = groundedQuestion({
      cmq: {
        sourceFile: 'physics-final.pdf',
        questionId: 'q-1',
        originalType: 'single_choice',
        page: null,
        provenance: 'explicit',
        confidence: { overall: 0.93, text: 0.95, options: 0.92, answer: 0.9, score: 0.88 }
      }
    });
    const approved = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/approvals`,
      { draftKey: 'q-1', question },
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

  /** The stored evidence of one question, as the server wrote it. */
  async function evidenceOf(questionId: string) {
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [questionId]);
    return rows[0].payload.cmq.sourceEvidence;
  }

  function createExam(actor: Actor, questionIds: string[], title = 'آزمون آزمایشی') {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/exams`,
      { title, questions: questionIds.map((questionId) => ({ questionId, points: 2 })) },
      actor.token
    );
  }

  await t.test('a verified question is imported and attached to an exam', async () => {
    const actor = await teacher('آزمون معتبر');
    const questionId = await importVerifiedQuestion(actor);
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [questionId]);
    const evidence = stored[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.verdict, 'verified');
    assert.equal(evidence.fileHash, pdfHash);
    assert.match(String(evidence.contentFingerprint || ''), /^[a-f0-9]{64}$/, 'the evidence binds the verified content');

    const created = await createExam(actor, [questionId]);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const exam = await helpers.api(ctx, 'GET', `/exams/${created.body.id}`, undefined, actor.token);
    assert.equal(exam.status, 200, JSON.stringify(exam.body));
    assert.deepEqual(
      exam.body.questions.map((row: any) => row.questionId),
      [questionId],
      'the verified question is attached'
    );
  });

  await t.test('a needs_review row already in the bank is refused by the exam route', async () => {
    const actor = await teacher('نیازمند بررسی');
    const documentId = await uploadSource(actor);
    // A row exactly as an import made under the earlier policy would leave it:
    // a stored `needs_review` verdict whose content is the content it was
    // computed for (so the fingerprint is not what refuses it). The exam route
    // may not inherit it.
    const payload = {
      type: 'mcq',
      text: 'نیروی وارد بر جسم برابر است با',
      options: ['جرم ضربدر شتاب', 'جرم تقسیم بر شتاب'],
      correct: 0,
      points: 1,
      cmq: {
        sourceFile: 'physics-final.pdf',
        page: 1,
        sourceProvenance: 'explicit',
        provenance: 'explicit',
        sourceEvidence: {
          verdict: 'needs_review',
          documentId,
          fileHash: pdfHash,
          contentFingerprint: questionContentFingerprint({
            type: 'mcq',
            text: 'نیروی وارد بر جسم برابر است با',
            options: ['جرم ضربدر شتاب', 'جرم تقسیم بر شتاب'],
            correct: 0,
            points: 1
          }),
          reasons: [{ code: 'CONTENT_ANSWER_NOT_FOUND_IN_TEXT', severity: 'warn' }]
        }
      }
    };
    const inserted = await ctx.dataSource.query(
      `INSERT INTO questions (workspace_id, type, payload, status)
       VALUES ($1, 'mcq', $2::jsonb, 'active') RETURNING id`,
      [actor.workspaceId, JSON.stringify(payload)]
    );
    const refused = await createExam(actor, [inserted[0].id], 'آزمون با سؤال نیازمند بررسی');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /کاملاً تطبیق داده نشده/);
    const exams = await ctx.dataSource.query('SELECT count(*)::int AS n FROM exams WHERE workspace_id = $1', [
      actor.workspaceId
    ]);
    assert.equal(exams[0].n, 0, 'a refused question leaves no empty exam behind');
  });

  await t.test('an archived question can not be attached or published', async () => {
    const actor = await teacher('سؤال بایگانی');
    const questionId = await importVerifiedQuestion(actor);
    const draft = await createExam(actor, [questionId], 'آزمون بایگانی');
    assert.equal(draft.status, 201, JSON.stringify(draft.body));

    const archived = await helpers.api(ctx, 'DELETE', `/questions/${questionId}`, undefined, actor.token);
    assert.equal(archived.status, 200, JSON.stringify(archived.body));

    const refused = await createExam(actor, [questionId], 'آزمون با سؤال بایگانی‌شده');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /بایگانی/);

    // Publishing re-checks the questions too: the draft that already held it can
    // not freeze a snapshot of an archived question.
    const published = await helpers.api(ctx, 'POST', `/exams/${draft.body.id}/publish`, {}, actor.token);
    assert.equal(published.status, 422, JSON.stringify(published.body));
    const examRow = await ctx.dataSource.query('SELECT status, published_snapshot FROM exams WHERE id = $1', [
      draft.body.id
    ]);
    assert.equal(examRow[0].status, 'draft');
    assert.equal(examRow[0].published_snapshot, null, 'no snapshot was written');
  });

  await t.test('a question edited after verification can not enter a new exam', async () => {
    const actor = await teacher('ویرایش پس از تأیید');
    const questionId = await importVerifiedQuestion(actor);
    // An invented distractor: the document carries the other options, not this
    // one, so the edit re-grounds to `needs_review`. A wording the file really
    // contains would keep the verdict instead — the edit is re-grounded, never
    // simply invalidated.
    const edited = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${questionId}`,
      { options: ['جرم ضربدر شتاب', 'وزن جسم در مدار', 'شتاب تقسیم بر جرم'] },
      actor.token
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [questionId]);
    assert.equal(
      stored[0].payload.cmq.sourceEvidence.verdict,
      'needs_review',
      'an edit re-grounds the question and its verdict no longer claims the document'
    );

    const refused = await createExam(actor, [questionId], 'آزمون با سؤال ویرایش‌شده');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /کاملاً تطبیق داده نشده|تغییر کرده/);
  });

  await t.test('a question of another workspace is refused', async () => {
    const owner = await teacher('مالک آزمون');
    const stranger = await teacher('فضای دیگر');
    const questionId = await importVerifiedQuestion(owner);
    const refused = await createExam(stranger, [questionId], 'آزمون با سؤال دیگری');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /فضای کاری/);
  });

  await t.test('a verified exam still publishes with its snapshot and scoring intact', async () => {
    const actor = await teacher('انتشار معتبر');
    const questionId = await importVerifiedQuestion(actor);
    const created = await createExam(actor, [questionId], 'آزمون انتشار');
    assert.equal(created.status, 201, JSON.stringify(created.body));

    const preview = await helpers.api(ctx, 'GET', `/exams/${created.body.id}/preview`, undefined, actor.token);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.draft, true);

    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, actor.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.status, 'published');
    const snapshot = published.body.snapshot;
    assert.equal(snapshot.questions.length, 1);
    assert.equal(snapshot.questions[0].text, 'نیروی وارد بر جسم برابر است با');
    assert.equal(Number(snapshot.totalScore), 2, 'the points stated on the exam are kept exactly');
    assert.equal(Number(snapshot.questions[0].points), 2);
  });

  await t.test('an archive that commits while an exam is being created can not slip through', async () => {
    const actor = await teacher('همزمانی');
    const questionId = await importVerifiedQuestion(actor);

    // A concurrent archive holds the question row's write lock while the exam
    // request validates and attaches it. The exam transaction reads the row
    // FOR SHARE, so it waits for that archive instead of validating a row that
    // is about to change.
    const runner = ctx.dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query(`UPDATE questions SET status = 'archived' WHERE id = $1`, [questionId]);

    const pending = createExam(actor, [questionId], 'آزمون همزمان');
    let settled = false;
    pending.then(() => {
      settled = true;
    }, () => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(settled, false, 'the exam request waits for the open archive transaction');

    await runner.commitTransaction();
    await runner.release();

    const refused = await pending;
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /بایگانی/);
    const exams = await ctx.dataSource.query(`SELECT count(*)::int AS n FROM exams WHERE workspace_id = $1 AND title = $2`, [
      actor.workspaceId,
      'آزمون همزمان'
    ]);
    assert.equal(exams[0].n, 0, 'no exam was created from a question archived mid-request');
  });

  await t.test('duplicating an exam re-checks the questions it copies', async () => {
    const actor = await teacher('تکثیر آزمون');
    const questionId = await importVerifiedQuestion(actor);
    const created = await createExam(actor, [questionId], 'آزمون اصلی');
    assert.equal(created.status, 201, JSON.stringify(created.body));

    const copy = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/duplicate`, {}, actor.token);
    assert.equal(copy.status, 201, JSON.stringify(copy.body));
    const copied = await helpers.api(ctx, 'GET', `/exams/${copy.body.id}`, undefined, actor.token);
    assert.deepEqual(copied.body.questions.map((row: any) => row.questionId), [questionId]);

    await helpers.api(ctx, 'DELETE', `/questions/${questionId}`, undefined, actor.token);
    const refused = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/duplicate`, {}, actor.token);
    assert.equal(
      refused.status,
      422,
      `an archived question can not be copied into a new exam: ${JSON.stringify(refused.body)}`
    );
  });

  // ---------------------------------------------------- approvable is not approved

  await t.test('a needs_review question that is only approvable is not exam-ready', async () => {
    const actor = await teacher('قابل تأیید');
    const questionId = await importNeedsReviewQuestion(actor);
    const evidence = await evidenceOf(questionId);
    assert.equal(evidence.verdict, 'needs_review');
    assert.equal(evidence.reasons.map((row: any) => row.code).includes('CONTENT_NO_LOCATION'), true);

    // The row as a write path that records no approval would leave it: the
    // verdict is approvable, but no teacher has approved this content.
    await ctx.dataSource.query(
      `UPDATE questions SET payload = jsonb_set(payload, '{cmq,sourceEvidence,approval}', 'null'::jsonb) WHERE id = $1`,
      [questionId]
    );
    assert.equal((await evidenceOf(questionId)).approval, null);

    const refused = await createExam(actor, [questionId], 'آزمون بدون تأیید صریح');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /صریحاً تأیید/);
    const exams = await ctx.dataSource.query('SELECT count(*)::int AS n FROM exams WHERE workspace_id = $1', [
      actor.workspaceId
    ]);
    assert.equal(exams[0].n, 0, 'a question without an approval leaves no exam behind');
  });

  await t.test('an explicit re-approval of that content makes the question usable', async () => {
    const actor = await teacher('تأیید صریح');
    const questionId = await importNeedsReviewQuestion(actor);
    await ctx.dataSource.query(
      `UPDATE questions SET payload = jsonb_set(payload, '{cmq,sourceEvidence,approval}', 'null'::jsonb) WHERE id = $1`,
      [questionId]
    );
    const approved = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { approveSource: true }, actor.token);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const evidence = await evidenceOf(questionId);
    assert.equal(evidence.approval.by, actor.userId, 'the approval names the signed-in teacher');
    assert.equal(evidence.approval.contentFingerprint, evidence.contentFingerprint);

    const created = await createExam(actor, [questionId], 'آزمون با تأیید صریح');
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, actor.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
  });

  await t.test('a copied question does not inherit its approval and needs a fresh signature', async () => {
    const actor = await teacher('کپی تأییدیه');
    const sourceId = await importNeedsReviewQuestion(actor);
    const before = await evidenceOf(sourceId);
    assert.equal(before.verdict, 'needs_review');
    assert.match(String(before.approval?.signature || ''), /^[a-f0-9]{64}$/, 'the source approval is signed');
    assert.equal(cmqContentApproved(before, sourceId), true, 'the source approval is valid for the source row');

    const approvalEvents = async () =>
      (await ctx.dataSource.query(
        "SELECT count(*)::int AS n FROM audit_events WHERE workspace_id = $1 AND action = 'cmq.question_source_approved'",
        [actor.workspaceId]
      ))[0].n as number;
    const auditBaseline = await approvalEvents();

    const duplicated = await helpers.api(ctx, 'POST', `/questions/${sourceId}/duplicate`, {}, actor.token);
    assert.equal(duplicated.status, 201, JSON.stringify(duplicated.body));
    const copyId = duplicated.body.id as string;
    assert.notEqual(copyId, sourceId);

    const copyEvidence = await evidenceOf(copyId);
    assert.equal(copyEvidence.approval, null, 'the database holds no transferred approval on the copied row');
    assert.equal(copyEvidence.verdict, 'needs_review', 'the evidence itself is preserved');
    assert.equal(copyEvidence.contentFingerprint, before.contentFingerprint);
    assert.equal(cmqContentApproved(copyEvidence, copyId), false, 'the old approval is not recognized for the new row');
    assert.equal(await approvalEvents(), auditBaseline, 'copying records no approval audit event');

    // Without a new approval the copy can not join an exam.
    const refusedCreate = await createExam(actor, [copyId], 'آزمون با کپی بدون تأیید');
    assert.equal(refusedCreate.status, 422, JSON.stringify(refusedCreate.body));
    assert.match(String(refusedCreate.body.error?.message || ''), /صریحاً تأیید/);

    // A draft that already holds the copy is refused at publish too, and writes no snapshot.
    const draft = await createExam(actor, [sourceId], 'آزمون کپی');
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    await ctx.dataSource.query('UPDATE exam_questions SET question_id = $1 WHERE exam_id = $2', [copyId, draft.body.id]);
    const refusedPublish = await helpers.api(ctx, 'POST', `/exams/${draft.body.id}/publish`, {}, actor.token);
    assert.equal(refusedPublish.status, 422, JSON.stringify(refusedPublish.body));
    assert.match(String(refusedPublish.body.error?.message || ''), /صریحاً تأیید/);
    const refusedRow = await ctx.dataSource.query('SELECT status, published_snapshot FROM exams WHERE id = $1', [draft.body.id]);
    assert.equal(refusedRow[0].status, 'draft');
    assert.equal(refusedRow[0].published_snapshot, null, 'nothing was published');
    assert.equal(await approvalEvents(), auditBaseline, 'a refused publish records no approval event');

    // The teacher re-approves the copy: a new signature bound to the new row.
    const reapproved = await helpers.api(ctx, 'PATCH', `/questions/${copyId}`, { approveSource: true }, actor.token);
    assert.equal(reapproved.status, 200, JSON.stringify(reapproved.body));
    const after = await evidenceOf(copyId);
    assert.equal(after.approval.by, actor.userId, 'the approval names the signed-in teacher');
    assert.match(String(after.approval.signature), /^[a-f0-9]{64}$/);
    assert.notEqual(after.approval.signature, before.approval.signature, 'the new signature is bound to the new row');
    assert.equal(verifyContentApprovalSignature(copyId, after.approval), true, 'it verifies for the copy');
    assert.equal(verifyContentApprovalSignature(sourceId, after.approval), false, 'and not for the source row');
    assert.equal(cmqContentApproved(after, copyId), true);
    assert.equal(await approvalEvents(), auditBaseline + 1, 'the re-approval is audited exactly once');

    const published = await helpers.api(ctx, 'POST', `/exams/${draft.body.id}/publish`, {}, actor.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.status, 'published');
    assert.equal(published.body.snapshot.questions.length, 1);
  });

  await t.test('changing the stored fingerprint voids a signed approval', async () => {
    const actor = await teacher('تغییر اثر انگشت');
    const questionId = await importNeedsReviewQuestion(actor);
    const evidence = await evidenceOf(questionId);
    assert.equal(cmqContentApproved(evidence, questionId), true, 'the imported approval starts valid');

    // Rewrite the fingerprint the approval sits on without re-signing it.
    const tampered = 'd'.repeat(64);
    await ctx.dataSource.query(
      `UPDATE questions
          SET payload = jsonb_set(
            jsonb_set(payload, '{cmq,sourceEvidence,contentFingerprint}', to_jsonb($2::text)),
            '{cmq,sourceEvidence,approval,contentFingerprint}', to_jsonb($2::text)
          )
        WHERE id = $1`,
      [questionId, tampered]
    );
    const stored = await evidenceOf(questionId);
    assert.equal(stored.contentFingerprint, tampered);
    assert.equal(cmqContentApproved(stored, questionId), false, 'the old signature does not cover the new fingerprint');
    assert.equal(verifyContentApprovalSignature(questionId, stored.approval), false);
    const refused = await createExam(actor, [questionId], 'آزمون با اثر انگشت تغییرکرده');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
  });

  await t.test('changing the text, an option, the answer or the explanation voids the approval', async () => {
    const actor = await teacher('ابطال تأیید');
    const questionId = await importNeedsReviewQuestion(actor);
    const edits: Array<[string, Record<string, any>]> = [
      ['متن سؤال', { text: 'جرم ضربدر شتاب' }],
      ['گزینه‌ها', { options: ['جرم ضربدر شتاب', 'جرم تقسیم بر شتاب', 'شتاب تقسیم بر جرم'] }],
      ['پاسخ صحیح', { correct: 1 }],
      ['توضیح', { explanation: 'نیروی وارد بر جسم برابر است با جرم ضربدر شتاب' }]
    ];
    for (const [label, body] of edits) {
      const edited = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, body, actor.token);
      assert.equal(edited.status, 200, `${label}: ${JSON.stringify(edited.body)}`);
      const evidence = await evidenceOf(questionId);
      assert.ok(!evidence.approval, `changing the ${label} must void the previous approval`);
      const refused = await createExam(actor, [questionId], `آزمون پس از تغییر ${label}`);
      assert.equal(refused.status, 422, `after changing the ${label}: ${JSON.stringify(refused.body)}`);
      assert.match(String(refused.body.error?.message || ''), /صریحاً تأیید|تأیید/);
    }

    // The corrected content can be approved again, and only then joins an exam.
    const reapproved = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { approveSource: true }, actor.token);
    assert.equal(reapproved.status, 200, JSON.stringify(reapproved.body));
    const created = await createExam(actor, [questionId], 'آزمون پس از تأیید مجدد');
    assert.equal(created.status, 201, JSON.stringify(created.body));
  });

  await t.test('a re-approval the document does not support is refused', async () => {
    const actor = await teacher('تأیید نامعتبر');
    const questionId = await importNeedsReviewQuestion(actor);
    // An option the file does not contain: the re-approval must fail instead of
    // recording an approval for content the document contradicts.
    const refused = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${questionId}`,
      { options: ['جرم ضربدر شتاب', 'وزن جسم در مدار', 'شتاب تقسیم بر جرم'], approveSource: true },
      actor.token
    );
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [questionId]);
    assert.deepEqual(
      stored[0].payload.options,
      ['جرم ضربدر شتاب', 'جرم تقسیم بر شتاب', 'شتاب تقسیم بر جرم'],
      'a refused re-approval saves nothing'
    );
    assert.ok(stored[0].payload.cmq.sourceEvidence.approval, 'the original approval is untouched');
  });

  await t.test('an edit the document still supports keeps a verified question usable', async () => {
    const actor = await teacher('ویرایش معتبر');
    const questionId = await importVerifiedQuestion(actor);
    const edited = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${questionId}`,
      { text: 'نیروی وارد بر جسم برابر است با جرم ضربدر شتاب' },
      actor.token
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    const evidence = await evidenceOf(questionId);
    assert.equal(evidence.verdict, 'verified', 'a correction the file supports keeps its verdict');
    assert.equal(evidence.fileHash, pdfHash);

    const created = await createExam(actor, [questionId], 'آزمون پس از ویرایش معتبر');
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, actor.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.snapshot.questions[0].text, 'نیروی وارد بر جسم برابر است با جرم ضربدر شتاب');
  });
});
