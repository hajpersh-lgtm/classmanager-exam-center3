import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { questionContentFingerprint } from '../modules/questions/cmq-import-approval';
import { verifyContentApprovalSignature } from '../modules/questions/cmq-provenance';

/**
 * The CMQ teacher approval, on its own — with no source document anywhere.
 *
 * The policy changed: a teacher's approval of a CMQ question no longer depends
 * on a source document, a PDF or a match verdict. It is a server-signed (HMAC)
 * approval over the *complete* content, recorded by the server on the question's
 * own row. A question is approvable only when every mandatory field is present
 * (grade, subject, chapter or topic, difficulty, a supported type, text, points
 * and the type-specific answer/options).
 *
 * This suite proves that decision end to end, against the real HTTP API and real
 * PostgreSQL, the way the other CMQ suites do:
 *
 *  - a complete question is approved — and rejected — with no document at all;
 *  - an incomplete question is refused, each refusal naming the missing field;
 *  - a forged or tampered approval signature authorizes nothing;
 *  - editing the content after approval voids the approval until re-approval;
 *  - an approval never travels to a copied row;
 *  - another teacher's workspace can not approve, read or publish the question;
 *  - the shared bank and the exam accept a row only behind a valid approval, and
 *    no other publication route (exam create/publish, bank publish, the
 *    platform-admin share) is a way around the gate.
 *
 * The signature checks are pinned twice: through the HTTP gates (which verify
 * the HMAC on the server) and directly against `verifyContentApprovalSignature`
 * in this process, so removing either the check or the gate makes a test fail.
 */

process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-teacher-approval-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-teacher-approval-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-teacher-approval-signing-root-2026';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET =
  process.env.SUPER_ADMIN_BOOTSTRAP_SECRET || 'cmq-teacher-approval-bootstrap-secret-2026-very-long';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_teacher_approval_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/** A complete question. Every mandatory field is present. */
function completeQuestion(overrides: Record<string, any> = {}) {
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
    explanation: 'قانون دوم نیوتون.',
    cmq: {
      packageHash: 'b'.repeat(64),
      sourceFile: 'teacher-review.pdf',
      questionId: 'q-1',
      originalType: 'single_choice',
      provenance: 'explicit',
      confidence: { overall: 0.9 }
    },
    ...overrides
  };
}

