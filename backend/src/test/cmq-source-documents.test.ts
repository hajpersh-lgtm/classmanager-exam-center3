import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { extractPdfText, MAX_PDF_PAGES } from '../common/pdf-text';

// The repository's own ZIP writer, so the packages this suite validates are real
// archives rather than a hand-rolled imitation of one.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildZip, entry } = require(path.join(__dirname, '../../../tests/support/zip.js'));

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
 * unreadable or only partly readable, nothing is verified — and the verdict
 * records exactly that. What the verdict no longer does is gate: the approval
 * is the teacher's decision about a complete question, so the routes refuse an
 * incomplete or block-less draft and an import with no approval bound to the
 * exact reviewed content — never a mismatched or missing document.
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

/** A page-tree-only PDF used to prove the page limit is enforced before extraction. */
function manyPagePdf(count: number): Buffer {
  const kids = Array.from({ length: count }, (_, index) => `${index + 3} 0 R`).join(' ');
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${count} >>\nendobj\n`,
    ...Array.from({ length: count }, (_, index) =>
      `${index + 3} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n`
    )
  ];
  return Buffer.from(`%PDF-1.4\n${objects.join('')}trailer\n<< /Root 1 0 R >>\n%%EOF\n`, 'latin1');
}

test('PDF page limits are enforced before any page content is extracted', () => {
  assert.throws(() => extractPdfText(manyPagePdf(MAX_PDF_PAGES + 1)), /PDF_TOO_MANY_PAGES/);
});

/**
 * The extractor never opens or runs PDF actions. Active-action metadata is
 * retained as inert input while the bounded parser reads only page text.
 */
test('PDF action markers do not block safe, non-executing text extraction', () => {
  const ordinary = textPdf('متن آموزشی قابل استخراج');
  const withActionMetadata = ordinary
    .toString('latin1')
    .replace(
      '/Type /Catalog /Pages 2 0 R',
      '/Type /Catalog /Pages 2 0 R /OpenAction 6 0 R'
    )
    .replace(
      'trailer\\n',
      '6 0 obj\\n<< /Type /Action /S /JavaScript /JS (app.alert("ignored")) >>\\nendobj\\ntrailer\\n'
    );
  const result = extractPdfText(Buffer.from(withActionMetadata, 'latin1'));
  assert.equal(result.pageCount, 1);
  assert.match(result.pages[0].text, /متن آموزشی قابل استخراج/);
});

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
  // The same engine the server uses, so the verdict asserted on a package here
  // is the one the server itself computes for it.
  const { shared } = await import('../shared/engine');
  await t.test('media not proved by the PDF can never be approved as CMQ content', () => {
    const question = groundedQuestion();
    const result = shared.cmq.evaluateContent(
      {
        text: question.text,
        type: question.type,
        options: question.options,
        correct: question.correct,
        page: 1,
        provenance: 'explicit',
        mediaUrl: 'https://example.invalid/unverified-image.png',
        assets: []
      },
      {
        pageCount: 1,
        source: {
          documentId: 'doc-1',
          fileHash: 'a'.repeat(64),
          extractionStatus: 'complete',
          pageCount: 1,
          pages: [{ page: 1, text: PDF_TEXT }]
        }
      }
    );
    assert.equal(result.verdict, 'needs_review');
    assert.ok(result.reasons.some((row: any) => row.code === 'CONTENT_MEDIA_NOT_VERIFIED'));
    assert.equal(shared.cmq.canApproveContent(result), false, 'teacher approval cannot replace missing media evidence');
  });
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

  async function revoke(actor: Actor, reviewId: string, draftKey: string) {
    return helpers.api(
      ctx,
      'DELETE',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/approvals/${draftKey}`,
      undefined,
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

  /** The descriptor the server grounds against, as the document route reports it. */
  function documentSource(document: any) {
    return {
      documentId: document.id,
      fileHash: document.fileHash,
      fileName: document.fileName,
      extractionStatus: document.extractionStatus,
      pageCount: document.pageCount,
      pages: document.pages,
      emptyPages: document.emptyPages
    };
  }

  /**
   * A real CMQ package — the ZIP a teacher's exporter writes — carrying these
   * questions and the page text the package claims they came from.
   */
  function cmqPackage(questions: any[], source: Record<string, any>): Buffer {
    return buildZip([
      entry(
        'manifest.json',
        JSON.stringify({
          format: 'classmanager-cmq',
          schemaVersion: '1.0.0',
          createdAt: '2026-01-01T00:00:00.000Z',
          generator: 'cmq-source-documents-suite',
          source,
          questionCount: questions.length
        })
      ),
      entry('questions.json', JSON.stringify({ format: 'classmanager-cmq', schemaVersion: '1.0.0', questions }))
    ]);
  }

  /** `groundedQuestion` in package form: word for word the uploaded PDF's own. */
  function packageGroundedQuestion() {
    return {
      id: 'q-1',
      number: '1',
      type: 'single_choice',
      text: 'نیروی وارد بر جسم برابر است با',
      options: [
        { id: 'a', text: 'جرم ضربدر شتاب' },
        { id: 'b', text: 'جرم تقسیم بر شتاب' },
        { id: 'c', text: 'شتاب تقسیم بر جرم' }
      ],
      answer: { value: 'a', provenance: 'explicit' },
      score: 2,
      subject: 'ریاضی',
      difficulty: 'easy',
      page: 1,
      confidence: { overall: 0.93, text: 0.95, options: 0.92, answer: 0.9, score: 0.88 },
      warnings: []
    };
  }

  /** `inventedQuestion` in package form: text the uploaded PDF never contains. */
  function packageInventedQuestion() {
    return {
      id: 'q-2',
      number: '2',
      type: 'single_choice',
      text: 'پایتخت استرالیا کانبرا است',
      options: [
        { id: 'a', text: 'کانبرا' },
        { id: 'b', text: 'سیدنی' }
      ],
      answer: { value: 'a', provenance: 'explicit' },
      score: 1,
      subject: 'ریاضی',
      difficulty: 'easy',
      page: 1,
      confidence: { overall: 0.99, text: 0.99, options: 0.99, answer: 0.99, score: 0.99 },
      warnings: []
    };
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

  await t.test('an invented question is refused while it is incomplete, and approved only by the teacher', async () => {
    const actor = await teacher('سؤال جعلی');
    const uploaded = await uploadSource(actor, pdf);
    const opened = await openReview(actor, { sourceDocumentId: uploaded.body.document.id });
    // The package's own claims — explicit provenance, maximum confidence — are
    // not what the approval route reads. The question is missing a mandatory
    // field (فصل یا مبحث), and an incomplete question is refused outright,
    // with or without a document that contains it.
    const refused = await approve(actor, opened.body.review.id, 'q-2', inventedQuestion());
    // An incomplete draft is payload validation, which this API reports as 422.
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /کامل نیست/);
    assert.match(String(refused.body.error?.message || ''), /فصل یا مبحث/);
    // Without an approval there is nothing to import either.
    const notImported = await importOne(actor, opened.body.review.id, 'q-2', inventedQuestion());
    assert.equal(notImported.status, 403, JSON.stringify(notImported.body));

    // Completing the draft is the teacher's own decision, and the decision no
    // longer reads the document at all: the same invented question, which the
    // uploaded PDF never contains, is approved and imported once it is
    // complete. The verdict the server computed — that the document does not
    // contain this text — is still recorded on the row; it just gates nothing.
    const completed = inventedQuestion({ chapter: 'فصل اول' });
    const approved = await approve(actor, opened.body.review.id, 'q-2', completed);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, opened.body.review.id, 'q-2', completed);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.verdict, 'rejected', 'the server still records that the document lacks this text');
    assert.ok(evidence.approval, 'the recorded approval is the teacher’s, not the verdict’s');
    assert.equal(evidence.approval.by, actor.userId);
  });

  await t.test('a package claiming a different source hash is recorded as unverified, and the approval still binds to the exact reviewed content', async () => {
    const actor = await teacher('هش ناسازگار');
    const uploaded = await uploadSource(actor, pdf);
    const opened = await openReview(actor, {
      sourceDocumentId: uploaded.body.document.id,
      sourceSha256: 'b'.repeat(64)
    });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    assert.equal(opened.body.review.sourceClaimedHash, 'b'.repeat(64));

    // The claimed hash no longer decides anything by itself: what the gate
    // reads is the teacher's approval of a complete draft. Before that approval
    // exists the import is refused, so nothing reaches the bank unapproved.
    const unapproved = await importOne(actor, opened.body.review.id, 'q-1', groundedQuestion());
    assert.equal(unapproved.status, 403, JSON.stringify(unapproved.body));
    const before = await ctx.dataSource.query('SELECT count(*)::int AS n FROM questions WHERE workspace_id = $1', [
      actor.workspaceId
    ]);
    assert.equal(before[0].n, 0, 'nothing reached the question bank');

    // The teacher approves the draft exactly as submitted. The package's hash
    // claim disagrees with the uploaded file, and the server records that
    // disagreement in the stored verdict — but the verdict gates nothing, so
    // the approval goes through.
    const approved = await approve(actor, opened.body.review.id, 'q-1', groundedQuestion());
    assert.equal(approved.status, 201, JSON.stringify(approved.body));

    // What the approval does bind to is the exact reviewed content: the same
    // draft key sent with different content after the approval is refused
    // before anything is written, and the approval survives to import the
    // draft the teacher actually reviewed.
    const changed = groundedQuestion({ points: 3 });
    const refused = await importOne(actor, opened.body.review.id, 'q-1', changed);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید تغییر کرده/);

    const imported = await importOne(actor, opened.body.review.id, 'q-1', groundedQuestion());
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT count(*)::int AS n FROM questions WHERE workspace_id = $1', [
      actor.workspaceId
    ]);
    assert.equal(rows[0].n, 1, 'only the reviewed draft entered the question bank');

    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    const evidence = stored[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.verdict, 'needs_review', 'the mismatch is recorded, never rewarded with «verified»');
    assert.ok(evidence.reasons.some((row: any) => row.code === 'CONTENT_SOURCE_HASH_MISMATCH'));
    assert.equal(evidence.fileHash, pdfHash, 'the evidence still names the file that was really uploaded');
    assert.equal(evidence.approval.by, actor.userId, 'the approval is the teacher’s, not the package’s');
  });

  await t.test('a review without a document grounds nothing, and the gate is still the teacher’s approval', async () => {
    const actor = await teacher('بدون سند');
    const opened = await openReview(actor);
    assert.equal(opened.body.review.sourceDocumentId, null);
    const question = groundedQuestion();
    // Without an approval the import is refused: nothing reaches the bank
    // unapproved, with or without a document.
    const unapproved = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(unapproved.status, 403, JSON.stringify(unapproved.body));

    // The approval no longer needs a document either: the teacher's decision
    // about a complete draft is what the gate reads. The review's lack of a
    // document is still recorded — the stored verdict says nothing was
    // grounded — but it stops nothing.
    const approved = await approve(actor, opened.body.review.id, 'q-1', question);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.verdict, 'needs_review', 'with no document nothing was grounded, and that is what is stored');
    assert.equal(evidence.documentId, null);
    assert.equal(evidence.fileHash, null);
    assert.equal(evidence.approval.by, actor.userId, 'the approval is the teacher’s, recorded without any document');
  });

  await t.test('a deleted document does not void the approval it was never a condition of', async () => {
    const actor = await teacher('سند حذف‌شده');
    const uploaded = await uploadSource(actor, pdf);
    const documentId = uploaded.body.document.id;
    const opened = await openReview(actor, { sourceDocumentId: documentId });
    const question = groundedQuestion();
    const approved = await approve(actor, opened.body.review.id, 'q-1', question);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));

    // The document is removed after the approval. The review keeps its session
    // but no longer names a source (ON DELETE SET NULL). The teacher's approval
    // is a decision about the content they reviewed, and the grounding evidence
    // is history that travels beside it: losing the file changes what the row
    // can say about its origin, never whether the approval still authorizes the
    // import.
    await ctx.dataSource.query('DELETE FROM cmq_source_documents WHERE id = $1', [documentId]);
    const review = await ctx.dataSource.query('SELECT source_document_id FROM cmq_import_reviews WHERE id = $1', [
      opened.body.review.id
    ]);
    assert.equal(review[0].source_document_id, null, 'the session survives without a dangling document reference');

    const imported = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    const evidence = stored[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.documentId, null, 'the row carries the grounding it really has');
    assert.equal(evidence.approval.by, actor.userId, 'the approval the import was authorized by is recorded on the row');
    assert.match(String(evidence.approval.signature || ''), /^[a-f0-9]{64}$/, 'and it is signed by the server');
    const after = await ctx.dataSource.query('SELECT count(*)::int AS n FROM questions WHERE workspace_id = $1', [
      actor.workspaceId
    ]);
    assert.equal(after[0].n, 1, 'the approved question entered the bank');
  });

  await t.test('a collaborator without a manager role can neither read nor attach a source document', async () => {
    const owner = await teacher('مالک');
    const collaborator = await teacher('همکار');
    const uploaded = await uploadSource(owner, pdf);
    const documentId = uploaded.body.document.id;
    // A real membership in the owner's workspace, with the assistant role the
    // workspace API itself accepts.
    await ctx.dataSource.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'assistant', 'active')`,
      [owner.workspaceId, collaborator.userId]
    );

    const read = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${owner.workspaceId}/cmq-source-documents/${documentId}`,
      undefined,
      collaborator.token
    );
    assert.equal(read.status, 403, JSON.stringify(read.body));

    const attach = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/cmq-reviews`,
      { sourceFile: 'physics-final.pdf', sourceDocumentId: documentId },
      collaborator.token
    );
    assert.equal(attach.status, 403, JSON.stringify(attach.body));

    const upload = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/cmq-source-documents`,
      { fileName: 'own.pdf', dataBase64: pdf.toString('base64') },
      collaborator.token
    );
    assert.equal(upload.status, 403, JSON.stringify(upload.body));

    // The owner of the workspace still reaches the same document.
    const ownerRead = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${owner.workspaceId}/cmq-source-documents/${documentId}`,
      undefined,
      owner.token
    );
    assert.equal(ownerRead.status, 200, JSON.stringify(ownerRead.body));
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

  await t.test('a self-consistent package that ships fabricated page text in manifest.source.pages is not verified', async () => {
    const actor = await teacher('صفحات ساختگی');
    const uploaded = await uploadSource(actor, pdf);
    const documentId = uploaded.body.document.id;

    // The package is consistent with itself: it carries a question the uploaded
    // file never contains, and a «source page» that holds the question, its
    // options and its answer — so matching the question against the package's
    // own text would say «verified». It even claims the hash of the file that
    // was really uploaded.
    const fabricated =
      'پایتخت استرالیا کانبرا است و در سال ۱۹۱۳ بنیان گذاشته شد. گزینه‌ها: کانبرا، سیدنی.';
    const result = await shared.cmq.validatePackage(
      cmqPackage([packageInventedQuestion()], {
        fileName: 'physics-final.pdf',
        pageCount: 1,
        sha256: pdfHash,
        pages: [{ page: 1, text: fabricated }]
      }),
      { source: documentSource(uploaded.body.document) }
    );
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    // The package is told, in its own validation report, that its page text is
    // not evidence — so the review screen can not present it as one.
    assert.ok(
      result.warnings.some((row: any) => row.code === 'SOURCE_TEXT_IGNORED'),
      'the package validation warns that its page text is ignored'
    );
    // The verdict is the uploaded PDF's, and that PDF does not contain the
    // question: nothing in the package can vouch for it.
    assert.notEqual(result.questions[0].content.verdict, 'verified', 'a self-consistent package is still not a source');
    assert.equal(result.stats.content.verified, 0);

    // The server's own routes apply the same policy the verdict reports: the
    // package's page text was never evidence, and the gate is the teacher's
    // approval of a complete draft. The invented question is incomplete, so
    // the approval is refused outright — and with no approval the import is
    // refused too.
    const opened = await openReview(actor, { sourceDocumentId: documentId, sourceSha256: pdfHash });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const refused = await approve(actor, opened.body.review.id, 'q-2', inventedQuestion());
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /کامل نیست/);

    const notImported = await importOne(actor, opened.body.review.id, 'q-2', inventedQuestion());
    assert.equal(notImported.status, 403, 'without an approval the import is refused too');
    const empty = await ctx.dataSource.query('SELECT count(*)::int AS n FROM questions WHERE workspace_id = $1', [
      actor.workspaceId
    ]);
    assert.equal(empty[0].n, 0, 'nothing reached the question bank');

    // Completing the draft makes it the teacher's decision — and the decision
    // no longer reads the document at all. The server's own measurement is
    // still stored (the uploaded PDF does not contain this text, so the
    // verdict stays «rejected»), but it gates nothing: the approval the
    // teacher gave is what let the question in.
    const completed = inventedQuestion({ chapter: 'فصل اول' });
    const approved = await approve(actor, opened.body.review.id, 'q-2', completed);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, opened.body.review.id, 'q-2', completed);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.verdict, 'rejected', 'the fabricated page text never became evidence');
    assert.ok(evidence.approval, 'the approval is the teacher’s, recorded despite the verdict');
    assert.equal(evidence.approval.by, actor.userId);
  });

  await t.test('changing the submitted page text without changing the PDF never moves the verdict', async () => {
    const actor = await teacher('صفحات ارسالی');
    const uploaded = await uploadSource(actor, pdf);
    const documentId = uploaded.body.document.id;
    const source = documentSource(uploaded.body.document);

    // The same correct question, the same uploaded PDF, and two packages that
    // disagree with it: one denies the question, one says something unrelated.
    // Neither can move the verdict, because neither text is read as evidence.
    const variants = ['پایتخت استرالیا کانبرا است.', 'متن نامرتبط دیگری که در فایل بارگذاری‌شده نیست.'];
    const verdicts: string[] = [];
    for (const text of variants) {
      const result = await shared.cmq.validatePackage(
        cmqPackage([packageGroundedQuestion()], {
          fileName: 'physics-final.pdf',
          pageCount: 1,
          sha256: pdfHash,
          pages: [{ page: 1, text }]
        }),
        { source }
      );
      assert.equal(result.ok, true, JSON.stringify(result.errors));
      assert.ok(result.warnings.some((row: any) => row.code === 'SOURCE_TEXT_IGNORED'));
      verdicts.push(result.questions[0].content.verdict);
    }
    assert.deepEqual(verdicts, ['verified', 'verified'], 'the submitted page text does not move the verdict');

    // The server reaches that same verdict through its own routes and stores the
    // PDF's own excerpt as the evidence — nothing the package said about itself.
    const opened = await openReview(actor, { sourceDocumentId: documentId, sourceSha256: pdfHash });
    const question = groundedQuestion();
    const approved = await approve(actor, opened.body.review.id, 'q-1', question);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [imported.body.questions[0].id]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.verdict, 'verified');
    assert.equal(evidence.documentId, documentId);
    assert.equal(evidence.fileHash, pdfHash);
    assert.match(evidence.text.excerpt, /نیروی/, 'the excerpt is the PDF\'s own wording');
    assert.doesNotMatch(evidence.text.excerpt, /کانبرا/, 'nothing the submitted pages said reached the evidence');
  });

  // ---------------------------------------------------------------------------
  // The approval decision stands on the teacher, not on a file. Each case below
  // removes one thing the old policy needed — the document itself, its bytes, its
  // text, a resolvable reference to it, a verdict that agreed with the question —
  // and the teacher's approval still authorizes the import.
  // ---------------------------------------------------------------------------

  await t.test('a review with no document at all is approved and imported', async () => {
    const actor = await teacher('بدون سند');
    const opened = await openReview(actor, {});
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const question = groundedQuestion();

    const approved = await approve(actor, opened.body.review.id, 'q-1', question);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));

    const imported = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.documentId, null, 'there was no document to ground it in');
    assert.equal(evidence.approval.by, actor.userId, 'the teacher approval is recorded');
    assert.match(String(evidence.approval.signature || ''), /^[a-f0-9]{64}$/, 'and signed by the server');
  });

  await t.test('a withdrawn approval on a document-less review lets nothing into the bank', async () => {
    const actor = await teacher('پس‌گرفتن بدون سند');
    const opened = await openReview(actor, {});
    const question = groundedQuestion();
    assert.equal((await approve(actor, opened.body.review.id, 'q-1', question)).status, 201);

    // Withdrawing the approval needs no document either: it removes the only
    // thing that authorizes the import, so the draft stays out of the bank.
    const revoked = await revoke(actor, opened.body.review.id, 'q-1');
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal(revoked.body.ok, true);
    const refused = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    const rows = await ctx.dataSource.query('SELECT count(*)::int AS n FROM questions WHERE workspace_id = $1', [
      actor.workspaceId
    ]);
    assert.equal(rows[0].n, 0, 'a withdrawn approval authorizes nothing');

    // The teacher may approve the same reviewed content again; the import then
    // goes through, still without any document.
    assert.equal((await approve(actor, opened.body.review.id, 'q-1', question)).status, 201);
    const imported = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    assert.equal(stored[0].payload.cmq.sourceEvidence.documentId, null);
    assert.equal(stored[0].payload.cmq.sourceEvidence.approval.by, actor.userId);
  });

  await t.test('a document deleted before the approval does not refuse it', async () => {
    const actor = await teacher('حذف پیش از تأیید');
    const uploaded = await uploadSource(actor, pdf);
    const documentId = uploaded.body.document.id;
    const opened = await openReview(actor, { sourceDocumentId: documentId });
    await ctx.dataSource.query('DELETE FROM cmq_source_documents WHERE id = $1', [documentId]);

    const question = groundedQuestion();
    const approved = await approve(actor, opened.body.review.id, 'q-1', question);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    assert.equal(rows[0].payload.cmq.sourceEvidence.approval.by, actor.userId);
  });

  await t.test('an unreadable document grounds nothing and blocks nothing', async () => {
    const actor = await teacher('سند ناخوانا');
    const uploaded = await uploadSource(actor, Buffer.from('این یک PDF نیست'), 'notes.pdf');
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
    const document = uploaded.body.document;
    assert.notEqual(document.extractionStatus, 'complete', 'the server could not read the file');
    const opened = await openReview(actor, { sourceDocumentId: document.id });

    const question = groundedQuestion();
    const approved = await approve(actor, opened.body.review.id, 'q-1', question);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.approval.by, actor.userId);
    assert.equal(evidence.documentId, document.id, 'the history still names the file the question came from');
  });

  await t.test('a document reference this workspace can not resolve does not refuse the import', async () => {
    const owner = await teacher('مالک');
    const foreign = await teacher('فضای دیگر');
    const uploaded = await uploadSource(foreign, pdf);
    const opened = await openReview(owner, {});
    // The review names a document of another workspace: the server's own lookup
    // is workspace-scoped, so it can not read it. That must resolve to "no
    // history", never to a refused approval or import.
    await ctx.dataSource.query('UPDATE cmq_import_reviews SET source_document_id = $1 WHERE id = $2', [
      uploaded.body.document.id,
      opened.body.review.id
    ]);

    const question = groundedQuestion();
    const approved = await approve(owner, opened.body.review.id, 'q-1', question);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(owner, opened.body.review.id, 'q-1', question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.documentId, null, 'nothing was read across the workspace boundary');
    assert.equal(evidence.approval.by, owner.userId);
  });

  await t.test('a rejected verdict claimed by the client is not a condition either', async () => {
    const actor = await teacher('verdict نامعتبر');
    const opened = await openReview(actor, {});
    const base = groundedQuestion();
    const question = groundedQuestion({
      cmq: Object.assign({}, base.cmq, {
        sourceEvidence: {
          verdict: 'rejected',
          documentId: '00000000-0000-4000-8000-000000000000',
          fileHash: 'f'.repeat(64),
          reasons: [{ code: 'CONTENT_MISSING', severity: 'error' }]
        }
      })
    });

    const approved = await approve(actor, opened.body.review.id, 'q-1', question);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, opened.body.review.id, 'q-1', question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    const evidence = rows[0].payload.cmq.sourceEvidence;
    assert.notEqual(evidence.verdict, 'rejected', 'the verdict is the server\'s, never the client\'s');
    assert.notEqual(evidence.documentId, '00000000-0000-4000-8000-000000000000', 'and so is the document identity');
    assert.equal(evidence.approval.by, actor.userId, 'while the teacher approval is recorded as given');
  });
});
