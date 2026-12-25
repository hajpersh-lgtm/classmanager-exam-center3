import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { signUnsignedRegistryRows } from '../modules/questions/cmq-question-registry';

/**
 * CMQ path audit — the gaps the other suites do not cover.
 *
 * The CMQ invariants (server-authoritative classification, evidence + approval
 * before exam use, signature binding, tombstone lifecycle, no bypass of the
 * publish gate) are pinned elsewhere: cmq-exam-policy, cmq-import-approval,
 * cmq-provenance, cmq-question-registry, cmq-shared-exam(-publish),
 * cmq-source-approval-document, cmq-source-edit-preservation, cmq-backup-v3.
 * This suite only walks the paths those suites leave open, and asserts each one
 * fail-closed on the real app over real HTTP and real PostgreSQL:
 *
 *  - deleting the source document neither blocks nor clears a question at exam
 *    attach or publish: a source document, a PDF, an extraction or a match
 *    verdict is no longer part of the decision — the server-signed approval is,
 *    and a question whose approval is gone is refused at both moments,
 *  - a tombstoned registry row must survive its question's deletion and must
 *    not be resurrectable as `ordinary` by restoring the question's own backup
 *    with the CMQ marker stripped from the file,
 *  - the boot signing pass must never authenticate an unsigned row that claims
 *    `ordinary` (no server path writes one unsigned; signing it would be the
 *    one fail-open promotion left in the registry),
 *  - and a crafted workspace backup must not be able to restore an exam as
 *    `published` with content that never passed the publish gate.
 *
 * The last case is a **known defect**, not a passing regression test: the
 * workspace import route writes exam rows — `status` and `publishedSnapshot`
 * included — straight from the file, so an edited version-2 backup mints a
 * published exam whose questions no gate ever saw, and students can be seated
 * in it. The fix belongs in `modules/data` (outside this suite's allowed fix
 * scope), so the failing assertions below document the gap until it is closed.
 */
process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-audit-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-audit-national-code-encryption-key-2026';
process.env.CMQ_CONFIRMATION_HMAC_KEY =
  process.env.CMQ_CONFIRMATION_HMAC_KEY || 'cmq-audit-confirmation-signing-root-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_cmq_audit_${process.pid}_${randomBytes(3).toString('hex')}_test`;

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

