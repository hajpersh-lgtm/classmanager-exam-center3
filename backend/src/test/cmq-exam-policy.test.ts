import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { questionContentFingerprint } from '../modules/questions/cmq-import-approval';
import { cmqExamVerdict } from '../modules/exams/exam-question-policy';

/**
 * CMQ questions inside exams.
 *
 * A question that sits in the bank is not automatically fit for an exam. This
 * suite pins the server-side rule at every path that attaches a question to an
 * exam — create, update, duplicate and publish:
 *
 *  - a complete question the teacher approved — a server-signed approval bound
 *    to the question row id and the content fingerprint — may be attached,
 *  - a row without a provable approval is refused even when a legacy content
 *    verdict is stored on it (an import made under an older policy, a restored
 *    backup): the verdict gates nothing any more, so the exam route never
 *    inherits a weaker decision,
 *  - an archived question is refused,
 *  - an edit voids the approval: a question whose content changed is refused
 *    until a teacher approves the new content again,
 *  - and the approved flow still creates, publishes and scores an exam.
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

test('malformed CMQ markers never downgrade a question to ordinary content', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  for (const cmq of [null, 'forged', 7, [], false]) {
    assert.equal(
      cmqExamVerdict({ text: 'سؤال', cmq }, null, id),
      'needs_approval',
      `malformed CMQ marker ${String(cmq)} must fail closed`
    );
  }
  // A payload with no marker proves nothing on its own: only the registry can
  // establish that a question is ordinary, so an unclassified caller is never
  // `not_cmq`. This is the fail-open this suite exists to pin shut.
  assert.equal(cmqExamVerdict({ text: 'سؤال' }, null, id), 'unclassified');
  assert.equal(cmqExamVerdict({ text: 'سؤال' }, null, id, 'legacy_unclassified'), 'unclassified');
  // The registry is the authority in both directions.
  assert.equal(cmqExamVerdict({ text: 'سؤال' }, null, id, 'ordinary'), 'not_cmq');
  assert.equal(
    cmqExamVerdict({ text: 'سؤال' }, null, id, 'cmq'),
    'needs_approval',
    'a CMQ row keeps its gate even when its marker was removed'
  );
});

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

test('CMQ questions can only join an exam on a teacher’s signed approval', async (t) => {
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
      // The publish gate requires the whole exam to add up to exactly 20 points.
      { title, questions: questionIds.map((questionId) => ({ questionId, points: 20 })) },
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
    // a stored `needs_review` verdict and no signed approval. The verdict no
    // longer gates anything, so what refuses the row is the approval it can not
    // prove — the exam route never inherits a weaker decision than its own.
    const content = {
      type: 'mcq',
      text: 'نیروی وارد بر جسم برابر است با',
      grade: 'ششم',
      subject: 'ریاضی',
      chapter: 'فصل اول',
      topic: 'نیرو',
      difficulty: 'آسان',
      options: ['جرم ضربدر شتاب', 'جرم تقسیم بر شتاب'],
      correct: 0,
      points: 1
    };
    const payload = {
      ...content,
      cmq: {
        sourceFile: 'physics-final.pdf',
        page: 1,
        sourceProvenance: 'explicit',
        provenance: 'explicit',
        sourceEvidence: {
          verdict: 'needs_review',
          documentId,
          fileHash: pdfHash,
          contentFingerprint: questionContentFingerprint(content),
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
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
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
    // An invented distractor the document does not carry. The edit opens no
    // document, so it has no new verdict to record: the stored verdict stays the
    // record of what the file settled when it was read. What the edit does change
    // is the content fingerprint, and with it the approval — which is why the
    // question can not enter a new exam until it is approved again.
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
      'verified',
      'the edit recomputes no verdict: what the document settled stays on the record'
    );
    assert.ok(
      !stored[0].payload.cmq.sourceEvidence.approval,
      'an edit voids the approval: it was given for other content'
    );

    const refused = await createExam(actor, [questionId], 'آزمون با سؤال ویرایش‌شده');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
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
    assert.equal(Number(snapshot.totalScore), 20, 'the points stated on the exam are kept exactly');
    assert.equal(Number(snapshot.questions[0].points), 20);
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
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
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
      assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    }

    // The corrected content can be approved again, and only then joins an exam.
    const reapproved = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { approveSource: true }, actor.token);
    assert.equal(reapproved.status, 200, JSON.stringify(reapproved.body));
    const created = await createExam(actor, [questionId], 'آزمون پس از تأیید مجدد');
    assert.equal(created.status, 201, JSON.stringify(created.body));
  });

  await t.test('a re-approval of content the document does not settle is recorded', async () => {
    const actor = await teacher('تأیید محتوای ویرایش‌شده');
    const questionId = await importNeedsReviewQuestion(actor);
    // An option the file does not contain: the stored match verdict keeps
    // complaining, but a verdict is not the approval — the teacher's explicit
    // re-approval of the complete edited content is what the server records and
    // signs, bound to the new fingerprint.
    const approved = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${questionId}`,
      { options: ['جرم ضربدر شتاب', 'وزن جسم در مدار', 'شتاب تقسیم بر جرم'], approveSource: true },
      actor.token
    );
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const stored = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [questionId]);
    assert.deepEqual(
      stored[0].payload.options,
      ['جرم ضربدر شتاب', 'وزن جسم در مدار', 'شتاب تقسیم بر جرم'],
      'the edited content was saved'
    );
    const evidence = stored[0].payload.cmq.sourceEvidence;
    assert.ok(evidence.approval, 'the re-approval is recorded on the edited content');
    assert.equal(evidence.approval.contentFingerprint, evidence.contentFingerprint);

    const created = await createExam(actor, [questionId], 'آزمون با تأیید محتوای ویرایش‌شده');
    assert.equal(created.status, 201, JSON.stringify(created.body));
  });

  await t.test('an edit the document still supports keeps the verdict and needs one re-approval', async () => {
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
    assert.ok(!evidence.approval, 'the edit still voids the approval: it was given for other content');

    const refused = await createExam(actor, [questionId], 'آزمون پس از ویرایش بی‌تأیید');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);

    // One explicit re-approval of the corrected content makes it usable again.
    const reapproved = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { approveSource: true }, actor.token);
    assert.equal(reapproved.status, 200, JSON.stringify(reapproved.body));
    const created = await createExam(actor, [questionId], 'آزمون پس از ویرایش معتبر');
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, actor.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.snapshot.questions[0].text, 'نیروی وارد بر جسم برابر است با جرم ضربدر شتاب');
  });

  // ------------------------------------- the three real paths, and a positive

  /**
   * The stored evidence with the teacher's approval removed, exactly as a write
   * path that never recorded one leaves it: a restore of a row older than the
   * approval, an administrative fix, a hand-written correction.
   */
  async function dropApproval(questionId: string) {
    await ctx.dataSource.query(
      `UPDATE questions SET payload = jsonb_set(payload, '{cmq,sourceEvidence,approval}', 'null'::jsonb) WHERE id = $1`,
      [questionId]
    );
  }

  /** An ordinary hand-written question: it claims no source, so no CMQ policy. */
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

  /** Freezes an exam into the shared bank, the way its designer publishes it. */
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

  await t.test('a needs_review question without its approval is not added directly to an exam', async () => {
    const actor = await teacher('افزودن مستقیم');
    const questionId = await importNeedsReviewQuestion(actor);
    assert.equal((await evidenceOf(questionId)).verdict, 'needs_review');
    await dropApproval(questionId);

    const refused = await createExam(actor, [questionId], 'آزمون افزودن مستقیم');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    const exams = await ctx.dataSource.query('SELECT count(*)::int AS n FROM exams WHERE workspace_id = $1', [
      actor.workspaceId
    ]);
    assert.equal(exams[0].n, 0, 'the refused question leaves no exam behind');
  });

  await t.test('a needs_review question without its approval can not join a shared exam copy', async () => {
    const designer = await teacher('طراح آزمون مشترک');
    const receiver = await teacher('گیرندهٔ آزمون مشترک');
    const designed = await createExam(designer, [await ordinaryQuestion(designer, 'حاصل ۲ + ۲ چند است؟')], 'آزمون بانک');
    assert.equal(designed.status, 201, JSON.stringify(designed.body));
    const entryId = await publishToBank(designer, designed.body.id);

    const received = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/shared-exams/${entryId}/import`,
      {},
      receiver.token
    );
    assert.equal(received.status, 201, JSON.stringify(received.body));
    const copy = await helpers.api(ctx, 'GET', `/exams/${received.body.examId}`, undefined, receiver.token);
    assert.equal(copy.status, 200, JSON.stringify(copy.body));
    const original = copy.body.questions.map((row: any) => ({ questionId: row.questionId, points: Number(row.points) }));

    // The receiver's own CMQ question, whose approval is gone: the shared copy
    // is a draft like any other, and the same policy decides what may join it.
    const questionId = await importNeedsReviewQuestion(receiver);
    await dropApproval(questionId);
    const refused = await helpers.api(
      ctx,
      'PATCH',
      `/exams/${received.body.examId}`,
      { questions: original.concat([{ questionId, points: 20 }]) },
      receiver.token
    );
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);

    const after = await helpers.api(ctx, 'GET', `/exams/${received.body.examId}`, undefined, receiver.token);
    assert.deepEqual(
      after.body.questions.map((row: any) => row.questionId),
      original.map((row: any) => row.questionId),
      'the shared copy keeps exactly the questions it had'
    );
  });

  await t.test('publishing an exam whose question lost its approval is refused', async () => {
    const actor = await teacher('انتشار بدون تأیید');
    const questionId = await importNeedsReviewQuestion(actor);
    // Attached while the approval is still in force, so the draft itself is
    // legitimate; the approval then goes away (a restore of an older row, an
    // administrative write). Publishing re-checks every attached question.
    const created = await createExam(actor, [questionId], 'آزمون انتشار بدون تأیید');
    assert.equal(created.status, 201, JSON.stringify(created.body));
    await dropApproval(questionId);

    const refused = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, actor.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    const row = await ctx.dataSource.query('SELECT status, published_snapshot FROM exams WHERE id = $1', [
      created.body.id
    ]);
    assert.equal(row[0].status, 'draft');
    assert.equal(row[0].published_snapshot, null, 'no snapshot was frozen');
  });

  await t.test('content that no longer matches its evidence fingerprint is refused', async () => {
    const actor = await teacher('اثر انگشت');
    const questionId = await importVerifiedQuestion(actor);
    // A write that changes the content without re-grounding it — a hand-written
    // SQL fix, a restore that skipped the re-grounding step — leaves evidence
    // that still describes the old content. The fingerprint is what says so.
    await ctx.dataSource.query(
      `UPDATE questions SET payload = jsonb_set(payload, '{text}', to_jsonb($2::text)) WHERE id = $1`,
      [questionId, 'متن دیگری که در سند بارگذاری‌شده نیست']
    );
    const refused = await createExam(actor, [questionId], 'آزمون با اثر انگشت ناسازگار');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تغییر کرده/);
  });

  await t.test('a signed approval still adds the question to an exam and publishes it', async () => {
    const actor = await teacher('مسیر مثبت');
    const questionId = await importNeedsReviewQuestion(actor);
    const evidence = await evidenceOf(questionId);
    assert.equal(evidence.verdict, 'needs_review');
    assert.equal(evidence.approval.contentFingerprint, evidence.contentFingerprint);
    assert.match(String(evidence.approval.signature || ''), /^[a-f0-9]{64}$/, 'the approval is signed by the server');

    const created = await createExam(actor, [questionId], 'آزمون مسیر مثبت');
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${created.body.id}/publish`, {}, actor.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.status, 'published');
    assert.equal(published.body.snapshot.questions[0].text, 'نیروی وارد بر جسم برابر است با');
  });

  await t.test('removing CMQ source evidence does not turn the question into an ordinary question', async () => {
    const actor = await teacher('شواهد حذف‌شده');
    const questionId = await importVerifiedQuestion(actor);
    await ctx.dataSource.query(
      "UPDATE questions SET payload = payload #- '{cmq,sourceEvidence}' WHERE id = $1",
      [questionId]
    );

    const refused = await createExam(actor, [questionId], 'آزمون بدون شواهد منبع');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    assert.equal(await examCount(actor), 0, 'a CMQ row without its approval never reaches an exam');
  });

  await t.test('a CMQ question cannot be published to the question bank after its evidence is removed', async () => {
    const actor = await teacher('انتشار بدون شواهد');
    const questionId = await importVerifiedQuestion(actor);
    await ctx.dataSource.query(
      "UPDATE questions SET payload = payload #- '{cmq,sourceEvidence}' WHERE id = $1",
      [questionId]
    );

    const refused = await helpers.api(ctx, 'POST', `/questions/${questionId}/publish`, {}, actor.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    const rows = await ctx.dataSource.query(
      'SELECT visibility, publish_status FROM questions WHERE id = $1',
      [questionId]
    );
    assert.equal(rows[0].visibility, 'private');
    assert.equal(rows[0].publish_status, 'private');
  });

  // ------------------------------------------------------- the approval's proof

  /** Rewrites one field of the stored approval, leaving the rest in place. */
  async function tamperApproval(questionId: string, field: string, value: string) {
    await ctx.dataSource.query(
      `UPDATE questions
          SET payload = jsonb_set(payload, ARRAY['cmq','sourceEvidence','approval',$2::text], to_jsonb($3::text))
        WHERE id = $1`,
      [questionId, field, value]
    );
  }

  async function examCount(actor: Actor): Promise<number> {
    const rows = await ctx.dataSource.query('SELECT count(*)::int AS n FROM exams WHERE workspace_id = $1', [
      actor.workspaceId
    ]);
    return rows[0].n;
  }

  await t.test('a tampered approval signature is refused and no exam is created', async () => {
    const actor = await teacher('امضای دستکاری‌شده');
    const questionId = await importNeedsReviewQuestion(actor);
    const evidence = await evidenceOf(questionId);
    assert.match(String(evidence.approval.signature || ''), /^[a-f0-9]{64}$/, 'the server signed the approval');
    assert.equal(evidence.approval.contentFingerprint, evidence.contentFingerprint);

    // A write that can reach the payload but not the server's key: the approval
    // still names this row and this exact content, so every check short of the
    // signature passes. The signature is what has to refuse it.
    await tamperApproval(questionId, 'signature', 'f'.repeat(64));

    const refused = await createExam(actor, [questionId], 'آزمون با امضای دستکاری‌شده');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    assert.equal(await examCount(actor), 0, 'an approval this server can not prove leaves no exam behind');
  });

  await t.test('an approval signed for another row is refused', async () => {
    const actor = await teacher('ردیف دیگر');
    const questionId = await importNeedsReviewQuestion(actor);
    // The same content and the same evidence on a second row, exactly what a
    // copy or a hand-written insert produces. Only the row id differs, so the
    // fingerprint still matches and the record is still well-shaped; the
    // signature is bound to the row it was issued for.
    const copied = await ctx.dataSource.query(
      `INSERT INTO questions (workspace_id, type, payload, status)
       SELECT workspace_id, type, payload, 'active' FROM questions WHERE id = $1 RETURNING id`,
      [questionId]
    );
    const otherId = copied[0].id as string;

    const own = await createExam(actor, [questionId], 'آزمون با تأیید همین ردیف');
    assert.equal(own.status, 201, JSON.stringify(own.body));

    const refused = await createExam(actor, [otherId], 'آزمون با تأیید ردیف دیگر');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    assert.equal(await examCount(actor), 1, 'only the row that owns the approval reached an exam');
  });

  await t.test('a tampered approval fingerprint is refused', async () => {
    const actor = await teacher('اثر انگشت تأیید');
    const questionId = await importNeedsReviewQuestion(actor);
    // The approval now claims different content than the evidence it sits on.
    await tamperApproval(questionId, 'contentFingerprint', 'a'.repeat(64));
    const evidence = await evidenceOf(questionId);
    assert.notEqual(evidence.approval.contentFingerprint, evidence.contentFingerprint);

    const refused = await createExam(actor, [questionId], 'آزمون با اثر انگشت تأیید');
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    assert.equal(await examCount(actor), 0, 'a mismatched approval leaves no exam behind');
  });

  await t.test('rewriting the reviewer, the moment or the verdict voids the approval', async () => {
    const fields: Array<[string, string]> = [
      ['by', 'user-attacker'],
      ['at', '2030-01-01T00:00:00.000Z'],
      ['verdict', 'verified']
    ];
    for (const [field, value] of fields) {
      const actor = await teacher(`تأیید ${field}`);
      const questionId = await importNeedsReviewQuestion(actor);
      // The signature covers the reviewer, the moment and the verdict as well as
      // the row and the fingerprint, so none of them can be rewritten under it.
      await tamperApproval(questionId, field, value);
      const refused = await createExam(actor, [questionId], `آزمون با تأیید ${field}`);
      assert.equal(refused.status, 422, `${field}: ${JSON.stringify(refused.body)}`);
      assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
      assert.equal(await examCount(actor), 0, `${field}: no exam was created`);
    }
  });

  await t.test('a received copy can not borrow the designer’s approval', async () => {
    const designer = await teacher('طراح تأییدشده');
    const receiver = await teacher('گیرندهٔ تأیید');
    const questionId = await importNeedsReviewQuestion(designer);
    const designed = await createExam(designer, [questionId], 'آزمون نیازمند تأیید');
    assert.equal(designed.status, 201, JSON.stringify(designed.body));
    const entryId = await publishToBank(designer, designed.body.id);

    const received = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/shared-exams/${entryId}/import`,
      {},
      receiver.token
    );
    assert.equal(received.status, 201, JSON.stringify(received.body));

    // A copy is a new row, so the designer's approval — signed for the
    // designer's row — proves nothing here, whatever documents this workspace
    // holds: the signature is what the publish gate re-proves.
    const refused = await helpers.api(ctx, 'POST', `/exams/${received.body.examId}/publish`, {}, receiver.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    const row = await ctx.dataSource.query('SELECT status FROM exams WHERE id = $1', [received.body.examId]);
    assert.equal(row[0].status, 'draft', 'nothing was published');

    // This workspace's own teacher can approve the copy, and only then is it
    // usable — the copy is refused, not broken.
    const copy = await helpers.api(ctx, 'GET', `/exams/${received.body.examId}`, undefined, receiver.token);
    const copiedId = copy.body.questions[0].questionId as string;
    const approved = await helpers.api(ctx, 'PATCH', `/questions/${copiedId}`, { approveSource: true }, receiver.token);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${received.body.examId}/publish`, {}, receiver.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.status, 'published');
  });
});
