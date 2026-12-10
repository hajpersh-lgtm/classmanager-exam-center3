import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { Exam, SharedExam, SharedExamImport, SharedExamUpdate, SharedExamVersion } from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { toStudentSnapshot } from '../exams/snapshot';
import { copyExamFromSnapshot } from './copy';
import { diffVersions, metaOfVersion } from './version-diff';

function actor(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}


/**
 * «به‌روزرسانی‌های بانک آزمون همکاران» — the receiving side of exam versioning.
 *
 * When a designer publishes a newer version, every workspace that already holds
 * a copy gets one notice naming that copy. The notice belongs to the receiving
 * workspace: only its own managers may read it, and only their own decision
 * changes it. Accepting builds a brand-new exam from the new frozen snapshot and
 * leaves the copy the teacher already had — and every student record attached to
 * it — exactly as it was.
 */
@Controller()
@UseGuards(SessionGuard)
export class SharedExamUpdatesController {
  constructor(
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
    @InjectRepository(SharedExamUpdate) private readonly updates: Repository<SharedExamUpdate>,
    @InjectRepository(SharedExamVersion) private readonly versions: Repository<SharedExamVersion>,
    @InjectRepository(SharedExamImport) private readonly imports: Repository<SharedExamImport>,
    @InjectRepository(SharedExam) private readonly bank: Repository<SharedExam>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>
  ) {}

  /** This workspace's update notices: pending first, then the decided history. */
  @Get('workspaces/:workspaceId/shared-updates')
  async list(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    await this.access.requireMember(actor(principal), workspaceId);
    const rows = await this.updates.find({ where: { workspaceId }, order: { createdAt: 'DESC' }, take: 100 });
    const sourceIds = Array.from(new Set(rows.map((row) => row.sharedExamId)));
    const sources = sourceIds.length ? await this.bank.findByIds(sourceIds) : [];
    const sourceById = new Map(sources.map((row) => [row.id, row]));
    const items = rows.map((row) => this.updateView(row, sourceById.get(row.sharedExamId) || null));
    return {
      items,
      pendingCount: items.filter((item) => item.status === 'pending').length
    };
  }

  /** The new version in full (with keys) plus what changed since the copy held. */
  @Get('workspaces/:workspaceId/shared-updates/:id')
  async detail(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string
  ) {
    await this.access.requireMember(actor(principal), workspaceId);
    const row = await this.notice(workspaceId, id);
    const version = await this.versions.findOne({ where: { id: row.versionId } });
    if (!version) throw errors.notFound('نسخه جدید پیدا نشد.');
    const previous = row.fromVersion
      ? await this.versions.findOne({ where: { sharedExamId: row.sharedExamId, version: row.fromVersion } })
      : null;
    const snapshot: any = version.snapshot || {};
    const previousSnapshot: any = previous ? previous.snapshot || {} : {};
    const source = await this.bank.findOne({ where: { id: row.sharedExamId } });
    return Object.assign(this.updateView(row, source || null), {
      // The preview is the same projection the exam preview uses, plus the
      // answer keys a teacher is allowed to see before deciding.
      exam: toStudentSnapshot(snapshot),
      keys: Array.isArray(snapshot.questions) ? snapshot.questions : [],
      settings: snapshot.settings || {},
      previous: previous
        ? {
            version: previous.version,
            title: previous.title,
            publishedAt: previous.publishedAt,
            exam: toStudentSnapshot(previousSnapshot),
            keys: Array.isArray(previousSnapshot.questions) ? previousSnapshot.questions : []
          }
        : null,
      diff: diffVersions(
        { snapshot: previousSnapshot, meta: previous ? metaOfVersion(previous) : {} },
        { snapshot, meta: metaOfVersion(version) }
      )
    });
  }

