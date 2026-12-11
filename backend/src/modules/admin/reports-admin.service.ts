import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ContentReport, ContentReportEvent } from '../../database/entities';
import { errors } from '../../common/errors';
import { pageResult, parsePagination } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';
import { PlatformAdminService } from './admin.service';
import { PERMISSIONS } from './permissions';
import { QuestionBankAdminService } from './question-bank-admin.service';
import { SharedExamAdminService } from './shared-exam-admin.service';
import { GameAdminService } from './game-admin.service';

interface Meta {
  ip?: string;
}

export const REPORT_STATUSES = ['open', 'under_review', 'accepted', 'rejected', 'referred', 'resolved'] as const;
export const REPORT_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export const REPORT_ENTITY_TYPES = ['question', 'shared_exam', 'game'] as const;
export const REPORT_CATEGORIES = ['content', 'copyright', 'inappropriate', 'spam', 'other'] as const;

/** Decisions that need a written reason. */
const DECISIONS = ['accept', 'reject', 'refer', 'resolve', 'reopen'] as const;
type Decision = (typeof DECISIONS)[number];

/**
 * The state machine. A transition is only legal from the listed statuses, so a
 * duplicate or out-of-order decision is rejected instead of silently applied.
 */
const TRANSITIONS: Record<Decision | 'start_review', { from: string[]; to: string; decision: string }> = {
  start_review: { from: ['open'], to: 'under_review', decision: '' },
  accept: { from: ['open', 'under_review', 'referred'], to: 'accepted', decision: 'accepted' },
  reject: { from: ['open', 'under_review', 'referred'], to: 'rejected', decision: 'rejected' },
  refer: { from: ['open', 'under_review'], to: 'referred', decision: 'referred' },
  resolve: { from: ['accepted', 'referred'], to: 'resolved', decision: 'resolved' },
  reopen: { from: ['rejected', 'resolved'], to: 'open', decision: '' }
};

const MODERATION_ACTIONS: Record<string, string[]> = {
  question: ['approve', 'reject', 'revoke', 'restore'],
  shared_exam: ['revoke', 'restore'],
  game: ['approve', 'reject', 'suspend', 'reenable', 'revoke']
};

