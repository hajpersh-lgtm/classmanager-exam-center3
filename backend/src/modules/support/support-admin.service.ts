import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { errors } from '../../common/errors';
import { pageResult, parsePagination } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PlatformAdminService } from '../admin/admin.service';
import { PERMISSIONS } from '../admin/permissions';
import {
  AdminReplyInput,
  STATUSES_NOTIFYING_TEACHER,
  STATUS_TRANSITIONS,
  SUPPORT_MAX_BODY,
  TICKET_CATEGORIES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  decodeAttachments,
  iso,
  shapeTicket
} from './support.service';

interface Meta {
  ip?: string;
}

const SORTABLE: Record<string, string> = {
  createdAt: 't.created_at',
  updatedAt: 't.last_activity_at',
  priority: "CASE t.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'normal' THEN 2 ELSE 1 END"
};

function text(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

function requiredReason(value: unknown): string {
  const note = text(value).slice(0, 1000);
  if (note.length < 3) throw errors.validation('ثبت دلیل این عملیات الزامی است.');
  return note;
}

/**
 * Super-admin support inbox.
 *
 * The admin view is the only place internal notes, the assignment history and
 * the full timeline are visible. Teachers receive a filtered projection from
 * `SupportService`; nothing here is reused for a teacher request.
 */
@Injectable()
export class SupportAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly admin: PlatformAdminService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService
  ) {}

  private async require(userId: string) {
    return this.admin.requirePermission(userId, PERMISSIONS.SUPPORT_MANAGE);
  }

  async directory(userId: string, query: Record<string, string>) {
    await this.require(userId);
    const parsed = parsePagination(query, {
      sortable: SORTABLE,
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      defaultPageSize: 20
    });
    const params: unknown[] = [];
    const filters: string[] = ['1 = 1'];
    const status = text(query?.status);
    if (status && TICKET_STATUSES.indexOf(status as any) >= 0) {
      params.push(status);
      filters.push(`t.status = $${params.length}`);
    }
    const priority = text(query?.priority);
    if (priority && TICKET_PRIORITIES.indexOf(priority as any) >= 0) {
      params.push(priority);
      filters.push(`t.priority = $${params.length}`);
    }
    const category = text(query?.category);
    if (category && TICKET_CATEGORIES.indexOf(category as any) >= 0) {
      params.push(category);
      filters.push(`t.category = $${params.length}`);
    }
    const assignedTo = text(query?.assignedTo);
    if (assignedTo === 'none') {
      filters.push('t.assigned_to IS NULL');
    } else if (assignedTo === 'me') {
      params.push(userId);
      filters.push(`t.assigned_to = $${params.length}::uuid`);
    } else if (assignedTo) {
      params.push(assignedTo);
      filters.push(`t.assigned_to::text = $${params.length}`);
    }
    const q = text(query?.q);
    if (q) {
      params.push('%' + q.replace(/[%_]/g, (c) => '\\' + c) + '%');
      filters.push(
        `(t.subject ILIKE $${params.length} OR t.id::text ILIKE $${params.length} OR u.name ILIKE $${params.length} OR u.email ILIKE $${params.length})`
      );
    }
    const where = filters.join(' AND ');
    const counted = await this.dataSource.query(
      `SELECT count(*)::int AS n
         FROM support_tickets t
         LEFT JOIN users u ON u.id = t.created_by
        WHERE ${where}`,
      params
    );
    const total = Number(counted && counted[0] && counted[0].n) || 0;
    const rows = await this.dataSource.query(
      `SELECT t.*, w.name AS workspace_name, u.name AS teacher_name, u.email AS teacher_email,
              a.name AS assignee_name,
              (SELECT count(*)::int FROM support_messages m WHERE m.ticket_id = t.id AND m.internal = false) AS message_count
         FROM support_tickets t
         LEFT JOIN workspaces w ON w.id = t.workspace_id
         LEFT JOIN users u ON u.id = t.created_by
         LEFT JOIN users a ON a.id = t.assigned_to
        WHERE ${where}
        ORDER BY ${parsed.column} ${parsed.order}
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      params.concat([parsed.take, parsed.skip])
    );
    const counts = await this.dataSource.query(
      `SELECT status, count(*)::int AS n FROM support_tickets GROUP BY status`
    );
    const statusCounts: Record<string, number> = { all: 0 };
    TICKET_STATUSES.forEach((key) => (statusCounts[key] = 0));
    (counts || []).forEach((row: any) => {
      statusCounts[row.status] = Number(row.n) || 0;
      statusCounts.all += Number(row.n) || 0;
    });
    return {
      ...pageResult(
        (rows || []).map((row: any) =>
          Object.assign(shapeTicket(row), {
            teacher: { id: row.created_by, name: row.teacher_name || '', email: row.teacher_email || '' },
            assignee: row.assigned_to ? { id: row.assigned_to, name: row.assignee_name || '' } : null
          })
        ),
        total,
        parsed
      ),
      counts: statusCounts
    };
  }

  async assignees(userId: string) {
    await this.require(userId);
    const rows = await this.dataSource.query(
      `SELECT id, name, email FROM users WHERE is_platform_admin = true AND status = 'active' ORDER BY name ASC`
    );
    return { items: (rows || []).map((row: any) => ({ id: row.id, name: row.name || '', email: row.email || '' })) };
  }

  async detail(userId: string, id: string) {
    await this.require(userId);
    const rows = await this.dataSource.query(
      `SELECT t.*, w.name AS workspace_name, u.name AS teacher_name, u.email AS teacher_email,
              a.name AS assignee_name
         FROM support_tickets t
         LEFT JOIN workspaces w ON w.id = t.workspace_id
         LEFT JOIN users u ON u.id = t.created_by
         LEFT JOIN users a ON a.id = t.assigned_to
        WHERE t.id = $1`,
      [id]
    );
    const ticket = Array.isArray(rows) ? rows[0] : null;
    if (!ticket) throw errors.notFound('درخواست پشتیبانی پیدا نشد.');

    const messages = await this.dataSource.query(
      `SELECT m.id, m.author_role, m.body, m.internal, m.created_at, u.name AS author_name
         FROM support_messages m
         LEFT JOIN users u ON u.id = m.author_user_id
        WHERE m.ticket_id = $1
        ORDER BY m.created_at ASC`,
      [id]
    );
    const attachments = await this.dataSource.query(
      `SELECT id, message_id, filename, mime, size_bytes
         FROM support_attachments WHERE ticket_id = $1 ORDER BY created_at ASC`,
      [id]
    );
    const events = await this.dataSource.query(
      `SELECT e.id, e.action, e.reason, e.from_status, e.to_status, e.visibility, e.created_at, u.name AS actor_name
         FROM support_events e
         LEFT JOIN users u ON u.id = e.actor_user_id
        WHERE e.ticket_id = $1
        ORDER BY e.created_at ASC`,
      [id]
    );
    const grouped: Record<string, any[]> = {};
    (attachments || []).forEach((row: any) => {
      const list = grouped[row.message_id] || (grouped[row.message_id] = []);
      list.push({ id: row.id, filename: row.filename, mime: row.mime, size: Number(row.size_bytes) || 0 });
    });

    return Object.assign(shapeTicket(ticket), {
      teacher: { id: ticket.created_by, name: ticket.teacher_name || '', email: ticket.teacher_email || '' },
      assignee: ticket.assigned_to ? { id: ticket.assigned_to, name: ticket.assignee_name || '' } : null,
      messages: (messages || []).map((row: any) => ({
        id: row.id,
        authorRole: row.author_role,
        authorName: row.author_role === 'admin' ? row.author_name || 'مدیر' : row.author_name || '',
        body: row.body,
        internal: row.internal === true,
        createdAt: iso(row.created_at),
        attachments: grouped[row.id] || []
      })),
      timeline: (events || []).map((row: any) => ({
        id: row.id,
        action: row.action,
        reason: row.reason || '',
        fromStatus: row.from_status || '',
        toStatus: row.to_status || '',
        visibility: row.visibility,
        actorName: row.actor_name || '',
        createdAt: iso(row.created_at)
      })),
      availableStatuses: STATUS_TRANSITIONS[ticket.status] || []
    });
  }

  async assign(userId: string, id: string, assigneeId: unknown, reason: unknown, meta: Meta = {}) {
    await this.require(userId);
    const target = text(assigneeId);
    if (target) {
      const admin = await this.dataSource.query(
        `SELECT id FROM users WHERE id = $1 AND is_platform_admin = true AND status = 'active'`,
        [target]
      );
      if (!Array.isArray(admin) || !admin.length) {
        throw errors.validation('مدیر انتخاب‌شده برای اختصاص معتبر نیست.');
      }
    }
    const note = text(reason).slice(0, 1000);

    await this.dataSource.transaction(async (tx) => {
      const locked = await tx.query('SELECT * FROM support_tickets WHERE id = $1 FOR UPDATE', [id]);
      const ticket = Array.isArray(locked) ? locked[0] : null;
      if (!ticket) throw errors.notFound('درخواست پشتیبانی پیدا نشد.');
      if ((ticket.assigned_to || null) === (target || null)) {
        throw errors.conflict('این درخواست از قبل به همین مسئول اختصاص یافته است.');
      }
      await tx.query(
        `UPDATE support_tickets
            SET assigned_to = $2, assigned_at = $3, last_activity_at = now(), updated_at = now()
          WHERE id = $1`,
        [id, target || null, target ? new Date() : null]
      );
      const eventId = await this.event(
        tx,
        id,
        target ? 'assigned' : 'unassigned',
        userId,
        note,
        ticket.status,
        ticket.status,
        'internal',
        { assigneeId: target || null }
      );
      await this.audit.record(
        {
          workspaceId: ticket.workspace_id,
          actorUserId: userId,
          action: target ? 'admin.support.assigned' : 'admin.support.unassigned',
          entity: 'support_ticket',
          entityId: id,
          metadata: { reason: note, assigneeId: target || null },
          ip: meta.ip || ''
        },
        tx
      );
      if (target) {
        await this.notifications.notify(
          {
            userId: target,
            kind: 'support_status',
            title: 'درخواست پشتیبانی به شما اختصاص یافت',
            body: ticket.subject as string,
            link: 'admin:support:' + id,
            dedupeKey: 'support-assign:' + eventId,
            metadata: { ticketId: id }
          },
          tx
        );
      }
    });

    return this.detail(userId, id);
  }

  async changeStatus(userId: string, id: string, status: unknown, reason: unknown, meta: Meta = {}) {
    await this.require(userId);
    const target = text(status);
    if (TICKET_STATUSES.indexOf(target as any) < 0) throw errors.validation('وضعیت انتخاب‌شده معتبر نیست.');

    await this.dataSource.transaction(async (tx) => {
      const locked = await tx.query('SELECT * FROM support_tickets WHERE id = $1 FOR UPDATE', [id]);
      const ticket = Array.isArray(locked) ? locked[0] : null;
      if (!ticket) throw errors.notFound('درخواست پشتیبانی پیدا نشد.');
      await this.applyStatus(tx, ticket, target, reason, userId, meta);
    });

    return this.detail(userId, id);
  }

  async reply(userId: string, id: string, input: AdminReplyInput, meta: Meta = {}) {
    await this.require(userId);
    const body = text(input.body);
    if (!body || body.length > SUPPORT_MAX_BODY) throw errors.validation('متن پیام را بنویسید.');
    const internal = input.internal === true;
    const attachments = decodeAttachments(input.attachments);

    await this.dataSource.transaction(async (tx) => {
      const locked = await tx.query('SELECT * FROM support_tickets WHERE id = $1 FOR UPDATE', [id]);
      const ticket = Array.isArray(locked) ? locked[0] : null;
      if (!ticket) throw errors.notFound('درخواست پشتیبانی پیدا نشد.');

      const message = await tx.query(
        `INSERT INTO support_messages (ticket_id, author_user_id, author_role, body, internal)
         VALUES ($1, $2, 'admin', $3, $4) RETURNING id`,
        [id, userId, body, internal]
      );
      for (const attachment of attachments) {
        await tx.query(
          `INSERT INTO support_attachments (ticket_id, message_id, uploaded_by, filename, mime, size_bytes, data)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [id, message[0].id, userId, attachment.filename, attachment.mime, attachment.size, attachment.data]
        );
      }
      await tx.query(
        `UPDATE support_tickets
            SET last_message_at = now(), last_activity_at = now(),
                teacher_unread = CASE WHEN $2 THEN true ELSE teacher_unread END,
                updated_at = now()
          WHERE id = $1`,
        [id, !internal]
      );
      await this.event(
        tx,
        id,
        internal ? 'internal_note' : 'admin_reply',
        userId,
        '',
        ticket.status,
        ticket.status,
        internal ? 'internal' : 'public',
        { messageId: message[0].id, attachments: attachments.length }
      );
      await this.audit.record(
        {
          workspaceId: ticket.workspace_id,
          actorUserId: userId,
          action: internal ? 'admin.support.internal_note' : 'admin.support.replied',
          entity: 'support_ticket',
          entityId: id,
          metadata: { internal, attachments: attachments.length, bodyLength: body.length },
          ip: meta.ip || ''
        },
        tx
      );
      if (!internal) {
        await this.notifications.notify(
          {
            userId: ticket.created_by,
            kind: 'support_reply',
            title: 'پاسخ جدید در درخواست پشتیبانی شما',
            body: ticket.subject as string,
            link: 'support:' + id,
            dedupeKey: 'support-reply:' + message[0].id,
            metadata: { ticketId: id }
          },
          tx
        );
      }
      // A reply may also carry an explicit status change in the same action.
      const nextStatus = text(input.status);
      if (nextStatus && nextStatus !== ticket.status) {
        if (TICKET_STATUSES.indexOf(nextStatus as any) < 0) throw errors.validation('وضعیت انتخاب‌شده معتبر نیست.');
        await this.applyStatus(tx, ticket, nextStatus, input.reason, userId, meta);
      }
    });

    return this.detail(userId, id);
  }

  async attachment(userId: string, id: string, attachmentId: string) {
    await this.require(userId);
    const rows = await this.dataSource.query(
      `SELECT mime, filename, data FROM support_attachments WHERE id = $1 AND ticket_id = $2`,
      [attachmentId, id]
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) throw errors.notFound('پیوست پیدا نشد.');
    return { mime: row.mime, filename: row.filename, data: row.data as Buffer };
  }

  /** Applies one transition, its public timeline event, the audit row and the teacher notification. */
  private async applyStatus(
    tx: EntityManager,
    ticket: any,
    target: string,
    reason: unknown,
    actorId: string,
    meta: Meta
  ) {
    if (target === ticket.status) throw errors.conflict('این درخواست از قبل در این وضعیت است.');
    const allowed = STATUS_TRANSITIONS[ticket.status] || [];
    if (allowed.indexOf(target) < 0) {
      throw errors.conflict('تغییر وضعیت از «' + ticket.status + '» به «' + target + '» مجاز نیست.');
    }
    const note = target === 'resolved' || target === 'closed' ? requiredReason(reason) : text(reason).slice(0, 1000);
    await tx.query(
      // The explicit text cast keeps the two uses of $2 the same type; without
      // it PostgreSQL infers varchar from the column and text from the literal.
      `UPDATE support_tickets
          SET status = $2::text, closed_at = CASE WHEN $2::text = 'closed' THEN now() ELSE NULL END,
              teacher_unread = true, last_activity_at = now(), updated_at = now()
        WHERE id = $1`,
      [ticket.id, target]
    );
    const eventId = await this.event(tx, ticket.id, 'status_changed', actorId, note, ticket.status, target, 'public', {});
    await this.audit.record(
      {
        workspaceId: ticket.workspace_id,
        actorUserId: actorId,
        action: 'admin.support.status_changed',
        entity: 'support_ticket',
        entityId: ticket.id,
        metadata: { reason: note, fromStatus: ticket.status, toStatus: target },
        ip: meta.ip || ''
      },
      tx
    );
    if (STATUSES_NOTIFYING_TEACHER.indexOf(target) >= 0) {
      await this.notifications.notify(
        {
          userId: ticket.created_by,
          kind: 'support_status',
          title: 'وضعیت درخواست پشتیبانی شما تغییر کرد',
          body: ticket.subject as string,
          link: 'support:' + ticket.id,
          dedupeKey: 'support-status:' + eventId,
          metadata: { ticketId: ticket.id, status: target }
        },
        tx
      );
    }
  }

  private async event(
    tx: EntityManager,
    ticketId: string,
    action: string,
    actorUserId: string | null,
    reason: string,
    fromStatus: string,
    toStatus: string,
    visibility: 'public' | 'internal',
    metadata: Record<string, unknown>
  ): Promise<string> {
    const rows = await tx.query(
      `INSERT INTO support_events (ticket_id, action, actor_user_id, reason, from_status, to_status, visibility, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       RETURNING id`,
      [ticketId, action, actorUserId, reason, fromStatus, toStatus, visibility, JSON.stringify(metadata || {})]
    );
    return rows[0].id as string;
  }
}
