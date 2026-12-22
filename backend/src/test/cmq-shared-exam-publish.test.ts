import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from 'pg';

/**
 * The CMQ gate on the shared bank publication route.
 *
 * `POST /workspaces/:workspaceId/shared-exams` freezes an exam into the bank, so
 * it is the last moment at which a question's approval can still be re-checked.
 * Approval is the teacher's decision about a complete question, signed by the
 * server over the question row id and the content fingerprint; a source
 * document, a PDF or a match verdict is not part of the decision. The route has
 * to refuse, before any version exists, a question whose
 *
 *  - approved content is no longer the stored content (text, options, the answer
 *    and the explanation all move the fingerprint),
 *  - approval is not one this server signed for this exact question row,
 *  - approval is missing, or the teacher's own recorded decision rejects the
 *    question,
 *  - mandatory fields are missing, so no approval could have covered it,
 *
 * and one unusable question refuses the whole publication: no version, no
 * rewritten snapshot, no entry at all. Two concurrent publications can neither
 * slip past the gate nor freeze disagreeing versions of the same content.
 *
 * Every refusal is asserted on the HTTP status, the message the teacher sees and
 * the stored rows — a status alone would not prove that nothing was frozen.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-bank-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-bank-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-bank-confirmation-signing-root-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://cmec@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_bank_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:password@host:5432/database');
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

/** A question the uploaded file settles completely: text, options and answer. */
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

/**
 * The same content the document contains but can not place on a page: only the
 * page number is the extractor's own uncertainty, so the verdict is
 * `needs_review` — approvable, and exam-ready only through the teacher's
 * explicit approval of exactly this row.
 */
function needsReviewQuestion() {
  const question = groundedQuestion();
  return { ...question, cmq: { ...question.cmq, page: null } };
}

