import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import {
  Exam,
  ExamQuestion,
  Question,
  SharedExam,
  SharedExamImport,
  SharedExamUpdate,
  SharedExamVersion,
  TeacherProfile,
  User
} from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import { shared } from '../../shared/engine';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { buildSnapshot, toStudentSnapshot } from '../exams/snapshot';
import { cmqBankVerdict, cmqExamVerdict, examQuestionMessage } from '../exams/exam-question-policy';
import { effectiveClassification, readRegistry } from '../questions/cmq-question-registry';
import { CmqSourceDocumentsService } from '../questions/cmq-source-documents.service';
import { copyExamFromSnapshot } from './copy';
import { examContentHash as contentHash } from './hash';
import { diffVersions, metaOfVersion } from './version-diff';
import { DedupService } from '../dedup/dedup.service';

function actor(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

/**
 * The question rows a received exam was built from, in exam order.
 *
 * A copy is a set of brand-new rows, so the CMQ policy has to be judged on these
 * ids — never on the ids of the bank rows the snapshot was frozen from, whose
 * signatures can not vouch for a row this workspace just created.
 */
async function copiedQuestions(tx: EntityManager, examId: string): Promise<Question[]> {
  const links = await tx.getRepository(ExamQuestion).find({ where: { examId }, order: { position: 'ASC' } });
  if (!links.length) return [];
  const rows = await tx.getRepository(Question).findByIds(links.map((link) => link.questionId));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return links.map((link) => byId.get(link.questionId)).filter((row): row is Question => !!row);
}

/** The three difficulty values the question bank already uses. */
const DIFFICULTIES = ['آسان', 'متوسط', 'دشوار'];

/**
 * Administrative moderation states that keep an entry out of the public bank.
 * They never rewrite the entry, its versions or its recipients; a publisher
 * simply cannot re-publish over a decision until an administrator restores it.
 */
const BLOCKED_MODERATION = ['rejected', 'suspended', 'revoked'];

function moderationBlocks(row: { moderationStatus?: string } | null | undefined): boolean {
  return !!row && BLOCKED_MODERATION.includes(String(row.moderationStatus || ''));
}

// The publication fingerprint lives in ./hash so the publish path and the
// duplicate scan can never disagree about what "same content" means.


/**
 * The shared exam bank («بانک آزمون همکاران»).
 *
 * Publication freezes a full copy of the teacher's exam into `shared_exams`.
 * Every read of the bank — listing, preview, import — uses that frozen copy,
 * never the source exam, so the source can change freely. Importing builds a
 * new exam in the receiving workspace with brand-new question rows: the copy
 * and the original share no mutable state in either direction, and a received
 * copy goes through the normal draft → publish flow for that teacher's own
 * students (whose attempts keep their own immutable snapshots).
 */
@Controller()
@UseGuards(SessionGuard)
export class SharedExamsController {
  constructor(
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
    @InjectRepository(SharedExam) private readonly bank: Repository<SharedExam>,
    @InjectRepository(SharedExamImport) private readonly imports: Repository<SharedExamImport>,
    @InjectRepository(SharedExamVersion) private readonly versions: Repository<SharedExamVersion>,
    @InjectRepository(SharedExamUpdate) private readonly updates: Repository<SharedExamUpdate>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(ExamQuestion) private readonly links: Repository<ExamQuestion>,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(TeacherProfile) private readonly profiles: Repository<TeacherProfile>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly dedup: DedupService,
    private readonly cmqSources: CmqSourceDocumentsService
  ) {}

  // ------------------------------------------------------------------- browse

  /** The public bank: published entries only, paged, sanitized. */
  @Get('shared-exams')
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    const user = actor(principal);
    // A duplicate copy leaves the public listing on its own; its owner still
    // sees it in the workspace views and keeps every version it published.
    const qb = this.bank
      .createQueryBuilder('s')
      .where("s.status = 'published'")
      .andWhere("s.publication_state = 'active'")
      .andWhere("COALESCE(s.moderation_status, '') NOT IN ('rejected', 'suspended', 'revoked')");
    this.applyFilters(qb, query);
    const total = await qb.getCount();
    const { page, pageSize } = this.paging(query);
    this.applySort(qb, query);
    const rows = await qb.skip((page - 1) * pageSize).take(pageSize).getMany();
    const flags = await this.flags(rows, query?.workspaceId, user);
    const counts = await this.importCounts(rows.map((row) => row.id));
    return {
      items: rows.map((row) => this.bankView(row, flags, counts.get(row.id) || 0)),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      options: await this.filterOptions()
    };
  }

  /** Full preview: student view plus the answer keys (teacher-only route). */
  @Get('shared-exams/:id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() query: Record<string, string>) {
    const user = actor(principal);
    const row = await this.bank.findOne({ where: { id } });
    if (!row || row.status === 'removed') throw errors.notFound('آزمون بانک پیدا نشد.');
    // A withdrawn or duplicate entry is no longer public; only its own workspace
    // may review it.
    if (row.status !== 'published' || row.publicationState !== 'active' || moderationBlocks(row)) {
      await this.access.requireManager(user, row.workspaceId);
    }
    const flags = await this.flags([row], query?.workspaceId, user);
    const counts = await this.importCounts([row.id]);
    const snapshot: any = row.snapshot || {};
    return {
      ...this.bankView(row, flags, counts.get(row.id) || 0),
      exam: toStudentSnapshot(snapshot),
      keys: Array.isArray(snapshot.questions) ? snapshot.questions : [],
      settings: snapshot.settings || {}
    };
  }

  // ------------------------------------------------------------------ publish

  /** Publishes one of the workspace's own exams to the bank. */
  @Post('workspaces/:workspaceId/shared-exams')
  async publish(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const user = actor(principal);
    const ctx = await this.access.requireManager(user, workspaceId);
    const examId = String(body?.examId || '');
    if (!isUuid(examId)) throw errors.validation('آزمون انتخاب‌شده معتبر نیست.');
    // Read and validate the source exam, its links and every question under
    // share locks. The snapshot is built from those exact locked rows, so a
    // concurrent edit can neither slip between CMQ verification and snapshot
    // creation nor publish content that was never verified.
    const { exam, snapshot } = await this.dataSource.transaction(async (tx) => {
      await tx.query('SELECT id FROM exams WHERE id = $1 AND workspace_id = $2 FOR SHARE', [examId, workspaceId]);
      const exam = await tx.getRepository(Exam).findOne({ where: { id: examId, workspaceId } });
      if (!exam) throw errors.notFound('آزمون پیدا نشد.');
      if (exam.status === 'archived') throw errors.conflict('آزمون بایگانی‌شده قابل انتشار در بانک نیست.');

      const links = await tx.getRepository(ExamQuestion)
        .createQueryBuilder('link')
        .setLock('pessimistic_read')
        .where('link.exam_id = :examId', { examId })
        .orderBy('link.position', 'ASC')
        .getMany();
      if (!links.length) throw errors.validation('آزمون بدون سؤال قابل انتشار در بانک نیست.');

      const ids = Array.from(new Set(links.map((link) => link.questionId)));
      const lockedQuestions = await tx.getRepository(Question)
        .createQueryBuilder('question')
        .setLock('pessimistic_read')
        .where('question.id IN (:...ids)', { ids })
        .getMany();
      const byId = new Map(lockedQuestions.map((question) => [question.id, question]));
      const bankQuestions = links.map((link) => byId.get(link.questionId));
      if (bankQuestions.some((question) => !question)) {
        throw errors.validation('یکی از سؤال‌های آزمون در بانک سؤال موجود نیست.');
      }

      // What each question is, read from the registry in this same transaction
      // and under the same locks as the rows themselves.
      const registry = await readRegistry(tx, workspaceId, ids);
      const sources = new Map<string, Record<string, any> | null>();
      for (const question of bankQuestions as Question[]) {
        if (question.workspaceId !== workspaceId) {
          throw errors.validation('یکی از سؤال‌های آزمون متعلق به این فضای کاری نیست.');
        }
        if (question.status !== 'active') {
          throw errors.validation('سؤال بایگانی‌شده یا غیرفعال را نمی‌توان در بانک آزمون منتشر کرد.', { questionId: question.id });
        }
        const payload: any = question.payload || {};
        // What the question is comes from the registry, never from whether its
        // `cmq` block survived: a CMQ row whose evidence was stripped from a
        // backup or a row is refused here instead of being skipped as ordinary.
        const classification = effectiveClassification(registry.get(question.id), payload, question.workspaceId);
        if (classification === 'legacy_unclassified') {
          throw errors.validation(
            'این سؤال در سوابق سرور طبقه‌بندی نشده است و پیش از انتشار در بانک آزمون باید طبقه‌بندی شود.',
            { questionId: question.id, code: 'CMQ_UNCLASSIFIED' }
          );
        }
        const evidence = payload.cmq && typeof payload.cmq === 'object' && !Array.isArray(payload.cmq)
          ? payload.cmq.sourceEvidence
          : null;
        const quick = cmqBankVerdict(payload, null, question.id, classification);
        let verdict = quick;
        if (quick === 'document_missing') {
          const key = `${question.workspaceId}:${String(evidence.documentId || '')}:${String(evidence.fileHash || '')}`;
          if (!sources.has(key)) {
            sources.set(key, await this.cmqSources.sourceForEvidence(question.workspaceId, evidence));
          }
          verdict = cmqBankVerdict(payload, sources.get(key) || null, question.id, classification);
        }
        if (verdict !== 'ok' && verdict !== 'not_cmq') {
          throw errors.validation(examQuestionMessage(verdict), { questionId: question.id });
        }
      }

      const workspaceGrading = (ctx.workspace.settings as any)?.grading || null;
      return { exam, snapshot: buildSnapshot(exam, links, bankQuestions as Question[], workspaceGrading) };
    });
    if (!(Number(snapshot.totalScore) > 0)) throw errors.validation('مجموع بارم آزمون باید بیشتر از صفر باشد.');

    // Read before the transaction so an omitted field falls back to what the
    // entry already published; the transaction re-reads it under its lock.
    const existingEntry = await this.bank.findOne({ where: { workspaceId, sourceExamId: examId } });
    if (moderationBlocks(existingEntry)) {
      throw errors.conflict('این آزمون توسط مدیر کل مسدود شده است و تا بازبینی مجدد قابل انتشار نیست.');
    }
    const meta = this.metadata(body, exam, existingEntry);
    const designerName = await this.designerName(user);
    const hash = contentHash(snapshot, meta);

    const outcome = await this.dataSource.transaction(async (tx) => {
      const entry = await this.entryForPublish(tx, workspaceId, examId);
      // Serialise publications of one entry: a second click, a retry or a
      // concurrent request waits here, then sees the version the first one
      // created instead of creating a duplicate.
      await tx.query('SELECT id FROM shared_exams WHERE id = $1 FOR UPDATE', [entry.id]);
      const locked = await tx.getRepository(SharedExam).findOne({ where: { id: entry.id } });
      if (moderationBlocks(locked)) {
        throw errors.conflict('این آزمون توسط مدیر کل مسدود شده است و تا بازبینی مجدد قابل انتشار نیست.');
      }
      const latest = await tx.getRepository(SharedExamVersion).findOne({
        where: { sharedExamId: entry.id },
        order: { version: 'DESC' }
      });
      const latestHash = latest ? latest.contentHash || contentHash(latest.snapshot, metaOfVersion(latest)) : '';
      const now = new Date();
      if (latest && latestHash === hash) {
        // The same content is never a second version; re-publishing a
        // withdrawn entry only makes it visible again.
        if (locked.status !== 'published') {
          await tx.update(SharedExam, { id: entry.id }, { status: 'published', publishedAt: now, updatedAt: now });
        }
        return { entryId: entry.id, version: latest.version, created: false, notified: 0 };
      }

      const versionNumber = (latest ? latest.version : 0) + 1;
      const version = await tx.save(SharedExamVersion, {
        sharedExamId: entry.id,
        version: versionNumber,
        snapshot: snapshot as any,
        contentHash: hash,
        title: meta.title,
        description: meta.description,
        grade: meta.grade,
        field: meta.field,
        subject: meta.subject,
        chapter: meta.chapter,
        topic: meta.topic,
        examType: meta.examType,
        difficulty: meta.difficulty,
        durationMinutes: Math.max(0, Math.floor(Number(snapshot.durationMinutes) || 0)),
        questionCount: snapshot.questions.length,
        totalScore: String(snapshot.totalScore),
        status: 'published',
        publishedBy: user,
        publishedAt: now
      });
      // The entry itself always mirrors its newest version, so every existing
      // read (list, preview, receipt) keeps seeing the current content.
      await tx.update(
        SharedExam,
        { id: entry.id },
        Object.assign({}, meta, {
          snapshot: snapshot as any,
          questionCount: snapshot.questions.length,
          durationMinutes: Math.max(0, Math.floor(Number(snapshot.durationMinutes) || 0)),
          totalScore: String(snapshot.totalScore),
          searchText: this.searchText(meta, designerName),
          filters: this.filtersOf(meta),
          status: 'published',
          publishedAt: now,
          currentVersion: versionNumber,
          contentHash: hash,
          // A new version is a fresh publication: it starts public and the
          // duplicate check below decides whether it may stay there.
          publicationState: 'active',
          canonicalSharedExamId: null,
          designerUserId: user,
          designerName,
          updatedAt: now
        })
      );
      // Only a genuinely new version notifies the teachers who already hold a
      // copy; the notice is per received copy, so each teacher decides alone.
      const notified = versionNumber > 1 ? await this.notifyRecipients(tx, entry.id, version, workspaceId, designerName) : 0;
      return { entryId: entry.id, version: versionNumber, created: true, notified };
    });

    const saved = await this.bank.findOneOrFail({ where: { id: outcome.entryId } });
    // Duplicate detection runs on every publication, including one whose
    // content was published before this feature existed. An exact duplicate is
    // withdrawn from the public bank without an administrator's approval and
    // keeps a reference to the original; a similar pair is only reported.
    const dedup = await this.dedup.inspect({
      kind: 'exam',
      hash,
      text: [saved.title, saved.description, saved.subject, saved.topic].filter(Boolean).join(' '),
      excludeId: saved.id,
      grade: saved.grade,
      subject: saved.subject,
      ownerUserId: user,
      workspaceId,
      detectedBy: user
    });
    let duplicate: { canonicalId: string; canonicalTitle: string } | null = null;
    if (dedup.exact) {
      await this.bank.update(
        { id: saved.id },
        { publicationState: 'duplicate', canonicalSharedExamId: dedup.exact.id, updatedAt: new Date() }
      );
      duplicate = { canonicalId: dedup.exact.id, canonicalTitle: dedup.exact.title };
      await this.audit.record({
        workspaceId,
        actorUserId: user,
        action: 'exam.duplicate_withdrawn',
        entity: 'shared_exam',
        entityId: saved.id,
        metadata: { canonicalId: dedup.exact.id }
      });
    }
    await this.audit.record({
      workspaceId,
      actorUserId: user,
      action: outcome.created
        ? outcome.version > 1
          ? 'exam.bank_version_published'
          : 'exam.published_to_bank'
        : 'exam.bank_publish_unchanged',
      entity: 'shared_exam',
      entityId: saved.id,
      metadata: { examId, version: outcome.version, notified: outcome.notified }
    });
    return Object.assign(this.bankView(saved, { imported: new Set(), mine: new Set([saved.id]) }, 0), {
      version: outcome.version,
      currentVersion: outcome.version,
      versionCreated: outcome.created,
      notifiedWorkspaces: outcome.notified,
      duplicate,
      similar: dedup.similar.map((row) => ({ id: row.id, title: row.title, score: Number(row.score.toFixed(3)) }))
    });
  }

  // ----------------------------------------------------------------- versions

  /** The designer's version history, with how many teachers received/accepted. */
  @Get('shared-exams/:id/versions')
  async versionHistory(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const user = actor(principal);
    const row = await this.bank.findOne({ where: { id } });
    if (!row) throw errors.notFound('آزمون بانک پیدا نشد.');
    await this.access.requireManager(user, row.workspaceId);

    const versions = await this.versions.find({ where: { sharedExamId: id }, order: { version: 'DESC' } });
    const stats = await this.versionStats(id);
    return {
      sharedExamId: id,
      title: row.title,
      status: row.status,
      currentVersion: Number(row.currentVersion) || (versions[0] ? versions[0].version : 1),
      items: versions.map((version) => {
        const stat = stats.get(version.id) || { notified: new Set<string>(), accepted: 0, pending: 0, declined: 0, imported: new Set<string>() };
        const received = new Set<string>([...stat.notified, ...stat.imported]);
        return {
          id: version.id,
          version: version.version,
          title: version.title,
          status: version.status,
          questionCount: version.questionCount,
          totalScore: Number(version.totalScore) || 0,
          durationMinutes: version.durationMinutes,
          publishedAt: version.publishedAt,
          current: version.version === (Number(row.currentVersion) || 0),
          received: received.size,
          accepted: stat.accepted,
          pending: stat.pending,
          declined: stat.declined
        };
      })
    };
  }

  /**
   * What changed between two published versions — compared by content.
   * Declared before `versions/:version` so «compare» is never read as a number.
   */
  @Get('shared-exams/:id/versions/compare')
  async versionCompare(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Query() query: Record<string, string>
  ) {
    const user = actor(principal);
    const row = await this.bank.findOne({ where: { id } });
    if (!row) throw errors.notFound('آزمون بانک پیدا نشد.');
    await this.access.requireManager(user, row.workspaceId);
    const from = Math.max(1, Math.floor(Number(query?.from) || 1));
    const to = Math.max(1, Math.floor(Number(query?.to) || (Number(row.currentVersion) || 1)));
    const rows = await this.versions.find({ where: { sharedExamId: id, version: In([from, to]) } });
    const previous = rows.find((item) => item.version === from);
    const next = rows.find((item) => item.version === to);
    if (!previous || !next) throw errors.notFound('یکی از نسخه‌ها پیدا نشد.');
    return {
      sharedExamId: id,
      from: { version: previous.version, publishedAt: previous.publishedAt, title: previous.title },
      to: { version: next.version, publishedAt: next.publishedAt, title: next.title },
      diff: diffVersions(
        { snapshot: previous.snapshot, meta: metaOfVersion(previous) },
        { snapshot: next.snapshot, meta: metaOfVersion(next) }
      )
    };
  }

  /** One version exactly as it was published, with its answer keys. */
  @Get('shared-exams/:id/versions/:version')
  async versionDetail(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('version') version: string
  ) {
    const user = actor(principal);
    const row = await this.bank.findOne({ where: { id } });
    if (!row) throw errors.notFound('آزمون بانک پیدا نشد.');
    await this.access.requireManager(user, row.workspaceId);
    const found = await this.versions.findOne({ where: { sharedExamId: id, version: Math.max(1, Math.floor(Number(version) || 1)) } });
    if (!found) throw errors.notFound('این نسخه پیدا نشد.');
    const snapshot: any = found.snapshot || {};
    return {
      sharedExamId: id,
      version: found.version,
      title: found.title,
      status: found.status,
      publishedAt: found.publishedAt,
      currentVersion: Number(row.currentVersion) || found.version,
      exam: toStudentSnapshot(snapshot),
      keys: Array.isArray(snapshot.questions) ? snapshot.questions : [],
      settings: snapshot.settings || {}
    };
  }

  /** Withdraws a published entry; copies already received stay untouched. */
  @Post('shared-exams/:id/withdraw')
  async withdraw(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const user = actor(principal);
    const row = await this.bank.findOne({ where: { id } });
    if (!row || row.status === 'removed') throw errors.notFound('آزمون بانک پیدا نشد.');
    await this.access.requireManager(user, row.workspaceId);
    await this.bank.update({ id }, { status: 'withdrawn', updatedAt: new Date() });
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: user, action: 'exam.bank_withdrawn', entity: 'shared_exam', entityId: id });
    return this.bankView(await this.bank.findOneOrFail({ where: { id } }), { imported: new Set(), mine: new Set([id]) }, 0);
  }

  /** Removes the entry from the bank (soft delete: history and copies remain). */
  @Delete('shared-exams/:id')
  async remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const user = actor(principal);
    const row = await this.bank.findOne({ where: { id } });
    if (!row || row.status === 'removed') throw errors.notFound('آزمون بانک پیدا نشد.');
    await this.access.requireManager(user, row.workspaceId);
    await this.bank.update({ id }, { status: 'removed', updatedAt: new Date() });
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: user, action: 'exam.bank_removed', entity: 'shared_exam', entityId: id });
    return { ok: true };
  }

  // ------------------------------------------------------------------- import

  /** Receives a bank exam as an independent, editable draft in this workspace. */
  @Post('workspaces/:workspaceId/shared-exams/:id/import')
  async importExam(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Param('id') id: string) {
    const user = actor(principal);
    await this.access.requireManager(user, workspaceId);
    const source = await this.bank.findOne({ where: { id } });
    if (!source || source.status !== 'published' || moderationBlocks(source)) throw errors.notFound('آزمون بانک پیدا نشد.');
    if (source.workspaceId === workspaceId) throw errors.conflict('این آزمون از فضای کاری شما منتشر شده است.');

    // The entry is locked before this workspace's copies are read, exactly as a
    // publication locks it. Two concurrent imports of the same entry therefore
    // serialise into one copy, and an import that starts just before a new
    // version is published either waits and receives that version or commits
    // first and is seen by the publication's notice scan.
    const outcome = await this.dataSource.transaction(async (tx) => {
      await tx.query('SELECT id FROM shared_exams WHERE id = $1 FOR UPDATE', [source.id]);
      const entry = await tx.getRepository(SharedExam).findOne({ where: { id } });
      if (!entry || entry.status !== 'published' || moderationBlocks(entry)) throw errors.notFound('آزمون بانک پیدا نشد.');

      const existing = await this.currentCopy(workspaceId, id, tx);
      if (existing) {
        const count = await tx.getRepository(ExamQuestion).count({ where: { examId: existing.id } });
        return {
          existing: {
            examId: existing.id,
            title: existing.title,
            status: existing.status,
            questionCount: count,
            alreadyImported: true
          },
          created: null as Exam | null,
          questions: [] as any[],
          cmqBlocked: [] as Array<{ verdict: string; text: string }>
        };
      }

      // A fresh receipt gets the newest published version; older versions stay
      // available only to the teachers who already received them.
      const version = await this.latestVersion(source.id, tx);
      const snapshot: any = (version && version.snapshot) || entry.snapshot || {};
      const questions: any[] = Array.isArray(snapshot.questions) ? snapshot.questions : [];
      if (!questions.length) throw errors.validation('این آزمون سؤالی ندارد.');

      const created = await copyExamFromSnapshot(tx, snapshot, {
        workspaceId,
        userId: user,
        sharedExamId: source.id,
        versionId: version ? version.id : null,
        versionNumber: version ? version.version : Number(entry.currentVersion) || 1,
        previousExamId: null
      });
      // The CMQ policy is evaluated now, at the moment the exam is received, so
      // a question whose source document stayed behind in the publishing
      // workspace is reported to the receiving teacher instead of surfacing as a
      // silent failure when the exam is published. The copy itself keeps the
      // question's provenance: publishing re-checks it, and the question becomes
      // usable as soon as this workspace has the same source file (the same
      // bytes are recognised by their hash, never by access to another tenant's
      // document).
      //
      // The verdict is judged on the rows that were just created, with their own
      // ids: a received question is a brand-new row, so an approval the designer
      // signed for the bank row is an approval for *another* row and proves
      // nothing here. Such a question stays `needs_approval` until this
      // workspace's teacher approves the content again.
      const cmqBlocked: Array<{ verdict: string; text: string }> = [];
      for (const question of await copiedQuestions(tx, created.id)) {
        const payload: any = question.payload || {};
        if (!Object.prototype.hasOwnProperty.call(payload, 'cmq')) continue;
        const evidence = payload.cmq && typeof payload.cmq === 'object' && !Array.isArray(payload.cmq)
          ? payload.cmq.sourceEvidence
          : null;
        const source = evidence
          ? await this.cmqSources.sourceForEvidence(workspaceId, evidence)
          : null;
        const verdict = cmqExamVerdict(payload, source, question.id);
        if (verdict !== 'ok') cmqBlocked.push({ verdict, text: String(payload.text || '').slice(0, 120) });
      }
      return { existing: null, created, questions, cmqBlocked };
    });
    if (outcome.existing) return outcome.existing;
    const created = outcome.created!;
    const questions = outcome.questions;

    await this.audit.record({
      workspaceId,
      actorUserId: user,
      action: 'exam.imported_from_bank',
      entity: 'exam',
      entityId: created.id,
      metadata: { sharedExamId: id }
    });
    return {
      examId: created.id,
      title: created.title,
      status: created.status,
      questionCount: questions.length,
      alreadyImported: false,
      // How many received questions the CMQ policy does not accept yet. The
      // exam is a draft copy: these questions stay attached and are refused at
      // publish time until this workspace has their source document.
      cmqNeedsSource: outcome.cmqBlocked.length
    };
  }

  /** This workspace's own publications and the copies it received. */
  @Get('workspaces/:workspaceId/shared-exams')
  async mine(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    await this.access.requireMember(actor(principal), workspaceId);
    const published = await this.bank.find({ where: { workspaceId }, order: { updatedAt: 'DESC' } });
    const counts = await this.importCounts(published.map((row) => row.id));
    const stats = await this.updateStats(published.map((row) => row.id));
    const rows = await this.imports.find({ where: { workspaceId }, order: { createdAt: 'DESC' }, take: 100 });
    const examRows = rows.length ? await this.exams.findByIds(rows.map((row) => row.examId)) : [];
    const examById = new Map(examRows.map((row) => [row.id, row]));
    const sourceIds = rows.map((row) => row.sharedExamId).filter((value): value is string => !!value);
    const sourceRows = sourceIds.length ? await this.bank.findByIds(sourceIds) : [];
    const sourceById = new Map(sourceRows.map((row) => [row.id, row]));
    const pending = await this.updates.find({ where: { workspaceId, status: 'pending' } });
    const pendingByExam = new Set(pending.map((row) => row.examId).filter((value): value is string => !!value));
    // The newest received copy of each bank exam is the one a teacher works
    // with; older copies stay listed as history.
    const latestExamIds = new Set<string>();
    rows.forEach((row) => {
      if (!row.sharedExamId) return;
      const first = rows.find((item) => item.sharedExamId === row.sharedExamId);
      if (first) latestExamIds.add(first.examId);
    });
    const imported = rows
      .map((row) => {
        const exam = examById.get(row.examId);
        if (!exam) return null;
        const source = row.sharedExamId ? sourceById.get(row.sharedExamId) : null;
        return {
          id: row.id,
          examId: exam.id,
          examTitle: exam.title,
          examStatus: exam.status,
          sourceSharedExamId: row.sharedExamId,
          sourceTitle: source ? source.title : '',
          sourceStatus: source ? source.status : null,
          sourceCurrentVersion: source ? Number(source.currentVersion) || 1 : null,
          designerName: source ? source.designerName : '',
          questionCount: source ? source.questionCount : 0,
          totalScore: source ? Number(source.totalScore) || 0 : 0,
          versionNumber: row.versionNumber || 1,
          previousExamId: row.previousExamId || null,
          supersedesExamId: exam.supersedesExamId || null,
          latest: latestExamIds.has(exam.id),
          pendingUpdate: pendingByExam.has(exam.id),
          importedAt: row.createdAt
        };
      })
      .filter(Boolean);
    return {
      published: published.map((row) =>
        Object.assign(this.bankView(row, { imported: new Set(), mine: new Set([row.id]) }, counts.get(row.id) || 0), {
          sourceExamId: row.sourceExamId,
          currentVersion: Number(row.currentVersion) || 1,
          updates: stats.get(row.id) || { notified: 0, pending: 0, accepted: 0, declined: 0 }
        })
      ),
      imports: imported
    };
  }

  // ------------------------------------------------------------------ helpers

  /**
   * The frozen bank entry as another teacher may see it: the academic content
   * and the designer's display name only. The owning workspace id, the
   * designer's user id, email, phone and national code are never part of it.
   */
  private bankView(row: SharedExam, flags: { imported: Set<string>; mine: Set<string> }, importCount: number) {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      grade: row.grade,
      field: row.field,
      subject: row.subject,
      chapter: row.chapter,
      topic: row.topic,
      type: row.examType,
      difficulty: row.difficulty,
      durationMinutes: row.durationMinutes,
      questionCount: row.questionCount,
      totalScore: Number(row.totalScore) || 0,
      status: row.status,
      publishedAt: row.publishedAt,
      /** The newest published version; a teacher can see the bank moved on. */
      currentVersion: Number(row.currentVersion) || 1,
      designer: { name: row.designerName || '' },
      imported: flags.imported.has(row.id),
      mine: flags.mine.has(row.id),
      /** active | duplicate — a duplicate is hidden from the public bank. */
      publicationState: row.publicationState || 'active',
      canonicalSharedExamId: row.canonicalSharedExamId || null,
      importCount
    };
  }

  private async flags(rows: SharedExam[], workspaceId: string | undefined, user: string) {
    const mine = new Set<string>();
    const imported = new Set<string>();
    if (!workspaceId || !isUuid(workspaceId)) return { imported, mine };
    try {
      await this.access.requireMember(user, workspaceId);
    } catch (error) {
      return { imported, mine };
    }
    rows.forEach((row) => {
      if (row.workspaceId === workspaceId) mine.add(row.id);
    });
    if (!rows.length) return { imported, mine };
    const found = await this.imports
      .createQueryBuilder('i')
      .select('i.shared_exam_id', 'id')
      .where('i.workspace_id = :workspaceId', { workspaceId })
      .andWhere('i.shared_exam_id IN (:...ids)', { ids: rows.map((row) => row.id) })
      .getRawMany();
    found.forEach((row) => imported.add(row.id));
    return { imported, mine };
  }

  private async importCounts(ids: string[]) {
    if (!ids.length) return new Map<string, number>();
    const rows = await this.imports
      .createQueryBuilder('i')
      .select('i.shared_exam_id', 'id')
      .addSelect('count(*)::int', 'count')
      .where('i.shared_exam_id IN (:...ids)', { ids })
      .groupBy('i.shared_exam_id')
      .getRawMany();
    return new Map<string, number>(rows.map((row) => [row.id, Number(row.count) || 0]));
  }

  /**
   * Bank metadata: client values win, then what the entry already published,
   * then the exam's own values. A re-publish that only sends the exam id keeps
   * the metadata it had, so an unchanged exam is never a new version.
   */
  private metadata(body: any, exam: Exam, existing?: SharedExam | null) {
    const text = (value: any, max: number, ...fallbacks: any[]) => {
      const raw = value != null ? value : fallbacks.find((item) => item != null && String(item).trim() !== '');
      return String(raw == null ? '' : raw).trim().slice(0, max);
    };
    const difficulty = text(body?.difficulty, 20, existing?.difficulty);
    if (difficulty && DIFFICULTIES.indexOf(difficulty) < 0) {
      throw errors.validation('سطح دشواری باید آسان، متوسط یا دشوار باشد.');
    }
    const requestedType = body?.type === 'practice' || body?.type === 'graded' ? body.type : '';
    const examType = requestedType || (existing && existing.examType) || (exam.type === 'practice' ? 'practice' : 'graded');
    const description =
      body?.description == null
        ? existing && existing.description != null
          ? existing.description
          : exam.description || ''
        : body.description;
    return {
      title: text(body?.title, 200, existing?.title, exam.title) || exam.title,
      description: String(description).slice(0, 4000),
      grade: text(body?.grade, 60, existing?.grade, exam.grade),
      field: text(body?.field, 120, existing?.field),
      subject: text(body?.subject, 120, existing?.subject, exam.subject),
      chapter: text(body?.chapter, 160, existing?.chapter),
      topic: text(body?.topic, 160, existing?.topic),
      examType,
      difficulty
    };
  }

  private searchText(meta: any, designerName: string) {
    return shared.taxonomy.normalizeTopic(
      [meta.title, meta.description, meta.grade, meta.field, meta.subject, meta.chapter, meta.topic, meta.difficulty, designerName]
        .filter((value) => value != null && String(value).trim() !== '')
        .join(' ')
    );
  }

  private filtersOf(meta: any) {
    const classification = shared.taxonomy.classification({
      grade: meta.grade,
      subject: meta.subject,
      chapter: meta.chapter,
      topic: meta.topic,
      difficulty: meta.difficulty
    });
    return Object.assign({}, classification, { fieldKey: shared.taxonomy.normalizeTopic(meta.field || '') });
  }

  /**
   * The bank entry of one source exam, created on its first publication.
   * A concurrent first publication loses `shared_exams_source_uq` and simply
   * reads the row the winner inserted.
   *
   * The insert runs inside a savepoint because a unique violation aborts the
   * whole transaction in PostgreSQL: without it the losing request could not
   * read the winner's row — every later statement in its transaction would fail
   * with 25P02 — and a double click would answer 500 instead of publishing the
   * same entry.
   */
  private async entryForPublish(tx: EntityManager, workspaceId: string, examId: string): Promise<SharedExam> {
    const repo = tx.getRepository(SharedExam);
    const found = await repo.findOne({ where: { workspaceId, sourceExamId: examId } });
    if (found) return found;
    await tx.query('SAVEPOINT shared_exam_entry');
    try {
      const created = await repo.save({
        workspaceId,
        sourceExamId: examId,
        status: 'published',
        currentVersion: 0
      } as any);
      await tx.query('RELEASE SAVEPOINT shared_exam_entry');
      return created;
    } catch (error: any) {
      await tx.query('ROLLBACK TO SAVEPOINT shared_exam_entry');
      if (error?.code === '23505') {
        const again = await repo.findOne({ where: { workspaceId, sourceExamId: examId } });
        if (again) return again;
      }
      throw error;
    }
  }

  private latestVersion(sharedExamId: string, tx?: EntityManager) {
    const repo = tx ? tx.getRepository(SharedExamVersion) : this.versions;
    return repo.findOne({ where: { sharedExamId }, order: { version: 'DESC' } });
  }

  /**
   * The copy of a bank exam this workspace currently holds: the newest received
   * copy that still exists and is not archived. Older copies are history.
   */
  private async currentCopy(workspaceId: string, sharedExamId: string, tx?: EntityManager): Promise<Exam | null> {
    const importRepo = tx ? tx.getRepository(SharedExamImport) : this.imports;
    const examRepo = tx ? tx.getRepository(Exam) : this.exams;
    const rows = await importRepo.find({ where: { workspaceId, sharedExamId }, order: { createdAt: 'DESC' } });
    for (const row of rows) {
      const exam = await examRepo.findOne({ where: { id: row.examId } });
      if (exam && exam.status !== 'archived') return exam;
    }
    return null;
  }

  /**
   * One notification per receiving workspace copy of the previous version.
   * The insert is idempotent (unique version + copy), so a retried publication
   * can never notify the same teacher twice.
   */
  private async notifyRecipients(
    tx: EntityManager,
    sharedExamId: string,
    version: SharedExamVersion,
    publisherWorkspaceId: string,
    designerName: string
  ): Promise<number> {
    const imports = await tx.getRepository(SharedExamImport).find({ where: { sharedExamId } });
    if (!imports.length) return 0;
    const examRows = await tx.getRepository(Exam).findByIds(imports.map((row) => row.examId));
    const alive = new Set(examRows.map((row) => row.id));
    let notified = 0;
    for (const row of imports) {
      // The publisher never notifies itself, and a deleted copy has nothing to
      // replace, so it gets no notice.
      if (row.workspaceId === publisherWorkspaceId) continue;
      if (!alive.has(row.examId)) continue;
      if ((row.versionNumber || 1) >= version.version) continue;
      const result = await tx
        .createQueryBuilder()
        .insert()
        .into(SharedExamUpdate)
        .values({
          sharedExamId,
          versionId: version.id,
          workspaceId: row.workspaceId,
          importId: row.id,
          examId: row.examId,
          fromVersion: row.versionNumber || 1,
          toVersion: version.version,
          examTitle: version.title,
          designerName,
          status: 'pending'
        })
        .orIgnore()
        .returning('id')
        .execute();
      notified += Array.isArray(result.raw) ? result.raw.length : 0;
    }
    return notified;
  }

  /** Per-entry update counts for the designer's dashboard. */
  private async updateStats(ids: string[]) {
    const stats = new Map<string, { notified: number; pending: number; accepted: number; declined: number }>();
    if (!ids.length) return stats;
    const rows = await this.dataSource.query(
      `SELECT shared_exam_id, status, count(*)::int AS count
         FROM shared_exam_updates
        WHERE shared_exam_id = ANY($1::uuid[])
        GROUP BY shared_exam_id, status`,
      [ids]
    );
    rows.forEach((row: any) => {
      const stat = stats.get(row.shared_exam_id) || { notified: 0, pending: 0, accepted: 0, declined: 0 };
      const count = Number(row.count) || 0;
      stat.notified += count;
      if (row.status === 'accepted') stat.accepted += count;
      else if (row.status === 'declined') stat.declined += count;
      else stat.pending += count;
      stats.set(row.shared_exam_id, stat);
    });
    return stats;
  }

  /** Per-version reach and decisions, so a version row can show its real numbers. */
  private async versionStats(sharedExamId: string) {
    const stats = new Map<string, { notified: Set<string>; imported: Set<string>; accepted: number; pending: number; declined: number }>();
    const ensure = (id: string) => {
      let stat = stats.get(id);
      if (!stat) {
        stat = { notified: new Set(), imported: new Set(), accepted: 0, pending: 0, declined: 0 };
        stats.set(id, stat);
      }
      return stat;
    };
    const updates = await this.dataSource.query(
      `SELECT version_id, workspace_id, status FROM shared_exam_updates WHERE shared_exam_id = $1`,
      [sharedExamId]
    );
    updates.forEach((row: any) => {
      const stat = ensure(row.version_id);
      stat.notified.add(row.workspace_id);
      if (row.status === 'accepted') stat.accepted += 1;
      else if (row.status === 'declined') stat.declined += 1;
      else stat.pending += 1;
    });
    const imports = await this.dataSource.query(
      `SELECT version_id, workspace_id FROM shared_exam_imports WHERE shared_exam_id = $1 AND version_id IS NOT NULL`,
      [sharedExamId]
    );
    imports.forEach((row: any) => ensure(row.version_id).imported.add(row.workspace_id));
    return stats;
  }

  private async designerName(userId: string) {
    const profile = await this.profiles.findOne({ where: { userId } });
    // The display name is the teacher's chosen public identity: when it is set,
    // the bank never carries the real first/last name. The name chain below is
    // the fallback for a teacher who has not picked one.
    const shown = profile ? String(profile.displayName || '').trim() : '';
    if (shown) return shown.slice(0, 160);
    const name = profile ? [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim() : '';
    if (name) return name.slice(0, 160);
    const user = await this.users.findOne({ where: { id: userId } });
    return String((user && user.name) || 'معلم').slice(0, 160);
  }

  /** The filter choices the bank actually contains, so no empty option is offered. */
  private async filterOptions() {
    const rows = await this.bank.find({
      where: { status: 'published', publicationState: 'active' },
      select: ['grade', 'field', 'subject', 'chapter', 'difficulty']
    });
    const unique = (values: string[]) => Array.from(new Set(values.filter(Boolean))).sort();
    return {
      grades: unique(rows.map((row) => row.grade)),
      fields: unique(rows.map((row) => row.field)),
      subjects: unique(rows.map((row) => row.subject)),
      chapters: unique(rows.map((row) => row.chapter)),
      difficulties: DIFFICULTIES.slice()
    };
  }

  private applyFilters(qb: any, query: Record<string, string>) {
    const text = shared.taxonomy.normalizeTopic(query?.q || query?.search || '');
    if (text) qb.andWhere('s.search_text LIKE :search', { search: `%${text}%` });
    const fields: Array<[string, string]> = [
      ['grade', 'gradeKey'],
      ['field', 'fieldKey'],
      ['subject', 'subjectKey'],
      ['chapter', 'chapterKey'],
      ['topic', 'topicKey'],
      ['difficulty', 'difficultyKey']
    ];
    for (const [param, key] of fields) {
      const value = shared.taxonomy.normalizeTopic(query?.[param] || '');
      if (value) qb.andWhere(`s.filters->>'${key}' = :${param}`, { [param]: value });
    }
    const type = String(query?.type || '').trim();
    if (type === 'graded' || type === 'practice') qb.andWhere('s.exam_type = :type', { type });
    return qb;
  }

  private paging(query: Record<string, string>) {
    const page = Math.max(1, Math.floor(Number(query?.page) || 1));
    const requested = Math.floor(Number(query?.pageSize) || 12);
    return { page, pageSize: Math.min(Math.max(requested, 1), 48) };
  }

  private applySort(qb: any, query: Record<string, string>) {
    const sort = String(query?.sort || 'newest');
    if (sort === 'oldest') return qb.orderBy('s.published_at', 'ASC', 'NULLS LAST').addOrderBy('s.created_at', 'ASC');
    if (sort === 'score') return qb.orderBy('s.total_score', 'DESC').addOrderBy('s.published_at', 'DESC');
    if (sort === 'questions') return qb.orderBy('s.question_count', 'DESC').addOrderBy('s.published_at', 'DESC');
    return qb.orderBy('s.published_at', 'DESC', 'NULLS LAST').addOrderBy('s.created_at', 'DESC');
  }
}
