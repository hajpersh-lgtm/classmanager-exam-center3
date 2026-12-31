import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';

/**
 * R3 — the Server-Mode CMQ import approval gate, on real PostgreSQL.
 *
 * Every positive import in the CMQ suites now has to go through the review
 * session + explicit per-draft approval route, and this suite proves the gate
 * itself: nothing reaches the question bank without a server-created approval
 * row bound to this teacher, this workspace, this review session and this exact
 * content; a forged, foreign, stale, revoked or edited approval authorizes
 * nothing; a single bad item refuses the whole request without writing a row;
 * and the approvals that do pass leave the R1/R2 provenance, confidence,
 * formulas and image rules exactly as they were.
 *
 * Like the provenance suite, everything runs against real PostgreSQL through
 * the real HTTP API, in a throwaway database the suite creates itself, and the
 * assertions read back what the database actually stored.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-approval-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-approval-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-approval-confirmation-signing-root-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_approval_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

const PACKAGE_HASH = 'a'.repeat(64);

/** A real 1×1 PNG, so the asset pipeline's signature check is exercised. */
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_DATA_URL.split(',')[1], 'base64').length;

function cmqQuestion(overrides: Record<string, any> = {}) {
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
    formulas: ['F = m a'],
    cmq: {
      packageHash: PACKAGE_HASH,
      sourceFile: 'physics-final.pdf',
      questionId: 'q-1',
      originalType: 'single_choice',
      page: 4,
      extraction: { provider: 'gemini', model: 'gemini-2.0', promptVersion: '3' },
      provenance: 'explicit',
      confidence: { overall: 0.93, text: 0.95, options: 0.92, answer: 0.9, score: 0.88 }
    },
    ...overrides
  };
}

/** The minimal shape the offline app has always sent. */
function plainQuestion(overrides: Record<string, any> = {}) {
  return {
    type: 'mcq',
    text: 'سؤال ساده بدون فراداده',
    grade: 'ششم',
    subject: 'ریاضی',
    points: 1,
    options: ['الف', 'ب'],
    correct: 0,
    ...overrides
  };
}