test('the shared bank freezes a CMQ question only while the server can still vouch for it', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ bank publication test database (${error?.code || error?.message})`);
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  type Actor = { token: string; workspaceId: string; userId: string };

  async function teacher(label: string): Promise<Actor> {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('cmqbank');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: label,
      email,
      password,
      workspaceName: label + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName: 'سارا', lastName: 'کریمی' });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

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

  /** Uploads the file, reviews, approves and imports one question. */
  async function importQuestion(actor: Actor, question: any = groundedQuestion()): Promise<string> {
    return importWithDocument(actor, await uploadSource(actor), question);
  }

  /** Reviews, approves and imports one question grounded in an existing file. */
  async function importWithDocument(actor: Actor, documentId: string, question: any): Promise<string> {
    const opened = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceFile: 'physics-final.pdf', sourceDocumentId: documentId },
      actor.token
    );
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const reviewId = opened.body.review.id;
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

  /** The same row with the same evidence on a brand-new id: a copy, in one write. */
  async function duplicateRow(questionId: string): Promise<string> {
    const rows = await ctx.dataSource.query(
      `INSERT INTO questions (workspace_id, type, payload, status)
       SELECT workspace_id, type, payload, 'active' FROM questions WHERE id = $1
       RETURNING id`,
      [questionId]
    );
    return rows[0].id as string;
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

  function publishAttempt(actor: Actor, examId: string) {
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/shared-exams`,
      { examId, field: 'ریاضی و فیزیک', chapter: 'نیرو', topic: 'نیرو', difficulty: 'متوسط' },
      actor.token
    );
  }

  async function publishToBank(actor: Actor, examId: string) {
    const published = await publishAttempt(actor, examId);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return published.body.id as string;
  }

  async function versionsOf(entryId: string) {
    return ctx.dataSource.query(
      'SELECT id, version, content_hash FROM shared_exam_versions WHERE shared_exam_id = $1 ORDER BY version',
      [entryId]
    );
  }

  async function snapshotOf(entryId: string) {
    const rows = await ctx.dataSource.query('SELECT snapshot, content_hash, current_version FROM shared_exams WHERE id = $1', [
      entryId
    ]);
    return rows[0];
  }

  /** Bank entries ever created for one source exam. */
  async function entriesFor(examId: string): Promise<number> {
    const rows = await ctx.dataSource.query('SELECT count(*)::int AS n FROM shared_exams WHERE source_exam_id = $1', [
      examId
    ]);
    return Number(rows[0].n);
  }

  async function payloadOf(questionId: string) {
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [questionId]);
    return rows[0].payload;
  }

  await t.test('a verified question publishes to the bank as exactly one frozen version', async () => {
    const actor = await teacher('انتشار معتبر');
    const questionId = await importQuestion(actor);
    assert.equal((await payloadOf(questionId)).cmq.sourceEvidence.verdict, 'verified');
    assert.equal((await payloadOf(questionId)).cmq.sourceEvidence.fileHash, pdfHash);

    const examId = await examWith(actor, [questionId], 'آزمون تأییدشده');
    const entryId = await publishToBank(actor, examId);

    const versions = await versionsOf(entryId);
    assert.equal(versions.length, 1, 'the first publication froze one version');
    assert.equal(Number(versions[0].version), 1);
    const entry = await snapshotOf(entryId);
    assert.equal(Number(entry.current_version), 1);
    assert.equal(entry.snapshot.questions[0].text, 'نیروی وارد بر جسم برابر است با');
    assert.equal(await entriesFor(examId), 1);
  });

  await t.test('publishing the same approved content again adds no version', async () => {
    const actor = await teacher('انتشار دوباره');
    const questionId = await importQuestion(actor);
    const examId = await examWith(actor, [questionId], 'آزمون تکرار');
    const entryId = await publishToBank(actor, examId);
    const first = (await versionsOf(entryId))[0];

    const again = await publishAttempt(actor, examId);
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.versionCreated, false, 'the same content is never a second version');
    const versions = await versionsOf(entryId);
    assert.equal(versions.length, 1);
    assert.equal(String(versions[0].id), String(first.id), 'the frozen version is the same row');
  });

  await t.test('a CMQ exam cannot be published when its approval record is gone', async () => {
    const actor = await teacher('انتشار بدون شواهد');
    const questionId = await importQuestion(actor);
    const examId = await examWith(actor, [questionId], 'آزمون بدون شواهد منبع');
    // The evidence block is where the signed approval lives, so stripping it —
    // a restore of an older row, an administrative write — removes the approval
    // with it, whatever source facts the block also carried.
    await ctx.dataSource.query(
      "UPDATE questions SET payload = payload #- '{cmq,sourceEvidence}' WHERE id = $1",
      [questionId]
    );

    const refused = await publishAttempt(actor, examId);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    assert.equal(await entriesFor(examId), 0, 'no shared-bank entry is created without the approval');
  });

  await t.test('changing approved content after approval is refused', async () => {
    // Each field is part of the reviewed content, so each one alone has to void
    // the approval the question was published with.
    const mutations: Array<[string, string, unknown, (payload: any) => unknown]> = [
      ['text', `jsonb_set(payload, '{text}', to_jsonb($2::text))`, 'متن دستکاری‌شده بدون تطبیق با سند منبع', (payload) => payload.text],
      ['options', `jsonb_set(payload, '{options,0}', to_jsonb($2::text))`, 'گزینهٔ دستکاری‌شده', (payload) => payload.options[0]],
      ['correct', `jsonb_set(payload, '{correct}', to_jsonb($2::int))`, 1, (payload) => payload.correct],
      ['explanation', `jsonb_set(payload, '{explanation}', to_jsonb($2::text))`, 'توضیح دستکاری‌شده', (payload) => payload.explanation]
    ];

    for (const [field, expression, value, read] of mutations) {
      const actor = await teacher(`تغییر ${field}`);
      const questionId = await importQuestion(actor);
      const examId = await examWith(actor, [questionId], `آزمون ${field}`);
      const entryId = await publishToBank(actor, examId);
      const before = await versionsOf(entryId);
      const entryBefore = await snapshotOf(entryId);
      assert.equal(before.length, 1, `${field}: the approved publication froze one version`);

      // A write that reaches the stored row but not the server's signing key.
      await ctx.dataSource.query(`UPDATE questions SET payload = ${expression} WHERE id = $1`, [questionId, value]);
      // TypeORM answers an UPDATE with [rows, affectedRows], so the change is
      // proved by reading the row back rather than by that return value.
      assert.equal(read(await payloadOf(questionId)), value, `${field}: the stored question really changed`);

      const refused = await publishAttempt(actor, examId);
      assert.equal(refused.status, 422, `${field}: ${JSON.stringify(refused.body)}`);
      assert.match(String(refused.body.error?.message || ''), /تغییر کرده/, `${field}: the teacher is told why`);

      const after = await versionsOf(entryId);
      assert.equal(after.length, 1, `${field}: a refused publication adds no version`);
      assert.equal(String(after[0].id), String(before[0].id), `${field}: the frozen version is the same row`);
      assert.equal(String(after[0].content_hash), String(before[0].content_hash), `${field}: its hash was not rewritten`);
      const entryAfter = await snapshotOf(entryId);
      assert.deepEqual(entryAfter.snapshot, entryBefore.snapshot, `${field}: the published snapshot is untouched`);
      assert.equal(String(entryAfter.content_hash), String(entryBefore.content_hash));
    }
  });

  await t.test('a tampered approval signature is refused', async () => {
    const actor = await teacher('امضای دستکاری‌شده');
    const questionId = await importQuestion(actor, needsReviewQuestion());
    const examId = await examWith(actor, [questionId], 'آزمون امضای دستکاری‌شده');
    const entryId = await publishToBank(actor, examId);
    const before = await versionsOf(entryId);
    assert.match(
      String((await payloadOf(questionId)).cmq.sourceEvidence.approval.signature || ''),
      /^[a-f0-9]{64}$/,
      'the server signed the approval it published'
    );

    await ctx.dataSource.query(
      `UPDATE questions
          SET payload = jsonb_set(payload, '{cmq,sourceEvidence,approval,signature}', to_jsonb($2::text))
        WHERE id = $1`,
      [questionId, 'f'.repeat(64)]
    );
    assert.equal((await payloadOf(questionId)).cmq.sourceEvidence.approval.signature, 'f'.repeat(64));

    const refused = await publishAttempt(actor, examId);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    assert.equal((await versionsOf(entryId)).length, before.length, 'a refused publication adds no version');
  });

  await t.test('an approval signed for another question row is refused', async () => {
    const actor = await teacher('ردیف دیگر');
    const questionId = await importQuestion(actor, needsReviewQuestion());
    const examId = await examWith(actor, [questionId], 'آزمون ردیف تأییدشده');
    const entryId = await publishToBank(actor, examId);
    const before = await versionsOf(entryId);
    assert.equal(before.length, 1, 'the row that owns the approval publishes');

    // The same content and the same evidence on another row — what a copy or a
    // hand-written insert produces. Only the row id differs, so the fingerprint
    // still matches and the record is still well-shaped; the signature is bound
    // to the row it was issued for, and the exam now points at the other one.
    const otherId = await duplicateRow(questionId);
    const swapped = await ctx.dataSource.query(
      'UPDATE exam_questions SET question_id = $2 WHERE exam_id = $1 AND question_id = $3 RETURNING id',
      [examId, otherId, questionId]
    );
    assert.equal(swapped[0].length, 1, 'the exam really points at the copied row now');

    const refused = await publishAttempt(actor, examId);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    const after = await versionsOf(entryId);
    assert.equal(after.length, before.length, 'the borrowed approval added no version');
    assert.equal(String(after[0].id), String(before[0].id), 'the frozen version is the same row');
  });

  await t.test('a question whose evidence was never approved is refused', async () => {
    const actor = await teacher('بدون تأیید');
    const questionId = await importQuestion(actor, needsReviewQuestion());
    // Attached while the approval was still in force, so the draft is legitimate;
    // the approval then goes away — a restore of an older row, an administrative
    // write — and the bank publication has to re-check it.
    const examId = await examWith(actor, [questionId], 'آزمون بدون تأیید');
    await ctx.dataSource.query(
      `UPDATE questions
          SET payload = jsonb_set(payload, '{cmq,sourceEvidence,approval}', 'null'::jsonb)
        WHERE id = $1`,
      [questionId]
    );
    assert.equal((await payloadOf(questionId)).cmq.sourceEvidence.approval, null);

    const refused = await publishAttempt(actor, examId);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تأیید معلم را ندارد/);
    assert.equal(await entriesFor(examId), 0, 'a question without its approval leaves no bank entry');
  });

  await t.test('a stored document verdict is history; the teacher’s rejection is what refuses', async () => {
    const actor = await teacher('سند ردشده');
    const questionId = await importQuestion(actor);
    const examId = await examWith(actor, [questionId], 'آزمون سند ردشده');
    // The extraction verdict is not the decision any more: relabelling it alone —
    // a stale record, an administrative write — leaves the signed approval in
    // force, because the approval was the teacher's decision, not the file's.
    await ctx.dataSource.query(
      `UPDATE questions
          SET payload = jsonb_set(payload, '{cmq,sourceEvidence,verdict}', to_jsonb($2::text))
        WHERE id = $1`,
      [questionId, 'rejected']
    );
    assert.equal((await payloadOf(questionId)).cmq.sourceEvidence.verdict, 'rejected');

    const stillPublished = await publishAttempt(actor, examId);
    assert.equal(stillPublished.status, 201, JSON.stringify(stillPublished.body));
    assert.equal(await entriesFor(examId), 1, 'a relabelled verdict does not unmake the approval');

    // What refuses publication is the teacher's own recorded decision: a review
    // that rejected this question stands until the question is reviewed again.
    await ctx.dataSource.query(
      `UPDATE questions
          SET payload = jsonb_set(
                payload,
                '{cmq,sourceEvidence,review}',
                jsonb_build_object('status', $2::text, 'by', 'fixture-teacher', 'at', to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SSOF')),
                true
              )
        WHERE id = $1`,
      [questionId, 'rejected']
    );
    const after = await payloadOf(questionId);
    assert.equal(after.cmq.sourceEvidence.review.status, 'rejected', 'the stored decision really changed');

    const refused = await publishAttempt(actor, examId);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /معلم رد کرده/);
    assert.equal(await entriesFor(examId), 1, 'the rejection added no bank entry');
  });

  await t.test('publishing does not depend on the source document row', async () => {
    const actor = await teacher('سند حذف‌شده');
    const questionId = await importQuestion(actor);
    const examId = await examWith(actor, [questionId], 'آزمون سند حذف‌شده');
    await ctx.dataSource.query('DELETE FROM cmq_source_documents WHERE workspace_id = $1', [actor.workspaceId]);

    // The approval is signed over the row id and the content fingerprint; the
    // document it was once read from is history, and its row can disappear
    // without unmaking the approval it grounded.
    const published = await publishAttempt(actor, examId);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(await entriesFor(examId), 1, 'the signed approval alone carries the publication');
  });

  await t.test('one unusable question refuses the whole publication', async () => {
    const actor = await teacher('ترکیب');
    const documentId = await uploadSource(actor);
    const usable = await importWithDocument(actor, documentId, needsReviewQuestion());
    const broken = await importWithDocument(actor, documentId, needsReviewQuestion());
    const mixedExamId = await examWith(actor, [usable, broken], 'آزمون ترکیبی');

    // Only the second question changes, so the refusal below is caused by it and
    // not by the question that is still approved.
    await ctx.dataSource.query(
      `UPDATE questions SET payload = jsonb_set(payload, '{text}', to_jsonb($2::text)) WHERE id = $1`,
      [broken, 'متن دستکاری‌شده بدون تطبیق با سند منبع']
    );

    const refused = await publishAttempt(actor, mixedExamId);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /تغییر کرده/);
    assert.equal(await entriesFor(mixedExamId), 0, 'the mixed exam was never frozen, not even partially');
    const frozen = await ctx.dataSource.query(
      `SELECT count(*)::int AS n
         FROM shared_exam_versions v
         JOIN shared_exams s ON s.id = v.shared_exam_id
        WHERE s.source_exam_id = $1`,
      [mixedExamId]
    );
    assert.equal(Number(frozen[0].n), 0, 'no version row was written for the refused exam');

    // The same exam without the broken question does publish: the exam itself
    // and its first question are fine.
    const controlExamId = await examWith(actor, [usable], 'آزمون یک سؤال معتبر');
    const controlEntryId = await publishToBank(actor, controlExamId);
    assert.equal((await versionsOf(controlEntryId)).length, 1);
  });

  await t.test('concurrent publications can not slip past the gate', async () => {
    const actor = await teacher('همزمانی رد');
    const questionId = await importQuestion(actor);
    const examId = await examWith(actor, [questionId], 'آزمون هم‌زمانی رد');
    const entryId = await publishToBank(actor, examId);
    const before = await versionsOf(entryId);

    await ctx.dataSource.query(
      `UPDATE questions SET payload = jsonb_set(payload, '{text}', to_jsonb($2::text)) WHERE id = $1`,
      [questionId, 'متن دستکاری‌شده بدون تطبیق با سند منبع']
    );

    const results = await Promise.all([publishAttempt(actor, examId), publishAttempt(actor, examId)]);
    results.forEach((result) => assert.equal(result.status, 422, JSON.stringify(result.body)));
    const after = await versionsOf(entryId);
    assert.equal(after.length, before.length, 'neither concurrent request added a version');
    assert.equal(String(after[0].id), String(before[0].id));
  });

  await t.test('concurrent publications of the same approved content freeze one version', async () => {
    const actor = await teacher('همزمانی تأیید');
    const questionId = await importQuestion(actor);
    const examId = await examWith(actor, [questionId], 'آزمون هم‌زمانی تأیید');

    const results = await Promise.all([publishAttempt(actor, examId), publishAttempt(actor, examId)]);
    results.forEach((result) => assert.equal(result.status, 201, JSON.stringify(result.body)));
    const entryIds = new Set(results.map((result) => String(result.body.id)));
    assert.equal(entryIds.size, 1, 'both requests published the same bank entry');
    const versions = await versionsOf(results[0].body.id as string);
    assert.equal(versions.length, 1, 'the same content never becomes two versions');
    assert.equal(Number(versions[0].version), 1);
  });
});
