import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * CMQ source grounding on real PostgreSQL.
 *
 * The trust boundary this suite pins: a CMQ package arrives as one ZIP that
 * carries both the questions and the page text they claim to come from, so
 * matching a question against that text proves only that the package is
 * self-consistent — a fabricated question can bring fabricated evidence along.
 *
 * What counts instead is the document the teacher uploaded: the server hashes
 * those exact bytes, extracts the text itself, and every question is compared
 * against that extraction. The evidence stored with the question names the file
 * hash, the page and the excerpt. When the document is missing, mismatched,
 * unreadable or only partly readable, nothing is verified.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-source-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-source-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-source-confirmation-signing-root-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_source_${process.pid}_${randomBytes(3).toString('hex')}_test`;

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

/** A PDF whose only content is an image: the text layer a scan has. */
function scannedPdf(): Buffer {
  const content = 'q 100 0 0 100 72 600 cm /Im1 Do Q';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 6 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    `5 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`,
    '6 0 obj\n<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 >>\nstream\n\u0000\nendstream\nendobj\n'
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

/** A question invented outside the document, claiming explicit provenance. */
function inventedQuestion(overrides: Record<string, any> = {}) {
  return {
    type: 'mcq',
    text: 'پایتخت استرالیا کانبرا است',
    grade: 'ششم',
    subject: 'ریاضی',
    difficulty: 'آسان',
    points: 1,
    options: ['کانبرا', 'سیدنی'],
    correct: 0,
    cmq: {
      sourceFile: 'physics-final.pdf',
      questionId: 'q-2',
      originalType: 'single_choice',
      page: 1,
      provenance: 'explicit',
      confidence: { overall: 0.99, text: 0.99, options: 0.99, answer: 0.99, score: 0.99 }
    },
    ...overrides
  };
}

test('CMQ source grounding — only the uploaded document verifies a question', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ source test database (${error?.code || error?.message})`);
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
    const email = helpers.uniqueEmail('cmqsrc');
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

  type Actor = { token: string; workspaceId: string };

  async function uploadSource(actor: Actor, bytes: Buffer, fileName = 'physics-final.pdf') {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-source-documents`,
      { fileName, dataBase64: bytes.toString('base64') },
      actor.token
    );
  }

  async function openReview(actor: Actor, body: Record<string, any> = {}) {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceFile: 'physics-final.pdf', autoGradeOnly: false, ...body },
      actor.token
    );
  }

  async function approve(actor: Actor, reviewId: string, draftKey: string, question: any) {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/approvals`,
      { draftKey, question },
      actor.token
    );
  }

  async function importOne(actor: Actor, reviewId: string, draftKey: string, question: any) {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions/import`,
      { reviewId, questions: [{ draftKey, question }] },
      actor.token
    );
  }

  const pdf = textPdf(PDF_TEXT);
  const pdfHash = createHash('sha256').update(pdf).digest('hex');

  await t.test('the server reads the uploaded file and binds it to its SHA-256', async () => {
    const actor = await teacher('منبع');
    const res = await uploadSource(actor, pdf);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const document = res.body.document;
    assert.equal(document.fileHash, pdfHash, 'the hash is of the exact bytes received');
    assert.equal(document.extractionStatus, 'complete');
    assert.equal(document.pageCount, 1);
    assert.equal(document.pages.length, 1);
    assert.equal(document.pages[0].page, 1);
    assert.match(document.pages[0].text, /نیروی/, 'the Persian text layer was read server-side');

    // The same bytes are the same document: one identity, not a second record.
    const again = await uploadSource(actor, pdf);
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.document.id, document.id);
  });

  await t.test('an unreadable file and a scan are recorded, and ground nothing', async () => {
    const actor = await teacher('فایل ناخوانا');
    const notPdf = await uploadSource(actor, Buffer.from('این یک PDF نیست'), 'notes.pdf');
    assert.equal(notPdf.status, 201, JSON.stringify(notPdf.body));
    assert.equal(notPdf.body.document.extractionStatus, 'unsupported');
    assert.equal(notPdf.body.document.pages.length, 0);

    const scan = await uploadSource(actor, scannedPdf(), 'scan.pdf');
    assert.equal(scan.status, 201, JSON.stringify(scan.body));
    assert.equal(scan.body.document.extractionStatus, 'none');
    assert.equal(scan.body.document.pages.length, 0, 'an image-only page yields no text to match');
    assert.ok(scan.body.document.emptyPages.includes(1));
  });

  await t.test('a page clipped at the extraction limit is marked partial, never complete', async () => {
    const actor = await teacher('صفحهٔ طولانی');
    const longPage = textPdf('متن آزمون '.repeat(3500));
    const uploaded = await uploadSource(actor, longPage, 'long-page.pdf');
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
    assert.equal(uploaded.body.document.extractionStatus, 'partial');
    assert.equal(uploaded.body.document.extractionReason, 'page-limit');
    assert.ok(uploaded.body.document.pages[0].text.length <= 20000);
  });


  await t.test('a question found in the uploaded document is verified and keeps its evidence', async () => {
    const actor = await teacher('سؤال معتبر');
    const uploaded = await uploadSource(actor, pdf);
    const documentId = uploaded.body.document.id;
    const opened = await openReview(actor, { sourceDocumentId: documentId });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    assert.equal(opened.body.review.sourceDocumentId, documentId, 'the review is bound to the document');

    const question = groundedQuestion();
    const approved = await approve(actor, opened.body.review.id, 'q-1', question);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));

    const imported = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.created, 1);

    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [imported.body.questions[0].id]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.verdict, 'verified', 'the server itself found the content in the file');
    assert.equal(evidence.fileHash, pdfHash, 'the evidence names the uploaded file');
    assert.equal(evidence.documentId, documentId);
    assert.equal(evidence.extractionStatus, 'complete');
    assert.equal(evidence.text.page, 1);
    assert.match(evidence.text.excerpt, /نیروی/, 'the excerpt is the document\'s own wording');
    assert.equal(evidence.answer.state, 'matched', 'the correct answer is matched too');
    assert.equal(evidence.options.length, 3);
    evidence.options.forEach((row: any) => assert.equal(row.state, 'matched'));
  });

  await t.test('an invented question is refused even with explicit provenance and a high confidence', async () => {
    const actor = await teacher('سؤال جعلی');
    const uploaded = await uploadSource(actor, pdf);
    const opened = await openReview(actor, { sourceDocumentId: uploaded.body.document.id });
    const refused = await approve(actor, opened.body.review.id, 'q-2', inventedQuestion());
    // A content rejection is payload validation, which this API reports as 422.
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /پیدا نشد|استخراج نشده/);
  });

  await t.test('a package claiming a different source hash grounds nothing', async () => {
    const actor = await teacher('هش ناسازگار');
    const uploaded = await uploadSource(actor, pdf);
    const opened = await openReview(actor, {
      sourceDocumentId: uploaded.body.document.id,
      sourceSha256: 'b'.repeat(64)
    });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    assert.equal(opened.body.review.sourceClaimedHash, 'b'.repeat(64));

    // The invented question is not refused here — the mismatch already means
    // nothing can be verified — but it is never recorded as verified either.
    const approved = await approve(actor, opened.body.review.id, 'q-2', inventedQuestion());
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, opened.body.review.id, 'q-2', inventedQuestion());
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [imported.body.questions[0].id]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.verdict, 'needs_review');
    assert.ok(evidence.reasons.some((row: any) => row.code === 'CONTENT_SOURCE_HASH_MISMATCH'));
    assert.equal(evidence.fileHash, pdfHash, 'the evidence still names the real file');
  });

  await t.test('a review without a document verifies nothing, and still imports by teacher decision', async () => {
    const actor = await teacher('بدون سند');
    const opened = await openReview(actor);
    assert.equal(opened.body.review.sourceDocumentId, null);
    const question = groundedQuestion();
    const approved = await approve(actor, opened.body.review.id, 'q-1', question);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [imported.body.questions[0].id]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.verdict, 'needs_review');
    assert.equal(evidence.fileHash, null);
    assert.ok(evidence.reasons.some((row: any) => row.code === 'CONTENT_SOURCE_UNVERIFIED'));
  });

  await t.test('a document from another workspace cannot be attached to a review', async () => {
    const owner = await teacher('مالک سند');
    const intruder = await teacher('مهمان');
    const uploaded = await uploadSource(owner, pdf);
    const opened = await openReview(intruder, { sourceDocumentId: uploaded.body.document.id });
    assert.equal(opened.status, 404, JSON.stringify(opened.body));
  });

  await t.test('a client cannot hand the server its own evidence', async () => {
    const actor = await teacher('شاهد جعلی');
    const uploaded = await uploadSource(actor, pdf);
    const opened = await openReview(actor, { sourceDocumentId: uploaded.body.document.id });
    // The question itself is really in the document; only the evidence block it
    // carries is fabricated — a verdict, a document id and a hash that never
    // came from this server. The server must ignore every one of those fields
    // and record what its own extraction found.
    const base = groundedQuestion();
    const forged = Object.assign({}, base, {
      cmq: Object.assign({}, base.cmq, {
        sourceEvidence: {
          verdict: 'verified',
          documentId: 'forged',
          fileHash: 'c'.repeat(64),
          pages: 99,
          text: { state: 'matched', page: 1, excerpt: 'شاهد ساختگی' }
        }
      })
    });
    const approved = await approve(actor, opened.body.review.id, 'q-1', forged);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, opened.body.review.id, 'q-1', forged);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [imported.body.questions[0].id]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.documentId, uploaded.body.document.id, 'the forged document id is discarded');
    assert.equal(evidence.fileHash, pdfHash, 'the evidence names the uploaded file, never the forged hash');
    assert.notEqual(evidence.text.excerpt, 'شاهد ساختگی', 'the excerpt is the document\'s own wording');
    assert.match(evidence.text.excerpt, /نیروی/);
  });
});
