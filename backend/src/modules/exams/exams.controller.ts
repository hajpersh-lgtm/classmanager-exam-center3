import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { Exam, ExamAttempt, ExamQuestion, Question } from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import { shared } from '../../shared/engine';
import { listResponse, parseListWindow, runListWindow } from '../../common/pagination';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { CmqSourceDocumentsService } from '../questions/cmq-source-documents.service';
import { buildSnapshot, toStudentSnapshot } from './snapshot';
import { CmqExamVerdict, cmqExamVerdict, examQuestionMessage } from './exam-question-policy';
import {
  CmqClassification,
  effectiveClassification,
  readRegistry
} from '../questions/cmq-question-registry';

function actor(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

@Controller()
@UseGuards(SessionGuard)
export class ExamsController {
  constructor(
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
    private readonly cmqSources: CmqSourceDocumentsService,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(ExamQuestion) private readonly links: Repository<ExamQuestion>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(ExamAttempt) private readonly attempts: Repository<ExamAttempt>
  ) {}

  /**
   * The workspace exam list.
   *
   * `?page`/`?pageSize` opt into the shared paginated envelope; without them
   * the route answers with the bare array it always did. Either way the rows
   * are ordered by `created_at DESC, id DESC`: the id tiebreaker makes the
   * order total, so two exams created in the same millisecond can never swap
   * places between two pages and be shown twice (or skipped).
   */
  @Get('workspaces/:workspaceId/exams')
  async list(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Query() query?: Record<string, unknown>
  ) {
    await this.access.requireMember(actor(principal), workspaceId);
    const window = parseListWindow(query);
    const qb = this.exams
      .createQueryBuilder('exam')
      .where('exam.workspace_id = :workspaceId', { workspaceId })
      .orderBy('exam.created_at', 'DESC')
      .addOrderBy('exam.id', 'DESC');
    const { rows, total } = await runListWindow<Exam>(qb, window);
    return listResponse(await this.views(rows), total, window);
  }

  @Post('workspaces/:workspaceId/exams')
  async create(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const userId = actor(principal);
    await this.access.requireManager(userId, workspaceId);
    const title = String(body?.title || '').trim();
    if (!title) throw errors.validation('عنوان آزمون الزامی است.');
    // The questions are validated inside the same transaction that writes the
    // exam, under a share lock on every question row, so a rejected question
    // never leaves an empty draft behind and a concurrent edit or archive of a
    // chosen question waits for this transaction instead of slipping between the
    // check and the write.
    const exam = await this.dataSource.transaction(async (tx) => {
      const { list } = await this.validatedRows(tx, workspaceId, body?.questions);
      const saved = await tx.save(Exam, {
        workspaceId,
        title: title.slice(0, 200),
        description: String(body?.description || '').slice(0, 4000),
        grade: String(body?.grade || '').trim().slice(0, 60),
        subject: String(body?.subject || '').trim().slice(0, 120),
        durationMinutes: Math.max(0, Math.floor(Number(body?.durationMinutes) || 0)),
        type: body?.type === 'practice' ? 'practice' : 'graded',
        settings: this.cleanSettings(body?.settings),
        status: 'draft',
        createdBy: userId
      });
      await this.writeQuestions(tx, saved.id, list);
      return saved;
    });
    await this.audit.record({ workspaceId, actorUserId: userId, action: 'exam.created', entity: 'exam', entityId: exam.id });
    return this.view(exam);
  }

  /** Copies an exam as a new draft, keeping its questions, points and settings. */
  @Post('exams/:id/duplicate')
  async duplicate(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const userId = actor(principal);
    await this.access.requireManager(userId, exam.workspaceId);

    // A copy attaches its questions exactly like a new exam does: every row is
    // re-checked (still in this workspace, still active, still verified against
    // its source) under a share lock before the link is written, so a copy can
    // not carry a question that has since become unusable.
    const copy = await this.dataSource.transaction(async (tx) => {
      const links = await tx.getRepository(ExamQuestion).find({ where: { examId: id }, order: { position: 'ASC' } });
      const saved = await tx.save(Exam, {
        workspaceId: exam.workspaceId,
        title: (exam.title + ' (کپی)').slice(0, 200),
        description: exam.description,
        grade: exam.grade,
        subject: exam.subject,
        durationMinutes: exam.durationMinutes,
        type: exam.type,
        settings: exam.settings,
        status: 'draft',
        createdBy: userId
      });
      if (links.length) {
        const { list } = await this.validatedRows(
          tx,
          exam.workspaceId,
          links.map((link) => ({ questionId: link.questionId, points: Number(link.points) }))
        );
        await this.writeQuestions(tx, saved.id, list);
      }
      return saved;
    });
    await this.audit.record({
      workspaceId: exam.workspaceId,
      actorUserId: userId,
      action: 'exam.duplicated',
      entity: 'exam',
      entityId: copy.id,
      metadata: { sourceId: exam.id }
    });
    return this.view(copy);
  }

  @Get('exams/:id')
  async get(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    await this.access.requireMember(actor(principal), exam.workspaceId);
    return this.view(exam, true);
  }

  @Patch('exams/:id')
  async update(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const userId = actor(principal);
    await this.access.requireManager(userId, exam.workspaceId);
    if (exam.status !== 'draft') throw errors.conflict('آزمون منتشرشده قابل ویرایش نیست. ابتدا نسخه جدید بسازید.');

    await this.dataSource.transaction(async (tx) => {
      // The draft is re-read under a write lock: a publish that commits while
      // this request runs can not be overwritten by an edit that started before
      // it, and the question rows are validated under the same transaction that
      // replaces the links.
      const locked = await tx
        .getRepository(Exam)
        .createQueryBuilder('exam')
        .setLock('pessimistic_write')
        .where('exam.id = :id', { id })
        .getOne();
      if (!locked) throw errors.notFound('آزمون پیدا نشد.');
      if (locked.status !== 'draft') throw errors.conflict('آزمون منتشرشده قابل ویرایش نیست. ابتدا نسخه جدید بسازید.');
      const list = body?.questions != null ? (await this.validatedRows(tx, locked.workspaceId, body.questions)).list : null;
      await tx.update(
        Exam,
        { id },
        {
          title: body?.title != null ? String(body.title).trim().slice(0, 200) : locked.title,
          description: body?.description != null ? String(body.description).slice(0, 4000) : locked.description,
          grade: body?.grade != null ? String(body.grade).trim().slice(0, 60) : locked.grade,
          subject: body?.subject != null ? String(body.subject).trim().slice(0, 120) : locked.subject,
          durationMinutes:
            body?.durationMinutes != null ? Math.max(0, Math.floor(Number(body.durationMinutes) || 0)) : locked.durationMinutes,
          type: body?.type === 'practice' || body?.type === 'graded' ? body.type : locked.type,
          settings: body?.settings != null ? this.cleanSettings(body.settings) : locked.settings,
          updatedAt: new Date()
        }
      );
      if (list) await this.writeQuestions(tx, id, list);
    });
    await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.updated', entity: 'exam', entityId: id });
    return this.view(await this.exams.findOneOrFail({ where: { id } }));
  }

  @Post('exams/:id/publish')
  async publish(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const userId = actor(principal);
    const ctx = await this.access.requireManager(userId, exam.workspaceId);

    // Auto-grading rules are a workspace setting in the offline app; an exam
    // that carries its own rules keeps them, otherwise the workspace wins.
    const workspaceGrading = (ctx.workspace.settings as any)?.grading || null;
    // Publishing freezes the exam into an immutable snapshot, so it re-validates
    // every attached question in one transaction: the exam row is locked, the
    // question rows are locked for the duration, and the snapshot is built from
    // exactly the rows that were checked. A question edited, archived or
    // un-grounded while the publish runs either waits for it or is refused.
    const snapshot = await this.dataSource.transaction(async (tx) => {
      const locked = await tx
        .getRepository(Exam)
        .createQueryBuilder('exam')
        .setLock('pessimistic_write')
        .where('exam.id = :id', { id })
        .getOne();
      if (!locked) throw errors.notFound('آزمون پیدا نشد.');
      const links = await tx.getRepository(ExamQuestion).find({ where: { examId: id }, order: { position: 'ASC' } });
      if (!links.length) throw errors.validation('آزمون بدون سؤال قابل انتشار نیست.');
      if (locked.status === 'published' && locked.publishedSnapshot) {
        const attempts = await tx.getRepository(ExamAttempt).count({ where: { examId: id } });
        if (attempts > 0) throw errors.conflict('این آزمون شرکت‌کننده دارد؛ نسخه منتشرشده تغییر نمی‌کند.');
      }
      const { list, bank } = await this.validatedRows(
        tx,
        locked.workspaceId,
        links.map((link) => ({ questionId: link.questionId, points: Number(link.points) })),
        'publish'
      );
      // The score table is a server rule, not a form hint: an exam is published
      // only when its questions and their statements add up to exactly 20 points
      // in whole quarters. The shared scoring module does the arithmetic in
      // quarter units, so no floating-point residue can pass or block a publish.
      const scoreIssues = shared.scoring.totalIssues(this.scoreItems(list, bank)) as Array<{ code: string; message: string }>;
      if (scoreIssues.length) {
        throw errors.validation(scoreIssues[0].message, { code: scoreIssues[0].code, issues: scoreIssues });
      }
      const built = buildSnapshot(locked, links, Array.from(bank.values()), workspaceGrading);
      if (!(Number(built.totalScore) > 0)) throw errors.validation('مجموع بارم آزمون باید بیشتر از صفر باشد.');
      await tx.update(
        Exam,
        { id },
        { status: 'published', publishedSnapshot: built as any, publishedAt: new Date(), updatedAt: new Date() }
      );
      return built;
    });
    await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.published', entity: 'exam', entityId: id });
    return this.view(await this.exams.findOneOrFail({ where: { id } }), true);
  }

  /**
   * The proposal a teacher confirms before a draft can be published.
   *
   * It only reads: the current score table, the reasons it is not publishable,
   * and — when the marks can be rescaled — the question points that would make
   * the total exactly 20 in whole quarters. The teacher applies the proposal
   * through the normal exam update, then publishes; nothing here writes.
   */
  @Post('exams/:id/score-plan')
  async scorePlan(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    await this.access.requireManager(actor(principal), exam.workspaceId);
    if (exam.status !== 'draft') {
      throw errors.conflict('بارم آزمون منتشرشده تغییر نمی‌کند؛ ابتدا نسخه جدید بسازید.');
    }
    const links = await this.links.find({ where: { examId: id }, order: { position: 'ASC' } });
    if (!links.length) throw errors.validation('آزمون بدون سؤال بارم کل ندارد.');
    const items = links.map((link) => ({ id: link.questionId, points: Number(link.points) }));
    const issues = shared.scoring.totalIssues(items) as Array<{ code: string; message: string }>;
    const plan = shared.scoring.allocateTotal(items) as any;
    return {
      total: shared.scoring.totalOf(items),
      target: shared.scoring.DEFAULT_TOTAL,
      issues,
      ok: plan.ok === true,
      message: plan.ok ? '' : plan.message || '',
      changes: plan.ok ? plan.changes.map((change: any) => ({ questionId: change.id, from: change.from, to: change.to })) : [],
      items: plan.ok ? plan.items.map((item: any) => ({ questionId: item.id, points: item.points })) : []
    };
  }

  @Post('exams/:id/archive')
  async archive(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const userId = actor(principal);
    await this.access.requireManager(userId, exam.workspaceId);
    await this.exams.update({ id }, { status: 'archived', updatedAt: new Date() });
    await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.archived', entity: 'exam', entityId: id });
    return { ok: true };
  }

  @Delete('exams/:id')
  async remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const userId = actor(principal);
    await this.access.requireManager(userId, exam.workspaceId);
    const attempts = await this.attempts.count({ where: { examId: id } });
    if (attempts > 0) throw errors.conflict('آزمون دارای شرکت‌کننده قابل حذف نیست؛ آن را بایگانی کنید.');
    await this.dataSource.transaction(async (tx) => {
      await tx.delete(ExamQuestion, { examId: id });
      await tx.delete(Exam, { id });
    });
    await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.deleted', entity: 'exam', entityId: id });
    return { ok: true };
  }

  /**
   * Teacher preview: the full snapshot, keys included (teacher-only route).
   * A draft is previewed from its current questions without publishing them —
   * the teacher checks the wording, options and score table before finalizing.
   */
  @Get('exams/:id/preview')
  async preview(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const exam = await this.exams.findOne({ where: { id } });
    if (!exam) throw errors.notFound('آزمون پیدا نشد.');
    const ctx = await this.access.requireMember(actor(principal), exam.workspaceId);
    if (exam.publishedSnapshot) {
      const snapshot: any = exam.publishedSnapshot;
      return { exam: toStudentSnapshot(snapshot), keys: snapshot.questions, draft: false };
    }
    if (exam.status !== 'draft') throw errors.conflict('آزمون هنوز منتشر نشده است.');
    const links = await this.links.find({ where: { examId: id }, order: { position: 'ASC' } });
    if (!links.length) throw errors.validation('آزمون بدون سؤال پیش‌نمایش ندارد.');
    const bank = await this.questions.findByIds(links.map((link) => link.questionId));
    if (bank.length !== links.length) throw errors.validation('یکی از سؤال‌های آزمون در بانک سؤال موجود نیست.');
    const workspaceGrading = (ctx.workspace.settings as any)?.grading || null;
    const snapshot: any = buildSnapshot(exam, links, bank, workspaceGrading);
    return { exam: toStudentSnapshot(snapshot), keys: snapshot.questions, draft: true };
  }

  /**
   * Validates the question rows inside the caller's transaction and returns both
   * the link list to write and the question rows it read.
   *
   * Every row is read with a share lock, so an edit or archive of a chosen
   * question can not commit between this check and the write that attaches it —
   * the race the exam route has to close. The row that was validated is the row
   * that is attached, and the same rows are what a published snapshot is built
   * from.
   *
   * What is checked, in order: the id is a question id, the question exists,
   * it belongs to this workspace, it is still `active`, and — for a question
   * that came from CMQ — its content is complete, it carries an approval this
   * server signed for exactly this row and this content, and it is not carrying
   * the teacher's recorded rejection. No source document is opened.
   */
  /**
   * The score table the shared validator reads: each question with its exam
   * mark and, for a grouped true/false question, its statements re-spread over
   * that mark exactly as the published snapshot will carry them.
   */
  private scoreItems(
    list: Array<{ questionId: string; points: number }>,
    bank: Map<string, Question>
  ): Array<{ id: string; points: number; statements?: any[] }> {
    return list.map((link) => {
      const payload = (bank.get(link.questionId)?.payload || {}) as any;
      const statements = Array.isArray(payload.statements)
        ? payload.statements.filter((statement: any) => statement && typeof statement === 'object')
        : [];
      return {
        id: link.questionId,
        points: Number(link.points),
        statements: statements.length ? (shared.schema.rescaleStatements(statements, link.points) as any[]) : undefined
      };
    });
  }

  private async validatedRows(
    manager: EntityManager,
    workspaceId: string,
    rows: any,
    mode: 'draft' | 'publish' = 'draft'
  ): Promise<{ list: Array<{ questionId: string; points: number }>; bank: Map<string, Question> }> {
    const requested: any[] = Array.isArray(rows) ? rows : [];
    for (const row of requested) {
      // A non-uuid id can never match a question, and letting it through only
      // makes Postgres log a failed query.
      if (!isUuid(row?.questionId)) throw errors.validation('سؤال انتخاب‌شده معتبر نیست.');
    }
    if (!requested.length) return { list: [], bank: new Map() };
    const ids = Array.from(new Set(requested.map((row) => String(row.questionId))));
    const locked = await manager
      .getRepository(Question)
      .createQueryBuilder('q')
      .setLock('pessimistic_read')
      .where('q.id IN (:...ids)', { ids })
      .getMany();
    const bank = new Map(locked.map((row) => [row.id, row]));
    // What each question *is*, read from the registry inside this same
    // transaction. The payload can not downgrade it: a question registered as
    // CMQ keeps the full gate even if its `cmq` block has been stripped, and a
    // question with no usable registry row is unclassified rather than ordinary.
    const registry = await readRegistry(manager, workspaceId, ids);
    const list = [];
    for (const row of requested) {
      const question = bank.get(String(row.questionId));
      if (!question || question.workspaceId !== workspaceId) {
        throw errors.validation('سؤال انتخاب‌شده متعلق به این فضای کاری نیست.');
      }
      if (question.status !== 'active') {
        throw errors.validation('سؤال بایگانی‌شده یا غیرفعال را نمی‌توان در آزمون قرار داد.', { questionId: question.id });
      }
      const classification = effectiveClassification(registry.get(question.id), question.payload, workspaceId);
      const verdict = this.cmqVerdict(question, classification);
      // An unclassified row may sit in a draft so a teacher can keep working,
      // but it can not be part of a published exam: publishing is the moment the
      // question becomes exam content for students.
      const usable = verdict === 'ok' || verdict === 'not_cmq' || (verdict === 'unclassified' && mode !== 'publish');
      if (!usable) throw errors.validation(examQuestionMessage(verdict), { questionId: question.id });
      const points = Number(row.points);
      // A zero-point question is never intentional: it silently removes the
      // question from the exam total. The question bank enforces the same rule.
      if (!Number.isFinite(points) || points <= 0) throw errors.validation('بارم هر سؤال باید بیشتر از صفر باشد.');
      if (points > 100) throw errors.validation('بارم هر سؤال حداکثر ۱۰۰ است.');
      // A grouped true/false question carries the bank's own rules into the
      // exam: 3–6 statements whose marks add up to the question's own mark. The
      // exam's mark may differ from the bank's — the published snapshot re-spreads
      // the statements over it — but a question whose own marks do not add up, or
      // whose statement count is outside the rule, never joins an exam.
      const payload = (question.payload || {}) as any;
      // Rows without an id are still statements: dropping them here would let a
      // key-less list through as «no statements». The bank's own rules judge
      // every row; ids are filled in when the snapshot is frozen.
      const statements = Array.isArray(payload.statements)
        ? payload.statements.filter((statement: any) => statement && typeof statement === 'object')
        : [];
      if (statements.length) {
        const issues = shared.schema.statementIssues(statements, Number(payload.points)) as string[];
        if (issues.length) throw errors.validation(issues[0], { questionId: question.id, issues });
        // The exam's own mark re-spreads the statements over itself. A mark that
        // can not be spread into whole quarters leaves statement marks that do
        // not add up to the question, so it is refused here, not at grading time.
        const spread = shared.schema.rescaleStatements(statements, points) as any[];
        const spreadIssues = shared.schema.statementIssues(spread, points) as string[];
        if (spreadIssues.length) {
          throw errors.validation(spreadIssues[0], { questionId: question.id, issues: spreadIssues });
        }
      }
      // The score is stored exactly as entered: a value stated by the source
      // document must not be rounded on its way into the exam.
      list.push({ questionId: question.id, points: points });
    }
    return { list, bank };
  }

  /**
   * The CMQ policy for one question, decided on the server at attach time.
   *
   * The stored approval and content fingerprint come from the payload the
   * server wrote; no document is loaded, so nothing here can be re-proved
   * against a file — and no question is blocked or cleared by one.
   *
   * What the question *is* comes from the registry, never from the payload. This
   * method used to short-circuit to `not_cmq` whenever `payload.cmq.sourceEvidence`
   * was missing, which made deleting one field the way to turn a CMQ question
   * into an ordinary one — the exact fail-open this gate exists to prevent. It
   * now delegates every classification to the shared policy.
   */
  private cmqVerdict(question: Question, classification: CmqClassification): CmqExamVerdict {
    const payload: any = question.payload || {};
    // The decision is the registry classification plus the teacher's own
    // approval of this exact content. No source document is read: a question is
    // never blocked, or cleared, by a PDF it may or may not point at.
    return cmqExamVerdict(payload, null, question.id, classification);
  }

  private async writeQuestions(tx: any, examId: string, list: Array<{ questionId: string; points: number }>) {
    await tx.delete(ExamQuestion, { examId });
    for (let index = 0; index < list.length; index += 1) {
      await tx.insert(ExamQuestion, {
        examId,
        questionId: list[index].questionId,
        position: index,
        points: String(list[index].points)
      });
    }
  }

  private cleanSettings(input: any) {
    const settings = input && typeof input === 'object' ? input : {};
    return {
      releaseAnswers: settings.releaseAnswers !== false,
      releaseExplanation: settings.releaseExplanation !== false,
      showScoreBeforeRelease: settings.showScoreBeforeRelease === true,
      // Exam controls. Each one has a permissive default, and a missing key means
      // that default, so an exam saved before these controls existed keeps
      // behaving exactly as it did: questions in the teacher's order, going back
      // allowed, no supervision events.
      shuffleQuestions: settings.shuffleQuestions === true,
      allowPreviousQuestion: settings.allowPreviousQuestion !== false,
      proctoring: settings.proctoring === true,
      // null means «use the workspace auto-grading rules» at publish time.
      grading: settings.grading && typeof settings.grading === 'object' ? settings.grading : null
    };
  }

  /**
   * The list shape for a page of exams in a fixed number of queries. The old
   * shape called `view()` once per row — a links query and an attempt count
   * each — so a 60-exam page issued 121 round trips. Two batched lookups
   * replace them: the page costs 3 queries, or 4 with the paging count.
   */
  private async views(rows: Exam[]) {
    if (!rows.length) return [];
    const ids = rows.map((row) => row.id);
    const [links, attemptRows] = await Promise.all([
      this.links.find({ where: { examId: In(ids) }, order: { position: 'ASC' } }),
      this.attempts
        .createQueryBuilder('attempt')
        .select('attempt.exam_id', 'id')
        .addSelect('COUNT(*)', 'count')
        .where('attempt.exam_id IN (:...ids)', { ids })
        .groupBy('attempt.exam_id')
        .getRawMany()
    ]);
    // Rows of one exam keep their position order: the query is sorted by
    // position globally, and one exam's positions are distinct.
    const linksByExam = new Map<string, ExamQuestion[]>();
    for (const link of links) {
      const list = linksByExam.get(link.examId);
      if (list) list.push(link);
      else linksByExam.set(link.examId, [link]);
    }
    const countByExam = new Map<string, number>(attemptRows.map((row: any) => [String(row.id), Number(row.count)]));
    return rows.map((row) => this.shape(row, linksByExam.get(row.id) || [], countByExam.get(row.id) || 0));
  }

  private async view(exam: Exam, withQuestions = false) {
    const [links, attempts] = await Promise.all([
      this.links.find({ where: { examId: exam.id }, order: { position: 'ASC' } }),
      this.attempts.count({ where: { examId: exam.id } })
    ]);
    return this.shape(exam, links, attempts, withQuestions);
  }

  private shape(exam: Exam, links: ExamQuestion[], attempts: number, withQuestions = false) {
    const out: any = {
      id: exam.id,
      workspaceId: exam.workspaceId,
      title: exam.title,
      description: exam.description,
      grade: exam.grade || '',
      subject: exam.subject || '',
      duration: exam.durationMinutes,
      durationMinutes: exam.durationMinutes,
      type: exam.type,
      settings: exam.settings,
      status: exam.status,
      publishedAt: exam.publishedAt,
      createdAt: exam.createdAt,
      updatedAt: exam.updatedAt,
      attemptCount: attempts,
      /** Received from the bank: which entry, and which copy this one replaced. */
      sourceSharedExamId: exam.sourceSharedExamId || null,
      supersedesExamId: exam.supersedesExamId || null,
      questions: links.map((link) => ({ questionId: link.questionId, points: Number(link.points), position: link.position }))
    };
    if (withQuestions && exam.publishedSnapshot) out.snapshot = exam.publishedSnapshot;
    return out;
  }
}
