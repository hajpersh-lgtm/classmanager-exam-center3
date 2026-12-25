import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * CMQ questions through the shared exam bank.
 *
 * A received exam is a copy of a frozen snapshot, and its questions arrive with
 * the provenance they were published with. The CMQ policy has to survive that
 * transfer without becoming either a bypass or a silent breakage:
 *
 *  - the import route reports, at the moment of the copy, how many received
 *    questions this workspace can not use yet (`cmqNeedsSource`),
 *  - publishing those questions is refused with a message naming the missing
 *    approval, never silently dropped from the exam,
 *  - a copy never inherits the designer's approval: its `cmq` block keeps the
 *    provenance but arrives with the approval removed, approvable yet
 *    unapproved, and it becomes usable exactly when this workspace's own
 *    teacher approves the content — no source file is uploaded or matched,
 *  - no upload, of any bytes, is ever an approval, and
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
      // Every exam here carries one question, and a publishable exam totals
      // exactly 20 points.
      { title, questions: questionIds.map((questionId) => ({ questionId, points: 20 })) },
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

  await t.test('republishing a CMQ exam after its approved question changes is refused', async () => {
    // The baseline the assertions below compare against: the one version the
    // first publication froze, and the snapshot the bank currently serves.
    const versionsBefore = await ctx.dataSource.query(
      'SELECT id, version, content_hash FROM shared_exam_versions WHERE shared_exam_id = $1 ORDER BY version',
      [cmqEntryId]
    );
    assert.equal(versionsBefore.length, 1, 'the first publication froze exactly one version');
    const frozenVersionId = String(versionsBefore[0].id);
    const frozenHash = String(versionsBefore[0].content_hash);
    const entryBefore = await ctx.dataSource.query(
      'SELECT snapshot, current_version, content_hash, status FROM shared_exams WHERE id = $1',
      [cmqEntryId]
    );
    assert.equal(Number(entryBefore[0].current_version), 1);

    // A write that can reach the question row but not the server's signing key:
    // the stored text no longer matches the content the approval was signed for.
    const tamperedText = 'متن دستکاری‌شده بدون تطبیق با سند منبع';
    await ctx.dataSource.query(
      `UPDATE questions
          SET payload = jsonb_set(payload, '{text}', to_jsonb($2::text), false)
        WHERE id = $1`,
      [cmqQuestionId, tamperedText]
    );
    // TypeORM answers an UPDATE with [rows, affectedRows], so the tamper is
    // proved by reading the row back rather than by that return value.
    const tampered = await ctx.dataSource.query('SELECT payload->>\'text\' AS text FROM questions WHERE id = $1', [
      cmqQuestionId
    ]);
    assert.equal(tampered[0].text, tamperedText, 'the stored question really carries the changed text now');

    const refused = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${designer.workspaceId}/shared-exams`,
      { examId: cmqExamId, field: 'ریاضی و فیزیک', chapter: 'نیرو', topic: 'نیرو', difficulty: 'متوسط' },
      designer.token
    );
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /محتوای این سؤال پس از تأیید تغییر کرده است/);

    const versionsAfter = await ctx.dataSource.query(
      'SELECT id, version, content_hash FROM shared_exam_versions WHERE shared_exam_id = $1 ORDER BY version',
      [cmqEntryId]
    );
    assert.equal(versionsAfter.length, 1, 'a rejected publication must not create a new bank version');
    assert.equal(String(versionsAfter[0].id), frozenVersionId, 'the frozen version row is the same one');
    assert.equal(String(versionsAfter[0].content_hash), frozenHash, 'its content hash was not rewritten');
    const entryAfter = await ctx.dataSource.query(
      'SELECT snapshot, current_version, content_hash, status FROM shared_exams WHERE id = $1',
      [cmqEntryId]
    );
    assert.deepEqual(entryAfter[0].snapshot, entryBefore[0].snapshot, 'the published snapshot stays byte for byte what it was');
    assert.equal(Number(entryAfter[0].current_version), 1, 'the entry still points at its first version');
    assert.equal(String(entryAfter[0].content_hash), String(entryBefore[0].content_hash));
    assert.equal(entryAfter[0].status, entryBefore[0].status);
    assert.equal(
      entryAfter[0].snapshot.questions[0].text,
      'نیروی وارد بر جسم برابر است با',
      'the already-published immutable snapshot stays unchanged'
    );
  });

  await t.test('accepting a shared update preserves CMQ provenance and requires this workspace’s approval before publishing', async () => {
    // Use dedicated workspaces and rows. Earlier cases intentionally tamper with
    // the original question, and the later import assertions depend on a clean
    // receiver that has not already imported this version.
    const updateDesigner = await teacher('طراح به‌روزرسانی CMQ', 'مریم', 'حسینی');
    const updateReceiver = await teacher('دریافت‌کننده به‌روزرسانی CMQ', 'علی', 'محمدی');
    const updateQuestionId = await importVerifiedQuestion(updateDesigner);
    const updateExamId = await examWith(updateDesigner, [updateQuestionId], 'آزمون منبع‌دار نسخه اول');
    const updateEntryId = await publishToBank(updateDesigner, updateExamId);

    const firstReceipt = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${updateReceiver.workspaceId}/shared-exams/${updateEntryId}/import`,
      {},
      updateReceiver.token
    );
    assert.equal(firstReceipt.status, 201, JSON.stringify(firstReceipt.body));
    assert.equal(firstReceipt.body.cmqNeedsSource, 1);
    const previousExamId = String(firstReceipt.body.examId);

    const edited = await helpers.api(ctx, 'PATCH', `/exams/${updateExamId}`, {
      title: 'آزمون منبع‌دار نسخه دوم'
    }, updateDesigner.token);
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const republished = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${updateDesigner.workspaceId}/shared-exams`,
      { examId: updateExamId, field: 'ریاضی و فیزیک', chapter: 'نیرو', topic: 'نیرو', difficulty: 'متوسط' },
      updateDesigner.token
    );
    assert.equal(republished.status, 201, JSON.stringify(republished.body));
    assert.equal(republished.body.version, 2);

    const notices = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${updateReceiver.workspaceId}/shared-updates`,
      undefined,
      updateReceiver.token
    );
    assert.equal(notices.status, 200, JSON.stringify(notices.body));
    const notice = notices.body.items.find((item: any) => item.sharedExamId === updateEntryId && item.status === 'pending');
    assert.ok(notice, 'the receiving workspace gets the CMQ version notice');

    const accepted = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${updateReceiver.workspaceId}/shared-updates/${notice.id}/accept`,
      {},
      updateReceiver.token
    );
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal(accepted.body.status, 'draft');
    assert.notEqual(accepted.body.examId, previousExamId);

    const successor = await helpers.api(ctx, 'GET', `/exams/${accepted.body.examId}`, undefined, updateReceiver.token);
    assert.equal(successor.status, 200, JSON.stringify(successor.body));
    assert.equal(successor.body.status, 'draft');
    assert.equal(successor.body.questions.length, 1);

    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [
      successor.body.questions[0].questionId
    ]);
    assert.ok(stored[0].payload.cmq, 'the CMQ classification marker survives acceptance');
    assert.ok(stored[0].payload.cmq.sourceEvidence, 'source evidence is carried to the receiving copy');
    assert.equal(stored[0].payload.cmq.sourceEvidence.fileHash, pdfHash);

    const withoutApproval = await helpers.api(
      ctx,
      'POST',
      `/exams/${accepted.body.examId}/publish`,
      {},
      updateReceiver.token
    );
    assert.equal(withoutApproval.status, 422, JSON.stringify(withoutApproval.body));
    assert.match(String(withoutApproval.body.error?.message || ''), /تأیید معلم را ندارد/);

    // The copy is unapproved in this workspace, and no file can change that:
    // only this workspace's teacher approving the content does. The approval is
    // signed over the copy's own row, so it can never be the designer's.
    const receivedQuestionId = String(successor.body.questions[0].questionId);
    const approved = await helpers.api(
      ctx,
      'POST',
      `/questions/${receivedQuestionId}/review`,
      { decision: 'approved' },
      updateReceiver.token
    );
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    assert.equal(approved.body.provenance.status, 'approved', 'the receiving teacher’s approval is what was recorded');

    const withApproval = await helpers.api(
      ctx,
      'POST',
      `/exams/${accepted.body.examId}/publish`,
      {},
      updateReceiver.token
    );
    assert.equal(withApproval.status, 201, JSON.stringify(withApproval.body));
    assert.equal(withApproval.body.status, 'published');
  });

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

  await t.test('importing a CMQ exam reports the questions this workspace can not use yet', async () => {
    const received = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/shared-exams/${cmqEntryId}/import`,
      {},
      receiver.token
    );
    assert.equal(received.status, 201, JSON.stringify(received.body));
    assert.equal(received.body.questionCount, 1);
    assert.equal(received.body.cmqNeedsSource, 1, 'the unapproved copy is reported at import, not silently dropped');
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

  await t.test('publishing is refused while the copy is still unapproved', async () => {
    const refused = await helpers.api(ctx, 'POST', `/exams/${receivedCmqExamId}/publish`, {}, receiver.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    const row = await ctx.dataSource.query('SELECT status FROM exams WHERE id = $1', [receivedCmqExamId]);
    assert.equal(row[0].status, 'draft', 'nothing was published');
  });

  await t.test('a different file does not approve the received question either', async () => {
    await uploadSource(receiver, textPdf(OTHER_PDF_TEXT), 'other.pdf');
    const refused = await helpers.api(ctx, 'POST', `/exams/${receivedCmqExamId}/publish`, {}, receiver.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
  });

  await t.test('this workspace’s teacher approving the copy makes the question usable', async () => {
    // Even the exact source bytes are provenance only: the upload is recorded
    // with the copy's block, but no upload signs an approval.
    await uploadSource(receiver, pdf);
    const stillRefused = await helpers.api(ctx, 'POST', `/exams/${receivedCmqExamId}/publish`, {}, receiver.token);
    assert.equal(stillRefused.status, 422, JSON.stringify(stillRefused.body));
    assert.match(String(stillRefused.body.error?.message || ''), /تأیید معلم را ندارد/);

    const copy = await helpers.api(ctx, 'GET', `/exams/${receivedCmqExamId}`, undefined, receiver.token);
    assert.equal(copy.status, 200, JSON.stringify(copy.body));
    const receivedQuestionId = String(copy.body.questions[0].questionId);
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [receivedQuestionId]);
    assert.equal(
      stored[0].payload.cmq.sourceEvidence.approval,
      null,
      'a copy never inherits the designer’s approval'
    );
    assert.equal(stored[0].payload.cmq.sourceEvidence.fileHash, pdfHash, 'the provenance itself travels');

    const approved = await helpers.api(
      ctx,
      'POST',
      `/questions/${receivedQuestionId}/review`,
      { decision: 'approved' },
      receiver.token
    );
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    assert.equal(approved.body.provenance.status, 'approved', 'the receiving teacher’s approval is what was recorded');

    const published = await helpers.api(ctx, 'POST', `/exams/${receivedCmqExamId}/publish`, {}, receiver.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.status, 'published');
    assert.equal(published.body.snapshot.questions.length, 1);
    assert.equal(published.body.snapshot.questions[0].text, 'نیروی وارد بر جسم برابر است با');
  });
});
