import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import {
  ClassRoom,
  Exam,
  ExamAnswer,
  ExamAssignment,
  ExamAttempt,
  ExamQuestion,
  GradingRecord,
  PublishedResult,
  Question,
  Student,
  StudentEnrollment,
  WorkspaceGame
} from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { verifyRestoredCmqProvenance } from '../questions/cmq-provenance';
import { readRegistry, registerQuestion } from '../questions/cmq-question-registry';
import {
  BackupManifestError,
  MANIFEST_VERSION,
  buildWorkspaceManifest,
  verifyWorkspaceManifest,
  type VerifiedManifest
} from './backup-manifest';
import { questionContentFingerprint } from '../questions/cmq-import-approval';
import { config } from '../../config';

/**
 * Version 2 adds `enrollments` and drops the national-code secrets from the
 * student rows. Version 1 files still import: they simply carry no memberships.
 */
const EXPORT_VERSION = 2;
const IMPORT_VERSIONS = [1, 2, MANIFEST_VERSION];
const ENROLLMENT_STATUSES = ['active', 'pending', 'rejected', 'removed'];

/**
 * The id a restore writes for a row whose exported id already belongs to
 * another workspace (or to the source workspace of the same installation).
 *
 * It is derived from the destination workspace and the exported id rather than
 * drawn at random, so restoring the same file twice lands on the same row and
 * the second run is a no-op instead of a silent duplicate of every class,
 * question and game. Two workspaces still never share an id: the destination
 * workspace is part of the input.
 */
