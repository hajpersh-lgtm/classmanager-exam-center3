import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';
import { pageResult, parsePagination } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PlatformAdminService } from './admin.service';
import { PERMISSIONS } from './permissions';

export const ANNOUNCEMENT_AUDIENCES = ['teachers', 'admins'] as const;

export interface PublishAnnouncementInput {
  title?: unknown;
  body?: unknown;
  audience?: unknown;
  reason?: unknown;
}

function text(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Platform-wide announcements.
 *
 * Publishing writes the announcement and its per-recipient notifications in one
 * transaction. The fan-out is scoped in SQL (`teachers` = every active
 * non-admin account, `admins` = every active platform admin), and the dedupe
 * key makes a retried publish add nothing twice.
 */
@Injectable()
export class AnnouncementsAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly admin: PlatformAdminService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService
  ) {}

  async publish(actorId: string, input: PublishAnnouncementInput, meta: { ip?: string } = {}) {
    await this.admin.requirePermission(actorId, PERMISSIONS.ANNOUNCEMENTS_MANAGE);
    const title = text(input.title);
    if (title.length < 3 || title.length > 200) {
      throw errors.validation('عنوان اطلاعیه باید بین ۳ تا ۲۰۰ نویسه باشد.');
    }
    const body = text(input.body);
    if (!body || body.length > 5000) throw errors.validation('متن اطلاعیه را بنویسید.');
    const audience = text(input.audience) || 'teachers';
    if (ANNOUNCEMENT_AUDIENCES.indexOf(audience as any) < 0) {
      throw errors.validation('مخاطبان اطلاعیه معتبر نیستند.');
    }
    const reason = text(input.reason).slice(0, 1000);
    if (reason.length < 3) throw errors.validation('ثبت دلیل انتشار اطلاعیه الزامی است.');

    const result = await this.dataSource.transaction(async (tx) => {
      const inserted = await tx.query(
        `INSERT INTO announcements (title, body, audience, created_by)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [title, body, audience, actorId]
      );
      const id = inserted[0].id as string;
      const recipientCount = await this.notifications.fanOut(
        {
          audience: audience as 'teachers' | 'admins',
          kind: 'announcement',
          title,
          body,
          link: '',
          dedupeKey: 'announcement:' + id,
          metadata: { announcementId: id }
        },
        tx
      );
      await tx.query(`UPDATE announcements SET recipient_count = $2 WHERE id = $1`, [id, recipientCount]);
      await this.audit.record(
        {
          actorUserId: actorId,
          action: 'admin.announcement.published',
          entity: 'announcement',
          entityId: id,
          metadata: { audience, recipientCount, reason },
          ip: meta.ip || ''
        },
        tx
      );
      return { id, recipientCount };
    });

    return {
      id: result.id,
      title,
      body,
      audience,
      recipientCount: result.recipientCount,
      createdAt: new Date().toISOString()
    };
  }

  async list(actorId: string, query: Record<string, string>) {
    await this.admin.requirePermission(actorId, PERMISSIONS.ANNOUNCEMENTS_MANAGE);
    const parsed = parsePagination(query, {
      sortable: { createdAt: 'created_at' },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      defaultPageSize: 20
    });
    const counted = await this.dataSource.query(`SELECT count(*)::int AS n FROM announcements`);
    const total = Number(counted && counted[0] && counted[0].n) || 0;
    const rows = await this.dataSource.query(
      `SELECT a.*, u.name AS author_name
         FROM announcements a
         LEFT JOIN users u ON u.id = a.created_by
        ORDER BY a.created_at DESC
        LIMIT $1 OFFSET $2`,
      [parsed.take, parsed.skip]
    );
    return pageResult(
      (rows || []).map((row: any) => ({
        id: row.id,
        title: row.title,
        body: row.body,
        audience: row.audience,
        authorName: row.author_name || '',
        recipientCount: Number(row.recipient_count) || 0,
        createdAt: iso(row.created_at)
      })),
      total,
      parsed
    );
  }
}
