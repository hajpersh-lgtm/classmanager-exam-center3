import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { errors } from '../../common/errors';
import { pageResult, parsePagination } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { WorkspaceAccess } from '../workspaces/access.service';
import { ImageValidationError, PHOTO_MAX_BYTES, decodePhotoPart } from '../workspaces/student-photo';

export const TICKET_STATUSES = ['open', 'in_progress', 'waiting_teacher', 'resolved', 'closed'] as const;
export const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const TICKET_CATEGORIES = ['exam', 'technical', 'account', 'billing', 'content', 'other'] as const;

export const SUPPORT_MAX_ATTACHMENTS = 3;
export const SUPPORT_MAX_BODY = 5000;

/**
 * Which status a ticket may move to. Teachers never pick a status directly: a
 * teacher reply only reopens a finished ticket, and every other transition is
 * an administrator action.
 */
export const STATUS_TRANSITIONS: Record<string, string[]> = {
  open: ['in_progress', 'waiting_teacher', 'resolved', 'closed'],
  in_progress: ['waiting_teacher', 'resolved', 'closed'],
  waiting_teacher: ['in_progress', 'resolved', 'closed'],
  resolved: ['closed', 'open'],
  closed: ['open']
};

export const STATUSES_NOTIFYING_TEACHER = ['waiting_teacher', 'resolved', 'closed', 'open'];

interface Meta {
  ip?: string;
}

interface DecodedAttachment {
  filename: string;
  mime: string;
  size: number;
  data: Buffer;
}

export interface CreateTicketInput {
  workspaceId?: unknown;
  category?: unknown;
  subject?: unknown;
  body?: unknown;
  priority?: unknown;
  attachments?: unknown;
}

export interface ReplyInput {
  body?: unknown;
  attachments?: unknown;
}

export interface AdminReplyInput extends ReplyInput {
  internal?: unknown;
  status?: unknown;
  reason?: unknown;
}