function text(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function requiredReason(value: unknown): string {
  const note = text(value).slice(0, 1000);
  if (note.length < 3) throw errors.validation('ثبت دلیل این تصمیم الزامی است.');
  return note;
}

/**
 * Super-admin reports and moderation centre.
 *
 * One directory unifies reports about questions, shared exams and games. Every
 * sensitive transition runs in one transaction that locks the report row,
 * validates the state machine, writes the report, the timeline event and the
 * audit row, and (when asked) applies the existing PR #58 moderation service in
 * the same transaction. A failure therefore leaves no partial change.
 *
 * Reporter identity is only ever returned to a super admin, and only for a
 * non-anonymous report. Public users and unrelated teachers never reach these
 * routes: the controller requires the admin session and the reports permission.
 */
@Injectable()
export class ReportsAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly admin: PlatformAdminService,
    private readonly audit: AuditService,
    private readonly questionBank: QuestionBankAdminService,
    private readonly sharedExams: SharedExamAdminService,
    private readonly games: GameAdminService
  ) {}

  // ------------------------------------------------------------- directory

  async directory(userId: string, query: Record<string, string>) {
    await this.admin.requirePermission(userId, PERMISSIONS.REPORTS_MANAGE);
    const qb = this.dataSource.getRepository(ContentReport).createQueryBuilder('r');

    const status = text(query?.status);
    if ((REPORT_STATUSES as readonly string[]).includes(status)) qb.andWhere('r.status = :status', { status });
    const severity = text(query?.severity);
    if ((REPORT_SEVERITIES as readonly string[]).includes(severity)) qb.andWhere('r.severity = :severity', { severity });
    const entityType = text(query?.entityType);
    if ((REPORT_ENTITY_TYPES as readonly string[]).includes(entityType)) {
      qb.andWhere('r.entity_type = :entityType', { entityType });
    }
    const category = text(query?.category);
    if ((REPORT_CATEGORIES as readonly string[]).includes(category)) qb.andWhere('r.category = :category', { category });

    const assignedTo = text(query?.assignedTo);
    if (assignedTo === 'unassigned') qb.andWhere('r.assigned_to IS NULL');
    else if (assignedTo === 'me') qb.andWhere('r.assigned_to = :me', { me: userId });
    else if (assignedTo) qb.andWhere('r.assigned_to = :assignedTo', { assignedTo });

    const search = text(query?.q);
    if (search) {
      qb.andWhere('(r.description ILIKE :search OR r.entity_id::text ILIKE :search)', {
        search: `%${search.replace(/[%_]/g, '')}%`
      });
    }

    const from = this.boundary(query?.from);
    if (from) qb.andWhere('r.created_at >= :from', { from });
    const to = this.boundary(query?.to);
    if (to) qb.andWhere('r.created_at <= :to', { to });

    const parsed = parsePagination(query, {
      sortable: {
        createdAt: 'r.created_at',
        updatedAt: 'r.updated_at',
        status: 'r.status',
        severity: "CASE r.severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END"
      },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC'
    });
    const total = await qb.getCount();
    const rows = await qb.orderBy(parsed.column, parsed.order).skip(parsed.skip).take(parsed.take).getMany();
    const entities = await this.entitySummaries(rows);
    const items = rows.map((row) => this.listView(row, entities.get(this.key(row))));

    return Object.assign(pageResult(items, total, parsed), {
      counts: await this.statusCounts(),
      severityCounts: await this.severityCounts(),
      options: {
        statuses: REPORT_STATUSES,
        severities: REPORT_SEVERITIES,
        entityTypes: REPORT_ENTITY_TYPES,
        categories: REPORT_CATEGORIES
      }
    });
  }

  // ---------------------------------------------------------------- detail

  async detail(userId: string, id: string) {
    await this.admin.requirePermission(userId, PERMISSIONS.REPORTS_MANAGE);
    const row = await this.dataSource.getRepository(ContentReport).findOne({ where: { id } });
    if (!row) throw errors.notFound('گزارش پیدا نشد.');

    const entities = await this.entitySummaries([row]);
    const reporter = await this.reporterView(row);
    const timeline = await this.timelineRows(id, 100);
    const legacy = row.legacyId ? await this.legacyView(row.legacyId) : null;

    return Object.assign(this.listView(row, entities.get(this.key(row))), {
      description: row.description,
      evidence: row.evidence || {},
      reporter,
      assignedTo: row.assignedTo,
      assignedAt: iso(row.assignedAt),
      decision: row.decision || '',
      decisionReason: row.decisionReason || '',
      resolvedBy: row.resolvedBy,
      resolvedAt: iso(row.resolvedAt),
      legacy,
      timeline,
      availableActions: this.availableActions(row.status)
    });
  }

  async timeline(userId: string, id: string, query: Record<string, string>) {
    await this.admin.requirePermission(userId, PERMISSIONS.REPORTS_MANAGE);
    const exists = await this.dataSource.getRepository(ContentReport).findOne({ where: { id } });
    if (!exists) throw errors.notFound('گزارش پیدا نشد.');
    const parsed = parsePagination(query, {
      sortable: { createdAt: 'e.created_at' },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC'
    });
    const total = await this.dataSource.getRepository(ContentReportEvent).count({ where: { reportId: id } });
    const items = await this.timelineRows(id, parsed.take, parsed.skip);
    return pageResult(items, total, parsed);
  }

  async assignees(userId: string) {
    await this.admin.requirePermission(userId, PERMISSIONS.REPORTS_MANAGE);
    const rows = await this.dataSource.query(
      `SELECT id, name, email FROM users
        WHERE is_platform_admin = true AND status = 'active'
        ORDER BY name ASC`
    );
    return { items: rows.map((row: any) => ({ id: row.id, name: row.name || '', email: row.email || '' })) };
  }

  // -------------------------------------------------------------- assignment

  async assign(userId: string, id: string, assigneeId: unknown, reason: unknown, meta: Meta = {}) {
    await this.admin.requirePermission(userId, PERMISSIONS.REPORTS_MANAGE);
    const target = text(assigneeId);
    if (target) {
      const assignee = await this.dataSource.query(
        `SELECT id FROM users WHERE id = $1 AND is_platform_admin = true AND status = 'active'`,
        [target]
      );
      if (!Array.isArray(assignee) || assignee.length === 0) {
        throw errors.validation('مدیر انتخاب‌شده برای ارجاع معتبر نیست.');
      }
    }
    const note = text(reason).slice(0, 1000);

    const outcome = await this.dataSource.transaction(async (tx) => {
      const locked = await tx.query('SELECT * FROM content_reports WHERE id = $1 FOR UPDATE', [id]);
      const row = Array.isArray(locked) ? locked[0] : null;
      if (!row) throw errors.notFound('گزارش پیدا نشد.');
      if ((row.assigned_to || null) === (target || null)) {
        throw errors.conflict('این گزارش از قبل به همین وضعیت اختصاص یافته است.');
      }
      await tx.query(
        `UPDATE content_reports
            SET assigned_to = $2, assigned_at = $3, updated_at = now()
          WHERE id = $1`,
        [id, target || null, target ? new Date() : null]
      );
      await this.event(tx, id, target ? 'assigned' : 'unassigned', userId, note, row.status, row.status, {
        assigneeId: target || null
      });
      await this.audit.record(
        {
          actorUserId: userId,
          action: target ? 'admin.report.assigned' : 'admin.report.unassigned',
          entity: 'content_report',
          entityId: id,
          metadata: { reason: note, assigneeId: target || null },
          ip: meta.ip || ''
        },
        tx
      );
      return { assigneeId: target || null };
    });

    return Object.assign(await this.detail(userId, id), { assignedTo: outcome.assigneeId });
  }

  // -------------------------------------------------------------- transitions

  async transition(
    userId: string,
    id: string,
    action: string,
    reason: unknown,
    meta: Meta = {},
    moderation?: { action: string; reason: string }
  ) {
    await this.admin.requirePermission(userId, PERMISSIONS.REPORTS_MANAGE);
    const key = text(action) as Decision | 'start_review';
    const rule = TRANSITIONS[key];
    if (!rule) throw errors.validation('عملیات بازبینی گزارش معتبر نیست.');
    const note = key === 'start_review' ? text(reason).slice(0, 1000) : requiredReason(reason);

    const outcome = await this.dataSource.transaction(async (tx) => {
      const locked = await tx.query('SELECT * FROM content_reports WHERE id = $1 FOR UPDATE', [id]);
      const row = Array.isArray(locked) ? locked[0] : null;
      if (!row) throw errors.notFound('گزارش پیدا نشد.');
      if (!rule.from.includes(row.status)) {
        throw errors.conflict('این گزارش در وضعیت فعلی چنین تصمیمی را نمی‌پذیرد.');
      }

      // Accepting a valid report can apply the existing moderation service in
      // the same transaction. Rejecting never touches the reported content.
      let moderationOutcome: any = null;
      if (moderation && key === 'accept') {
        moderationOutcome = await this.applyModeration(tx, userId, row, moderation.action, moderation.reason);
      }

      const resolved = rule.to === 'resolved';
      await tx.query(
        `UPDATE content_reports
            SET status = $2, decision = $3, decision_reason = $4,
                resolved_by = CASE WHEN $5 THEN $6::uuid ELSE NULL END,
                resolved_at = CASE WHEN $5 THEN now() ELSE NULL END,
                updated_at = now()
          WHERE id = $1`,
        [id, rule.to, rule.decision, note, resolved, userId]
      );

      await this.syncLegacy(tx, row, rule.to, userId, note);
      await this.event(tx, id, key, userId, note, row.status, rule.to, {
        decision: rule.decision || null,
        moderationAction: moderationOutcome ? moderation.action : null
      });
      await this.audit.record(
        {
          workspaceId: moderationOutcome?.workspaceId || row.reporter_workspace_id || null,
          actorUserId: userId,
          action: `admin.report.${key}`,
          entity: 'content_report',
          entityId: id,
          metadata: {
            reason: note,
            fromStatus: row.status,
            toStatus: rule.to,
            decision: rule.decision || null,
            moderationAction: moderationOutcome ? moderation.action : null
          },
          ip: meta.ip || ''
        },
        tx
      );
      return { from: row.status, to: rule.to };
    });

    return Object.assign(await this.detail(userId, id), { lastTransition: outcome });
  }

  // --------------------------------------------------------- content action

  async contentAction(userId: string, id: string, action: string, reason: unknown, meta: Meta = {}) {
    await this.admin.requirePermission(userId, PERMISSIONS.REPORTS_MANAGE);
    const note = requiredReason(reason);

    const outcome = await this.dataSource.transaction(async (tx) => {
      const locked = await tx.query('SELECT * FROM content_reports WHERE id = $1 FOR UPDATE', [id]);
      const row = Array.isArray(locked) ? locked[0] : null;
      if (!row) throw errors.notFound('گزارش پیدا نشد.');
      if (row.status === 'rejected') {
        throw errors.conflict('گزارشی که رد شده است اقدام مدیریتی روی محتوا را فعال نمی‌کند.');
      }
      const moderationOutcome = await this.applyModeration(tx, userId, row, action, note);
      await this.event(tx, id, 'content_action', userId, note, row.status, row.status, {
        moderationAction: action
      });
      await this.audit.record(
        {
          workspaceId: moderationOutcome.workspaceId || row.reporter_workspace_id || null,
          actorUserId: userId,
          action: 'admin.report.content_action',
          entity: 'content_report',
          entityId: id,
          metadata: { reason: note, moderationAction: action, entityType: row.entity_type, entityId: row.entity_id },
          ip: meta.ip || ''
        },
        tx
      );
      return { moderationAction: action };
    });

    return Object.assign(await this.detail(userId, id), { lastAction: outcome });
  }

  // ---------------------------------------------------------------- helpers

  private availableActions(status: string): Array<Decision | 'start_review'> {
    const out: Array<Decision | 'start_review'> = [];
    for (const key of ['start_review', ...DECISIONS] as Array<Decision | 'start_review'>) {
      if (TRANSITIONS[key].from.includes(status)) out.push(key);
    }
    return out;
  }

  /** Runs the existing PR #58 moderation service for the reported content. */
  private async applyModeration(
    tx: EntityManager,
    userId: string,
    report: any,
    action: string,
    reason: string
  ): Promise<{ workspaceId: string }> {
    const type = String(report.entity_type || '');
    const allowed = MODERATION_ACTIONS[type] || [];
    if (!allowed.includes(action)) throw errors.validation('اقدام مدیریتی انتخاب‌شده با نوع محتوا سازگار نیست.');
    if (type === 'question') return this.questionBank.moderateInTransaction(tx, userId, report.entity_id, action, reason);
    if (type === 'shared_exam') return this.sharedExams.moderateInTransaction(tx, userId, report.entity_id, action, reason);
    if (type === 'game') return this.games.moderateInTransaction(tx, userId, report.entity_id, action, reason);
    throw errors.validation('نوع محتوای این گزارش پشتیبانی نمی‌شود.');
  }

  /**
   * Keeps the legacy question-report row in step when the unified report came
   * from (or mirrors) it, so the old queue and the new centre never disagree.
   */
  private async syncLegacy(tx: EntityManager, row: any, status: string, userId: string, note: string) {
    if (!row.legacy_id) return;
    const legacyStatus =
      status === 'rejected'
        ? 'dismissed'
        : status === 'accepted' || status === 'resolved'
          ? 'resolved'
          : status === 'open'
            ? 'open'
            : '';
    if (!legacyStatus) return;
    await tx.query(
      `UPDATE question_reports
          SET status = $2,
              resolved_by = CASE WHEN $4 THEN NULL ELSE $3::uuid END,
              resolved_at = CASE WHEN $4 THEN NULL ELSE now() END
        WHERE id = $1`,
      [row.legacy_id, legacyStatus, userId, legacyStatus === 'open']
    );
    // The legacy row has no free-text decision column; the reason lives in the
    // unified timeline and the audit trail, never in the reporter-facing row.
    void note;
  }

  private async event(
    tx: EntityManager,
    reportId: string,
    action: string,
    actorUserId: string,
    reason: string,
    fromStatus: string,
    toStatus: string,
    metadata: Record<string, unknown>
  ) {
    await tx.query(
      `INSERT INTO content_report_events
         (report_id, action, actor_user_id, reason, from_status, to_status, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [reportId, action, actorUserId, reason, fromStatus, toStatus, JSON.stringify(metadata || {})]
    );
  }

  private boundary(value: unknown): Date | null {
    const raw = text(value);
    if (!raw) return null;
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) throw errors.validation('بازهٔ تاریخ معتبر نیست.');
    return date;
  }

  private key(row: ContentReport): string {
    return `${row.entityType}:${row.entityId}`;
  }

  private listView(row: ContentReport, entity: any) {
    return {
      id: row.id,
      entityType: row.entityType,
      entityId: row.entityId,
      category: row.category,
      severity: row.severity,
      status: row.status,
      assignedTo: row.assignedTo,
      reporterAnonymous: row.reporterAnonymous,
      legacySource: row.legacySource,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
      entity: entity || { type: row.entityType, id: row.entityId, exists: false, title: 'محتوای حذف‌شده' }
    };
  }

  private async statusCounts(): Promise<Record<string, number>> {
    const rows = await this.dataSource.query(
      `SELECT status, COUNT(*)::int AS count FROM content_reports GROUP BY status`
    );
    const counts: Record<string, number> = { all: 0 };
    for (const item of rows) {
      counts[item.status] = Number(item.count) || 0;
      counts.all += Number(item.count) || 0;
    }
    return counts;
  }

  private async severityCounts(): Promise<Record<string, number>> {
    const rows = await this.dataSource.query(
      `SELECT severity, COUNT(*)::int AS count FROM content_reports GROUP BY severity`
    );
    const counts: Record<string, number> = { all: 0 };
    for (const item of rows) {
      counts[item.severity] = Number(item.count) || 0;
      counts.all += Number(item.count) || 0;
    }
    return counts;
  }

  private async timelineRows(id: string, take = 100, skip = 0) {
    const rows = await this.dataSource.query(
      `SELECT e.id, e.action, e.reason, e.from_status, e.to_status, e.metadata, e.created_at,
              COALESCE(NULLIF(TRIM(tp.first_name || ' ' || tp.last_name), ''), u.name) AS actor_name
         FROM content_report_events e
         LEFT JOIN users u ON u.id = e.actor_user_id
         LEFT JOIN teacher_profiles tp ON tp.user_id = e.actor_user_id
        WHERE e.report_id = $1
        ORDER BY e.created_at DESC
        LIMIT $2 OFFSET $3`,
      [id, Math.max(1, Math.min(Number(take) || 100, 200)), Math.max(0, Number(skip) || 0)]
    );
    return rows.map((row: any) => ({
      id: row.id,
      action: row.action,
      reason: row.reason || '',
      fromStatus: row.from_status || '',
      toStatus: row.to_status || '',
      metadata: row.metadata || {},
      actorName: row.actor_name || '',
      createdAt: iso(row.created_at)
    }));
  }

  private async legacyView(legacyId: string) {
    const rows = await this.dataSource.query(
      `SELECT id, question_id, status, created_at FROM question_reports WHERE id = $1`,
      [legacyId]
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    return row
      ? { id: row.id, questionId: row.question_id, status: row.status, createdAt: iso(row.created_at) }
      : null;
  }

  private async reporterView(row: ContentReport) {
    if (row.reporterAnonymous) {
      return { anonymous: true, label: 'گزارش‌دهنده ناشناس' };
    }
    if (!row.reporterUserId) {
      return { anonymous: false, label: 'گزارش‌دهنده حذف‌شده', name: '', email: '', workspace: null };
    }
    const rows = await this.dataSource.query(
      `SELECT u.id,
              COALESCE(NULLIF(TRIM(tp.first_name || ' ' || tp.last_name), ''), u.name) AS name,
              u.email, w.id AS workspace_id, w.name AS workspace_name
         FROM users u
         LEFT JOIN teacher_profiles tp ON tp.user_id = u.id
         LEFT JOIN workspaces w ON w.owner_user_id = u.id
        WHERE u.id = $1`,
      [row.reporterUserId]
    );
    const item = Array.isArray(rows) ? rows[0] : null;
    if (!item) return { anonymous: false, label: 'گزارش‌دهنده حذف‌شده', name: '', email: '', workspace: null };
    return {
      anonymous: false,
      label: '',
      name: item.name || '',
      email: item.email || '',
      workspace: item.workspace_id ? { id: item.workspace_id, name: item.workspace_name } : null
    };
  }

  /**
   * Resolves the reported subject for a batch of reports in one query per
   * entity type. A missing row is reported as `exists: false` instead of
   * dropping the report from the inbox.
   */
  private async entitySummaries(rows: ContentReport[]): Promise<Map<string, any>> {
    const map = new Map<string, any>();
    const idsOf = (type: string) =>
      Array.from(new Set(rows.filter((row) => row.entityType === type).map((row) => row.entityId)));

    const questions = idsOf('question');
    if (questions.length) {
      const result = await this.dataSource.query(
        `SELECT q.id, q.workspace_id, q.visibility, q.publish_status, q.status, q.report_count,
                LEFT(COALESCE(q.payload->>'text', ''), 240) AS text,
                COALESCE(q.payload->>'grade', '') AS grade,
                COALESCE(q.payload->>'subject', '') AS subject,
                w.name AS workspace_name,
                COALESCE(NULLIF(TRIM(tp.first_name || ' ' || tp.last_name), ''), u.name) AS owner_name
           FROM questions q
           LEFT JOIN workspaces w ON w.id = q.workspace_id
           LEFT JOIN users u ON u.id = w.owner_user_id
           LEFT JOIN teacher_profiles tp ON tp.user_id = w.owner_user_id
          WHERE q.id = ANY($1::uuid[])`,
        [questions]
      );
      for (const item of result) {
        map.set(`question:${item.id}`, {
          type: 'question',
          id: item.id,
          exists: true,
          title: String(item.text || '').replace(/\s+/g, ' ').trim() || 'سؤال بدون متن',
          grade: item.grade || '',
          subject: item.subject || '',
          status: item.status,
          publishStatus: item.publish_status,
          visibility: item.visibility,
          reportCount: Number(item.report_count) || 0,
          workspace: item.workspace_id ? { id: item.workspace_id, name: item.workspace_name } : null,
          owner: item.owner_name ? { name: item.owner_name } : null
        });
      }
    }

    const exams = idsOf('shared_exam');
    if (exams.length) {
      const result = await this.dataSource.query(
        `SELECT s.id, s.title, s.grade, s.subject, s.status, s.moderation_status, s.published_at,
                s.workspace_id, w.name AS workspace_name,
                COALESCE(NULLIF(TRIM(tp.first_name || ' ' || tp.last_name), ''), u.name) AS owner_name
           FROM shared_exams s
           LEFT JOIN workspaces w ON w.id = s.workspace_id
           LEFT JOIN users u ON u.id = w.owner_user_id
           LEFT JOIN teacher_profiles tp ON tp.user_id = w.owner_user_id
          WHERE s.id = ANY($1::uuid[])`,
        [exams]
      );
      for (const item of result) {
        map.set(`shared_exam:${item.id}`, {
          type: 'shared_exam',
          id: item.id,
          exists: true,
          title: item.title || 'آزمون بدون عنوان',
          grade: item.grade || '',
          subject: item.subject || '',
          status: item.status,
          moderationStatus: item.moderation_status || '',
          publishedAt: iso(item.published_at),
          workspace: item.workspace_id ? { id: item.workspace_id, name: item.workspace_name } : null,
          owner: item.owner_name ? { name: item.owner_name } : null
        });
      }
    }

    const games = idsOf('game');
    if (games.length) {
      const result = await this.dataSource.query(
        `SELECT g.id, g.title, g.grade, g.subject, g.status, g.visibility, g.moderation_status,
                g.format, g.workspace_id, w.name AS workspace_name,
                COALESCE(NULLIF(TRIM(tp.first_name || ' ' || tp.last_name), ''), u.name) AS owner_name
           FROM games g
           LEFT JOIN workspaces w ON w.id = g.workspace_id
           LEFT JOIN users u ON u.id = w.owner_user_id
           LEFT JOIN teacher_profiles tp ON tp.user_id = w.owner_user_id
          WHERE g.id = ANY($1::uuid[])`,
        [games]
      );
      for (const item of result) {
        map.set(`game:${item.id}`, {
          type: 'game',
          id: item.id,
          exists: true,
          title: item.title || 'بازی بدون عنوان',
          grade: item.grade || '',
          subject: item.subject || '',
          status: item.status,
          visibility: item.visibility,
          moderationStatus: item.moderation_status || '',
          format: item.format,
          workspace: item.workspace_id ? { id: item.workspace_id, name: item.workspace_name } : null,
          owner: item.owner_name ? { name: item.owner_name } : null
        });
      }
    }

    return map;
  }
}
