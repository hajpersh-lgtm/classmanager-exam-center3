import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The CMQ ingress gate: a draft can not escape the source check by carrying no
 * `cmq` block.
 *
 * The approval and import routes exist only to move questions out of a CMQ
 * review, so whether a request is a CMQ request is decided by the route and by
 * the server-side review session it names — never by the payload. This suite
 * proves that at the real HTTP boundary, against real PostgreSQL:
 *
 *  - a valid CMQ draft is approved and imported, and the stored row carries the
 *    server's own grounding evidence;
 *  - the same draft with `cmq` removed, `null`, empty, of the wrong type, or
 *    with a fabricated provenance claim is refused, and nothing is written;
 *  - a review with no uploaded document grounds nothing: the verdict records
 *    that, but the gate is the teacher's approval — an unapproved draft is
 *    refused at the import, an approved one is not refused for the document;
 *  - an ordinary, non-CMQ question created through the normal route is not
 *    blocked: the gate applies to the CMQ flow, not to the bank;
 *  - a stored CMQ question can not be turned into an ordinary one by an edit
 *    that strips its block.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-gate-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-gate-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-gate-confirmation-signing-root-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_gate_${process.pid}_${randomBytes(3).toString('hex')}_test`;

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

/** The same content with no source block at all: the shape the bypass sends. */
function withoutCmq(question: Record<string, any>) {
  const copy: Record<string, any> = { ...question };
  delete copy.cmq;
  return copy;
}

test('a CMQ draft can not skip the source check by dropping its cmq block', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ ingress test database (${error?.code || error?.message})`);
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
    const email = helpers.uniqueEmail('cmqgate');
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

  async function openReview(actor: Actor, documentId: string | null) {
    const opened = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceFile: 'physics-final.pdf', ...(documentId ? { sourceDocumentId: documentId } : {}) },
      actor.token
    );
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    return opened.body.review.id as string;
  }

  function approve(actor: Actor, reviewId: string, question: any, draftKey = 'q-1') {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/approvals`,
      { draftKey, question },
      actor.token
    );
  }

  function importOne(actor: Actor, reviewId: string, question: any, draftKey = 'q-1') {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions/import`,
      { reviewId, questions: [{ draftKey, question }] },
      actor.token
    );
  }

  const questionCount = async (actor: Actor) =>
    Number(
      (
        await ctx.dataSource.query('SELECT count(*)::int AS n FROM questions WHERE workspace_id = $1', [
          actor.workspaceId
        ])
      )[0].n
    );

  await t.test('a valid CMQ draft is approved and imported with the server’s own evidence', async () => {
    const actor = await teacher('دروازه معتبر');
    const reviewId = await openReview(actor, await uploadSource(actor));
    const question = groundedQuestion();
    const approved = await approve(actor, reviewId, question);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, reviewId, question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.created, 1);
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    assert.equal(stored[0].payload.cmq.sourceEvidence.verdict, 'verified');
    assert.equal(stored[0].payload.cmq.sourceEvidence.fileHash, pdfHash, 'the evidence names the uploaded bytes');
    assert.equal(
      stored[0].payload.cmq.sourceEvidence.approval.by,
      actor.userId,
      'the teacher’s explicit approval is recorded on the question'
    );
  });

  await t.test('the same draft with the cmq block removed is refused at approval and at import', async () => {
    const actor = await teacher('حذف بلوک');
    const reviewId = await openReview(actor, await uploadSource(actor));
    const valid = groundedQuestion();
    const stripped = withoutCmq(valid);

    const refused = await approve(actor, reviewId, stripped);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /اطلاعات منبع CMQ/);

    // Even with a real approval for this draft, the import itself refuses the
    // stripped body: the approval authorizes content, never a different shape.
    assert.equal((await approve(actor, reviewId, valid)).status, 201);
    const imported = await importOne(actor, reviewId, stripped);
    assert.equal(imported.status, 422, JSON.stringify(imported.body));
    assert.match(String(imported.body.error?.message || ''), /اطلاعات منبع CMQ/);
    assert.equal(await questionCount(actor), 0, 'nothing entered the bank');
    // The refusal consumed nothing: the approved draft still imports.
    assert.equal((await importOne(actor, reviewId, valid)).status, 201);
    assert.equal(await questionCount(actor), 1);
  });

  await t.test('a null or empty cmq block is refused', async () => {
    const actor = await teacher('بلوک خالی');
    const reviewId = await openReview(actor, await uploadSource(actor));
    const valid = groundedQuestion();
    assert.equal((await approve(actor, reviewId, valid)).status, 201);
    for (const value of [null, {}, []]) {
      const question = { ...valid, cmq: value };
      const refused = await approve(actor, reviewId, question);
      assert.equal(refused.status, 422, `cmq=${JSON.stringify(value)}: ${JSON.stringify(refused.body)}`);
      assert.match(String(refused.body.error?.message || ''), /اطلاعات منبع CMQ/);
      const imported = await importOne(actor, reviewId, question);
      assert.equal(imported.status, 422, `import with cmq=${JSON.stringify(value)}`);
      assert.match(String(imported.body.error?.message || ''), /اطلاعات منبع CMQ/);
    }
    assert.equal(await questionCount(actor), 0, 'nothing entered the bank');
  });

  await t.test('a fabricated provenance claim is recorded only as a claim; the approval is the teacher’s action', async () => {
    const actor = await teacher('منبع جعلی');
    const reviewId = await openReview(actor, await uploadSource(actor));
    // Every field a package controls is set to its most convincing value: a page
    // that exists, a claimed confirmation, full confidence — and text that is
    // nowhere in the file. None of that approves anything by itself: the import
    // refuses a draft that no teacher has approved.
    const fabricated = groundedQuestion({
      text: 'کدام گزینه دربارهٔ میدان الکتریکی درست است',
      options: ['شعاع مدار', 'انرژی پیوند', 'بار هسته'],
      correct: 1,
      cmq: {
        sourceFile: 'physics-final.pdf',
        questionId: 'q-forged',
        originalType: 'single_choice',
        page: 1,
        provenance: 'teacher_confirmed',
        confidence: { overall: 1, text: 1, options: 1, answer: 1, score: 1 }
      }
    });
    const unapproved = await importOne(actor, reviewId, fabricated);
    assert.equal(unapproved.status, 403, JSON.stringify(unapproved.body));
    assert.match(String(unapproved.body.error?.message || ''), /تأیید معلم ندارد/);
    assert.equal(await questionCount(actor), 0, 'a fabricated question never enters the bank by itself');

    // The teacher's explicit approval is what moves it — a decision about a
    // complete question, not a verdict about the document. The server's own
    // measurement of the document is still recorded (the text is not in the
    // file, so the verdict is «rejected»), but it gates nothing; what it must
    // never do is turn the package's claim into a confirmation or an approval.
    const approved = await approve(actor, reviewId, fabricated);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, reviewId, fabricated);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    const cmq = stored[0].payload.cmq;
    assert.equal(cmq.provenance, 'unknown', 'a claimed confirmation is stored as a claim, never as the trusted state');
    assert.equal(cmq.sourceProvenance, 'teacher_confirmed', 'the claim itself stays readable');
    assert.equal(cmq.confirmation, null, 'no confirmation exists that no teacher made');
    const evidence = cmq.sourceEvidence;
    assert.equal(evidence.verdict, 'rejected', 'the server still records that the document lacks this text');
    assert.equal(evidence.approval.by, actor.userId, 'the approval names the teacher who gave it');
    assert.equal(evidence.approval.contentFingerprint, evidence.contentFingerprint);
  });

  await t.test('a review with no uploaded document grounds nothing, and the gate is still the teacher’s approval', async () => {
    const actor = await teacher('بدون سند');
    const reviewId = await openReview(actor, null);
    // Without an approval the import is refused: nothing reaches the bank
    // unapproved, with or without a document.
    const unapproved = await importOne(actor, reviewId, groundedQuestion());
    assert.equal(unapproved.status, 403, JSON.stringify(unapproved.body));
    assert.match(String(unapproved.body.error?.message || ''), /تأیید معلم ندارد/);
    assert.equal(await questionCount(actor), 0, 'nothing entered the bank');

    // The approval no longer needs a document either: the teacher's decision
    // about a complete draft is what the gate reads. The review's lack of a
    // document is still recorded — the stored verdict says nothing was
    // grounded — but it stops nothing.
    const approved = await approve(actor, reviewId, groundedQuestion());
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importOne(actor, reviewId, groundedQuestion());
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      imported.body.questions[0].id
    ]);
    const evidence = stored[0].payload.cmq.sourceEvidence;
    assert.equal(evidence.verdict, 'needs_review', 'with no document nothing was grounded, and that is what is stored');
    assert.equal(evidence.documentId, null);
    assert.equal(evidence.fileHash, null);
    assert.equal(evidence.approval.by, actor.userId, 'the approval is the teacher’s, recorded without any document');
  });

  await t.test('an ordinary non-CMQ question is still created through the normal route', async () => {
    const actor = await teacher('سؤال عادی');
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions`,
      { type: 'mcq', text: 'حاصل ۲ + ۲ چند است؟', options: ['۳', '۴'], correct: 1, points: 1 },
      actor.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.cmq, undefined, 'a hand-written question claims no source');
  });

  await t.test('a stored CMQ question can not be turned into an ordinary one by an edit', async () => {
    const actor = await teacher('حذف با ویرایش');
    const reviewId = await openReview(actor, await uploadSource(actor));
    const question = groundedQuestion();
    assert.equal((await approve(actor, reviewId, question)).status, 201);
    const imported = await importOne(actor, reviewId, question);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const questionId = imported.body.questions[0].id as string;

    // Two attempts to strip the block through the edit route: an explicit null
    // and an empty object. Neither may remove the stored grounding record.
    for (const value of [null, {}]) {
      const edited = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { cmq: value }, actor.token);
      assert.equal(edited.status, 200, JSON.stringify(edited.body));
      const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [questionId]);
      assert.ok(stored[0].payload.cmq, `cmq=${JSON.stringify(value)} must not remove the block`);
      assert.equal(stored[0].payload.cmq.sourceEvidence.verdict, 'verified');
      assert.equal(stored[0].payload.cmq.sourceEvidence.fileHash, pdfHash);
    }
  });
});
