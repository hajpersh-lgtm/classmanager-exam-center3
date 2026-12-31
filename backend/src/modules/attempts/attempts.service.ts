import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Principal } from '../../common/principal';
import { AiGatewayService } from '../ai/ai-gateway.service';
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
  ExamSnapshot,
  attemptControls,
  correctAnswerText,
  ensureSnapshotRightIds,
  findSnapshotQuestion,
  orderedForAttempt,
  studentAnswerText,
  toStudentSnapshot
} from '../exams/snapshot';

const U = shared.util;

/**
 * The longest teacher note this API stores. Longer text is refused with a
 * message, never cut short, so a stored note is always the whole note.
 */
const FEEDBACK_MAX_LENGTH = 2000;

/**
 * The supervision events this API accepts. The student's browser may only say
 * that one of these happened; any other value is refused rather than stored, so
 * the log always holds a fixed vocabulary the teacher can read.
 */
const PROCTORING_TYPES = ['focus_lost', 'clipboard'];

@Injectable()
export class AttemptsService implements OnModuleInit, OnModuleDestroy {
  private aiBatchWorkerTimer: ReturnType<typeof setInterval> | null = null;
  private aiBatchWorkerRunning = false;
  private aiBatchWorkerStopping = false;

  onModuleInit() {
    this.aiBatchWorkerStopping = false;
    // PostgreSQL SKIP LOCKED makes this safe across Passenger workers.
    this.aiBatchWorkerTimer = setInterval(() => { void this.processAiGradingBatchQueue(); }, 5000);
    this.aiBatchWorkerTimer.unref?.();
  }

  onModuleDestroy() {
    this.aiBatchWorkerStopping = true;
    if (this.aiBatchWorkerTimer) clearInterval(this.aiBatchWorkerTimer);
    this.aiBatchWorkerTimer = null;
  }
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
    @InjectRepository(ExamProctoringEvent) private readonly proctoring: Repository<ExamProctoringEvent>,
    private readonly aiGateway: AiGatewayService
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
        // The assignment's own duration wins; NULL follows the exam.
        duration: row.durationMinutes ?? exam.durationMinutes,
        startsAt: row.startsAt,
        dueAt: row.dueAt,
        notStarted: !!(row.startsAt && row.startsAt.getTime() > now.getTime()),
        closed: !!(row.dueAt && row.dueAt.getTime() <= now.getTime()),
        attemptId: attempt?.id || null,
        attemptStatus: attempt?.status || null,
        expiresAt: attempt?.expiresAt || null,
        gradingStatus: submission?.status || null,
        // The student may only see a score once the teacher released it.
        released: !!released,
        canStart:
          !attempt &&
          !(row.dueAt && row.dueAt.getTime() <= now.getTime()) &&
          !(row.startsAt && row.startsAt.getTime() > now.getTime()),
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
    const published = ensureSnapshotRightIds(exam.publishedSnapshot as unknown as ExamSnapshot);
    // The assignment may override the exam's navigation rules. The effective
    // controls are resolved once, here, and written onto the attempt's own
    // frozen snapshot, so every later read (the sheet, the server's
    // "no going back" rule, the student's explanation) sees the same rules the
    // student sat with — and an older attempt keeps the exam's.
    const assignmentSettings = (assignment.settings || {}) as Record<string, unknown>;
    const effectiveSettings: Record<string, unknown> = Object.assign({}, published.settings || {});
    if (assignmentSettings.shuffleQuestions !== undefined) {
      effectiveSettings.shuffleQuestions = assignmentSettings.shuffleQuestions === true;
    }
    if (assignmentSettings.allowPreviousQuestion !== undefined) {
      effectiveSettings.allowPreviousQuestion = assignmentSettings.allowPreviousQuestion !== false;
    }
    // The teacher's own choice for this assignment about showing the answer key
    // right after each answered question. It is frozen onto the attempt with the
    // other controls, so every later read (the sheet, a reload, a resumed
    // attempt) sees exactly the rule the student sat with, and an attempt
    // started before the control existed keeps the off default.
    if (assignmentSettings.showAnswerAfterEachQuestion !== undefined) {
      effectiveSettings.showAnswerAfterEachQuestion = assignmentSettings.showAnswerAfterEachQuestion === true;
    }
    // The attempt's own frozen order. An exam that shuffles its questions is
    // shuffled once, here, and the order is stored on that attempt — never
    // recomputed when the sheet is rendered, so a reload, a resumed attempt and
    // the teacher's answer sheet all see exactly the order the student sat.
    const snapshot = orderedForAttempt(
      Object.assign({}, published, { settings: effectiveSettings }) as ExamSnapshot,
      assignmentId + '|' + student.id
    );

    const existing = await this.attempts.findOne({ where: { assignmentId, studentId: student.id } });
    if (existing) return this.answerForExistingAttempt(existing);

