import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { Notification } from '../../database/entities';
import { errors } from '../../common/errors';
import { pageResult, parsePagination } from '../../common/pagination';

export type NotificationKind = 'support_reply' | 'support_status' | 'account_security' | 'announcement';

export interface NotifyInput {
  userId: string;
  kind: NotificationKind;
  title: string;
  body?: string;
  link?: string;
  metadata?: Record<string, unknown>;
  /** When set, a second insert for the same (user, key) is a database no-op. */
  dedupeKey?: string;
}

export interface FanOutInput {
  audience: 'teachers' | 'admins';
  kind: NotificationKind;
  title: string;
  body?: string;
  link?: string;
  metadata?: Record<string, unknown>;
  dedupeKey?: string;
}

/**
 * The per-user in-app inbox.
 *
 * Every insert is idempotent through the partial unique index on
 * (user_id, dedupe_key): replaying the same event — a retried admin action, a
 * duplicated announcement fan-out — adds nothing. A fan-out is one SQL
 * statement over the recipient scope, so a platform-wide announcement never
 * turns into one round trip per teacher.
 */
@Injectable()
export class NotificationsService {
  constructor(
    @InjectRepository(Notification) private readonly rows: Repository<Notification>,
    private readonly dataSource: DataSource
  ) {}

  async notify(input: NotifyInput, manager?: EntityManager): Promise<boolean> {
    const runner = manager || this.dataSource;
    const inserted = await runner.query(
      `INSERT INTO notifications (user_id, kind, title, body, link, metadata, dedupe_key)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        input.userId,
        input.kind,
        input.title.slice(0, 200),
        input.body || '',
        input.link || '',
        JSON.stringify(input.metadata || {}),
        input.dedupeKey || null
      ]
    );
    return Array.isArray(inserted) && inserted.length > 0;
  }

  /** One statement per recipient scope; returns how many rows were added. */
  async fanOut(input: FanOutInput, manager?: EntityManager): Promise<number> {
    const runner = manager || this.dataSource;
    const inserted = await runner.query(
      `INSERT INTO notifications (user_id, kind, title, body, link, metadata, dedupe_key)
       SELECT u.id, $1, $2, $3, $4, $5::jsonb, $6
         FROM users u
        WHERE u.status = 'active' AND u.is_platform_admin = $7
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        input.kind,
        input.title.slice(0, 200),
        input.body || '',
        input.link || '',
        JSON.stringify(input.metadata || {}),
        input.dedupeKey || null,
        input.audience === 'admins'
      ]
    );
    return Array.isArray(inserted) ? inserted.length : 0;
  }

  async list(userId: string, query: Record<string, string>) {
    const parsed = parsePagination(query, {
      sortable: { createdAt: 'created_at' },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      defaultPageSize: 20
    });
    const unreadOnly = String(query?.unread || '') === '1' || String(query?.unread || '') === 'true';
    const where = unreadOnly ? 'user_id = $1 AND read_at IS NULL' : 'user_id = $1';
    const counted = await this.rows.query(`SELECT count(*)::int AS n FROM notifications WHERE ${where}`, [userId]);
    const total = Number(counted && counted[0] && counted[0].n) || 0;
    const items = await this.rows.query(
      `SELECT id, kind, title, body, link, metadata, read_at, created_at
         FROM notifications
        WHERE ${where}
        ORDER BY created_at DESC
        LIMIT $2 OFFSET $3`,
      [userId, parsed.take, parsed.skip]
    );
    const unreadCount = await this.unreadCount(userId);
    return {
      ...pageResult((items || []).map((row: any) => this.shape(row)), total, parsed),
      unreadCount
    };
  }

  async unreadCount(userId: string): Promise<number> {
    const rows = await this.rows.query(
      `SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`,
      [userId]
    );
    return Number(rows && rows[0] && rows[0].n) || 0;
  }

  async markRead(userId: string, id: string) {
    const updated = await this.rows.query(
      `UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, userId]
    );
    if (!Array.isArray(updated) || !updated.length) throw errors.notFound('اعلان پیدا نشد.');
    return { ok: true, unreadCount: await this.unreadCount(userId) };
  }

  async markAllRead(userId: string) {
    await this.rows.query(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, [userId]);
    return { ok: true, unreadCount: 0 };
  }

  private shape(row: any) {
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      body: row.body || '',
      link: row.link || '',
      metadata: row.metadata || {},
      read: row.read_at != null,
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
    };
  }
}
