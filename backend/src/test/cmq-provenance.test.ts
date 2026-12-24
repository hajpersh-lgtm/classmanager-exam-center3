import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';

/**
 * R2 — CMQ provenance and confidence across the whole server-side lifecycle.
 *
 * Everything here runs against real PostgreSQL through the real HTTP API: the
 * assertions read back what the database actually stored, not what a response
 * claimed. The suite creates its own throwaway database, so it never touches the
 * main integration suite's schema.
 *
 * Proven here, in order: an import persists the package's provenance and
 * confidence; a new session reads the same record; a teacher's edit (and a
 * forged edit body) can never rewrite it; a missing confidence stays missing and
 * an unknown answer stays unknown; a legacy package imports with no block at
 * all; malformed and oversized metadata is dropped; another teacher can neither
 * read nor inject it; a duplicate and a shared-bank copy keep the original
 * attribution; a published exam freezes it and students never receive it;
 * workspace backup/restore carries it; the admin projection shows it.
 *
 * If the database cannot be created the suite fails — it never skips, because a
 * skipped run would hide a real regression.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-provenance-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-provenance-national-code-encryption-key-2026';
const BOOTSTRAP_SECRET = 'cmq-provenance-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/**
 * The same backup as a file a teacher could have edited: format 2, unsigned.
 *
 * A version 3 file carries a signed manifest, so any edit to it — removing a
 * question, changing a payload, re-labelling the workspace — is refused before
 * a row is written. A version 1/2 file proves nothing about itself, which is
 * exactly the untrusted input the restore still has to sanitize, so the
 * tampering cases below are exercised on that format.
 */
function unsigned(backup: any) {
  const copy = JSON.parse(JSON.stringify(backup));
  delete copy.manifest;
  copy.version = 2;
  return copy;
}

const PACKAGE_HASH = 'b'.repeat(64);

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