    const now = new Date();
    if (assignment.startsAt && now.getTime() < assignment.startsAt.getTime()) {
      throw errors.conflict('زمان شروع این آزمون هنوز فرا نرسیده است.');
    }
    if (assignment.dueAt && now.getTime() >= assignment.dueAt.getTime()) {
      throw errors.expired('مهلت شرکت در این آزمون به پایان رسیده است.');
    }
    // The assignment's own duration wins; NULL follows the exam's duration.
    const effectiveMinutes = assignment.durationMinutes == null ? exam.durationMinutes : assignment.durationMinutes;
    const durationMs = (Number(effectiveMinutes) || 0) * 60000;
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
        furthestIndex: 0,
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
    // The "no going back" rule belongs to the server, not to the sheet: a reload,
    // a second tab or a direct request must not reopen an answer the student has
    // already given and left behind. `furthest_index` is the furthest question
    // reached, so a write before it is refused while the control is off — but
    // only when that question actually carries an answer. A question left blank
    // stays writable forever: opening the next one must never lock it for good
    // (the F1 defect, docs/EXAM-CONTROLS.md «قفل بازگشت»).
    const index = (snapshot.questions || []).findIndex((row) => row && row.id === questionId);
    const furthest = Number(attempt.furthestIndex == null ? 0 : attempt.furthestIndex);
    const stored = await this.answers.findOne({ where: { attemptId, questionId } });
    const alreadyAnswered = this.hasStudentAnswer(stored && stored.answer);
    if (!attemptControls(snapshot.settings).allowPreviousQuestion && index >= 0 && index < furthest && alreadyAnswered) {
      throw errors.conflict('پاسخ این سؤال ثبت شده و در این آزمون قابل تغییر نیست.');
    }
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
      // GREATEST keeps the counter monotonic when two saves land at once, so a
      // slow earlier request can never pull the student back.
      await tx.query(
        `UPDATE exam_attempts
            SET furthest_index = GREATEST(COALESCE(furthest_index, 0), $2),
                last_seen_at = now(),
                updated_at = now()
          WHERE id = $1`,
        [attemptId, Math.max(0, index)]
      );
    });

    // `answered` tells the sheet whether what the server stored is a real
    // answer: only then may the next question open. A cleared field or an empty
    // grouped answer is a successful save that still leaves the question blank.
    const answered = this.hasStudentAnswer(answer);
    // The answer key of this one question travels back only when the teacher
    // turned the option on for this assignment, only after the server stored a
    // real answer, and only for the question that was just answered. A failed or
    // empty save, or an attempt under an assignment without the option, gets
    // nothing: the sheet cannot reveal what the API never sent.
    return {
      savedAt: new Date().toISOString(),
      value: answer,
      furthestIndex: Math.max(furthest, Math.max(0, index)),
      answered,
      correctAnswer: answered ? this.revealableAnswer(snapshot, question as any) : null
    };
  }

  /**
   * The answer key of one question, when this attempt may show it.
   *
   * `showAnswerAfterEachQuestion` is the assignment's own control, frozen on the
   * attempt at start; with it off (the default, and the only value an older
   * attempt can have) this returns null and no key ever reaches the student.
   */
  private revealableAnswer(
    snapshot: ExamSnapshot,
    question: { id: string; type: string } | null
  ): { questionId: string; type: string; text: string } | null {
    if (!question) return null;
    const settings = (snapshot && snapshot.settings) || {};
    if ((settings as Record<string, unknown>).showAnswerAfterEachQuestion !== true) return null;
    return {
      questionId: question.id,
      type: question.type,
      text: correctAnswerText(question as any)
    };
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

  /**
   * Records one supervision event reported by the student's own browser.
   *
   * The browser says only *what* happened; the actor, the attempt, the
   * workspace and the moment all come from the server, so a row always states
   * who was sitting the exam and when. An exam with proctoring off accepts the
   * call and stores nothing — a stale tab that still reports an event must not
   * turn into an error the student sees mid-exam.
   */
  async recordProctoring(studentId: string, attemptId: string, type: unknown) {
    await this.requireStudent(studentId);
    const attempt = await this.requireOwnedAttempt(studentId, attemptId);
    if (attempt.status !== 'in_progress') throw errors.conflict('این آزمون ارسال شده است.');
    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    if (!attemptControls(snapshot.settings).proctoring) return { recorded: false, reason: 'off' };
    const kind = String(type == null ? '' : type);
    if (PROCTORING_TYPES.indexOf(kind) < 0) throw errors.validation('نوع رویداد نظارتی نامعتبر است.');
    // The question the student was on is the server's own progress counter, not
    // a value the browser chose, so the log cannot be pointed at another one.
    const question = Number(attempt.furthestIndex == null ? 0 : attempt.furthestIndex) + 1;
    await this.proctoring.insert({
      workspaceId: attempt.workspaceId,
      attemptId: attempt.id,
      studentId: attempt.studentId,
      type: kind,
      metadata: { question }
    });
    return { recorded: true };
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
        const out: any = {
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
        // A result released before extraction notes were separated may still
        // carry one in its frozen payload; the note never reaches the student.
        if (row.explanation) {
          const explanation = shared.cmq.releaseableExplanation({ explanation: row.explanation });
          if (explanation) out.explanation = explanation;
          else delete out.explanation;
        }
        return out;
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
    const [studentRows, recordRows, releasedRows, proctoringRows] = await Promise.all([
      this.students.find({ where: { id: In(Array.from(new Set(attempts.map((attempt) => attempt.studentId)))) } }),
      this.grading.find({ where: { attemptId: In(attemptIds) } }),
      this.results.find({ where: { attemptId: In(attemptIds), withdrawnAt: IsNull() } }),
      // One count per attempt for the whole page, so the list can mark the
      // sheets that were supervised without a query per row.
      this.proctoring
        .createQueryBuilder('event')
        .select('event.attempt_id', 'id')
        .addSelect('COUNT(*)', 'count')
        .where('event.attempt_id IN (:...ids)', { ids: attemptIds })
        .groupBy('event.attempt_id')
        .getRawMany()
    ]);
    const studentById = new Map(studentRows.map((student) => [student.id, student]));
    const recordByAttempt = new Map(recordRows.map((record) => [record.attemptId, record]));
    const releasedByAttempt = new Map(releasedRows.map((row) => [row.attemptId, row]));
    const proctoringByAttempt = new Map(proctoringRows.map((row: any) => [String(row.id), Number(row.count) || 0]));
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
        // Supervision events this attempt carries: 0 for an exam sat without
        // proctoring, and for any exam sat before the control existed.
        proctoringEvents: proctoringByAttempt.get(attempt.id) || 0,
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
    // What the student's own browser reported while the exam ran, in the order
    // it happened, so the teacher reads the sequence rather than a tally.
    const proctoring = await this.proctoring.find({ where: { attemptId }, order: { occurredAt: 'ASC' } });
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
      proctoring: proctoring.map((event) => ({
        type: event.type,
        occurredAt: event.occurredAt,
        // The question the student was on, from the server's own progress
        // counter at the time — null for an event recorded before it existed.
        question: Number((event.metadata as any)?.question) || null
      })),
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

  /**
   * Creates a durable batch from the server-owned exam roster. The browser
   * supplies only examId; attempt ids and student identities are derived here.
   */
  async createAiGradingBatch(userId: string, examId: string) {
    const exam = await this.exams.findOne({ where: { id: examId } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    await this.access.requireManager(userId, exam.workspaceId);
    if (exam.status !== 'published') throw errors.conflict('تصحیح هوشمند فقط برای آزمون منتشرشده امکان‌پذیر است.');

    const candidates: any[] = await this.dataSource.query(
      `SELECT attempt.id AS attempt_id, grading.details
         FROM exam_attempts attempt
         INNER JOIN grading_records grading ON grading.attempt_id = attempt.id
        WHERE attempt.exam_id = $1
          AND attempt.status IN ('submitted', 'expired')
          AND grading.status <> 'finalized'
        ORDER BY attempt.submitted_at ASC NULLS LAST, attempt.id ASC`,
      [exam.id]
    );
    const eligible = candidates
      .filter((entry) => this.hasAiReviewableRows(entry.details))
      .map((entry) => String(entry.attempt_id));

    const batchId = randomUUID();
    let selectedId = batchId;
    try {
      await this.dataSource.transaction(async (tx) => {
        await tx.query('SELECT id FROM exams WHERE id = $1 FOR UPDATE', [exam.id]);
        const active = await tx.query(
          `SELECT id FROM ai_exam_grading_batches
            WHERE exam_id = $1 AND status IN ('queued', 'processing')
            ORDER BY created_at DESC LIMIT 1`,
          [exam.id]
        );
        if (active.length) {
          selectedId = active[0].id;
          return;
        }
        await tx.query(
          `INSERT INTO ai_exam_grading_batches
             (id, workspace_id, exam_id, requested_by, status, total_items)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [batchId, exam.workspaceId, exam.id, userId, eligible.length ? 'queued' : 'completed', eligible.length]
        );
        if (eligible.length) {
          await tx.query(
            `INSERT INTO ai_exam_grading_batch_items (batch_id, attempt_id)
             SELECT $1, ids.attempt_id FROM unnest($2::uuid[]) AS ids(attempt_id)`,
            [batchId, eligible]
          );
        }
      });
    } catch (error: any) {
      if (error?.code !== '23505') throw error;
      const active = await this.dataSource.query(
        `SELECT id FROM ai_exam_grading_batches
          WHERE exam_id = $1 AND status IN ('queued', 'processing')
          ORDER BY created_at DESC LIMIT 1`,
        [exam.id]
      );
      if (!active.length) throw error;
      selectedId = active[0].id;
    }
    if (selectedId === batchId) {
      await this.audit.record({
        workspaceId: exam.workspaceId,
        actorUserId: userId,
        action: 'grading.ai_batch_created',
        entity: 'exam',
        entityId: exam.id,
        metadata: { batchId: selectedId, eligibleAttempts: eligible.length }
      });
    }
    return this.getAiGradingBatch(userId, selectedId);
  }

  private hasAiReviewableRows(details: any): boolean {
    const rows = Array.isArray(details?.questions) ? details.questions : [];
    return rows.some((row: any) =>
      ['fill', 'short', 'essay'].includes(String(row?.type || '')) &&
      (row?.requiresManual === true || row?.needsReview === true) &&
      row?.teacherScore == null &&
      String(row?.answer == null ? '' : row.answer).trim().length > 0
    );
  }

  async getLatestAiGradingBatch(userId: string, examId: string) {
    const exams = await this.exams.findOne({ where: { id: examId } });
    if (!exams) throw errors.notFound('آزمون پیدا نشد.');
    await this.access.requireManager(userId, exams.workspaceId);
    const rows = await this.dataSource.query(
      `SELECT id FROM ai_exam_grading_batches
        WHERE exam_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [examId]
    );
    return rows.length ? this.getAiGradingBatch(userId, rows[0].id) : null;
  }

  async getAiGradingBatch(userId: string, batchId: string) {
    const rows = await this.dataSource.query('SELECT * FROM ai_exam_grading_batches WHERE id = $1', [batchId]);
    const batch = rows[0];
    if (!batch) throw errors.notFound('دستهٔ تصحیح پیدا نشد.');
    await this.access.requireManager(userId, batch.workspace_id);
    const items = await this.dataSource.query(
      `SELECT attempt_id, status, suggestions, provider, model, latency_ms, error_code, attempts, processed_at
         FROM ai_exam_grading_batch_items WHERE batch_id = $1 ORDER BY id ASC`,
      [batchId]
    );
    const batchAttempts = items.length
      ? await this.attempts.find({ where: { id: In(items.map((item: any) => item.attempt_id)) } })
      : [];
    const batchStudents = batchAttempts.length
      ? await this.students.find({ where: { id: In(Array.from(new Set(batchAttempts.map((attempt) => attempt.studentId)))) } })
      : [];
    const attemptById = new Map(batchAttempts.map((attempt) => [attempt.id, attempt]));
    const studentById = new Map(batchStudents.map((student) => [student.id, student]));
    return {
      batchId: batch.id,
      examId: batch.exam_id,
      status: batch.status,
      total: Number(batch.total_items) || 0,
      processed: Number(batch.processed_items) || 0,
      reviewRequired: Number(batch.review_required_items) || 0,
      failed: Number(batch.failed_items) || 0,
      createdAt: batch.created_at,
      updatedAt: batch.updated_at,
      requiresTeacherApproval: true,
      items: items.map((item: any) => ({
        attemptId: item.attempt_id,
        studentName: studentById.get(attemptById.get(item.attempt_id)?.studentId || '')?.fullName || '',
        status: item.status,
        suggestions: item.suggestions || [],
        provider: item.provider || null,
        model: item.model || null,
        latencyMs: item.latency_ms == null ? null : Number(item.latency_ms),
        errorCode: item.error_code || null,
        attempts: Number(item.attempts) || 0,
        processedAt: item.processed_at || null
      }))
    };
  }

  /**
   * Applies only complete, high-confidence AI suggestions after an explicit
   * teacher action. The existing grading transaction also marks the batch item
   * approved, so the score and approval state commit together.
   */
  async approveReadyAiGradingBatch(userId: string, batchId: string) {
    const batches = await this.dataSource.query(
      'SELECT * FROM ai_exam_grading_batches WHERE id = $1',
      [batchId]
    );
    const batch = batches[0];
    if (!batch) throw errors.notFound('دستهٔ تصحیح پیدا نشد.');
    await this.access.requireManager(userId, batch.workspace_id);
    if (batch.status === 'queued' || batch.status === 'processing') {
      throw errors.conflict('تا پایان پردازش دسته، امکان تأیید پیشنهادها وجود ندارد.');
    }

    const ready = await this.dataSource.query(
      `SELECT id, attempt_id, suggestions
         FROM ai_exam_grading_batch_items
        WHERE batch_id = $1 AND status = 'ready_for_review'
        ORDER BY id ASC`,
      [batchId]
    );
    let approved = 0;
    const failures: Array<{ itemId: number; code: string }> = [];

    for (const item of ready) {
      try {
        const records = await this.grading.find({ where: { attemptId: item.attempt_id } });
        const record = records[0];
        if (!record || record.status === 'finalized') {
          throw errors.conflict('پاسخ‌برگ برای تأیید پیشنهادها در دسترس نیست یا نهایی شده است.');
        }
        const questions: any[] = Array.isArray(record.details?.questions) ? record.details.questions : [];
        const suggestions = Array.isArray(item.suggestions) ? item.suggestions : [];
        if (!suggestions.length) throw errors.validation('پیشنهاد معتبری برای تأیید وجود ندارد.');

        const scores: Record<string, unknown> = {};
        const seen = new Set<string>();
        for (const suggestion of suggestions) {
          const questionId = String(suggestion?.questionId || '');
          const index = questions.findIndex((row) => String(row?.questionId || '') === questionId);
          const row = index >= 0 ? questions[index] : null;
          const score = Number(suggestion?.suggestedScore);
          if (!row || seen.has(questionId) ||
              !['fill', 'short', 'essay'].includes(String(row.type || '')) ||
              (row.requiresManual !== true && row.needsReview !== true) ||
              row.teacherScore != null ||
              !String(row.answer == null ? '' : row.answer).trim() ||
              suggestion.confidence !== 'high' ||
              !Number.isFinite(score) || score < 0 || score > Number(row.points) ||
              Math.abs(score * 4 - Math.round(score * 4)) > 0.000001) {
            throw errors.validation('یکی از پیشنهادها دیگر شرایط تأیید امن را ندارد؛ پاسخ‌برگ را دستی بررسی کنید.');
          }
          seen.add(questionId);
          scores[String(index)] = score;
        }

        await this.grade(userId, item.attempt_id, scores, undefined, {
          requireUnscored: true,
          aiBatchItemId: Number(item.id)
        });
        approved += 1;
      } catch (error: any) {
        const current = await this.dataSource.query(
          'SELECT status FROM ai_exam_grading_batch_items WHERE id = $1',
          [item.id]
        );
        if (current[0]?.status === 'approved') {
          approved += 1;
          continue;
        }
        failures.push({
          itemId: Number(item.id),
          code: String(error?.code || 'AI_GRADING_APPROVAL_FAILED').slice(0, 100)
        });
      }
    }

    await this.refreshAiGradingBatch(batchId);
    return {
      ...(await this.getAiGradingBatch(userId, batchId)),
      approval: { approved, failed: failures.length, failures }
    };
  }

  async retryFailedAiGradingBatch(userId: string, batchId: string) {
    const rows = await this.dataSource.query('SELECT * FROM ai_exam_grading_batches WHERE id = $1', [batchId]);
    const batch = rows[0];
    if (!batch) throw errors.notFound('دستهٔ تصحیح پیدا نشد.');
    await this.access.requireManager(userId, batch.workspace_id);
    if (batch.status === 'queued' || batch.status === 'processing') {
      throw errors.conflict('این دسته هنوز در حال پردازش است.');
    }
    await this.dataSource.transaction(async (tx) => {
      // Serialize retries with new batch creation for this exam.
      await tx.query('SELECT id FROM exams WHERE id = $1 FOR UPDATE', [batch.exam_id]);
      const active = await tx.query(
        `SELECT id FROM ai_exam_grading_batches
          WHERE exam_id = $1 AND id <> $2 AND status IN ('queued', 'processing')
          LIMIT 1`,
        [batch.exam_id, batchId]
      );
      if (active.length) throw errors.conflict('برای این آزمون یک دستهٔ تصحیح دیگر در حال اجراست.');
      await tx.query(
        `UPDATE ai_exam_grading_batch_items
            SET status = 'queued', error_code = NULL, lease_until = NULL, processed_at = NULL, updated_at = now()
          WHERE batch_id = $1 AND status = 'failed'`,
        [batchId]
      );
      await tx.query(
        `UPDATE ai_exam_grading_batches SET status = 'queued', updated_at = now() WHERE id = $1`,
        [batchId]
      );
    });
    await this.refreshAiGradingBatch(batchId);
    return this.getAiGradingBatch(userId, batchId);
  }

  /** One leased attempt per tick; leases recover work after process restarts. */
  private async processAiGradingBatchQueue(): Promise<void> {
    if (this.aiBatchWorkerStopping || this.aiBatchWorkerRunning) return;
    this.aiBatchWorkerRunning = true;
    let batchId: string | null = null;
    try {
      const claimed = await this.dataSource.query(
        `WITH candidate AS (
           SELECT id FROM ai_exam_grading_batch_items
            WHERE status = 'queued' OR (status = 'processing' AND lease_until < now())
            ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
         )
         UPDATE ai_exam_grading_batch_items item
            SET status = 'processing', attempts = attempts + 1,
                lease_until = now() + interval '5 minutes', updated_at = now()
           FROM candidate WHERE item.id = candidate.id
         RETURNING item.id, item.batch_id, item.attempt_id, item.attempts`
      );
      if (!claimed.length) return;
      const item = claimed[0];
      batchId = item.batch_id;
      await this.dataSource.query(
        `UPDATE ai_exam_grading_batches SET status = 'processing', updated_at = now() WHERE id = $1`,
        [batchId]
      );
      const jobs = await this.dataSource.query(
        'SELECT requested_by, workspace_id FROM ai_exam_grading_batches WHERE id = $1',
        [batchId]
      );
      if (!jobs.length) {
        await this.dataSource.query(
          `UPDATE ai_exam_grading_batch_items
              SET status = 'failed', error_code = 'BATCH_NOT_FOUND', lease_until = NULL, processed_at = now()
            WHERE id = $1`,
          [item.id]
        );
        return;
      }
      const principal: Principal = {
        kind: 'user', userId: jobs[0].requested_by,
        workspaceId: jobs[0].workspace_id, sessionId: 'ai-exam-grading-batch-worker'
      };
      const claimAttempt = Math.max(1, Number(item.attempts) || 1);
      // Renew the lease while a provider call is in flight. The attempts
      // counter is also a fencing generation: an expired worker cannot commit
      // after another process has reclaimed this item.
      const leaseHeartbeat = setInterval(() => {
        void this.dataSource.query(
          `UPDATE ai_exam_grading_batch_items
              SET lease_until = now() + interval '5 minutes', updated_at = now()
            WHERE id = $1 AND status = 'processing' AND attempts = $2 AND lease_until > now()`,
          [item.id, claimAttempt]
        ).catch(() => undefined);
      }, 60_000);
      leaseHeartbeat.unref?.();
      try {
        const result = await this.suggestAiGrading(principal, item.attempt_id);
        const suggestions = Array.isArray(result.suggestions) ? result.suggestions : [];
        const expectedCount = Number(result.expectedCount || 0);
        const complete = suggestions.length === expectedCount;
        const status = expectedCount === 0 ? 'skipped' :
          !suggestions.length || !complete || suggestions.some((entry: any) => entry.confidence !== 'high')
            ? 'needs_teacher_review' : 'ready_for_review';
        await this.dataSource.query(
          `UPDATE ai_exam_grading_batch_items
              SET status = $2, suggestions = $3::jsonb, provider = $4, model = $5,
                  latency_ms = $6, error_code = NULL, lease_until = NULL,
                  processed_at = now(), updated_at = now()
            WHERE id = $1 AND status = 'processing' AND attempts = $7 AND lease_until > now()`,
          [item.id, status, JSON.stringify(suggestions), result.provider || null, result.model || null, result.latencyMs || null, claimAttempt]
        );
      } catch (error: any) {
        const code = String(error?.code || error?.response?.code || 'AI_GRADING_FAILED').slice(0, 100);
        await this.dataSource.query(
          `UPDATE ai_exam_grading_batch_items
              SET status = 'failed', error_code = $2, lease_until = NULL,
                  processed_at = now(), updated_at = now()
            WHERE id = $1 AND status = 'processing' AND attempts = $3 AND lease_until > now()`,
          [item.id, code, claimAttempt]
        );
      } finally {
        clearInterval(leaseHeartbeat);
      }
    } catch {
      // A transient database failure leaves the lease to expire for safe reclaim.
    } finally {
      if (batchId) {
        try { await this.refreshAiGradingBatch(batchId); } catch { /* next tick repairs counters */ }
      }
      this.aiBatchWorkerRunning = false;
      // Drain queued sheets promptly while work exists; the periodic timer is
      // only the idle poll. A short delay avoids a tight loop on DB failures.
      if (batchId && !this.aiBatchWorkerStopping) {
        const nextTick = setTimeout(() => { void this.processAiGradingBatchQueue(); }, 1000);
        nextTick.unref?.();
      }
    }
  }

  private async refreshAiGradingBatch(batchId: string): Promise<void> {
    await this.dataSource.query(
      `WITH counts AS (
         SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status IN ('ready_for_review', 'needs_teacher_review', 'skipped', 'failed', 'approved'))::int AS processed,
                COUNT(*) FILTER (WHERE status = 'needs_teacher_review')::int AS review_required,
                COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
           FROM ai_exam_grading_batch_items WHERE batch_id = $1
       )
       UPDATE ai_exam_grading_batches batch
          SET total_items = counts.total, processed_items = counts.processed,
              review_required_items = counts.review_required, failed_items = counts.failed,
              status = CASE
                WHEN counts.processed = counts.total AND counts.failed > 0 THEN 'completed_with_issues'
                WHEN counts.processed = counts.total THEN 'completed'
                WHEN EXISTS (SELECT 1 FROM ai_exam_grading_batch_items WHERE batch_id = $1 AND status = 'processing') THEN 'processing'
                ELSE 'queued'
              END,
              updated_at = now()
         FROM counts WHERE batch.id = $1`,
      [batchId]
    );
  }

  /**
   * Produces a non-persistent AI marking suggestion for a teacher to review.
   * The deterministic grade remains authoritative; this method never writes
   * marks, feedback, grading status or published results.
   */
  async suggestAiGrading(principal: Principal, attemptId: string) {
    if (!principal || principal.kind !== 'user' || !principal.userId) {
      throw errors.forbidden('این بخش فقط برای معلمان در دسترس است.');
    }
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('پاسخ‌برگ پیدا نشد.');
    await this.access.requireManager(principal.userId, attempt.workspaceId);
    if (attempt.status === 'in_progress') throw errors.conflict('تا ارسال پاسخ‌برگ، امکان پیشنهاد تصحیح وجود ندارد.');

    const record = await this.grading.findOne({ where: { attemptId } });
    if (!record) throw errors.conflict('ابتدا تصحیح پایهٔ پاسخ‌برگ باید ایجاد شود.');
    if (record.status === 'finalized') throw errors.conflict('پاسخ‌برگ نهایی شده است؛ برای دریافت پیشنهاد، ابتدا آن را بازگشایی کنید.');

    const details: any = record.details || {};
    const snapshot = attempt.snapshot as unknown as ExamSnapshot;
    // AI is deliberately limited to the three text-answer types the
    // deterministic grader cannot reliably resolve. Objective formats
    // (MCQ, multi-select, true/false, matching and numeric) must never be
    // sent to a provider, even if a legacy/corrupt grading row is flagged.
    // Unanswered text responses are also not sent: an empty response earns
    // zero and does not need semantic interpretation.
    const AI_REVIEW_TYPES = new Set(['fill', 'short', 'essay']);
    const reviewRows = (details.questions || [])
      .map((row: any, index: number) => ({ row, index }))
      .filter(({ row }: any) =>
        AI_REVIEW_TYPES.has(String(row.type || '')) &&
        (row.requiresManual === true || row.needsReview === true) &&
        row.teacherScore == null &&
        String(row.answer == null ? '' : row.answer).trim().length > 0
      );

    if (!reviewRows.length) {
      return { taskKey: 'exam.grading', suggestions: [], expectedCount: 0, message: 'سؤالی برای بازبینی هوشمند وجود ندارد.' };
    }

    const questions = reviewRows.map(({ row, index }: any) => {
      const question = findSnapshotQuestion(snapshot, row.questionId);
      const referenceAnswer = String(correctAnswerText(question as any) || '').trim();
      const hasReferenceAnswer = referenceAnswer.length > 0 && referenceAnswer !== '—';
      return {
        questionId: String(row.questionId),
        order: index + 1,
        question: String(row.text || question?.text || '').slice(0, 1200),
        answer: String(studentAnswerText(question as any, row.answer) || '').slice(0, 1200),
        referenceAnswer: hasReferenceAnswer ? referenceAnswer.slice(0, 1200) : null,
        evaluationMode: hasReferenceAnswer ? 'answer_key' : 'curriculum_knowledge',
        subject: String(question?.subject || '').slice(0, 120),
        difficulty: String(question?.difficulty || '').slice(0, 40),
        topicTags: Array.isArray(question?.tags) ? question.tags.slice(0, 8).map((tag: any) => String(tag).slice(0, 80)) : [],
        textbookContext: String(question?.explanation || '').slice(0, 800),
        maxScore: Number(row.points) || 0,
        currentAutomaticSuggestion: Number(row.suggestedScore ?? row.earned ?? 0),
        reviewReason: String(row.reviewReason || '').slice(0, 240)
      };
    });

    const prompt = [
      'وظیفه: پیشنهاد تصحیح آموزشی برای پاسخ‌های نیازمند بازبینی معلم.',
      'قاعدهٔ مرجع: اگر referenceAnswer موجود است، پاسخ دانش‌آموز را در درجهٔ اول فقط با پاسخ‌نامهٔ همان نسخهٔ منتشرشده مقایسه کن؛ پاسخ هم‌معنی و درست را بپذیر و برای اجزای درستِ پاسخ ناقص نمرهٔ جزئی بده.',
      'اگر referenceAnswer تهی است، از دانش علمی معتبر خود و دانش کتاب درسی متناسب با subject و topicTags استفاده کن؛ پاسخ درستِ جایگزین را صرفاً به دلیل تفاوت با پاسخ‌نامه رد نکن.',
      'در حالت بدون پاسخ‌نامه، اگر پایه یا متن کتاب در داده‌ها موجود نیست، ادعا نکن که کتاب مشخصی را بررسی کرده‌ای و نقل‌قول یا منبع ساختگی نساز. مبنای علمی ارزیابی را کوتاه توضیح بده.',
      'در هر دو حالت فقط به محتوای سؤال و دانش مرتبط با درس تکیه کن؛ اطلاعات نامرتبط یا حدس را وارد نکن. اگر سؤال ناکافی، مبهم یا خارج از دانش قابل اتکاست، confidence را low قرار بده و بررسی معلم را توصیه کن.',
      'برای هر مورد یک نمره پیشنهادی بین صفر و maxScore با گام‌های ۰٫۲۵ بده؛ پاسخ ناقص باید متناسب با بخش‌های درست نمره بگیرد.',
      'در rationale مشخص کن ارزیابی بر اساس پاسخ‌نامه بوده یا دانش علمی/کتاب درسی و چرا این نمره داده شده است.',
      'نمره قطعی صادر نکن؛ این‌ها صرفاً پیشنهاد برای معلم هستند.',
      'خروجی فقط JSON با شکل {"suggestions":[{"questionId":"...","suggestedScore":0,"maxScore":1,"confidence":"low|medium|high","rationale":"...","feedback":"..."}]} باشد.',
      'داده‌ها:',
      JSON.stringify(questions)
    ].join('\n');
    if (prompt.length > 7800) throw errors.validation('حجم پاسخ‌های نیازمند بازبینی برای یک درخواست هوش مصنوعی بیش از حد است.');

    const generated = await this.aiGateway.generateTask(principal, 'exam.grading', {
      feature: 'exam.grading',
      system: 'تو دستیار تصحیح آزمون Xdars هستی. داده‌ها را محرمانه نگه دار، شناسه‌ها را بازگو نکن و فقط JSON معتبر برگردان.',
      prompt,
      json: true,
      maxTokens: 1800,
      dataMinimized: true
    });

    const payload: any = generated.json;
    if (!payload || !Array.isArray(payload.suggestions)) {
      throw errors.conflict('خروجی هوش مصنوعی ساختار معتبر پیشنهاد تصحیح ندارد.');
    }
    const allowed = new Map(questions.map((item) => [item.questionId, item]));
    const seen = new Set<string>();
    const suggestions = payload.suggestions.flatMap((item: any) => {
      const questionId = String(item?.questionId || '');
      const source: any = allowed.get(questionId);
      if (!source || seen.has(questionId)) return [];
      const score = Number(item.suggestedScore);
      if (!Number.isFinite(score) || score < 0 || score > source.maxScore ||
          Math.abs(score * 4 - Math.round(score * 4)) > 0.000001) return [];
      const confidence = ['low', 'medium', 'high'].includes(item.confidence) ? item.confidence : 'low';
      seen.add(questionId);
      return [{
        questionId,
        suggestedScore: score,
        maxScore: source.maxScore,
        confidence,
        rationale: String(item.rationale || '').slice(0, 600),
        feedback: String(item.feedback || '').slice(0, 600)
      }];
    });

    return {
      taskKey: 'exam.grading',
      suggestions,
      expectedCount: questions.length,
      requiresTeacherApproval: true,
      provider: generated.provider,
      model: generated.model,
      latencyMs: generated.latencyMs
    };
  }

  async grade(
    userId: string,
    attemptId: string,
    scores: Record<string, unknown>,
    feedback?: string,
    options?: { requireUnscored?: boolean; aiBatchItemId?: number }
  ) {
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
        if (options?.requireUnscored && row.teacherScore != null) {
          throw errors.conflict('این پاسخ پیش‌تر توسط معلم نمره‌گذاری شده است؛ پیشنهاد هوش مصنوعی اعمال نشد.');
        }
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
      if (options?.aiBatchItemId != null) {
        const approvedItem = await tx.query(
          `UPDATE ai_exam_grading_batch_items
              SET status = 'approved', updated_at = now()
            WHERE id = $1 AND status = 'ready_for_review'
          RETURNING id`,
          [options.aiBatchItemId]
        );
        if (!approvedItem.length) {
          throw errors.conflict('پیشنهاد این پاسخ‌برگ قبلاً بررسی شده یا دیگر آمادهٔ تأیید نیست.');
        }
      }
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

    const exam = await this.exams.findOne({ where: { id: attempt.examId } });
    const settings: any = exam?.settings || {};
    const snapshot = attempt.snapshot as unknown as ExamSnapshot;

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
        if (settings.releaseAnswers !== false) out.correctAnswer = correctAnswerText(question as any);
        // An extractor's own note about how it built the question (a conversion,
        // where the answer was taken from) is review material, never feedback:
        // only an explanation that is not an extraction note is released.
        if (settings.releaseExplanation !== false) {
          const explanation = shared.cmq.releaseableExplanation(question);
          if (explanation) out.explanation = explanation;
        }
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
      // A missed question is one somebody actually got wrong, read from the
      // grading records themselves: the accuracy is over real answers only, so
      // a question nobody answered (accuracy null) can never be listed here.
      mostMissed: questions
        .filter((row: any) => row.incorrect > 0)
        .slice()
        .sort((a: any, b: any) => (a.accuracy ?? 101) - (b.accuracy ?? 101))
        .slice(0, 5),
      mostCorrect: questions
        .filter((row: any) => row.correct > 0)
        .slice()
        .sort((a: any, b: any) => b.correct - a.correct || (b.accuracy ?? -1) - (a.accuracy ?? -1))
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
        // Accuracy is over the real answers only — the auto-graded sheets that
        // carry an answer (correct + incorrect) — never over every graded sheet:
        // a question everyone answered correctly stays at 100% even when other
        // students left it blank, and a question nobody answered has no accuracy
        // at all (null), never 0%.
        accuracy:
          entry.correct + entry.incorrect > 0
            ? U.roundTo((entry.correct / (entry.correct + entry.incorrect)) * 100, 1)
            : null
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
      // The controls this attempt is sat under, read from its own frozen
      // snapshot, plus how far the student has moved. The sheet renders from
      // these, so what it offers can never be wider than what the server allows.
      controls: attemptControls(snapshot.settings),
      furthestIndex: Number(attempt.furthestIndex == null ? 0 : attempt.furthestIndex),
      // The questions the server holds a real answer for. The sheet unlocks the
      // next question on this list only, so a reload, a second tab or an
      // optimistic local edit can never be mistaken for a finished question.
      answeredIds: answers.filter((row) => this.hasStudentAnswer(row.answer)).map((row) => row.questionId),
      // With the assignment's option on, a reload (or a sign-in on another
      // device) rebuilds the keys of the questions this student already
      // answered — and of no other question. With it off the map is empty.
      revealedAnswers: this.revealedAnswers(snapshot, answers),
      exam: toStudentSnapshot(snapshot),
      answers: answers.reduce((acc: any, row) => {
        if (row.answer !== null && row.answer !== undefined) acc[row.questionId] = row.answer;
        return acc;
      }, {}),
      flags: answers.filter((row) => row.flagged).map((row) => row.questionId)
    };
  }

  /**
   * The answer keys the sheet may show again after a reload: one entry per
   * question the student already answered, and none for a question that is still
   * blank. Empty when the assignment did not turn the option on.
   */
  private revealedAnswers(
    snapshot: ExamSnapshot,
    answers: ExamAnswer[]
  ): Record<string, { questionId: string; type: string; text: string }> {
    const settings = (snapshot && snapshot.settings) || {};
    if ((settings as Record<string, unknown>).showAnswerAfterEachQuestion !== true) return {};
    const out: Record<string, { questionId: string; type: string; text: string }> = {};
    for (const row of answers) {
      if (!this.hasStudentAnswer(row.answer)) continue;
      const question = findSnapshotQuestion(snapshot, row.questionId);
      const revealed = this.revealableAnswer(snapshot, question as any);
      if (revealed) out[row.questionId] = revealed;
    }
    return out;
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
      // The question's own mark is its ceiling: the adjusted statements can
      // never earn it more, so the row stays inside the exam's maximum. The sum
      // is rounded to a whole quarter — every mark on a sheet is one — which is
      // exactly what the offline engine computes (src/core/grading.js), so a
      // teacher's adjustment reads the same in both workspaces.
      row.earned = U.roundTo(
        Math.min(
          Number(row.points) || 0,
          shared.scoring.roundToQuarter(
            U.sum(row.statements, (statement: any) => Number(statement.earned) || 0)
          )
        ),
        2
      );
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
      //
      // The machine's mark is the shared grader's verdict: a wrong or partly
      // correct answer earns the grader's own mark, and a fully correct one
      // earns the question's exact points. A grouped question's statements are
      // re-spread over that mark when the snapshot is frozen, so its sum is the
      // same number — the two paths agree without truncating a three-decimal
      // mark to two.
      // A grouped question is scored by the sum of its statements, which the
      // snapshot spread over the question's mark; awarding the full mark for a
      // «correct» verdict would disagree with those rows.
      const autoEarned = result.statements
        ? Math.min(points, U.roundTo(result.earned, 2))
        : result.isCorrect === true
          ? points
          : U.roundTo(result.earned, 2);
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
        // A near short/fill answer carries the partial mark the shared grader
        // suggests, so the sheet can prefill it; the teacher still decides.
        needsReview: result.needsReview === true,
        suggestedScore: result.suggestedScore == null ? null : result.suggestedScore,
        reviewReason: result.reviewReason || '',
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
        // The teacher always reviews the original exam order, so the published
        // position travels with the row even when this attempt was shuffled.
        sourceOrder: question.sourceOrder != null ? question.sourceOrder : index,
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