export function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function text(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

function requiredText(value: unknown, min: number, max: number, message: string): string {
  const value_ = text(value);
  if (value_.length < min || value_.length > max) throw errors.validation(message);
  return value_;
}

function oneOf(value: unknown, allowed: readonly string[], message: string): string {
  const value_ = text(value);
  if (allowed.indexOf(value_) < 0) throw errors.validation(message);
  return value_;
}

/** Validates each attachment through the shared image policy, then keeps the bytes. */
export function decodeAttachments(raw: unknown): DecodedAttachment[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw errors.validation('پیوست‌های ارسال‌شده معتبر نیستند.');
  if (raw.length > SUPPORT_MAX_ATTACHMENTS) {
    throw errors.validation('حداکثر ' + SUPPORT_MAX_ATTACHMENTS + ' تصویر می‌توانید پیوست کنید.');
  }
  return raw.map((item: any) => {
    const filename = text(item && item.filename ? item.filename : 'attachment').slice(0, 200) || 'attachment';
    try {
      const { mime, data } = decodePhotoPart(item, PHOTO_MAX_BYTES);
      return { filename, mime, size: data.length, data };
    } catch (error) {
      if (error instanceof ImageValidationError && error.reason === 'too_large') {
        throw errors.validation('حجم هر تصویر باید کمتر از ۵ مگابایت باشد.');
      }
      throw errors.validation('فقط تصویر معتبر PNG، JPEG یا WebP مجاز است.');
    }
  });
}

export function shapeTicket(row: any) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name || '',
    category: row.category,
    subject: row.subject,
    priority: row.priority,
    status: row.status,
    assignedTo: row.assigned_to || null,
    assignedAt: iso(row.assigned_at),
    teacherUnread: row.teacher_unread === true,
    messageCount: row.message_count == null ? undefined : Number(row.message_count),
    closedAt: iso(row.closed_at),
    lastMessageAt: iso(row.last_message_at),
    lastActivityAt: iso(row.last_activity_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
}

/**
 * Teacher-facing support centre.
 *
 * Every read and write is scoped by `created_by = principal.userId`, so one
 * teacher can never list, open, reply to or download an attachment from another
 * teacher's ticket. Internal notes are filtered at the query, not in the UI.
 */
@Injectable()
export class SupportService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService
  ) {}

  async listOwn(userId: string, query: Record<string, string>) {
    const parsed = parsePagination(query, {
      sortable: { createdAt: 't.created_at', updatedAt: 't.last_activity_at' },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      defaultPageSize: 20
    });
    const params: unknown[] = [userId];
    const filters: string[] = ['t.created_by = $1'];
    const status = text(query?.status);
    if (status && TICKET_STATUSES.indexOf(status as any) >= 0) {
      params.push(status);
      filters.push(`t.status = $${params.length}`);
    }
    const where = filters.join(' AND ');
    const counted = await this.dataSource.query(`SELECT count(*)::int AS n FROM support_tickets t WHERE ${where}`, params);
    const total = Number(counted && counted[0] && counted[0].n) || 0;
    const rows = await this.dataSource.query(
      `SELECT t.*, w.name AS workspace_name,
              (SELECT count(*)::int FROM support_messages m WHERE m.ticket_id = t.id AND m.internal = false) AS message_count
         FROM support_tickets t
         LEFT JOIN workspaces w ON w.id = t.workspace_id
        WHERE ${where}
        ORDER BY ${parsed.column} ${parsed.order}
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      params.concat([parsed.take, parsed.skip])
    );
    const counts = await this.dataSource.query(
      `SELECT status, count(*)::int AS n FROM support_tickets WHERE created_by = $1 GROUP BY status`,
      [userId]
    );
    const statusCounts: Record<string, number> = { all: 0 };
    TICKET_STATUSES.forEach((key) => (statusCounts[key] = 0));
    (counts || []).forEach((row: any) => {
      statusCounts[row.status] = Number(row.n) || 0;
      statusCounts.all += Number(row.n) || 0;
    });
    return { ...pageResult((rows || []).map(shapeTicket), total, parsed), counts: statusCounts };
  }

  async detail(userId: string, id: string) {
    const rows = await this.dataSource.query(
      `SELECT t.*, w.name AS workspace_name
         FROM support_tickets t
         LEFT JOIN workspaces w ON w.id = t.workspace_id
        WHERE t.id = $1 AND t.created_by = $2`,
      [id, userId]
    );
    const ticket = Array.isArray(rows) ? rows[0] : null;
    if (!ticket) throw errors.notFound('درخواست پشتیبانی پیدا نشد.');
    return this.teacherDetail(ticket);
  }

  async create(userId: string, input: CreateTicketInput, meta: Meta = {}) {
    const workspaceId = requiredText(input.workspaceId, 1, 64, 'فضای کاری درخواست را انتخاب کنید.');
    await this.access.requireMember(userId, workspaceId);
    const category = oneOf(input.category, TICKET_CATEGORIES, 'دستهٔ درخواست را انتخاب کنید.');
    const subject = requiredText(input.subject, 2, 200, 'موضوع درخواست باید بین ۲ تا ۲۰۰ نویسه باشد.');
    const body = requiredText(input.body, 1, SUPPORT_MAX_BODY, 'توضیح درخواست را بنویسید.');
    const priority = text(input.priority) ? oneOf(input.priority, TICKET_PRIORITIES, 'اولویت درخواست معتبر نیست.') : 'normal';
    const attachments = decodeAttachments(input.attachments);

    const ticketId = await this.dataSource.transaction(async (tx) => {
      const inserted = await tx.query(
        `INSERT INTO support_tickets (workspace_id, created_by, category, subject, priority, status)
         VALUES ($1, $2, $3, $4, $5, 'open')
         RETURNING id`,
        [workspaceId, userId, category, subject, priority]
      );
      const id = inserted[0].id as string;
      const message = await tx.query(
        `INSERT INTO support_messages (ticket_id, author_user_id, author_role, body)
         VALUES ($1, $2, 'teacher', $3) RETURNING id`,
        [id, userId, body]
      );
      await this.insertAttachments(tx, id, message[0].id, userId, attachments);
      await this.event(tx, id, 'created', userId, '', '', 'open', 'public', { category, priority });
      await this.audit.record(
        {
          workspaceId,
          actorUserId: userId,
          action: 'support.ticket.created',
          entity: 'support_ticket',
          entityId: id,
          metadata: { category, priority, attachments: attachments.length },
          ip: meta.ip || ''
        },
        tx
      );
      await this.notifications.fanOut(
        {
          audience: 'admins',
          kind: 'support_status',
          title: 'درخواست پشتیبانی جدید',
          body: subject,
          link: 'admin:support:' + id,
          dedupeKey: 'support-new:' + id,
          metadata: { ticketId: id }
        },
        tx
      );
      return id;
    });
    return this.detail(userId, ticketId);
  }

  async reply(userId: string, id: string, input: ReplyInput, meta: Meta = {}) {
    const body = requiredText(input.body, 1, SUPPORT_MAX_BODY, 'متن پیام را بنویسید.');
    const attachments = decodeAttachments(input.attachments);

    await this.dataSource.transaction(async (tx) => {
      const locked = await tx.query(
        `SELECT * FROM support_tickets WHERE id = $1 AND created_by = $2 FOR UPDATE`,
        [id, userId]
      );
      const ticket = Array.isArray(locked) ? locked[0] : null;
      if (!ticket) throw errors.notFound('درخواست پشتیبانی پیدا نشد.');

      const from = ticket.status as string;
      // A reply to a finished ticket reopens it; a reply to «در انتظار معلم»
      // moves it back to «در حال بررسی». Any other status is unchanged.
      const to = from === 'resolved' || from === 'closed' ? 'open' : from === 'waiting_teacher' ? 'in_progress' : from;
      const message = await tx.query(
        `INSERT INTO support_messages (ticket_id, author_user_id, author_role, body)
         VALUES ($1, $2, 'teacher', $3) RETURNING id`,
        [id, userId, body]
      );
      await this.insertAttachments(tx, id, message[0].id, userId, attachments);
      await tx.query(
        `UPDATE support_tickets
            SET status = $2, last_message_at = now(), last_activity_at = now(),
                teacher_unread = false, closed_at = NULL, updated_at = now()
          WHERE id = $1`,
        [id, to]
      );
      await this.event(tx, id, to === from ? 'teacher_reply' : 'teacher_reopened', userId, '', from, to, 'public', {
        messageId: message[0].id
      });
      await this.audit.record(
        {
          workspaceId: ticket.workspace_id,
          actorUserId: userId,
          action: 'support.ticket.teacher_reply',
          entity: 'support_ticket',
          entityId: id,
          metadata: { fromStatus: from, toStatus: to, attachments: attachments.length },
          ip: meta.ip || ''
        },
        tx
      );
      const notification = {
        kind: 'support_status' as const,
        title: 'پاسخ جدید معلم در درخواست پشتیبانی',
        body: ticket.subject as string,
        link: 'admin:support:' + id,
        dedupeKey: 'support-teacher-reply:' + message[0].id,
        metadata: { ticketId: id }
      };
      if (ticket.assigned_to) {
        await this.notifications.notify({ ...notification, userId: ticket.assigned_to }, tx);
      } else {
        await this.notifications.fanOut({ ...notification, audience: 'admins' }, tx);
      }
    });

    return this.detail(userId, id);
  }

  /** The ticket owner may read only a public message's attachment. */
  async attachment(userId: string, id: string, attachmentId: string) {
    const rows = await this.dataSource.query(
      `SELECT a.mime, a.filename, a.data
         FROM support_attachments a
         JOIN support_messages m ON m.id = a.message_id
         JOIN support_tickets t ON t.id = a.ticket_id
        WHERE a.id = $1 AND a.ticket_id = $2 AND t.created_by = $3 AND m.internal = false`,
      [attachmentId, id, userId]
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) throw errors.notFound('پیوست پیدا نشد.');
    return { mime: row.mime, filename: row.filename, data: row.data as Buffer };
  }

  private async teacherDetail(ticket: any) {
    const messages = await this.dataSource.query(
      `SELECT m.id, m.author_user_id, m.author_role, m.body, m.created_at, u.name AS author_name
         FROM support_messages m
         LEFT JOIN users u ON u.id = m.author_user_id
        WHERE m.ticket_id = $1 AND m.internal = false
        ORDER BY m.created_at ASC`,
      [ticket.id]
    );
    const attachments = await this.attachmentsByMessage(ticket.id);
    const events = await this.dataSource.query(
      `SELECT id, action, reason, from_status, to_status, created_at
         FROM support_events
        WHERE ticket_id = $1 AND visibility = 'public'
        ORDER BY created_at ASC`,
      [ticket.id]
    );
    return {
      ...shapeTicket(ticket),
      messages: (messages || []).map((row: any) => ({
        id: row.id,
        authorRole: row.author_role,
        authorName: row.author_role === 'admin' ? 'تیم پشتیبانی' : row.author_name || '',
        body: row.body,
        internal: false,
        createdAt: iso(row.created_at),
        attachments: attachments[row.id] || []
      })),
      timeline: (events || []).map((row: any) => ({
        id: row.id,
        action: row.action,
        reason: row.reason || '',
        fromStatus: row.from_status || '',
        toStatus: row.to_status || '',
        createdAt: iso(row.created_at)
      }))
    };
  }

  private async attachmentsByMessage(ticketId: string): Promise<Record<string, any[]>> {
    const rows = await this.dataSource.query(
      `SELECT id, message_id, filename, mime, size_bytes
         FROM support_attachments
        WHERE ticket_id = $1
        ORDER BY created_at ASC`,
      [ticketId]
    );
    const grouped: Record<string, any[]> = {};
    (rows || []).forEach((row: any) => {
      const list = grouped[row.message_id] || (grouped[row.message_id] = []);
      list.push({ id: row.id, filename: row.filename, mime: row.mime, size: Number(row.size_bytes) || 0 });
    });
    return grouped;
  }

  private async insertAttachments(
    tx: EntityManager,
    ticketId: string,
    messageId: string,
    userId: string,
    attachments: DecodedAttachment[]
  ) {
    for (const attachment of attachments) {
      await tx.query(
        `INSERT INTO support_attachments (ticket_id, message_id, uploaded_by, filename, mime, size_bytes, data)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ticketId, messageId, userId, attachment.filename, attachment.mime, attachment.size, attachment.data]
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
