import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { verifyRegistrySignature } from '../modules/questions/cmq-question-registry';

/**
 * Workspace restore end-to-end scenarios against real PostgreSQL.
 *
 * One source workspace is built entirely through the public API — two classes
 * that share a name but nothing else, three students with their memberships, a
 * CMQ question grounded in a source document, an ordinary question, a published
 * exam, an assignment, a student attempt with two answers, and the grading and
 * published result that follow it. Its signed (format 3) backup is then
 * restored into several fresh workspaces, and every scenario asserts on what
 * the database actually stores:
 *
 *   1. restoring the same backup twice writes nothing twice (idempotence);
 *   2. a re-export of a restored workspace restores into a fresh workspace;
 *   3. the chain A → B → C preserves every entity of every kind;
 *   4. two same-named classes are told apart by their own source ids, never by
 *      their name;
 *   5. every membership lands on the class derived from its own source class;
 *   6. ids the destination already owns are skipped, never overwritten;
 *   7. an unrelated row occupying the *derived* id stops the restore instead of
 *      being silently starved (this asserts the fixed behaviour — see the
 *      comment inside that test for what the code did before);
 *   8. every reference follows its row to the re-keyed id;
 *   9. student answers and snapshot content survive re-keying;
 *  10. the source workspace is untouched by every restore;
 *  11. a re-keyed question arrives unapproved and needing review;
 *  12. a failure in the middle of a restore rolls everything back.
 *
 * The id a restore mints for a colliding row is deterministic —
 * `cmec-restore:<destination workspace>:<source id>` — so the tests compute the
 * same id themselves (`derivedId` below mirrors the controller) and can prove
 * exactly which source row a restored row came from.
 */

process.env.NATIONAL_CODE_HMAC_KEY =
  process.env.NATIONAL_CODE_HMAC_KEY || 'cmq-restore-scenarios-national-code-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'cmq-restore-scenarios-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_restore_scenarios_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

const PACKAGE_HASH = 'd'.repeat(64);

/** The CMQ draft this suite imports through the real review → approval flow. */
function cmqQuestion() {
  return {
    type: 'mcq',
    text: 'سرعت یک جسم در حال سقوط آزاد برابر است با',
    grade: 'ششم',
    subject: 'علوم',
    chapter: 'فصل دوم',
    topic: 'حرکت',
    difficulty: 'آسان',
    points: 2,
    // Real words, not symbols: the matcher grounds each option on its content
    // words, so a symbolic option can never be matched against the document.
    options: ['شتاب گرانش ضربدر زمان', 'شتاب گرانش تقسیم بر زمان', 'زمان تقسیم بر شتاب گرانش'],
    correct: 0,
    cmq: {
      packageHash: PACKAGE_HASH,
      sourceFile: 'scenarios-source.pdf',
      questionId: 'q-1',
      originalType: 'single_choice',
      page: 2,
      // The extractor's own record of how the content was read: the evidence
      // builder refuses to settle a draft without it, exactly as the real
      // import screen always sends it.
      extraction: { provider: 'gemini', model: 'gemini-2.0', promptVersion: '3' },
      provenance: 'explicit',
      confidence: { overall: 0.9, text: 0.95, options: 0.92, answer: 0.9, score: 0.88 }
    }
  };
}

const clone = (value: unknown) => JSON.parse(JSON.stringify(value));

/**
 * The id the restore derives for a row whose source id is taken: a mirror of
 * `restoredId` in the data controller, kept here so the tests can name the
 * exact row a restore will write before it writes it.
 */
