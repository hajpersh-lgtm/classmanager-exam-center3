import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * CMQ source evidence across edits.
 *
 * A question that was grounded once names the document it was read from and the
 * SHA-256 of exactly those bytes. That record is history: an edit opens no
 * document at all — no file is loaded, extracted or compared with the content —
 * so an edit has no new verdict to record and the stored one is never recomputed
 * or replaced. Deleting the document row, or naming a document of another
 * workspace, therefore changes nothing the edit reads.
 *
 * What is pinned here, against real PostgreSQL:
 *
 *  - an administrative edit that leaves the reviewed content alone keeps the
 *    document, the file hash, the excerpts, the verdict and the teacher's
 *    approval;
 *  - an edit that really changes the content keeps that whole record as history,
 *    re-binds only the content fingerprint and gives up the approval, so the
 *    question has to be approved again;
 *  - deleting the source document row erases neither the document id nor the
 *    file hash, and the verdict is not replaced by an unsourced result;
 *  - a document belonging to another workspace is neither read nor needed: the
 *    edit and the re-approval both work and the record is untouched;
 *  - a re-approval issues a signature that verifies for this question row and
 *    exactly this content, and is audited as the teacher's decision;
 *  - a question outside the CMQ flow is untouched by any of it.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-edit-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-edit-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-edit-confirmation-signing-root-2026';
const BOOTSTRAP_SECRET = 'cmq-edit-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_edit_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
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

