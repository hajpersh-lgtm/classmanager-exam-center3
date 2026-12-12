import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { SharedExam, SharedExamVersion } from '../../database/entities';
import { errors } from '../../common/errors';
import { pageResult, parsePagination } from '../../common/pagination';
import { shared } from '../../shared/engine';
import { AuditService } from '../audit/audit.service';
import { PlatformAdminService } from './admin.service';
import { PERMISSIONS } from './permissions';

interface Meta {
  ip?: string;
}

const STATUSES = ['published', 'withdrawn', 'removed'];
const MODERATION = ['approved', 'rejected', 'suspended', 'revoked'];
/** A decision that requires a written reason. */
const DESTRUCTIVE = ['revoke'];

function text(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function requiredReason(value: unknown): string {
  const note = text(value).slice(0, 500);
  if (note.length < 3) throw errors.validation('ثبت دلیل این عملیات الزامی است.');
  return note;
}

/**
 * Super-admin administration of the shared exam bank.
 *
 * This service reads and moderates the *published* bank entries only. A
 * moderation decision changes `shared_exams.status` and the administrative
 * columns, never a frozen version (`shared_exam_versions`), a recipient receipt
 * (`shared_exam_imports`), an update notice (`shared_exam_updates`), an exam
 * snapshot, an attempt, an answer or a score. Revoking an entry therefore hides
 * it from the public bank without deleting the exam or its history, and the
 * publisher cannot re-publish over the decision until an administrator restores
 * it.
 */
@Injectable()
export class SharedExamAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly admin: PlatformAdminService,
    private readonly audit: AuditService
  ) {}

  // ------------------------------------------------------------- directory

  async directory(userId: string, query: Record<string, string>) {
    await this.admin.requirePermission(userId, PERMISSIONS.CONTENT_MANAGE);

    const qb = this.dataSource.getRepository(SharedExam).createQueryBuilder('s');
    const status = text(query?.status);
    if (STATUSES.includes(status)) qb.andWhere('s.status = :status', { status });
    const publicationState = text(query?.publicationState);
    if (['active', 'duplicate'].includes(publicationState)) {
      qb.andWhere('s.publicationState = :publicationState', { publicationState });
    }
    const moderation = text(query?.moderation);
    if (moderation === 'none') qb.andWhere("COALESCE(s.moderationStatus, '') = ''");
    else if (MODERATION.includes(moderation)) qb.andWhere('s.moderationStatus = :moderation', { moderation });

    const search = shared.taxonomy.normalizeTopic(query?.q || '');
    if (search) qb.andWhere('s.searchText LIKE :search', { search: `%${search}%` });

    for (const field of ['grade', 'field', 'subject', 'chapter', 'topic', 'examType', 'difficulty'] as const) {
      const value = text(query?.[field]);
      if (value) qb.andWhere(`s.${field} = :${field}`, { [field]: value });
    }
    const designerUserId = text(query?.designerUserId);
    if (designerUserId) qb.andWhere('s.designerUserId = :designerUserId', { designerUserId });

    const from = this.boundary(query?.from);
    if (from) qb.andWhere('s.publishedAt >= :from', { from });
    const to = this.boundary(query?.to);
    if (to) qb.andWhere('s.publishedAt <= :to', { to });

    const parsed = parsePagination(query, {
      sortable: {
        publishedAt: 's.publishedAt',
        createdAt: 's.createdAt',
        title: 's.title',
        questionCount: 's.questionCount',
        totalScore: 's.totalScore',
        currentVersion: 's.currentVersion'
      },
      defaultSort: 'publishedAt',
      defaultOrder: 'DESC'
    });
    const total = await qb.getCount();
    const rows = await qb.orderBy(parsed.column, parsed.order).skip(parsed.skip).take(parsed.take).getMany();
    const owners = await this.ownerInfo(rows.map((row) => row.workspaceId));
    const imports = await this.importCounts(rows.map((row) => row.id));
    const items = rows.map((row) =>
      Object.assign(this.listView(row), {
        workspace: owners.get(row.workspaceId)?.workspace || null,
        owner: owners.get(row.workspaceId)?.owner || null,
        importCount: imports.get(row.id) || 0
      })
    );
    return Object.assign(pageResult(items, total, parsed), {
      counts: await this.statusCounts(),
      options: { statuses: STATUSES, moderation: MODERATION }
    });
  }

  // ---------------------------------------------------------------- detail

  async detail(userId: string, id: string) {
    await this.admin.requirePermission(userId, PERMISSIONS.CONTENT_MANAGE);
    const row = await this.dataSource.getRepository(SharedExam).findOne({ where: { id } });
    if (!row) throw errors.notFound('آزمون بانک پیدا نشد.');

    const owners = await this.ownerInfo([row.workspaceId]);
    const versions = await this.dataSource.getRepository(SharedExamVersion).find({
      where: { sharedExamId: id },
      order: { version: 'DESC' }
    });
    const recipients = await this.dataSource.query(
      `SELECT i.id, i.workspace_id, w.name AS workspace_name, i.exam_id, i.version_number,
              i.imported_by, u.name AS imported_by_name, i.created_at
         FROM shared_exam_imports i
         JOIN workspaces w ON w.id = i.workspace_id
         LEFT JOIN users u ON u.id = i.imported_by
        WHERE i.shared_exam_id = $1
        ORDER BY i.created_at DESC
        LIMIT 100`,
      [id]
    );
    const updateRows = await this.dataSource.query(
      `SELECT status, COUNT(*)::int AS count FROM shared_exam_updates WHERE shared_exam_id = $1 GROUP BY status`,
      [id]
    );
    const updates = { pending: 0, accepted: 0, declined: 0 } as Record<string, number>;
    for (const item of updateRows) updates[item.status] = Number(item.count) || 0;
    const usage = await this.usage(id);
    const snapshot: any = row.snapshot || {};

    return Object.assign(this.listView(row), {
      description: row.description,
      workspace: owners.get(row.workspaceId)?.workspace || null,
      owner: owners.get(row.workspaceId)?.owner || null,
      searchText: undefined,
      versions: versions.map((version) => ({
        id: version.id,
        version: version.version,
        title: version.title,
        status: version.status,
        questionCount: version.questionCount,
        totalScore: Number(version.totalScore) || 0,
        durationMinutes: version.durationMinutes,
        publishedAt: iso(version.publishedAt),
        current: version.version === (Number(row.currentVersion) || 0)
      })),
      recipients: recipients.map((item: any) => ({
        id: item.id,
        workspaceId: item.workspace_id,
        workspaceName: item.workspace_name,
        examId: item.exam_id,
        versionNumber: item.version_number,
        importedBy: item.imported_by,
        importedByName: item.imported_by_name,
        importedAt: iso(item.created_at)
      })),
      recipientCount: usage.recipients,
      updates,
      usage,
      preview: {
        totalScore: Number(snapshot.totalScore) || 0,
        durationMinutes: Number(snapshot.durationMinutes) || 0,
        settings: snapshot.settings || {},
        questions: Array.isArray(snapshot.questions)
          ? snapshot.questions.slice(0, 200).map((question: any) => ({
              position: question.position,
              type: question.type,
              text: question.text,
              points: Number(question.points) || 0,
              optionCount: Array.isArray(question.options) ? question.options.length : 0,
              formulas: Array.isArray(question.formulas) ? question.formulas : []
            }))
          : []
      }
    });
  }

  // ------------------------------------------------------------- moderation

  async moderate(userId: string, id: string, action: string, reason: unknown, meta: Meta = {}) {
    const outcome = await this.dataSource.transaction((tx) =>
      this.moderateInTransaction(tx, userId, id, action, reason)
    );

    await this.audit.record({
      workspaceId: outcome.workspaceId,
      actorUserId: userId,
      action: action === 'revoke' ? 'admin.shared_exam.revoked' : 'admin.shared_exam.restored',
      entity: 'shared_exam',
      entityId: id,
      metadata: {
        reason: outcome.note,
        previousStatus: outcome.previous.status,
        previousModeration: outcome.previous.moderationStatus,
        status: action === 'revoke' ? 'withdrawn' : 'published'
      },
      ip: meta.ip || ''
    });
    return this.detail(userId, id);
  }

  /**
   * The database half of a moderation decision, so the reports centre can
   * revoke/restore an exam and settle the report in one transaction.
   */
  async moderateInTransaction(
    tx: EntityManager,
    userId: string,
    id: string,
    action: string,
    reason: unknown
  ): Promise<{ note: string; previous: { status: string; moderationStatus: string }; workspaceId: string; title: string }> {
    await this.admin.requirePermission(userId, PERMISSIONS.CONTENT_MANAGE);
    if (!['revoke', 'restore'].includes(action)) throw errors.validation('عملیات بازبینی معتبر نیست.');
    const note = DESTRUCTIVE.includes(action) ? requiredReason(reason) : text(reason).slice(0, 500);

    const locked = await tx.query('SELECT * FROM shared_exams WHERE id = $1 FOR UPDATE', [id]);
    const row = Array.isArray(locked) ? locked[0] : null;
    if (!row) throw errors.notFound('آزمون بانک پیدا نشد.');
    const previous = { status: row.status, moderationStatus: row.moderation_status || '' };

    if (action === 'revoke') {
      if (row.status === 'removed') throw errors.conflict('آزمون حذف‌شده توسط سازنده قابل لغو انتشار نیست.');
      await tx.query(
        `UPDATE shared_exams
            SET status = 'withdrawn', moderation_status = 'revoked', moderation_reason = $2,
                moderated_by = $3, moderated_at = now(), updated_at = now()
          WHERE id = $1`,
        [id, note, userId]
      );
    } else {
      if (row.publication_state !== 'active') {
        throw errors.conflict('نسخهٔ تکراری بانک قابل بازگردانی نیست؛ ابتدا وضعیت تکرار را بررسی کنید.');
      }
      if (row.status === 'removed') throw errors.conflict('آزمون حذف‌شده توسط سازنده قابل بازگردانی نیست.');
      if (!['revoked', 'suspended', 'rejected'].includes(previous.moderationStatus)) {
        throw errors.conflict('این آزمون مسدود نیست و نیازی به بازگردانی ندارد.');
      }
      await tx.query(
        `UPDATE shared_exams
            SET status = 'published', moderation_status = 'approved', moderation_reason = $2,
                moderated_by = $3, moderated_at = now(), updated_at = now()
          WHERE id = $1`,
        [id, note, userId]
      );
    }
    return { note, previous, workspaceId: row.workspace_id as string, title: row.title as string };
  }

  // ---------------------------------------------------------------- helpers

  private boundary(value: unknown): Date | null {
    const raw = text(value);
    if (!raw) return null;
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) throw errors.validation('بازهٔ تاریخ معتبر نیست.');
    return date;
  }

  private listView(row: SharedExam) {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      sourceExamId: row.sourceExamId,
      title: row.title,
      grade: row.grade,
      field: row.field,
      subject: row.subject,
      chapter: row.chapter,
      topic: row.topic,
      examType: row.examType,
      difficulty: row.difficulty,
      durationMinutes: row.durationMinutes,
      questionCount: row.questionCount,
      totalScore: Number(row.totalScore) || 0,
      status: row.status,
      publicationState: row.publicationState,
      canonicalSharedExamId: row.canonicalSharedExamId,
      moderationStatus: row.moderationStatus || '',
      moderationReason: row.moderationReason || '',
      moderatedAt: iso(row.moderatedAt),
      currentVersion: row.currentVersion,
      designerName: row.designerName,
      designerUserId: row.designerUserId,
      publishedAt: iso(row.publishedAt),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt)
    };
  }

  private async statusCounts(): Promise<Record<string, number>> {
    const rows = await this.dataSource.query(
      `SELECT status, COUNT(*)::int AS count FROM shared_exams GROUP BY status`
    );
    const counts: Record<string, number> = { all: 0 };
    for (const row of rows) {
      counts[row.status] = Number(row.count) || 0;
      counts.all += Number(row.count) || 0;
    }
    const revoked = await this.dataSource.query(
      `SELECT COUNT(*)::int AS count FROM shared_exams WHERE moderation_status = 'revoked'`
    );
    counts.revoked = Number(revoked?.[0]?.count) || 0;
    return counts;
  }

  private async importCounts(ids: string[]): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (!ids.length) return map;
    const rows = await this.dataSource.query(
      `SELECT shared_exam_id, COUNT(*)::int AS count
         FROM shared_exam_imports
        WHERE shared_exam_id = ANY($1::uuid[])
        GROUP BY shared_exam_id`,
      [ids]
    );
    for (const row of rows) map.set(row.shared_exam_id, Number(row.count) || 0);
    return map;
  }

  private async usage(id: string) {
    const recipients = await this.dataSource.query(
      `SELECT COUNT(DISTINCT workspace_id)::int AS count FROM shared_exam_imports WHERE shared_exam_id = $1`,
      [id]
    );
    const copies = await this.dataSource.query(
      `SELECT COUNT(*)::int AS count FROM shared_exam_imports WHERE shared_exam_id = $1`,
      [id]
    );
    const attempts = await this.dataSource.query(
      `SELECT COUNT(*)::int AS count
         FROM exam_attempts a
         JOIN exams e ON e.id = a.exam_id
        WHERE e.source_shared_exam_id = $1`,
      [id]
    );
    const assignments = await this.dataSource.query(
      `SELECT COUNT(*)::int AS count
         FROM exam_assignments aa
         JOIN exams e ON e.id = aa.exam_id
        WHERE e.source_shared_exam_id = $1`,
      [id]
    );
    return {
      recipients: Number(recipients?.[0]?.count) || 0,
      copies: Number(copies?.[0]?.count) || 0,
      attempts: Number(attempts?.[0]?.count) || 0,
      assignments: Number(assignments?.[0]?.count) || 0
    };
  }

  /** Workspace and owner display names for a set of workspace ids. */
  private async ownerInfo(workspaceIds: string[]) {
    const map = new Map<string, { workspace: any; owner: any }>();
    const ids = Array.from(new Set(workspaceIds.filter(Boolean)));
    if (!ids.length) return map;
    const rows = await this.dataSource.query(
      `SELECT w.id, w.name, w.owner_user_id,
              COALESCE(NULLIF(TRIM(tp.first_name || ' ' || tp.last_name), ''), u.name) AS owner_name
         FROM workspaces w
         LEFT JOIN users u ON u.id = w.owner_user_id
         LEFT JOIN teacher_profiles tp ON tp.user_id = w.owner_user_id
        WHERE w.id = ANY($1::uuid[])`,
      [ids]
    );
    for (const row of rows) {
      map.set(row.id, {
        workspace: { id: row.id, name: row.name },
        owner: row.owner_user_id ? { id: row.owner_user_id, name: row.owner_name || '' } : null
      });
    }
    return map;
  }
}