function derivedId(workspaceId: string, sourceId: string): string {
  const hex = createHash('sha256')
    .update(`cmec-restore:${workspaceId}:${sourceId}`)
    .digest('hex')
    .slice(0, 32)
    .split('');
  hex[12] = '8';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/** Re-exports every id of a backup under fresh ones, keeping references intact. */
function reIdBackup(backup: any) {
  const file = clone(backup);
  file.version = 2;
  delete file.manifest;
  const map = new Map<string, string>();
  const fresh = (id: unknown) => {
    const key = String(id ?? '');
    if (!map.has(key)) map.set(key, randomUUID());
    return map.get(key)!;
  };
  for (const row of file.classes || []) row.id = fresh(row.id);
  for (const row of file.questions || []) row.id = fresh(row.id);
  for (const row of file.exams || []) row.id = fresh(row.id);
  for (const row of file.assignments || []) {
    row.id = fresh(row.id);
    if (row.examId) row.examId = fresh(row.examId);
    if (row.classId) row.classId = fresh(row.classId);
    if (row.studentId) row.studentId = fresh(row.studentId);
  }
  for (const row of file.attempts || []) {
    row.id = fresh(row.id);
    if (row.examId) row.examId = fresh(row.examId);
    if (row.assignmentId) row.assignmentId = fresh(row.assignmentId);
    for (const question of row.snapshot?.questions || []) question.id = fresh(question.id);
  }
  for (const row of file.grading || []) {
    row.id = fresh(row.id);
    if (row.attemptId) row.attemptId = fresh(row.attemptId);
  }
  for (const row of file.results || []) {
    row.id = fresh(row.id);
    if (row.examId) row.examId = fresh(row.examId);
    if (row.attemptId) row.attemptId = fresh(row.attemptId);
  }
  for (const row of file.answers || []) {
    row.attemptId = fresh(row.attemptId);
    row.questionId = fresh(row.questionId);
  }
  for (const row of file.students || []) {
    if (row.classId) row.classId = fresh(row.classId);
  }
  for (const row of file.enrollments || []) {
    if (row.classId) row.classId = fresh(row.classId);
  }
  return { file, map };
}

test('workspace restore scenarios: idempotence, chaining, collisions and rollback', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    throw new Error(`cannot create the restore-scenarios test database (${error?.code || error?.message})`);
  }

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  const api = helpers.api;

  async function teacher(label: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('restorescenarios');
    const password = 'Secret12345';
    const registered = await api(ctx, 'POST', '/auth/teacher/register', {
      name: label,
      email,
      password,
      workspaceName: label + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string,
      userId: registered.body.user.id as string
    };
  }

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

  /** Row counts of one workspace, for the idempotence and isolation assertions. */
  async function workspaceCounts(workspaceId: string) {
    const count = async (sql: string) =>
      Number((await ctx.dataSource.query(sql, [workspaceId]))[0]?.n ?? -1);
    return {
      classes: await count('SELECT count(*)::int AS n FROM classes WHERE workspace_id = $1'),
      enrollments: await count('SELECT count(*)::int AS n FROM student_enrollments WHERE workspace_id = $1'),
      questions: await count('SELECT count(*)::int AS n FROM questions WHERE workspace_id = $1'),
      registry: await count('SELECT count(*)::int AS n FROM cmq_question_registry WHERE workspace_id = $1'),
      exams: await count('SELECT count(*)::int AS n FROM exams WHERE workspace_id = $1'),
      assignments: await count('SELECT count(*)::int AS n FROM exam_assignments WHERE workspace_id = $1'),
      attempts: await count('SELECT count(*)::int AS n FROM exam_attempts WHERE workspace_id = $1'),
      answers: await count(
        'SELECT count(*)::int AS n FROM exam_answers WHERE attempt_id IN (SELECT id FROM exam_attempts WHERE workspace_id = $1)'
      ),
      grading: await count(
        'SELECT count(*)::int AS n FROM grading_records WHERE attempt_id IN (SELECT id FROM exam_attempts WHERE workspace_id = $1)'
      ),
      results: await count(
        'SELECT count(*)::int AS n FROM published_results WHERE attempt_id IN (SELECT id FROM exam_attempts WHERE workspace_id = $1)'
      )
    };
  }

  /**
   * Imports one CMQ question through the real review → approval → import flow,
   * so the fixture carries the source evidence and the approval signature a
   * genuine CMQ question has. The document the evidence names is written
   * directly: this suite is about the restore, not the upload path.
   */
  async function importCmq(actor: { token: string; workspaceId: string; userId: string }, question: any) {
    const [document] = await ctx.dataSource.query(
      `INSERT INTO cmq_source_documents
         (workspace_id, uploaded_by, file_name, file_hash, byte_size, page_count, extraction_status, pages)
       VALUES ($1, $2, 'scenarios-source.pdf', $3, 2048, 6, 'complete', $4::jsonb)
       RETURNING id`,
      [
        actor.workspaceId,
        actor.userId,
        randomBytes(32).toString('hex'),
        JSON.stringify(
          Array.from({ length: 6 }, (_, index) => ({
            page: index + 1,
            text:
              index + 1 === Number(question.cmq.page)
                ? [
                    question.text,
                    ...(question.options || []),
                    question.explanation,
                    question.numericAnswer == null ? null : String(question.numericAnswer)
                  ]
                    .filter((part) => typeof part === 'string' && part.trim())
                    .join(' ')
                : ''
          }))
        )
      ]
    );
    const opened = await api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews`,
      // The review's `sourceFile` is what the question's own `cmq.sourceFile`
      // has to name, so it is the document's file name — the review screen
      // sends the same pair.
      { sourceDocumentId: document.id, sourceFile: question.cmq.sourceFile, autoGradeOnly: false },
      actor.token
    );
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const approved = await api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/cmq-reviews/${opened.body.review.id}/approvals`,
      { draftKey: 'q-1', question, position: 0 },
      actor.token
    );
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const imported = await api(
      ctx,
      'POST',
      `/workspaces/${actor.workspaceId}/questions/import`,
      { reviewId: opened.body.review.id, questions: [{ draftKey: 'q-1', question }] },
      actor.token
    );
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    return { questionId: imported.body.questions[0].id as string, documentId: document.id as string };
  }

  const importInto = (actor: { token: string; workspaceId: string }, backup: any) =>
    api(ctx, 'POST', `/workspaces/${actor.workspaceId}/import`, { confirm: true, backup }, actor.token);

  const exportOf = (actor: { token: string; workspaceId: string }) =>
    api(ctx, 'GET', `/workspaces/${actor.workspaceId}/export`, undefined, actor.token);

  // ------------------------------------------------------------- the fixture

  // The source workspace: two classes with the SAME NAME but different grades
  // and subjects (so name alone can never prove a mapping), a third class,
  // three students with memberships in them, a grounded CMQ question plus an
  // ordinary one, a published exam, an assignment, an attempt with two answers,
  // and the grading and published result that follow it.
  const owner = await teacher('Scenario Owner');
  const createClass = async (body: Record<string, string>) => {
    const created = await api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/classes`,
      body,
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body as { id: string; name: string; grade: string; subject: string };
  };
  const SHARED_NAME = 'کلاس هم‌نام';
  const classLow = await createClass({ name: SHARED_NAME, grade: 'پنجم', subject: 'ریاضی' });
  const classHigh = await createClass({ name: SHARED_NAME, grade: 'ششم', subject: 'علوم' });
  const classThird = await createClass({ name: 'کلاس سوم', grade: 'چهارم', subject: 'فارسی' });

  const studentPassword = 'Student123';
  const students: { id: string; nationalCode: string }[] = [];
  for (const [label, classId] of [
    ['Scenario Student 1', classLow.id],
    ['Scenario Student 2', classHigh.id],
    ['Scenario Student 3', classHigh.id]
  ] as const) {
    const nationalCode = helpers.uniqueNationalCode();
    const created = await api(
      ctx,
      'POST',
      `/workspaces/${owner.workspaceId}/students`,
      { fullName: label, classId, nationalCode, password: studentPassword },
      owner.token
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    students.push({ id: created.body.id as string, nationalCode });
  }
  const [studentOne] = students;

  const { questionId: sourceCmqId, documentId: sourceDocumentId } = await importCmq(owner, cmqQuestion());
  const ordinaryCreated = await api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/questions`,
    { type: 'mcq', text: '۲ + ۲ = ?', options: ['۳', '۴'], correct: 1, points: 1 },
    owner.token
  );
  assert.equal(ordinaryCreated.status, 201, JSON.stringify(ordinaryCreated.body));
  const sourceOrdinaryId = ordinaryCreated.body.id as string;

  const exam = await api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/exams`,
    {
      title: 'آزمون سناریوها',
      durationMinutes: 30,
      // A publishable exam totals exactly 20 points in whole quarters.
      questions: [
        { questionId: sourceCmqId, points: 12 },
        { questionId: sourceOrdinaryId, points: 8 }
      ]
    },
    owner.token
  );
  assert.equal(exam.status, 201, JSON.stringify(exam.body));
  assert.equal((await api(ctx, 'POST', `/exams/${exam.body.id}/publish`, {}, owner.token)).status, 201);
  const assignment = await api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/assignments`,
    { examId: exam.body.id, classId: classLow.id },
    owner.token
  );
  assert.equal(assignment.status, 201, JSON.stringify(assignment.body));

  const studentLogin = await api(
    ctx,
    'POST',
    '/auth/student/login',
    { nationalCode: studentOne.nationalCode, password: studentPassword }
  );
  assert.equal(studentLogin.status, 201, JSON.stringify(studentLogin.body));
  const studentToken = studentLogin.body.accessToken as string;
  const started = await api(ctx, 'POST', `/student/assignments/${assignment.body.id}/start`, {}, studentToken);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const attemptId = started.body.attempt.id as string;
  const answeredCmq = await api(
    ctx,
    'PUT',
    `/student/attempts/${attemptId}/answers/${sourceCmqId}`,
    { answer: 0 },
    studentToken
  );
  assert.equal(answeredCmq.status, 200, JSON.stringify(answeredCmq.body));
  const answeredOrdinary = await api(
    ctx,
    'PUT',
    `/student/attempts/${attemptId}/answers/${sourceOrdinaryId}`,
    { answer: 1 },
    studentToken
  );
  assert.equal(answeredOrdinary.status, 200, JSON.stringify(answeredOrdinary.body));
  const submitted = await api(ctx, 'POST', `/student/attempts/${attemptId}/submit`, {}, studentToken);
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  assert.equal((await api(ctx, 'POST', `/submissions/${attemptId}/finalize`, {}, owner.token)).status, 201);
  assert.equal((await api(ctx, 'POST', `/submissions/${attemptId}/release`, {}, owner.token)).status, 201);

  const exported = await exportOf(owner);
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  const backup = exported.body;
  assert.equal(backup.version, 3, 'a signed export uses format version 3');
  assert.ok(backup.manifest, 'the export carries a signed manifest');

  // The shape every later restore has to reproduce, read from the signed file.
  const sourceClassRows: any[] = backup.classes;
  const sourceEnrollments: any[] = backup.enrollments;
  const sourceCmqRow = backup.questions.find((row: any) => row.id === sourceCmqId);
  const sourceCmqPayload = clone(sourceCmqRow.payload);
  const sourceRegistry = await registryRow(owner.workspaceId, sourceCmqId);
  assert.ok(sourceRegistry, 'the source question has a registry record');
  assert.equal(sourceRegistry.classification, 'cmq');

  // The source state every later assertion compares against.
  const sourceBefore = {
    counts: await workspaceCounts(owner.workspaceId),
    attempt: (
      await ctx.dataSource.query('SELECT status, snapshot FROM exam_attempts WHERE id = $1', [attemptId])
    )[0],
    answers: await ctx.dataSource.query(
      'SELECT question_id, answer FROM exam_answers WHERE attempt_id = $1 ORDER BY question_id',
      [attemptId]
    ),
    registrySignature: sourceRegistry.signature,
    cmqPayload: sourceCmqPayload
  };
  assert.equal(sourceBefore.answers.length, 2, 'the fixture attempt holds two answers');

  // ------------------------------------------------- the restore targets

  const receiver1 = await teacher('Scenario Receiver 1');
  const first = await importInto(receiver1, backup);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.imported.manifestVerified, true, 'the signed manifest verified before the write');

  const rowsIn = async (sql: string, params: unknown[] = []) => ctx.dataSource.query(sql, params);
  const restoredQuestionIds = async (workspaceId: string) =>
    (await rowsIn('SELECT id FROM questions WHERE workspace_id = $1 ORDER BY id', [workspaceId])).map(
      (row: any) => row.id as string
    );
  const restoredClassIdOf = async (workspaceId: string, sourceClassId: string) => {
    const rows = await rowsIn('SELECT id FROM classes WHERE workspace_id = $1', [workspaceId]);
    const expected = derivedId(workspaceId, sourceClassId);
    return rows.some((row: any) => row.id === expected) ? expected : null;
  };

  const targetQuestionIds = await restoredQuestionIds(receiver1.workspaceId);
  assert.equal(targetQuestionIds.length, backup.questions.length, 'every question arrived under a fresh id');
  // The CMQ question is found by its package hash, which survives the restore
  // inside the provenance block; the other question is the remaining one.
  const cmqTargetId = (
    await rowsIn(
      `SELECT id FROM questions
        WHERE workspace_id = $1 AND payload->'cmq'->>'packageHash' = $2`,
      [receiver1.workspaceId, PACKAGE_HASH]
    )
  )[0].id as string;
  assert.ok(cmqTargetId, 'the restored CMQ question is found');
  const targetOrdinaryId = targetQuestionIds.find((id: string) => id !== cmqTargetId)!;
  const [targetExam] = await rowsIn('SELECT id, status, published_snapshot FROM exams WHERE workspace_id = $1', [
    receiver1.workspaceId
  ]);
  const [targetAssignment] = await rowsIn(
    'SELECT id, exam_id, class_id FROM exam_assignments WHERE workspace_id = $1',
    [receiver1.workspaceId]
  );
  const [targetAttempt] = await rowsIn(
    'SELECT id, assignment_id, exam_id, snapshot, status FROM exam_attempts WHERE workspace_id = $1',
    [receiver1.workspaceId]
  );
  const targetCounts = await workspaceCounts(receiver1.workspaceId);

  await t.test('1. restoring the same backup into the same workspace twice writes nothing twice', async () => {
    assert.equal(targetCounts.questions, backup.questions.length);
    assert.equal(targetCounts.classes, backup.classes.length);
    assert.equal(targetCounts.exams, backup.exams.length);

    const again = await importInto(receiver1, backup);
    assert.equal(again.status, 201, JSON.stringify(again.body));
    // Every counter reports what was really written: nothing.
    for (const key of [
      'classes',
      'students',
      'enrollments',
      'questions',
      'games',
      'exams',
      'assignments',
      'attempts',
      'answers',
      'grading',
      'results'
    ] as const) {
      assert.equal(again.body.imported[key], 0, `the second restore wrote no ${key}`);
    }

    const after = await workspaceCounts(receiver1.workspaceId);
    assert.deepEqual(after, targetCounts, 'no table gained a row from the repeated restore');
    const questionIds = await restoredQuestionIds(receiver1.workspaceId);
    assert.deepEqual(questionIds, targetQuestionIds, 'the rows keep the ids the first restore wrote');
    const classIds = (
      await rowsIn('SELECT id FROM classes WHERE workspace_id = $1 ORDER BY id', [receiver1.workspaceId])
    ).map((row: any) => row.id);
    assert.deepEqual(
      classIds,
      sourceClassRows.map((row: any) => derivedId(receiver1.workspaceId, row.id)).sort(),
      'each class still sits on the id derived from its own source id'
    );
  });

  await t.test('2. a re-export of the restored workspace restores into a fresh workspace', async () => {
    const secondExport = await exportOf(receiver1);
    assert.equal(secondExport.status, 200, JSON.stringify(secondExport.body));
    const reBackup = secondExport.body;
    assert.equal(reBackup.version, 3, 'the restored workspace exports a signed file too');

    const fresh = await teacher('Scenario Re-export');
    const restored = await importInto(fresh, reBackup);
    assert.equal(restored.status, 201, JSON.stringify(restored.body));
    assert.equal(restored.body.imported.manifestVerified, true);

    const counts = await workspaceCounts(fresh.workspaceId);
    assert.deepEqual(counts, targetCounts, 'the re-exported workspace restores in full');

    const ids = await restoredQuestionIds(fresh.workspaceId);
    assert.equal(ids.length, targetQuestionIds.length);
    for (const id of ids) {
      assert.ok(!targetQuestionIds.includes(id), 'the fresh workspace took new ids, not the previous hop’s');
    }
    const texts = (
      await rowsIn('SELECT payload->>\'text\' AS text FROM questions WHERE workspace_id = $1 ORDER BY id', [
        fresh.workspaceId
      ])
    ).map((row: any) => row.text);
    const expectedTexts = backup.questions.map((row: any) => row.payload.text).sort();
    assert.deepEqual(texts.sort(), expectedTexts, 'the question content is the same data one hop later');
  });

  await t.test('3. the chain A → B → C preserves every entity of every kind', async () => {
    const hopOne = await teacher('Scenario Chain B');
    const first = await importInto(hopOne, backup);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const midCounts = await workspaceCounts(hopOne.workspaceId);

    const midExport = await exportOf(hopOne);
    assert.equal(midExport.status, 200, JSON.stringify(midExport.body));
    const hopTwo = await teacher('Scenario Chain C');
    const second = await importInto(hopTwo, midExport.body);
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const endCounts = await workspaceCounts(hopTwo.workspaceId);

    const expected = await workspaceCounts(owner.workspaceId);
    // Students are global persons: their rows are not duplicated, their
    // memberships are — the counts already reflect that on both sides. Every
    // kind must arrive exactly once per hop, including one registry record per
    // question.
    assert.deepEqual(midCounts, expected, 'the first hop preserves every count');
    assert.deepEqual(endCounts, expected, 'the second hop preserves every count too');

    const midTexts = (
      await rowsIn('SELECT payload->>\'text\' AS text FROM questions WHERE workspace_id = $1', [
        hopOne.workspaceId
      ])
    ).map((row: any) => row.text);
    const endTexts = (
      await rowsIn('SELECT payload->>\'text\' AS text FROM questions WHERE workspace_id = $1', [
        hopTwo.workspaceId
      ])
    ).map((row: any) => row.text);
    const classShape = (workspaceId: string) =>
      rowsIn('SELECT name, grade, subject FROM classes WHERE workspace_id = $1 ORDER BY id', [workspaceId]);
    assert.deepEqual(
      (await classShape(hopTwo.workspaceId)).map((row: any) => [row.name, row.grade, row.subject]).sort(),
      sourceClassRows.map((row: any) => [row.name, row.grade, row.subject]).sort(),
      'the classes survive both hops with their attributes'
    );
    assert.deepEqual(endTexts.sort(), midTexts.sort(), 'the question texts survive both hops');

    const [endAttempt] = await rowsIn('SELECT id, snapshot FROM exam_attempts WHERE workspace_id = $1', [
      hopTwo.workspaceId
    ]);
    assert.ok(endAttempt, 'the attempt reached the last hop');
    const endAnswers = await rowsIn('SELECT answer FROM exam_answers WHERE attempt_id = $1', [endAttempt.id]);
    assert.equal(endAnswers.length, sourceBefore.answers.length, 'the answers survive both hops');
    const [endGrading] = await rowsIn(
      'SELECT total FROM grading_records WHERE attempt_id = $1',
      [endAttempt.id]
    );
    const [sourceGrading] = await rowsIn('SELECT total FROM grading_records WHERE attempt_id = $1', [attemptId]);
    assert.equal(endGrading.total, sourceGrading.total, 'the score survives both hops unchanged');
    const endResults = await rowsIn(
      'SELECT count(*)::int AS n FROM published_results WHERE attempt_id = $1',
      [endAttempt.id]
    );
    assert.equal(endResults[0].n, 1, 'the published result survives both hops');
  });

  await t.test('4. two same-named classes are told apart by their own source ids', async () => {
    const receiver = await teacher('Scenario Same-name');
    const restored = await importInto(receiver, backup);
    assert.equal(restored.status, 201, JSON.stringify(restored.body));

    const classes = await rowsIn(
      'SELECT id, name, grade, subject FROM classes WHERE workspace_id = $1',
      [receiver.workspaceId]
    );
    assert.equal(classes.length, sourceClassRows.length);
    const sameNamed = classes.filter((row: any) => row.name === SHARED_NAME);
    assert.equal(sameNamed.length, 2, 'both same-named classes arrived');
    for (const row of sameNamed) {
      assert.notEqual(row.id, classLow.id, 'no restored class kept a source id');
      assert.notEqual(row.id, classHigh.id, 'no restored class kept a source id');
    }

    // The mapping is proven by the derived id of each class's OWN source row,
    // and then by the content only that source row has.
    const lowTargetId = await restoredClassIdOf(receiver.workspaceId, classLow.id);
    const highTargetId = await restoredClassIdOf(receiver.workspaceId, classHigh.id);
    assert.ok(lowTargetId && highTargetId, 'both source classes were re-keyed to their derived ids');
    assert.notEqual(lowTargetId, highTargetId, 'the two same-named classes did not collapse into one');
    const lowTarget = classes.find((row: any) => row.id === lowTargetId);
    const highTarget = classes.find((row: any) => row.id === highTargetId);
    assert.equal(lowTarget.grade, classLow.grade, 'the re-keyed row of class 1 keeps class 1’s grade');
    assert.equal(lowTarget.subject, classLow.subject, '…and class 1’s subject');
    assert.equal(highTarget.grade, classHigh.grade, 'the re-keyed row of class 2 keeps class 2’s grade');
    assert.equal(highTarget.subject, classHigh.subject, '…and class 2’s subject');

    // The memberships prove the same mapping from the other side: each student
    // lands on the class re-keyed from their own source class, never on the
    // class that merely shares its name.
    const memberships = await rowsIn(
      'SELECT student_id, class_id FROM student_enrollments WHERE workspace_id = $1',
      [receiver.workspaceId]
    );
    const byStudent = new Map(memberships.map((row: any) => [row.student_id, row.class_id]));
    assert.equal(byStudent.get(studentOne.id), lowTargetId, 'student 1 sits in the class of THEIR source id');
    assert.equal(byStudent.get(students[1].id), highTargetId, 'student 2 sits in the class of THEIR source id');
    assert.equal(byStudent.get(students[2].id), highTargetId, 'student 3 sits in the class of THEIR source id');

    // The assignment was aimed at the low class and still is — at its new id.
    const [restoredAssignment] = await rowsIn(
      'SELECT class_id FROM exam_assignments WHERE workspace_id = $1',
      [receiver.workspaceId]
    );
    assert.equal(restoredAssignment.class_id, lowTargetId, 'the assignment follows its own source class id');
  });

  await t.test('5. every membership lands on the class derived from its own source class', async () => {
    const receiver = await teacher('Scenario Memberships');
    const restored = await importInto(receiver, backup);
    assert.equal(restored.status, 201, JSON.stringify(restored.body));

    const memberships = await rowsIn(
      'SELECT id, student_id, class_id, local_code, status FROM student_enrollments WHERE workspace_id = $1',
      [receiver.workspaceId]
    );
    assert.equal(memberships.length, sourceEnrollments.length, 'one membership per source membership');
    const byStudent = new Map<string, any>(
      memberships.map((row: any) => [row.student_id, row] as [string, any])
    );
    const sourceClassIds = new Set(sourceClassRows.map((row: any) => row.id));
    for (const source of sourceEnrollments) {
      const restoredRow = byStudent.get(source.studentId);
      assert.ok(restoredRow, `the membership of student ${source.studentId} arrived`);
      const expected = derivedId(receiver.workspaceId, source.classId);
      assert.equal(
        restoredRow.class_id,
        expected,
        'the membership points at the class re-keyed from its own source class id'
      );
      assert.equal(
        sourceClassIds.has(restoredRow.class_id),
        false,
        'no membership points at a source workspace class id'
      );
      assert.equal(restoredRow.local_code, source.localCode, 'the workspace-local code is kept');
      assert.equal(restoredRow.status, source.status, 'the membership status is kept');
    }
    // And no membership of this workspace points at a class of another one.
    const strays = await rowsIn(
      `SELECT count(*)::int AS n FROM student_enrollments e
         JOIN classes c ON c.id = e.class_id
        WHERE e.workspace_id = $1 AND c.workspace_id <> $1`,
      [receiver.workspaceId]
    );
    assert.equal(strays[0].n, 0, 'every membership names a class of its own workspace');
  });

  await t.test('6. ids the destination already owns are skipped, never overwritten', async () => {
    // A restore matches rows by their server-wide UUID: an id the destination
    // workspace already holds is its own row and is left alone (that is what
    // makes re-importing a backup into the same workspace idempotent). To meet
    // that path with a *foreign* backup, the file's ids are rewritten to fresh
    // UUIDs and the destination is pre-filled with rows that use exactly those
    // ids — a primary-key collision with the live source rows is impossible,
    // because a UUID primary key is unique across the whole server.
    const { file, map } = reIdBackup(backup);

    const receiver = await teacher('Scenario Collisions');
    const workspaceId = receiver.workspaceId;
    const pre = async (sql: string, params: unknown[]) => ctx.dataSource.query(sql, params);
    const preCreated = {
      classes: [] as string[],
      questions: [] as string[],
      exams: [] as string[],
      assignments: [] as string[],
      attempts: [] as string[],
      grading: [] as string[],
      results: [] as string[]
    };
    for (const row of file.classes) {
      await pre(
        `INSERT INTO classes (id, workspace_id, name, subject, grade, status)
         VALUES ($1, $2, 'کلاس از پیش موجود', 'پیش‌فرض', 'اول', 'active')`,
        [row.id, workspaceId]
      );
      preCreated.classes.push(row.id);
    }
    for (const row of file.questions) {
      await pre(
        `INSERT INTO questions (id, workspace_id, type, payload, status)
         VALUES ($1, $2, 'mcq', $3::jsonb, 'active')`,
        [row.id, workspaceId, JSON.stringify({ text: 'پیش‌موجود', options: ['الف'], correct: 0 })]
      );
      preCreated.questions.push(row.id);
    }
    for (const row of file.exams) {
      await pre(
        `INSERT INTO exams (id, workspace_id, title, status, duration_minutes)
         VALUES ($1, $2, 'آزمون از پیش موجود', 'draft', 10)`,
        [row.id, workspaceId]
      );
      preCreated.exams.push(row.id);
    }
    for (const row of file.assignments) {
      await pre(
        `INSERT INTO exam_assignments (id, workspace_id, exam_id, class_id, type, active)
         VALUES ($1, $2, $3, $4, 'graded', true)`,
        [row.id, workspaceId, row.examId, row.classId]
      );
      preCreated.assignments.push(row.id);
    }
    for (const row of file.attempts) {
      // The snapshot deliberately names a question the file does not carry, so
      // the file's answers cannot be attached to the pre-existing attempt.
      await pre(
        `INSERT INTO exam_attempts (id, workspace_id, assignment_id, exam_id, student_id, status,
                                    started_at, last_seen_at, snapshot)
         VALUES ($1, $2, $3, $4, $5, 'graded', now(), now(), $6::jsonb)`,
        [
          row.id,
          workspaceId,
          row.assignmentId,
          row.examId,
          studentOne.id,
          JSON.stringify({ questions: [{ id: randomUUID(), text: 'پیش‌موجود' }] })
        ]
      );
      preCreated.attempts.push(row.id);
    }
    for (const row of file.grading) {
      await pre(
        `INSERT INTO grading_records (id, attempt_id, workspace_id, auto_score, total, max_score, status)
         VALUES ($1, $2, $3, 5, 5, 5, 'finalized')`,
        [row.id, row.attemptId, workspaceId]
      );
      preCreated.grading.push(row.id);
    }
    for (const row of file.results) {
      await pre(
        `INSERT INTO published_results (id, attempt_id, workspace_id, exam_id, student_id, released_at, payload)
         VALUES ($1, $2, $3, $4, $5, now(), $6::jsonb)`,
        [row.id, row.attemptId, workspaceId, row.examId, studentOne.id, JSON.stringify({ score: 5 })]
      );
      preCreated.results.push(row.id);
    }

    const before = await workspaceCounts(workspaceId);
    const restored = await importInto(receiver, file);
    assert.equal(restored.status, 201, JSON.stringify(restored.body));

    const after = await workspaceCounts(workspaceId);
    // The memberships legitimately arrive (the students are new to this
    // workspace); every kind that collided must not have grown a row.
    for (const key of [
      'classes',
      'questions',
      'registry',
      'exams',
      'assignments',
      'attempts',
      'grading',
      'results'
    ] as const) {
      assert.equal(after[key], before[key], `no row was added to ${key} by the restore`);
    }
    assert.equal(after.enrollments, sourceEnrollments.length, 'the memberships still arrive');
    assert.equal(restored.body.imported.questions, 0, 'the colliding questions were skipped, reported as written');
    // The answers are keyed by (attempt, question), and both of those ids are
    // rows the destination owns here — so the sheets are restored onto the
    // pre-existing attempt rather than dropped with the rows they collided with.
    assert.equal(after.answers, sourceBefore.answers.length, 'the answers follow their own attempt and question');
    const answers = await rowsIn(
      'SELECT attempt_id, question_id, answer FROM exam_answers WHERE attempt_id = ANY($1::uuid[]) ORDER BY question_id',
      [preCreated.attempts]
    );
    assert.equal(answers.length, sourceBefore.answers.length);
    for (const row of answers) {
      assert.ok(preCreated.attempts.includes(row.attempt_id), 'the answer sits on the pre-existing attempt');
      assert.ok(
        preCreated.questions.includes(row.question_id),
        'the answer names the question id the file carries'
      );
    }
    assert.deepEqual(
      answers.map((row: any) => row.answer).sort((a: any, b: any) => a - b),
      sourceBefore.answers.map((row: any) => row.answer).sort((a: any, b: any) => a - b),
      'the answer values are preserved'
    );

    // The pre-existing content is exactly what it was: nothing overwritten.
    const classes = await rowsIn('SELECT id, name, grade FROM classes WHERE workspace_id = $1', [workspaceId]);
    for (const id of preCreated.classes) {
      const row = classes.find((entry: any) => entry.id === id);
      assert.equal(row.name, 'کلاس از پیش موجود', 'the pre-existing class is untouched');
    }
    const questions = await rowsIn('SELECT id, payload FROM questions WHERE workspace_id = $1', [workspaceId]);
    for (const id of preCreated.questions) {
      const row = questions.find((entry: any) => entry.id === id);
      assert.equal(row.payload.text, 'پیش‌موجود', 'the pre-existing question is untouched');
    }
    const exams = await rowsIn('SELECT id, title FROM exams WHERE workspace_id = $1', [workspaceId]);
    for (const id of preCreated.exams) {
      const row = exams.find((entry: any) => entry.id === id);
      assert.equal(row.title, 'آزمون از پیش موجود', 'the pre-existing exam is untouched');
    }
    const grading = await rowsIn('SELECT id, total FROM grading_records WHERE workspace_id = $1', [workspaceId]);
    for (const id of preCreated.grading) {
      const row = grading.find((entry: any) => entry.id === id);
      assert.equal(Number(row.total), 5, 'the pre-existing grading record is untouched');
    }
    const results = await rowsIn('SELECT id, payload FROM published_results WHERE workspace_id = $1', [workspaceId]);
    for (const id of preCreated.results) {
      const row = results.find((entry: any) => entry.id === id);
      assert.equal(row.payload.score, 5, 'the pre-existing result is untouched');
    }

    // The memberships still arrive — and land on the classes the destination
    // already owned, which are the ids the file's classes were rewritten to.
    const memberships = await rowsIn(
      'SELECT student_id, class_id FROM student_enrollments WHERE workspace_id = $1',
      [workspaceId]
    );
    assert.equal(memberships.length, sourceEnrollments.length, 'the memberships were not lost with the rows');
    for (const source of sourceEnrollments) {
      const restoredRow = memberships.find((row: any) => row.student_id === source.studentId);
      assert.ok(restoredRow, `the membership of student ${source.studentId} arrived`);
      assert.equal(
        restoredRow.class_id,
        map.get(source.classId),
        'the membership lands on the id the file derived from its own source class'
      );
    }
  });

  await t.test('7. an occupant of the derived id stops the restore instead of being starved', async () => {
    // The id the restore derives for a colliding exam is deterministic, so it
    // can be occupied too — here by an unrelated exam of the destination
    // workspace that has nothing to do with this backup. Before the guard in
    // the data controller existed, `orIgnore()` swallowed this conflict exactly
    // like any other: the restore returned 201 and the exam (and everything
    // that referenced it) was silently lost while the pre-existing row stayed.
    // The fixed behaviour asserted here is the fail-closed one: the whole
    // restore is refused inside its transaction, so the occupant is neither
    // overwritten nor starved and nothing half-written survives.
    const receiver = await teacher('Scenario Derived Collision');
    const occupantId = derivedId(receiver.workspaceId, exam.body.id);
    await ctx.dataSource.query(
      `INSERT INTO exams (id, workspace_id, title, status, duration_minutes)
       VALUES ($1, $2, 'آزمون بی‌ربط پیش‌موجود', 'draft', 5)`,
      [occupantId, receiver.workspaceId]
    );

    const failed = await importInto(receiver, backup);
    assert.notEqual(failed.status, 201, 'a restore that would starve an existing row is not reported as success');
    assert.equal(failed.status, 422, JSON.stringify(failed.body));
    assert.equal(failed.body.error?.code, 'VALIDATION_FAILED', JSON.stringify(failed.body));

    // The occupant kept its content: nothing was overwritten.
    const [occupant] = await ctx.dataSource.query('SELECT title FROM exams WHERE id = $1', [occupantId]);
    assert.equal(occupant.title, 'آزمون بی‌ربط پیش‌موجود', 'the pre-existing row is unchanged');

    // And the restore is transactional: the classes, students and questions
    // that were written before the exam loop are gone with it.
    const counts = await workspaceCounts(receiver.workspaceId);
    assert.equal(counts.classes, 0, 'no class survives the rolled-back restore');
    assert.equal(counts.questions, 0, 'no question survives the rolled-back restore');
    assert.equal(counts.registry, 0, 'no registry record survives the rolled-back restore');
    assert.equal(counts.enrollments, 0, 'no membership survives the rolled-back restore');
    assert.equal(counts.exams, 1, 'only the pre-existing exam remains');
    assert.equal(counts.assignments, 0, 'no assignment survives the rolled-back restore');
    assert.equal(counts.attempts, 0, 'no attempt survives the rolled-back restore');
  });

  await t.test('8. every reference follows its row to the re-keyed id', async () => {
    assert.ok(targetExam, 'the exam travelled with the backup');
    assert.notEqual(targetExam.id, exam.body.id, 'the exam row was re-keyed');
    assert.notEqual(targetAssignment.id, assignment.body.id, 'the assignment row was re-keyed');
    assert.notEqual(targetAttempt.id, attemptId, 'the attempt row was re-keyed');

    assert.equal(targetAssignment.exam_id, targetExam.id, 'assignment → exam');
    assert.equal(targetAssignment.class_id, await restoredClassIdOf(receiver1.workspaceId, classLow.id), 'assignment → class');
    assert.equal(targetAttempt.exam_id, targetExam.id, 'attempt → exam');
    assert.equal(targetAttempt.assignment_id, targetAssignment.id, 'attempt → assignment');

    const [targetGrading] = await rowsIn(
      'SELECT id, attempt_id FROM grading_records WHERE attempt_id = $1',
      [targetAttempt.id]
    );
    assert.ok(targetGrading, 'the grading record travelled with the attempt');
    assert.notEqual(targetGrading.id, backup.grading[0].id, 'the grading record was re-keyed');
    assert.equal(targetGrading.attempt_id, targetAttempt.id, 'grading → attempt');

    const [targetResult] = await rowsIn(
      'SELECT id, attempt_id, exam_id, student_id FROM published_results WHERE attempt_id = $1',
      [targetAttempt.id]
    );
    assert.ok(targetResult, 'the published result travelled with the attempt');
    assert.notEqual(targetResult.id, backup.results[0].id, 'the result row was re-keyed');
    assert.equal(targetResult.attempt_id, targetAttempt.id, 'result → attempt');
    // The result also names its exam, and that name follows the re-keyed exam
    // too — it must never keep pointing at the source workspace's exam row.
    assert.equal(targetResult.exam_id, targetExam.id, 'result → exam');
    assert.notEqual(targetResult.exam_id, exam.body.id, 'the result does not name the source exam');
    assert.equal(targetResult.student_id, studentOne.id, 'the result keeps its global student');

    const answers = await rowsIn(
      'SELECT question_id, attempt_id FROM exam_answers WHERE attempt_id = $1',
      [targetAttempt.id]
    );
    assert.deepEqual(
      answers.map((row: any) => row.question_id).sort(),
      [cmqTargetId, targetOrdinaryId].sort(),
      'answers → the re-keyed questions'
    );

    // No row of this workspace references a row of another workspace.
    for (const [sql, label] of [
      [
        `SELECT count(*)::int AS n FROM exam_assignments a JOIN exams e ON e.id = a.exam_id
          WHERE a.workspace_id = $1 AND e.workspace_id <> $1`,
        'assignment → foreign exam'
      ],
      [
        `SELECT count(*)::int AS n FROM exam_assignments a JOIN classes c ON c.id = a.class_id
          WHERE a.workspace_id = $1 AND c.workspace_id <> $1`,
        'assignment → foreign class'
      ],
      [
        `SELECT count(*)::int AS n FROM exam_attempts t JOIN exams e ON e.id = t.exam_id
          WHERE t.workspace_id = $1 AND e.workspace_id <> $1`,
        'attempt → foreign exam'
      ],
      [
        `SELECT count(*)::int AS n FROM exam_attempts t JOIN exam_assignments a ON a.id = t.assignment_id
          WHERE t.workspace_id = $1 AND a.workspace_id <> $1`,
        'attempt → foreign assignment'
      ],
      [
        `SELECT count(*)::int AS n FROM grading_records g JOIN exam_attempts t ON t.id = g.attempt_id
          WHERE g.workspace_id = $1 AND t.workspace_id <> $1`,
        'grading → foreign attempt'
      ],
      [
        `SELECT count(*)::int AS n FROM published_results r JOIN exam_attempts t ON t.id = r.attempt_id
          WHERE r.workspace_id = $1 AND t.workspace_id <> $1`,
        'result → foreign attempt'
      ],
      [
        `SELECT count(*)::int AS n FROM published_results r JOIN exams e ON e.id = r.exam_id
          WHERE r.workspace_id = $1 AND e.workspace_id <> $1`,
        'result → foreign exam'
      ],
      [
        `SELECT count(*)::int AS n FROM student_enrollments e JOIN classes c ON c.id = e.class_id
          WHERE e.workspace_id = $1 AND c.workspace_id <> $1`,
        'membership → foreign class'
      ]
    ] as const) {
      const rows = await rowsIn(sql, [receiver1.workspaceId]);
      assert.equal(rows[0].n, 0, `no ${label} remains after re-keying`);
    }
  });

  await t.test('9. student answers and snapshot content survive re-keying', async () => {
    const answers = await rowsIn(
      'SELECT question_id, answer, flagged FROM exam_answers WHERE attempt_id = $1',
      [targetAttempt.id]
    );
    assert.equal(answers.length, sourceBefore.answers.length, 'every answer travelled');
    const byQuestion = new Map<string, any>(
      answers.map((row: any) => [row.question_id, row] as [string, any])
    );
    assert.equal(byQuestion.get(cmqTargetId).answer, 0, 'the CMQ answer keeps its value');
    assert.equal(byQuestion.get(targetOrdinaryId).answer, 1, 'the ordinary answer keeps its value');

    // The attempt's immutable snapshot keeps the question content, under the
    // new ids.
    const sourceSnapshotQuestions: any[] = sourceBefore.attempt.snapshot.questions;
    const targetSnapshotQuestions: any[] = targetAttempt.snapshot.questions;
    assert.equal(targetSnapshotQuestions.length, sourceSnapshotQuestions.length);
    const targetById = new Map<string, any>(
      targetSnapshotQuestions.map((row: any) => [row.id, row] as [string, any])
    );
    assert.deepEqual(
      [...targetById.keys()].sort(),
      [cmqTargetId, targetOrdinaryId].sort(),
      'the snapshot names exactly the re-keyed questions'
    );
    for (const sourceQuestion of sourceSnapshotQuestions) {
      const sourceId =
        sourceQuestion.id === sourceCmqId ? cmqTargetId : sourceQuestion.id === sourceOrdinaryId ? targetOrdinaryId : null;
      assert.ok(sourceId, 'the snapshot holds no foreign question');
      const targetQuestion = targetById.get(sourceId);
      assert.equal(targetQuestion.text, sourceQuestion.text, 'the snapshot text is unchanged');
      assert.deepEqual(targetQuestion.options, sourceQuestion.options, 'the snapshot options are unchanged');
    }
    // Publication is the one thing a restore must not carry: the source file's
    // `status` and frozen `publishedSnapshot` are a claim by whoever wrote it,
    // and an edited version-1/2 backup would otherwise hand students an exam
    // the publish gate never approved. The copy is a draft, so the only way it
    // reaches a student is the publish route, which re-reads the CMQ registry
    // in the same transaction. The attempt's own snapshot above is the
    // student's history and is deliberately preserved.
    assert.equal(targetExam.status, 'draft', 'a restored exam arrives as a draft');
    assert.equal(targetExam.published_snapshot, null, 'the source publication does not travel with the backup');
  });

  await t.test('11. a re-keyed question arrives unapproved and needing review', async () => {
    const row = await registryRow(receiver1.workspaceId, cmqTargetId);
    assert.ok(row, 'the restored question has its own registry record');
    assert.equal(row.classification, 'cmq', 'the signed file said CMQ, and the copy stays CMQ');
    assert.equal(row.classificationSource, 'restore');
    assert.equal(row.reviewStatus, 'needs_review', 'nobody has reviewed this copy in this workspace');
    assert.equal(row.sourceDocumentId, null, 'the source document does not travel with the backup');
    assert.equal(
      row.sourceDocumentHash,
      sourceRegistry.sourceDocumentHash,
      'the hash is kept as the reference the re-review needs'
    );
    assert.equal(row.lifecycle, 'active');
    assert.ok(row.signature, 'the record is signed for its new identity');
    assert.equal(verifyRegistrySignature(row), true, 'the signature verifies for the new workspace and id');
    assert.notEqual(row.signature, sourceRegistry.signature, 'the source signature was not replayed');

    // The teacher's approval was signed for the source row, so it is dropped:
    // the copy arrives approvable, not approved.
    const [payloadRow] = await rowsIn('SELECT payload FROM questions WHERE id = $1', [cmqTargetId]);
    assert.equal(
      payloadRow.payload.cmq.sourceEvidence.approval,
      null,
      'an approval signed for the old row proves nothing about the new one'
    );
    assert.equal(first.body.imported.approvalsDropped, 1, 'the dropped approval is reported');
    assert.equal(first.body.imported.approvalsRestored, 0, 'no approval is claimed as restored');

    // Nor does any shared/published state travel: the copy is private.
    const [stateRow] = await rowsIn(
      'SELECT visibility, publish_status, shared_at, source_question_id FROM questions WHERE id = $1',
      [cmqTargetId]
    );
    assert.equal(stateRow.visibility, 'private');
    assert.equal(stateRow.publish_status, 'private');
    assert.equal(stateRow.shared_at, null);
    assert.equal(stateRow.source_question_id, null);

    // Fail-closed at the gate: the copy cannot join a publishable exam.
    const attempted = await api(
      ctx,
      'POST',
      `/workspaces/${receiver1.workspaceId}/exams`,
      { title: 'آزمون پس از بازیابی', durationMinutes: 30, questions: [{ questionId: cmqTargetId, points: 20 }] },
      receiver1.token
    );
    assert.equal(attempted.status, 422, JSON.stringify(attempted.body));

    // The ordinary question, which carries no CMQ claim, keeps the
    // classification the signed manifest recorded at export time — a claim the
    // server itself signed, not one the file merely asserts.
    const ordinaryRow = await registryRow(receiver1.workspaceId, targetOrdinaryId);
    assert.ok(ordinaryRow, 'the ordinary question is registered too');
    assert.equal(ordinaryRow.classification, 'ordinary', 'the signed manifest said ordinary');
    assert.equal(ordinaryRow.reviewStatus, 'approved');
  });

  await t.test('10. the source workspace is untouched by every restore', async () => {
    const after = await workspaceCounts(owner.workspaceId);
    assert.deepEqual(after, sourceBefore.counts, 'no table of the source workspace changed');

    const [attempt] = await rowsIn('SELECT status, snapshot FROM exam_attempts WHERE id = $1', [attemptId]);
    assert.equal(attempt.status, sourceBefore.attempt.status, 'the source attempt keeps its status');
    assert.deepEqual(attempt.snapshot, sourceBefore.attempt.snapshot, 'the source snapshot is unchanged');

    const answers = await rowsIn(
      'SELECT question_id, answer FROM exam_answers WHERE attempt_id = $1 ORDER BY question_id',
      [attemptId]
    );
    assert.deepEqual(answers, sourceBefore.answers, 'the source answers are unchanged');

    const [cmqRow] = await rowsIn('SELECT payload FROM questions WHERE id = $1', [sourceCmqId]);
    assert.deepEqual(cmqRow.payload, sourceBefore.cmqPayload, 'the source question content is unchanged');
    assert.equal(
      cmqRow.payload.cmq.sourceEvidence.approval.signature,
      sourceCmqPayload.cmq.sourceEvidence.approval.signature,
      'the source approval is still in place'
    );

    const sourceRegistryAfter = await registryRow(owner.workspaceId, sourceCmqId);
    assert.equal(
      sourceRegistryAfter.signature,
      sourceBefore.registrySignature,
      'the source registry record is untouched'
    );

    const [document] = await rowsIn('SELECT workspace_id FROM cmq_source_documents WHERE id = $1', [
      sourceDocumentId
    ]);
    assert.equal(document.workspace_id, owner.workspaceId, 'the source document still belongs to its workspace');
  });

  await t.test('12. a failure in the middle of a restore rolls everything back', async () => {
    // The destination already holds an unrelated exam row at the id the restore
    // derives for the file's exam. Questions and their registry records are
    // written before the exams, so the restore refuses there — after the
    // classes, memberships, questions and registry rows of the same file are
    // already inside the transaction. Every one of them must disappear, and the
    // row that refused the restore must be left exactly as it was. The refusal
    // is the application's own guard, so nothing is written that PostgreSQL
    // would then reject.
    const receiver = await teacher('Scenario Rollback');
    const occupantId = derivedId(receiver.workspaceId, backup.exams[0].id);
    await rowsIn(
      `INSERT INTO exams (id, workspace_id, title, status, duration_minutes)
       VALUES ($1, $2, 'آزمون از پیش موجود', 'draft', 10)`,
      [occupantId, receiver.workspaceId]
    );

    const failed = await importInto(receiver, backup);
    assert.notEqual(failed.status, 201, 'a restore that fails half-way is not reported as success');

    const counts = await workspaceCounts(receiver.workspaceId);
    assert.equal(counts.classes, 0, 'the classes written before the failure are rolled back');
    assert.equal(counts.enrollments, 0, 'no membership survives the rolled-back restore');
    assert.equal(counts.questions, 0, 'the questions written before the failure are rolled back');
    assert.equal(counts.registry, 0, 'no registry record survives the rolled-back restore');
    assert.equal(counts.exams, 1, 'only the unrelated row that refused the restore is left');
    assert.equal(counts.assignments, 0, 'no assignment survives the rolled-back restore');
    assert.equal(counts.attempts, 0, 'no attempt survives the rolled-back restore');

    const [occupant] = await rowsIn('SELECT title, status FROM exams WHERE id = $1', [occupantId]);
    assert.equal(occupant.title, 'آزمون از پیش موجود', 'the occupant is neither overwritten nor removed');
    assert.equal(occupant.status, 'draft', 'the occupant keeps its own status');
  });
});