function restoredId(workspaceId: string, sourceId: string): string {
  const hex = createHash('sha256')
    .update(`cmec-restore:${workspaceId}:${sourceId}`)
    .digest('hex')
    .slice(0, 32)
    .split('');
  hex[12] = '8'; // RFC 4122 version 8: a name-based id this application mints
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/**
 * How many rows an `orIgnore()` insert really wrote. TypeORM fills
 * `identifiers` from the values it was handed even when the conflict clause
 * dropped the row, so a repeated restore used to report rows it never wrote;
 * `RETURNING` reports only the rows that were actually inserted.
 */
function writtenRows(result: any): number {
  return Array.isArray(result.raw) ? result.raw.length : result.identifiers.length;
}

/**
 * Value equality for one stored column against the value this restore would
 * write. Timestamps arrive as ISO strings inside the file and as `Date`
 * objects from the database, numeric columns come back as strings, and JSON
 * columns keep no key order, so both sides are normalized before comparing.
 */
function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date || b instanceof Date) {
    const left = a instanceof Date ? a.toISOString() : a;
    const right = b instanceof Date ? b.toISOString() : b;
    return sameJsonValue(left, right);
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (typeof a === 'number' || typeof b === 'number') {
      const left = Number(a);
      const right = Number(b);
      if (Number.isFinite(left) && Number.isFinite(right)) return left === right;
    }
    return String(a ?? null) === String(b ?? null);
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((item, index) => sameJsonValue(item, other[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => key in right && sameJsonValue(left[key], right[key]));
}

/**
 * Whether a row already stored under a re-keyed target id is the previous copy
 * of the same incoming row, or an unrelated occupant of that id.
 *
 * The id a restore mints for a colliding row is deterministic — that is what
 * makes a repeated restore a no-op — so it can be occupied too: a row of the
 * destination workspace (or of a third one) may already hold the derived id
 * while carrying entirely different content. `orIgnore()` skips both cases
 * alike, and a silently skipped row is a lost row behind a successful report.
 * The comparison covers exactly the columns this restore writes, so the
 * previous copy of the same row still matches and the repeat stays idempotent,
 * while any other occupant makes the whole restore fail (see the caller).
 */
function sameStoredRow(incoming: Record<string, unknown>, stored: Record<string, unknown> | null): boolean {
  if (!stored) return false;
  return Object.keys(incoming).every((key) => {
    if (incoming[key] === undefined) return true;
    return sameJsonValue(incoming[key], stored[key]);
  });
}

function teacher(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

type RestoredConfirmation = 'none' | 'restored' | 'dropped';

interface RestoredPayload {
  payload: unknown;
  /** Whether a teacher confirmation in the file survived or was rejected. */
  confirmation: RestoredConfirmation;
  /** Whether the teacher's content approval in the file survived or was rejected. */
  approval: RestoredConfirmation;
}

/**
 * A restored question keeps the CMQ provenance block it was exported with, but
 * the block is re-validated first: a backup file is untrusted input, so an
 * oversized or malformed record is dropped instead of being stored verbatim.
 *
 * A confirmation record is trusted only when its server signature verifies
 * against the question row it is restored to. A backup file is JSON a workspace
 * manager can edit, so a structurally valid `{ by, at, method }` proves nothing
 * on its own: an unsigned, altered or re-targeted record is dropped and the
 * answer falls back to `unknown` with the original claim kept in
 * `sourceProvenance`.
 */
function restoredPayload(payload: unknown, questionRowId: string): RestoredPayload {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { payload, confirmation: 'none', approval: 'none' };
  }
  const row: Record<string, any> = { ...(payload as Record<string, any>) };
  if (!('cmq' in row)) return { payload: row, confirmation: 'none', approval: 'none' };
  const hasCmqBlock = Object.prototype.hasOwnProperty.call(row, 'cmq');
  const cmq = row.cmq && typeof row.cmq === 'object' ? row.cmq : null;
  const claimedConfirmation = !!(cmq && cmq.confirmation);
  const claimedApproval = !!(cmq && cmq.sourceEvidence && typeof cmq.sourceEvidence === 'object' && cmq.sourceEvidence.approval);
  const provenance = verifyRestoredCmqProvenance(row.cmq, questionRowId);
  if (provenance) row.cmq = provenance;
  // A malformed/null CMQ block is still a CMQ claim, not permission to fall
  // back to ordinary-question rules. Preserve a server-side invalid marker so
  // exam and publication gates refuse it pending a fresh source-grounded review.
  else if (hasCmqBlock) row.cmq = { invalidSourceBlock: true };
  else delete row.cmq;
  let confirmation: RestoredConfirmation = 'none';
  if (claimedConfirmation) confirmation = provenance?.provenance === 'teacher_confirmed' ? 'restored' : 'dropped';
  // The teacher's content approval is trusted only when the server's own
  // signature verifies for this question row and this exact content; the restore
  // rule above drops an unsigned, edited or re-targeted record. A dropped
  // approval leaves the question approvable but not approved.
  const kept = provenance && provenance.sourceEvidence && provenance.sourceEvidence.approval;
  const approval: RestoredConfirmation = claimedApproval ? (kept ? 'restored' : 'dropped') : 'none';
  return { payload: row, confirmation, approval };
}

/**
 * A workspace backup is not an identity store. The national-code HMAC is an
 * environment-keyed lookup value and the ciphertext is only readable with the
 * same encryption key, so neither is exported: restoring them elsewhere would
 * be misleading, and they are never needed to restore a workspace. Only the
 * masked last four digits travel, so restored lists still render the same.
 */
function exportStudent(student: Student) {
  return {
    id: student.id,
    workspaceId: student.workspaceId,
    classId: student.classId,
    code: student.code,
    username: student.username,
    fullName: student.fullName,
    status: student.status,
    nationalCodeLast4: student.nationalCodeLast4,
    lastLoginAt: student.lastLoginAt,
    createdAt: student.createdAt,
    updatedAt: student.updatedAt
  };
}

/**
 * Rows are rebuilt from a whitelist, never spread from the file: a backup is
 * untrusted input and must not be able to set identity secrets, even when it
 * comes from an old export that still contained them.
 */
function importStudent(row: any, workspaceId: string) {
  return {
    id: row.id,
    workspaceId,
    classId: row.classId ?? null,
    code: row.code ?? null,
    username: row.username ?? null,
    fullName: String(row.fullName ?? '').trim(),
    status: row.status ?? 'active',
    nationalCodeLast4: row.nationalCodeLast4 ?? null,
    lastLoginAt: row.lastLoginAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    nationalCodeHmac: null,
    nationalCodeEnc: null
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A backup is untrusted input, so an answer row may only carry the shape the
 * answer sheet stores: two server ids and a JSON value. The row's own id is
 * deliberately dropped — the database mints it, so a crafted file can never
 * collide with (or overwrite) another workspace's answer row.
 */
function importAnswer(row: any) {
  const attemptId = typeof row?.attemptId === 'string' ? row.attemptId : '';
  const questionId = typeof row?.questionId === 'string' ? row.questionId : '';
  if (!UUID_PATTERN.test(attemptId) || !UUID_PATTERN.test(questionId)) return null;
  const answer = row?.answer === undefined ? null : row.answer;
  // `answer` is jsonb: a scalar, a list (multi/matching) or null (flag only).
  if (answer !== null && typeof answer !== 'object' && typeof answer !== 'string' && typeof answer !== 'number' && typeof answer !== 'boolean') {
    return null;
  }
  return { attemptId, questionId, answer, flagged: row?.flagged === true };
}

function importEnrollment(row: any, workspaceId: string) {
  const status = String(row?.status ?? 'active');
  if (!ENROLLMENT_STATUSES.includes(status)) {
    throw errors.validation('وضعیت عضویت در فایل پشتیبان معتبر نیست.');
  }
  return {
    id: row.id,
    studentId: row.studentId,
    workspaceId,
    classId: row.classId ?? null,
    localCode: row.localCode ?? null,
    status,
    requestedAt: row.requestedAt ?? null,
    approvedAt: row.approvedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

@Controller()
@UseGuards(SessionGuard)
export class DataController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(StudentEnrollment) private readonly enrollments: Repository<StudentEnrollment>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(ExamAssignment) private readonly assignments: Repository<ExamAssignment>,
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>,
    @InjectRepository(ExamAnswer) private readonly answers: Repository<ExamAnswer>,
    @InjectRepository(GradingRecord) private readonly grading: Repository<GradingRecord>,
    @InjectRepository(PublishedResult) private readonly results: Repository<PublishedResult>,
    @InjectRepository(WorkspaceGame) private readonly games: Repository<WorkspaceGame>
  ) {}

  /** Full workspace export (teacher backup). Never contains credentials. */
  @Get('workspaces/:workspaceId/export')
  async export(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    const userId = teacher(principal);
    const ctx = await this.access.requireMember(userId, workspaceId);
    const [classes, legacyStudents, questions, exams, assignments, attempts, games, enrollments] = await Promise.all([
      this.classes.find({ where: { workspaceId } }),
      this.students.find({ where: { workspaceId } }),
      this.questions.find({ where: { workspaceId } }),
      this.exams.find({ where: { workspaceId } }),
      this.assignments.find({ where: { workspaceId } }),
      this.attempts.find({ where: { workspaceId } }),
      this.games.find({ where: { workspaceId } }),
      this.enrollments.find({ where: { workspaceId }, order: { createdAt: 'ASC' } })
    ]);

    // A student may belong to this workspace only through `student_enrollments`
    // (their legacy `workspace_id` still points at the teacher who created
    // them). Both groups are part of the workspace and both must be restorable.
    const byId = new Map(legacyStudents.map((student) => [student.id, student]));
    const enrolledIds = Array.from(new Set(enrollments.map((row) => row.studentId)));
    if (enrolledIds.length) {
      const enrolled = await this.students.find({ where: { id: In(enrolledIds) } });
      for (const student of enrolled) byId.set(student.id, student);
    }
    const students = Array.from(byId.values()).map(exportStudent);

    const attemptIds = attempts.map((a) => a.id);
    const [answers, grading, results] = await Promise.all([
      attemptIds.length ? this.answers.createQueryBuilder('a').where('a.attempt_id IN (:...ids)', { ids: attemptIds }).getMany() : [],
      attemptIds.length ? this.grading.createQueryBuilder('g').where('g.attempt_id IN (:...ids)', { ids: attemptIds }).getMany() : [],
      attemptIds.length ? this.results.createQueryBuilder('r').where('r.attempt_id IN (:...ids)', { ids: attemptIds }).getMany() : []
    ]);

    await this.audit.record({ workspaceId, actorUserId: userId, action: 'workspace.exported', entity: 'workspace', entityId: workspaceId });

    const payload: Record<string, any> = {
      format: 'cmec-server-backup',
      version: EXPORT_VERSION,
      applicationVersion: config.version,
      exportedAt: new Date().toISOString(),
      workspace: {
        id: ctx.workspace.id,
        name: ctx.workspace.name,
        slug: ctx.workspace.slug,
        type: ctx.workspace.type,
        settings: ctx.workspace.settings
      },
      classes,
      students,
      enrollments,
      questions,
      exams,
      assignments,
      attempts,
      games,
      answers,
      grading,
      results
    };

    // Format 3: the signed manifest the restore verifies. It carries the origin
    // workspace, a digest of every section and, per question, its payload digest
    // and registry record. Without a signing key the export stays on version 2
    // rather than shipping a manifest it can not sign.
    const registry = await readRegistry(this.dataSource.manager, workspaceId, questions.map((row) => row.id));
    const manifest = buildWorkspaceManifest({
      workspaceId,
      applicationVersion: config.version,
      payload,
      questions,
      registry: Array.from(registry.values())
    });
    if (!manifest) return payload;
    return { ...payload, version: MANIFEST_VERSION, manifest };
  }

  /**
   * Idempotent import: rows are matched by their server UUID, so importing the
   * same export twice never duplicates data. Requires an explicit confirmation.
   */
  @Post('workspaces/:workspaceId/import')
  async import(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const userId = teacher(principal);
    await this.access.requireManager(userId, workspaceId);
    if (body?.confirm !== true) throw errors.validation('برای ورود داده، تأیید صریح لازم است.');
    const payload = body?.backup;
    if (!payload || payload.format !== 'cmec-server-backup' || !IMPORT_VERSIONS.includes(Number(payload.version))) {
      throw errors.validation('فایل پشتیبان معتبر نیست یا نسخه آن پشتیبانی نمی‌شود.');
    }

    // A version 3 file carries a signed manifest. It is verified in full — the
    // signature, the workspace, every section digest, the question set and each
    // question's payload digest — BEFORE the transaction opens, so a tampered
    // file writes nothing at all instead of being partially restored.
    let verified: VerifiedManifest | null = null;
    if (Number(payload.version) === MANIFEST_VERSION) {
      try {
        verified = verifyWorkspaceManifest(payload);
      } catch (error) {
        if (error instanceof BackupManifestError) throw errors.validation(error.message);
        throw error;
      }
    }

    const summary = {
      classes: 0,
      students: 0,
      enrollments: 0,
      questions: 0,
      games: 0,
      exams: 0,
      assignments: 0,
      attempts: 0,
      answers: 0,
      grading: 0,
      results: 0,
      rejected: 0,
      // How many teacher confirmations a restore accepted or rejected. A
      // restored confirmation is historical: it keeps its original reviewer and
      // moment and never counts as a new review (see the audit event below).
      confirmationsRestored: 0,
      confirmationsDropped: 0,
      // The teacher's explicit content approval. It is restored only when the
      // server's own signature proves it for this question and this content;
      // an unsigned, edited or re-targeted one is dropped and reported here.
      approvalsRestored: 0,
      approvalsDropped: 0,
      // Whether the file carried a signed manifest that verified. A version 1/2
      // file restores too, but its questions can only ever be unclassified —
      // never ordinary — because the file itself proves nothing about them.
      manifestVerified: !!verified
    };

    await this.dataSource.transaction(async (tx) => {
      const rows = (list: any[]) => (Array.isArray(list) ? list : []);
      // A backup keeps the ids it exported, and those ids are primary keys for
      // the whole server. Restoring the same installation's backup into a
      // second workspace therefore meets every one of them again: inserting the
      // row as-is would collide with the source workspace's row, and the old
      // `orIgnore()` dropped it silently while the restore reported success.
      // Every row whose id already belongs to *another* workspace is written
      // under a fresh id instead, and every reference inside the same file is
      // moved onto it. A student is the exception: their id is a person on this
      // server, so it is kept and their row is never overwritten.
      const freshIds = async (repository: any, list: any[]): Promise<Map<string, string>> => {
        const ids = Array.from(
          new Set(list.map((row) => String(row?.id || '')).filter((id) => UUID_PATTERN.test(id)))
        );
        if (!ids.length) return new Map();
        const taken: any[] = await tx.getRepository(repository).find({
          where: { id: In(ids) },
          select: ['id', 'workspaceId']
        });
        return new Map(
          taken
            .filter((row: any) => row.workspaceId !== workspaceId)
            .map((row: any) => [row.id, restoredId(workspaceId, row.id)] as [string, string])
        );
      };
      const moved = (map: Map<string, string>, id: any): any => map.get(String(id)) || id;
      /**
       * A re-keyed row is written under an id this restore computed, so that id
       * can already be taken by a row that has nothing to do with this backup.
       * The stored row is compared with the values this restore would write:
       * the same content is the previous copy of a repeated restore and stays a
       * no-op, while any other occupant refuses the whole restore inside its
       * transaction — the pre-existing row is neither overwritten nor silently
       * starved, and nothing half-written survives.
       */
      const assertRekeyTargetIsOwnCopy = async (
        repository: any,
        values: Record<string, any>,
        sourceId: unknown
      ) => {
        const targetId = String(values?.id ?? '');
        if (!UUID_PATTERN.test(targetId) || targetId === String(sourceId ?? '')) return;
        const stored = await tx.getRepository(repository).findOne({ where: { id: targetId } });
        if (stored && !sameStoredRow(values, stored as unknown as Record<string, unknown>)) {
          throw errors.validation(
            'شناسهٔ یکی از ردیف‌های فایل پشتیبان پیش‌تر توسط دادهٔ دیگری اشغال شده است؛ بازیابی متوقف شد تا هیچ داده‌ای بازنویسی یا حذف نشود.'
          );
        }
      };
      const classIds = await freshIds(ClassRoom, rows(payload.classes));
      const gameIds = await freshIds(WorkspaceGame, rows(payload.games));
      const examIds = await freshIds(Exam, rows(payload.exams));
      const assignmentIds = await freshIds(ExamAssignment, rows(payload.assignments));
      const attemptIds = await freshIds(ExamAttempt, rows(payload.attempts));
      const gradingIds = await freshIds(GradingRecord, rows(payload.grading));
      const resultIds = await freshIds(PublishedResult, rows(payload.results));
      // A backup is untrusted input. Rows may only reference an exam/attempt
      // that already belongs to this workspace or that arrives in this same
      // file; otherwise a crafted file could publish a result against another
      // workspace's attempt and show it to that student. The ids compared here
      // are the ones this restore writes, not the ones the file carries.
      const payloadExamIds = new Set(rows(payload.exams).map((row) => String(moved(examIds, row?.id))));
      const payloadAttemptIds = new Set(rows(payload.attempts).map((row) => String(moved(attemptIds, row?.id))));
      const existingExamIds = new Set(
        (await tx.find(Exam, { where: { workspaceId }, select: ['id'] })).map((row) => row.id)
      );
      const existingAttemptIds = new Set(
        (await tx.find(ExamAttempt, { where: { workspaceId }, select: ['id'] })).map((row) => row.id)
      );
      const examAllowed = (id: unknown) => existingExamIds.has(String(id)) || payloadExamIds.has(String(id));
      const attemptAllowed = (id: unknown) => existingAttemptIds.has(String(id)) || payloadAttemptIds.has(String(id));

      for (const row of rows(payload.classes)) {
        const values = { ...row, id: moved(classIds, row?.id), workspaceId };
        await assertRekeyTargetIsOwnCopy(ClassRoom, values, row?.id);
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(ClassRoom)
          .values(values)
          .orIgnore()
          .returning(['id'])
          .execute();
        summary.classes += writtenRows(result);
      }
      for (const row of rows(payload.students)) {
        // An existing id is a global person who is already on this server:
        // nothing about them is overwritten, only the membership below is added.
        const student = importStudent(row, workspaceId);
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(Student)
          .values({ ...student, classId: moved(classIds, student.classId) })
          .orIgnore()
          .returning(['id'])
          .execute();
        summary.students += writtenRows(result);
      }
      const enrollmentRepo = tx.getRepository(StudentEnrollment);
      for (const row of rows(payload.enrollments)) {
        // Memberships are scoped to this workspace by construction, so another
        // workspace's rows are never touched or removed.
        const values = importEnrollment(row, workspaceId);
        values.classId = moved(classIds, values.classId);
        const existing = await enrollmentRepo.findOne({ where: { studentId: values.studentId, workspaceId } });
        if (existing) continue; // idempotent: this membership is already in place
        // The exported id may still belong to the source workspace (a restore
        // into another workspace of the same installation). Dropping the row
        // would lose the membership, so let the database mint a new id then.
        const idTaken = values.id ? await enrollmentRepo.findOne({ where: { id: values.id } }) : null;
        await enrollmentRepo.insert({ ...values, id: idTaken ? undefined : values.id });
        summary.enrollments += 1;
      }
      // A question id is the database's primary key for the whole server, so a
      // restore can not blindly insert it: the same id may already belong to a
      // row of the destination workspace (a re-import — idempotent) or to a row
      // of a *different* workspace (restoring the same installation's backup
      // into a second workspace). `orIgnore()` used to swallow both cases
      // silently, which meant a restore into another workspace reported success
      // while writing none of its questions. The two cases are told apart now:
      // an id this workspace already owns is skipped, and an id another
      // workspace owns is re-keyed — the row keeps its content and its
      // provenance block but takes a fresh id in this workspace, so a backup
      // stays restorable without ever letting one workspace's question row be
      // claimed by another. Everything in the same file that points at that
      // question (the attempt snapshots and the answers) is moved with it.
      const backupQuestionIds = rows(payload.questions)
        .map((row) => String(row?.id || ''))
        .filter((id) => UUID_PATTERN.test(id));
      const existingQuestions = backupQuestionIds.length
        ? await tx.find(Question, { where: { id: In(backupQuestionIds) }, select: ['id', 'workspaceId'] })
        : [];
      const ownQuestionIds = new Set(
        existingQuestions.filter((row) => row.workspaceId === workspaceId).map((row) => row.id)
      );
      const rekeyedQuestionIds = new Map<string, string>(
        existingQuestions
          .filter((row) => row.workspaceId !== workspaceId)
          .map((row) => [row.id, restoredId(workspaceId, row.id)] as [string, string])
      );
      /**
       * Moves a stored snapshot's question ids onto the ids the restored
       * questions were written with. A snapshot is content, not a reference,
       * but an exam taken from a re-keyed question has to name the question
       * that exists here — otherwise its answers would point at a row another
       * workspace owns.
       */
      const remapSnapshot = (snapshot: any) => {
        if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.questions)) return snapshot;
        return {
          ...snapshot,
          questions: snapshot.questions.map((question: any) =>
            question && typeof question === 'object' && rekeyedQuestionIds.has(String(question.id))
              ? { ...question, id: rekeyedQuestionIds.get(String(question.id)) }
              : question
          )
        };
      };
      for (const row of rows(payload.questions)) {
        // A backup is untrusted input: it may restore question content, but it
        // can never restore a shared/published state (that is a server decision
        // made through the publish endpoint and its validation). The provenance
        // block is re-validated against this row's id, so a confirmation the
        // server did not sign for this question is dropped, not trusted.
        const sourceQuestionId = String(row?.id || '');
        // A re-keyed row is a different row on this server, so a confirmation or
        // approval the file carries for the *original* id proves nothing about
        // it: it is validated against the id the row is actually written with,
        // which drops those claims instead of carrying them across.
        const questionId = rekeyedQuestionIds.get(sourceQuestionId) || sourceQuestionId;
        const restored = restoredPayload(row.payload, questionId);
        if (ownQuestionIds.has(sourceQuestionId)) {
          // This workspace already holds this row: a re-import changes nothing
          // and, in particular, never rewrites the registry entry that records
          // what the question is.
          if (restored.confirmation === 'restored') summary.confirmationsRestored += 1;
          else if (restored.confirmation === 'dropped') summary.confirmationsDropped += 1;
          if (restored.approval === 'restored') summary.approvalsRestored += 1;
          else if (restored.approval === 'dropped') summary.approvalsDropped += 1;
          continue;
        }
        const values = {
          ...row,
          // The id this row is written with: the file's own id, or the fresh
          // one it was re-keyed to because another workspace owns that id.
          id: questionId,
          payload: restored.payload,
          workspaceId,
          visibility: 'private',
          publishStatus: 'private',
          sharedAt: null,
          sharedBy: null,
          reportCount: 0,
          moderationNote: '',
          sourceQuestionId: null
        };
        await assertRekeyTargetIsOwnCopy(Question, values, sourceQuestionId);
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(Question)
          .values(values)
          .orIgnore()
          // Only rows the conflict clause let through come back, so the summary
          // and the restore audit below describe what this import really wrote
          // rather than what the file asked for.
          .returning(['id'])
          .execute();
        const inserted = Array.isArray(result.raw) ? result.raw.length : result.identifiers.length;
        summary.questions += inserted;
        // The registry entry for the restored row. A backup file is untrusted
        // input and this format carries no signature over its questions, so a
        // restored question is registered `cmq` when it still carries a CMQ
        // block and `legacy_unclassified` otherwise — never `ordinary`. The
        // absence of the marker in an unsigned file is exactly the fact that can
        // not be trusted: a backup is JSON a workspace manager can edit, so the
        // marker may have been stripped before the file was uploaded. An
        // unclassified row may sit in a draft but is refused at exam publish
        // until a teacher records what it is.
        if (inserted) {
          const restoredBlock = (restored.payload as any)?.cmq;
          const claimsCmq =
            !!restored.payload &&
            typeof restored.payload === 'object' &&
            Object.prototype.hasOwnProperty.call(restored.payload, 'cmq');
          const evidence =
            restoredBlock && typeof restoredBlock === 'object' && restoredBlock.sourceEvidence &&
            typeof restoredBlock.sourceEvidence === 'object'
              ? restoredBlock.sourceEvidence
              : null;
          // The classification a signed manifest recorded at export time is the
          // server's own statement and survives the round trip; an unsigned file
          // can only fall back to what its payload claims, which is never
          // `ordinary`. Either way a CMQ question keeps the source-grounded gate.
          // The manifest is keyed by the ids the file carries, not by the id a
          // re-keyed row is written with.
          const signedRegistry = verified?.byQuestionId.get(sourceQuestionId)?.registry || null;
          let classification: 'cmq' | 'ordinary' | 'legacy_unclassified' = claimsCmq
            ? 'cmq'
            : 'legacy_unclassified';
          if (signedRegistry) {
            if (signedRegistry.classification === 'cmq' || claimsCmq) classification = 'cmq';
            else if (signedRegistry.classification === 'ordinary') classification = 'ordinary';
            else classification = 'legacy_unclassified';
          }
          await registerQuestion(tx, {
            questionId,
            workspaceId,
            classification,
            classificationSource: 'restore',
            // A CMQ question restored from a file is never "verified": the source
            // document does not travel with the backup, so there is nothing to
            // check the content against until a teacher re-approves it.
            reviewStatus:
              classification === 'cmq' ? 'needs_review' : classification === 'ordinary' ? 'approved' : 'unclassified',
            // The document id belongs to the source workspace and is not part of
            // the file; the hash is kept as a reference for the re-review.
            sourceDocumentId: null,
            sourceDocumentHash: signedRegistry?.sourceDocumentHash
              ? signedRegistry.sourceDocumentHash
              : evidence
                ? String(evidence.fileHash || '') || null
                : null,
            contentFingerprint: questionContentFingerprint(restored.payload)
          });
        }
        if (restored.confirmation === 'restored') summary.confirmationsRestored += 1;
        else if (restored.confirmation === 'dropped') summary.confirmationsDropped += 1;
        if (restored.approval === 'restored') summary.approvalsRestored += 1;
        else if (restored.approval === 'dropped') summary.approvalsDropped += 1;
        // A restored approval is a historical teacher decision that a backup
        // carried, not a new one: the audit row names the original reviewer and
        // moment and the restoring manager as the actor. It is written only for
        // an approval the server's signature proved, and only when this import
        // actually inserted the row — a re-import of an existing question
        // changes nothing, so it records nothing. A forged approval therefore
        // never produces an approval event.
        const approval = (restored.payload as any)?.cmq?.sourceEvidence?.approval;
        if (restored.approval === 'restored' && approval && inserted) {
          await this.audit.record(
            {
              workspaceId,
              actorUserId: userId,
              action: 'cmq.question_source_approval_restored',
              entity: 'question',
              entityId: questionId,
              metadata: {
                approvedBy: approval.by,
                approvedAt: approval.at,
                verdict: approval.verdict,
                contentFingerprint: approval.contentFingerprint
              }
            },
            tx
          );
        }
      }
      for (const row of rows(payload.games)) {
        const values = { ...row, id: moved(gameIds, row?.id), workspaceId };
        await assertRekeyTargetIsOwnCopy(WorkspaceGame, values, row?.id);
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(WorkspaceGame)
          .values(values)
          .orIgnore()
          .returning(['id'])
          .execute();
        summary.games += writtenRows(result);
      }
      for (const row of rows(payload.exams)) {
        const values = {
          ...row,
          id: moved(examIds, row?.id),
          workspaceId,
          // A restore never carries a publication.
          //
          // `status`, `publishedSnapshot` and `publishedAt` in the file are a
          // claim by whoever wrote it, and only a version-3 manifest is signed.
          // Spreading them in let an edited version-1/2 backup mint an exam that
          // is already `published` with content the publish gate never
          // approved: `exam_assignments` only checks `status === 'published'`
          // and an attempt is served from that snapshot, so the CMQ registry
          // read inside the publish transaction (`validatedRows`) never ran.
          // The restored exam is therefore a draft; publishing it again goes
          // through the endpoint that re-reads the registry, exactly as a
          // restored question comes back private and unapproved.
          status: 'draft',
          publishedSnapshot: null,
          publishedAt: null
        };
        await assertRekeyTargetIsOwnCopy(Exam, values, row?.id);
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(Exam)
          .values(values)
          .orIgnore()
          .returning(['id'])
          .execute();
        summary.exams += writtenRows(result);
      }
      for (const row of rows(payload.assignments)) {
        const values = {
          ...row,
          id: moved(assignmentIds, row?.id),
          examId: moved(examIds, row?.examId),
          classId: moved(classIds, row?.classId),
          workspaceId
        };
        await assertRekeyTargetIsOwnCopy(ExamAssignment, values, row?.id);
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(ExamAssignment)
          .values(values)
          .orIgnore()
          .returning(['id'])
          .execute();
        summary.assignments += writtenRows(result);
      }
      for (const row of rows(payload.attempts)) {
        const examId = moved(examIds, row?.examId);
        if (!examAllowed(examId)) {
          summary.rejected += 1;
          continue;
        }
        const values = {
          ...row,
          id: moved(attemptIds, row?.id),
          examId,
          assignmentId: moved(assignmentIds, row?.assignmentId),
          snapshot: remapSnapshot(row?.snapshot),
          workspaceId
        };
        await assertRekeyTargetIsOwnCopy(ExamAttempt, values, row?.id);
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(ExamAttempt)
          .values(values)
          .orIgnore()
          .returning(['id'])
          .execute();
        summary.attempts += writtenRows(result);
      }
      for (const row of rows(payload.grading)) {
        const attemptId = moved(attemptIds, row?.attemptId);
        if (!attemptAllowed(attemptId)) {
          summary.rejected += 1;
          continue;
        }
        const values = { ...row, id: moved(gradingIds, row?.id), attemptId, workspaceId };
        await assertRekeyTargetIsOwnCopy(GradingRecord, values, row?.id);
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(GradingRecord)
          .values(values)
          .orIgnore()
          .returning(['id'])
          .execute();
        summary.grading += writtenRows(result);
      }
      for (const row of rows(payload.results)) {
        const attemptId = moved(attemptIds, row?.attemptId);
        if (!attemptAllowed(attemptId)) {
          summary.rejected += 1;
          continue;
        }
        // A published result must belong to the same student as its attempt.
        const attempt = await tx.findOne(ExamAttempt, { where: { id: String(attemptId) } });
        if (attempt && row?.studentId && String(row.studentId) !== String(attempt.studentId)) {
          summary.rejected += 1;
          continue;
        }
        const values = {
          ...row,
          id: moved(resultIds, row?.id),
          attemptId,
          // A published result also names its exam. The exam may have been
          // re-keyed like every other row, so the reference follows it: leaving
          // the file's id in place would point this workspace's result at
          // another workspace's exam row.
          examId: moved(examIds, row?.examId),
          workspaceId
        };
        await assertRekeyTargetIsOwnCopy(PublishedResult, values, row?.id);
        const result = await tx
          .createQueryBuilder()
          .insert()
          .into(PublishedResult)
          .values(values)
          .orIgnore()
          .returning(['id'])
          .execute();
        summary.results += writtenRows(result);
      }

      // Student answers are the grading evidence: an attempt without them looks
      // restored but its sheet is empty, and a resumed or re-graded paper loses
      // everything the student wrote. The export has always carried them; the
      // import used to drop them. A backup made before this fix simply has no
      // `answers` key, which is a no-op here and never deletes anything.
      const candidates: { attemptId: string; questionId: string; answer: unknown; flagged: boolean }[] = [];
      const seen = new Set<string>();
      for (const row of rows(payload.answers)) {
        const answer = importAnswer(row);
        if (!answer) {
          summary.rejected += 1;
          continue;
        }
        // An answer to a re-keyed question or attempt follows it to its new id,
        // so no answer in this workspace can point at another workspace's row.
        if (rekeyedQuestionIds.has(answer.questionId)) answer.questionId = rekeyedQuestionIds.get(answer.questionId)!;
        if (attemptIds.has(answer.attemptId)) answer.attemptId = attemptIds.get(answer.attemptId)!;
        const key = `${answer.attemptId}:${answer.questionId}`;
        // One answer per (attempt, question) is the sheet's own invariant; a
        // duplicate inside the file is skipped instead of aborting the import.
        if (seen.has(key)) {
          summary.rejected += 1;
          continue;
        }
        seen.add(key);
        candidates.push(answer);
      }
      if (candidates.length) {
        // Ownership is read back from the database after the inserts above, so
        // an id that already belongs to another workspace (and was therefore
        // not inserted here) can never receive an answer.
        const ownedAttempts = await tx.find(ExamAttempt, {
          where: { workspaceId, id: In(Array.from(new Set(candidates.map((row) => row.attemptId)))) },
          select: ['id', 'snapshot']
        });
        const snapshotQuestions = new Map<string, Set<string>>(
          ownedAttempts.map((attempt) => {
            const snapshot: any = attempt.snapshot || {};
            return [attempt.id, new Set((snapshot.questions || []).map((question: any) => String(question?.id ?? '')))];
          })
        );
        const ownedQuestions = new Set(
          (
            await tx.find(Question, {
              where: { workspaceId, id: In(Array.from(new Set(candidates.map((row) => row.questionId)))) },
              select: ['id']
            })
          ).map((question) => question.id)
        );
        const allowed = candidates.filter((row) => {
          const snapshot = snapshotQuestions.get(row.attemptId);
          // A question may have left the bank after the exam was taken; the
          // attempt's immutable snapshot still names it, and the answer belongs
          // to that snapshot question either way.
          return !!snapshot && (ownedQuestions.has(row.questionId) || snapshot.has(row.questionId));
        });
        summary.rejected += candidates.length - allowed.length;
        // Bounded batches keep a large backup from becoming one huge statement;
        // the unique (attempt, question) constraint makes re-import idempotent
        // and leaves an answer already on the server untouched.
        for (let index = 0; index < allowed.length; index += 500) {
          const result = await tx
            .createQueryBuilder()
            .insert()
            .into(ExamAnswer)
            .values(allowed.slice(index, index + 500))
            .orIgnore()
            // Only rows the conflict clause let through come back, so the
            // summary reports what this import actually restored.
            .returning(['id'])
            .execute();
          summary.answers += Array.isArray(result.raw) ? result.raw.length : result.identifiers.length;
        }
      }
    });

    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'workspace.imported',
      entity: 'workspace',
      entityId: workspaceId,
      metadata: summary
    });
    return { imported: summary };
  }

  @Get('workspaces/:workspaceId/audit')
  async auditLog(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Query('limit') limit?: string) {
    await this.access.requireMember(teacher(principal), workspaceId);
    return this.audit.list(workspaceId, Number(limit) || 100);
  }
}