test('CMQ import approval gate — nothing is stored without a server approval', async (t) => {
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
    const email = helpers.uniqueEmail('cmqap');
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
      userId: registered.body.user.id as string,
      email,
      password
    };
  }

  /**
   * The uploaded document a review is grounded in.
   *
   * The server-side extraction path has its own suite (`cmq-source-documents`);
   * here the fixture provides an already-extracted document, and `ground()`
   * adds a question's own wording to it the way a file that really contains the
   * question would. That keeps this suite about the approval/import gate rather
   * than about PDF reading.
   */
  const documentByReview = new Map<string, string>();

  async function sourceDocument(actor: { workspaceId: string; userId: string }, pages = 12): Promise<string> {
    const [row] = await ctx.dataSource.query(
      `INSERT INTO cmq_source_documents
         (workspace_id, uploaded_by, file_name, file_hash, byte_size, page_count, extraction_status, pages)
       VALUES ($1, $2, 'physics-final.pdf', $3, 1024, $4, 'complete', $5::jsonb)
       RETURNING id`,
      [
        actor.workspaceId,
        actor.userId,
        randomBytes(32).toString('hex'),
        pages,
        JSON.stringify(Array.from({ length: pages }, (_, index) => ({ page: index + 1, text: '' })))
      ]
    );
    return row.id as string;
  }

  /**
   * Adds a question's own wording to the document's page text.
   *
   * Each question gets its own sentence (the matcher normalizes whitespace, so a
   * line break is not a separator), because the evidence an approval stores
   * quotes the sentence it was found in: without it a later question would
   * rewrite an earlier question's excerpt, and that approval would stop matching
   * the content it was given for.
   */
  async function ground(documentId: string, question: any): Promise<void> {
    if (!documentId) return;
    const rows = await ctx.dataSource.query('SELECT pages FROM cmq_source_documents WHERE id = $1', [documentId]);
    const pages = (rows[0].pages || []) as Array<{ page: number; text: string }>;
    if (!pages.length) return;
    const parts = [question && question.text]
      .concat(Array.isArray(question && question.options) ? question.options : [])
      .concat(question && question.explanation ? [question.explanation] : [])
      .concat(question && question.numericAnswer != null ? [String(question.numericAnswer)] : [])
      .filter((part) => typeof part === 'string' && part.trim());
    const cited = Number(question && question.cmq && question.cmq.page);
    const index = Number.isInteger(cited) && cited >= 1 && cited <= pages.length ? cited - 1 : 0;
    pages[index] = { page: pages[index].page, text: (pages[index].text + '؛ ' + parts.join(' ')).trim() };
    await ctx.dataSource.query('UPDATE cmq_source_documents SET pages = $2::jsonb WHERE id = $1', [
      documentId,
      JSON.stringify(pages)
    ]);
  }

  /** Opens one review session, the way the Server Mode review screen does. */
  async function openReview(
    actor: { token: string; workspaceId: string; userId: string },
    sourceFile = 'physics-final.pdf',
    autoGradeOnly = false
  ) {
    const documentId = await sourceDocument(actor);
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceFile, autoGradeOnly, sourceDocumentId: documentId },
      actor.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.review.status, 'open', 'a new review session starts open');
    assert.match(res.body.review.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.ok(
      Date.parse(res.body.review.expiresAt) > Date.now(),
      'the session expires in the future, by the server clock'
    );
    const reviewId = res.body.review.id as string;
    documentByReview.set(reviewId, documentId);
    return reviewId;
  }

  /** Records one explicit teacher approval of one draft. */
  async function approve(
    actor: { token: string; workspaceId: string },
    reviewId: string,
    draftKey: string,
    question: any,
    position?: number
  ) {
    // The approval is re-grounded against the review's document, so the draft
    // the teacher approves has to be in that file. A question this fixture does
    // not put there is one the server refuses, which is the policy under test.
    await ground(documentByReview.get(reviewId) || '', question);
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/approvals`,
      { draftKey, question, ...(position == null ? {} : { position }) },
      actor.token
    );
  }

  /**
   * Records the teacher's explicit answer confirmation for one draft.
   *
   * It is a separate route from the approval on purpose: approving a question's
   * content says nothing about its answer, and this is the only action that
   * makes a rewritten key count as a traceable origin in the automatic mode.
   */
  async function confirmAnswer(
    actor: { token: string; workspaceId: string },
    reviewId: string,
    draftKey: string,
    question: any
  ) {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/answers/${encodeURIComponent(draftKey)}/confirm`,
      { question },
      actor.token
    );
  }

  /** Withdraws an approval before the import. */
  async function revoke(actor: { token: string; workspaceId: string }, reviewId: string, draftKey: string) {
    return helpers.api(
      ctx,
      'DELETE',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/approvals/${draftKey}`,
      undefined,
      actor.token
    );
  }

  /** The review screen resuming a session: the session plus its approvals. */
  async function readReview(actor: { token: string; workspaceId: string }, reviewId: string) {
    return helpers.api(ctx, 'GET', `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}`, undefined, actor.token);
  }

  /** The bulk import route, exactly the way the review screen calls it. */
  async function importBatch(
    actor: { token: string; workspaceId: string },
    reviewId: unknown,
    items: Array<{ draftKey: string; question: any }>
  ) {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions/import`,
      { reviewId, questions: items },
      actor.token
    );
  }

  /** Approves every draft of one request, then imports it. */
  async function importApproved(actor: { token: string; workspaceId: string; userId: string }, questions: any[]) {
    const reviewId = await openReview(actor);
    for (let index = 0; index < questions.length; index += 1) {
      const res = await approve(actor, reviewId, `q-${index + 1}`, questions[index], index);
      assert.equal(res.status, 201, JSON.stringify(res.body));
    }
    return importBatch(
      actor,
      reviewId,
      questions.map((question, index) => ({ draftKey: `q-${index + 1}`, question }))
    );
  }

  async function storedPayload(questionId: string) {
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [questionId]);
    assert.equal(rows.length, 1, 'the question row exists');
    return rows[0].payload;
  }

  async function questionCount(workspaceId?: string) {
    const rows = workspaceId
      ? await ctx.dataSource.query('SELECT count(*)::int AS count FROM questions WHERE workspace_id = $1', [workspaceId])
      : await ctx.dataSource.query('SELECT count(*)::int AS count FROM questions');
    return rows[0].count as number;
  }

  async function approvalCount(reviewId?: string) {
    const rows = reviewId
      ? await ctx.dataSource.query('SELECT count(*)::int AS count FROM cmq_import_approvals WHERE review_id = $1', [
          reviewId
        ])
      : await ctx.dataSource.query('SELECT count(*)::int AS count FROM cmq_import_approvals');
    return rows[0].count as number;
  }

  async function reviewRow(reviewId: string) {
    const rows = await ctx.dataSource.query(
      'SELECT status, imported_count AS "importedCount" FROM cmq_import_reviews WHERE id = $1',
      [reviewId]
    );
    assert.equal(rows.length, 1, 'the review row exists');
    return rows[0];
  }

  async function auditCount(action: string, entityId?: string) {
    const rows = entityId
      ? await ctx.dataSource.query('SELECT count(*)::int AS count FROM audit_events WHERE action = $1 AND entity_id = $2', [
          action,
          entityId
        ])
      : await ctx.dataSource.query('SELECT count(*)::int AS count FROM audit_events WHERE action = $1', [action]);
    return rows[0].count as number;
  }

  const owner = await teacher('Approval Owner');
  const other = await teacher('Approval Other');

  await t.test('a valid but unapproved question is not imported', async () => {
    const reviewId = await openReview(owner, 'unapproved.pdf');
    const before = await questionCount();
    const res = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: cmqQuestion() }]);
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.error.code, 'FORBIDDEN', 'the refusal names the missing approval');
    assert.equal(await questionCount(), before, 'no row was written for an unapproved question');
    assert.equal(await approvalCount(), 0, 'nothing was approved behind the teacher’s back');
    assert.equal((await reviewRow(reviewId)).status, 'open', 'the failed import left the session open');
  });

  await t.test('conversion-only mode is persisted and enforced by approval and import APIs', async () => {
    const reviewId = await openReview(owner, 'converted.pdf', true);
    const opened = await readReview(owner, reviewId);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.review.autoGradeOnly, true, 'the server returns its persisted policy');

    const essay = cmqQuestion({ type: 'essay', options: [], correct: null });
    const essayApproval = await approve(owner, reviewId, 'q-essay', essay, 0);
    assert.equal(essayApproval.status, 422, JSON.stringify(essayApproval.body));
    assert.match(JSON.stringify(essayApproval.body), /حالت تبدیل خودکار/, 'the server rejects essay at approval');

    // A short answer needs a human to read it, so the automatic mode refuses it
    // at the same server boundary — the teacher's approval can not lift the rule.
    const shortAnswer = cmqQuestion({ type: 'short', options: [], correct: null, acceptedAnswers: ['DNA'] });
    const shortApproval = await approve(owner, reviewId, 'q-short', shortAnswer, 4);
    assert.equal(shortApproval.status, 422, JSON.stringify(shortApproval.body));
    assert.match(JSON.stringify(shortApproval.body), /پاسخ کوتاه/, 'the server rejects short answer at approval');



    // An answer whose origin is unknown can not pass this mode at all — not
    // through a client-side checkbox, and not because a teacher approved the
    // question. The gate reads the server's own sanitized block, so the refusal
    // is the same for a direct API request that never touched the review screen.
    const unknownAnswer = cmqQuestion({
      cmq: { ...cmqQuestion().cmq, provenance: 'unknown' }
    });
    const unknownApproval = await approve(owner, reviewId, 'q-unknown', unknownAnswer, 1);
    assert.equal(unknownApproval.status, 422, JSON.stringify(unknownApproval.body));
    assert.match(JSON.stringify(unknownApproval.body), /منشأ پاسخ/, 'the refusal names the answer origin');

    // A request that drops the provenance block altogether is the same case:
    // an untraceable answer must not become an ordinary question that skips
    // the check.
    const strippedAnswer = cmqQuestion({ cmq: undefined });
    const strippedApproval = await approve(owner, reviewId, 'q-stripped', strippedAnswer, 1);
    assert.equal(strippedApproval.status, 422, JSON.stringify(strippedApproval.body));
    assert.match(JSON.stringify(strippedApproval.body), /منشأ پاسخ/);

    const valid = cmqQuestion();
    const approved = await approve(owner, reviewId, 'q-valid', valid, 2);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));

    // Numeric questions are part of the shared auto-grader contract and must
    // pass the same server-side approval and final-import boundaries.
    const numeric = cmqQuestion({
      type: 'numeric',
      options: [],
      correct: null,
      numericAnswer: 42,
      tolerance: 0.5
    });
    const numericApproved = await approve(owner, reviewId, 'q-numeric', numeric, 3);
    assert.equal(numericApproved.status, 201, JSON.stringify(numericApproved.body));

    // A key the teacher rewrote in the review screen arrives as the same
    // `teacher_confirmed` claim the offline reader records — and as the same
    // string any direct API caller can type into a request body. A claim is not
    // an action, so the automatic mode refuses it at both boundaries: only the
    // server's own signed answer-confirmation record for this session, this
    // draft and this exact answer may authorize it.
    const editedAnswer = cmqQuestion({
      cmq: { ...cmqQuestion().cmq, questionId: 'q-edited', provenance: 'teacher_confirmed' }
    });
    const forgedApproval = await approve(owner, reviewId, 'q-edited', editedAnswer, 4);
    assert.equal(forgedApproval.status, 422, JSON.stringify(forgedApproval.body));
    assert.match(JSON.stringify(forgedApproval.body), /منشأ پاسخ/, 'a forged claim is refused at approval');
    // The import door refuses the same draft even earlier — it carries no
    // approval — and the confirmation suite below proves the import re-checks
    // the server's own record for a draft that does.
    const forgedImport = await importBatch(owner, reviewId, [{ draftKey: 'q-edited', question: editedAnswer }]);
    assert.equal(forgedImport.status, 403, JSON.stringify(forgedImport.body));
    assert.equal(await questionCount(owner.workspaceId), 0, 'a forged confirmation never reaches the bank');
    assert.equal(await approvalCount(reviewId), 2, 'neither refused request wrote an approval');

    // An approval for one content never authorizes another: swapping the answer
    // for an untraceable one is refused by the same gate, before the content
    // hash is even compared.
    const swappedAnswerImport = await importBatch(owner, reviewId, [
      { draftKey: 'q-valid', question: unknownAnswer }
    ]);
    assert.equal(swappedAnswerImport.status, 422, JSON.stringify(swappedAnswerImport.body));
    assert.match(JSON.stringify(swappedAnswerImport.body), /منشأ پاسخ/);
    assert.equal(await questionCount(owner.workspaceId), 0, 'the untraceable answer never reaches the bank');
    assert.equal(await approvalCount(reviewId), 2, 'the refused import consumes no approval');

    // Even after valid questions were approved, a direct API caller cannot
    // replace one with an essay and rely on the client-side checkbox gate.
    const forgedEssayImport = await importBatch(owner, reviewId, [
      { draftKey: 'q-valid', question: essay }
    ]);
    assert.equal(forgedEssayImport.status, 422, JSON.stringify(forgedEssayImport.body));
    assert.match(JSON.stringify(forgedEssayImport.body), /حالت تبدیل خودکار/);
    assert.equal(await questionCount(owner.workspaceId), 0, 'the rejected direct request writes nothing');
    assert.equal(await approvalCount(reviewId), 2, 'the failed request consumes no approval');

    // The untraceable draft has no approval to spend: the approval route refused
    // it, so the import door refuses it as well and writes nothing.
    const unknownImport = await importBatch(owner, reviewId, [
      { draftKey: 'q-unknown', question: unknownAnswer }
    ]);
    assert.equal(unknownImport.status, 403, JSON.stringify(unknownImport.body));
    assert.equal(await questionCount(owner.workspaceId), 0, 'nothing untraceable reached the bank');

    const validImport = await importBatch(owner, reviewId, [
      { draftKey: 'q-valid', question: valid },
      { draftKey: 'q-numeric', question: numeric }
    ]);
    assert.equal(validImport.status, 201, JSON.stringify(validImport.body));
    assert.equal(validImport.body.created, 2, 'both unchanged approved auto-gradable questions import');
    const imported = await helpers.api(ctx, 'GET', `/workspaces/${owner.workspaceId}/questions`, undefined, owner.token);
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    const numericRow = imported.body.find((row: any) => row.type === 'numeric');
    assert.ok(numericRow, 'the numeric question is stored as a numeric question');
    assert.equal(numericRow.numericAnswer, 42, 'the numeric answer survives server normalization');

  });

  await t.test('automatic grading accepts fill blanks only with one- or two-word answers', async () => {
    const reviewId = await openReview(owner, 'fill-answer-length.pdf', true);
    // Fill-in-the-blank is auto-gradable only when the exact key is one or
    // two words. The server independently refuses a three-word key even if a
    // direct API client bypasses the copied prompt and browser checks.
    const shortFill = cmqQuestion({
      type: 'fill',
      text: 'مسجد به فرمان ______ ساخته شد.',
      options: [],
      correct: null,
      acceptedAnswers: ['شاه عباس'],
      cmq: { ...cmqQuestion().cmq, originalType: 'fill_blank', questionId: 'q-fill-short' }
    });
    const shortFillApproval = await approve(owner, reviewId, 'q-fill-short', shortFill, 5);
    assert.equal(shortFillApproval.status, 201, JSON.stringify(shortFillApproval.body));

    const longFill = cmqQuestion({
      type: 'fill',
      text: 'مسجد به فرمان ______ ساخته شد.',
      options: [],
      correct: null,
      acceptedAnswers: ['شاه عباس صفوی'],
      cmq: { ...cmqQuestion().cmq, originalType: 'fill_blank', questionId: 'q-fill-long' }
    });
    const longFillApproval = await approve(owner, reviewId, 'q-fill-long', longFill, 6);
    assert.equal(longFillApproval.status, 422, JSON.stringify(longFillApproval.body));
    assert.match(JSON.stringify(longFillApproval.body), /حداکثر یک یا دو واژه/);
    assert.equal(await approvalCount(reviewId), 1, 'only the one- or two-word fill blank receives approval');
  });

  await t.test('a rewritten answer is confirmed by the server, never by the request', async () => {
    // The key the teacher rewrote in the review screen: the offline reader
    // records that as a `teacher_confirmed` claim, and a claim is all a request
    // body can carry.
    const rewritten = cmqQuestion({
      text: 'سؤالی که معلم کلید آن را بازنویسی کرده است',
      cmq: { ...cmqQuestion().cmq, questionId: 'q-rewritten', provenance: 'teacher_confirmed' }
    });
    const reviewId = await openReview(owner, 'rewritten.pdf', true);

    // 1. `provenance: "teacher_confirmed"` on its own authorizes nothing.
    const forgedProvenance = await approve(owner, reviewId, 'q-rewritten', rewritten);
    assert.equal(forgedProvenance.status, 422, JSON.stringify(forgedProvenance.body));
    assert.match(JSON.stringify(forgedProvenance.body), /منشأ پاسخ/, 'a bare claim is refused at approval');

    // 2. Neither does the same claim in `sourceProvenance`, even when the request
    //    also supplies a structurally perfect confirmation record of its own.
    const forgedSource = cmqQuestion({
      text: 'سؤال با ادعای منشأ و تأیید ساختگی',
      cmq: {
        ...cmqQuestion().cmq,
        questionId: 'q-forged-source',
        sourceProvenance: 'teacher_confirmed',
        confirmation: {
          by: owner.userId,
          at: new Date().toISOString(),
          method: 'answer_change',
          signature: 'a'.repeat(64)
        }
      }
    });
    const forgedSourceApproval = await approve(owner, reviewId, 'q-forged-source', forgedSource);
    assert.equal(forgedSourceApproval.status, 422, JSON.stringify(forgedSourceApproval.body));
    assert.match(JSON.stringify(forgedSourceApproval.body), /منشأ پاسخ/);
    assert.equal(await approvalCount(reviewId), 0, 'a forged claim writes no approval');

    // 3. The teacher's own explicit confirmation, recorded by the server, is what
    //    makes the rewritten key approvable.
    const confirmed = await confirmAnswer(owner, reviewId, 'q-rewritten', rewritten);
    assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.confirmation.draftKey, 'q-rewritten');
    assert.match(confirmed.body.confirmation.answerFingerprint, /^[a-f0-9]{64}$/);
    const stored = await ctx.dataSource.query(
      `SELECT teacher_id AS "teacherId", draft_key AS "draftKey", signature
         FROM cmq_answer_confirmations WHERE review_id = $1`,
      [reviewId]
    );
    assert.equal(stored.length, 1, 'the server wrote exactly one confirmation record');
    assert.equal(stored[0].teacherId, owner.userId, 'bound to the authenticated teacher');
    assert.match(stored[0].signature, /^[a-f0-9]{64}$/, 'and signed by the server');
    const confirmationAudit = await ctx.dataSource.query(
      `SELECT count(*)::int AS count FROM audit_events WHERE action = 'cmq.answer_confirmed' AND entity_id = $1`,
      [reviewId]
    );
    assert.equal(confirmationAudit[0].count, 1, 'the confirmation is its own audited event');

    const approved = await approve(owner, reviewId, 'q-rewritten', rewritten);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));

    // 4. The record is bound to its draft: reusing it for another draft of the
    //    same session proves nothing.
    const otherDraft = await approve(owner, reviewId, 'q-other-draft', rewritten);
    assert.equal(otherDraft.status, 422, JSON.stringify(otherDraft.body));
    assert.match(JSON.stringify(otherDraft.body), /منشأ پاسخ/);

    // 5. And to its session: the same key in another review is unconfirmed again.
    const otherReview = await openReview(owner, 'rewritten-2.pdf', true);
    const otherSession = await approve(owner, otherReview, 'q-rewritten', rewritten);
    assert.equal(otherSession.status, 422, JSON.stringify(otherSession.body));
    assert.match(JSON.stringify(otherSession.body), /منشأ پاسخ/);

    // 6. A record this server did not sign proves nothing: every field still
    //    looks right, but the signature no longer verifies.
    await ctx.dataSource.query(`UPDATE cmq_answer_confirmations SET signature = $2 WHERE review_id = $1`, [
      reviewId,
      'b'.repeat(64)
    ]);
    const tampered = await approve(owner, reviewId, 'q-rewritten', rewritten);
    assert.equal(tampered.status, 422, JSON.stringify(tampered.body));
    assert.match(JSON.stringify(tampered.body), /منشأ پاسخ/, 'an unsigned or altered record is refused');

    const reconfirmed = await confirmAnswer(owner, reviewId, 'q-rewritten', rewritten);
    assert.equal(reconfirmed.status, 201, JSON.stringify(reconfirmed.body));

    // 7. Changing the answer after the confirmation invalidates it: the record
    //    names the key it was given for, not the draft.
    const changedAnswer = cmqQuestion({
      text: 'سؤالی که معلم کلید آن را بازنویسی کرده است',
      correct: 1,
      cmq: { ...cmqQuestion().cmq, questionId: 'q-rewritten', provenance: 'teacher_confirmed' }
    });
    const changedApproval = await approve(owner, reviewId, 'q-rewritten', changedAnswer);
    assert.equal(changedApproval.status, 422, JSON.stringify(changedApproval.body));
    assert.match(JSON.stringify(changedApproval.body), /منشأ پاسخ/, 'a changed key is not a confirmed key');

    // 8. Approving a question's content is a different decision: in the ordinary
    //    mode the same draft is approved and imported, and the row records the
    //    content approval while its answer state stays unconfirmed.
    const manualReview = await openReview(owner, 'manual-confirm.pdf', false);
    const manualApproval = await approve(owner, manualReview, 'q-manual', rewritten);
    assert.equal(manualApproval.status, 201, JSON.stringify(manualApproval.body));
    const manualImport = await importBatch(owner, manualReview, [{ draftKey: 'q-manual', question: rewritten }]);
    assert.equal(manualImport.status, 201, JSON.stringify(manualImport.body));
    const manualPayload = await storedPayload(manualImport.body.questions[0].id);
    assert.equal(manualPayload.cmq.provenance, 'unknown', 'approving the content confirms no answer');
    assert.equal(manualPayload.cmq.confirmation, null);
    assert.equal(manualPayload.cmq.sourceProvenance, 'teacher_confirmed', 'the claim itself is kept for the record');
    assert.equal(
      manualPayload.cmq.sourceEvidence.approval.by,
      owner.userId,
      'the content approval is recorded separately from the answer'
    );

    // 9. The import re-checks the confirmation itself: an approval is not enough,
    //    so removing the record between approval and import refuses the import.
    const importReview = await openReview(owner, 'import-recheck.pdf', true);
    assert.equal((await confirmAnswer(owner, importReview, 'q-recheck', rewritten)).status, 201);
    assert.equal((await approve(owner, importReview, 'q-recheck', rewritten)).status, 201);
    await ctx.dataSource.query('DELETE FROM cmq_answer_confirmations WHERE review_id = $1', [importReview]);
    const recheck = await importBatch(owner, importReview, [{ draftKey: 'q-recheck', question: rewritten }]);
    assert.equal(recheck.status, 422, JSON.stringify(recheck.body));
    assert.match(JSON.stringify(recheck.body), /منشأ پاسخ/, 'the import refuses an unconfirmed answer');
    assert.equal(await questionCount(owner.workspaceId), 3, 'the refused import wrote nothing');

    // 10. With the record back in place the same draft imports, and the question
    //     keeps the teacher's confirmation — re-signed over its own new row.
    assert.equal((await confirmAnswer(owner, importReview, 'q-recheck', rewritten)).status, 201);
    const finalImport = await importBatch(owner, importReview, [{ draftKey: 'q-recheck', question: rewritten }]);
    assert.equal(finalImport.status, 201, JSON.stringify(finalImport.body));
    assert.equal(finalImport.body.created, 1);
    const payload = await storedPayload(finalImport.body.questions[0].id);
    assert.equal(payload.cmq.provenance, 'teacher_confirmed', 'the confirmed answer is the trusted state');
    assert.equal(payload.cmq.confirmation.by, owner.userId);
    assert.equal(payload.cmq.confirmation.method, 'answer_change');
    assert.match(payload.cmq.confirmation.signature, /^[a-f0-9]{64}$/, 'signed over the new question row');
    assert.equal(payload.cmq.sourceProvenance, 'teacher_confirmed', 'the claim is preserved beside it');
    const leftover = await ctx.dataSource.query(
      'SELECT count(*)::int AS count FROM cmq_answer_confirmations WHERE review_id = $1',
      [importReview]
    );
    assert.equal(leftover[0].count, 0, 'the review-time record is consumed with the approval it accompanied');

    // The auto-grade review this test opened still holds the approval for the
    // confirmed draft; it is withdrawn so no session is left half-approved.
    assert.equal((await revoke(owner, reviewId, 'q-rewritten')).status, 200);
  });

  await t.test('a draft still under review imports only through an explicit approval', async () => {
    // A shaky draft: the extractor itself was unsure, so the review screen keeps
    // it in the "needs review" state. That state is a client-side fact only.
    const shaky = cmqQuestion({
      text: 'سؤالی که استخراج‌گر در آن مطمئن نبود',
      cmq: {
        ...cmqQuestion().cmq,
        questionId: 'q-shaky',
        provenance: 'inferred',
        confidence: { overall: 0.41, text: 0.5, options: 0.4, answer: 0.33, score: 0.2 }
      }
    });
    const reviewId = await openReview(owner, 'shaky.pdf');
    const before = await questionCount();

    // Review status alone imports nothing: no approval, no row.
    const bare = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: shaky }]);
    assert.equal(bare.status, 403, JSON.stringify(bare.body));
    assert.equal(await questionCount(), before, 'a review-status draft never imports by itself');

    // The very same shaky draft can be approved explicitly...
    const approved = await approve(owner, reviewId, 'q-1', shaky, 0);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    assert.match(approved.body.approval.contentHash, /^[a-f0-9]{64}$/, 'the approval stores a content hash');
    assert.equal(approved.body.approval.draftKey, 'q-1');
    assert.equal(approved.body.approval.position, 0);
    assert.ok(
      Math.abs(Date.parse(approved.body.approval.approvedAt) - Date.now()) < 5 * 60 * 1000,
      'the approval moment is the server clock'
    );

    const listing = await readReview(owner, reviewId);
    assert.equal(listing.status, 200, JSON.stringify(listing.body));
    assert.equal(listing.body.approvals.length, 1);
    assert.equal(listing.body.approvals[0].draftKey, 'q-1');
    assert.equal(listing.body.approvals[0].contentHash, approved.body.approval.contentHash);

    // ...and then it imports, with its uncertainty kept exactly as measured.
    const imported = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: shaky }]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.created, 1);
    const payload = await storedPayload(imported.body.questions[0].id);
    assert.equal(payload.cmq.provenance, 'inferred', 'an approval never certifies the answer');
    assert.equal(payload.cmq.confidence.overall, 0.41, 'the low confidence is not upgraded by the approval');
    assert.equal(payload.cmq.questionId, 'q-shaky');
  });

  await t.test('a complete question is approved on its own content; an incomplete one is refused', async () => {
    const reviewId = await openReview(owner, 'outside.pdf');
    const before = await questionCount();
    // The refusal the approval route still makes is the completeness one: a
    // teacher approves a *complete* question, so a draft with a mandatory field
    // missing earns no approval, however explicit its provenance claims to be.
    // (Sent straight to the route, without any grounding.)
    const incomplete = cmqQuestion({
      text: 'سؤال بدون پایه تحصیلی',
      grade: '',
      cmq: { ...cmqQuestion().cmq, questionId: 'q-incomplete' }
    });
    const refused = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/cmq-reviews/${reviewId}/approvals`,
      { draftKey: 'q-1', question: incomplete },
      owner.token
    );
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, 'VALIDATION_FAILED');
    assert.equal(await approvalCount(reviewId), 0, 'no approval is recorded for an incomplete question');
    assert.equal(await questionCount(), before, 'and no question is written');

    // A question the document does not contain is no longer refused: the
    // approval is the teacher's decision about the content, not the file's. The
    // approval is still required, and it is still the server's signature.
    const invented = cmqQuestion({
      text: 'پایتخت استرالیا کانبرا است',
      options: ['کانبرا', 'سیدنی'],
      cmq: { ...cmqQuestion().cmq, questionId: 'q-invented' }
    });
    const res = await approve(owner, reviewId, 'q-1', invented);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.match(res.body.approval.contentHash, /^[a-f0-9]{64}$/, 'the approval binds the exact reviewed content');
    const imported = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: invented }]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const payload = await storedPayload(imported.body.questions[0].id);
    assert.equal(payload.cmq.questionId, 'q-invented');
    assert.equal(payload.cmq.sourceEvidence.approval.by, owner.userId, 'the approval names the teacher');
    assert.match(payload.cmq.sourceEvidence.approval.signature, /^[a-f0-9]{64}$/, 'and the server signed it');
  });

  await t.test('an invalid question can be neither approved nor imported', async () => {
    const reviewId = await openReview(owner, 'invalid.pdf');
    const before = await questionCount();
    const oneOption = cmqQuestion({ text: 'سؤال با یک گزینه', options: ['تنها یک گزینه'] });
    const noText = cmqQuestion({ text: '' });
    const wrongAnswer = cmqQuestion({ text: 'سؤال با پاسخ خارج از گزینه‌ها', correct: 7 });

    // The approval route validates with the same pipeline as the import. (A
    // zero `points` value is normalized to 1 by the shared pipeline, so it is
    // not a blocking problem; the cases below really are.)
    const badOptionApproval = await approve(owner, reviewId, 'q-1', oneOption);
    assert.equal(badOptionApproval.status, 422, JSON.stringify(badOptionApproval.body));
    assert.equal(badOptionApproval.body.error.code, 'VALIDATION_FAILED');
    const badTextApproval = await approve(owner, reviewId, 'q-2', noText);
    assert.equal(badTextApproval.status, 422, JSON.stringify(badTextApproval.body));
    const badAnswerApproval = await approve(owner, reviewId, 'q-3', wrongAnswer);
    assert.equal(badAnswerApproval.status, 422, JSON.stringify(badAnswerApproval.body));
    assert.equal(await approvalCount(reviewId), 0, 'an invalid draft leaves no approval behind');
    assert.equal(await questionCount(), before);

    // A valid approval exists for q-1; the import of invalid content under that
    // key is still refused, before anything is written.
    const valid = cmqQuestion({ text: 'سؤال سالم برای مقایسه' });
    const approved = await approve(owner, reviewId, 'q-1', valid);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const badImport = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: oneOption }]);
    assert.equal(badImport.status, 422, JSON.stringify(badImport.body));
    assert.equal(await questionCount(), before, 'the refused import wrote nothing');
    assert.equal(await approvalCount(reviewId), 1, 'the refusal consumed no approval');

    // The same key with the approved content goes through.
    const okImport = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: valid }]);
    assert.equal(okImport.status, 201, JSON.stringify(okImport.body));
    assert.equal(okImport.body.created, 1);
    assert.equal(await questionCount(), before + 1);
  });

  await t.test('an approved question is imported, its approval consumed, the review closed', async () => {
    const reviewId = await openReview(owner, 'clean.pdf');
    const question = cmqQuestion();
    const before = await questionCount();
    const approved = await approve(owner, reviewId, 'q-1', question, 3);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    assert.equal(approved.body.approval.position, 3, 'the review order is kept with the approval');

    const res = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question }]);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.created, 1);
    assert.equal(res.body.questions.length, 1);

    const payload = await storedPayload(res.body.questions[0].id);
    assert.equal(payload.text, question.text, 'the imported row is in PostgreSQL');
    assert.equal(payload.cmq.questionId, 'q-1');

    // The approval is spent: the import itself is the lasting fact.
    assert.equal(await approvalCount(reviewId), 0, 'the approval for this review is consumed by its import');
    const listing = await readReview(owner, reviewId);
    assert.equal(listing.status, 200, JSON.stringify(listing.body));
    assert.equal(listing.body.approvals.length, 0, 'the consumed approval is not listed any more');
    const review = await reviewRow(reviewId);
    assert.equal(review.status, 'imported', 'the review session is closed by its own import');
    assert.equal(review.importedCount, 1);
    assert.equal(await questionCount(), before + 1);
  });

  await t.test('a forged client approval authorizes nothing and never reaches the payload', async () => {
    const reviewId = await openReview(owner, 'forged.pdf');
    const before = await questionCount();
    // A hostile body claiming the question is already approved.
    const forged = Object.assign(cmqQuestion({ text: 'سؤال با ادعای تأیید جعلی' }), {
      approved: true,
      status: 'approved',
      teacher_confirmed: true
    });

    const noApproval = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: forged }]);
    assert.equal(noApproval.status, 403, JSON.stringify(noApproval.body));
    assert.equal(await questionCount(), before, 'a self-declared approval imports nothing');

    // A made-up review id is indistinguishable from a missing one.
    const invented = await importBatch(owner, randomUUID(), [{ draftKey: 'q-1', question: forged }]);
    assert.equal(invented.status, 404, JSON.stringify(invented.body));
    assert.equal(invented.body.error.code, 'NOT_FOUND');
    // A malformed or absent review id is refused as invalid input.
    const malformed = await importBatch(owner, 'not-a-uuid', [{ draftKey: 'q-1', question: forged }]);
    assert.equal(malformed.status, 422, JSON.stringify(malformed.body));
    const absent = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/import`,
      { questions: [{ draftKey: 'q-1', question: forged }] },
      owner.token
    );
    assert.equal(absent.status, 422, JSON.stringify(absent.body));
    assert.equal(await questionCount(), before);

    // Even a real server approval does not let the forged fields through: the
    // pipeline normalizes the draft, so only the reviewed academic content and
    // the sanitized provenance block are stored.
    const approved = await approve(owner, reviewId, 'q-1', forged);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: forged }]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const payload = await storedPayload(imported.body.questions[0].id);
    assert.equal(payload.approved, undefined, 'the client’s approval claim never reaches the payload');
    assert.equal('approved' in payload, false);
    assert.equal('status' in payload, false);
    assert.equal(payload.teacher_confirmed, undefined);
    assert.equal(payload.cmq.provenance, 'explicit');
    assert.equal(payload.cmq.confirmation, null, 'no confirmation record is invented');
    assert.equal(JSON.stringify(payload).includes('teacher_confirmed'), false);
  });

  await t.test('an approval from another teacher is rejected', async () => {
    // Teacher B runs a genuine review in their own workspace.
    const reviewB = await openReview(other, 'foreign.pdf');
    const approvedB = await approve(other, reviewB, 'q-1', cmqQuestion());
    assert.equal(approvedB.status, 201, JSON.stringify(approvedB.body));
    const beforeOwner = await questionCount(owner.workspaceId);
    const beforeOther = await questionCount(other.workspaceId);

    // B can not push it into A's workspace: B is not a manager there.
    const crossWorkspace = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/import`,
      { reviewId: reviewB, questions: [{ draftKey: 'q-1', question: cmqQuestion() }] },
      other.token
    );
    assert.equal(crossWorkspace.status, 403, JSON.stringify(crossWorkspace.body));

    // A can not import using B's review id, and can not inject an approval into
    // B's session either: the path names B's workspace, so A is refused there.
    const stolen = await importBatch(owner, reviewB, [{ draftKey: 'q-1', question: cmqQuestion() }]);
    assert.equal(stolen.status, 404, JSON.stringify(stolen.body));
    assert.equal(stolen.body.error.code, 'NOT_FOUND', 'a foreign session is indistinguishable from a missing one');
    const injected = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${other.workspaceId}/cmq-reviews/${reviewB}/approvals`,
      { draftKey: 'q-2', question: cmqQuestion({ text: 'سؤال تزریقی' }) },
      owner.token
    );
    assert.equal(injected.status, 403, JSON.stringify(injected.body));
    const injectedListing = await readReview(other, reviewB);
    assert.equal(injectedListing.body.approvals.length, 1, 'A injected no approval into B’s session');
    assert.equal(await questionCount(owner.workspaceId), beforeOwner, 'nothing landed in A’s bank');
    assert.equal(await questionCount(other.workspaceId), beforeOther, 'nothing landed in B’s bank either');
    assert.equal(await approvalCount(reviewB), 1, 'B’s approval row is untouched');

    // B's own session still works, which proves the gate binds rather than breaks.
    const own = await importBatch(other, reviewB, [{ draftKey: 'q-1', question: cmqQuestion() }]);
    assert.equal(own.status, 201, JSON.stringify(own.body));
    assert.equal(own.body.created, 1);
    assert.equal(await questionCount(other.workspaceId), beforeOther + 1);
  });

  await t.test('an approval from another workspace is rejected', async () => {
    const reviewA = await openReview(owner, 'workspace-a.pdf');
    const approved = await approve(owner, reviewA, 'q-1', cmqQuestion());
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const beforeOther = await questionCount(other.workspaceId);

    // The workspace boundary, not the manager check: A is deliberately made a
    // manager of B's workspace, so the only thing that can refuse the request
    // is that the review session belongs to another workspace.
    await ctx.dataSource.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'teacher', 'active')`,
      [other.workspaceId, owner.userId]
    );
    const viaB = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${other.workspaceId}/questions/import`,
      { reviewId: reviewA, questions: [{ draftKey: 'q-1', question: cmqQuestion() }] },
      owner.token
    );
    assert.equal(viaB.status, 404, JSON.stringify(viaB.body));
    assert.equal(viaB.body.error.code, 'NOT_FOUND', 'a review of another workspace is a non-existent session here');
    assert.equal(await questionCount(other.workspaceId), beforeOther, 'nothing was written into B’s bank');
    assert.equal(await approvalCount(reviewA), 1, 'the approval is not consumed by a refused request');

    // The very same approval imports through its own workspace path.
    const viaA = await importBatch(owner, reviewA, [{ draftKey: 'q-1', question: cmqQuestion() }]);
    assert.equal(viaA.status, 201, JSON.stringify(viaA.body));
    assert.equal(viaA.body.created, 1);
  });

  await t.test('an approval from another import session is rejected', async () => {
    const sessionOne = await openReview(owner, 'session-one.pdf');
    const sessionTwo = await openReview(owner, 'session-two.pdf');
    const approved = await approve(owner, sessionOne, 'q-1', cmqQuestion());
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const before = await questionCount();

    const wrongSession = await importBatch(owner, sessionTwo, [{ draftKey: 'q-1', question: cmqQuestion() }]);
    assert.equal(wrongSession.status, 403, JSON.stringify(wrongSession.body));
    assert.equal(await questionCount(), before, 'a foreign session imports nothing');
    assert.equal(await approvalCount(sessionOne), 1, 'the approval stays bound to its own session');
    assert.equal(await approvalCount(sessionTwo), 0);

    const rightSession = await importBatch(owner, sessionOne, [{ draftKey: 'q-1', question: cmqQuestion() }]);
    assert.equal(rightSession.status, 201, JSON.stringify(rightSession.body));
    assert.equal(rightSession.body.created, 1);
    assert.equal(await questionCount(), before + 1);
  });

  await t.test('content changed after approval invalidates the approval', async () => {
    const reviewId = await openReview(owner, 'edited.pdf');
    const approved = await approve(owner, reviewId, 'q-1', cmqQuestion());
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const before = await questionCount();

    // A swapped answer key under the same draft key.
    const changedAnswer = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: cmqQuestion({ correct: 1 }) }]);
    assert.equal(changedAnswer.status, 409, JSON.stringify(changedAnswer.body));
    assert.equal(changedAnswer.body.error.code, 'CONFLICT');
    // Changed text under the same draft key: the document still proves it — the
    // sentence is in the file — but it is not the content the teacher approved.
    const changedTextQuestion = cmqQuestion({ text: 'متن تغییر‌یافته پس از تأیید معلم' });
    await ground(documentByReview.get(reviewId) || '', changedTextQuestion);
    const changedText = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: changedTextQuestion }]);
    assert.equal(changedText.status, 409, JSON.stringify(changedText.body));
    assert.equal(await questionCount(), before, 'no row was written for changed content');
    assert.equal(await approvalCount(reviewId), 1, 'a refused import does not consume the approval');

    // A no-op re-submission of the identical, approved payload still imports:
    // the approval is bound to content, not to a moment in time.
    const identical = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: cmqQuestion() }]);
    assert.equal(identical.status, 201, JSON.stringify(identical.body));
    assert.equal(identical.body.created, 1);
    const payload = await storedPayload(identical.body.questions[0].id);
    assert.equal(payload.correct, 0, 'the approved answer is the one that was stored');

    // A re-approval replaces the record: the edited content becomes the
    // approved content, and there is still just one approval for the key.
    const secondReview = await openReview(owner, 're-approved.pdf');
    const firstApproval = await approve(owner, secondReview, 'q-1', cmqQuestion());
    assert.equal(firstApproval.status, 201, JSON.stringify(firstApproval.body));
    const edited = cmqQuestion({ correct: 1, text: 'سؤال ویرایش‌شده و تأییدشده دوباره' });
    const secondApproval = await approve(owner, secondReview, 'q-1', edited);
    assert.equal(secondApproval.status, 201, JSON.stringify(secondApproval.body));
    assert.notEqual(secondApproval.body.approval.contentHash, firstApproval.body.approval.contentHash);
    const listing = await readReview(owner, secondReview);
    assert.equal(listing.body.approvals.length, 1, 'a re-approval replaces the record instead of adding one');
    assert.equal(listing.body.approvals[0].contentHash, secondApproval.body.approval.contentHash);
    const reImported = await importBatch(owner, secondReview, [{ draftKey: 'q-1', question: edited }]);
    assert.equal(reImported.status, 201, JSON.stringify(reImported.body));
    const rePayload = await storedPayload(reImported.body.questions[0].id);
    assert.equal(rePayload.correct, 1, 'the re-approved content is what imports');
    assert.equal(rePayload.text, 'سؤال ویرایش‌شده و تأییدشده دوباره');
  });

  await t.test('an excluded question is not imported', async () => {
    const reviewId = await openReview(owner, 'excluded.pdf');
    const kept = cmqQuestion({ text: 'سؤال نگه‌داشته‌شده' });
    const dropped = cmqQuestion({ text: 'سؤال پس‌گرفته‌شده' });
    assert.equal((await approve(owner, reviewId, 'q-1', kept, 0)).status, 201);
    assert.equal((await approve(owner, reviewId, 'q-2', dropped, 1)).status, 201);
    const before = await questionCount();

    const revoked = await revoke(owner, reviewId, 'q-2');
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal(revoked.body.ok, true);

    const listing = await readReview(owner, reviewId);
    assert.equal(listing.body.approvals.length, 1, 'only the surviving approval is listed');
    assert.equal(listing.body.approvals[0].draftKey, 'q-1');

    // The review screen sends exactly the questions that survived the review.
    const res = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: kept }]);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.created, 1);
    assert.equal(await questionCount(), before + 1);
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE workspace_id = $1', [
      owner.workspaceId
    ]);
    const texts = rows.map((row) => row.payload.text);
    assert.equal(texts.includes('سؤال نگه‌داشته‌شده'), true);
    assert.equal(texts.includes('سؤال پس‌گرفته‌شده'), false, 'the revoked draft never reached the bank');
  });

  await t.test('the review order survives the approval and the import', async () => {
    const reviewId = await openReview(owner, 'ordered.pdf');
    const first = cmqQuestion({ text: 'متن سؤال یک' });
    const second = cmqQuestion({ text: 'متن سؤال دو' });
    const third = cmqQuestion({ text: 'متن سؤال سه' });
    assert.equal((await approve(owner, reviewId, 'q-1', first, 0)).status, 201);
    assert.equal((await approve(owner, reviewId, 'q-2', second, 1)).status, 201);
    assert.equal((await approve(owner, reviewId, 'q-3', third, 2)).status, 201);

    const listing = await readReview(owner, reviewId);
    assert.deepEqual(
      listing.body.approvals.map((row: any) => row.draftKey),
      ['q-1', 'q-2', 'q-3'],
      'the session lists the approvals in review order'
    );

    // The teacher reordered the list before importing; the import keeps that.
    const res = await importBatch(owner, reviewId, [
      { draftKey: 'q-3', question: third },
      { draftKey: 'q-1', question: first },
      { draftKey: 'q-2', question: second }
    ]);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.created, 3);
    assert.deepEqual(
      res.body.questions.map((row: any) => row.text),
      ['متن سؤال سه', 'متن سؤال یک', 'متن سؤال دو'],
      'the response order is the submitted order'
    );
    for (const row of res.body.questions) {
      const payload = await storedPayload(row.id);
      assert.equal(payload.text, row.text, 'each created row is in PostgreSQL');
    }
  });

  await t.test('a mixed package imports only the eligible approved questions', async () => {
    const reviewId = await openReview(owner, 'mixed.pdf');
    const invalid = cmqQuestion({ text: 'سؤال ناقص بسته', options: ['تنها یک گزینه'] });
    const valid = cmqQuestion({ text: 'سؤال سالم بسته' });
    const unapproved = cmqQuestion({ text: 'سؤال تأییدنشده بسته' });
    const revokedQ = cmqQuestion({ text: 'سؤال پس‌گرفته‌شده بسته' });

    // The invalid draft can not be approved at all; q-3 is simply never approved.
    assert.equal((await approve(owner, reviewId, 'q-1', invalid)).status, 422);
    assert.equal((await approve(owner, reviewId, 'q-2', valid)).status, 201);
    assert.equal((await approve(owner, reviewId, 'q-4', revokedQ)).status, 201);
    assert.equal((await revoke(owner, reviewId, 'q-4')).status, 200);
    assert.equal(await approvalCount(reviewId), 1, 'the revoked approval is gone, the kept one survives');
    const baseline = await questionCount();

    // The whole package, all-or-nothing: one unapproved/invalid/revoked draft
    // refuses the entire request before anything is written.
    const whole = await importBatch(owner, reviewId, [
      { draftKey: 'q-1', question: invalid },
      { draftKey: 'q-2', question: valid },
      { draftKey: 'q-3', question: unapproved },
      { draftKey: 'q-4', question: revokedQ }
    ]);
    assert.equal(whole.status, 403, JSON.stringify(whole.body));
    assert.equal(await questionCount(), baseline, 'the refused package wrote nothing');
    assert.equal(await approvalCount(reviewId), 1, 'and consumed no approval');

    // An eligible draft beside an unapproved one is still refused as a whole.
    const unapprovedMix = await importBatch(owner, reviewId, [
      { draftKey: 'q-2', question: valid },
      { draftKey: 'q-3', question: unapproved }
    ]);
    assert.equal(unapprovedMix.status, 403, JSON.stringify(unapprovedMix.body));
    assert.equal(await questionCount(), baseline, 'still nothing written');
    assert.equal(await approvalCount(reviewId), 1);

    // An approved key paired with invalid content is refused as invalid input.
    const invalidMix = await importBatch(owner, reviewId, [{ draftKey: 'q-2', question: invalid }]);
    assert.equal(invalidMix.status, 422, JSON.stringify(invalidMix.body));
    assert.equal(await questionCount(), baseline, 'still nothing written');
    assert.equal(await approvalCount(reviewId), 1);

    // Only the eligible approved question goes in.
    const eligible = await importBatch(owner, reviewId, [{ draftKey: 'q-2', question: valid }]);
    assert.equal(eligible.status, 201, JSON.stringify(eligible.body));
    assert.equal(eligible.body.created, 1);
    assert.equal(await questionCount(), baseline + 1, 'exactly one row was imported');
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE workspace_id = $1', [
      owner.workspaceId
    ]);
    const texts = rows.map((row) => row.payload.text);
    assert.equal(texts.filter((text) => text === 'سؤال سالم بسته').length, 1);
    assert.equal(texts.includes('سؤال تأییدنشده بسته'), false);
    assert.equal(texts.includes('سؤال پس‌گرفته‌شده بسته'), false);
    assert.equal(texts.includes('سؤال ناقص بسته'), false);
  });

  await t.test('provenance, confidence, formulas and reviewed images survive the approval path', async () => {
    const rich = cmqQuestion({
      text: 'سؤال با فرمول و فراداده',
      formulas: ['F = m a', 'E = m c ^ 2'],
      cmq: {
        ...cmqQuestion().cmq,
        questionId: 'q-image',
        page: 12,
        confidence: { overall: 0.88, text: 0.9, options: 0.87, answer: 0.85, score: 0.8 }
      }
    });
    // Approval no longer depends on what the extractor proved from the uploaded
    // document: an image is part of the content the teacher reviews, and a
    // well-formed image travels with the question once the teacher approves it.
    // The same question without the image travels the approval path unchanged so
    // the metadata itself is still covered. (Image persistence on ordinary
    // questions is covered by integration.test.ts.)
    const withImage = {
      ...rich,
      assets: [{ path: 'assets/figure-1.png', mime: 'image/png', size: PNG_BYTES, dataUrl: PNG_DATA_URL }]
    };
    const reviewId = await openReview(owner, 'rich.pdf');
    const approvedImage = await approve(owner, reviewId, 'q-1', withImage, 0);
    assert.equal(approvedImage.status, 201, JSON.stringify(approvedImage.body));
    assert.deepEqual(approvedImage.body.warnings || [], [], 'a well-formed image needs no warning');

    const approved = await approve(owner, reviewId, 'q-2', rich, 1);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    assert.deepEqual(approved.body.warnings || [], [], 'formulas alone are valid CMQ content, so no warning');

    const res = await importBatch(owner, reviewId, [
      { draftKey: 'q-1', question: withImage },
      { draftKey: 'q-2', question: rich }
    ]);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.created, 2);

    // The approved image is stored, and the approval that authorized it is the
    // server's signature over this exact content.
    const imagePayload = await storedPayload(res.body.questions[0].id);
    assert.equal(
      Array.isArray(imagePayload.assets) && imagePayload.assets.length,
      1,
      'the reviewed image is stored with the question'
    );
    assert.equal(imagePayload.assets[0].path, 'assets/figure-1.png');
    assert.equal(imagePayload.cmq.sourceEvidence.approval.by, owner.userId, 'the approval names the teacher');
    assert.match(
      imagePayload.cmq.sourceEvidence.approval.signature,
      /^[a-f0-9]{64}$/,
      'and the server signed it'
    );

    const payload = await storedPayload(res.body.questions[1].id);

    assert.deepEqual(payload.formulas, ['F = m a', 'E = m c ^ 2'], 'the formulas are persisted');
    assert.equal(payload.assets, undefined, 'a question that carries no image stores none');

    assert.equal(payload.cmq.packageHash, PACKAGE_HASH);
    assert.equal(payload.cmq.sourceFile, 'physics-final.pdf');
    assert.equal(payload.cmq.page, 12);
    assert.equal(payload.cmq.questionId, 'q-image');
    assert.equal(payload.cmq.confidence.overall, 0.88, 'the measured confidence travels with the row');
    assert.equal(payload.cmq.confidence.answer, 0.85);
    assert.match(
      payload.cmq.importBatchId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      'the batch id is a server uuid'
    );
    assert.equal(payload.cmq.importBatchId, res.body.questions[0].cmq.importBatchId);
    assert.ok(Math.abs(Date.parse(payload.cmq.importedAt) - Date.now()) < 5 * 60 * 1000);
  });

  await t.test('an import approval is not an answer confirmation', async () => {
    const reviewId = await openReview(owner, 'no-confirm.pdf');
    const question = cmqQuestion();
    const approved = await approve(owner, reviewId, 'q-1', question, 0);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const approvedHash = approved.body.approval.contentHash as string;
    const res = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question }]);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const id = res.body.questions[0].id as string;

    const payload = await storedPayload(id);
    assert.equal(payload.cmq.provenance, 'explicit', 'the explicit package stays explicit');
    assert.notEqual(payload.cmq.provenance, 'teacher_confirmed');
    assert.equal(payload.cmq.confirmation, null, 'approving a question confirms no answer');
    assert.equal(payload.cmq.sourceProvenance, 'explicit');
    // The content approval is signed — it is a teacher decision a workspace
    // backup must not be able to forge — but that is still not an answer
    // confirmation: no confirmation record exists and the answer state is not
    // `teacher_confirmed`. The only signature on the block belongs to the
    // approval.
    assert.equal(payload.cmq.confirmation, null);
    assert.match(payload.cmq.sourceEvidence.approval.signature, /^[a-f0-9]{64}$/);

    // And nothing was claimed in the audit trail either.
    assert.equal(await auditCount('question.answer_confirmed', id), 0);
    const strayConfirmations = await ctx.dataSource.query(
      `SELECT entity_id AS "entityId", actor_user_id AS "actorUserId", created_at AS "createdAt", metadata
         FROM audit_events WHERE action = 'question.answer_confirmed' ORDER BY created_at`
    );
    assert.deepEqual(strayConfirmations, [], 'the whole suite confirmed no answer yet');
    // The approval itself is its own audited decision, on its own session.
    const sessionAudit = await ctx.dataSource.query(
      `SELECT action, entity, entity_id AS "entityId", metadata, created_at AS "createdAt"
         FROM audit_events WHERE entity_id = $1 ORDER BY created_at`,
      [reviewId]
    );
    assert.deepEqual(
      sessionAudit,
      [
        {
          action: 'cmq.question_approved',
          entity: 'cmq_import_review',
          entityId: reviewId,
          metadata: { draftKey: 'q-1', contentHash: approvedHash },
          createdAt: sessionAudit[0]?.createdAt
        }
      ],
      'the approval decision is audited exactly once, on its own session'
    );
  });

  await t.test('a draft that arrives without its source block is refused, not treated as ordinary', async () => {
    const reviewId = await openReview(owner, 'offline.pdf');
    const plain = plainQuestion();
    const claimed = cmqQuestion({
      text: 'سؤال با ادعای تأیید معلم',
      cmq: {
        ...cmqQuestion().cmq,
        questionId: 'q-self-certified',
        provenance: 'teacher_confirmed',
        confirmation: { by: owner.userId, at: '2030-01-01T00:00:00.000Z', method: 'answer_change' }
      }
    });
    // A CMQ review route receives CMQ drafts only. A body that carries no source
    // block is refused instead of becoming an ordinary question that skips the
    // source check — the shape a client would use to dodge it.
    const plainApproved = await approve(owner, reviewId, 'q-1', plain);
    assert.equal(plainApproved.status, 422, JSON.stringify(plainApproved.body));
    assert.match(String(plainApproved.body.error?.message || ''), /هویت CMQ/);
    // With no approval there is nothing to import either: the draft is refused
    // before anything is written.
    const plainImported = await importBatch(owner, reviewId, [{ draftKey: 'q-1', question: plain }]);
    assert.ok(plainImported.status >= 400, `the import is refused: ${JSON.stringify(plainImported.body)}`);

    // A package that *does* carry its block is unaffected, and a self-asserted
    // confirmation in it is still not a confirmation.
    assert.equal((await approve(owner, reviewId, 'q-2', claimed)).status, 201);
    const res = await importBatch(owner, reviewId, [{ draftKey: 'q-2', question: claimed }]);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.created, 1);

    const claimedPayload = await storedPayload(res.body.questions[0].id);
    assert.equal(claimedPayload.cmq.provenance, 'unknown', 'a claimed confirmation is still not a confirmation');
    assert.equal(claimedPayload.cmq.sourceProvenance, 'teacher_confirmed', 'the claim itself is preserved');
    assert.equal(claimedPayload.cmq.confirmation, null, 'the forged record never reached the database');
    assert.equal(
      claimedPayload.cmq.sourceEvidence.approval.by,
      owner.userId,
      'the teacher’s explicit approval of the content is recorded'
    );
  });

  await t.test('R1/R2 behaviour still holds on imported rows', async () => {
    const question = cmqQuestion();
    const res = await importApproved(owner, [question]);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const id = res.body.questions[0].id as string;

    // The approved content joins an exam exactly as it was imported: the gate
    // is the approval, never the document it may or may not name.
    const exam = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      {
        title: 'آزمون دروازه تأیید',
        grade: 'ششم',
        subject: 'ریاضی',
        durationMinutes: 10,
        // Exactly 20 points: the publish gate refuses any other total.
        questions: [{ questionId: id, points: 20 }]
      },
      owner.token
    );
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    const published = await helpers.api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, owner.token);
    assert.ok([200, 201].includes(published.status), JSON.stringify(published.body));
    const snapshots = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [
      exam.body.id
    ]);
    const frozen = snapshots[0].published_snapshot.questions[0];
    assert.equal(frozen.cmq.questionId, 'q-1', 'the frozen snapshot keeps the source record');
    assert.equal(frozen.cmq.provenance, 'explicit', 'and the provenance the row was published with');
    assert.equal(frozen.cmq.confirmation, null, 'no answer confirmation existed yet');

    // A teacher edit that rewrites the answer is the one action that confirms.
    const confirmed = await helpers.api(ctx, 'PATCH', `/questions/${id}`, { correct: 1 }, owner.token);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.cmq.provenance, 'teacher_confirmed');
    assert.equal(confirmed.body.cmq.confirmation.by, owner.userId);
    assert.equal(confirmed.body.cmq.confirmation.method, 'answer_change');
    assert.match(confirmed.body.cmq.confirmation.signature, /^[a-f0-9]{64}$/, 'the confirmation is signed');
    assert.equal(confirmed.body.cmq.sourceProvenance, 'explicit');

    const payload = await storedPayload(id);
    assert.equal(payload.cmq.provenance, 'teacher_confirmed');
    assert.match(payload.cmq.confirmation.signature, /^[a-f0-9]{64}$/);
    assert.equal(await auditCount('question.answer_confirmed', id), 1, 'the review is audited exactly once');

    // The edit replaced the content the approval was signed over, so the row no
    // longer carries an approval this server can prove: it leaves every exam
    // until a teacher approves the new content again.
    const afterEdit = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      {
        title: 'آزمون پس از ویرایش',
        grade: 'ششم',
        subject: 'ریاضی',
        durationMinutes: 10,
        questions: [{ questionId: id, points: 20 }]
      },
      owner.token
    );
    assert.equal(afterEdit.status, 422, JSON.stringify(afterEdit.body));
    assert.match(
      String(afterEdit.body.error?.message || ''),
      /تأیید معلم/,
      'an edited question needs a fresh, signed approval before it joins an exam'
    );
  });
});