test('CMQ source evidence survives edits that do not re-read the document', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ edit test database (${error?.code || error?.message})`);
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
    const email = helpers.uniqueEmail('cmqedit');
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

  const state = { adminToken: '', adminPassword: 'CmqEditAdmin123!' };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر محتوا', email: helpers.uniqueEmail('cmq-edit-admin'), password: 'BootstrapSecret12345!' },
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
    const granted = await helpers.api(ctx, 'POST', '/admin/reauth', {
      password: state.adminPassword,
      scope: 'question.moderate'
    }, state.adminToken);
    assert.equal(granted.status, 201, JSON.stringify(granted.body));
    return granted.body.token as string;
  }

  async function adminPatch(id: string, body: Record<string, any>) {
    return helpers.api(ctx, 'PATCH', `/admin/questions/${id}`, body, state.adminToken, {
      'x-admin-reauth': await grant()
    });
  }

  async function evidenceOf(id: string) {
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [id]);
    return rows[0].payload.cmq && rows[0].payload.cmq.sourceEvidence;
  }

  async function payloadOf(id: string) {
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [id]);
    return rows[0].payload;
  }

  /** How many teacher approvals this question is audited for. */
  async function approvalAudits(id: string): Promise<number> {
    const rows = await ctx.dataSource.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'cmq.question_approved' AND entity_id = $1`,
      [id]
    );
    return rows[0].n;
  }

  const provenance = await import('../modules/questions/cmq-provenance');
  const { questionContentFingerprint } = await import('../modules/questions/cmq-import-approval');
  const pdf = textPdf(PDF_TEXT);
  const pdfHash = createHash('sha256').update(pdf).digest('hex');

  // -------------------------------------------------------------- fixtures

  const owner = await teacher('مالک سؤال');
  await bootstrapAdmin();

  const uploaded = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/cmq-source-documents`,
    { fileName: 'physics-final.pdf', dataBase64: pdf.toString('base64') },
    owner.token
  );
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  const documentId = uploaded.body.document.id as string;

  const opened = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/cmq-reviews`,
    { sourceFile: 'physics-final.pdf', sourceDocumentId: documentId },
    owner.token
  );
  assert.equal(opened.status, 201, JSON.stringify(opened.body));

  const question = groundedQuestion();
  const approved = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/cmq-reviews/${opened.body.review.id}/approvals`,
    { draftKey: 'q-1', question },
    owner.token
  );
  assert.equal(approved.status, 201, JSON.stringify(approved.body));

  const imported = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/questions/import`,
    { reviewId: opened.body.review.id, questions: [{ draftKey: 'q-1', question }] },
    owner.token
  );
  assert.equal(imported.status, 201, JSON.stringify(imported.body));
  assert.equal(imported.body.created, 1);
  const questionId = imported.body.questions[0].id as string;

  const initial = await evidenceOf(questionId);
  assert.equal(initial.verdict, 'verified', 'the imported question is grounded in the uploaded file');
  assert.equal(initial.documentId, documentId);
  assert.equal(initial.fileHash, pdfHash);
  assert.ok(initial.approval, 'the teacher approved the content at import');

  // ------------------------------------------------ (a) ordinary admin edit

  await t.test('an administrative edit that leaves the content alone keeps document, verdict and approval', async () => {
    const edited = await adminPatch(questionId, { tags: ['مرور'] });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const evidence = await evidenceOf(questionId);
    assert.equal(evidence.documentId, documentId, 'the document the question was read from is kept');
    assert.equal(evidence.fileHash, pdfHash, 'the hash of the exact bytes is kept');
    assert.equal(evidence.verdict, 'verified', 'the verdict the document settled is kept');
    assert.equal(evidence.extractionStatus, 'complete');
    assert.equal(evidence.text.page, 1);
    assert.match(evidence.text.excerpt, /نیروی/, 'the excerpts still come from the document');
    assert.ok(evidence.approval, 'the teacher approval is not dropped by a metadata edit');
    assert.equal(evidence.approval.by, owner.userId);
    assert.equal(evidence.contentFingerprint, initial.contentFingerprint, 'the reviewed content did not change');
  });

  // --------------------------------------------- (b) real content change

  await t.test('a real content change keeps the record as history and drops the approval', async () => {
    const edited = await adminPatch(questionId, { points: 3 });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const evidence = await evidenceOf(questionId);
    assert.equal(evidence.documentId, documentId, 'the source document is still named');
    assert.equal(evidence.fileHash, pdfHash, 'the source file hash is still named');
    assert.equal(evidence.extractionStatus, 'complete');
    assert.equal(evidence.pages, 1);
    assert.notEqual(evidence.contentFingerprint, initial.contentFingerprint, 'the reviewed content changed');
    assert.ok(!evidence.approval, 'an approval belongs to one exact content');
    // No document was opened for this edit, so the verdict is not recomputed: it
    // stays the record of what the file settled when it was read.
    assert.equal(evidence.verdict, 'verified', 'the verdict is history and an edit never recomputes it');
  });

  // --------------------------------------------- (d) teacher re-approval

  await t.test('a re-approval opens no document, is signed and is audited as the teacher decision', async () => {
    const reapproved = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { approveSource: true }, owner.token);
    assert.equal(reapproved.status, 200, JSON.stringify(reapproved.body));

    const evidence = await evidenceOf(questionId);
    assert.equal(evidence.verdict, 'verified', 'the re-approval recomputes no verdict');
    assert.equal(evidence.documentId, documentId);
    assert.ok(evidence.approval, 'the explicit re-approval was recorded');
    assert.equal(evidence.approval.by, owner.userId);
    assert.equal(evidence.approval.contentFingerprint, evidence.contentFingerprint);
    assert.equal(
      evidence.contentFingerprint,
      questionContentFingerprint(await payloadOf(questionId)),
      'the fingerprint the approval names is the fingerprint of the stored content'
    );
    assert.equal(
      provenance.verifyContentApprovalSignature(questionId, evidence.approval),
      true,
      'the approval is signed for this question row and this exact content'
    );

    // The audit trail names the teacher's decision about the question, and the
    // content it was given for — not a document match.
    assert.equal(await approvalAudits(questionId), 1, 'the decision is audited exactly once');
    const events = await ctx.dataSource.query(
      `SELECT metadata FROM audit_events WHERE action = 'cmq.question_approved' AND entity_id = $1`,
      [questionId]
    );
    assert.equal(events[0].metadata.decision, 'approved');
    assert.equal(events[0].metadata.contentFingerprint, evidence.contentFingerprint);
  });

  // ----------------------------------- (c) the source document row is gone

  await t.test('deleting the source document row does not erase the document id or the file hash', async () => {
    const before = await evidenceOf(questionId);
    await ctx.dataSource.query('DELETE FROM cmq_source_documents WHERE id = $1', [documentId]);
    const gone = await ctx.dataSource.query('SELECT count(*)::int AS n FROM cmq_source_documents WHERE id = $1', [documentId]);
    assert.equal(gone[0].n, 0, 'the document row is really gone');

    // An edit that leaves the reviewed content alone keeps the stored evidence
    // whole: nothing was re-read that could contradict it.
    const sameContent = await adminPatch(questionId, { tags: ['مرور', 'دوباره'] });
    assert.equal(sameContent.status, 200, JSON.stringify(sameContent.body));
    const kept = await evidenceOf(questionId);
    assert.equal(kept.documentId, documentId, 'the document id is not wiped by an edit that can not re-read it');
    assert.equal(kept.fileHash, pdfHash, 'the file hash is not wiped either');
    assert.equal(kept.contentFingerprint, before.contentFingerprint, 'the reviewed content did not change');
    assert.equal(kept.verdict, before.verdict, 'the settled verdict is not replaced by an unsourced result');
    assert.ok(kept.approval, 'the approval still describes this exact content');

    // An edit that really changes the content keeps the source identity but
    // gives up the verdict and the approval: the document was never re-read.
    const changed = await adminPatch(questionId, { points: 4 });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const evidence = await evidenceOf(questionId);
    assert.equal(evidence.documentId, documentId, 'the document id survives a content edit too');
    assert.equal(evidence.fileHash, pdfHash, 'so does the file hash');
    assert.equal(evidence.extractionStatus, 'complete');
    assert.equal(evidence.pages, 1);
    assert.ok(!evidence.approval, 'an approval belongs to one exact content');
    assert.equal(evidence.verdict, 'verified', 'a deleted document does not downgrade a record the edit never read');
  });

  // --------------------- (e) the document belongs to another workspace

  await t.test('a document of another workspace is neither read nor needed by an edit or its approval', async () => {
    // A second workspace uploads its own document and the question below names
    // it — what a question moved between workspaces looks like: the evidence
    // keeps the sender's document id, and this workspace can not read it.
    const other = await teacher('مالک دیگر');
    const foreign = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${other.workspaceId}/cmq-source-documents`,
      { fileName: 'foreign-source.pdf', dataBase64: pdf.toString('base64') },
      other.token
    );
    assert.equal(foreign.status, 201, JSON.stringify(foreign.body));
    const foreignDocumentId = foreign.body.document.id as string;

    const before = await payloadOf(questionId);
    before.cmq.sourceEvidence.documentId = foreignDocumentId;
    await ctx.dataSource.query('UPDATE questions SET payload = $2::jsonb WHERE id = $1', [questionId, JSON.stringify(before)]);
    assert.equal((await evidenceOf(questionId)).documentId, foreignDocumentId);

    const edited = await adminPatch(questionId, { points: 5 });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    const editedEvidence = await evidenceOf(questionId);
    assert.equal(editedEvidence.documentId, foreignDocumentId, 'the identity the question carries is kept as it stands');
    assert.equal(editedEvidence.fileHash, pdfHash, 'so is the hash of the bytes it was read from');
    assert.equal(editedEvidence.verdict, 'verified', 'an unreadable document is no reason to recompute a verdict');
    assert.ok(!editedEvidence.approval, 'the approval still falls with the content it was given for');

    const reapproved = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { approveSource: true }, owner.token);
    assert.equal(reapproved.status, 200, JSON.stringify(reapproved.body));
    const evidence = await evidenceOf(questionId);
    assert.ok(evidence.approval, 'the teacher approves the content without reaching for the document');
    assert.equal(
      provenance.verifyContentApprovalSignature(questionId, evidence.approval),
      true,
      'the approval is signed for this row and this exact content'
    );
    assert.equal(evidence.contentFingerprint, questionContentFingerprint(await payloadOf(questionId)));

    // The other workspace's document is untouched and still belongs to it.
    const rows = await ctx.dataSource.query('SELECT workspace_id FROM cmq_source_documents WHERE id = $1', [foreignDocumentId]);
    assert.equal(rows.length, 1, 'the other workspace document is neither copied nor consumed');
    assert.equal(rows[0].workspace_id, other.workspaceId);
  });

  // --------------------------------------------- a question outside CMQ

  await t.test('an ordinary question is not affected', async () => {
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      {
        type: 'mcq',
        text: 'حاصل ۲+۲ چند است؟',
        options: ['۳', '۴'],
        correct: 1,
        points: 2,
        grade: 'ششم',
        subject: 'ریاضی',
        chapter: 'عدد',
        topic: 'جمع'
      },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const plainId = created.body.id as string;

    const edited = await adminPatch(plainId, { points: 3 });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [plainId]);
    assert.equal(rows[0].payload.points, 3);
    assert.equal(rows[0].payload.cmq, undefined, 'no CMQ block is invented for an ordinary question');
  });
});
