import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Repository } from 'typeorm';
import {
  Exam,
  ExamAnswer,
  ExamAssignment,
  ExamAttempt,
  ExamQuestion,
  GradingRecord,
  PublishedResult,
  Student,
  ClassRoom
} from '../../database/entities';
import { errors } from '../../common/errors';
import { listResponse, ListWindow, parseListWindow } from '../../common/pagination';
import { shared } from '../../shared/engine';
import { AuditService } from '../audit/audit.service';
import { WorkspaceAccess } from '../workspaces/access.service';
import { contextFor, eligibleFor, operationalContexts, studentContexts } from '../auth/student-identity';
import {
  ExamSnapshot,
  correctAnswerText,
  ensureSnapshotRightIds,
  findSnapshotQuestion,
  studentAnswerText,
  toStudentSnapshot
} from '../exams/snapshot';

const U = shared.util;

@Injectable()
export class AttemptsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly access: WorkspaceAccess,
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>,
    @InjectRepository(ExamAnswer) private readonly answers: Repository<ExamAnswer>,
    @InjectRepository(ExamAssignment) private readonly assignments: Repository<ExamAssignment>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>,
    @InjectRepository(GradingRecord) private readonly grading: Repository<GradingRecord>,
    @InjectRepository(PublishedResult) private readonly results: Repository<PublishedResult>
  ) {}

  // ------------------------------------------------------------- student side

  async listStudentAssignments(studentId: string) {
    const student = await this.requireStudent(studentId);
    // A global student may belong to several teachers; every active membership
    // with a valid class is a source of assignments, and each one is checked
    // separately. A membership whose class is missing or archived contributes
    // nothing, so the list never offers an exam the student cannot start.
    const contexts = await operationalContexts(this.dataSource, await studentContexts(this.dataSource, student.id));
    const workspaceIds = contexts.map((context) => context.workspaceId);
    if (!workspaceIds.length) return [];
    const rows = await this.assignments.find({ where: { workspaceId: In(workspaceIds), active: true } });
    const visible = rows.filter((row) => eligibleFor(row, student.id, contexts));
    if (!visible.length) return [];
    const now = new Date();
    // Batched lookups: the previous shape ran one exam, one attempt, one
    // grading and one result query per assignment, so a student with 40
    // assignments issued ~160 queries on every portal load. Four queries total
    // now, and the result is identical: same rows, same order, same fields.
    const examRows = await this.exams.find({ where: { id: In(Array.from(new Set(visible.map((row) => row.examId)))) } });
    const examById = new Map(examRows.map((exam) => [exam.id, exam]));
    const published = visible.filter((row) => {
      const exam = examById.get(row.examId);
      return !!exam && exam.status === 'published';
    });
    const attemptRows = published.length
      ? await this.attempts.find({ where: { assignmentId: In(published.map((row) => row.id)), studentId: student.id } })
      : [];
    const attemptByAssignment = new Map(attemptRows.map((attempt) => [attempt.assignmentId, attempt]));
    const attemptIds = attemptRows.map((attempt) => attempt.id);
    const records = attemptIds.length ? await this.grading.find({ where: { attemptId: In(attemptIds) } }) : [];
    const recordByAttempt = new Map(records.map((record) => [record.attemptId, record]));
    const releasedRows = attemptIds.length
      ? await this.results.find({ where: { attemptId: In(attemptIds), withdrawnAt: IsNull() } })
      : [];
    const releasedByAttempt = new Map(releasedRows.map((row) => [row.attemptId, row]));
    const out: any[] = [];
    for (const row of published) {
      const exam = examById.get(row.examId);
      if (!exam) continue;
      const attempt = attemptByAssignment.get(row.id) || null;
      const submission = attempt ? recordByAttempt.get(attempt.id) || null : null;
      const released = attempt ? releasedByAttempt.get(attempt.id) || null : null;
      out.push({
        assignmentId: row.id,
        workspaceId: row.workspaceId,
        examId: exam.id,
        examTitle: exam.title,
        type: exam.type,
        duration: exam.durationMinutes,
        dueAt: row.dueAt,
        closed: !!(row.dueAt && row.dueAt.getTime() <= now.getTime()),
        attemptId: attempt?.id || null,
        attemptStatus: attempt?.status || null,
        expiresAt: attempt?.expiresAt || null,
        gradingStatus: submission?.status || null,
        // The student may only see a score once the teacher released it.
        released: !!released,
        canStart: !attempt && !(row.dueAt && row.dueAt.getTime() <= now.getTime()),
        canResume: !!attempt && attempt.status === 'in_progress'
      });
    }
    return out;
  }

  async start(studentId: string, assignmentId: string) {
    const student = await this.requireStudent(studentId);
    const contexts = await studentContexts(this.dataSource, student.id);
    const assignment = await this.assignments.findOne({ where: { id: assignmentId } });
    if (!assignment || !contextFor(contexts, assignment.workspaceId) || !assignment.active) {
      throw errors.notFound('این آزمون برای شما تخصیص نیافته است.');
    }
    const eligible = eligibleFor(assignment, student.id, contexts);
    if (!eligible) throw errors.forbidden('این آزمون برای شما تخصیص نیافته است.');

    // The membership is real, but a class-less or archived-class membership is
    // not a valid class for the operational paths (Xdars decision 7). This is
    // the API boundary, not a hidden button: an assignment that targets the
    // student directly still cannot be started from this state.
    const operational = await operationalContexts(this.dataSource, [contextFor(contexts, assignment.workspaceId)!]);
    if (!operational.length) throw errors.classRequired();

    const exam = await this.exams.findOne({ where: { id: assignment.examId } });
    if (!exam || exam.status !== 'published' || !exam.publishedSnapshot) throw errors.conflict('آزمون در دسترس نیست.');
    // A snapshot published before the right column had its own id is re-keyed
    // for this attempt, so the answer key never travels to the student.
    const snapshot = ensureSnapshotRightIds(exam.publishedSnapshot as unknown as ExamSnapshot);

    const existing = await this.attempts.findOne({ where: { assignmentId, studentId: student.id } });
    if (existing) return this.answerForExistingAttempt(existing);

    const now = new Date();
    if (assignment.dueAt && now.getTime() >= assignment.dueAt.getTime()) {
      throw errors.expired('مهلت شرکت در این آزمون به پایان رسیده است.');
    }
    const durationMs = (Number(exam.durationMinutes) || 0) * 60000;
    // The assignment deadline is a hard stop: an attempt started moments before
    // it must not keep running for the full duration past the teacher's due date.
    let expiresAt = durationMs > 0 ? new Date(now.getTime() + durationMs) : assignment.dueAt || null;
    if (assignment.dueAt && (!expiresAt || assignment.dueAt.getTime() < expiresAt.getTime())) expiresAt = assignment.dueAt;

    let attempt: ExamAttempt;
    try {
      attempt = await this.attempts.save({
        workspaceId: assignment.workspaceId,
        assignmentId,
        examId: exam.id,
        studentId: student.id,
        status: 'in_progress',
        startedAt: now,
        expiresAt,
        lastSeenAt: now,
        submittedAt: null,
        snapshot: snapshot as any
      });
    } catch (error: any) {
      // Two simultaneous starts race between the lookup above and this insert
      // (a double tap, a retry after a slow response). The unique
      // (assignment_id, student_id) key lets exactly one row win; the loser used
      // to surface that violation as a generic 409 "database constraint" error,
      // which told the student nothing and broke the panel. It now answers about
      // the row that won, exactly like a request that arrived after it.
      if (error?.code !== '23505') throw error;
      const winner = await this.attempts.findOne({ where: { assignmentId, studentId: student.id } });
      if (!winner) throw error;
      return this.answerForExistingAttempt(winner);
    }
    await this.audit.record({
      workspaceId: assignment.workspaceId,
      actorStudentId: student.id,
      action: 'attempt.started',
      entity: 'attempt',
      entityId: attempt.id
    });
    return { resumed: false, attempt: await this.attemptView(attempt) };
  }

  /**
   * The single answer for a student who already has an attempt on this
   * assignment: resume it while it runs, report an expired one, and refuse a
   * second participation otherwise. `start` reaches this both from its own
   * lookup and from the unique-violation path of a simultaneous start, so the
   * two can never answer differently.
   */
  private async answerForExistingAttempt(existing: ExamAttempt): Promise<any> {
    if (existing.status === 'in_progress') {
      const state = await this.expireIfNeeded(existing);
      if (state.expired) return { expired: true, attemptId: existing.id };
      return { resumed: true, attempt: await this.attemptView(existing) };
    }
    throw errors.conflict('شما قبلاً در این آزمون شرکت کرده‌اید.', { attemptId: existing.id, status: existing.status });
  }

  async getAttempt(studentId: string, attemptId: string) {
    const student = await this.requireStudent(studentId);
    const attempt = await this.requireOwnedAttempt(studentId, attemptId);
    const state = await this.expireIfNeeded(attempt);
    if (state.expired) {
      return { expired: true, status: 'expired', attemptId: attempt.id, serverNow: new Date().toISOString() };
    }
    return this.attemptView(state.attempt);
  }

  async saveAnswer(studentId: string, attemptId: string, questionId: string, value: unknown) {
    await this.requireStudent(studentId);
    const attempt = await this.requireOwnedAttempt(studentId, attemptId);
    if (attempt.status !== 'in_progress') throw errors.conflict('این آزمون ارسال شده و قابل ویرایش نیست.');

    const state = await this.expireIfNeeded(attempt);
    if (state.expired) throw errors.expired();

    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    const question = findSnapshotQuestion(snapshot, questionId);
    if (!question) throw errors.validation('سؤال در این آزمون وجود ندارد.');
    const answer = this.validateAnswer(question as any, value);

    await this.dataSource.transaction(async (tx) => {
      // Upsert on the (attempt, question) unique key: two simultaneous saves of
      // the same question (a double tap, a retry) both succeed, last value wins,
      // instead of one of them failing on the key.
      await tx.query(
        `INSERT INTO exam_answers (attempt_id, question_id, answer, flagged)
         VALUES ($1, $2, $3::jsonb, false)
         ON CONFLICT ON CONSTRAINT answers_attempt_question_uq
         DO UPDATE SET answer = EXCLUDED.answer, updated_at = now()`,
        [attemptId, questionId, JSON.stringify(answer === undefined ? null : answer)]
      );
      await tx.update(ExamAttempt, { id: attemptId }, { lastSeenAt: new Date(), updatedAt: new Date() });
    });

    return { savedAt: new Date().toISOString(), value: answer };
  }

  async setFlag(studentId: string, attemptId: string, questionId: string, flagged: boolean) {
    await this.requireStudent(studentId);
    const attempt = await this.requireOwnedAttempt(studentId, attemptId);
    if (attempt.status !== 'in_progress') throw errors.conflict('این آزمون ارسال شده است.');
    const state = await this.expireIfNeeded(attempt);
    if (state.expired) throw errors.expired();
    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    if (!findSnapshotQuestion(snapshot, questionId)) throw errors.validation('سؤال در این آزمون وجود ندارد.');

    // Same upsert as saveAnswer: flagging a question that a save is creating
    // at the same moment must not fail on the (attempt, question) key.
    await this.dataSource.query(
      `INSERT INTO exam_answers (attempt_id, question_id, answer, flagged)
       VALUES ($1, $2, NULL, $3)
       ON CONFLICT ON CONSTRAINT answers_attempt_question_uq
       DO UPDATE SET flagged = EXCLUDED.flagged, updated_at = now()`,
      [attemptId, questionId, flagged]
    );
    return { questionId, flagged };
  }

  async submit(studentId: string, attemptId: string) {
    await this.requireStudent(studentId);
    const attempt = await this.requireOwnedAttempt(studentId, attemptId);

    if (attempt.status !== 'in_progress') {
      const record = await this.grading.findOne({ where: { attemptId } });
      return { duplicate: true, status: attempt.status, submission: record ? this.teacherSummary(record) : null };
    }

    const state = await this.expireIfNeeded(attempt);
    if (state.expired) {
      const record = await this.grading.findOne({ where: { attemptId } });
      return { expired: true, duplicate: false, status: 'expired', submission: record ? this.teacherSummary(record) : null };
    }

    // The claim inside gradeAttempt makes the in_progress → submitted
    // transition atomic, so two simultaneous submits grade the sheet once.
    const graded = await this.gradeAttempt(attempt, { finalize: false, claim: true });
    if (!graded) {
      const fresh = await this.attempts.findOne({ where: { id: attempt.id } });
      const record = await this.grading.findOne({ where: { attemptId } });
      return {
        duplicate: true,
        status: fresh ? fresh.status : 'submitted',
        submission: record ? this.teacherSummary(record) : null
      };
    }
    return { duplicate: false, expired: false, status: graded.status, submission: this.studentSubmission(graded) };
  }

  async getResult(studentId: string, attemptId: string) {
    await this.requireStudent(studentId);
    const attempt = await this.requireOwnedAttempt(studentId, attemptId);
    const released = await this.activeResult(attemptId);
    if (released) {
      // Results released before the readable-answer projection was added still
      // carry raw values; render their wording at read time from the snapshot.
      const snapshot = attempt.snapshot as unknown as ExamSnapshot;
      const payload: any = released.payload || {};
      const answers = (payload.answers || []).map((row: any) => {
        const question = findSnapshotQuestion(snapshot, row.questionId);
        return {
          ...row,
          // Results released before formulas travelled in the payload are
          // completed from the snapshot at read time, exactly like answerText.
          formulas: Array.isArray(row.formulas)
            ? row.formulas
            : Array.isArray(question?.formulas)
              ? question.formulas.slice()
              : [],
          answerText:
            row.answerText != null ? row.answerText : studentAnswerText(question as any, row.answer)
        };
      });
      return { released: true, result: { ...payload, answers } };
    }

    const record = await this.grading.findOne({ where: { attemptId } });
    const exam = await this.exams.findOne({ where: { id: attempt.examId } });
    const settings: any = exam?.settings || {};
    const base: any = {
      released: false,
      status: record?.status || (attempt.status === 'in_progress' ? 'in_progress' : 'submitted'),
      submittedAt: attempt.submittedAt,
      message: 'نتیجه پس از تأیید معلم منتشر می‌شود.'
    };
    if (settings.showScoreBeforeRelease && record) {
      base.score = Number(record.total);
      base.total = Number(record.maxScore);
      base.percentage = Number(record.maxScore) > 0 ? U.roundTo((Number(record.total) / Number(record.maxScore)) * 100, 1) : 0;
    }
    return base;
  }

  // ------------------------------------------------------------- teacher side

  /**
   * The teacher's answer-sheet list for one exam.
   *
   * `?page`/`?pageSize` opt into the shared paginated envelope; without them
   * the route answers with the bare array it always did. `started_at` alone is
   * not a total order — several students can start in the same millisecond — so
   * `id` is the tiebreaker: without it a page cut from the list could repeat or
   * drop an attempt between two requests. The batched lookups below are
   * unchanged, so one page costs the same however many attempts the exam has.
   */
  async listSubmissions(userId: string, examId: string, window: ListWindow) {
    const exam = await this.requireExam(userId, examId);
    const { rows, total } = await this.submissionPage(exam.id, window);
    return listResponse(rows, total, window);
  }

  /** One page of attempts plus the total the envelope reports. */
  private async submissionPage(examId: string, window?: ListWindow) {
    const qb = this.attempts
      .createQueryBuilder('attempt')
      .where('attempt.exam_id = :examId', { examId })
      .orderBy('attempt.started_at', 'DESC')
      .addOrderBy('attempt.id', 'DESC');
    let attempts: ExamAttempt[];
    let total = 0;
    if (window && window.paginated) {
      qb.skip(window.skip).take(window.take);
      [attempts, total] = await qb.getManyAndCount();
    } else {
      // Legacy shape: the caller sent no paging parameters and keeps the whole
      // list, exactly as before.
      attempts = await qb.getMany();
    }
    return { rows: await this.submissionViews(attempts), total };
  }

  /** The projection for one set of attempts, in a fixed number of queries. */
  private async submissionViews(attempts: ExamAttempt[]) {
    if (!attempts.length) return [];
    // Batched lookups: the previous shape ran a student, a grading and a result
    // query per attempt, so a 60-student exam issued ~180 queries every time the
    // teacher opened the results list. Four queries total now, and the response
    // is identical: same rows, same order, same fields.
    const attemptIds = attempts.map((attempt) => attempt.id);
    const [studentRows, recordRows, releasedRows] = await Promise.all([
      this.students.find({ where: { id: In(Array.from(new Set(attempts.map((attempt) => attempt.studentId)))) } }),
      this.grading.find({ where: { attemptId: In(attemptIds) } }),
      this.results.find({ where: { attemptId: In(attemptIds), withdrawnAt: IsNull() } })
    ]);
    const studentById = new Map(studentRows.map((student) => [student.id, student]));
    const recordByAttempt = new Map(recordRows.map((record) => [record.attemptId, record]));
    const releasedByAttempt = new Map(releasedRows.map((row) => [row.attemptId, row]));
    const out: any[] = [];
    for (const attempt of attempts) {
      const student = studentById.get(attempt.studentId);
      const record = recordByAttempt.get(attempt.id);
      const released = releasedByAttempt.get(attempt.id);
      out.push({
        attemptId: attempt.id,
        studentId: attempt.studentId,
        studentName: student?.fullName || '',
        studentCode: student?.code || '',
        status: attempt.status,
        startedAt: attempt.startedAt,
        submittedAt: attempt.submittedAt,
        expiresAt: attempt.expiresAt,
        gradingStatus: record?.status || null,
        score: record ? Number(record.total) : null,
        total: record ? Number(record.maxScore) : null,
        pendingManual: record?.status === 'pending_manual',
        released: !!released
      });
    }
    return out;
  }

  async getSubmission(userId: string, attemptId: string) {
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('پاسخ‌برگ پیدا نشد.');
    await this.access.requireMember(userId, attempt.workspaceId);
    const record = await this.grading.findOne({ where: { attemptId } });
    const student = await this.students.findOne({ where: { id: attempt.studentId } });
    const exam = await this.exams.findOne({ where: { id: attempt.examId } });
    const released = await this.activeResult(attemptId);
    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    const details: any = record?.details || {};
    return {
      attemptId: attempt.id,
      examId: attempt.examId,
      examTitle: exam?.title || snapshot.title,
      studentId: attempt.studentId,
      studentName: student?.fullName || '',
      studentCode: student?.code || '',
      status: attempt.status,
      startedAt: attempt.startedAt,
      submittedAt: attempt.submittedAt,
      expiresAt: attempt.expiresAt,
      score: record ? Number(record.total) : null,
      autoScore: record ? Number(record.autoScore) : null,
      manualScore: record ? Number(record.manualScore || 0) : null,
      total: record ? Number(record.maxScore) : snapshot.totalScore,
      gradingStatus: record?.status || null,
      released: !!released,
      releasedAt: released?.releasedAt || null,
      questions: (details.questions || []).map((row: any) => {
        const question = findSnapshotQuestion(snapshot, row.questionId);
        return {
          ...row,
          // The snapshot is the authority for the formula sources, so sheets
          // graded before this projection existed still show their formulas.
          formulas: Array.isArray(question?.formulas)
            ? question.formulas.slice()
            : Array.isArray(row.formulas)
              ? row.formulas.slice()
              : [],
          // The raw stored answer (option index, boolean, pair map) means
          // nothing to a teacher; send the wording the student saw.
          answerText: studentAnswerText(question as any, row.answer),
          correctAnswer: correctAnswerText(question as any)
        };
      })
    };
  }

  async grade(userId: string, attemptId: string, scores: Record<string, unknown>, feedback?: string) {
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('پاسخ‌برگ پیدا نشد.');
    await this.access.requireManager(userId, attempt.workspaceId);
    const record = await this.grading.findOne({ where: { attemptId } });
    if (!record) throw errors.conflict('این پاسخ‌برگ هنوز تصحیح خودکار نشده است.');
    if (record.status === 'finalized') throw errors.conflict('این پاسخ‌برگ نهایی شده است.');

    const details: any = record.details || {};
    const questions: any[] = (details.questions || []).map((row: any) => ({ ...row }));
    const map = scores || {};

    for (const key of Object.keys(map)) {
      const index = Number(key);
      const row = questions[index];
      if (!row) throw errors.validation('شماره سؤال نامعتبر است.');
      if (!row.requiresManual) throw errors.validation('این سؤال خودکار تصحیح شده و نمره دستی نمی‌پذیرد.');
      const raw = map[key];
      if (raw === '' || raw === null || raw === undefined) {
        row.teacherScore = null;
        row.earned = 0;
        continue;
      }
      const value = Number(raw);
      if (!Number.isFinite(value)) throw errors.validation('نمره واردشده عددی نیست.');
      if (value < 0 || value > Number(row.points)) {
        throw errors.validation(`نمره سؤال باید بین صفر و ${U.faNum(row.points)} باشد.`);
      }
      // The manual score is kept exact; only the aggregate below is rounded,
      // so awarding the full points is never shaved by a cent.
      row.teacherScore = value;
      row.earned = value;
    }
    if (typeof feedback === 'string') {
      questions.forEach((row) => {
        row.feedback = feedback;
      });
    }

    const pending = questions.filter((row) => row.requiresManual && row.teacherScore == null).length;
    const autoScore = U.roundTo(U.sum(questions.filter((row) => !row.requiresManual), (row: any) => Number(row.earned) || 0), 2);
    const manualScore = U.roundTo(U.sum(questions.filter((row) => row.requiresManual), (row: any) => Number(row.teacherScore) || 0), 2);
    const total = Math.min(Number(record.maxScore), U.roundTo(autoScore + manualScore, 2));

    await this.grading.update(
      { id: record.id },
      {
        autoScore: String(autoScore),
        manualScore: String(manualScore),
        total: String(total),
        status: pending > 0 ? 'pending_manual' : 'graded',
        details: { ...details, questions },
        gradedBy: userId,
        updatedAt: new Date()
      }
    );
    await this.audit.record({
      workspaceId: attempt.workspaceId,
      actorUserId: userId,
      action: 'grading.saved',
      entity: 'attempt',
      entityId: attemptId,
      metadata: { pending }
    });
    return this.getSubmission(userId, attemptId);
  }

  async finalize(userId: string, attemptId: string) {
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('پاسخ‌برگ پیدا نشد.');
    await this.access.requireManager(userId, attempt.workspaceId);
    const record = await this.grading.findOne({ where: { attemptId } });
    if (!record) throw errors.conflict('این پاسخ‌برگ تصحیح نشده است.');
    if (record.status === 'finalized') return this.getSubmission(userId, attemptId);

    const details: any = record.details || {};
    const pending = (details.questions || []).filter((row: any) => row.requiresManual && row.teacherScore == null);
    if (pending.length) throw errors.conflict('پیش از نهایی‌سازی، نمره همه سؤال‌های دستی را ثبت کنید.');

    const total = Math.min(Number(record.maxScore), Number(record.total));
    await this.grading.update(
      { id: record.id },
      { status: 'finalized', total: String(U.roundTo(total, 2)), finalizedAt: new Date(), gradedBy: userId, updatedAt: new Date() }
    );
    await this.attempts.update({ id: attemptId }, { status: 'graded', updatedAt: new Date() });
    await this.audit.record({ workspaceId: attempt.workspaceId, actorUserId: userId, action: 'grading.finalized', entity: 'attempt', entityId: attemptId });
    return this.getSubmission(userId, attemptId);
  }

  async release(userId: string, attemptId: string) {
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('پاسخ‌برگ پیدا نشد.');
    await this.access.requireManager(userId, attempt.workspaceId);
    const record = await this.grading.findOne({ where: { attemptId } });
    if (!record) throw errors.conflict('این پاسخ‌برگ تصحیح نشده است.');
    if (record.status !== 'finalized') throw errors.conflict('پیش از انتشار نتیجه، پاسخ‌برگ را نهایی کنید.');

    // A withdrawn snapshot (the sheet was reopened) is refreshed in place when
    // it is released again, so the row and its release history are kept.
    const existing = await this.results.findOne({ where: { attemptId } });
    if (existing && !existing.withdrawnAt) return { released: true, result: existing.payload };

    const exam = await this.exams.findOne({ where: { id: attempt.examId } });
    const settings: any = exam?.settings || {};
    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    const details: any = record.details || {};
    const questions = (details.questions || []).map((row: any) => {
      const question = findSnapshotQuestion(snapshot, row.questionId);
      const out: any = {
        questionId: row.questionId,
        text: row.text,
        type: row.type,
        points: Number(row.points),
        // The formula sources were on screen during the attempt, so they are
        // released with the question itself. The answer key stays behind the
        // releaseAnswers setting below.
        formulas: Array.isArray(question?.formulas)
          ? question.formulas.slice()
          : Array.isArray(row.formulas)
            ? row.formulas.slice()
            : [],
        answer: row.answer,
        answerText: studentAnswerText(question as any, row.answer),
        earned: Number(row.earned),
        isCorrect: row.isCorrect,
        requiresManual: !!row.requiresManual,
        teacherScore: row.teacherScore,
        feedback: row.feedback || ''
      };
      if (settings.releaseAnswers !== false) out.correctAnswer = correctAnswerText(question as any);
      if (settings.releaseExplanation !== false && question?.explanation) out.explanation = question.explanation;
      return out;
    });

    const total = Number(record.maxScore);
    const payload = {
      attemptId,
      examId: attempt.examId,
      examTitle: snapshot.title,
      studentId: attempt.studentId,
      score: Number(record.total),
      total,
      percentage: total > 0 ? U.roundTo((Number(record.total) / total) * 100, 1) : 0,
      releasedAt: new Date().toISOString(),
      answers: questions
    };

    if (existing) {
      await this.results.update(
        { id: existing.id },
        { releasedBy: userId, releasedAt: new Date(), withdrawnAt: null, payload: payload as any }
      );
    } else {
      await this.results.insert({
        attemptId,
        workspaceId: attempt.workspaceId,
        examId: attempt.examId,
        studentId: attempt.studentId,
        releasedBy: userId,
        releasedAt: new Date(),
        payload: payload as any
      });
    }
    await this.audit.record({ workspaceId: attempt.workspaceId, actorUserId: userId, action: 'result.released', entity: 'attempt', entityId: attemptId });
    return { released: true, result: payload };
  }

  /**
   * Reopens a finalized answer sheet for editing, matching the offline
   * workspace. A published result is withdrawn (not deleted) so the student
   * stops seeing the old marks while the teacher edits; finalizing and
   * releasing again publishes the corrected marks. Only a manager of the
   * attempt's own workspace may reopen it.
   */
  async reopen(userId: string, attemptId: string) {
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('پاسخ‌برگ پیدا نشد.');
    await this.access.requireManager(userId, attempt.workspaceId);
    const record = await this.grading.findOne({ where: { attemptId } });
    if (!record) throw errors.conflict('این پاسخ‌برگ تصحیح نشده است.');
    if (record.status !== 'finalized') throw errors.conflict('این پاسخ‌برگ نهایی نشده است و از قبل قابل ویرایش است.');

    const details: any = record.details || {};
    const pending = (details.questions || []).filter((row: any) => row.requiresManual && row.teacherScore == null).length;
    const published = await this.activeResult(attemptId);
    const withdrawnAt = published ? new Date() : null;

    await this.dataSource.transaction(async (tx) => {
      await tx.update(
        GradingRecord,
        { id: record.id },
        {
          status: pending > 0 ? 'pending_manual' : 'graded',
          finalizedAt: null,
          gradedBy: userId,
          updatedAt: new Date()
        }
      );
      await tx.update(ExamAttempt, { id: attemptId }, { status: 'submitted', updatedAt: new Date() });
      if (published) {
        await tx.update(PublishedResult, { id: published.id }, { withdrawnAt });
      }
    });
    await this.audit.record({
      workspaceId: attempt.workspaceId,
      actorUserId: userId,
      action: 'grading.reopened',
      entity: 'attempt',
      entityId: attemptId,
      metadata: { wasReleased: !!published, releasedAt: published ? published.releasedAt : null, withdrawnAt: published ? withdrawnAt : null }
    });
    return this.getSubmission(userId, attemptId);
  }

  async report(userId: string, examId: string) {
    const exam = await this.requireExam(userId, examId);
    // The statistics cover the WHOLE exam, never just the page the teacher is
    // looking at. They are aggregated in SQL over every attempt, so paging the
    // answer sheets (or an exam larger than one page) cannot change the count of
    // participants, the number of graded sheets or the average.
    const [attemptTotals, gradingTotals, released] = await Promise.all([
      this.attempts
        .createQueryBuilder('attempt')
        .select('COUNT(*)', 'attempts')
        .where('attempt.exam_id = :examId', { examId: exam.id })
        .getRawOne<{ attempts: string }>(),
      this.grading
        .createQueryBuilder('g')
        .innerJoin(ExamAttempt, 'attempt', 'attempt.id = g.attempt_id')
        .select('COUNT(*)', 'graded')
        .addSelect('COALESCE(AVG(g.total), 0)', 'average')
        .addSelect("COUNT(*) FILTER (WHERE g.status = 'pending_manual')", 'pendingManual')
        .where('attempt.exam_id = :examId', { examId: exam.id })
        .getRawOne<{ graded: string; average: string; pendingManual: string }>(),
      this.results
        .createQueryBuilder('result')
        .innerJoin(ExamAttempt, 'attempt', 'attempt.id = result.attempt_id')
        .where('attempt.exam_id = :examId', { examId: exam.id })
        .andWhere('result.withdrawn_at IS NULL')
        .getCount()
    ]);
    const questions = await this.questionAnalytics(examId);
    // `rows` stays for clients written before the answer-sheet list was
    // paginated, but it is now the first page plus its own meta; the teacher UI
    // pages `/exams/:id/submissions` instead. It is never the source of the
    // statistics above.
    const rowsWindow = parseListWindow({ page: '1' });
    const page = await this.submissionPage(exam.id, rowsWindow);
    const graded = Number(gradingTotals?.graded) || 0;
    const average = graded ? U.roundTo(Number(gradingTotals?.average) || 0, 2) : 0;
    return {
      examId: exam.id,
      examTitle: exam.title,
      status: exam.status,
      attempts: Number(attemptTotals?.attempts) || 0,
      graded,
      pendingManual: Number(gradingTotals?.pendingManual) || 0,
      released,
      average,
      maxScore: exam.publishedSnapshot ? (exam.publishedSnapshot as any).totalScore : 0,
      questions,
      mostMissed: questions.filter((row: any) => row.incorrect > 0).slice(0, 5),
      mostCorrect: questions
        .filter((row: any) => row.correct > 0)
        .slice()
        .sort((a: any, b: any) => b.correct - a.correct || b.accuracy - a.accuracy)
        .slice(0, 5),
      rows: page.rows,
      rowsPage: rowsWindow.page,
      rowsPageSize: rowsWindow.pageSize,
      rowsTotal: page.total,
      rowsTotalPages: Math.max(1, Math.ceil(page.total / rowsWindow.pageSize))
    };
  }

  /**
   * Per-question analytics for one exam, aggregated only from persisted
   * grading records (the server-side result of each submitted answer sheet).
   * Manually graded questions are counted for participation but left out of
   * the accuracy ratio, since a teacher score is not a correct/incorrect flag.
   */
  private async questionAnalytics(examId: string) {
    // A grading record only exists once a submitted (or expired) answer sheet
    // was graded, so the records themselves are the source of truth here.
    const attempts = await this.attempts.find({ where: { examId } });
    const ids = attempts.map((row) => row.id);
    if (!ids.length) return [];
    const records = await this.grading.find({ where: { attemptId: In(ids) } });
    const byQuestion = new Map<string, any>();
    records.forEach((record) => {
      const details: any = record.details || {};
      const list = Array.isArray(details.questions) ? details.questions : [];
      list.forEach((question: any) => {
        const key = String(question.questionId || '');
        if (!key) return;
        if (!byQuestion.has(key)) {
          byQuestion.set(key, {
            questionId: key,
            text: question.text || '',
            type: question.type || '',
            points: Number(question.points) || 0,
            answered: 0,
            autoGraded: 0,
            correct: 0,
            incorrect: 0,
            earnedTotal: 0,
            accuracy: 0
          });
        }
        const entry = byQuestion.get(key);
        const answered = question.answer !== undefined && question.answer !== null && String(question.answer).trim() !== '';
        if (answered) entry.answered += 1;
        if (!question.requiresManual) {
          entry.autoGraded += 1;
          if (question.isCorrect === true) entry.correct += 1;
          else if (answered) entry.incorrect += 1;
        }
        entry.earnedTotal += Number(question.earned) || 0;
      });
    });
    return Array.from(byQuestion.values())
      .map((entry) => Object.assign(entry, {
        earnedTotal: U.roundTo(entry.earnedTotal, 2),
        accuracy: entry.autoGraded > 0 ? U.roundTo((entry.correct / entry.autoGraded) * 100, 1) : null
      }))
      .sort((a: any, b: any) => {
        const left = a.accuracy == null ? 101 : a.accuracy;
        const right = b.accuracy == null ? 101 : b.accuracy;
        return left - right;
      });
  }

  // ---------------------------------------------------------------- internals

  /** The published snapshot the student may currently see, if any. */
  private activeResult(attemptId: string) {
    return this.results.findOne({ where: { attemptId, withdrawnAt: IsNull() } });
  }

  private async requireStudent(studentId: string) {
    const student = await this.students.findOne({ where: { id: studentId } });
    if (!student || student.status !== 'active') throw errors.unauthorized('حساب دانش‌آموز فعال نیست.');
    return student;
  }

  private async requireOwnedAttempt(studentId: string, attemptId: string) {
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('آزمون در حال اجرا پیدا نشد.');
    if (attempt.studentId !== studentId) throw errors.forbidden('این آزمون متعلق به دانش‌آموز دیگری است.');
    return attempt;
  }

  private async requireExam(userId: string, examId: string) {
    const exam = await this.exams.findOne({ where: { id: examId } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    await this.access.requireMember(userId, exam.workspaceId);
    return exam;
  }

  private async attemptView(attempt: ExamAttempt) {
    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    const answers = await this.answers.find({ where: { attemptId: attempt.id } });
    const now = new Date();
    const remaining = attempt.expiresAt ? Math.max(0, Math.round((attempt.expiresAt.getTime() - now.getTime()) / 1000)) : null;
    return {
      id: attempt.id,
      status: attempt.status,
      startedAt: attempt.startedAt,
      expiresAt: attempt.expiresAt,
      serverNow: now.toISOString(),
      remainingSeconds: remaining,
      exam: toStudentSnapshot(snapshot),
      answers: answers.reduce((acc: any, row) => {
        if (row.answer !== null && row.answer !== undefined) acc[row.questionId] = row.answer;
        return acc;
      }, {}),
      flags: answers.filter((row) => row.flagged).map((row) => row.questionId)
    };
  }

  /** Server-authoritative expiry: never trusts a browser clock. */
  private async expireIfNeeded(attempt: ExamAttempt): Promise<{ expired: boolean; attempt: ExamAttempt }> {
    if (attempt.status !== 'in_progress') return { expired: false, attempt };
    const now = new Date();
    const effective = attempt.lastSeenAt && attempt.lastSeenAt.getTime() > now.getTime() ? attempt.lastSeenAt : now;
    if (attempt.expiresAt && attempt.expiresAt.getTime() <= effective.getTime()) {
      const fresh = await this.attempts.findOne({ where: { id: attempt.id } });
      if (fresh && fresh.status === 'in_progress') {
        const graded = await this.gradeAttempt(fresh, { finalize: false, expired: true, claim: true });
        if (!graded) {
          // A concurrent request finalized this attempt first; report its state.
          const current = await this.attempts.findOne({ where: { id: attempt.id } });
          if (current && current.status !== 'expired') return { expired: false, attempt: current };
        }
      }
      return { expired: true, attempt: fresh || attempt };
    }
    await this.attempts.update({ id: attempt.id }, { lastSeenAt: now });
    return { expired: false, attempt };
  }

  private async gradeAttempt(
    attempt: ExamAttempt,
    options: { finalize: boolean; expired?: boolean; claim?: boolean }
  ): Promise<GradingRecord | null> {
    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    const answers = await this.answers.find({ where: { attemptId: attempt.id } });
    const byQuestion = new Map(answers.map((row) => [row.questionId, row.answer]));

    const questions = (snapshot.questions || []).map((question, index) => {
      const raw = byQuestion.get(question.id);
      const result = shared.grading.gradeAnswer(question, raw, snapshot.gradingSettings);
      // The per-question score stays exact and a fully correct answer earns it
      // in full; only the aggregate is rounded below. Rounding each question
      // first would let a perfect paper fall short of the exam total whenever a
      // score has more than two decimals.
      const points = Number(question.points) || 0;
      return {
        questionId: question.id,
        text: question.text,
        type: question.type,
        points,
        // Formula sources are part of the question the student read; keeping
        // them on the graded row lets every grading and review surface typeset
        // them without re-reading the snapshot.
        formulas: Array.isArray(question.formulas) ? question.formulas.slice() : [],
        answer: raw === undefined || raw === null ? '' : raw,
        isCorrect: result.isCorrect,
        earned: result.isCorrect === true ? points : U.roundTo(result.earned, 2),
        teacherScore: null,
        feedback: '',
        requiresManual: result.requiresManual,
        order: index
      };
    });

    const autoScore = U.roundTo(U.sum(questions.filter((q) => !q.requiresManual), (q: any) => Number(q.earned) || 0), 2);
    const total = Math.min(Number(snapshot.totalScore) || 0, autoScore);
    const pending = questions.filter((q) => q.requiresManual).length;
    const status = pending > 0 ? 'pending_manual' : 'graded';
    const now = new Date();

    // `claim` makes finalizing a one-winner transition: the conditional update
    // only matches while the attempt is still in progress, so a second
    // simultaneous request leaves the winner's grading record untouched.
    let claimed = true;
    await this.dataSource.transaction(async (tx) => {
      if (options.claim) {
        const claim = await tx
          .createQueryBuilder()
          .update(ExamAttempt)
          .set({
            status: options.expired ? 'expired' : 'submitted',
            submittedAt: attempt.submittedAt || now,
            lastSeenAt: now,
            updatedAt: now
          })
          .where('id = :id AND status = :status', { id: attempt.id, status: 'in_progress' })
          .execute();
        if (!claim.affected) {
          claimed = false;
          return;
        }
      }
      const existing = await tx.findOne(GradingRecord, { where: { attemptId: attempt.id } });
      const values: any = {
        autoScore: String(autoScore),
        manualScore: '0',
        total: String(U.roundTo(total, 2)),
        maxScore: String(U.roundTo(Number(snapshot.totalScore) || 0, 2)),
        status,
        details: { questions, snapshotPublishedAt: snapshot.publishedAt },
        updatedAt: now
      };
      if (existing) await tx.update(GradingRecord, { id: existing.id }, values);
      else await tx.insert(GradingRecord, { attemptId: attempt.id, workspaceId: attempt.workspaceId, ...values });

      await tx.update(
        ExamAttempt,
        { id: attempt.id },
        {
          status: options.expired ? 'expired' : 'submitted',
          submittedAt: attempt.submittedAt || now,
          lastSeenAt: now,
          updatedAt: now
        }
      );
    });

    if (!claimed) return null;
    return this.grading.findOneOrFail({ where: { attemptId: attempt.id } });
  }

  private validateAnswer(question: any, value: unknown) {
    const type = question.type;
    if (type === 'mcq') {
      const index = Number(value);
      if (!Number.isInteger(index) || index < 0 || index >= (question.options || []).length) {
        throw errors.validation('گزینه انتخاب‌شده معتبر نیست.');
      }
      return index;
    }
    if (type === 'multi') {
      if (!Array.isArray(value)) throw errors.validation('پاسخ چندگزینه‌ای باید فهرست گزینه‌ها باشد.');
      const set = Array.from(new Set(value.map((item) => Number(item))));
      if (set.some((index) => !Number.isInteger(index) || index < 0 || index >= (question.options || []).length)) {
        throw errors.validation('یکی از گزینه‌های انتخاب‌شده معتبر نیست.');
      }
      return set.sort((a, b) => a - b);
    }
    if (type === 'tf') {
      if (typeof value !== 'boolean') throw errors.validation('پاسخ درست/نادرست باید بولی باشد.');
      return value;
    }
    if (type === 'tf_group') {
      const statements = Array.isArray(question.statements) ? question.statements : [];
      if (!Array.isArray(value) || statements.length < 3 || statements.length > 6 || value.length !== statements.length || value.some((item) => item !== null && typeof item !== 'boolean')) {
        throw errors.validation('پاسخ درست و نادرست چندعبارتی باید برای هر گزاره یک انتخاب درست، نادرست یا خالی داشته باشد.');
      }
      return value.slice();
    }
    if (type === 'matching') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw errors.validation('پاسخ تطبیق معتبر نیست.');
      const pairIds = new Set((question.pairs || []).map((pair: any) => pair.id));
      // Only a right-column id is a valid answer; the pair id keys the row.
      const rightIds = new Set(
        (question.pairs || []).map((pair: any) => shared.schema.matchingRightId(pair))
      );
      const out: Record<string, string> = {};
      for (const [key, target] of Object.entries(value as Record<string, unknown>)) {
        if (!pairIds.has(key) || typeof target !== 'string' || !rightIds.has(target)) {
          throw errors.validation('یکی از جفت‌های تطبیق معتبر نیست.');
        }
        out[key] = target;
      }
      return out;
    }
    if (type === 'numeric') {
      const parsed = shared.grading.parseNumericAnswer(value);
      if (parsed == null) throw errors.validation('پاسخ عددی معتبر نیست.');
      return String(value).slice(0, 60);
    }
    if (type === 'essay') {
      if (typeof value !== 'string') throw errors.validation('پاسخ تشریحی باید متن باشد.');
      if (value.length > 20000) throw errors.validation('متن پاسخ بیش از حد طولانی است.');
      return value;
    }
    if (type === 'fill' || type === 'short') {
      if (typeof value !== 'string') throw errors.validation('پاسخ باید متن باشد.');
      if (value.length > 2000) throw errors.validation('متن پاسخ بیش از حد طولانی است.');
      return value;
    }
    throw errors.validation('نوع سؤال پشتیبانی نمی‌شود.');
  }

  private teacherSummary(record: GradingRecord) {
    return {
      attemptId: record.attemptId,
      status: record.status,
      score: Number(record.total),
      total: Number(record.maxScore)
    };
  }

  private studentSubmission(record: GradingRecord) {
    const details: any = record.details || {};
    return {
      attemptId: record.attemptId,
      status: record.status,
      pendingManual: (details.questions || []).filter((row: any) => row.requiresManual).length,
      message:
        record.status === 'pending_manual'
          ? 'پاسخ‌های شما ثبت شد. سؤال‌های تشریحی پس از تصحیح معلم نمره می‌گیرند.'
          : 'پاسخ‌های شما ثبت شد. نتیجه پس از انتشار معلم نمایش داده می‌شود.'
    };
  }
}
