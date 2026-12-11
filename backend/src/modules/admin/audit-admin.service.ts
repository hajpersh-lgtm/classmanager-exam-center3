import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';
import { PageResult, pageResult, parsePagination } from '../../common/pagination';

/**
 * Platform-wide audit explorer.
 *
 * Reads the existing `audit_events` table (written by `AuditService`) and never
 * writes to it. Three rules shape every response:
 *
 *  1. `audit_events` is append-only, so this service has no update or delete
 *     path at all.
 *  2. Metadata is untrusted: it can carry a reason, a scope or a count, but a
 *     caller that accidentally stored a token or a national code must not leak
 *     it back through the panel. Every value passes `redactMetadata` first.
 *  3. Sorting and paging go through the shared allowlist, so a query string can
 *     never reach SQL unchecked.
 */

export const AUDIT_CATEGORIES = ['authentication', 'account', 'content', 'settings', 'other'] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export const AUDIT_CATEGORY_LABELS: Record<AuditCategory, string> = {
  authentication: 'احراز هویت',
  account: 'مدیریت حساب',
  content: 'مدیریت محتوا',
  settings: 'تنظیمات سامانه',
  other: 'سایر رویدادها'
};

/**
 * Prefix → category. Order matters: the first matching prefix wins, so the
 * narrower authentication and account prefixes are checked before the broader
 * content and settings ones. The same table builds the SQL CASE expression, so
 * the list filter and the label on a row can never disagree.
 */
const CATEGORY_PREFIXES: Array<{ category: AuditCategory; prefix: string }> = [
  { category: 'authentication', prefix: 'auth.' },
  { category: 'authentication', prefix: 'admin.reauth.' },
  { category: 'account', prefix: 'admin.teacher.' },
  { category: 'account', prefix: 'admin.student.' },
  { category: 'account', prefix: 'admin.user.' },
  { category: 'account', prefix: 'admin.account.' },
  { category: 'account', prefix: 'admin.bootstrap' },
  { category: 'account', prefix: 'admin.class.' },
  { category: 'account', prefix: 'teacher.' },
  { category: 'account', prefix: 'student.' },
  { category: 'account', prefix: 'membership.' },
  { category: 'account', prefix: 'enrollment.' },
  { category: 'content', prefix: 'admin.report' },
  { category: 'content', prefix: 'admin.exam' },
  { category: 'content', prefix: 'admin.game' },
  { category: 'content', prefix: 'admin.question' },
  { category: 'content', prefix: 'report.' },
  { category: 'content', prefix: 'content.' },
  { category: 'content', prefix: 'creator.' },
  { category: 'content', prefix: 'question.' },
  { category: 'content', prefix: 'exam.' },
  { category: 'content', prefix: 'game.' },
  { category: 'content', prefix: 'shared.' },
  { category: 'settings', prefix: 'admin.settings' },
  { category: 'settings', prefix: 'admin.taxonomy' },
  { category: 'settings', prefix: 'admin.workspace' },
  { category: 'settings', prefix: 'admin.ai' },
  { category: 'settings', prefix: 'admin.backup' },
  { category: 'settings', prefix: 'settings.' },
  { category: 'settings', prefix: 'taxonomy.' },
  { category: 'settings', prefix: 'workspace.' }
];

export function categoryOf(action: string): AuditCategory {
  const value = String(action || '');
  for (const entry of CATEGORY_PREFIXES) {
    if (value.startsWith(entry.prefix)) return entry.category;
  }
  return 'other';
}

/** The same mapping as SQL, built only from the static table above. */
function categorySql(column = 'e.action'): string {
  const cases = CATEGORY_PREFIXES.map(
    (entry) => `WHEN ${column} LIKE '${entry.prefix.replace(/'/g, "''")}%' THEN '${entry.category}'`
  ).join(' ');
  return `CASE ${cases} ELSE 'other' END`;
}

// ------------------------------------------------------------------ redaction

/**
 * A metadata key that may hold a credential or an identity value. Over-redacting
 * an innocent key is acceptable; leaking a secret is not.
 */