test('CMQ path audit — every remaining path to an exam stays gated', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the CMQ path-audit test database (${error?.code || error?.message})`);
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

  const pdf = textPdf(PDF_TEXT);

  async function teacher(label: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('cmqaudit');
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
  async function importQuestion(actor: Actor, question: any): Promise<{ questionId: string; documentId: string }> {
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
    return { questionId: imported.body.questions[0].id as string, documentId };
  }

  const importVerifiedQuestion = (actor: Actor) => importQuestion(actor, groundedQuestion());

  /**
   * A question the document contains but can not place on a page: approvable,
   * never approved, so no exam may ever carry it.
   */
  const importNeedsReviewQuestion = (actor: Actor) =>
    importQuestion(actor, groundedQuestion({ cmq: { ...groundedQuestion().cmq, page: null } }));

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

  const publishExam = (examId: string, token: string) =>
    helpers.api(ctx, 'POST', `/exams/${examId}/publish`, {}, token);

  /** The registry record as the server stores it, for one workspace and id. */
  async function registryRow(workspaceId: string, questionId: string) {
    const rows = await ctx.dataSource.query(
      `SELECT question_id AS "questionId", workspace_id AS "workspaceId", classification,
              classification_source AS "classificationSource", source_document_id AS "sourceDocumentId",
              source_document_hash AS "sourceDocumentHash", content_fingerprint AS "contentFingerprint",
              review_status AS "reviewStatus", schema_version AS "schemaVersion", signature, lifecycle
         FROM cmq_question_registry WHERE workspace_id = $1 AND question_id = $2`,
      [workspaceId, questionId]
    );
    return rows[0] || null;
  }

  const importInto = (actor: Actor, backup: any) =>
    helpers.api(ctx, 'POST', `/workspaces/${actor.workspaceId}/import`, { confirm: true, backup }, actor.token);

  await t.test('deleting the source document leaves the approval to decide at attach and at publish', async () => {
    const actor = await teacher('سند حذف‌شده');
    const { questionId, documentId } = await importVerifiedQuestion(actor);

    // The draft attaches while the document is still readable...
    const draft = await createExam(actor, [questionId], 'آزمون پیش از حذف سند');
    assert.equal(draft.status, 201, JSON.stringify(draft.body));

    // ...and the document is deleted (the route that owns it has no delete
    // endpoint; the row is what the old gate re-read, so its absence is the
    // state an expired upload or a cleaned workspace leaves behind).
    await ctx.dataSource.query('DELETE FROM cmq_source_documents WHERE id = $1', [documentId]);

    // A source document is no longer part of the decision: the question is
    // attached and published on the strength of its own signed approval, and a
    // missing file neither blocks it nor clears anything.
    const attached = await createExam(actor, [questionId], 'آزمون بی‌سند');
    assert.equal(attached.status, 201, JSON.stringify(attached.body));
    const published = await publishExam(draft.body.id, actor.token);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(published.body.status, 'published');

    // What the gate still refuses is the approval. With the signed record gone
    // (a restore of an older row, an administrative write), the same question
    // is refused at attach — deleting the document buys no bypass either way.
    const laterDraft = await createExam(actor, [questionId], 'آزمون پیش از حذف تأیید');
    assert.equal(laterDraft.status, 201, JSON.stringify(laterDraft.body));
    await ctx.dataSource.query(
      `UPDATE questions SET payload = jsonb_set(payload, '{cmq,sourceEvidence,approval}', 'null'::jsonb) WHERE id = $1`,
      [questionId]
    );

    const refusedAttach = await createExam(actor, [questionId], 'آزمون بی‌تأیید');
    assert.equal(refusedAttach.status, 422, JSON.stringify(refusedAttach.body));
    assert.match(String(refusedAttach.body.error?.message || ''), /تأیید معلم را ندارد/);

    // And the draft that already holds it can not freeze a snapshot either.
    const refusedPublish = await publishExam(laterDraft.body.id, actor.token);
    assert.equal(refusedPublish.status, 422, JSON.stringify(refusedPublish.body));
    assert.match(String(refusedPublish.body.error?.message || ''), /تأیید معلم را ندارد/);
    const examRow = await ctx.dataSource.query('SELECT status, published_snapshot FROM exams WHERE id = $1', [
      laterDraft.body.id
    ]);
    assert.equal(examRow[0].status, 'draft');
    assert.equal(examRow[0].published_snapshot, null, 'no snapshot was written');
  });

  await t.test('a tombstoned CMQ question can not be resurrected as ordinary by its own backup', async () => {
    const actor = await teacher('تومب‌استون');
    const { questionId } = await importVerifiedQuestion(actor);
    const before = await registryRow(actor.workspaceId, questionId);
    assert.equal(before.classification, 'cmq');
    assert.equal(before.lifecycle, 'active');
    assert.ok(before.signature, 'the live row is signed');

    // A backup taken while the question existed...
    const exported = await helpers.api(ctx, 'GET', `/workspaces/${actor.workspaceId}/export`, undefined, actor.token);
    assert.equal(exported.status, 200, JSON.stringify(exported.body));
    const backup = JSON.parse(JSON.stringify(exported.body));
    // ...downgraded to the unsigned format a teacher may still hold...
    backup.version = 2;
    delete backup.manifest;
    const entry = backup.questions.find((row: any) => row.id === questionId);
    assert.ok(entry, 'the backup carries the question');
    // ...and edited: the CMQ marker is stripped from the file.
    delete entry.payload.cmq;

    // The question is hard-deleted, which is exactly what tombstones the
    // registry row; the id is then free, so the restore writes the question
    // back under the identity the file carries.
    await ctx.dataSource.query('DELETE FROM questions WHERE id = $1', [questionId]);
    const imported = await importInto(actor, backup);
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.imported.questions, 1, 'the question was written under its own id');

    // The tombstone outlives the question and is untouched: the restore may not
    // rewrite, delete or downgrade the record of what this question was.
    const afterRestore = await registryRow(actor.workspaceId, questionId);
    assert.equal(afterRestore.classification, 'cmq', 'the tombstone keeps the CMQ classification');
    assert.equal(afterRestore.lifecycle, 'tombstoned');
    assert.equal(afterRestore.signature, before.signature, 'the tombstone record is unchanged');

    // The restored copy sits in a draft but can not be published: with the
    // marker gone and the row tombstoned, nothing proves it ordinary.
    const draft = await createExam(actor, [questionId], 'آزمون بازیابی‌شده');
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    const refused = await publishExam(draft.body.id, actor.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /طبقه‌بندی/);

    // And the managed resolution can not launder it either: classifying a row
    // the registry holds as `cmq` is refused, tombstone or not.
    const classified = await helpers.api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions/classify-legacy`,
      { questionIds: [questionId] },
      actor.token
    );
    assert.equal(classified.status, 201, JSON.stringify(classified.body));
    assert.equal(classified.body.classified, 0, 'a tombstoned CMQ row is never classified ordinary');
    const afterClassify = await registryRow(actor.workspaceId, questionId);
    assert.equal(afterClassify.classification, 'cmq');
    assert.equal(afterClassify.lifecycle, 'tombstoned');
    assert.equal(afterClassify.signature, before.signature);
  });

  await t.test('the boot signing pass never gives an unsigned ordinary row authority', async () => {
    const actor = await teacher('ردیف بی‌امضا');
    // A question row nothing in the application wrote (the shape a hand-edited
    // restore or a direct statement leaves behind).
    const [question] = await ctx.dataSource.query(
      `INSERT INTO questions (workspace_id, type, payload, status)
       VALUES ($1, 'mcq', $2::jsonb, 'active') RETURNING id`,
      [
        actor.workspaceId,
        JSON.stringify({ type: 'mcq', text: 'سؤال بدون سابقه', options: ['الف', 'ب'], correct: 0, points: 1 })
      ]
    );
    const questionId = String(question.id);
    // An unsigned row claiming `ordinary`. No server path writes one: the
    // migration back-fill never writes `ordinary`, and `registerQuestion`
    // refuses to write a row it can not sign.
    await ctx.dataSource.query(
      `INSERT INTO cmq_question_registry
         (question_id, workspace_id, classification, classification_source, review_status)
       VALUES ($1, $2, 'ordinary', 'server_create', 'approved')`,
      [questionId, actor.workspaceId]
    );

    // Baseline: an unsigned row is not believed — the question is unclassified
    // and refused at publish.
    const draft = await createExam(actor, [questionId], 'آزمون ردیف بی‌امضا');
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    const refused = await publishExam(draft.body.id, actor.token);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(String(refused.body.error?.message || ''), /طبقه‌بندی/);

    // The pass main.ts runs at boot over every unsigned row.
    await signUnsignedRegistryRows(ctx.dataSource.manager);

    const row = await registryRow(actor.workspaceId, questionId);
    assert.equal(
      row.signature,
      null,
      'an unsigned row that claims ordinary is never signed into authority'
    );
    const refusedAgain = await publishExam(draft.body.id, actor.token);
    assert.equal(refusedAgain.status, 422, JSON.stringify(refusedAgain.body));
    assert.match(String(refusedAgain.body.error?.message || ''), /طبقه‌بندی/);
  });

  await t.test(
    'a crafted backup can not restore an exam as published with content the gate never approved',
    async () => {
      const actor = await teacher('بازیابی جعلی');
      const { questionId } = await importNeedsReviewQuestion(actor);

      // Make this the content the gate genuinely refuses: the evidence carries
      // no server-issued approval for it any more (a `needs_review` verdict
      // *with* a proven approval is publishable by design — the teacher's
      // recorded decision is the decision — so the approval is what is removed).
      const [stored] = await ctx.dataSource.query('SELECT payload FROM questions WHERE id = $1', [questionId]);
      const payload = {
        ...stored.payload,
        cmq: {
          ...stored.payload.cmq,
          sourceEvidence: { ...(stored.payload.cmq && stored.payload.cmq.sourceEvidence), approval: null }
        }
      };
      await ctx.dataSource.query('UPDATE questions SET payload = $2::jsonb WHERE id = $1', [
        questionId,
        JSON.stringify(payload)
      ]);

      // The honest path refuses this content outright: the exam routes read the
      // registry and the evidence in the same transaction, so the question can
      // not even be added to a draft. That refusal is exactly the gate the
      // crafted file skips.
      const refusedDraft = await createExam(actor, [questionId], 'آزمون ردشده');
      assert.equal(refusedDraft.status, 422, JSON.stringify(refusedDraft.body));
      const examId = randomUUID();
      const snapshot = {
        examId,
        title: 'آزمون بازسازی‌شده',
        description: '',
        type: 'graded',
        durationMinutes: 30,
        settings: {},
        gradingSettings: {},
        totalScore: Number(payload.points) || 1,
        publishedAt: new Date().toISOString(),
        questions: [
          {
            id: questionId,
            order: 0,
            type: payload.type,
            text: payload.text,
            points: Number(payload.points) || 1,
            options: payload.options,
            correct: payload.correct
          }
        ]
      };
      // An edited version-2 backup: no manifest, and an exam row that claims
      // the published state and carries the frozen content itself.
      const backup = {
        format: 'cmec-server-backup',
        version: 2,
        exams: [
          {
            id: examId,
            title: 'آزمون بازسازی‌شده',
            description: '',
            grade: '',
            subject: '',
            durationMinutes: 30,
            type: 'graded',
            settings: {},
            status: 'published',
            publishedAt: new Date().toISOString(),
            publishedSnapshot: snapshot,
            createdBy: actor.userId
          }
        ]
      };

      const imported = await importInto(actor, backup);
      assert.equal(imported.status, 201, JSON.stringify(imported.body));
      assert.equal(imported.body.imported.exams, 1, 'the crafted exam row was written');

      // THE INVARIANT: the file's own claim of a published state must never be
      // served. Publishing is a server decision made through the publish route
      // and its validation; a restore is not one. The layer that closes it is
      // the restore itself — the row is written as a draft with no frozen
      // snapshot — and the observable result is the same either way: no student
      // is ever seated in an exam whose questions the gate never approved.
      const [storedExam] = await ctx.dataSource.query(
        'SELECT status, published_snapshot, published_at FROM exams WHERE id = $1',
        [examId]
      );
      assert.equal(storedExam.status, 'draft', 'a restore never carries the file\u2019s publication state');
      assert.equal(storedExam.published_snapshot, null, 'the file\u2019s frozen content is not stored as a published snapshot');
      assert.equal(storedExam.published_at, null, 'the file\u2019s publication moment is not carried over');
      const restored = await helpers.api(ctx, 'GET', `/exams/${examId}`, undefined, actor.token);
      const restoredStatus = restored.body?.status;

      const classroom = await helpers.api(
        ctx,
        'POST',
        `/workspaces/${actor.workspaceId}/classes`,
        { name: 'کلاس بازیابی' },
        actor.token
      );
      assert.equal(classroom.status, 201, JSON.stringify(classroom.body));
      const nationalCode = helpers.uniqueNationalCode();
      const studentPassword = 'Student123';
      const student = await helpers.api(
        ctx,
        'POST',
        `/workspaces/${actor.workspaceId}/students`,
        { fullName: 'دانش‌آموز بازیابی', classId: classroom.body.id, nationalCode, password: studentPassword },
        actor.token
      );
      assert.equal(student.status, 201, JSON.stringify(student.body));
      const studentLogin = await helpers.api(ctx, 'POST', '/auth/student/login', { nationalCode, password: studentPassword });
      assert.equal(studentLogin.status, 201, JSON.stringify(studentLogin.body));

      const assignment = await helpers.api(
        ctx,
        'POST',
        `/workspaces/${actor.workspaceId}/assignments`,
        { examId, classId: classroom.body.id },
        actor.token
      );
      const started =
        assignment.status === 201
          ? await helpers.api(
              ctx,
              'POST',
              `/student/assignments/${assignment.body.id}/start`,
              {},
              studentLogin.body.accessToken
            )
          : null;
      const attemptRows = await ctx.dataSource.query(
        'SELECT count(*)::int AS n FROM exam_attempts WHERE exam_id = $1',
        [examId]
      );
      assert.equal(
        attemptRows[0].n,
        0,
        `no student may ever sit an exam whose questions never passed the publish gate ` +
          `(restored exam status: ${restoredStatus}, assignment: ${assignment.status}, start: ${started?.status})`
      );
      assert.ok(
        assignment.status >= 400 || (!!started && started.status >= 400),
        `the restored exam must not be servable (restored exam status: ${restoredStatus}, ` +
          `assignment: ${assignment.status}, start: ${started?.status})`
      );
    }
  );
});
