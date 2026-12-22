import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';

/**
 * CMQ approval is the teacher's decision about a complete question.
 *
 * An approval says «a teacher of this workspace reviewed and approved exactly
 * this content». It is issued when every mandatory field is present, and it is
 * signed by the server over the question row and the content fingerprint, so
 * only the server can record one and only for the content it was given for. A
 * source document, a PDF, an extraction or a match verdict is not part of the
 * decision: the legacy verdict is still computed and stored on the question,
 * but it gates nothing — a deleted, foreign or unreadable document neither
 * blocks nor helps an approval.
 *
 * What is pinned here, against real PostgreSQL:
 *
 *  1. a complete question is approved: the approval is recorded, its signature
 *     verifies for this row and this exact content, and the approval is audited;
 *  2. a deleted document changes nothing the approval reads — the approval is
 *     still signed and the stored source identity is kept, while an incomplete
 *     question is still refused and writes no audit event;
 *  3. a document that belongs to another workspace neither blocks nor
 *     authorizes the approval of a question moved into this workspace;
 *  4. old metadata naming a document this workspace can not read changes
 *     nothing either: the stale identity is preserved, an incomplete question
 *     is refused, a complete one is approved;
 *  5. the same content can be approved again, and re-uploading the same bytes
 *     is just another document row.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-approval-doc-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-approval-doc-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-approval-doc-confirmation-signing-root-2026';
const BOOTSTRAP_SECRET = 'cmq-approval-doc-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_approval_doc_${process.pid}_${randomBytes(3).toString('hex')}_test`;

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

test('CMQ approval signs the teacher’s decision about a complete question — no source document required', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ approval test database (${error?.code || error?.message})`);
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
    const email = helpers.uniqueEmail('cmqapproval');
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

  const state = { adminToken: '', adminPassword: 'CmqApprovalAdmin123!' };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر محتوا', email: helpers.uniqueEmail('cmq-approval-admin'), password: 'BootstrapSecret12345!' },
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
      { currentPassword: 'BootstrapSecret12345!', newPassword: state.adminPassword },
      login.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const fresh = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: state.adminPassword
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    state.adminToken = fresh.body.accessToken;
  }

  async function grant(): Promise<string> {
    const granted = await helpers.api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: state.adminPassword, scope: 'question.moderate' },
      state.adminToken
    );
    assert.equal(granted.status, 201, JSON.stringify(granted.body));
    return granted.body.token as string;
  }

  async function evidenceOf(id: string) {
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [id]);
    return rows[0].payload.cmq && rows[0].payload.cmq.sourceEvidence;
  }

  /** The row as a write path that records no approval would leave it. */
  async function clearApproval(id: string) {
    await ctx.dataSource.query(
      `UPDATE questions SET payload = jsonb_set(payload, '{cmq,sourceEvidence,approval}', 'null'::jsonb) WHERE id = $1`,
      [id]
    );
    assert.equal((await evidenceOf(id)).approval, null);
  }

  async function approvalAudits(id: string): Promise<number> {
    const rows = await ctx.dataSource.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'cmq.question_source_approved' AND entity_id = $1`,
      [id]
    );
    return rows[0].n;
  }

  /** Every audit event about this question, whatever the action. */
  async function questionAudits(id: string): Promise<number> {
    const rows = await ctx.dataSource.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE entity_id = $1`,
      [id]
    );
    return rows[0].n;
  }
  const provenance = await import('../modules/questions/cmq-provenance');
  const pdf = textPdf(PDF_TEXT);
  const pdfHash = createHash('sha256').update(pdf).digest('hex');

  /** Uploads a document, opens a review, approves and imports one question. */
  async function importGroundedQuestion(actor: Actor, file: Buffer, fileName: string) {
    const uploaded = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-source-documents`,
      { fileName, dataBase64: file.toString('base64') },
      actor.token
    );
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
    const documentId = uploaded.body.document.id as string;

    const opened = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceFile: fileName, sourceDocumentId: documentId },
      actor.token
    );
    assert.equal(opened.status, 201, JSON.stringify(opened.body));

    const question = groundedQuestion();
    const approved = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${opened.body.review.id}/approvals`,
      { draftKey: 'q-1', question },
      actor.token
    );
    assert.equal(approved.status, 201, JSON.stringify(approved.body));

    const imported = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions/import`,
      { reviewId: opened.body.review.id, questions: [{ draftKey: 'q-1', question }] },
      actor.token
    );
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.created, 1);
    return { documentId, questionId: imported.body.questions[0].id as string };
  }

  // -------------------------------------------------------------- fixtures

  const owner = await teacher('مالک سند');
  await bootstrapAdmin();
  const { documentId, questionId } = await importGroundedQuestion(owner, pdf, 'physics-final.pdf');

  const initial = await evidenceOf(questionId);
  assert.equal(initial.verdict, 'verified', 'the imported question is grounded in the uploaded file');
  assert.equal(initial.documentId, documentId);
  assert.equal(initial.fileHash, pdfHash);

  // ------------------------------------- (1) the document is there and readable

  await t.test('a complete question is approved with a signed, verifiable approval', async () => {
    await clearApproval(questionId);
    const auditsBefore = await approvalAudits(questionId);

    const approved = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { approveSource: true }, owner.token);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));

    const evidence = await evidenceOf(questionId);
    assert.equal(evidence.verdict, 'verified', 'the document really does contain this content');
    assert.equal(evidence.documentId, documentId, 'the evidence still names the document it was read from');
    assert.equal(evidence.fileHash, pdfHash);
    assert.ok(evidence.approval, 'the approval was recorded');
    assert.equal(evidence.approval.by, owner.userId);
    assert.equal(evidence.approval.contentFingerprint, evidence.contentFingerprint);
    assert.equal(
      provenance.verifyContentApprovalSignature(questionId, evidence.approval),
      true,
      'the approval is signed for this row and this exact content'
    );
    assert.equal(await approvalAudits(questionId), auditsBefore + 1, 'a successful approval is audited');
  });

  // ------------------------------------------------ (2) the document is deleted

  await t.test('a deleted document changes nothing the approval reads; an incomplete question is still refused', async () => {
    await clearApproval(questionId);
    await ctx.dataSource.query('DELETE FROM cmq_source_documents WHERE id = $1', [documentId]);
    const gone = await ctx.dataSource.query('SELECT count(*)::int AS n FROM cmq_source_documents WHERE id = $1', [
      documentId
    ]);
    assert.equal(gone[0].n, 0, 'the document row is really gone');

    // The approval is the teacher's decision about a complete question, so the
    // document it once named being deleted changes nothing the gate reads: the
    // approval is recorded and signed for this row and this exact content, and
    // the stored source identity (document id, file hash) is kept for recovery.
    const auditsBefore = await approvalAudits(questionId);
    const approved = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { approveSource: true }, owner.token);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));

    const evidence = await evidenceOf(questionId);
    assert.ok(evidence.approval, 'the approval was recorded without any document to re-read');
    assert.equal(evidence.approval.by, owner.userId);
    assert.equal(evidence.approval.contentFingerprint, evidence.contentFingerprint);
    assert.equal(
      provenance.verifyContentApprovalSignature(questionId, evidence.approval),
      true,
      'the approval is signed for this row and this exact content'
    );
    assert.equal(evidence.documentId, documentId, 'the stored source identity is kept for recovery');
    assert.equal(evidence.fileHash, pdfHash);
    assert.equal(await approvalAudits(questionId), auditsBefore + 1, 'a successful approval is audited');

    // What the approval still refuses is an incomplete question — with or
    // without a document. The refused edit is not saved either: the row keeps
    // the approval it already has and writes no audit event at all.
    const eventsBefore = await questionAudits(questionId);
    const refused = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${questionId}`,
      { approveSource: true, grade: '' },
      owner.token
    );
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /کامل نیست/);
    assert.match(String(refused.body.error?.message || ''), /پایه تحصیلی/);

    const after = await evidenceOf(questionId);
    assert.equal(after.approval.by, owner.userId, 'the refused edit left the recorded approval untouched');
    assert.equal(await questionAudits(questionId), eventsBefore, 'a refused approval writes no audit event at all');
  });

  // ------------------------------------------- (3) the document of another workspace

  await t.test('a document belonging to another workspace neither blocks nor authorizes the approval', async () => {
    const stranger = await teacher('مالک دیگر');
    // Different bytes, so this workspace's document can not be mistaken for the
    // one the moved question names.
    const otherPdf = textPdf(PDF_TEXT + ' نسخهٔ دوم همین سند.');
    const moved = await importGroundedQuestion(stranger, otherPdf, 'physics-second.pdf');
    assert.notEqual(moved.documentId, documentId);

    const handedOver = await helpers.api(
      ctx,
      'POST',
      `/admin/questions/${moved.questionId}/owner`,
      { workspaceId: owner.workspaceId },
      state.adminToken,
      { 'x-admin-reauth': await grant() }
    );
    assert.equal(handedOver.status, 201, JSON.stringify(handedOver.body));
    await clearApproval(moved.questionId);

    // The question now lives in this workspace while its document belongs to
    // another one. Neither fact is part of the approval any more: the owner's
    // teacher approves the complete question here, the signature is issued for
    // this row and this content, and the foreign source identity is left
    // exactly as it was stored.
    const auditsBefore = await approvalAudits(moved.questionId);
    const approved = await helpers.api(ctx, 'PATCH', `/questions/${moved.questionId}`, { approveSource: true }, owner.token);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));

    const evidence = await evidenceOf(moved.questionId);
    assert.ok(evidence.approval, 'the approval is the teacher’s decision, not the document’s');
    assert.equal(evidence.approval.by, owner.userId);
    assert.equal(
      provenance.verifyContentApprovalSignature(moved.questionId, evidence.approval),
      true,
      'the approval is signed for this row and this exact content'
    );
    assert.equal(evidence.documentId, moved.documentId, 'the source identity it names is left untouched');
    assert.equal(await approvalAudits(moved.questionId), auditsBefore + 1, 'a successful approval is audited');
  });

  // ------------------------------------ (4) old metadata with no readable document

  await t.test('stored metadata naming an unreadable document changes nothing the approval reads', async () => {
    await clearApproval(questionId);
    // Metadata that survived the deleted row (a restored backup, an older
    // instance): the id is well formed but names nothing this workspace holds,
    // and no document of this workspace carries the recorded bytes either.
    const orphanId = randomUUID();
    await ctx.dataSource.query(
      `UPDATE questions SET payload = jsonb_set(payload, '{cmq,sourceEvidence,documentId}', to_jsonb($2::text)) WHERE id = $1`,
      [questionId, orphanId]
    );
    assert.equal((await evidenceOf(questionId)).documentId, orphanId);

    // Metadata alone never issues an approval: an incomplete question is
    // refused with its stale identity untouched and no approval audited.
    const auditsBefore = await approvalAudits(questionId);
    const refused = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${questionId}`,
      { approveSource: true, grade: '' },
      owner.token
    );
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /کامل نیست/);

    let evidence = await evidenceOf(questionId);
    assert.equal(evidence.approval, null, 'metadata alone never authorizes an approval');
    assert.equal(evidence.documentId, orphanId, 'the stale identity is preserved, not rewritten');
    assert.equal(await approvalAudits(questionId), auditsBefore, 'no successful approval is audited');

    // The unreadable metadata does not block a complete question either: the
    // teacher's approval is recorded and signed, and the stale identity is
    // still preserved, not rewritten into something the server "found".
    const approved = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { approveSource: true }, owner.token);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));

    evidence = await evidenceOf(questionId);
    assert.ok(evidence.approval, 'the approval was recorded from the teacher’s action alone');
    assert.equal(
      provenance.verifyContentApprovalSignature(questionId, evidence.approval),
      true,
      'the approval is signed for this row and this exact content'
    );
    assert.equal(evidence.documentId, orphanId, 'the stale identity is preserved, not rewritten');
    assert.equal(await approvalAudits(questionId), auditsBefore + 1, 'a successful approval is audited');
  });

  // ---------------------------------------- (5) the same document uploaded again

  await t.test('the same content can be approved again; re-uploading the same bytes is just a new document row', async () => {
    const reuploaded = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/cmq-source-documents`,
      { fileName: 'physics-final.pdf', dataBase64: pdf.toString('base64') },
      owner.token
    );
    assert.equal(reuploaded.status, 201, JSON.stringify(reuploaded.body));
    const freshId = reuploaded.body.document.id as string;
    assert.notEqual(freshId, documentId, 'the deleted row is not resurrected; the same bytes are a new row');
    assert.equal(reuploaded.body.document.fileHash, pdfHash, 'the bytes are exactly the ones the question was read from');

    // Whatever rows the document store holds, the approval itself depends only
    // on the teacher's decision about the complete question: clearing it and
    // approving again records a fresh, verifiable approval for the same content.
    await clearApproval(questionId);
    const auditsBefore = await approvalAudits(questionId);
    const approved = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { approveSource: true }, owner.token);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));

    const evidence = await evidenceOf(questionId);
    assert.ok(evidence.approval, 'the approval was recorded again');
    assert.equal(evidence.approval.by, owner.userId);
    assert.equal(
      provenance.verifyContentApprovalSignature(questionId, evidence.approval),
      true,
      'the new approval is signed for this row and this exact content'
    );
    assert.equal(await approvalAudits(questionId), auditsBefore + 1, 'the successful re-approval is audited');
  });
});