  /**
   * Accepts the update: a new, independent draft built from the new snapshot.
   * The previous copy is never touched, and the same request twice returns the
   * copy the first one created.
   */
  @Post('workspaces/:workspaceId/shared-updates/:id/accept')
  async accept(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string
  ) {
    const user = actor(principal);
    await this.access.requireManager(user, workspaceId);

    const outcome = await this.dataSource.transaction(async (tx) => {
      const row = await this.lockedNotice(tx, workspaceId, id);
      if (row.status === 'accepted' && row.successorExamId) {
        return { examId: row.successorExamId, alreadyAccepted: true, version: row.toVersion };
      }
      if (row.status === 'declined') {
        throw errors.conflict('این به‌روزرسانی قبلاً رد شده است. برای دریافت نسخه جدید، آن را مستقیم از بانک دریافت کنید.');
      }
      // The workspace may already hold this version (a manual receipt while the
      // notice was open); then the notice simply points at that copy.
      const existing = await tx
        .getRepository(SharedExamImport)
        .findOne({ where: { workspaceId, sharedExamId: row.sharedExamId, versionId: row.versionId } });
      if (existing) {
        await this.decide(tx, id, { status: 'accepted', decidedAt: new Date(), decidedBy: user, successorExamId: existing.examId });
        return { examId: existing.examId, alreadyAccepted: true, version: row.toVersion };
      }

      const version = await tx.getRepository(SharedExamVersion).findOne({ where: { id: row.versionId } });
      if (!version) throw errors.notFound('نسخه جدید پیدا نشد.');
      const snapshot: any = version.snapshot || {};
      const questions = Array.isArray(snapshot.questions) ? snapshot.questions : [];
      if (!questions.length) throw errors.validation('نسخه جدید سؤالی ندارد.');

      const created = await copyExamFromSnapshot(tx, snapshot, {
        workspaceId,
        userId: user,
        sharedExamId: row.sharedExamId,
        versionId: version.id,
        versionNumber: version.version,
        previousExamId: row.examId
      });
      await this.decide(tx, id, { status: 'accepted', decidedAt: new Date(), decidedBy: user, successorExamId: created.id });
      return { examId: created.id, alreadyAccepted: false, version: version.version };
    });

    if (!outcome.alreadyAccepted) {
      await this.audit.record({
        workspaceId,
        actorUserId: user,
        action: 'exam.shared_update_accepted',
        entity: 'exam',
        entityId: outcome.examId,
        metadata: { updateId: id, version: outcome.version }
      });
    }
    const created = await this.exams.findOne({ where: { id: outcome.examId } });
    const counted = await this.dataSource.query('SELECT count(*)::int AS count FROM exam_questions WHERE exam_id = $1', [
      outcome.examId
    ]);
    return Object.assign({ ok: true }, outcome, {
      title: created ? created.title : '',
      status: created ? created.status : 'draft',
      questionCount: Number(counted[0]?.count) || 0
    });
  }

  /** «فعلاً نمی‌پذیرم» — the notice is closed and the held copy stays as it is. */
  @Post('workspaces/:workspaceId/shared-updates/:id/decline')
  async decline(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string
  ) {
    const user = actor(principal);
    await this.access.requireManager(user, workspaceId);

    // Same lock, same transaction as an acceptance: a rejection that arrives
    // while an acceptance is running waits for it and then reads "accepted",
    // so the two decisions can never end up overwriting each other.
    const outcome = await this.dataSource.transaction(async (tx) => {
      const row = await this.lockedNotice(tx, workspaceId, id);
      if (row.status === 'accepted') throw errors.conflict('این به‌روزرسانی پذیرفته شده است.');
      if (row.status !== 'pending') return { transitioned: false, row };
      await this.decide(tx, id, { status: 'declined', decidedAt: new Date(), decidedBy: user });
      return { transitioned: true, row };
    });

    if (outcome.transitioned) {
      await this.audit.record({
        workspaceId,
        actorUserId: user,
        action: 'exam.shared_update_declined',
        entity: 'shared_exam_update',
        entityId: id,
        metadata: { sharedExamId: outcome.row.sharedExamId, version: outcome.row.toVersion }
      });
    }
    return { ok: true, status: 'declined' };
  }

  /**
   * The notice, locked for the rest of the transaction. Every decision takes
   * this lock before reading the status, which is what makes the final status
   * of a notice definitive under concurrent requests.
   */
  private async lockedNotice(tx: EntityManager, workspaceId: string, id: string): Promise<SharedExamUpdate> {
    await tx.query('SELECT id FROM shared_exam_updates WHERE id = $1 FOR UPDATE', [id]);
    const row = await tx.getRepository(SharedExamUpdate).findOne({ where: { id } });
    if (!row || row.workspaceId !== workspaceId) throw errors.notFound('این به‌روزرسانی پیدا نشد.');
    return row;
  }

  /**
   * Writes the decision only while the notice is still pending, so a decision
   * is written once and never replaces one that already exists.
   */
  private async decide(tx: EntityManager, id: string, values: Partial<SharedExamUpdate>) {
    const result = await tx.getRepository(SharedExamUpdate).update({ id, status: 'pending' }, values);
    if (!result.affected) throw errors.conflict('این به‌روزرسانی قبلاً بررسی شده است.');
  }

  /** One notice of this workspace, or nothing. Never another workspace's. */
  private async notice(workspaceId: string, id: string) {
    const row = await this.updates.findOne({ where: { id } });
    if (!row || row.workspaceId !== workspaceId) throw errors.notFound('این به‌روزرسانی پیدا نشد.');
    return row;
  }

  /**
   * A notice as the receiving workspace sees it: the exam, the designer's
   * display name and the two version numbers. No workspace id, user id, email
   * or national code is ever part of it.
   */
  private updateView(row: SharedExamUpdate, source: SharedExam | null) {
    return {
      id: row.id,
      sharedExamId: row.sharedExamId,
      examId: row.examId,
      examTitle: row.examTitle || (source ? source.title : ''),
      designerName: row.designerName || (source ? source.designerName : ''),
      fromVersion: row.fromVersion,
      toVersion: row.toVersion,
      status: row.status,
      sourceStatus: source ? source.status : null,
      publishedAt: row.createdAt,
      decidedAt: row.decidedAt,
      successorExamId: row.successorExamId
    };
  }
}
