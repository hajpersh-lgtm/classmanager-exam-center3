import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PageResult, pageResult, parsePagination } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';

/**
 * Authentication event log (`auth_events`).
 *
 * Every sign-in attempt, sign-out, session expiry and security-driven session
 * revocation lands here as one row. The log is a *security* record, so two
 * rules govern the whole service:
 *
 *  1. Nothing secret is ever written. A password, a token, a recovery code and
 *     a national code have no column, and `metadata` only accepts primitive
 *     values this service truncates itself.
 *  2. Writing never breaks the operation it describes. `record()` swallows a
 *     database failure and logs it, so a full disk can never turn a valid
 *     sign-in into an error — and can never reveal anything through timing or
 *     an error code either.
 *
 * Retention is a separate, bounded job (`AuthEventRetention`); this service
 * exposes the purge it runs so the behaviour is testable in isolation.
 */

export const AUTH_EVENT_TYPES = [
  'login.success',
  'login.failed',
  'logout',
  'session.expired',
  'session.revoked'
] as const;
export type AuthEventType = (typeof AUTH_EVENT_TYPES)[number];

export const AUTH_EVENT_OUTCOMES = ['success', 'failure'] as const;
export type AuthEventOutcome = (typeof AUTH_EVENT_OUTCOMES)[number];

/** A refused-attempt count per address that the panel flags as suspicious. */
export const SUSPICIOUS_FAILURE_THRESHOLD = 3;
/** Rows deleted per statement, so a purge never locks the table for long. */
export const PURGE_BATCH_SIZE = 2000;
/** Hard cap on batches per run: at most 100k rows per cleanup tick. */
export const PURGE_MAX_BATCHES = 50;

export interface AuthEventInput {
  userId?: string | null;
  studentId?: string | null;
  eventType: AuthEventType;
  outcome?: AuthEventOutcome;
  /** Internal failure code (`invalid_credentials`, `rate_limited`, …). */
  reason?: string;
  ip?: string;
  userAgent?: string;
  /** Non-sensitive extras only (method, count). */
  metadata?: Record<string, unknown>;
}

export interface PurgeOutcome {
  deleted: number;
  failed: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * TypeORM answers `DELETE … RETURNING` with `[rows, affectedCount]` while a
 * SELECT answers with the rows themselves. Normalising here keeps the purge
 * counting real deletions instead of the shape of the driver's reply.
 */
function returnedRows(result: unknown): any[] {
  if (!Array.isArray(result)) return [];
  return Array.isArray(result[0]) ? (result[0] as any[]) : (result as any[]);
}

function text(value: unknown, limit: number): string {
  const raw = value == null ? '' : String(value);
  return raw.length > limit ? raw.slice(0, limit) : raw;
}

/**
 * Keeps `metadata` to short primitive values. A caller that accidentally passes
 * a request body (or a token) cannot smuggle a secret into the log.
 */
function safeMetadata(input: Record<string, unknown> | undefined): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!input) return out;
  for (const key of Object.keys(input).slice(0, 12)) {
    const value = input[key];
    if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string') out[key] = text(value, 120);
  }
  return out;
}

/**
 * A date bound from the query string. A date-only value covers that whole UTC
 * day, so `to=2026-12-11` includes events recorded on the 11th.
 */