const SENSITIVE_KEY =
  /(password|passwd|passphrase|token|secret|hash|authorization|cookie|credential|national|pin|otp|refresh|access|private|api[_-]?key)/i;

const NATIONAL_CODE = /(?<!\d)(\d{10})(?!\d)/g;
const LONG_HEX = /\b[0-9a-f]{32,}\b/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g;
const LONG_BLOB = /\b[A-Za-z0-9+/_-]{80,}={0,2}\b/g;

function maskNationalCode(value: string): string {
  return '\u2022\u2022\u2022\u2022\u2022\u2022' + value.slice(-4);
}

function redactText(value: string): string {
  return value
    .replace(JWT, '[redacted]')
    .replace(LONG_HEX, '[redacted]')
    .replace(LONG_BLOB, '[redacted]')
    .replace(NATIONAL_CODE, (match) => maskNationalCode(match));
}

/**
 * Returns a copy of the metadata that is safe to render: sensitive keys become
 * `[redacted]`, and any value that still looks like a national code, a token
 * hash, a JWT or a long blob is masked. Depth and collection sizes are bounded
 * so a malformed row cannot stall the panel.
 */
export function redactMetadata(input: unknown, depth = 0): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || depth > 4) return {};
  const source = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source).slice(0, 60)) {
    if (SENSITIVE_KEY.test(key)) {
      out[key] = '[redacted]';
      continue;
    }
    out[key] = redactValue(source[key], depth + 1);
  }
  return out;
}

function redactValue(value: unknown, depth: number): unknown {
  if (value == null) return value;
  if (typeof value === 'string') return redactText(value.slice(0, 2000));
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const text = String(Math.trunc(value));
    return /^\d{10}$/.test(text) ? maskNationalCode(text) : value;
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactValue(item, depth + 1));
  if (typeof value === 'object' && depth <= 4) return redactMetadata(value, depth + 1);
  return null;
}

