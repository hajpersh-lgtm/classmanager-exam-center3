import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { Game, GamePackage, GameVersion } from '../../database/entities';
import { errors } from '../../common/errors';
import { pageResult, parsePagination } from '../../common/pagination';
import { AuditService } from '../audit/audit.service';
import { GamePackagesService } from '../games/game-packages.service';
import { PlatformAdminService } from './admin.service';
import { PERMISSIONS } from './permissions';

interface Meta {
  ip?: string;
}

const STATUSES = ['draft', 'published', 'archived'];
const MODERATION = ['approved', 'rejected', 'suspended', 'revoked'];
const ACTIONS = ['approve', 'reject', 'suspend', 'reenable', 'revoke'];
/** Decisions that must say why. */
const DESTRUCTIVE = ['reject', 'suspend', 'revoke'];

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
 * Super-admin administration of the educational game directory.
 *
 * A moderation decision writes the administrative columns only. It never
 * touches a game's content, its frozen versions, its assignments (which carry
 * their own snapshot), an attempt, a score or a student record. A rejected,
 * suspended or revoked game leaves the public bank and the publisher cannot
 * re-publish or re-share it until an administrator approves/re-enables it.
 */
@Injectable()
export class GameAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly admin: PlatformAdminService,
    private readonly audit: AuditService,
    private readonly packages: GamePackagesService
  ) {}

  // ------------------------------------------------------------- directory

  async directory(userId: string, query: Record<string, string>) {
    await this.admin.requirePermission(userId, PERMISSIONS.CONTENT_MANAGE);
    const qb = this.dataSource.getRepository(Game).createQueryBuilder('g');

    const status = text(query?.status);
    if (STATUSES.includes(status)) qb.andWhere('g.status = :status', { status });
    const visibility = text(query?.visibility);
    if (['private', 'shared'].includes(visibility)) qb.andWhere('g.visibility = :visibility', { visibility });
    const format = text(query?.format);
    if (['native', 'html5'].includes(format)) qb.andWhere('g.format = :format', { format });
    const resultMode = text(query?.resultMode);
    if (['server_verified', 'self_reported', 'none'].includes(resultMode)) {
      qb.andWhere('g.resultMode = :resultMode', { resultMode });
    }
    const moderation = text(query?.moderation);
    // `blocked` is the group the directory's «مسدودشده» chip counts: every game
    // an administrator has taken out of the public bank.
    if (moderation === 'blocked') {
      qb.andWhere("g.moderation_status IN ('rejected', 'suspended', 'revoked')");
    } else if (moderation === 'none') qb.andWhere("COALESCE(g.moderationStatus, '') = ''");
    else if (MODERATION.includes(moderation)) qb.andWhere('g.moderationStatus = :moderation', { moderation });

    const search = text(query?.q).toLowerCase();
    if (search) {
      qb.andWhere(
        '(lower(g.title) LIKE :search OR lower(g.description) LIKE :search OR lower(g.subject) LIKE :search OR lower(g.topic) LIKE :search)',
        { search: `%${search}%` }
      );
    }
    for (const field of ['grade', 'subject', 'chapter', 'topic', 'gameType'] as const) {
      const value = text(query?.[field]);
      if (value) qb.andWhere(`g.${field} = :${field}`, { [field]: value });
    }
    const ownerUserId = text(query?.ownerUserId);
    if (ownerUserId) qb.andWhere('g.ownerUserId = :ownerUserId', { ownerUserId });

    const from = this.boundary(query?.from);
    if (from) qb.andWhere('g.createdAt >= :from', { from });
    const to = this.boundary(query?.to);
    if (to) qb.andWhere('g.createdAt <= :to', { to });

    const parsed = parsePagination(query, {
      sortable: {
        createdAt: 'g.createdAt',
        updatedAt: 'g.updatedAt',
        title: 'g.title',
        publishedAt: 'g.publishedAt',
        version: 'g.version'
      },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC'
    });
    const total = await qb.getCount();
    const rows = await qb.orderBy(parsed.column, parsed.order).skip(parsed.skip).take(parsed.take).getMany();
    const owners = await this.ownerInfo(rows.map((row) => row.ownerUserId).filter(Boolean) as string[]);
    const stats = await this.usageFor(rows.map((row) => row.id));
    const items = rows.map((row) =>
      Object.assign(this.listView(row), {
        owner: row.ownerUserId ? owners.get(row.ownerUserId) || null : null,
        usage: stats.get(row.id) || { assignments: 0, attempts: 0, completed: 0 }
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
    const row = await this.dataSource.getRepository(Game).findOne({ where: { id } });
    if (!row) throw errors.notFound('بازی پیدا نشد.');

    const owners = await this.ownerInfo(row.ownerUserId ? [row.ownerUserId] : []);
    const versions = await this.dataSource.getRepository(GameVersion).find({
      where: { gameId: id },
      order: { version: 'DESC' }
    });
    const pkg = row.packageId
      ? await this.dataSource.getRepository(GamePackage).findOne({ where: { id: row.packageId } })
      : null;
    const assignments = await this.dataSource.query(
      `SELECT id, title, status, game_version, class_ids, student_ids, start_at, end_at, created_at
         FROM game_assignments
        WHERE game_id = $1
        ORDER BY created_at DESC
        LIMIT 50`,
      [id]
    );
    const imports = await this.dataSource.query(
      `SELECT gi.id, gi.workspace_id, w.name AS workspace_name, gi.version_number, gi.created_at
         FROM game_imports gi
         JOIN workspaces w ON w.id = gi.workspace_id
        WHERE gi.game_id = $1
        ORDER BY gi.created_at DESC
        LIMIT 100`,
      [id]
    );
    const updateRows = await this.dataSource.query(
      `SELECT status, COUNT(*)::int AS count FROM game_updates WHERE game_id = $1 GROUP BY status`,
      [id]
    );
    const updates: Record<string, number> = { pending: 0, accepted: 0, declined: 0 };
    for (const item of updateRows) updates[item.status] = Number(item.count) || 0;
    const usage = (await this.usageFor([id])).get(id) || { assignments: 0, attempts: 0, completed: 0 };

    return Object.assign(this.listView(row), {
      description: row.description,
      instructions: row.instructions,
      owner: row.ownerUserId ? owners.get(row.ownerUserId) || null : null,
      package: pkg
        ? {
            id: pkg.id,
            originalName: pkg.originalName,
            kind: pkg.kind,
            entryPath: pkg.entryPath,
            sizeBytes: Number(pkg.sizeBytes) || 0,
            fileCount: pkg.fileCount,
            status: pkg.status,
            validation: pkg.validation || {}
          }
        : null,
      versions: versions.map((version) => ({
        id: version.id,
        version: version.version,
        title: version.title,
        status: version.status,
        format: version.format,
        resultMode: version.resultMode,
        designerName: version.designerName,
        publishedAt: iso(version.publishedAt),
        current: version.version === (Number(row.publishedVersion) || Number(row.version))
      })),
      assignments: assignments.map((item: any) => ({
        id: item.id,
        title: item.title,
        status: item.status,
        gameVersion: item.game_version,
        classCount: Array.isArray(item.class_ids) ? item.class_ids.length : 0,
        studentCount: Array.isArray(item.student_ids) ? item.student_ids.length : 0,
        startAt: iso(item.start_at),
        endAt: iso(item.end_at),
        createdAt: iso(item.created_at)
      })),
      recipients: imports.map((item: any) => ({
        id: item.id,
        workspaceId: item.workspace_id,
        workspaceName: item.workspace_name,
        versionNumber: item.version_number,
        importedAt: iso(item.created_at)
      })),
      updates,
      usage
    });
  }

  // ---------------------------------------------------------------- preview

  /**
   * A secure preview of the game as an administrator.
   *
   * For a native game the frozen content is returned directly. For an uploaded
   * HTML5 package the server issues the same short-lived capability token the
   * teacher preview uses, so the sandboxed iframe (with its opaque origin and
   * restrictive CSP) is the only way the files are served — no new execution
   * path is introduced.
   */
  async preview(userId: string, id: string) {
    await this.admin.requirePermission(userId, PERMISSIONS.CONTENT_MANAGE);
    const row = await this.dataSource.getRepository(Game).findOne({ where: { id } });
    if (!row) throw errors.notFound('بازی پیدا نشد.');

    if (row.format === 'html5') {
      if (!row.packageId) throw errors.validation('این بازی بستهٔ HTML5 ندارد.');
      const pkg = await this.dataSource.getRepository(GamePackage).findOne({ where: { id: row.packageId } });
      if (!pkg) throw errors.notFound('بستهٔ بازی پیدا نشد.');
      const issued = await this.packages.issueToken({ packageId: pkg.id, userId, minutes: 10 });
      return {
        format: 'html5',
        title: row.title,
        status: row.status,
        moderationStatus: row.moderationStatus || '',
        resultMode: row.resultMode,
        packageId: pkg.id,
        entryPath: pkg.entryPath,
        token: issued.token,
        nonce: issued.token,
        expiresAt: iso(issued.expiresAt),
        contentUrl: this.packages.contentUrl(issued.token, pkg.entryPath)
      };
    }

    return {
      format: 'native',
      title: row.title,
      status: row.status,
      moderationStatus: row.moderationStatus || '',
      resultMode: row.resultMode,
      gameType: row.gameType,
      instructions: row.instructions,
      settings: row.settings || {},
      content: row.content || { stages: [] }
    };
  }

  // ------------------------------------------------------------- moderation

  async moderate(userId: string, id: string, action: string, reason: unknown, meta: Meta = {}) {
    const outcome = await this.dataSource.transaction((tx) =>
      this.moderateInTransaction(tx, userId, id, action, reason)
    );

    await this.audit.record({
      workspaceId: outcome.workspaceId,
      actorUserId: userId,
      action: `admin.game.${action}`,
      entity: 'game',
      entityId: id,
      metadata: { reason: outcome.note, previousModeration: outcome.previous, moderationStatus: outcome.next },
      ip: meta.ip || ''
    });
    return this.detail(userId, id);
  }

  /**
   * The database half of a moderation decision, so the reports centre can
   * moderate a game and settle the report in one transaction.
   */
  async moderateInTransaction(
    tx: EntityManager,
    userId: string,
    id: string,
    action: string,
    reason: unknown
  ): Promise<{ note: string; previous: string; next: string; workspaceId: string }> {
    await this.admin.requirePermission(userId, PERMISSIONS.CONTENT_MANAGE);
    if (!ACTIONS.includes(action)) throw errors.validation('عملیات بازبینی معتبر نیست.');
    const note = DESTRUCTIVE.includes(action) ? requiredReason(reason) : text(reason).slice(0, 500);

    const locked = await tx.query('SELECT * FROM games WHERE id = $1 FOR UPDATE', [id]);
    const row = Array.isArray(locked) ? locked[0] : null;
    if (!row) throw errors.notFound('بازی پیدا نشد.');
    const previous = row.moderation_status || '';

    if (row.status !== 'published' || row.visibility !== 'shared') {
      throw errors.conflict('این بازی در بانک اشتراکی منتشر نشده است و بازبینی مدیریتی روی آن معنا ندارد.');
    }

    let next = '';
    if (action === 'reject') next = 'rejected';
    else if (action === 'suspend') next = 'suspended';
    else if (action === 'revoke') next = 'revoked';
    else if (action === 'approve' || action === 'reenable') {
      if (action === 'approve' && previous === 'approved') {
        throw errors.conflict('این بازی از قبل تأیید شده است.');
      }
      if (action === 'reenable' && !['suspended', 'revoked'].includes(previous)) {
        throw errors.conflict('این بازی تعلیق یا لغو نشده است تا دوباره فعال شود.');
      }
      if (action === 'approve' && previous === 'suspended') {
        throw errors.conflict('بازی تعلیق‌شده با «فعال‌سازی مجدد» بازگردانده می‌شود.');
      }
      this.assertPublishable(row);
      next = 'approved';
    }

    await tx.query(
      `UPDATE games
          SET moderation_status = $2, moderation_reason = $3,
              moderated_by = $4, moderated_at = now(), updated_at = now()
        WHERE id = $1`,
      [id, next, note, userId]
    );
    return { note, previous, next, workspaceId: row.workspace_id as string };
  }

  // ---------------------------------------------------------------- helpers

  /** A game can only be approved/re-enabled when it still has valid content. */
  private assertPublishable(row: any) {
    if (row.format === 'html5') {
      if (!row.package_id) throw errors.conflict('این بازی بستهٔ HTML5 ندارد.');
      return;
    }
    const stages = (row.content || {}).stages;
    if (!Array.isArray(stages) || !stages.length) throw errors.conflict('این بازی بدون مرحله قابل تأیید نیست.');
  }

  private boundary(value: unknown): Date | null {
    const raw = text(value);
    if (!raw) return null;
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) throw errors.validation('بازهٔ تاریخ معتبر نیست.');
    return date;
  }

  private listView(row: Game) {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      ownerUserId: row.ownerUserId,
      title: row.title,
      grade: row.grade,
      subject: row.subject,
      chapter: row.chapter,
      topic: row.topic,
      gameType: row.gameType,
      difficulty: row.difficulty,
      estimatedMinutes: row.estimatedMinutes,
      format: row.format,
      resultMode: row.resultMode,
      packageId: row.packageId,
      version: row.version,
      publishedVersion: row.publishedVersion,
      visibility: row.visibility,
      status: row.status,
      publicationState: row.publicationState,
      canonicalGameId: row.canonicalGameId,
      moderationStatus: row.moderationStatus || '',
      moderationReason: row.moderationReason || '',
      moderatedAt: iso(row.moderatedAt),
      publishedAt: iso(row.publishedAt),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt)
    };
  }

  private async statusCounts(): Promise<Record<string, number>> {
    const rows = await this.dataSource.query(`SELECT status, COUNT(*)::int AS count FROM games GROUP BY status`);
    const counts: Record<string, number> = { all: 0 };
    for (const row of rows) {
      counts[row.status] = Number(row.count) || 0;
      counts.all += Number(row.count) || 0;
    }
    const moderated = await this.dataSource.query(
      `SELECT COUNT(*)::int AS count FROM games WHERE moderation_status IN ('rejected', 'suspended', 'revoked')`
    );
    counts.moderated = Number(moderated?.[0]?.count) || 0;
    return counts;
  }

  private async usageFor(ids: string[]): Promise<Map<string, { assignments: number; attempts: number; completed: number }>> {
    const map = new Map<string, { assignments: number; attempts: number; completed: number }>();
    if (!ids.length) return map;
    for (const id of ids) map.set(id, { assignments: 0, attempts: 0, completed: 0 });
    const assignmentRows = await this.dataSource.query(
      `SELECT game_id, COUNT(*)::int AS count FROM game_assignments WHERE game_id = ANY($1::uuid[]) GROUP BY game_id`,
      [ids]
    );
    for (const row of assignmentRows) {
      const entry = map.get(row.game_id);
      if (entry) entry.assignments = Number(row.count) || 0;
    }
    const attemptRows = await this.dataSource.query(
      `SELECT game_id, COUNT(*)::int AS attempts,
              COUNT(*) FILTER (WHERE status = 'completed')::int AS completed
         FROM game_attempts
        WHERE game_id = ANY($1::uuid[])
        GROUP BY game_id`,
      [ids]
    );
    for (const row of attemptRows) {
      const entry = map.get(row.game_id);
      if (entry) {
        entry.attempts = Number(row.attempts) || 0;
        entry.completed = Number(row.completed) || 0;
      }
    }
    return map;
  }

  private async ownerInfo(userIds: string[]) {
    const map = new Map<string, { id: string; name: string; email: string }>();
    const ids = Array.from(new Set(userIds.filter(Boolean)));
    if (!ids.length) return map;
    const rows = await this.dataSource.query(
      `SELECT u.id,
              COALESCE(NULLIF(TRIM(tp.first_name || ' ' || tp.last_name), ''), u.name) AS name,
              w.id AS workspace_id, w.name AS workspace_name
         FROM users u
         LEFT JOIN teacher_profiles tp ON tp.user_id = u.id
         LEFT JOIN workspaces w ON w.owner_user_id = u.id
        WHERE u.id = ANY($1::uuid[])`,
      [ids]
    );
    for (const row of rows) {
      map.set(row.id, {
        id: row.id,
        name: row.name,
        workspace: row.workspace_id ? { id: row.workspace_id, name: row.workspace_name } : null
      } as any);
    }
    return map;
  }
}
