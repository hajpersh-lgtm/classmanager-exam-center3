import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { cmqContentApproved } from '../modules/questions/cmq-source-verify';
import { verifyContentApprovalSignature } from '../modules/questions/cmq-provenance';

/**
 * CMQ questions through the shared exam bank.
 *
 * A received exam is a copy of a frozen snapshot, and its questions arrive with
 * the provenance they were published with. The CMQ policy has to survive that
 * transfer without becoming either a bypass or a silent breakage:
 *
 *  - the import route reports, at the moment of the copy, how many received
 *    questions the receiving workspace can not ground yet (`cmqNeedsSource`),
 *  - publishing those questions is refused with a message naming the missing
 *    source, never silently dropped from the exam,
 *  - a question becomes usable exactly when the receiving workspace has uploaded
 *    the *same bytes* (recognised by their SHA-256), which is a local upload —
 *    not access to the publishing workspace's document, which stays unreadable
 *    across the tenant boundary,
 *  - a different file does not satisfy the question, and
 *  - ordinary, non-CMQ questions are unaffected by any of it.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-shared-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-shared-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-shared-confirmation-signing-root-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_shared_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

function utf16Hex(text: string): string {
  const bytes: number[] = [0xfe, 0xff];
  for (const ch of text) {
    const code = ch.codePointAt(0) || 0;
    bytes.push((code >> 8) & 0xff, code & 0xff);
  }
  return Buffer.from(bytes).toString('hex');
}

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
const OTHER_PDF_TEXT = 'کار برابر است با نیرو ضربدر جابه‌جایی. گزینه‌ها: نیرو ضربدر زمان، کار تقسیم بر زمان، توان ضربدر زمان.';

function groundedQuestion() {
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
    }
  };
}

test('a CMQ question in a received exam is neither silently broken nor a bypass', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ shared-exam test database (${error?.code || error?.message})`);
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  async function teacher(label: string, firstName: string, lastName: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('cmqshared');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: label,
      email,
      password,
      workspaceName: label + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName, lastName });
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

  async function uploadSource(actor: Actor, bytes: Buffer, fileName = 'physics-final.pdf') {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-source-documents`,
      { fileName, dataBase64: bytes.toString('base64') },
      actor.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.document.id as string;
  }

  /** Uploads the file, reviews, approves and imports one verified question. */
  async function importVerifiedQuestion(actor: Actor): Promise<string> {
    const documentId = await uploadSource(actor, pdf);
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
    return imported.body.questions[0].id as string;
  }

  /** Uploads the file, reviews, approves and imports one needs_review question. */
  async function importNeedsReviewQuestion(actor: Actor): Promise<string> {
    const documentId = await uploadSource(actor, pdf);
    const opened = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceFile: 'physics-final.pdf', sourceDocumentId: documentId },
      actor.token
    );
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const reviewId = opened.body.review.id;
    const base = groundedQuestion();
    const question = { ...base, cmq: { ...base.cmq, page: null } };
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

  async function ordinaryQuestion(actor: Actor, text: string) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions`,
      { type: 'mcq', text, options: ['۳', '۴'], correct: 1, points: 1, grade: 'ششم', subject: 'ریاضی' },
      actor.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  }

  async function examWith(actor: Actor, questionIds: string[], title: string) {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/exams`,
      { title, questions: questionIds.map((questionId) => ({ questionId, points: 2 })) },
      actor.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  }

  async function publishToBank(actor: Actor, examId: string) {
    const published = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/shared-exams`,
      { examId, field: 'ریاضی و فیزیک', chapter: 'نیرو', topic: 'نیرو', difficulty: 'متوسط' },
      actor.token
    );
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return published.body.id as string;
  }

  const designer = await teacher('طراح', 'سارا', 'کریمی');
  const receiver = await teacher('دریافت‌کننده', 'رضا', 'احمدی');

  // Two entries: one made only of ordinary questions, one carrying a CMQ
  // question grounded in the designer's uploaded file.
  const ordinaryExamId = await examWith(designer, [await ordinaryQuestion(designer, 'حاصل ۲ + ۲ چند است؟')], 'آزمون عادی');
  const ordinaryEntryId = await publishToBank(designer, ordinaryExamId);

  const cmqQuestionId = await importVerifiedQuestion(designer);
  const cmqExamId = await examWith(designer, [cmqQuestionId], 'آزمون منبع‌دار');
  const cmqEntryId = await publishToBank(designer, cmqExamId);

  const designerDocumentId = String(
    (await ctx.dataSource.query('SELECT id FROM cmq_source_documents WHERE workspace_id = $1', [designer.workspaceId]))[0]
      .id
  );

  await t.test('an ordinary shared exam still imports and publishes unchanged', async () => {
    const received = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/shared-exams/${ordinaryEntryId}/import`,
      {},
      receiver.token
    );
    assert.equal(received.status, 201, JSON.stringify(received.body));
    assert.equal(received.body.cmqNeedsSource, 0, 'no CMQ question is involved');
    const published = await helpers.api(ctx, 'POST', `/exams/${received.body.examId}/publish`, {}, receiver.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
  });

  let receivedCmqExamId = '';

  await t.test('importing a CMQ exam reports the questions this workspace can not ground yet', async () => {
    const received = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/shared-exams/${cmqEntryId}/import`,
      {},
      receiver.token
    );
    assert.equal(received.status, 201, JSON.stringify(received.body));
    assert.equal(received.body.questionCount, 1);
    assert.equal(received.body.cmqNeedsSource, 1, 'the missing source is reported at import, not silently dropped');
    receivedCmqExamId = received.body.examId;

    // The copy keeps its provenance, so the policy still applies to it.
    const copy = await helpers.api(ctx, 'GET', `/exams/${receivedCmqExamId}`, undefined, receiver.token);
    assert.equal(copy.status, 200, JSON.stringify(copy.body));
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      copy.body.questions[0].questionId
    ]);
    assert.equal(stored[0].payload.cmq.sourceEvidence.fileHash, pdfHash);
  });

  await t.test('the received question can not reach the designer’s document', async () => {
    const read = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${receiver.workspaceId}/cmq-source-documents/${designerDocumentId}`,
      undefined,
      receiver.token
    );
    assert.equal(read.status, 404, 'a copied document id grants no access in another workspace');
  });

  await t.test('publishing is refused with a message naming the missing source', async () => {
    const refused = await helpers.api(ctx, 'POST', `/exams/${receivedCmqExamId}/publish`, {}, receiver.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /سند منبع این سؤال/);
    const row = await ctx.dataSource.query('SELECT status FROM exams WHERE id = $1', [receivedCmqExamId]);
    assert.equal(row[0].status, 'draft', 'nothing was published');
  });

  await t.test('a different file does not satisfy the received question', async () => {
    await uploadSource(receiver, textPdf(OTHER_PDF_TEXT), 'other.pdf');
    const refused = await helpers.api(ctx, 'POST', `/exams/${receivedCmqExamId}/publish`, {}, receiver.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /سند منبع این سؤال/);
  });

  await t.test('uploading the same bytes in this workspace makes the question usable', async () => {
    await uploadSource(receiver, pdf);
    const published = await helpers.api(ctx, 'POST', `/exams/${receivedCmqExamId}/publish`, {}, receiver.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.status, 'published');
    assert.equal(published.body.snapshot.questions.length, 1);
    assert.equal(published.body.snapshot.questions[0].text, 'نیروی وارد بر جسم برابر است با');
  });

  await t.test('a received needs_review question does not inherit the designer’s approval', async () => {
    const designerQuestionId = await importNeedsReviewQuestion(designer);
    const original = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [designerQuestionId]);
    const originalEvidence = original[0].payload.cmq.sourceEvidence;
    assert.equal(originalEvidence.verdict, 'needs_review');
    assert.match(String(originalEvidence.approval?.signature || ''), /^[a-f0-9]{64}$/, 'the designer approval is signed');
    assert.equal(cmqContentApproved(originalEvidence, designerQuestionId), true);

    const designerExamId = await examWith(designer, [designerQuestionId], 'آزمون نیازمند تأیید');
    const entryId = await publishToBank(designer, designerExamId);

    const approvalEvents = async (workspaceId: string) =>
      (await ctx.dataSource.query(
        "SELECT count(*)::int AS n FROM audit_events WHERE workspace_id = $1 AND action = 'cmq.question_source_approved'",
        [workspaceId]
      ))[0].n as number;
    const receiverAuditBaseline = await approvalEvents(receiver.workspaceId);

    const received = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/shared-exams/${entryId}/import`,
      {},
      receiver.token
    );
    assert.equal(received.status, 201, JSON.stringify(received.body));
    assert.ok(received.body.cmqNeedsSource >= 1, 'the received copy is not exam-ready');
    const copy = await helpers.api(ctx, 'GET', `/exams/${received.body.examId}`, undefined, receiver.token);
    assert.equal(copy.status, 200, JSON.stringify(copy.body));
    const copyId = copy.body.questions[0].questionId as string;
    assert.notEqual(copyId, designerQuestionId);

    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [copyId]);
    const copyEvidence = stored[0].payload.cmq.sourceEvidence;
    assert.equal(copyEvidence.approval, null, 'the database holds no transferred approval on the new UUID');
    assert.equal(copyEvidence.verdict, 'needs_review', 'the evidence is preserved');
    assert.equal(copyEvidence.contentFingerprint, originalEvidence.contentFingerprint);
    assert.equal(cmqContentApproved(copyEvidence, copyId), false, 'the old approval is not recognized for the copy');
    assert.equal(await approvalEvents(receiver.workspaceId), receiverAuditBaseline, 'importing a copy records no approval event');

    const refused = await helpers.api(ctx, 'POST', `/exams/${received.body.examId}/publish`, {}, receiver.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /صریحاً تأیید/);
    const refusedRow = await ctx.dataSource.query('SELECT status, published_snapshot FROM exams WHERE id = $1', [
      received.body.examId
    ]);
    assert.equal(refusedRow[0].status, 'draft', 'nothing was published');
    assert.equal(refusedRow[0].published_snapshot, null);
    assert.equal(await approvalEvents(receiver.workspaceId), receiverAuditBaseline, 'a refused publish records no approval event');

    // The receiver already uploaded the same source bytes earlier in this suite,
    // so the copied question can be re-grounded and re-approved in this workspace.
    const reapproved = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${copyId}`,
      { approveSource: true },
      receiver.token
    );
    assert.equal(reapproved.status, 200, JSON.stringify(reapproved.body));
    const after = (await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [copyId]))[0].payload.cmq
      .sourceEvidence;
    assert.equal(after.approval.by, receiver.userId, 'the approval names the receiving teacher');
    assert.match(String(after.approval.signature), /^[a-f0-9]{64}$/);
    assert.notEqual(after.approval.signature, originalEvidence.approval.signature, 'a new signature is issued for the new row');
    assert.equal(verifyContentApprovalSignature(copyId, after.approval), true, 'it verifies for the copy');
    assert.equal(verifyContentApprovalSignature(designerQuestionId, after.approval), false, 'and not for the designer row');
    assert.equal(cmqContentApproved(after, copyId), true);
    assert.equal(await approvalEvents(receiver.workspaceId), receiverAuditBaseline + 1, 'the re-approval is audited exactly once');

    const published = await helpers.api(ctx, 'POST', `/exams/${received.body.examId}/publish`, {}, receiver.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.status, 'published');
    assert.equal(published.body.snapshot.questions.length, 1);
  });
});
