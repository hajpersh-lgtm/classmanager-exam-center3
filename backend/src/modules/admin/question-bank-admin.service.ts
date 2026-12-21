import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { AuditEvent, ContentDuplicate, Question } from '../../database/entities';
import { errors } from '../../common/errors';
import { pageResult, parsePagination } from '../../common/pagination';
import { shared } from '../../shared/engine';
import { AuditService } from '../audit/audit.service';
import { PlatformAdminService } from './admin.service';
import { PERMISSIONS } from './permissions';
import { safeHistoryMetadata } from './teacher-directory.service';
import { assertBankPublishable } from '../questions/cmq-bank-gate';

interface Meta {
  ip?: string;
}

const STATUSES = ['active', 'archived'];
const PUBLISH_STATUSES = ['private', 'published', 'rejected'];
const SCOPES = ['official', 'shared', 'private'];
const ACTIONS = ['approve', 'reject', 'restore', 'revoke'];
const DESTRUCTIVE = ['reject', 'revoke'];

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

/** Official/shared/private/archived — what the administrator is looking at. */
export function questionScope(row: Question): string {
  if (row.status === 'archived') return 'archived';
  if (row.visibility === 'shared' && row.publishStatus === 'published' && row.publicationState === 'active') {
    return 'official';
  }
  if (row.visibility === 'shared') return 'shared';
  return 'private';
}

/**
 * Super-admin administration of the question bank.
 *
 * The directory reads every teacher's questions with the owner information an
 * administrator needs, and the moderation actions only touch the filing fields
 * the existing model already defines (`visibility`, `publishStatus`,
 * `moderationNote`, `sharedAt`). A question's payload, its owner, its provenance
 * (`sourceQuestionId`), its version counter and every published exam snapshot
 * that references it are never rewritten. A private question can never be
 * promoted to the official bank here — only a question its owner already shared
 * can be approved, rejected, restored or withdrawn.
 */