function boundary(value: unknown, endOfDay: boolean): string | null {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const date = new Date(dateOnly ? raw + (endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z') : raw);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function mapOwnRow(row: any) {
  return {
    id: row.id,
    eventType: row.event_type,
    outcome: row.outcome,
    reason: row.reason || '',
    ip: row.ip || '',
    userAgent: row.user_agent || '',
    createdAt: row.created_at
  };
}

function mapAdminRow(row: any) {
  return {
    id: row.id,
    eventType: row.event_type,
    outcome: row.outcome,
    reason: row.reason || '',
    ip: row.ip || '',
    userAgent: row.user_agent || '',
    metadata: row.metadata || {},
    createdAt: row.created_at,
    user: row.user_id ? { id: row.user_id, name: row.user_name || '', email: row.user_email || '' } : null,
    student: row.student_id ? { id: row.student_id, fullName: row.student_name || '' } : null
  };
}

@Injectable()
export class AuthEventsService {
  private readonly logger = new Logger(AuthEventsService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService
  ) {}

  /** Writes one event. Never throws: the sign-in it describes must succeed. */
  async record(input: AuthEventInput): Promise<void> {
    const eventType = (AUTH_EVENT_TYPES as readonly string[]).includes(input.eventType)
      ? input.eventType
      : 'login.failed';
    try {
      await this.dataSource.query(
        `INSERT INTO auth_events (user_id, student_id, event_type, outcome, reason, ip, user_agent, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [
          input.userId || null,
          input.studentId || null,
          eventType,
          input.outcome === 'failure' ? 'failure' : 'success',
          text(input.reason, 60),
          text(input.ip, 64),
          text(input.userAgent, 400),
          JSON.stringify(safeMetadata(input.metadata))
        ]
      );
    } catch (error) {
      this.logger.warn(`Authentication event was not recorded: ${(error as Error).message}`);
    }
  }

  /**
   * The signed-in account's own history. The identity always comes from the
   * session (never a query parameter), so a caller can only ever read rows that
   * carry their own id.
   */
  async forUser(
    principal: { userId?: string; studentId?: string },
    query: { page?: unknown; pageSize?: unknown }
  ): Promise<PageResult<any>> {
    const parsed = parsePagination(query, {
      sortable: { createdAt: 'created_at' },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      defaultPageSize: 20,
      maxPageSize: 50
    });
    // The column is chosen from a fixed pair, never from caller input.
    const column = principal.userId ? 'user_id' : 'student_id';
    const value = principal.userId || principal.studentId || '';
    if (!value) return pageResult([], 0, parsed);

    const rows = await this.dataSource.query(
      `SELECT id, event_type, outcome, reason, ip, user_agent, created_at
         FROM auth_events
        WHERE ${column} = $1
        ORDER BY created_at DESC, id DESC
        LIMIT $2 OFFSET $3`,
      [value, parsed.take, parsed.skip]
    );
    const counted = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM auth_events WHERE ${column} = $1`,
      [value]
    );
    return pageResult((rows || []).map(mapOwnRow), Number(counted?.[0]?.n || 0), parsed);
  }

  /**
   * The platform-wide log for the super-admin panel, with the filters the
   * review workflow needs: event type, outcome, account, a free-text account
   * search and a UTC date range. Sorting and paging use the shared admin
   * contract, so `sort=` can never reach SQL unchecked.
   */
  async adminList(query: Record<string, string>): Promise<PageResult<any>> {
    const parsed = parsePagination(query, {
      sortable: { createdAt: 'e.created_at', type: 'e.event_type', outcome: 'e.outcome' },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      defaultPageSize: 25,
      maxPageSize: 100
    });

    const where: string[] = [];
    const params: unknown[] = [];
    const type = String(query?.type || '').trim();
    if ((AUTH_EVENT_TYPES as readonly string[]).includes(type)) {
      params.push(type);
      where.push(`e.event_type = $${params.length}`);
    }
    const outcome = String(query?.outcome || '').trim();
    if ((AUTH_EVENT_OUTCOMES as readonly string[]).includes(outcome)) {
      params.push(outcome);
      where.push(`e.outcome = $${params.length}`);
    }
    const userId = String(query?.userId || '').trim();
    if (UUID.test(userId)) {
      params.push(userId);
      where.push(`e.user_id = $${params.length}`);
    }
    const search = String(query?.q || '').trim().toLowerCase();
    if (search) {
      params.push(`%${search}%`);
      where.push(
        `(lower(u.email) LIKE $${params.length} OR lower(u.name) LIKE $${params.length} OR lower(s.full_name) LIKE $${params.length})`
      );
    }
    const from = boundary(query?.from, false);
    if (from) {
      params.push(from);
      where.push(`e.created_at >= $${params.length}`);
    }
    const to = boundary(query?.to, true);
    if (to) {
      params.push(to);
      where.push(`e.created_at < $${params.length}`);
    }

    const fromClause = `FROM auth_events e
      LEFT JOIN users u ON u.id = e.user_id
      LEFT JOIN students s ON s.id = e.student_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;

    const counted = await this.dataSource.query(`SELECT count(*)::int AS n ${fromClause}`, params);
    const rows = await this.dataSource.query(
      `SELECT e.id, e.event_type, e.outcome, e.reason, e.ip, e.user_agent, e.metadata, e.created_at,
              u.id AS user_id, u.name AS user_name, u.email AS user_email,
              s.id AS student_id, s.full_name AS student_name
       ${fromClause}
       ORDER BY ${parsed.column} ${parsed.order}, e.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, parsed.take, parsed.skip]
    );
    return pageResult((rows || []).map(mapAdminRow), Number(counted?.[0]?.n || 0), parsed);
  }

  /**
   * The last 24 hours at a glance: how many attempts failed, why, and which
   * addresses produced enough failures to deserve a look. All of it is a live
   * aggregate over the stored rows — nothing is estimated.
   */
  async summary() {
    const totals = await this.dataSource.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE outcome = 'failure')::int AS failures,
              count(*) FILTER (WHERE outcome = 'success')::int AS successes
         FROM auth_events
        WHERE created_at >= now() - interval '24 hours'`
    );
    const reasons = await this.dataSource.query(
      `SELECT reason, count(*)::int AS n
         FROM auth_events
        WHERE outcome = 'failure' AND created_at >= now() - interval '24 hours'
        GROUP BY reason
        ORDER BY n DESC
        LIMIT 10`
    );
    const suspicious = await this.dataSource.query(
      `SELECT ip, count(*)::int AS failures, max(created_at) AS last_seen_at
         FROM auth_events
        WHERE outcome = 'failure'
          AND created_at >= now() - interval '24 hours'
          AND ip <> ''
        GROUP BY ip
       HAVING count(*) >= $1
        ORDER BY failures DESC
        LIMIT 10`,
      [SUSPICIOUS_FAILURE_THRESHOLD]
    );
    const row = totals?.[0] || {};
    return {
      window: '24h',
      generatedAt: new Date().toISOString(),
      total: Number(row.total || 0),
      successes: Number(row.successes || 0),
      failures: Number(row.failures || 0),
      failedByReason: (reasons || []).map((item: any) => ({ reason: item.reason || '', count: Number(item.n || 0) })),
      suspiciousIps: (suspicious || []).map((item: any) => ({
        ip: item.ip,
        failures: Number(item.failures || 0),
        lastSeenAt: item.last_seen_at
      }))
    };
  }

  /**
   * Deletes events older than the retention window, in bounded batches, and
   * records one audit row when it actually removed something. Only
   * `auth_events` is ever touched: `audit_events` and every other historical
   * table stay exactly as they are.
   */
  async purgeExpired(now: Date, retentionDays: number): Promise<PurgeOutcome> {
    const days = Number.isFinite(retentionDays) && retentionDays >= 1 ? Math.trunc(retentionDays) : 90;
    const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    let deleted = 0;
    try {
      for (let batch = 0; batch < PURGE_MAX_BATCHES; batch += 1) {
        const rows = await this.dataSource.query(
          `DELETE FROM auth_events
            WHERE id IN (
              SELECT id FROM auth_events
               WHERE created_at < $1
               ORDER BY created_at
               LIMIT $2
            )
          RETURNING id`,
          [cutoff, PURGE_BATCH_SIZE]
        );
        const removed = returnedRows(rows).length;
        deleted += removed;
        if (removed < PURGE_BATCH_SIZE) break;
      }
    } catch (error) {
      this.logger.warn(`Auth event retention failed: ${(error as Error).message}`);
      return { deleted, failed: true };
    }
    if (deleted > 0) {
      // The purge itself is observable: one audit row per run that changed data.
      // Recording it must never turn a successful purge into a rejected job —
      // the caller runs on a timer with no catch, so a rejection here would
      // reach Node's unhandled-rejection handler and stop the API.
      try {
        await this.audit.record({
          action: 'auth.events.purged',
          entity: 'auth_event',
          entityId: '',
          metadata: { deleted, retentionDays: days }
        });
      } catch (error) {
        this.logger.warn(`Auth event purge audit failed: ${(error as Error).message}`);
      }
    }
    return { deleted, failed: false };
  }
}
