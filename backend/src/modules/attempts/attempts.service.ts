import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, Repository } from 'typeorm';
import {
  Exam,
  ExamAnswer,
  ExamAssignment,
  ExamAttempt,
  ExamProctoringEvent,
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
  AttemptMeta,
  ExamSnapshot,
  attemptSettingsOf,
  correctAnswerText,
  ensureSnapshotRightIds,
  findSnapshotQuestion,
  studentAnswerText,
  toStudentSnapshot,
  withAttemptSettings
} from '../exams/snapshot';
import { EffectiveExamSettings } from '../exams/exam-settings';
import { shuffledIds } from '../exams/attempt-order';

const U = shared.util;

/**
 * The longest teacher note this API stores. Longer text is refused with a
 * message, never cut short, so a stored note is always the whole note.
 */
const FEEDBACK_MAX_LENGTH = 2000;

/**
 * The monitoring events one attempt may store. A browser that loses and regains
 * its connection in a loop, or a hand-written request, must not be able to fill
 * the table: past this many events the attempt simply stops recording. The
 * teacher still sees everything that was recorded before the cap.
 */
const PROCTORING_MAX_EVENTS = 200;

/**
 * When the teacher's sheet raises a flag beside the monitoring summary. These
 * are *attention* thresholds, never a verdict: a student who left the tab twice
 * for a minute is not accused of anything, and nothing in the system marks a
 * student dishonest from these numbers.
 */
export const PROCTORING_ALERT_THRESHOLDS = {
  tabHidden: 4,
  paste: 3,
  awayMs: 120000,
  violations: 1
};

/** The monitoring events a student's browser may report. */
const PROCTORING_CLIENT_KINDS = new Set([
  'tab_hidden',
  'tab_visible',
  'window_blur',
  'window_focus',
  'paste',
  'offline',
  'online'
]);