@Injectable()
export class QuestionBankAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly admin: PlatformAdminService,
    private readonly audit: AuditService
  ) {}

  // ------------------------------------------------------------- directory

  async directory(userId: string, query: Record<string, string>) {
    await this.admin.requirePermission(userId, PERMISSIONS.CONTENT_MANAGE);
    const qb = this.dataSource.getRepository(Question).createQueryBuilder('q');

    const status = text(query?.status);
    if (STATUSES.includes(status)) qb.andWhere('q.status = :status', { status });
    const publishStatus = text(query?.publishStatus);
    if (PUBLISH_STATUSES.includes(publishStatus)) qb.andWhere('q.publishStatus = :publishStatus', { publishStatus });
    const publicationState = text(query?.publicationState);
    if (['active', 'duplicate'].includes(publicationState)) {
      qb.andWhere('q.publicationState = :publicationState', { publicationState });
    }
    const visibility = text(query?.visibility);
    if (['private', 'shared'].includes(visibility)) qb.andWhere('q.visibility = :visibility', { visibility });
    const scope = text(query?.scope);
    if (scope === 'official') {
      qb.andWhere("q.status = 'active'")
        .andWhere("q.visibility = 'shared'")
        .andWhere("q.publishStatus = 'published'")
        .andWhere("q.publicationState = 'active'");
    } else if (scope === 'shared') {
      qb.andWhere("q.visibility = 'shared'");
    } else if (scope === 'private') {
      qb.andWhere("q.visibility = 'private'");
    }

    const type = text(query?.type);
    if (type) qb.andWhere('q.type = :type', { type });
    const createdBy = text(query?.createdBy);
    if (createdBy) qb.andWhere('q.createdBy = :createdBy', { createdBy });
    const workspaceId = text(query?.workspaceId);
    if (workspaceId) qb.andWhere('q.workspaceId = :workspaceId', { workspaceId });
    if (text(query?.hasReports) === '1') qb.andWhere('q.reportCount > 0');

    const search = shared.taxonomy.normalizeTopic(query?.q || '');
    if (search) qb.andWhere('q.searchText LIKE :search', { search: `%${search}%` });

    for (const field of ['grade', 'subject', 'chapter', 'topic'] as const) {
      const value = text(query?.[field]);
      if (value) qb.andWhere(`q.payload->>'${field}' = :${field}`, { [field]: value });
    }
    const from = this.boundary(query?.from);
    if (from) qb.andWhere('q.createdAt >= :from', { from });
    const to = this.boundary(query?.to);
    if (to) qb.andWhere('q.createdAt <= :to', { to });

    const parsed = parsePagination(query, {
      sortable: {
        createdAt: 'q.createdAt',
        updatedAt: 'q.updatedAt',
        reportCount: 'q.reportCount',
        bankVersion: 'q.bankVersion'
      },
      defaultSort: 'updatedAt',
      defaultOrder: 'DESC'
    });
    const total = await qb.getCount();
    const rows = await qb.orderBy(parsed.column, parsed.order).skip(parsed.skip).take(parsed.take).getMany();
    const owners = await this.ownerInfo(rows.map((row) => row.workspaceId));
    const items = rows.map((row) => Object.assign(this.listView(row), { owner: owners.get(row.workspaceId) || null }));
    return Object.assign(pageResult(items, total, parsed), {
      counts: await this.scopeCounts(),
      options: { statuses: STATUSES, publishStatuses: PUBLISH_STATUSES, scopes: SCOPES }
    });
  }

  // ---------------------------------------------------------------- detail

  async detail(userId: string, id: string) {
    await this.admin.requirePermission(userId, PERMISSIONS.CONTENT_MANAGE);
    const row = await this.dataSource.getRepository(Question).findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const owners = await this.ownerInfo([row.workspaceId]);
    const usage = await this.dataSource.query(
      `SELECT COUNT(*)::int AS count FROM exam_questions WHERE question_id = $1`,
      [id]
    );
    const duplicates = await this.duplicatesFor(id);
    return Object.assign(this.listView(row), {
      payload: row.payload || {},
      searchText: undefined,
      owner: owners.get(row.workspaceId) || null,
      moderationNote: row.moderationNote || '',
      usedInExams: Number(usage?.[0]?.count) || 0,
      duplicates,
      history: await this.historyRows(id, 50)
    });
  }

  async history(userId: string, id: string, query: Record<string, string>) {
    await this.admin.requirePermission(userId, PERMISSIONS.CONTENT_MANAGE);
    const row = await this.dataSource.getRepository(Question).findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const parsed = parsePagination(query, { sortable: { createdAt: 'e.created_at' }, defaultSort: 'createdAt', defaultOrder: 'DESC' });
    const total = await this.dataSource.getRepository(AuditEvent).count({ where: { entity: 'question', entityId: id } });
    const items = await this.historyRows(id, parsed.take, parsed.skip);
    return pageResult(items, total, parsed);
  }

  async duplicates(userId: string, id: string) {
    await this.admin.requirePermission(userId, PERMISSIONS.CONTENT_MANAGE);
    const row = await this.dataSource.getRepository(Question).findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    return { items: await this.duplicatesFor(id) };
  }

  // ------------------------------------------------------------- moderation

  async moderate(userId: string, id: string, action: string, reason: unknown, meta: Meta = {}) {
    const outcome = await this.dataSource.transaction((tx) =>
      this.moderateInTransaction(tx, userId, id, action, reason)
    );

    await this.audit.record({
      workspaceId: outcome.workspaceId,
      actorUserId: userId,
      action: `admin.question_bank.${action}`,
      entity: 'question',
      entityId: id,
      metadata: {
        reason: outcome.note,
        previousVisibility: outcome.previous.visibility,
        previousPublishStatus: outcome.previous.publishStatus
      },
      ip: meta.ip || ''
    });
    return this.detail(userId, id);
  }

  /**
   * The database half of a moderation decision. The caller owns the
   * transaction, so the reports centre can change a report and the reported
   * question atomically. Permission and state validation still happen here.
   */
  async moderateInTransaction(
    tx: EntityManager,
    userId: string,
    id: string,
    action: string,
    reason: unknown
  ): Promise<{ note: string; previous: { visibility: string; publishStatus: string }; workspaceId: string }> {
    await this.admin.requirePermission(userId, PERMISSIONS.CONTENT_MANAGE);
    if (!ACTIONS.includes(action)) throw errors.validation('عملیات بازبینی معتبر نیست.');
    const note = DESTRUCTIVE.includes(action) ? requiredReason(reason) : text(reason).slice(0, 500);

    const locked = await tx.query('SELECT * FROM questions WHERE id = $1 FOR UPDATE', [id]);
    const row = Array.isArray(locked) ? locked[0] : null;
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const previous = { visibility: row.visibility, publishStatus: row.publish_status };

    if (action === 'approve' || action === 'restore' || action === 'reject') {
      // Only a question the teacher already shared may be moderated. A
      // private question is never silently promoted to the official bank.
      if (row.visibility !== 'shared') {
        throw errors.conflict('سؤال شخصی معلم به بانک رسمی منتقل نمی‌شود؛ فقط سؤال اشتراکی قابل بازبینی است.');
      }
      if (row.status !== 'active') throw errors.conflict('سؤال بایگانی‌شده قابل بازبینی نیست.');
    }

    if (action === 'approve' || action === 'restore') {
      if (previous.publishStatus === 'published') throw errors.conflict('این سؤال از قبل در بانک رسمی منتشر شده است.');
      // Publishing from the moderation centre is publishing: it runs the same
      // registry-aware bank gate as the teacher publish and admin share routes,
      // inside this transaction, so the moderation queue is not a way around the
      // CMQ policy.
      await assertBankPublishable(tx, {
        id: row.id as string,
        workspaceId: row.workspace_id as string,
        payload: row.payload
      });
      await tx.query(
        `UPDATE questions
            SET publish_status = 'published', moderation_note = '', updated_at = now()
          WHERE id = $1`,
        [id]
      );
    } else if (action === 'reject') {
      await tx.query(
        `UPDATE questions
            SET publish_status = 'rejected', moderation_note = $2, updated_at = now()
          WHERE id = $1`,
        [id, note]
      );
    } else {
      // revoke: withdraw from the shared bank without deleting the question.
      await tx.query(
        `UPDATE questions
            SET visibility = 'private', publish_status = 'private', shared_at = NULL,
                moderation_note = $2, updated_at = now()
          WHERE id = $1`,
        [id, note]
      );
    }
    return { note, previous, workspaceId: row.workspace_id as string };
  }

  // ---------------------------------------------------------------- helpers

  private boundary(value: unknown): Date | null {
    const raw = text(value);
    if (!raw) return null;
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) throw errors.validation('بازهٔ تاریخ معتبر نیست.');
    return date;
  }

  private listView(row: Question) {
    const payload: any = row.payload || {};
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      type: row.type,
      text: String(payload.text || '').replace(/\s+/g, ' ').trim(),
      grade: String(payload.grade || ''),
      subject: String(payload.subject || ''),
      chapter: String(payload.chapter || ''),
      topic: String(payload.topic || ''),
      points: Number(payload.points) || 0,
      status: row.status,
      visibility: row.visibility,
      publishStatus: row.publishStatus,
      publicationState: row.publicationState,
      scope: questionScope(row),
      reportCount: row.reportCount || 0,
      bankVersion: row.bankVersion || 1,
      sourceQuestionId: row.sourceQuestionId,
      canonicalQuestionId: row.canonicalQuestionId,
      createdBy: row.createdBy,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt)
    };
  }

  private async scopeCounts(): Promise<Record<string, number>> {
    const rows = await this.dataSource.query(
      `SELECT
          COUNT(*)::int AS all,
          COUNT(*) FILTER (WHERE status = 'active' AND visibility = 'shared' AND publish_status = 'published' AND publication_state = 'active')::int AS official,
          COUNT(*) FILTER (WHERE visibility = 'shared' AND NOT (status = 'active' AND publish_status = 'published' AND publication_state = 'active'))::int AS shared,
          COUNT(*) FILTER (WHERE visibility = 'private')::int AS private,
          COUNT(*) FILTER (WHERE status = 'archived')::int AS archived
        FROM questions`
    );
    const row = rows?.[0] || {};
    return {
      all: Number(row.all) || 0,
      official: Number(row.official) || 0,
      shared: Number(row.shared) || 0,
      private: Number(row.private) || 0,
      archived: Number(row.archived) || 0
    };
  }

  private async historyRows(id: string, take = 50, skip = 0) {
    const rows = await this.dataSource.query(
      `SELECT e.id, e.action, e.metadata, e.created_at, u.name AS actor_name
         FROM audit_events e
         LEFT JOIN users u ON u.id = e.actor_user_id
        WHERE e.entity = 'question' AND e.entity_id = $1
        ORDER BY e.created_at DESC
        LIMIT $2 OFFSET $3`,
      [id, Math.max(1, Math.min(Number(take) || 50, 100)), Math.max(0, Number(skip) || 0)]
    );
    return rows.map((row: any) => ({
      id: row.id,
      action: row.action,
      actorName: row.actor_name || '',
      metadata: safeHistoryMetadata(row.metadata),
      createdAt: iso(row.created_at)
    }));
  }

  private async duplicatesFor(id: string) {
    const rows = await this.dataSource.getRepository(ContentDuplicate).find({
      where: [
        { kind: 'question', canonicalId: id },
        { kind: 'question', duplicateId: id }
      ],
      order: { detectedAt: 'DESC' },
      take: 50
    });
    return rows.map((row) => ({
      id: row.id,
      canonicalId: row.canonicalId,
      duplicateId: row.duplicateId,
      canonicalTitle: row.canonicalTitle,
      duplicateTitle: row.duplicateTitle,
      matchType: row.matchType,
      score: Number(row.score) || 0,
      status: row.status,
      detectedAt: iso(row.detectedAt)
    }));
  }

  private async ownerInfo(workspaceIds: string[]) {
    const map = new Map<string, any>();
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
        teacher: row.owner_user_id ? { id: row.owner_user_id, name: row.owner_name || '' } : null
      });
    }
    return map;
  }
}