// ---------------------------------------------------------------------- query

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A date bound; a date-only value covers that whole UTC day. */
function boundary(value: unknown, endOfDay: boolean): string | null {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const date = new Date(dateOnly ? raw + (endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z') : raw);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function shortText(value: unknown, limit: number): string {
  return String(value == null ? '' : value).trim().slice(0, limit);
}

function reasonOf(metadata: Record<string, unknown> | null | undefined): string {
  const reason = metadata && typeof metadata.reason === 'string' ? metadata.reason : '';
  return redactText(reason.trim().slice(0, 500));
}

function mapRow(row: any, includeMetadata: boolean) {
  const action = row.action || '';
  const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  const actor = row.actor_user_id
    ? { kind: 'user', id: row.actor_user_id, name: row.actor_user_name || '', email: row.actor_user_email || '' }
    : row.actor_student_id
      ? { kind: 'student', id: row.actor_student_id, name: row.actor_student_name || '' }
      : null;
  return {
    id: row.id,
    action,
    category: categoryOf(action),
    entity: row.entity || '',
    entityId: row.entity_id || '',
    workspaceId: row.workspace_id || null,
    actor,
    reason: reasonOf(metadata),
    ip: row.ip || '',
    createdAt: row.created_at,
    ...(includeMetadata ? { metadata: redactMetadata(metadata) } : {})
  };
}

@Injectable()
export class AuditAdminService {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * The filtered, paginated audit list. Filters: category, exact action, exact
   * entity, entity id, actor id, a free-text search over action/target/actor
   * and a UTC date range. Ordering is `created_at` with the row id as a stable
   * tie-break, so pages never repeat or skip a row.
   */
  async list(query: Record<string, string>): Promise<PageResult<any>> {
    const parsed = parsePagination(query, {
      sortable: { createdAt: 'e.created_at' },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC',
      defaultPageSize: 25,
      maxPageSize: 100
    });

    const where: string[] = [];
    const params: unknown[] = [];

    const category = shortText(query?.category, 20);
    if ((AUDIT_CATEGORIES as readonly string[]).includes(category)) {
      params.push(category);
      where.push(`(${categorySql()}) = $${params.length}`);
    }
    const action = shortText(query?.action, 80);
    if (action) {
      params.push(action);
      where.push(`e.action = $${params.length}`);
    }
    const entity = shortText(query?.entity, 60);
    if (entity) {
      params.push(entity);
      where.push(`e.entity = $${params.length}`);
    }
    const entityId = shortText(query?.entityId, 64);
    if (entityId) {
      params.push(entityId);
      where.push(`e.entity_id = $${params.length}`);
    }
    const actorUserId = shortText(query?.actorUserId, 36);
    if (UUID.test(actorUserId)) {
      params.push(actorUserId);
      where.push(`e.actor_user_id = $${params.length}`);
    }
    const search = shortText(query?.q, 120).toLowerCase();
    if (search) {
      params.push(`%${search}%`);
      const at = `$${params.length}`;
      where.push(
        `(lower(e.action) LIKE ${at} OR lower(e.entity) LIKE ${at} OR lower(e.entity_id) LIKE ${at}` +
          ` OR lower(coalesce(u.name, '')) LIKE ${at} OR lower(coalesce(u.email, '')) LIKE ${at}` +
          ` OR lower(coalesce(s.full_name, '')) LIKE ${at})`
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
      where.push(`e.created_at <= $${params.length}`);
    }

    const fromClause = `FROM audit_events e
      LEFT JOIN users u ON u.id = e.actor_user_id
      LEFT JOIN students s ON s.id = e.actor_student_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;

    const counted = await this.dataSource.query(`SELECT count(*)::int AS n ${fromClause}`, params);
    const rows = await this.dataSource.query(
      `SELECT e.id, e.workspace_id, e.action, e.entity, e.entity_id, e.ip, e.metadata, e.created_at,
              u.id AS actor_user_id, u.name AS actor_user_name, u.email AS actor_user_email,
              s.id AS actor_student_id, s.full_name AS actor_student_name
       ${fromClause}
       ORDER BY ${parsed.column} ${parsed.order}, e.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, parsed.take, parsed.skip]
    );
    return pageResult((rows || []).map((row: any) => mapRow(row, false)), Number(counted?.[0]?.n || 0), parsed);
  }

  /** One event with its full (redacted) metadata, or 404. */
  async detail(id: string) {
    const rows = await this.dataSource.query(
      `SELECT e.id, e.workspace_id, e.action, e.entity, e.entity_id, e.ip, e.metadata, e.created_at,
              u.id AS actor_user_id, u.name AS actor_user_name, u.email AS actor_user_email,
              s.id AS actor_student_id, s.full_name AS actor_student_name
         FROM audit_events e
         LEFT JOIN users u ON u.id = e.actor_user_id
         LEFT JOIN students s ON s.id = e.actor_student_id
        WHERE e.id = $1
        LIMIT 1`,
      [id]
    );
    if (!Array.isArray(rows) || rows.length === 0) throw errors.notFound('رویداد حسابرسی پیدا نشد.');
    return mapRow(rows[0], true);
  }

  /**
   * The real filter values for the panel: the actions and entity types that
   * actually occur, with live counts. Bounded, so a large table cannot turn
   * this into a full scan of every distinct value.
   */
  async facets() {
    const actions = await this.dataSource.query(
      `SELECT action, count(*)::int AS n
         FROM audit_events
        WHERE action <> ''
        GROUP BY action
        ORDER BY n DESC, action ASC
        LIMIT 100`
    );
    const entities = await this.dataSource.query(
      `SELECT entity, count(*)::int AS n
         FROM audit_events
        WHERE entity <> ''
        GROUP BY entity
        ORDER BY n DESC, entity ASC
        LIMIT 60`
    );
    return {
      categories: AUDIT_CATEGORIES.map((value) => ({ value, label: AUDIT_CATEGORY_LABELS[value] })),
      actions: (actions || []).map((row: any) => ({
        value: row.action,
        count: Number(row.n || 0),
        category: categoryOf(row.action)
      })),
      entities: (entities || []).map((row: any) => ({ value: row.entity, count: Number(row.n || 0) }))
    };
  }
}