/** Events the server records itself when a write is refused. */
const PROCTORING_SERVER_KINDS = new Set(['navigation_violation', 'late_answer']);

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
    @InjectRepository(PublishedResult) private readonly results: Repository<PublishedResult>,
    @InjectRepository(ExamProctoringEvent) private readonly proctoring: Repository<ExamProctoringEvent>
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
    // The effective settings and this student's question order are decided once,
    // here, and frozen inside the attempt's own snapshot: a later edit to the
    // exam, a re-publish, a refresh or a resume can never change them. The
    // shuffle moves whole questions only — options, points, the answer key and
    // the statements inside a grouped question keep their own order.
    const settings = attemptSettingsOf(snapshot);
    const questionOrder = settings.shuffleQuestions
      ? shuffledIds((snapshot.questions || []).map((question) => question.id))
      : (snapshot.questions || []).map((question) => question.id);
    const attemptSnapshot = withAttemptSettings(snapshot, settings, questionOrder);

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
        snapshot: attemptSnapshot as any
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
    if (state.expired) {
      // A late answer never reaches the sheet. The refusal is the same whether
      // or not the exam monitors behaviour; the evidence is recorded only when
      // it does.
      await this.recordEvent(attempt, 'late_answer', null);
      throw errors.expired();
    }

    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    const settings = attemptSettingsOf(snapshot);
    const question = findSnapshotQuestion(snapshot, questionId);
    if (!question) throw errors.validation('سؤال در این آزمون وجود ندارد.');
    // The position is read from the attempt's own frozen order, so the rule
    // holds whatever the browser sent and however the questions were shuffled.
    const index = Math.max(
      0,
      (snapshot.questions || []).findIndex((row) => row.id === questionId)
    );
    const furthest = this.furthestIndex(attempt, snapshot);
    if (!settings.allowPreviousQuestion && index < furthest) {
      await this.recordEvent(attempt, 'navigation_violation', null);
      throw errors.conflict('در این آزمون بازگشت به سؤال قبلی مجاز نیست.');
    }
    const answer = this.validateAnswer(question as any, value);
    const reached = Math.max(furthest, index);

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
      // `furthest_index` only grows: answering an earlier question (allowed when
      // the exam permits going back) never lowers the marker.
      await tx.update(ExamAttempt, { id: attemptId }, { lastSeenAt: new Date(), updatedAt: new Date(), furthestIndex: reached });
    });

    return {
      savedAt: new Date().toISOString(),
      value: answer,
      // A practice exam answers the question the student just answered. A graded
      // exam answers nothing about correctness — before or after the save — so
      // its payload carries no verdict at all.
      feedback: settings.examType === 'practice' ? this.practiceFeedback(snapshot, question as any, answer) : null
    };
  }

  /**
   * Moves the student to a question in the attempt's own order.
   *
   * The server, not the browser, decides whether the move is allowed: with
   * «امکان بازگشت به سؤال قبلی» off, a position before the furthest one already
   * reached is refused even when the request is written by hand.
   */
  async setPosition(studentId: string, attemptId: string, rawIndex: unknown) {
    await this.requireStudent(studentId);
    const attempt = await this.requireOwnedAttempt(studentId, attemptId);
    if (attempt.status !== 'in_progress') throw errors.conflict('این آزمون ارسال شده و قابل ویرایش نیست.');
    const state = await this.expireIfNeeded(attempt);
    if (state.expired) throw errors.expired();

    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    const total = (snapshot.questions || []).length;
    const position = Number(rawIndex);
    if (!Number.isInteger(position) || position < 0 || position >= total) {
      throw errors.validation('شماره سؤال معتبر نیست.');
    }
    const settings = attemptSettingsOf(snapshot);
    const furthest = this.furthestIndex(attempt, snapshot);
    if (!settings.allowPreviousQuestion && position < furthest) {
      await this.recordEvent(attempt, 'navigation_violation', null);
      throw errors.conflict('در این آزمون بازگشت به سؤال قبلی مجاز نیست.');
    }
    const reached = Math.max(furthest, position);
    await this.attempts.update(
      { id: attemptId },
      { furthestIndex: reached, lastSeenAt: new Date(), updatedAt: new Date() }
    );
    return { index: position, furthestIndex: reached, serverNow: new Date().toISOString() };
  }

  /**
   * One monitoring event the student's browser reports.
   *
   * The server owns the clock, the list of accepted kinds and the cap, so a
   * hand-written request can neither back-date an event nor flood the table. An
   * exam with monitoring off stores nothing, and the answer says so instead of
   * pretending the event was kept.
   */
  async recordProctoringEvent(studentId: string, attemptId: string, body: any) {
    await this.requireStudent(studentId);
    const attempt = await this.requireOwnedAttempt(studentId, attemptId);
    const kind = String(body?.kind || '');
    if (!PROCTORING_CLIENT_KINDS.has(kind)) throw errors.validation('نوع رویداد نظارتی معتبر نیست.');
    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    if (!attemptSettingsOf(snapshot).proctoringEnabled) return { recorded: false, reason: 'disabled' };
    if (attempt.status !== 'in_progress') return { recorded: false, reason: 'closed' };
    const stored = await this.storeEvent(attempt, kind, this.readDuration(body?.durationMs));
    if (!stored) return { recorded: false, reason: 'capped' };
    return { recorded: true, kind: stored.kind, occurredAt: stored.occurredAt };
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

    // A repeated submit answers in the student's own shape, never the teacher's:
    // the sheet's mark may only reach the student through a released result, so
    // a second submit must not hand back a score the teacher has not published.
    if (attempt.status !== 'in_progress') {
      const record = await this.grading.findOne({ where: { attemptId } });
      return { duplicate: true, status: attempt.status, submission: record ? this.studentSubmission(record) : null };
    }

    const state = await this.expireIfNeeded(attempt);
    if (state.expired) {
      const record = await this.grading.findOne({ where: { attemptId } });
      return { expired: true, duplicate: false, status: 'expired', submission: record ? this.studentSubmission(record) : null };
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
        submission: record ? this.studentSubmission(record) : null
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
    // «نمایش نمره پیش از انتشار» is read from the attempt's own frozen settings,
    // so flipping the switch later cannot reveal a mark this attempt never had.
    const settings = attemptSettingsOf(attempt.snapshot as unknown as ExamSnapshot);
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
      // The switches this attempt actually ran under, so the sheet can say why a
      // question was auto-marked or why the monitoring section is empty.
      settings: attemptSettingsOf(snapshot),
      // Evidence for the teacher to weigh, never a verdict on its own.
      proctoring: await this.proctoringSummary(attempt),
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
    const existing = await this.grading.findOne({ where: { attemptId } });
    if (!existing) throw errors.conflict('این پاسخ‌برگ هنوز تصحیح خودکار نشده است.');
    // The note is validated before the sheet is locked, so a value the API does
    // not accept never waits for a lock and never reaches the stored row.
    const note = this.readFeedback(feedback);

    await this.writeSheet(existing.id, async (tx, record) => {
      // The locked row decides: a sheet finalized (and possibly released) since
      // the read above is closed for editing, exactly as the grading dialog
      // says, so its published result can never drift from its stored marks.
      if (record.status === 'finalized') {
        throw errors.conflict('این پاسخ‌برگ نهایی شده است؛ برای ویرایش نمره آن را بازگشایی کنید.');
      }
      const details: any = record.details || {};
      const questions: any[] = (details.questions || []).map((row: any) => ({ ...row }));
      const map = scores || {};
      // What each row carried before this save, so the audit entry states the
      // previous mark beside the new one instead of only that something was saved.
      const before = questions.map((row) => this.scoreSnapshot(row));
      const beforeNotes = questions.map((row) => String(row.feedback || ''));

      // Every provided score is validated before anything is written, so a bad
      // value never leaves the sheet half-adjusted. Any question may be adjusted —
      // an automatically graded one included — as long as the value is a whole
      // quarter within that question's own mark.
      for (const key of Object.keys(map)) {
        const index = Number(key);
        const row = questions[index];
        if (!row) throw errors.validation('شماره سؤال نامعتبر است.');
        const label = String(row.text || '').slice(0, 40);
        if (this.adjustAnswerRow(row, map[key], label)) {
          row.adjustedAt = new Date().toISOString();
          row.adjustedBy = userId;
        }
      }
      if (note !== undefined) {
        questions.forEach((row) => {
          row.feedback = note;
        });
      }

      const totals = this.gradingTotals(questions, Number(record.maxScore));
      const pending = questions.filter((row) => row.requiresManual && row.teacherScore == null).length;
      // The marks this save moved, each with the mark it had before it.
      const changes = questions
        .map((row, index) => this.scoreChange(row, before[index]))
        .filter((change) => change !== null);
      const noteChanges = this.feedbackChanges(questions, beforeNotes);

      await tx.getRepository(GradingRecord).update(
        { id: record.id },
        {
          autoScore: String(totals.autoScore),
          manualScore: String(totals.manualScore),
          total: String(totals.total),
          status: this.gradingStatus(questions),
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
        // `changes` keeps the history the standard asks for: the previous mark,
        // the new one, the teacher (the actor on this event) and the moment.
        // `feedback` records the note's operation without copying its text.
        metadata: { pending, total: totals.total, changes, feedback: noteChanges }
      }, tx);
    });
    return this.getSubmission(userId, attemptId);
  }

  /**
   * Adjusts one question's mark on an answer sheet.
   *
   * The same rules as the batch route apply, so a single adjustment can never be
   * a weaker path than the whole-sheet save: only a manager of the sheet's own
   * workspace may write, a finalized sheet is locked, the value must be a whole
   * quarter within the question's own mark, and the sheet's total and status are
   * recomputed from the adjusted rows. A grouped true/false question accepts a
   * per-statement map (`statements`) and recomputes its own mark from the
   * statements that were adjusted.
   */
  async adjustQuestionScore(
    userId: string,
    attemptId: string,
    questionId: string,
    body: { score?: unknown; statements?: unknown; feedback?: string }
  ) {
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('پاسخ‌برگ پیدا نشد.');
    await this.access.requireManager(userId, attempt.workspaceId);
    const existing = await this.grading.findOne({ where: { attemptId } });
    if (!existing) throw errors.conflict('این پاسخ‌برگ هنوز تصحیح خودکار نشده است.');
    const payload = body || {};
    // `statements` wins when it is present (a grouped question adjusts statement
    // by statement); otherwise the single `score` is the adjustment.
    const raw = payload.statements !== undefined ? payload.statements : payload.score;
    if (raw === undefined) throw errors.validation('نمره‌ای برای ثبت ارسال نشده است.');
    const note = this.readFeedback(payload.feedback);

    await this.writeSheet(existing.id, async (tx, record) => {
      // Same lock as the batch route: a finalized sheet is closed for editing
      // until it is reopened, so the single-question path is never a weaker way
      // in than the whole-sheet save.
      if (record.status === 'finalized') {
        throw errors.conflict('این پاسخ‌برگ نهایی شده است؛ برای ویرایش نمره آن را بازگشایی کنید.');
      }
      const details: any = record.details || {};
      const questions: any[] = (details.questions || []).map((row: any) => ({ ...row }));
      const row = questions.find((entry) => entry && entry.questionId === questionId);
      if (!row) throw errors.notFound('این سؤال در پاسخ‌برگ نیست.');

      const label = String(row.text || '').slice(0, 40);
      const before = this.scoreSnapshot(row);
      const beforeNote = String(row.feedback || '');
      if (this.adjustAnswerRow(row, raw, label)) {
        row.adjustedAt = new Date().toISOString();
        row.adjustedBy = userId;
      }
      if (note !== undefined) row.feedback = note;
      const change = this.scoreChange(row, before);
      const noteChanges = this.feedbackChanges([row], [beforeNote]);

      const totals = this.gradingTotals(questions, Number(record.maxScore));
      await tx.getRepository(GradingRecord).update(
        { id: record.id },
        {
          autoScore: String(totals.autoScore),
          manualScore: String(totals.manualScore),
          total: String(totals.total),
          status: this.gradingStatus(questions),
          details: { ...details, questions },
          gradedBy: userId,
          updatedAt: new Date()
        }
      );
      await this.audit.record({
        workspaceId: attempt.workspaceId,
        actorUserId: userId,
        // A save that only moved the note is its own action, so the trail says
        // which decision was taken and not merely that something was saved.
        action: change || !noteChanges.length ? 'grading.question_adjusted' : 'grading.feedback_saved',
        entity: 'attempt',
        entityId: attemptId,
        metadata: {
          questionId,
          previousEarned: before.earned,
          teacherScore: row.teacherScore,
          earned: row.earned,
          statements: change ? change.statements : [],
          feedback: noteChanges
        }
      }, tx);
    });
    return this.getSubmission(userId, attemptId);
  }

  async finalize(userId: string, attemptId: string) {
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('پاسخ‌برگ پیدا نشد.');
    await this.access.requireManager(userId, attempt.workspaceId);
    const existing = await this.grading.findOne({ where: { attemptId } });
    if (!existing) throw errors.conflict('این پاسخ‌برگ تصحیح نشده است.');
    if (existing.status === 'finalized') return this.getSubmission(userId, attemptId);

    await this.writeSheet(existing.id, async (tx, record) => {
      // The sheet may have been finalized (or adjusted) between the read above
      // and this lock; the locked row is what decides, and its total is the one
      // that is frozen.
      if (record.status === 'finalized') return;
      const details: any = record.details || {};
      const pending = (details.questions || []).filter((row: any) => row.requiresManual && row.teacherScore == null);
      if (pending.length) throw errors.conflict('پیش از نهایی‌سازی، نمره همه سؤال‌های دستی را ثبت کنید.');

      const total = Math.min(Number(record.maxScore), Number(record.total));
      await tx.getRepository(GradingRecord).update(
        { id: record.id },
        { status: 'finalized', total: String(U.roundTo(total, 2)), finalizedAt: new Date(), gradedBy: userId, updatedAt: new Date() }
      );
      await tx.getRepository(ExamAttempt).update({ id: attemptId }, { status: 'graded', updatedAt: new Date() });
      await this.audit.record(
        { workspaceId: attempt.workspaceId, actorUserId: userId, action: 'grading.finalized', entity: 'attempt', entityId: attemptId },
        tx
      );
    });
    return this.getSubmission(userId, attemptId);
  }

  async release(userId: string, attemptId: string) {
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('پاسخ‌برگ پیدا نشد.');
    await this.access.requireManager(userId, attempt.workspaceId);
    const record = await this.grading.findOne({ where: { attemptId } });
    if (!record) throw errors.conflict('این پاسخ‌برگ تصحیح نشده است.');
    if (record.status !== 'finalized') throw errors.conflict('پیش از انتشار نتیجه، پاسخ‌برگ را نهایی کنید.');

    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    // The release policy that applies is the one this attempt was started under,
    // frozen in its snapshot — not a setting the teacher may have edited since.
    const settings = attemptSettingsOf(snapshot);

    // The result row is read and written under the sheet's own row lock — the
    // same lock `reopen` takes — so a release and a reopen can no longer
    // interleave: a reopened sheet never keeps a result the student can still
    // see, and two releases can never insert two active rows.
    let payload: any = null;
    await this.writeSheet(record.id, async (tx, locked) => {
      // The locked row decides: a sheet reopened since the read above is being
      // edited, and publishing now would freeze marks the teacher no longer
      // stands behind.
      if (locked.status !== 'finalized') throw errors.conflict('پیش از انتشار نتیجه، پاسخ‌برگ را نهایی کنید.');

      // A withdrawn snapshot (the sheet was reopened) is refreshed in place when
      // it is released again, so the row and its release history are kept.
      const existing = await tx.getRepository(PublishedResult).findOne({ where: { attemptId } });
      if (existing && !existing.withdrawnAt) {
        payload = existing.payload;
        return;
      }

      const details: any = locked.details || {};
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
          // The machine's own mark travels beside the released one, so a teacher
          // adjustment is readable (and auditable) in the student's result.
          autoEarned: row.autoEarned != null ? Number(row.autoEarned) : null,
          isCorrect: row.isCorrect,
          requiresManual: !!row.requiresManual,
          teacherScore: row.teacherScore,
          // Grouped true/false: the per-statement result the student is shown.
          statements: Array.isArray(row.statements) ? row.statements : null,
          feedback: row.feedback || ''
        };
        if (settings.releaseAnswers) out.correctAnswer = correctAnswerText(question as any);
        if (settings.releaseExplanation && question?.explanation) out.explanation = question.explanation;
        return out;
      });

      const total = Number(locked.maxScore);
      payload = {
        attemptId,
        examId: attempt.examId,
        examTitle: snapshot.title,
        studentId: attempt.studentId,
        score: Number(locked.total),
        total,
        percentage: total > 0 ? U.roundTo((Number(locked.total) / total) * 100, 1) : 0,
        releasedAt: new Date().toISOString(),
        answers: questions
      };

      if (existing) {
        await tx.getRepository(PublishedResult).update(
          { id: existing.id },
          { releasedBy: userId, releasedAt: new Date(), withdrawnAt: null, payload: payload as any }
        );
      } else {
        await tx.getRepository(PublishedResult).insert({
          attemptId,
          workspaceId: attempt.workspaceId,
          examId: attempt.examId,
          studentId: attempt.studentId,
          releasedBy: userId,
          releasedAt: new Date(),
          payload: payload as any
        });
      }
      await this.audit.record(
        { workspaceId: attempt.workspaceId, actorUserId: userId, action: 'result.released', entity: 'attempt', entityId: attemptId },
        tx
      );
    });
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
    const existing = await this.grading.findOne({ where: { attemptId } });
    if (!existing) throw errors.conflict('این پاسخ‌برگ تصحیح نشده است.');
    if (existing.status !== 'finalized') throw errors.conflict('این پاسخ‌برگ نهایی نشده است و از قبل قابل ویرایش است.');

    await this.writeSheet(existing.id, async (tx, record) => {
      // Only a finalized sheet is reopened; a concurrent reopen already did it.
      if (record.status !== 'finalized') return;
      // Read under the same lock `release` takes, so a release committed between
      // the check above and this transaction is withdrawn with the sheet instead
      // of staying visible to the student.
      const published = await tx.getRepository(PublishedResult).findOne({
        where: { attemptId, withdrawnAt: IsNull() }
      });
      const withdrawnAt = published ? new Date() : null;
      const details: any = record.details || {};
      const pending = (details.questions || []).filter((row: any) => row.requiresManual && row.teacherScore == null).length;
      await tx.getRepository(GradingRecord).update(
        { id: record.id },
        {
          status: pending > 0 ? 'pending_manual' : 'graded',
          finalizedAt: null,
          gradedBy: userId,
          updatedAt: new Date()
        }
      );
      await tx.getRepository(ExamAttempt).update({ id: attemptId }, { status: 'submitted', updatedAt: new Date() });
      if (published) {
        await tx.getRepository(PublishedResult).update({ id: published.id }, { withdrawnAt });
      }
      await this.audit.record(
        {
          workspaceId: attempt.workspaceId,
          actorUserId: userId,
          action: 'grading.reopened',
          entity: 'attempt',
          entityId: attemptId,
          metadata: { wasReleased: !!published, releasedAt: published ? published.releasedAt : null, withdrawnAt }
        },
        tx
      );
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
            // The machine's own total and how many sheets the teacher adjusted,
            // so a report can show both marks of a grouped (or any) question.
            autoEarnedTotal: 0,
            adjusted: 0,
            // One row per statement of a grouped true/false question.
            statements: new Map<string, any>(),
            accuracy: 0
          });
        }
        const entry = byQuestion.get(key);
        const answered = this.hasStudentAnswer(question.answer);
        if (answered) entry.answered += 1;
        if (!question.requiresManual) {
          entry.autoGraded += 1;
          if (question.isCorrect === true) entry.correct += 1;
          else if (answered) entry.incorrect += 1;
        }
        entry.earnedTotal += Number(question.earned) || 0;
        entry.autoEarnedTotal += Number(question.autoEarned != null ? question.autoEarned : question.earned) || 0;
        if (question.teacherScore != null) entry.adjusted += 1;
        (Array.isArray(question.statements) ? question.statements : []).forEach((statement: any) => {
          const statementId = String((statement && statement.id) || '');
          if (!statementId) return;
          if (!entry.statements.has(statementId)) {
            entry.statements.set(statementId, {
              id: statementId,
              text: statement.text || '',
              points: Number(statement.points) || 0,
              answered: 0,
              correct: 0,
              incorrect: 0,
              earnedTotal: 0
            });
          }
          const row = entry.statements.get(statementId);
          const given = statement.answer === true || statement.answer === false;
          if (given) row.answered += 1;
          if (statement.isCorrect === true) row.correct += 1;
          else if (given) row.incorrect += 1;
          row.earnedTotal += Number(statement.earned) || 0;
        });
      });
    });
    return Array.from(byQuestion.values())
      .map((entry) => Object.assign(entry, {
        earnedTotal: U.roundTo(entry.earnedTotal, 2),
        autoEarnedTotal: U.roundTo(entry.autoEarnedTotal, 2),
        statements: Array.from((entry.statements as Map<string, any>).values()).map((row: any) =>
          Object.assign(row, {
            earnedTotal: U.roundTo(row.earnedTotal, 2),
            accuracy: row.answered > 0 ? U.roundTo((row.correct / row.answered) * 100, 1) : null
          })
        ),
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

  /**
   * How far into this attempt's own order the student has got, clamped to a real
   * position. An attempt written before the marker existed answers 0 — the first
   * question — which is exactly the state it is in.
   */
  private furthestIndex(attempt: ExamAttempt, snapshot: ExamSnapshot): number {
    const total = (snapshot.questions || []).length;
    if (!total) return 0;
    const stored = Number(attempt.furthestIndex);
    if (!Number.isFinite(stored) || stored <= 0) return 0;
    return Math.min(Math.floor(stored), total - 1);
  }

  /**
   * What a practice exam tells the student right after an answer is saved.
   *
   * The verdict comes from the same grading engine that will score the sheet, so
   * the feedback the student reads and the mark the teacher sees cannot
   * disagree. The answer key and the explanation travel only when the exam's own
   * release settings allow them, and an essay — which the machine cannot judge —
   * is reported as waiting for the teacher instead of being scored.
   */
  private practiceFeedback(snapshot: ExamSnapshot, question: any, answer: unknown) {
    const settings = attemptSettingsOf(snapshot);
    const result = shared.grading.gradeAnswer(question, answer, snapshot.gradingSettings);
    const requiresManual = result.requiresManual === true;
    const statements = Array.isArray(result.statements)
      ? result.statements.map((row: any) => ({
          id: row.id,
          isCorrect: row.isCorrect === true,
          correct: settings.releaseAnswers
            ? (question.statements || []).some((statement: any) => statement.id === row.id && statement.correct === true)
            : null
        }))
      : null;
    return {
      practice: true,
      requiresManual,
      // `null` means "not judged yet", which is the honest answer for an essay.
      isCorrect: requiresManual ? null : result.isCorrect === true,
      correctAnswer: !requiresManual && settings.releaseAnswers ? correctAnswerText(question) : null,
      explanation: settings.releaseExplanation ? question.explanation || null : null,
      statements
    };
  }

  /** The event kinds this server accepts, client- or server-produced. */
  private isKnownEvent(kind: string): boolean {
    return PROCTORING_CLIENT_KINDS.has(kind) || PROCTORING_SERVER_KINDS.has(kind);
  }

  /** A browser-supplied duration, accepted only as a sane millisecond count. */
  private readDuration(raw: unknown): number | null {
    if (raw === undefined || raw === null || raw === '') return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.min(Math.round(value), 24 * 60 * 60 * 1000);
  }

  /**
   * Stores one monitoring event, or nothing once the attempt is at its cap.
   *
   * The cap is checked before every insert, so a tab that flaps or a script that
   * posts in a loop can never grow the table without bound; the teacher keeps
   * everything recorded up to the cap. The count and the insert are not one
   * atomic step on purpose — an event over the cap by a few rows is harmless
   * evidence, while a lock on the attempt for every event would slow the exam.
   */
  private async storeEvent(
    attempt: ExamAttempt,
    kind: string,
    durationMs: number | null
  ): Promise<ExamProctoringEvent | null> {
    if (!this.isKnownEvent(kind)) return null;
    const used = await this.proctoring.count({ where: { attemptId: attempt.id } });
    if (used >= PROCTORING_MAX_EVENTS) return null;
    return this.proctoring.save({
      attemptId: attempt.id,
      workspaceId: attempt.workspaceId,
      kind,
      durationMs: durationMs == null ? null : durationMs,
      occurredAt: new Date()
    });
  }

  /**
   * Evidence the server records itself when it refuses a write. Best effort: a
   * failure here must never turn a refused answer into a server error, and an
   * exam with monitoring off records nothing.
   */
  private async recordEvent(attempt: ExamAttempt, kind: string, durationMs: number | null): Promise<void> {
    try {
      if (!attemptSettingsOf(attempt.snapshot as unknown as ExamSnapshot).proctoringEnabled) return;
      await this.storeEvent(attempt, kind, durationMs);
    } catch {
      /* the answer path owns the response; evidence never breaks it */
    }
  }

  /**
   * The teacher's compact view of one sheet's monitoring events.
   *
   * `suspicious` only raises attention: it says "look at this", never "this
   * student cheated". An exam that does not monitor answers with `enabled:
   * false` and no events, so an empty section is never read as proof of honest
   * behaviour.
   */
  private async proctoringSummary(attempt: ExamAttempt) {
    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    if (!attemptSettingsOf(snapshot).proctoringEnabled) {
      return { enabled: false, suspicious: false, summary: null, events: [], thresholds: PROCTORING_ALERT_THRESHOLDS };
    }
    const events = await this.proctoring.find({ where: { attemptId: attempt.id }, order: { occurredAt: 'ASC' } });
    const count = (kind: string) => events.filter((row) => row.kind === kind).length;
    const awayMs = events
      .filter((row) => row.kind === 'tab_hidden' || row.kind === 'window_blur')
      .reduce((sum, row) => sum + (Number(row.durationMs) || 0), 0);
    const summary = {
      total: events.length,
      tabHidden: count('tab_hidden'),
      windowBlur: count('window_blur'),
      paste: count('paste'),
      offline: count('offline'),
      violations: count('navigation_violation') + count('late_answer'),
      awayMs,
      firstAt: events.length ? events[0].occurredAt : null,
      lastAt: events.length ? events[events.length - 1].occurredAt : null
    };
    const suspicious =
      summary.tabHidden >= PROCTORING_ALERT_THRESHOLDS.tabHidden ||
      summary.paste >= PROCTORING_ALERT_THRESHOLDS.paste ||
      summary.awayMs >= PROCTORING_ALERT_THRESHOLDS.awayMs ||
      summary.violations >= PROCTORING_ALERT_THRESHOLDS.violations;
    return {
      enabled: true,
      suspicious,
      summary,
      // The latest events, oldest first, capped so one sheet stays readable.
      events: events.slice(-40).map((row) => ({ kind: row.kind, occurredAt: row.occurredAt, durationMs: row.durationMs })),
      thresholds: PROCTORING_ALERT_THRESHOLDS
    };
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
      // Where the student is in this attempt's own order, and whether the exam
      // lets them go back. The page draws from this; the server enforces it.
      progress: {
        furthestIndex: this.furthestIndex(attempt, snapshot),
        allowPreviousQuestion: attemptSettingsOf(snapshot).allowPreviousQuestion
      },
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

  /**
   * Whether a stored answer actually carries a student's choice. A grouped
   * true/false answer is a statement map, so an empty map (or one holding only
   * blanks) is an unanswered question, not an answered one.
   */
  private hasStudentAnswer(value: unknown): boolean {
    if (value === undefined || value === null || value === '') return false;
    if (typeof value === 'object' && !Array.isArray(value)) {
      const nested = (value as any).statements;
      const map = nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : value;
      return Object.keys(map as Record<string, unknown>).some((key) => {
        const given = (map as Record<string, unknown>)[key];
        return given != null && String(given).trim() !== '';
      });
    }
    return String(value).trim() !== '';
  }

  /**
   * A score the server accepts: a whole quarter between zero and the ceiling.
   * A value between two quarters is refused, never rounded, so the stored mark is
   * exactly the one the teacher wrote (CMQ 3.0).
   */
  private readQuarterScore(raw: unknown, max: number, what: string): number {
    // Only a number, or the digits a form sends as text, is a mark. `Number()`
    // turns `true` and `["1"]` into 1, which would store a mark the teacher
    // never wrote, so anything else is refused before it is coerced.
    const numeric = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '');
    const value = numeric ? Number(raw) : Number.NaN;
    if (!Number.isFinite(value)) throw errors.validation('نمره واردشده برای ' + what + ' عددی نیست.');
    if (value < 0 || value > max + 1e-9) {
      throw errors.validation(`نمره ${what} باید بین صفر و ${U.faNum(max)} باشد.`);
    }
    if (!shared.scoring.isQuarter(value)) {
      throw errors.validation(shared.scoring.QUARTER_MESSAGE + ' (' + what + ')');
    }
    return U.roundTo(value, 2);
  }

  /**
   * Runs one answer-sheet write against the record's own row.
   *
   * The row is read FOR UPDATE inside the transaction, so two saves of the same
   * sheet — the same question or two different ones — run one after the other
   * instead of overwriting each other's marks, and every save writes its audit
   * row in that same transaction: a save whose history cannot be recorded leaves
   * no mark behind, and a mark that commits always has its history.
   */
  private async writeSheet(recordId: string, work: (tx: EntityManager, record: GradingRecord) => Promise<void>): Promise<void> {
    await this.dataSource.transaction(async (tx) => {
      const record = await tx
        .getRepository(GradingRecord)
        .createQueryBuilder('record')
        .setLock('pessimistic_write')
        .where('record.id = :id', { id: recordId })
        .getOne();
      if (!record) throw errors.conflict('این پاسخ‌برگ پیدا نشد.');
      await work(tx, record);
    });
  }

  /**
   * The teacher's note, as this API accepts it.
   *
   * A note is text. A number, an object or an array is refused instead of being
   * turned into a note, and a note longer than the limit is refused instead of
   * being cut short, so a stored note is exactly the one the teacher wrote.
   * `undefined`/`null` mean "this request does not touch the note"; an empty
   * string clears it.
   */
  private readFeedback(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string') throw errors.validation('بازخورد باید متن باشد.');
    if (raw.length > FEEDBACK_MAX_LENGTH) {
      throw errors.validation('بازخورد حداکثر ' + U.faNum(FEEDBACK_MAX_LENGTH) + ' نویسه می‌تواند باشد.');
    }
    return raw;
  }

  /**
   * What one save did to the teacher's notes, row by row.
   *
   * The trail records the teacher (the event's actor), the moment, the operation
   * and which question's note moved — never the note's own text: a note is a
   * teacher's remark about a named student's work, and copying it into the audit
   * trail would spread personal data to a second table for no audit value. The
   * lengths show that the note changed and how much was added or removed.
   */
  private feedbackChanges(questions: any[], before: string[]): any[] {
    const changes: any[] = [];
    questions.forEach((row, index) => {
      const previous = String(before[index] || '');
      const next = String((row && row.feedback) || '');
      if (previous === next) return;
      changes.push({
        questionId: row.questionId,
        operation: !previous ? 'created' : !next ? 'cleared' : 'updated',
        previousLength: previous.length,
        length: next.length
      });
    });
    return changes;
  }

  /**
   * A row's marks as they stand: the row itself and each statement of a grouped
   * question. Taken before a save so the audit entry can carry the previous
   * mark beside the new one.
   */
  private scoreSnapshot(row: any): any {
    return {
      earned: Number(row && row.earned) || 0,
      teacherScore: row && row.teacherScore != null ? Number(row.teacherScore) : null,
      statements: (Array.isArray(row && row.statements) ? row.statements : []).map((statement: any) => ({
        id: statement.id,
        earned: Number(statement.earned) || 0,
        teacherScore: statement.teacherScore != null ? Number(statement.teacherScore) : null
      }))
    };
  }

  /**
   * What one save moved on one row: null when nothing moved, otherwise the
   * previous mark, the new mark and the statements that changed. The teacher and
   * the moment come from the audit event itself, never from the request.
   */
  private scoreChange(row: any, before: any): any {
    const after = this.scoreSnapshot(row);
    const statements = after.statements
      .map((statement: any) => {
        const previous = (before.statements || []).find((entry: any) => entry.id === statement.id);
        if (previous && previous.earned === statement.earned && previous.teacherScore === statement.teacherScore) {
          return null;
        }
        return {
          id: statement.id,
          previousEarned: previous ? previous.earned : null,
          earned: statement.earned,
          teacherScore: statement.teacherScore
        };
      })
      .filter((entry: any) => entry !== null);
    const moved = before.earned !== after.earned || before.teacherScore !== after.teacherScore || statements.length > 0;
    if (!moved) return null;
    return {
      questionId: row.questionId,
      previousEarned: before.earned,
      earned: after.earned,
      teacherScore: after.teacherScore,
      statements
    };
  }

  /**
   * Applies one answer row's adjustment in place.
   *
   * A grouped true/false row takes a per-statement map and recomputes its own
   * mark from the statements the teacher adjusted; every other row takes one
   * number. An empty value clears the adjustment and restores the automatic
   * mark, and `autoEarned` is never overwritten. Returns whether the row now
   * carries a teacher adjustment.
   */
  private adjustAnswerRow(row: any, raw: unknown, label: string): boolean {
    const statements = Array.isArray(row.statements) ? row.statements : [];
    const isMap = !!raw && typeof raw === 'object' && !Array.isArray(raw);
    if (statements.length && (isMap || raw === '' || raw == null)) {
      const nested = isMap ? (raw as any).statements : null;
      const wanted: Record<string, unknown> =
        nested && typeof nested === 'object' && !Array.isArray(nested)
          ? nested
          : isMap
            ? (raw as Record<string, unknown>)
            : {};
      // Every id the request names must belong to this question. An unknown id
      // is a mistake the teacher has to see, never a silently dropped line, and
      // an id from another question must not reach this row at all.
      const known = new Set(statements.map((statement: any) => String(statement.id)));
      for (const key of Object.keys(wanted)) {
        if (!known.has(String(key))) throw errors.validation('گزارهٔ ارسال‌شده در این سؤال نیست.');
      }
      let adjusted = false;
      row.statements = statements.map((statement: any) => {
        const next = { ...statement };
        if (!Object.prototype.hasOwnProperty.call(wanted, statement.id)) return next;
        const value = wanted[statement.id];
        if (value === '' || value == null) {
          next.teacherScore = null;
          next.earned = next.autoEarned != null ? next.autoEarned : next.earned;
          return next;
        }
        const score = this.readQuarterScore(value, Number(statement.points) || 0, 'گزاره «' + label + '»');
        if (next.autoEarned == null) next.autoEarned = Number(next.earned) || 0;
        next.teacherScore = score;
        next.earned = score;
        adjusted = true;
        return next;
      });
      if (row.autoEarned == null) row.autoEarned = Number(row.earned) || 0;
      row.earned = U.roundTo(U.sum(row.statements, (statement: any) => Number(statement.earned) || 0), 2);
      row.teacherScore = adjusted ? row.earned : null;
      return adjusted;
    }
    // A grouped true/false row is marked statement by statement only. One number
    // for the whole question would leave the row's own mark disagreeing with the
    // statements it is made of, so it is refused instead of stored.
    if (statements.length) {
      throw errors.validation('این سؤال گزاره‌به‌گزاره تصحیح می‌شود؛ نمرهٔ هر گزاره را جداگانه ثبت کنید.');
    }
    if (raw === '' || raw == null) {
      row.teacherScore = null;
      row.earned = row.autoEarned != null ? row.autoEarned : row.earned;
      return false;
    }
    const value = this.readQuarterScore(raw, Number(row.points) || 0, 'سؤال «' + label + '»');
    if (row.autoEarned == null) row.autoEarned = Number(row.earned) || 0;
    row.teacherScore = value;
    row.earned = value;
    return true;
  }

  /**
   * The record's marks. `autoScore` is the machine's total and never moves;
   * `manualScore` is the signed teacher adjustment, so the two always add up to
   * the sheet's total. The total follows the adjusted marks and is capped at the
   * exam's own maximum, so no adjustment can push a sheet past its ceiling.
   */
  private gradingTotals(questions: any[], maxScore: number) {
    const autoScore = U.roundTo(
      U.sum(questions, (row: any) => {
        if (row.autoEarned != null) return Number(row.autoEarned) || 0;
        return row.teacherScore == null ? Number(row.earned) || 0 : 0;
      }),
      2
    );
    const earned = U.roundTo(U.sum(questions, (row: any) => Number(row.earned) || 0), 2);
    const total = U.roundTo(Math.min(Number(maxScore) || 0, earned), 2);
    return { autoScore, manualScore: U.roundTo(total - autoScore, 2), total };
  }

  /** `pending_manual` while any manual question still waits for its mark. */
  private gradingStatus(questions: any[]): string {
    return questions.filter((row: any) => row.requiresManual && row.teacherScore == null).length
      ? 'pending_manual'
      : 'graded';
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
      const statementText = new Map<string, string>(
        (Array.isArray(question.statements) ? question.statements : [])
          .filter((statement: any) => statement && statement.id)
          .map((statement: any) => [String(statement.id), String(statement.text || '')] as [string, string])
      );
      // `earned` is the mark the sheet carries now; `autoEarned` is the mark the
      // automatic grader produced and is never overwritten, so a teacher
      // adjustment stays distinguishable from the machine's mark.
      const autoEarned = result.isCorrect === true ? points : U.roundTo(result.earned, 2);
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
        earned: autoEarned,
        autoEarned,
        teacherScore: null,
        feedback: '',
        requiresManual: result.requiresManual,
        // Grouped true/false: the per-statement result the teacher reviews. Each
        // statement keeps its automatic mark so an adjustment can be undone.
        statements: Array.isArray(result.statements)
          ? result.statements.map((row: any) => ({
              id: row.id,
              // The statement's own text is frozen with the grading row, so the
              // teacher sheet, analytics and the released result never need to
              // re-read the snapshot to say which statement was missed.
              text: statementText.get(row.id) || '',
              points: row.points,
              answer: row.answer,
              isCorrect: row.isCorrect,
              earned: row.earned,
              autoEarned: row.earned,
              teacherScore: null
            }))
          : null,
        order: index
      };
    });

    // The automatic mark is the sum of every row's machine mark; a manual row
    // contributes zero until the teacher scores it.
    const autoScore = U.roundTo(U.sum(questions, (q: any) => Number(q.autoEarned) || 0), 2);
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
      // A grouped true/false question is answered statement by statement: the
      // stored answer maps each statement id to its own boolean. A statement the
      // student skipped is simply absent, so partial answers are accepted.
      const statements = (Array.isArray(question.statements) ? question.statements : []).filter(
        (statement: any) => statement && statement.id
      );
      if (statements.length) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw errors.validation('برای هر گزاره پاسخ درست یا نادرست را مشخص کنید.');
        }
        const nested = (value as any).statements;
        const raw = nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : value;
        const ids = new Set(statements.map((statement: any) => String(statement.id)));
        const out: Record<string, boolean> = {};
        for (const [key, given] of Object.entries(raw as Record<string, unknown>)) {
          if (!ids.has(key)) throw errors.validation('یکی از گزاره‌های این سؤال معتبر نیست.');
          if (typeof given !== 'boolean') throw errors.validation('پاسخ هر گزاره باید درست یا نادرست باشد.');
          out[key] = given;
        }
        return { statements: out };
      }
      if (typeof value !== 'boolean') throw errors.validation('پاسخ درست/نادرست باید بولی باشد.');
      return value;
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