test('CMQ teacher approval — a server-signed approval over complete content, with no source document', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ teacher-approval test database (${error?.code || error?.message})`);
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  type Actor = { token: string; workspaceId: string; userId: string; email: string; password: string };

  async function teacher(label: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('cmqtap');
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

  /** Creates a CMQ question through the ordinary create route — no document, ever. */
  async function createQuestion(actor: Actor, overrides: Record<string, any> = {}) {
    const res = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions`,
      completeQuestion(overrides),
      actor.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  }

  /** The explicit teacher approval of the stored (possibly just-edited) content. */
  async function approve(actor: Actor, questionId: string, body: Record<string, any> = {}) {
    return helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { approveSource: true, ...body }, actor.token);
  }

  /** The teacher's review decision on a stored question (approved / rejected / needs_edit). */
  async function reviewDecision(actor: Actor, questionId: string, decision: string) {
    return helpers.api(ctx, 'POST', `/questions/${questionId}/review`, { decision }, actor.token);
  }

  /** The stored payload and everything the server recorded about its approval. */
  async function stored(questionId: string) {
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [questionId]);
    assert.equal(rows.length, 1, 'the question row exists');
    const payload = rows[0].payload;
    const cmq = payload && typeof payload === 'object' ? payload.cmq : null;
    const evidence = cmq && typeof cmq === 'object' ? cmq.sourceEvidence : null;
    return {
      payload,
      evidence: evidence && typeof evidence === 'object' ? evidence : null,
      approval: evidence && evidence.approval ? evidence.approval : null,
      review: evidence && evidence.review ? evidence.review : null
    };
  }

  async function setPayload(questionId: string, payload: any) {
    await ctx.dataSource.query('UPDATE questions SET payload = $1::jsonb WHERE id = $2', [
      JSON.stringify(payload),
      questionId
    ]);
  }

  /** Writes one field of the stored payload directly — the shape a broken or hostile writer leaves behind. */
  async function poisonPayload(questionId: string, changes: Record<string, any>) {
    const { payload } = await stored(questionId);
    await setPayload(questionId, Object.assign({}, payload, changes));
  }

  /** The server's own answer about the question, from the paged bank listing. */
  async function provenanceOf(actor: Actor, questionId: string) {
    const res = await helpers.api(
      ctx,
      'GET',
      `/workspaces/${actor.workspaceId}/questions?page=1&pageSize=200`,
      undefined,
      actor.token
    );
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const items: any[] = Array.isArray(res.body?.items) ? res.body.items : res.body;
    const row = items.find((item) => item.id === questionId);
    assert.ok(row, 'the question is listed in its own workspace');
    return row.cmqProvenance;
  }

  async function registryRow(workspaceId: string, questionId: string) {
    const rows = await ctx.dataSource.query(
      `SELECT classification, classification_source AS "classificationSource", review_status AS "reviewStatus", signature
         FROM cmq_question_registry WHERE workspace_id = $1 AND question_id = $2`,
      [workspaceId, questionId]
    );
    return rows[0] || null;
  }

  async function auditCount(action: string, entityId: string) {
    const rows = await ctx.dataSource.query(
      'SELECT count(*)::int AS count FROM audit_events WHERE action = $1 AND entity_id = $2',
      [action, entityId]
    );
    return rows[0].count as number;
  }

  async function sourceDocumentCount(workspaceId: string) {
    const rows = await ctx.dataSource.query(
      'SELECT count(*)::int AS count FROM cmq_source_documents WHERE workspace_id = $1',
      [workspaceId]
    );
    return rows[0].count as number;
  }

  function createExam(actor: Actor, questionIds: string[], title = 'آزمون تأیید معلم') {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/exams`,
      // The publish gate requires the whole exam to add up to exactly 20 points.
      { title, durationMinutes: 10, questions: questionIds.map((questionId) => ({ questionId, points: 20 })) },
      actor.token
    );
  }

  const publishExam = (examId: string, token: string) => helpers.api(ctx, 'POST', `/exams/${examId}/publish`, {}, token);
  const publishQuestion = (questionId: string, token: string) =>
    helpers.api(ctx, 'POST', `/questions/${questionId}/publish`, {}, token);

  /**
   * Rewrites one field of the stored approval. `mutator` receives a deep copy of
   * the whole payload and returns the payload to store — the exact edit a
   * hostile backup file or a hand-written row would make.
   */
  async function withApprovalEdit(questionId: string, mutator: (payload: any) => any, run: () => Promise<void>) {
    const { payload } = await stored(questionId);
    const original = JSON.parse(JSON.stringify(payload));
    try {
      // The mutator works on its own copy: it may mutate what it is given, and
      // the restore below must always be the untouched original.
      await setPayload(questionId, mutator(JSON.parse(JSON.stringify(original))));
      await run();
    } finally {
      await setPayload(questionId, original);
    }
  }

  /** The exact bytes the server signs an approval over (cmq-provenance.ts). */
  function approvalSignatureInput(
    questionId: string,
    approval: { by: string; at: string; verdict: string; contentFingerprint: string }
  ): string {
    return JSON.stringify([
      'cmq-approval-v1',
      questionId,
      approval.contentFingerprint,
      approval.verdict,
      approval.by,
      approval.at
    ]);
  }

  const owner = await teacher('Approval Owner');
  const other = await teacher('Approval Other');

  // ------------------------------------------------------------------ 1. approve

  await t.test('a complete question is approved with no source document at all', async () => {
    assert.equal(await sourceDocumentCount(owner.workspaceId), 0, 'this workspace never uploaded a document');

    const questionId = await createQuestion(owner);
    const row = await registryRow(owner.workspaceId, questionId);
    assert.ok(row, 'the server registered the question');
    assert.equal(row.classification, 'cmq', 'a question claiming CMQ origin stays on the CMQ path');
    assert.ok(row.signature, 'the registry row is signed');

    const before = await provenanceOf(owner, questionId);
    assert.equal(before.status, 'needs_approval', 'being complete is not being approved');

    const approved = await approve(owner, questionId);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));

    const afterApproval = await provenanceOf(owner, questionId);
    assert.equal(afterApproval.status, 'approved', 'the approval makes the question usable');
    assert.equal(afterApproval.reason, '');

    const { payload, evidence, approval, review } = await stored(questionId);
    assert.ok(evidence, 'the approval is recorded on the question’s own CMQ block');
    assert.ok(approval, 'the approval record exists');
    assert.equal(approval.by, owner.userId, 'the approval names the teacher who gave it');
    assert.ok(!Number.isNaN(Date.parse(approval.at)), 'the approval carries a server moment');
    assert.equal(review && review.status, 'approved', 'the review decision beside it is approved');
    assert.equal(review && review.by, owner.userId);
    assert.match(approval.signature, /^[a-f0-9]{64}$/, 'the approval is signed');
    assert.equal(
      evidence && evidence.contentFingerprint,
      questionContentFingerprint(payload),
      'the stored fingerprint is the fingerprint of the stored content'
    );
    assert.equal(approval.contentFingerprint, evidence && evidence.contentFingerprint);
    assert.equal(
      verifyContentApprovalSignature(questionId, approval),
      true,
      'the signature verifies against this question row in this process'
    );

    // The decision is audited, once, named after the teacher's decision and
    // carrying the content it was given for.
    assert.equal(await auditCount('cmq.question_approved', questionId), 1);
    const events = await ctx.dataSource.query(
      `SELECT metadata FROM audit_events WHERE action = 'cmq.question_approved' AND entity_id = $1`,
      [questionId]
    );
    assert.equal(events[0].metadata.decision, 'approved');
    assert.equal(events[0].metadata.contentFingerprint, approval.contentFingerprint);

    assert.equal(await sourceDocumentCount(owner.workspaceId), 0, 'still no document anywhere in the workspace');
  });

  // ------------------------------------------------------------------ 2. reject

  await t.test('a question is rejected by the teacher with no source document at all', async () => {
    const questionId = await createQuestion(owner, { text: 'سؤالی که معلم رد می‌کند' });
    assert.equal(await sourceDocumentCount(owner.workspaceId), 0);

    const rejected = await reviewDecision(owner, questionId, 'rejected');
    assert.ok([200, 201].includes(rejected.status), JSON.stringify(rejected.body));
    assert.equal(rejected.body.provenance.status, 'rejected', 'the server reports the rejection');
    assert.match(rejected.body.provenance.reason, /رد/);

    const { approval, review } = await stored(questionId);
    assert.equal(approval, null, 'a rejection records no approval');
    assert.equal(review && review.status, 'rejected');
    assert.equal(review && review.by, owner.userId);

    // A rejected question stays out of exams and out of the shared bank.
    const exam = await createExam(owner, [questionId], 'آزمون سؤال ردشده');
    assert.equal(exam.status, 422, JSON.stringify(exam.body));
    assert.match(String(exam.body.error?.message || ''), /رد کرده/);
    const published = await publishQuestion(questionId, owner.token);
    assert.equal(published.status, 422, JSON.stringify(published.body));
    assert.match(String(published.body.error?.message || ''), /رد کرده/);

    assert.equal(await auditCount('cmq.question_reviewed', questionId), 1);
    const events = await ctx.dataSource.query(
      `SELECT metadata FROM audit_events WHERE action = 'cmq.question_reviewed' AND entity_id = $1`,
      [questionId]
    );
    assert.equal(events[0].metadata.decision, 'rejected');

    const shared = await helpers.api(ctx, 'GET', '/questions/shared', undefined, other.token);
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
    assert.equal(
      (shared.body.items || shared.body).some((row: any) => row.id === questionId),
      false,
      'a rejected question never reaches the shared bank'
    );
  });

  // -------------------------------------------------------------- 2b. needs edit

  await t.test('a question sent back for editing loses its approval and stays out of exams', async () => {
    const questionId = await createQuestion(owner, { text: 'سؤالی که معلم برای اصلاح برمی‌گرداند' });
    const approved = await reviewDecision(owner, questionId, 'approved');
    assert.ok([200, 201].includes(approved.status), JSON.stringify(approved.body));
    assert.ok((await stored(questionId)).approval, 'the approval exists before the decision');

    // «نیازمند اصلاح» is the third decision the panel offers, and it needs no
    // document either: it only ever removes the authority the approval carried.
    const needsEdit = await reviewDecision(owner, questionId, 'needs_edit');
    assert.ok([200, 201].includes(needsEdit.status), JSON.stringify(needsEdit.body));
    assert.notEqual(needsEdit.body.provenance.status, 'approved', 'a question sent back is not approved');

    const { approval, review } = await stored(questionId);
    assert.equal(approval, null, 'the earlier approval is dropped');
    assert.equal(review && review.status, 'needs_edit');
    assert.equal(review && review.by, owner.userId);

    const exam = await createExam(owner, [questionId], 'آزمون سؤال نیازمند اصلاح');
    assert.equal(exam.status, 422, JSON.stringify(exam.body));
    assert.equal(await auditCount('cmq.question_reviewed', questionId), 2);
  });

  // --------------------------------------------------------------- 3. incomplete

  await t.test('an incomplete question can not be approved — each refusal is explicit', async () => {
    // Each case starts from a complete question and removes exactly one
    // mandatory field in the approval request. The refusal names the field, and
    // nothing is written: no approval, and not even the broken edit itself.
    const cases: Array<{ label: string; body: Record<string, any>; field: string; fragment: string }> = [
      { label: 'پایه تحصیلی', body: { grade: '' }, field: 'grade', fragment: 'پایه تحصیلی' },
      { label: 'درس', body: { subject: '' }, field: 'subject', fragment: 'درس' },
      { label: 'فصل یا مبحث', body: { chapter: '', topic: '' }, field: 'chapter', fragment: 'فصل یا مبحث' },
      // A legacy difficulty value outside the standard list is preserved by the
      // normalizer, so it reaches the mandatory-field gate as missing.
      { label: 'سطح دشواری', body: { difficulty: 'نامعلوم' }, field: 'difficulty', fragment: 'سطح دشواری' },
      { label: 'متن سؤال', body: { text: '' }, field: 'text', fragment: 'متن سؤال' },
      { label: 'گزینه‌ها', body: { options: ['تنها یک گزینه'] }, field: 'options', fragment: 'گزینه' },
      { label: 'پاسخ صحیح', body: { correct: 9 }, field: 'answer', fragment: 'صحیح' }
    ];

    for (const item of cases) {
      const questionId = await createQuestion(owner, { text: `سؤال ناقص — ${item.field}` });
      const before = await stored(questionId);
      const refusal = await approve(owner, questionId, item.body);
      assert.equal(refusal.status, 422, `${item.field}: ${JSON.stringify(refusal.body)}`);
      assert.equal(refusal.body.error?.code, 'VALIDATION_FAILED', `${item.field}: the refusal is a validation error`);
      // Every refusal is explicit: the message names the exact missing field,
      // which is what the review screen shows on the field itself.
      const message = String(refusal.body.error?.message || '');
      assert.ok(
        message.includes(item.fragment),
        `${item.field}: the refusal is explicit about the missing field (${item.fragment}) — got: ${message}`
      );

      const after = await stored(questionId);
      assert.equal(after.approval, null, `${item.field}: no approval is recorded for an incomplete question`);
      assert.deepEqual(
        after.payload,
        before.payload,
        `${item.field}: the broken edit itself was not saved — the row keeps the state it was in`
      );
    }

    // Two mandatory fields cannot be made missing through the approval API at
    // all, because the shared pipeline completes them server-side: a missing
    // `points` becomes 1 and an unsupported `type` becomes `mcq`. The gate still
    // fails closed for a row that somehow carries them incomplete — exactly the
    // state a legacy row, a restore or a hostile writer produces — so the
    // refusal is asserted on the stored row, where every publication gate reads it.
    for (const incomplete of [
      { label: 'بارم', changes: { points: 0 } },
      { label: 'نوع سؤال', changes: { type: 'unsupported' } }
    ]) {
      const questionId = await createQuestion(owner, { text: `سؤال ناقص ذخیره‌شده — ${incomplete.label}` });
      assert.equal((await approve(owner, questionId)).status, 200, 'the row is complete before it is poisoned');
      const exam = await createExam(owner, [questionId], `آزمون ناقص — ${incomplete.label}`);
      assert.equal(exam.status, 201, JSON.stringify(exam.body));
      await poisonPayload(questionId, incomplete.changes);

      const attach = await createExam(owner, [questionId], `آزمون ناقص دوباره — ${incomplete.label}`);
      assert.equal(attach.status, 422, `${incomplete.label}: an incomplete row can not join an exam`);
      assert.match(String(attach.body.error?.message || ''), /کامل نیست/);
      const publish = await publishExam(exam.body.id, owner.token);
      assert.equal(publish.status, 422, `${incomplete.label}: an incomplete row can not be published in an exam`);
      assert.match(String(publish.body.error?.message || ''), /کامل نیست/);
      const bank = await publishQuestion(questionId, owner.token);
      assert.equal(bank.status, 422, `${incomplete.label}: an incomplete row can not enter the shared bank`);
      assert.match(String(bank.body.error?.message || ''), /کامل نیست/);
    }
  });

  // ------------------------------------------------------------------ 4. forged

  await t.test('an approval with a forged or tampered signature authorizes nothing', async () => {
    const questionId = await createQuestion(owner, { text: 'سؤال با امضای جعلی' });
    assert.equal((await approve(owner, questionId)).status, 200);
    const genuine = JSON.parse(JSON.stringify((await stored(questionId)).approval));
    assert.ok(genuine, 'the genuine approval exists');
    assert.equal(verifyContentApprovalSignature(questionId, genuine), true);

    // A valid-shape digest that the server never issued.
    await withApprovalEdit(
      questionId,
      (payload) => {
        payload.cmq.sourceEvidence.approval.signature = 'e'.repeat(64);
        return payload;
      },
      async () => {
        assert.equal(verifyContentApprovalSignature(questionId, (await stored(questionId)).approval), false);
        const exam = await createExam(owner, [questionId], 'آزمون امضای جعلی');
        assert.equal(exam.status, 422, JSON.stringify(exam.body));
        assert.match(String(exam.body.error?.message || ''), /تأیید/);
        const bank = await publishQuestion(questionId, owner.token);
        assert.equal(bank.status, 422, 'the bank refuses a question whose approval does not verify');
        const state = await provenanceOf(owner, questionId);
        assert.equal(state.status, 'needs_approval', 'an unverifiable approval is no approval');
      }
    );

    // The reviewer is part of the signed input: swapping `by` voids the signature.
    await withApprovalEdit(
      questionId,
      (payload) => {
        payload.cmq.sourceEvidence.approval.by = other.userId;
        return payload;
      },
      async () => {
        assert.equal(verifyContentApprovalSignature(questionId, (await stored(questionId)).approval), false);
        const exam = await createExam(owner, [questionId], 'آزمون بازنویسی تأییدکننده');
        assert.equal(exam.status, 422, 'an approval renamed to another teacher authorizes nothing');
      }
    );

    // A signature computed with the wrong key over the correct input is still a
    // forgery: shape validity is not authenticity.
    const forged = createHmac('sha256', 'attacker-key-not-the-server-secret')
      .update(approvalSignatureInput(questionId, genuine))
      .digest('hex');
    await withApprovalEdit(
      questionId,
      (payload) => {
        payload.cmq.sourceEvidence.approval.signature = forged;
        return payload;
      },
      async () => {
        assert.match(forged, /^[a-f0-9]{64}$/, 'the forgery has the shape of a real signature');
        assert.equal(verifyContentApprovalSignature(questionId, (await stored(questionId)).approval), false);
        const exam = await createExam(owner, [questionId], 'آزمون کلید جعلی');
        assert.equal(exam.status, 422, 'a signature from another key authorizes nothing');
      }
    );

    // Control: `withApprovalEdit` restored the genuine payload, so the very same
    // request passes again — the refusals above were about the signature, not a
    // broken question.
    const restored = await stored(questionId);
    assert.deepEqual(restored.approval, genuine, 'the genuine approval is back on the row');
    assert.equal(verifyContentApprovalSignature(questionId, restored.approval), true);
    const exam = await createExam(owner, [questionId], 'آزمون امضای سالم');
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    assert.equal((await publishExam(exam.body.id, owner.token)).status, 201, 'the exam publishes with the genuine approval');
  });

  // ------------------------------------------------------------------- 5. edited

  await t.test('editing the question after approval invalidates the approval until it is approved again', async () => {
    const questionId = await createQuestion(owner, { text: 'متن پیش از ویرایش' });
    assert.equal((await approve(owner, questionId)).status, 200);
    const firstFingerprint = (await stored(questionId)).evidence?.contentFingerprint;
    assert.ok(firstFingerprint);

    // An ordinary edit — no approval flag — rewrites reviewed content.
    const edited = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${questionId}`,
      { text: 'متن ویرایش‌شده پس از تأیید' },
      owner.token
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    const { approval, evidence } = await stored(questionId);
    assert.equal(approval, null, 'the approval is gone: it was given for other content');
    assert.notEqual(evidence && evidence.contentFingerprint, firstFingerprint, 'the fingerprint follows the content');
    const state = await provenanceOf(owner, questionId);
    assert.equal(state.status, 'needs_approval', 'the edited row no longer counts as approved');

    const refusedExam = await createExam(owner, [questionId], 'آزمون پس از ویرایش');
    assert.equal(refusedExam.status, 422, JSON.stringify(refusedExam.body));
    assert.match(String(refusedExam.body.error?.message || ''), /تأیید|بازبینی/);
    const refusedBank = await publishQuestion(questionId, owner.token);
    assert.equal(refusedBank.status, 422, 'the bank refuses the edited row too');

    // Re-approval binds the approval to the new content.
    assert.equal((await approve(owner, questionId)).status, 200);
    const reApproved = await stored(questionId);
    assert.ok(reApproved.approval, 'the question is approved again');
    assert.equal(
      reApproved.evidence && reApproved.evidence.contentFingerprint,
      questionContentFingerprint(reApproved.payload),
      'the new approval covers exactly the edited content'
    );
    assert.equal((await provenanceOf(owner, questionId)).status, 'approved');
    const exam = await createExam(owner, [questionId], 'آزمون تأییدشده دوباره');
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    assert.equal((await publishExam(exam.body.id, owner.token)).status, 201, 're-approval restores exam use');
    const bank = await publishQuestion(questionId, owner.token);
    assert.ok([200, 201].includes(bank.status), JSON.stringify(bank.body));

    // Control: an edit that touches no reviewed content keeps the approval.
    const untouched = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { tags: ['برچسب'] }, owner.token);
    assert.equal(untouched.status, 200, JSON.stringify(untouched.body));
    const afterTagEdit = await stored(questionId);
    assert.ok(afterTagEdit.approval, 'an edit outside the reviewed content does not void the approval');
    assert.equal((await provenanceOf(owner, questionId)).status, 'approved');
  });

  // -------------------------------------------------------------------- 6. copy

  await t.test('an approval is not carried to a copied question', async () => {
    const questionId = await createQuestion(owner, { text: 'سؤال اصلی برای کپی' });
    assert.equal((await approve(owner, questionId)).status, 200);
    assert.ok((await stored(questionId)).approval, 'the source row is approved');

    const copied = await helpers.api(ctx, 'POST', `/questions/${questionId}/duplicate`, {}, owner.token);
    assert.equal(copied.status, 201, JSON.stringify(copied.body));
    const copyId = copied.body.id as string;
    assert.notEqual(copyId, questionId);

    const copy = await stored(copyId);
    assert.equal(copied.body.sourceQuestionId, questionId, 'the copy names its source');
    assert.equal(copy.approval, null, 'the copy starts with no approval');
    assert.ok(copy.evidence, 'the copy keeps the source facts, without the approval');
    const row = await registryRow(owner.workspaceId, copyId);
    assert.equal(row && row.classification, 'cmq', 'a copy of a CMQ question stays CMQ');
    assert.equal(row && row.classificationSource, 'copy');

    const state = await provenanceOf(owner, copyId);
    assert.equal(state.status, 'needs_approval', 'the copy is approvable but not approved');
    const exam = await createExam(owner, [copyId], 'آزمون کپی');
    assert.equal(exam.status, 422, JSON.stringify(exam.body));
    assert.match(String(exam.body.error?.message || ''), /تأیید/);
    const bank = await publishQuestion(copyId, owner.token);
    assert.equal(bank.status, 422, 'the copy can not enter the shared bank unapproved');

    // Control: the approval stays with the row it was given for.
    assert.ok((await stored(questionId)).approval, 'the original approval is untouched');
    assert.equal((await provenanceOf(owner, questionId)).status, 'approved');
  });

  // ----------------------------------------------------------------- 7. ownership

  await t.test("another teacher's workspace can not approve, read or publish the question", async () => {
    const questionId = await createQuestion(owner, { text: 'سؤال مالکیتی' });

    const approveAttempt = await approve(other, questionId);
    assert.equal(approveAttempt.status, 403, JSON.stringify(approveAttempt.body));
    assert.equal(approveAttempt.body.error?.code, 'FORBIDDEN');
    assert.equal((await stored(questionId)).approval, null, 'the foreign approval attempt wrote nothing');

    const readAttempt = await helpers.api(ctx, 'GET', `/questions/${questionId}`, undefined, other.token);
    assert.equal(readAttempt.status, 403, JSON.stringify(readAttempt.body));

    const publishAttempt = await publishQuestion(questionId, other.token);
    assert.equal(publishAttempt.status, 403, JSON.stringify(publishAttempt.body));
    const row = await ctx.dataSource.query('SELECT publish_status, visibility FROM questions WHERE id = $1', [
      questionId
    ]);
    assert.equal(row[0].publish_status, 'private', 'the foreign publish attempt changed nothing');

    const examAttempt = await createExam(other, [questionId], 'آزمون بیگانه');
    assert.equal(examAttempt.status, 422, JSON.stringify(examAttempt.body));
    assert.match(String(examAttempt.body.error?.message || ''), /متعلق به این فضای کاری نیست/);

    // Control: the owner's own approval still works, and the foreign teacher is
    // refused again afterwards — the gate binds instead of breaking.
    assert.equal((await approve(owner, questionId)).status, 200);
    assert.equal((await stored(questionId)).approval?.by, owner.userId);
    const secondAttempt = await approve(other, questionId);
    assert.equal(secondAttempt.status, 403, 'the foreign teacher can not re-approve either');
    assert.equal((await stored(questionId)).approval?.by, owner.userId, 'the approval still names its own teacher');
  });

  // -------------------------------------------------------- 8. the two gates

  await t.test('the shared bank and the exam accept a question only with a valid approval', async () => {
    const unapprovedId = await createQuestion(owner, { text: 'سؤال تأییدنشده دروازه‌ها' });

    // Unapproved: both gates refuse, and nothing becomes visible.
    const exam = await createExam(owner, [unapprovedId], 'آزمون تأییدنشده');
    assert.equal(exam.status, 422, JSON.stringify(exam.body));
    assert.match(String(exam.body.error?.message || ''), /تأیید/);
    const bank = await publishQuestion(unapprovedId, owner.token);
    assert.equal(bank.status, 422, JSON.stringify(bank.body));
    const row = await ctx.dataSource.query('SELECT publish_status, visibility FROM questions WHERE id = $1', [
      unapprovedId
    ]);
    assert.equal(row[0].publish_status, 'private', 'the unapproved row never became public');
    const sharedBefore = await helpers.api(ctx, 'GET', '/questions/shared', undefined, other.token);
    assert.equal(
      (sharedBefore.body.items || sharedBefore.body).some((item: any) => item.id === unapprovedId),
      false,
      'the shared bank does not list the unapproved question'
    );

    // Approved: both gates accept.
    assert.equal((await approve(owner, unapprovedId)).status, 200);
    const examOk = await createExam(owner, [unapprovedId], 'آزمون تأییدشده');
    assert.equal(examOk.status, 201, JSON.stringify(examOk.body));
    const publishedExam = await publishExam(examOk.body.id, owner.token);
    assert.equal(publishedExam.status, 201, JSON.stringify(publishedExam.body));
    // The frozen snapshot carries the bank question's own id on every entry.
    const frozen = (publishedExam.body.snapshot?.questions || []) as Array<Record<string, unknown>>;
    assert.equal(
      frozen.some((item) => item.id === unapprovedId),
      true,
      'the approved question is in the frozen exam snapshot'
    );
    const bankOk = await publishQuestion(unapprovedId, owner.token);
    assert.ok([200, 201].includes(bankOk.status), JSON.stringify(bankOk.body));
    const afterRow = await ctx.dataSource.query('SELECT publish_status, visibility FROM questions WHERE id = $1', [
      unapprovedId
    ]);
    assert.equal(afterRow[0].publish_status, 'published');
    assert.equal(afterRow[0].visibility, 'shared');
    const sharedAfter = await helpers.api(ctx, 'GET', '/questions/shared', undefined, other.token);
    assert.equal(
      (sharedAfter.body.items || sharedAfter.body).some((item: any) => item.id === unapprovedId),
      true,
      'the shared bank lists the approved question'
    );
  });

  // ------------------------------------------- 8b. grouped true/false sharing
  await t.test("the shared bank carries a grouped question's statements", async () => {
    const groupedId = await createQuestion(owner, {
      type: 'tf',
      text: 'درستی یا نادرستی هر گزاره را مشخص کنید.',
      options: [],
      correct: null,
      points: 1,
      explanation: '',
      statements: [
        { id: 's-1', text: 'آب در ۱۰۰ درجه می‌جوشد.', correct: true, points: 0.5 },
        { id: 's-2', text: 'یخ سنگین‌تر از آب است.', correct: false, points: 0.25 },
        { id: 's-3', text: 'زمین به دور خورشید می‌گردد.', correct: true, points: 0.25 }
      ],
      cmq: {
        packageHash: 'c'.repeat(64),
        sourceFile: 'teacher-review.pdf',
        questionId: 'q-grouped',
        originalType: 'true_false',
        provenance: 'explicit',
        confidence: { overall: 0.9 }
      }
    });

    assert.equal((await approve(owner, groupedId)).status, 200);
    const published = await publishQuestion(groupedId, owner.token);
    assert.ok([200, 201].includes(published.status), JSON.stringify(published.body));

    // A shared reader gets the statements — the question's own content — and
    // never a row that reads as a single true/false question with no claims.
    const shared = await helpers.api(ctx, 'GET', `/questions/shared/${groupedId}`, undefined, other.token);
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
    assert.equal(shared.body.type, 'tf');
    assert.equal(shared.body.correct, null);
    assert.deepEqual(
      (shared.body.statements || []).map((statement: any) => [statement.text, statement.correct, statement.points]),
      [
        ['آب در ۱۰۰ درجه می‌جوشد.', true, 0.5],
        ['یخ سنگین‌تر از آب است.', false, 0.25],
        ['زمین به دور خورشید می‌گردد.', true, 0.25]
      ]
    );
  });

  // ------------------------------------------------------------------ 9. no bypass

  await t.test('the policy holds on the exam and bank publication routes — no bypass', async () => {
    // The exam create path refuses an unapproved row and writes no exam.
    const before = await ctx.dataSource.query(
      'SELECT count(*)::int AS count FROM exams WHERE workspace_id = $1',
      [owner.workspaceId]
    );
    const unapproved = await createQuestion(owner, { text: 'سؤال مسیر آزمون' });
    const refusedCreate = await createExam(owner, [unapproved], 'آزمون ردشده در ایجاد');
    assert.equal(refusedCreate.status, 422, JSON.stringify(refusedCreate.body));
    assert.match(String(refusedCreate.body.error?.message || ''), /تأیید/);
    const after = await ctx.dataSource.query(
      'SELECT count(*)::int AS count FROM exams WHERE workspace_id = $1',
      [owner.workspaceId]
    );
    assert.equal(after[0].count, before[0].count, 'the refused exam create left no exam row behind');

    // The exam publish path re-checks every attached question at publish time:
    // an approval that was valid at create and voided by an edit refuses publish.
    const publishPathId = await createQuestion(owner, { text: 'سؤال مسیر انتشار آزمون' });
    assert.equal((await approve(owner, publishPathId)).status, 200);
    const draft = await createExam(owner, [publishPathId], 'آزمون مسیر انتشار');
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    assert.equal(
      (await helpers.api(ctx, 'PATCH', `/questions/${publishPathId}`, { text: 'متن تغییر‌یافته پس از ایجاد آزمون' }, owner.token))
        .status,
      200,
      'the content is edited after the exam draft was created'
    );
    const refusedPublish = await publishExam(draft.body.id, owner.token);
    assert.equal(refusedPublish.status, 422, JSON.stringify(refusedPublish.body));
    assert.match(String(refusedPublish.body.error?.message || ''), /تأیید|بازبینی/);
    const examRow = await ctx.dataSource.query('SELECT status FROM exams WHERE id = $1', [draft.body.id]);
    assert.equal(examRow[0].status, 'draft', 'the refused publish left the exam a draft');
    assert.equal((await approve(owner, publishPathId)).status, 200, 're-approval is the way back');
    assert.equal((await publishExam(draft.body.id, owner.token)).status, 201, 'the same exam publishes after re-approval');

    // The teacher bank-publish path refuses an unapproved row and publishes an approved one.
    const bankId = await createQuestion(owner, { text: 'سؤال مسیر بانک' });
    const refusedBank = await publishQuestion(bankId, owner.token);
    assert.equal(refusedBank.status, 422, JSON.stringify(refusedBank.body));
    const bankRow = await ctx.dataSource.query('SELECT publish_status, visibility FROM questions WHERE id = $1', [bankId]);
    assert.equal(bankRow[0].publish_status, 'private', 'the unapproved row stays private');
    assert.equal((await approve(owner, bankId)).status, 200);
    assert.ok([200, 201].includes((await publishQuestion(bankId, owner.token)).status), 'the approved row publishes');

    // The platform-admin share path runs the very same gate: sharing is a
    // publication boundary, whoever calls it.
    const adminPassword = 'AdminApprovalSecret12345!';
    const bootstrapped = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر تأیید', email: helpers.uniqueEmail('cmqtap-admin'), password: adminPassword },
      undefined,
      { 'x-super-admin-bootstrap-secret': process.env.SUPER_ADMIN_BOOTSTRAP_SECRET }
    );
    assert.equal(bootstrapped.status, 201, JSON.stringify(bootstrapped.body));
    const adminLogin = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: bootstrapped.body.user.email,
      password: adminPassword
    });
    assert.equal(adminLogin.status, 201, JSON.stringify(adminLogin.body));
    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: adminPassword, newPassword: 'AdminApprovalSecret6789!' },
      adminLogin.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const adminRelogin = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: bootstrapped.body.user.email,
      password: 'AdminApprovalSecret6789!'
    });
    assert.equal(adminRelogin.status, 201, JSON.stringify(adminRelogin.body));
    const adminToken = adminRelogin.body.accessToken as string;
    const reauth = await helpers.api(
      ctx,
      'POST',
      '/admin/reauth',
      { password: 'AdminApprovalSecret6789!', scope: 'question.moderate' },
      adminToken
    );
    assert.equal(reauth.status, 201, JSON.stringify(reauth.body));

    const shareId = await createQuestion(owner, { text: 'سؤال مسیر اشتراک مدیر' });
    const refusedShare = await helpers.api(
      ctx,
      'POST',
      `/admin/questions/${shareId}/share`,
      {},
      adminToken,
      { 'x-admin-reauth': reauth.body.token }
    );
    assert.equal(refusedShare.status, 422, JSON.stringify(refusedShare.body));
    assert.match(String(refusedShare.body.error?.message || ''), /تأیید/);
    const shareRow = await ctx.dataSource.query('SELECT publish_status, visibility FROM questions WHERE id = $1', [
      shareId
    ]);
    assert.equal(shareRow[0].publish_status, 'private', 'the refused share changed nothing');
    assert.equal((await approve(owner, shareId)).status, 200);
    const okShare = await helpers.api(
      ctx,
      'POST',
      `/admin/questions/${shareId}/share`,
      {},
      adminToken,
      { 'x-admin-reauth': reauth.body.token }
    );
    assert.ok([200, 201].includes(okShare.status), JSON.stringify(okShare.body));
    const sharedRow = await ctx.dataSource.query('SELECT publish_status, visibility FROM questions WHERE id = $1', [
      shareId
    ]);
    assert.equal(sharedRow[0].publish_status, 'published', 'the approved row is shared by the admin route');
  });
});