test('CMQ provenance — preserved from import to frozen snapshot on PostgreSQL', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  // The helpers read these when they load, so they must be set before the import.
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ provenance test database (${error?.code || error?.message})`);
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
    const email = helpers.uniqueEmail('cmq');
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
   * Imports a batch the way the Server Mode review screen does: a review session
   * is opened, every question is approved individually, and the import then
   * references those approvals. The route refuses anything else, so every
   * positive import in this suite goes through this helper.
   */
  /**
   * The uploaded document a review session is grounded in. Every question this
   * suite imports is written into it first, because the approval is re-grounded
   * against that document and a question the file does not contain is refused.
   */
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
   * Adds a question's own wording to the document's page text. Each question
   * gets its own sentence so a later question never rewrites the excerpt an
   * earlier approval was bound to.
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

  async function importApproved(
    actor: { token: string; workspaceId: string; userId: string },
    questions: any[]
  ) {
    const documentId = await sourceDocument(actor);
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      { sourceDocumentId: documentId },
      actor.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const reviewId = created.body.review.id as string;
    for (let index = 0; index < questions.length; index += 1) {
      await ground(documentId, questions[index]);
      const approved = await helpers.api(
        ctx,
        'POST',
        `/workspaces/${actor.workspaceId}/cmq-reviews/${reviewId}/approvals`,
        { draftKey: `q-${index + 1}`, question: questions[index], position: index },
        actor.token
      );
      assert.equal(approved.status, 201, JSON.stringify(approved.body));
    }
    return helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions/import`,
      { reviewId, questions: questions.map((question, index) => ({ draftKey: `q-${index + 1}`, question })) },
      actor.token
    );
  }

  async function storedPayload(questionId: string) {
    const rows = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [questionId]);
    assert.equal(rows.length, 1, 'the question row exists');
    return rows[0].payload;
  }

  const owner = await teacher('Provenance Owner');
  const other = await teacher('Provenance Other');

  let importedId = '';
  let importedCmq: any = null;
  let publishedExamId = '';

  await t.test('an import stores the package provenance and confidence in PostgreSQL', async () => {
    const imported = await importApproved(owner, [cmqQuestion()]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.created, 1);
    const created = imported.body.questions[0];
    importedId = created.id;
    importedCmq = created.cmq;

    assert.ok(created.cmq, 'the response carries the stored provenance block');
    assert.equal(created.cmq.provenance, 'explicit');
    assert.equal(created.cmq.packageHash, PACKAGE_HASH);
    assert.equal(created.cmq.sourceFile, 'physics-final.pdf');
    assert.equal(created.cmq.questionId, 'q-1');
    assert.equal(created.cmq.originalType, 'single_choice');
    assert.equal(created.cmq.page, 4);
    assert.deepEqual(created.cmq.extraction, { provider: 'gemini', model: 'gemini-2.0', promptVersion: '3' });
    assert.equal(created.cmq.confidence.overall, 0.93);
    assert.equal(created.cmq.confidence.answer, 0.9);
    // The server, not the client, records when and in which batch this arrived.
    assert.match(created.cmq.importBatchId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.ok(Math.abs(Date.parse(created.cmq.importedAt) - Date.now()) < 5 * 60 * 1000, 'the import moment is the server clock');
    assert.equal(created.cmq.importedBy, undefined, 'the importing teacher is the row owner, not a client claim');

    const payload = await storedPayload(created.id);
    assert.equal(payload.cmq.questionId, 'q-1', 'the provenance is in the jsonb payload, not only the response');
    assert.equal(payload.cmq.confidence.answer, 0.9);
    assert.equal(payload.cmq.importedAt, created.cmq.importedAt);

    // The content identity used by duplicate detection ignores provenance: two
    // imports of the same question are still the same question.
    assert.equal(payload.cmq.packageHash, PACKAGE_HASH);
    assert.equal(JSON.stringify(payload.cmq).includes('createdBy'), false);
  });

  await t.test('a new session reads the same provenance from the bank', async () => {
    await helpers.resetAuthLimits(ctx);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: owner.email, password: owner.password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const token = login.body.accessToken;

    const detail = await helpers.api(ctx, 'GET', `/questions/${importedId}`, undefined, token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(detail.body.cmq, importedCmq, 'the detail route returns exactly what was stored');

    const list = await helpers.api(ctx, 'GET', `/workspaces/${owner.workspaceId}/questions?page=1&pageSize=50`, undefined, token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const row = list.body.items.find((item: any) => item.id === importedId);
    assert.ok(row, 'the imported question is in the bank list');
    assert.deepEqual(row.cmq, importedCmq, 'a bank list row carries the same provenance');
  });

  await t.test('an edit can never rewrite the import record', async () => {
    const edited = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${importedId}`,
      {
        text: 'نیروی وارد بر جسم (ویرایش‌شده) برابر است با',
        points: 3,
        difficulty: 'دشوار',
        // A stale or hostile client trying to replace the source record.
        cmq: {
          provenance: 'explicit',
          packageHash: 'f'.repeat(64),
          sourceFile: 'forged.pdf',
          questionId: 'q-999',
          page: 99,
          confidence: { overall: 0.1 },
          importedAt: '1999-01-01T00:00:00.000Z',
          importedBy: 'someone-else'
        }
      },
      owner.token
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.points, 3, 'the academic edit itself applied');
    assert.equal(edited.body.cmq.packageHash, PACKAGE_HASH, 'the package identity survives');
    assert.equal(edited.body.cmq.sourceFile, 'physics-final.pdf');
    assert.equal(edited.body.cmq.questionId, 'q-1');
    assert.equal(edited.body.cmq.page, 4);
    assert.equal(edited.body.cmq.confidence.overall, 0.93, 'confidence is a measurement, not an editable field');
    assert.equal(edited.body.cmq.importedAt, importedCmq.importedAt, 'the import moment can not be back-dated');
    assert.equal(edited.body.cmq.importBatchId, importedCmq.importBatchId);
    assert.equal(edited.body.cmq.provenance, 'explicit', 'an edit that does not touch the answer leaves the state alone');

    // Claiming the confirmation is not a review: the server compares the stored
    // answer with the submitted one, and nothing changed here.
    const forged = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${importedId}`,
      { cmq: { provenance: 'teacher_confirmed' } },
      owner.token
    );
    assert.equal(forged.status, 200, JSON.stringify(forged.body));
    assert.equal(forged.body.cmq.provenance, 'explicit', 'a bare confirmation claim must not confirm the answer');
    const forgedStored = await storedPayload(importedId);
    assert.equal(forgedStored.cmq.provenance, 'explicit', 'the database kept the original state');

    // Rewriting the answer confirms it — and that confirmation is terminal.
    const confirmed = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${importedId}`,
      { correct: 2, cmq: { provenance: 'teacher_confirmed' } },
      owner.token
    );
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.cmq.provenance, 'teacher_confirmed');
    assert.equal(confirmed.body.cmq.questionId, 'q-1');
    assert.equal(confirmed.body.cmq.confidence.answer, 0.9);
    // The confirmation names the authenticated teacher and the server clock —
    // the edit body only carried a provenance claim, which was ignored.
    assert.equal(confirmed.body.cmq.confirmation.by, owner.userId, 'the reviewer is the signed-in teacher');
    assert.equal(confirmed.body.cmq.confirmation.method, 'answer_change');
    assert.ok(
      Math.abs(Date.parse(confirmed.body.cmq.confirmation.at) - Date.now()) < 5 * 60 * 1000,
      'the confirmation moment is the server clock'
    );
    assert.equal(confirmed.body.cmq.sourceProvenance, 'explicit', 'the package claim is still readable');

    const auditRows = await ctx.dataSource.query(
      `SELECT action, actor_user_id FROM audit_events WHERE entity_id = $1 AND action = 'question.answer_confirmed'`,
      [importedId]
    );
    assert.equal(auditRows.length, 1, 'the confirmation is audited');
    assert.equal(auditRows[0].actor_user_id, owner.userId);
    const confirmedAt = confirmed.body.cmq.confirmation.at;

    // An edit is re-grounded against the document the question came from, so the
    // new wording has to be in that file for the question to stay usable.
    const sourceDocumentId = (await storedPayload(importedId)).cmq.sourceEvidence.documentId;
    await ground(sourceDocumentId, { text: 'متن تازه', cmq: { page: 4 } });
    const downgrade = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${importedId}`,
      { text: 'متن تازه', cmq: { provenance: 'explicit' } },
      owner.token
    );
    assert.equal(downgrade.status, 200, JSON.stringify(downgrade.body));
    assert.equal(downgrade.body.cmq.provenance, 'teacher_confirmed', 'a confirmed answer can not be walked back');
    assert.equal(downgrade.body.cmq.confirmation.at, confirmedAt, 'the original confirmation record is kept');
    const laterAudit = await ctx.dataSource.query(
      `SELECT count(*)::int AS count FROM audit_events WHERE entity_id = $1 AND action = 'question.answer_confirmed'`,
      [importedId]
    );
    assert.equal(laterAudit[0].count, 1, 'an edit that changes nothing about the answer records no new confirmation');

    importedCmq = downgrade.body.cmq;
    const payload = await storedPayload(importedId);
    assert.equal(payload.cmq.provenance, 'teacher_confirmed', 'the database agrees with the response');
  });

  await t.test('missing confidence stays missing and an unknown answer stays unknown', async () => {
    const imported = await importApproved(owner, [
          cmqQuestion({
            text: 'سؤالی که استخراج‌گر در آن مطمئن نبود',
            cmq: { provenance: 'unknown', sourceFile: 'scan.pdf', questionId: 'q-unknown' }
          })
        ]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const question = imported.body.questions[0];
    assert.equal(question.cmq.provenance, 'unknown');
    assert.equal(question.cmq.confidence, null, 'an absent confidence is never replaced by a high default');
    assert.equal(question.cmq.sourceFile, 'scan.pdf');

    const payload = await storedPayload(question.id);
    assert.equal(payload.cmq.confidence, null);
    assert.equal(payload.cmq.provenance, 'unknown');
  });

  await t.test('a draft with no source block is refused on the CMQ route, and invented nowhere', async () => {
    // A package question always carries its own id (`validatePackage` refuses a
    // package without one), so a draft that arrives with no block at all was
    // stripped by the client. The CMQ routes only ever import CMQ drafts: a
    // stripped body is refused instead of becoming an ordinary question that
    // skips the source check.
    const plain = { type: 'mcq', text: 'سؤال بسته قدیمی', options: ['الف', 'ب'], correct: 0, points: 1 };
    const documentId = await sourceDocument(owner);
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/cmq-reviews`,
      { sourceDocumentId: documentId },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const reviewId = created.body.review.id as string;
    await ground(documentId, plain);
    const approved = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/cmq-reviews/${reviewId}/approvals`,
      { draftKey: 'q-1', question: plain },
      owner.token
    );
    assert.equal(approved.status, 422, JSON.stringify(approved.body));
    assert.match(String(approved.body.error?.message || ''), /هویت CMQ/);
    const imported = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/import`,
      { reviewId, questions: [{ draftKey: 'q-1', question: plain }] },
      owner.token
    );
    assert.ok(imported.status >= 400, `the import is refused: ${JSON.stringify(imported.body)}`);

    // A hand-written question is the ordinary route's business, and there it
    // still stores no provenance key at all: nothing is invented for it.
    const manual = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions`,
      { type: 'mcq', text: 'سؤال دست‌نویس', options: ['۳', '۴'], correct: 1, points: 1 },
      owner.token
    );
    assert.equal(manual.status, 201, JSON.stringify(manual.body));
    assert.equal(manual.body.cmq, undefined, 'nothing is invented for a question that claims no source');
    const payload = await storedPayload(manual.body.id);
    assert.equal('cmq' in payload, false, 'the stored payload has no provenance key at all');
  });

  await t.test('a malformed or oversized metadata block is refused, never stored', async () => {
    // A block the server can not read as provenance leaves the draft with no
    // source attribution at all — the shape the CMQ routes refuse — so it is
    // refused rather than truncated into something the client never sent. The
    // options are real words, so the document could ground them: the block is
    // the only problem.
    const malformed = [
      { type: 'mcq', text: 'فراداده رشته‌ای', options: ['جرم × شتاب', 'جرم ÷ شتاب'], correct: 0, points: 1, cmq: 'explicit' },
      {
        type: 'mcq',
        text: 'فراداده بیش از حد بزرگ',
        options: ['جرم × شتاب', 'جرم ÷ شتاب'],
        correct: 0,
        points: 1,
        cmq: { sourceFile: 'x'.repeat(6000), questionId: 'q-big' }
      }
    ];
    const documentId = await sourceDocument(owner);
    const created = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/cmq-reviews`,
      { sourceDocumentId: documentId },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const reviewId = created.body.review.id as string;
    for (let index = 0; index < malformed.length; index += 1) {
      await ground(documentId, malformed[index]);
      const approved = await helpers.api(
        ctx,
        'POST',
        `/workspaces/${owner.workspaceId}/cmq-reviews/${reviewId}/approvals`,
        { draftKey: `q-${index + 1}`, question: malformed[index] },
        owner.token
      );
      assert.equal(approved.status, 422, JSON.stringify(approved.body));
      assert.match(String(approved.body.error?.message || ''), /هویت CMQ/);
    }
  });

  await t.test('a readable block keeps only its allowed keys and never certifies itself', async () => {
    // Approval is bound to complete content, so these drafts carry the full
    // mandatory set; the claims under test are the ones inside the `cmq` block.
    const imported = await importApproved(owner, [
      {
        type: 'mcq',
        text: 'فراداده با ادعای فضای کاری دیگر',
        grade: 'ششم',
        subject: 'ریاضی',
        chapter: 'فصل اول',
        difficulty: 'آسان',
        options: ['جرم × شتاب', 'جرم ÷ شتاب'],
        correct: 0,
        points: 1,
        cmq: { questionId: 'q-claim', workspaceId: other.workspaceId, importedBy: other.userId, createdBy: other.userId }
      },
      {
        type: 'mcq',
        text: 'فراداده با ادعای تأیید و رکورد جعلی',
        grade: 'ششم',
        subject: 'ریاضی',
        chapter: 'فصل اول',
        difficulty: 'آسان',
        options: ['جرم × شتاب', 'جرم ÷ شتاب'],
        correct: 0,
        points: 1,
        cmq: {
          questionId: 'q-confirm-claim',
          provenance: 'teacher_confirmed',
          confirmation: { by: { nested: 'not-an-id' }, at: 'not-a-date', method: 'whatever' }
        }
      }
    ]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.created, 2);

    const claimed = imported.body.questions[0];
    assert.equal(claimed.cmq.questionId, 'q-claim');
    assert.equal(claimed.cmq.workspaceId, undefined, 'a package can not name a workspace');
    assert.equal(claimed.cmq.importedBy, undefined, 'a package can not name an importer');
    assert.equal(claimed.cmq.createdBy, undefined);
    const payload = await storedPayload(claimed.id);
    assert.equal(payload.cmq.workspaceId, undefined);

    const confirmClaim = imported.body.questions[1];
    assert.equal(confirmClaim.cmq.provenance, 'unknown', 'a claim of confirmation is not a confirmation');
    assert.equal(confirmClaim.cmq.sourceProvenance, 'teacher_confirmed');
    assert.equal(confirmClaim.cmq.confirmation, null, 'a malformed confirmation record is dropped, not repaired');
  });

  await t.test('a package that claims a teacher confirmation can not certify it', async () => {
    const imported = await importApproved(owner, [
          cmqQuestion({
            text: 'سؤالی که بسته ادعا می‌کند معلم تأییدش کرده است',
            cmq: {
              ...cmqQuestion().cmq,
              questionId: 'q-self-certified',
              provenance: 'teacher_confirmed',
              confirmation: { by: other.userId, at: '1999-01-01T00:00:00.000Z', method: 'answer_change' }
            }
          })
        ]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const question = imported.body.questions[0];
    assert.equal(question.cmq.provenance, 'unknown', 'an import can not confirm itself');
    assert.equal(question.cmq.sourceProvenance, 'teacher_confirmed', 'the claim is preserved, not destroyed');
    assert.equal(question.cmq.confirmation, null, 'a package can not name a reviewer');

    const payload = await storedPayload(question.id);
    assert.equal(payload.cmq.provenance, 'unknown');
    assert.equal(payload.cmq.sourceProvenance, 'teacher_confirmed');
    assert.equal(payload.cmq.confirmation, null);

    // A text edit that also sends a confirmation record confirms nothing.
    const forged = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${question.id}`,
      {
        text: 'متن ویرایش‌شده',
        cmq: {
          provenance: 'teacher_confirmed',
          confirmation: { by: other.userId, at: '1999-01-01T00:00:00.000Z', method: 'answer_change' }
        }
      },
      owner.token
    );
    assert.equal(forged.status, 200, JSON.stringify(forged.body));
    assert.equal(forged.body.cmq.provenance, 'unknown', 'a text edit is not a review of the answer');
    assert.equal(forged.body.cmq.confirmation, null);
    const forgedStored = await storedPayload(question.id);
    assert.equal(forgedStored.cmq.confirmation, null, 'the forged record never reached the database');

    // The same claim, plus a real answer change by the signed-in teacher, confirms it.
    const confirmed = await helpers.api(ctx, 'PATCH', `/questions/${question.id}`, { correct: 2 }, owner.token);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.cmq.provenance, 'teacher_confirmed');
    assert.equal(confirmed.body.cmq.confirmation.by, owner.userId);
    assert.equal(confirmed.body.cmq.confirmation.method, 'answer_change');
    assert.notEqual(confirmed.body.cmq.confirmation.at, '1999-01-01T00:00:00.000Z', 'the package can not set the moment');
    assert.equal(confirmed.body.cmq.sourceProvenance, 'teacher_confirmed', 'the original claim survives the confirmation');
  });

  await t.test('a row stored before confirmations were verified is read back as a claim', async () => {
    const imported = await importApproved(owner, [cmqQuestion({ text: 'سؤال پیش از قاعده تأیید', cmq: { ...cmqQuestion().cmq, questionId: 'q-legacy-claim' } })]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const id = imported.body.questions[0].id;
    // The shape a row written before this rule has: a claim, no record behind it.
    await ctx.dataSource.query(
      `UPDATE questions
          SET payload = payload || '{"cmq":{"version":1,"sourceFile":"old.pdf","questionId":"q-legacy-claim","provenance":"teacher_confirmed","importedAt":"2026-01-01T00:00:00.000Z"}}'::jsonb
        WHERE id = $1`,
      [id]
    );

    const detail = await helpers.api(ctx, 'GET', `/questions/${id}`, undefined, owner.token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.cmq.provenance, 'unknown', 'an unverified legacy claim is not reported as a confirmation');
    assert.equal(detail.body.cmq.sourceProvenance, 'teacher_confirmed', 'the claim itself is still readable');
    assert.equal(detail.body.cmq.confirmation, null);

    const stored = await storedPayload(id);
    assert.equal(stored.cmq.provenance, 'teacher_confirmed', 'reading a row never rewrites its stored history');
  });

  await t.test('another teacher can neither read nor inject this provenance', async () => {
    assert.ok(
      [403, 404].includes((await helpers.api(ctx, 'GET', `/questions/${importedId}`, undefined, other.token)).status),
      'a foreign question is not readable'
    );
    const foreignEdit = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${importedId}`,
      { text: 'تخریب از سوی معلم دیگر', cmq: { provenance: 'explicit' } },
      other.token
    );
    assert.ok([403, 404].includes(foreignEdit.status), JSON.stringify(foreignEdit.body));

    // A changed answer in a foreign workspace is still refused, so nobody can
    // confirm an answer on someone else's behalf.
    const foreignConfirm = await helpers.api(
      ctx,
      'PATCH',
      `/questions/${importedId}`,
      {
        correct: 1,
        cmq: {
          provenance: 'teacher_confirmed',
          confirmation: { by: other.userId, at: new Date().toISOString(), method: 'answer_change' }
        }
      },
      other.token
    );
    assert.ok([403, 404].includes(foreignConfirm.status), JSON.stringify(foreignConfirm.body));
    const untouched = await storedPayload(importedId);
    assert.equal(untouched.cmq.confirmation.by, owner.userId, 'the owner’s confirmation is untouched');

    const foreignImport = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/questions/import`,
      { questions: [cmqQuestion({ cmq: { questionId: 'q-injected', provenance: 'explicit' } })] },
      other.token
    );
    assert.equal(foreignImport.status, 403, 'a non-manager can not import into this workspace');

    // Writing into their own workspace while claiming the owner's ids in the body
    // changes nothing: the row owner comes from the session, the workspace from
    // the path, and the claimed ids never reach the payload.
    const spoof = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${other.workspaceId}/questions`,
      Object.assign(cmqQuestion({ text: 'سؤال با ادعای مالکیت' }), { workspaceId: owner.workspaceId, createdBy: owner.userId }),
      other.token
    );
    assert.equal(spoof.status, 201, JSON.stringify(spoof.body));
    const rows = await ctx.dataSource.query('SELECT workspace_id, created_by, payload FROM questions WHERE id = $1', [
      spoof.body.id
    ]);
    assert.equal(rows[0].workspace_id, other.workspaceId);
    assert.equal(rows[0].created_by, other.userId);
    assert.equal(rows[0].payload.cmq.questionId, 'q-1');

    const original = await storedPayload(importedId);
    assert.equal(original.cmq.questionId, 'q-1', 'the owner’s provenance is untouched');
    assert.notEqual(original.text, 'تخریب از سوی معلم دیگر');
  });

  await t.test('a duplicate keeps its source attribution and records the copy', async () => {
    const original = await storedPayload(importedId);
    const copy = await helpers.api(ctx, 'POST', `/questions/${importedId}/duplicate`, {}, owner.token);
    assert.equal(copy.status, 201, JSON.stringify(copy.body));
    assert.notEqual(copy.body.id, importedId);
    assert.equal(copy.body.sourceQuestionId, importedId, 'the copy relationship is recorded on the row');
    assert.equal(copy.body.cmq.questionId, 'q-1', 'the copy still says which package question it came from');
    assert.equal(copy.body.cmq.packageHash, PACKAGE_HASH);
    assert.equal(copy.body.cmq.importedAt, original.cmq.importedAt);

    const copyPayload = await storedPayload(copy.body.id);
    assert.equal(copyPayload.cmq.questionId, 'q-1');

    // Copying never mutates the source row.
    const after = await storedPayload(importedId);
    assert.deepEqual(after, original, 'the original record is not touched by a copy');
  });

  await t.test('the shared bank hides provenance and a shared copy keeps it', async () => {
    // The bank publish gate is approval-based, not document-based: this question
    // was edited after its import approval, so publishing it as-is is refused
    // until a teacher approves the current content again.
    const unapprovedPublish = await helpers.api(ctx, 'POST', `/questions/${importedId}/publish`, {}, owner.token);
    assert.equal(unapprovedPublish.status, 422, JSON.stringify(unapprovedPublish.body));
    assert.match(String(unapprovedPublish.body.error?.message || ''), /تأیید معلم/);

    // The managed repair: one explicit review decision, signed by the server
    // over this row and the current content fingerprint.
    const reapproved = await helpers.api(
      ctx,
      'POST',
      `/questions/${importedId}/review`,
      { decision: 'approved' },
      owner.token
    );
    assert.equal(reapproved.status, 201, JSON.stringify(reapproved.body));
    assert.equal(reapproved.body.provenance.status, 'approved', 'the bank reports the fresh approval');
    assert.equal(reapproved.body.cmq.sourceEvidence.approval.by, owner.userId, 'the approval names the teacher');
    assert.match(
      reapproved.body.cmq.sourceEvidence.approval.signature,
      /^[a-f0-9]{64}$/,
      'and the server signed it'
    );

    const published = await helpers.api(ctx, 'POST', `/questions/${importedId}/publish`, {}, owner.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));

    const shared = await helpers.api(
      ctx,
      'GET',
      `/questions/shared?workspaceId=${other.workspaceId}&limit=100`,
      undefined,
      other.token
    );
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
    const row = shared.body.find((item: any) => item.id === importedId);
    assert.ok(row, 'the published question is in the shared bank');
    assert.equal(row.cmq, undefined, 'internal provenance is not exposed to other teachers');
    assert.equal(JSON.stringify(row).includes(PACKAGE_HASH), false);

    const importedShared = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${other.workspaceId}/questions/from-shared/${importedId}`,
      {},
      other.token
    );
    assert.equal(importedShared.status, 201, JSON.stringify(importedShared.body));
    assert.equal(importedShared.body.sourceQuestionId, importedId, 'the received copy records where it came from');
    assert.equal(importedShared.body.cmq.questionId, 'q-1', 'the original source attribution travels with the copy');
    assert.equal(importedShared.body.cmq.sourceFile, 'physics-final.pdf');
    assert.equal(importedShared.body.cmq.importedAt, importedCmq.importedAt);

    const copyPayload = await storedPayload(importedShared.body.id);
    assert.equal(copyPayload.cmq.packageHash, PACKAGE_HASH);

    const original = await storedPayload(importedId);
    assert.equal(original.cmq.importedAt, importedCmq.importedAt, 'the shared copy did not mutate the source row');
  });

  await t.test('a published exam freezes provenance and students never receive it', async () => {
    const klass = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/classes`,
      { name: 'کلاس فراداده' },
      owner.token
    );
    assert.equal(klass.status, 201, JSON.stringify(klass.body));
    const username = helpers.uniqueUsername('cmqstudent');
    const nationalCode = helpers.fixtureNationalCode(Number(String(Date.now()).slice(-6)));
    const student = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName: 'دانش‌آموز فراداده', classId: klass.body.id, username, nationalCode, password: 'Student123' },
      owner.token
    );
    assert.equal(student.status, 201, JSON.stringify(student.body));

    const exam = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/exams`,
      {
        title: 'آزمون فراداده',
        grade: 'ششم',
        subject: 'ریاضی',
        durationMinutes: 10,
        // Exactly 20 points: the publish gate refuses any other total.
        questions: [{ questionId: importedId, points: 20 }]
      },
      owner.token
    );
    assert.equal(exam.status, 201, JSON.stringify(exam.body));
    publishedExamId = exam.body.id;
    const published = await helpers.api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, owner.token);
    assert.ok([200, 201].includes(published.status), JSON.stringify(published.body));

    const snapshots = await ctx.dataSource.query('SELECT published_snapshot FROM exams WHERE id = $1', [exam.body.id]);
    const frozen = snapshots[0].published_snapshot.questions[0];
    assert.equal(frozen.cmq.questionId, 'q-1', 'the frozen snapshot keeps the provenance it was published with');
    assert.equal(frozen.cmq.packageHash, PACKAGE_HASH);
    assert.equal(frozen.cmq.provenance, 'teacher_confirmed');

    const preview = await helpers.api(ctx, 'GET', `/exams/${exam.body.id}/preview`, undefined, owner.token);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    // The preview hands the teacher the frozen keys separately; provenance lives
    // with the keys, never in the student-shaped projection.
    assert.equal(preview.body.keys[0].cmq.questionId, 'q-1', 'the teacher preview shows the frozen provenance');
    assert.equal(preview.body.exam.questions[0].cmq, undefined);

    const assignment = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/assignments`,
      { examId: exam.body.id, classId: klass.body.id },
      owner.token
    );
    assert.equal(assignment.status, 201, JSON.stringify(assignment.body));

    await helpers.resetAuthLimits(ctx);
    const studentLogin = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: 'Student123' });
    assert.equal(studentLogin.status, 201, JSON.stringify(studentLogin.body));
    const start = await helpers.api(
      ctx,
      'POST',
      `/student/assignments/${assignment.body.id}/start`,
      {},
      studentLogin.body.accessToken
    );
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const delivered = start.body.attempt.exam.questions[0];
    assert.equal(delivered.cmq, undefined, 'the student projection carries no provenance');
    const serialized = JSON.stringify(start.body);
    assert.equal(serialized.includes(PACKAGE_HASH), false);
    assert.equal(serialized.includes('physics-final.pdf'), false);
    assert.equal(serialized.includes('confidence'), false);
    assert.equal(serialized.includes('sourceProvenance'), false);
    assert.equal(serialized.includes('confirmation'), false);
    // The frozen historical snapshot is untouched by any later bank edit.
    const attemptRows = await ctx.dataSource.query('SELECT snapshot FROM exam_attempts WHERE id = $1', [
      start.body.attempt.id
    ]);
    assert.equal(attemptRows[0].snapshot.questions[0].cmq.questionId, 'q-1', 'the attempt keeps its own frozen provenance');
    assert.equal(
      attemptRows[0].snapshot.questions[0].cmq.confirmation.by,
      owner.userId,
      'the frozen snapshot keeps who confirmed the answer'
    );
  });

  await t.test('a received shared exam keeps the provenance of its questions', async () => {
    const bank = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/shared-exams`,
      {
        examId: publishedExamId,
        field: 'ریاضی و فیزیک',
        chapter: 'عدد و رقم',
        topic: 'جمع',
        difficulty: 'متوسط',
        description: 'آزمون فراداده'
      },
      owner.token
    );
    assert.equal(bank.status, 201, JSON.stringify(bank.body));

    const received = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${other.workspaceId}/shared-exams/${bank.body.id}/import`,
      {},
      other.token
    );
    assert.ok([200, 201].includes(received.status), JSON.stringify(received.body));

    const copies = await ctx.dataSource.query(
      `SELECT q.payload
         FROM questions q
         JOIN exam_questions eq ON eq.question_id = q.id
         JOIN exams e ON e.id = eq.exam_id
        WHERE e.workspace_id = $1 AND e.source_shared_exam_id = $2`,
      [other.workspaceId, bank.body.id]
    );
    assert.equal(copies.length, 1, 'the received exam has its own copy of the question');
    assert.equal(copies[0].payload.cmq.questionId, 'q-1', 'the copy keeps the original source attribution');
    assert.equal(copies[0].payload.cmq.packageHash, PACKAGE_HASH);
    assert.equal(copies[0].payload.cmq.sourceFile, 'physics-final.pdf');

    const source = await storedPayload(importedId);
    assert.equal(source.cmq.questionId, 'q-1', 'receiving the exam did not touch the designer’s question');
  });

  await t.test('workspace backup and restore carry the provenance block', async () => {
    const exporter = await teacher('Provenance Exporter');
    const imported = await importApproved(exporter, [
          cmqQuestion({
            text: 'سؤال پشتیبان',
            cmq: {
              packageHash: 'c'.repeat(64),
              sourceFile: 'backup-source.pdf',
              questionId: 'q-backup',
              originalType: 'single_choice',
              page: 7,
              provenance: 'inferred',
              confidence: { overall: 0.66, text: 0.7, answer: 0.66 }
            }
          })
        ]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const source = imported.body.questions[0];

    const exported = await helpers.api(ctx, 'GET', `/workspaces/${exporter.workspaceId}/export`, undefined, exporter.token);
    assert.equal(exported.status, 200, JSON.stringify(exported.body));
    const backup = exported.body;
    const exportedQuestion = backup.questions.find((row: any) => row.id === source.id);
    assert.ok(exportedQuestion, 'the question is in the backup');
    assert.equal(exportedQuestion.payload.cmq.questionId, 'q-backup');
    assert.equal(exportedQuestion.payload.cmq.provenance, 'inferred');

    // A restore is a recovery: the row it replaces is gone. Removing the source
    // question is what makes the import insert it again (the restore is keyed by
    // the exported id and skips rows that still exist).
    await ctx.dataSource.query('DELETE FROM questions WHERE id = $1', [source.id]);

    const receiver = await teacher('Provenance Restore');
    const restored = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/import`,
      { confirm: true, backup },
      receiver.token
    );
    assert.equal(restored.status, 201, JSON.stringify(restored.body));
    const restoredDetail = await helpers.api(ctx, 'GET', `/questions/${source.id}`, undefined, receiver.token);
    assert.equal(restoredDetail.status, 200, JSON.stringify(restoredDetail.body));
    assert.equal(restoredDetail.body.cmq.questionId, 'q-backup');
    assert.equal(restoredDetail.body.cmq.provenance, 'inferred');
    assert.equal(restoredDetail.body.cmq.confidence.overall, 0.66);
    assert.equal(restoredDetail.body.cmq.importedAt, source.cmq.importedAt, 'a restore keeps the original import moment');

    // A tampered backup is untrusted input: an oversized provenance block is
    // dropped on the way in, and the question itself still restores.
    const tampered = JSON.parse(JSON.stringify(backup));
    const tamperedId = randomUUID();
    tampered.questions = [
      {
        ...tampered.questions[0],
        id: tamperedId,
        payload: { ...tampered.questions[0].payload, cmq: { sourceFile: 'z'.repeat(6000), questionId: 'q-tampered' } }
      }
    ];
    tampered.exams = [];
    tampered.assignments = [];
    tampered.attempts = [];
    tampered.answers = [];
    tampered.grading = [];
    tampered.results = [];
    const third = await teacher('Provenance Tampered');
    // The same edit applied to the signed file is refused outright: a version 3
    // file that no longer matches its manifest writes nothing at all.
    const signedRefusal = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${third.workspaceId}/import`,
      { confirm: true, backup: tampered },
      third.token
    );
    assert.equal(signedRefusal.status, 422, JSON.stringify(signedRefusal.body));
    const refusedRows = await ctx.dataSource.query('SELECT count(*)::int AS n FROM questions WHERE id = $1', [
      tamperedId
    ]);
    assert.equal(refusedRows[0].n, 0, 'a refused file writes no question');
    const tamperedImport = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${third.workspaceId}/import`,
      { confirm: true, backup: unsigned(tampered) },
      third.token
    );
    assert.equal(tamperedImport.status, 201, JSON.stringify(tamperedImport.body));
    const tamperedPayload = await storedPayload(tamperedId);
    // The oversized block itself is never stored — but the row does not become
    // an ordinary question either. It keeps a fail-closed marker, so the exam
    // gate refuses it until a fresh source-grounded review replaces it. Asserting
    // only that the key is gone would have accepted exactly the silent downgrade
    // this suite exists to prevent.
    assert.deepEqual(
      tamperedPayload.cmq,
      { invalidSourceBlock: true },
      'an oversized provenance block is replaced by a fail-closed marker, never stored verbatim'
    );
    assert.equal(
      JSON.stringify(tamperedPayload.cmq).includes('z'.repeat(100)),
      false,
      'none of the tampered payload survives'
    );
  });

  await t.test('a backup restores the source claim and the confirmation separately', async () => {
    const exporter = await teacher('Provenance Backup Confirmed');
    const imported = await importApproved(exporter, [
          cmqQuestion({
            text: 'سؤال پشتیبان تأییدشده',
            cmq: { ...cmqQuestion().cmq, questionId: 'q-backup-confirmed', provenance: 'teacher_confirmed' }
          })
        ]);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const source = imported.body.questions[0];
    assert.equal(source.cmq.provenance, 'unknown', 'the claim arrives unverified');
    assert.equal(source.cmq.sourceProvenance, 'teacher_confirmed');

    const confirmed = await helpers.api(ctx, 'PATCH', `/questions/${source.id}`, { correct: 2 }, exporter.token);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.cmq.provenance, 'teacher_confirmed');
    assert.equal(confirmed.body.cmq.confirmation.by, exporter.userId);
    const confirmedAt = confirmed.body.cmq.confirmation.at;

    const exported = await helpers.api(ctx, 'GET', `/workspaces/${exporter.workspaceId}/export`, undefined, exporter.token);
    assert.equal(exported.status, 200, JSON.stringify(exported.body));
    const backup = exported.body;
    const row = backup.questions.find((item: any) => item.id === source.id);
    assert.ok(row, 'the confirmed question is in the backup');
    assert.equal(row.payload.cmq.confirmation.by, exporter.userId, 'the backup carries who confirmed it');
    assert.equal(row.payload.cmq.sourceProvenance, 'teacher_confirmed', 'and the claim it arrived with');

    await ctx.dataSource.query('DELETE FROM questions WHERE id = $1', [source.id]);
    const receiver = await teacher('Provenance Backup Receiver');
    const restored = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${receiver.workspaceId}/import`,
      { confirm: true, backup },
      receiver.token
    );
    assert.equal(restored.status, 201, JSON.stringify(restored.body));
    const detail = await helpers.api(ctx, 'GET', `/questions/${source.id}`, undefined, receiver.token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.cmq.provenance, 'teacher_confirmed', 'a restore keeps a verified confirmation');
    assert.equal(detail.body.cmq.confirmation.by, exporter.userId);
    assert.equal(detail.body.cmq.confirmation.at, confirmedAt);
    assert.equal(detail.body.cmq.sourceProvenance, 'teacher_confirmed');

    // A tampered backup can not turn a claim into a confirmation: the malformed
    // record is dropped and the claim stays a claim.
    const tampered = JSON.parse(JSON.stringify(backup));
    const tamperedId = randomUUID();
    tampered.questions = [
      {
        ...row,
        id: tamperedId,
        payload: {
          ...row.payload,
          cmq: { ...row.payload.cmq, confirmation: { by: 42, at: 'not-a-date', method: 'whatever' } }
        }
      }
    ];
    tampered.exams = [];
    tampered.assignments = [];
    tampered.attempts = [];
    tampered.answers = [];
    tampered.grading = [];
    tampered.results = [];
    const third = await teacher('Provenance Backup Forged');
    const tamperedImport = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${third.workspaceId}/import`,
      { confirm: true, backup: unsigned(tampered) },
      third.token
    );
    assert.equal(tamperedImport.status, 201, JSON.stringify(tamperedImport.body));
    const tamperedPayload = await storedPayload(tamperedId);
    assert.equal(tamperedPayload.cmq.provenance, 'unknown', 'a fabricated confirmation is not trusted');
    assert.equal(tamperedPayload.cmq.sourceProvenance, 'teacher_confirmed');
    assert.equal(tamperedPayload.cmq.confirmation, null);
  });

  await t.test('a modified backup can not forge or replay a teacher confirmation', async () => {
    const exporter = await teacher('Provenance Signature Owner');

    // Five genuine, server-signed confirmations, each for its own question id.
    const created: Array<{ id: string; confirmedAt: string }> = [];
    for (const label of ['a', 'b', 'c', 'd', 'e']) {
      const imported = await importApproved(exporter, [
            cmqQuestion({
              text: `سؤال امضاشده ${label}`,
              cmq: { ...cmqQuestion().cmq, questionId: `q-sig-${label}`, provenance: 'inferred' }
            })
          ]);
      assert.equal(imported.status, 201, JSON.stringify(imported.body));
      const id = imported.body.questions[0].id as string;
      const confirmed = await helpers.api(ctx, 'PATCH', `/questions/${id}`, { correct: 2 }, exporter.token);
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
      assert.equal(confirmed.body.cmq.provenance, 'teacher_confirmed');
      created.push({ id, confirmedAt: confirmed.body.cmq.confirmation.at });
    }

    const exported = await helpers.api(ctx, 'GET', `/workspaces/${exporter.workspaceId}/export`, undefined, exporter.token);
    assert.equal(exported.status, 200, JSON.stringify(exported.body));
    const backup = exported.body;
    const rowFor = (id: string) => backup.questions.find((row: any) => row.id === id);
    for (const { id } of created) {
      const row = rowFor(id);
      assert.ok(row, 'the confirmed question is in the backup');
      assert.equal(row.payload.cmq.confirmation.by, exporter.userId);
      assert.match(row.payload.cmq.confirmation.signature, /^[a-f0-9]{64}$/, 'the backup carries a server signature');
    }

    // Every tampered copy restores into one fresh workspace; a restore is keyed
    // by the exported id, so only one question per id is ever inserted.
    const receiver = await teacher('Provenance Signature Receiver');
    async function restoreSingle(questionRow: any) {
      const trimmed = JSON.parse(JSON.stringify(backup));
      trimmed.questions = [questionRow];
      trimmed.exams = [];
      trimmed.assignments = [];
      trimmed.attempts = [];
      trimmed.answers = [];
      trimmed.grading = [];
      trimmed.results = [];
      const res = await helpers.api(
        ctx,
        'POST',
        `/workspaces/${receiver.workspaceId}/import`,
        { confirm: true, backup: unsigned(trimmed) },
        receiver.token
      );
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body;
    }
    async function readRestored(id: string) {
      const detail = await helpers.api(ctx, 'GET', `/questions/${id}`, undefined, receiver.token);
      assert.equal(detail.status, 200, JSON.stringify(detail.body));
      return detail.body.cmq;
    }

    const [a, b, c, d, e] = created;
    // Free each genuine id so a restore can insert it; the backup already has it.
    for (const row of [a, b, c, e]) await ctx.dataSource.query('DELETE FROM questions WHERE id = $1', [row.id]);

    // 1) A genuine, untouched confirmation survives a real round trip.
    const auditBefore = await ctx.dataSource.query(
      `SELECT count(*)::int AS count FROM audit_events WHERE entity_id = $1 AND action = 'question.answer_confirmed'`,
      [a.id]
    );
    const genuine = await restoreSingle(rowFor(a.id));
    assert.equal(genuine.imported.confirmationsRestored, 1);
    const genuineCmq = await readRestored(a.id);
    assert.equal(genuineCmq.provenance, 'teacher_confirmed', 'a genuine signed confirmation is preserved');
    assert.equal(genuineCmq.confirmation.by, exporter.userId);
    assert.equal(genuineCmq.confirmation.at, a.confirmedAt, 'the historical moment is kept, not re-stamped');
    const genuineAudit = await ctx.dataSource.query(
      `SELECT count(*)::int AS count FROM audit_events WHERE entity_id = $1 AND action = 'question.answer_confirmed'`,
      [a.id]
    );
    assert.equal(genuineAudit[0].count, auditBefore[0].count, 'a restore is not a new teacher review');

    // 2) Only the actor changed.
    const actorRow = rowFor(b.id);
    const actorImport = await restoreSingle({
      ...actorRow,
      payload: {
        ...actorRow.payload,
        cmq: { ...actorRow.payload.cmq, confirmation: { ...actorRow.payload.cmq.confirmation, by: other.userId } }
      }
    });
    assert.equal(actorImport.imported.confirmationsDropped, 1);
    const actorCmq = await readRestored(b.id);
    assert.equal(actorCmq.provenance, 'unknown', 'a changed actor invalidates the signature');
    assert.equal(actorCmq.confirmation, null);
    assert.equal(actorCmq.sourceProvenance, 'inferred', 'the source claim survives');

    // 3) Only the timestamp changed.
    const atRow = rowFor(c.id);
    await restoreSingle({
      ...atRow,
      payload: {
        ...atRow.payload,
        cmq: { ...atRow.payload.cmq, confirmation: { ...atRow.payload.cmq.confirmation, at: '2030-01-01T00:00:00.000Z' } }
      }
    });
    const atCmq = await readRestored(c.id);
    assert.equal(atCmq.provenance, 'unknown', 'a changed moment invalidates the signature');
    assert.equal(atCmq.confirmation, null);

    // 4) The question identity changed (new row id, signature kept).
    const movedId = randomUUID();
    await restoreSingle({ ...rowFor(d.id), id: movedId });
    const idCmq = await readRestored(movedId);
    assert.equal(idCmq.provenance, 'unknown', 'a confirmation does not follow a changed question id');
    assert.equal(idCmq.confirmation, null);

    // 5) A confirmation that names another user.
    const otherRow = rowFor(e.id);
    await restoreSingle({
      ...otherRow,
      payload: {
        ...otherRow.payload,
        cmq: { ...otherRow.payload.cmq, confirmation: { ...otherRow.payload.cmq.confirmation, by: other.userId } }
      }
    });
    const otherCmq = await readRestored(e.id);
    assert.equal(otherCmq.provenance, 'unknown', 'a confirmation for another user is not trusted');
    assert.equal(otherCmq.confirmation, null);

    // 6) A forged but structurally valid record with no signature.
    const forgedId = randomUUID();
    const forgedBase = rowFor(a.id);
    await restoreSingle({
      ...forgedBase,
      id: forgedId,
      payload: {
        ...forgedBase.payload,
        cmq: {
          ...forgedBase.payload.cmq,
          questionId: 'q-forged-sig',
          provenance: 'teacher_confirmed',
          confirmation: { by: exporter.userId, at: '2030-01-01T00:00:00.000Z', method: 'answer_change' }
        }
      }
    });
    const forgedCmq = await readRestored(forgedId);
    assert.equal(forgedCmq.provenance, 'unknown', 'a structurally valid record without a signature is not proof');
    assert.equal(forgedCmq.confirmation, null);

    // 7) An unsigned legacy backup that only claims a confirmation.
    const legacyId = randomUUID();
    await restoreSingle({
      ...forgedBase,
      id: legacyId,
      payload: {
        ...forgedBase.payload,
        cmq: {
          version: 1,
          sourceFile: 'legacy.pdf',
          questionId: 'q-legacy-sig',
          sourceProvenance: 'teacher_confirmed',
          provenance: 'teacher_confirmed',
          importedAt: '2026-01-01T00:00:00.000Z'
        }
      }
    });
    const legacyCmq = await readRestored(legacyId);
    assert.equal(legacyCmq.provenance, 'unknown', 'an unsigned legacy claim is downgraded');
    assert.equal(legacyCmq.sourceProvenance, 'teacher_confirmed', 'the claim is preserved');
    assert.equal(legacyCmq.confirmation, null);
  });

  await t.test('the admin projection carries the provenance an administrator needs', async () => {
    const adminEmail = helpers.uniqueEmail('super');
    const adminPassword = 'SuperSecret12345!';
    const boot = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر کل فراداده', email: adminEmail, password: adminPassword },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(boot.status, 201, JSON.stringify(boot.body));

    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: adminEmail, password: adminPassword });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const token = login.body.accessToken;
    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: adminPassword, newPassword: 'BrandNewSuperSecret123!' },
      token
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));

    const detail = await helpers.api(ctx, 'GET', `/admin/questions/${importedId}`, undefined, token);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.cmq.questionId, 'q-1', 'the admin projection sees the same provenance');
    assert.equal(detail.body.cmq.packageHash, PACKAGE_HASH);
    assert.equal(detail.body.owner.workspaceId, owner.workspaceId, 'and the owning workspace');

    const directory = await helpers.api(ctx, 'GET', '/admin/questions?status=active&page=1&pageSize=50', undefined, token);
    assert.equal(directory.status, 200, JSON.stringify(directory.body));
    const row = directory.body.items.find((item: any) => item.id === importedId);
    assert.ok(row, 'the question is in the admin directory');
    assert.equal(row.cmq.questionId, 'q-1');
  });

  await t.test('the confirmation signing key fails closed, rotates safely and never leaks', async () => {
    const DEDICATED = 'cmq-integration-dedicated-confirmation-root-2026-abcdef';
    const ROTATED = 'cmq-integration-rotated-confirmation-root-2026-uvwxyz';
    const savedDedicated = process.env.CMQ_CONFIRMATION_HMAC_KEY;
    const savedPrevious = process.env.CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS;
    // The app reads these at request time, so one suite can cover the whole
    // configuration matrix against the same running server.
    const setKeys = (dedicated?: string, previous?: string) => {
      if (dedicated === undefined) delete process.env.CMQ_CONFIRMATION_HMAC_KEY;
      else process.env.CMQ_CONFIRMATION_HMAC_KEY = dedicated;
      if (previous === undefined) delete process.env.CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS;
      else process.env.CMQ_CONFIRMATION_HMAC_KEY_PREVIOUS = previous;
    };
    try {
      const owner = await teacher('Provenance Key Owner');
      const imported = await importApproved(owner, [
            cmqQuestion({
              text: 'سؤال کلید امضا',
              cmq: { ...cmqQuestion().cmq, questionId: 'q-key', provenance: 'inferred' }
            })
          ]);
      assert.equal(imported.status, 201, JSON.stringify(imported.body));
      const questionId = imported.body.questions[0].id as string;

      // 1) A dedicated key that is set but unusable: the edit is saved, no
      //    confirmation is issued, and the response says why.
      setKeys('too-short-to-sign');
      const unsignable = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { correct: 2 }, owner.token);
      assert.equal(unsignable.status, 200, JSON.stringify(unsignable.body));
      assert.ok(
        (unsignable.body.warnings || []).some((warning: any) => warning.code === 'CMQ_CONFIRMATION_UNAVAILABLE'),
        'the API reports that the confirmation could not be signed'
      );
      assert.equal(unsignable.body.cmq.provenance, 'inferred', 'no trusted confirmation is claimed');
      assert.equal(unsignable.body.cmq.confirmation, null);
      const unsignableStored = await storedPayload(questionId);
      assert.equal(unsignableStored.correct, 2, 'the answer change itself is stored');
      assert.equal(unsignableStored.cmq.provenance, 'inferred');
      assert.equal(unsignableStored.cmq.confirmation, null, 'no unsigned confirmation record is written');
      const auditAfterEdit = await ctx.dataSource.query(
        `SELECT count(*)::int AS count FROM audit_events WHERE entity_id = $1 AND action = 'question.answer_confirmed'`,
        [questionId]
      );
      assert.equal(auditAfterEdit[0].count, 0, 'no confirmation event is claimed');

      // 2) A usable dedicated key: the same review is signed and audited.
      setKeys(DEDICATED);
      const confirmed = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { correct: 1 }, owner.token);
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
      assert.equal(confirmed.body.cmq.provenance, 'teacher_confirmed');
      assert.equal(confirmed.body.cmq.confirmation.by, owner.userId, 'the server names the reviewer');
      assert.match(confirmed.body.cmq.confirmation.signature, /^[a-f0-9]{64}$/);
      assert.equal((confirmed.body.warnings || []).length, 0, 'a signed review needs no warning');
      const confirmedAt = confirmed.body.cmq.confirmation.at;
      const signature = confirmed.body.cmq.confirmation.signature;
      const auditAfterConfirm = await ctx.dataSource.query(
        `SELECT count(*)::int AS count FROM audit_events WHERE entity_id = $1 AND action = 'question.answer_confirmed'`,
        [questionId]
      );
      assert.equal(auditAfterConfirm[0].count, 1, 'the review is audited');

      // 3) An ordinary edit neither downgrades nor re-stamps it.
      const textOnly = await helpers.api(ctx, 'PATCH', `/questions/${questionId}`, { text: 'متن ویرایش‌شده سؤال' }, owner.token);
      assert.equal(textOnly.status, 200, JSON.stringify(textOnly.body));
      assert.equal(textOnly.body.cmq.provenance, 'teacher_confirmed', 'an ordinary edit can not downgrade it');
      assert.equal(textOnly.body.cmq.confirmation.at, confirmedAt, 'and does not invent a new review moment');
      assert.equal(textOnly.body.cmq.confirmation.signature, signature, 'the signature is carried, not renewed');

      // 4) A copy is a new row and never inherits the confirmation.
      const duplicated = await helpers.api(ctx, 'POST', `/questions/${questionId}/duplicate`, {}, owner.token);
      assert.ok([200, 201].includes(duplicated.status), JSON.stringify(duplicated.body));
      assert.equal(duplicated.body.cmq.provenance, 'unknown', 'a copy was never reviewed');
      assert.equal(duplicated.body.cmq.confirmation, null);
      assert.equal(duplicated.body.cmq.sourceProvenance, 'inferred', 'the attribution still travels');
      const duplicateStored = await storedPayload(duplicated.body.id);
      assert.equal(duplicateStored.cmq.confirmation, null, 'the stored copy carries no confirmation');

      // 5) A backup carries the signature, never the key.
      const exported = await helpers.api(ctx, 'GET', `/workspaces/${owner.workspaceId}/export`, undefined, owner.token);
      assert.equal(exported.status, 200, JSON.stringify(exported.body));
      const backup = exported.body;
      const encodedBackup = JSON.stringify(backup);
      assert.equal(encodedBackup.includes(DEDICATED), false, 'the signing key never reaches a backup');
      assert.equal(encodedBackup.includes(signature), true, 'the signature does');
      const confirmedRow = backup.questions.find((row: any) => row.id === questionId);
      assert.ok(confirmedRow, 'the confirmed question is in the backup');
      assert.equal(confirmedRow.payload.cmq.provenance, 'teacher_confirmed');

      // 6) After a rotation that keeps the old root listed, a restore still
      //    proves the historical confirmation.
      setKeys(ROTATED, DEDICATED);
      const receiver = await teacher('Provenance Rotated Receiver');
      const trimmed = {
        ...backup,
        questions: [confirmedRow],
        exams: [],
        assignments: [],
        attempts: [],
        answers: [],
        grading: [],
        results: []
      };
      await ctx.dataSource.query('DELETE FROM questions WHERE id = $1', [questionId]);
      const rotated = await helpers.api(
        ctx,
        'POST',
        `/workspaces/${receiver.workspaceId}/import`,
        { confirm: true, backup: unsigned(trimmed) },
        receiver.token
      );
      assert.equal(rotated.status, 201, JSON.stringify(rotated.body));
      assert.equal(rotated.body.imported.confirmationsRestored, 1, 'the previous key keeps history verifiable');
      const rotatedDetail = await helpers.api(ctx, 'GET', `/questions/${questionId}`, undefined, receiver.token);
      assert.equal(rotatedDetail.body.cmq.provenance, 'teacher_confirmed');
      assert.equal(rotatedDetail.body.cmq.confirmation.at, confirmedAt, 'the historical moment is kept');
      assert.equal(JSON.stringify(rotatedDetail.body).includes(ROTATED), false, 'no signing key in an API response');

      // 7) Once the old root is gone the same backup downgrades instead of
      //    trusting a record this instance can not prove.
      setKeys(ROTATED);
      const receiver2 = await teacher('Provenance Lost Key Receiver');
      await ctx.dataSource.query('DELETE FROM questions WHERE id = $1', [questionId]);
      const downgraded = await helpers.api(
        ctx,
        'POST',
        `/workspaces/${receiver2.workspaceId}/import`,
        { confirm: true, backup: unsigned(trimmed) },
        receiver2.token
      );
      assert.equal(downgraded.status, 201, JSON.stringify(downgraded.body));
      assert.equal(downgraded.body.imported.confirmationsDropped, 1);
      const downgradedDetail = await helpers.api(ctx, 'GET', `/questions/${questionId}`, undefined, receiver2.token);
      assert.equal(downgradedDetail.body.cmq.provenance, 'unknown', 'an unprovable confirmation is not trusted');
      assert.equal(downgradedDetail.body.cmq.confirmation, null);
      assert.equal(downgradedDetail.body.cmq.sourceProvenance, 'inferred', 'the source claim survives');
      const auditAfterRestores = await ctx.dataSource.query(
        `SELECT count(*)::int AS count FROM audit_events WHERE entity_id = $1 AND action = 'question.answer_confirmed'`,
        [questionId]
      );
      assert.equal(auditAfterRestores[0].count, auditAfterConfirm[0].count, 'a restore is not a new review');
    } finally {
      setKeys(savedDedicated, savedPrevious);
    }
  });
});
