import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { ClassRoom, Game, GameAssignment, GameAttempt, GamePackage, Student, WorkspaceGame } from '../../database/entities';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import { gameContentHash } from '../../common/content-hash';
import { shared } from '../../shared/engine';
import { AuditService } from '../audit/audit.service';
import { WorkspaceAccess } from '../workspaces/access.service';
import { contextFor, eligibleFor, studentContexts, workspaceStudentIds } from '../auth/student-identity';
import { randomToken } from '../auth/password';
import { GamePackagesService } from './game-packages.service';

const G = shared.gameEngine;
const U = shared.util;

type Snapshot = any;

function text(value: unknown, max: number): string {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function cleanIds(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [];
  const out: string[] = [];
  for (const item of list) {
    const id = String(item || '').trim();
    if (!isUuid(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= 200) break;
  }
  return out;
}

function parseDate(value: unknown): Date | null {
  if (value == null || value === '') return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) throw errors.validation('تاریخ واردشده معتبر نیست.');
  return date;
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function iso(value: Date | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * The educational-game service: bank, publishing, gameplay and analytics.
 *
 * Boundaries enforced here (never in the client):
 *  - every read and write is scoped to a workspace membership;
 *  - only a game's owner may edit, publish, share or archive it;
 *  - an assignment freezes its own snapshot, so later edits never change it;
 *  - a student may only touch their own attempts;
 *  - scores are always computed from the frozen snapshot by the shared engine.
 */
@Injectable()
export class GamesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    @InjectRepository(Game) private readonly games: Repository<Game>,
    @InjectRepository(GameAssignment) private readonly assignments: Repository<GameAssignment>,
    @InjectRepository(GameAttempt) private readonly attempts: Repository<GameAttempt>,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(WorkspaceGame) private readonly legacyGames: Repository<WorkspaceGame>,
    @InjectRepository(GamePackage) private readonly packages: Repository<GamePackage>,
    private readonly packageService: GamePackagesService
  ) {}

  // ------------------------------------------------------------------- bank

  async listGames(userId: string, workspaceId: string, query: Record<string, any>) {
    await this.access.requireMember(userId, workspaceId);
    const scope = ['mine', 'shared', 'all'].includes(String(query?.scope || '')) ? String(query.scope) : 'all';
    const qb = this.games.createQueryBuilder('g');
    if (scope === 'mine') {
      qb.where('g.workspaceId = :workspaceId', { workspaceId });
    } else if (scope === 'shared') {
      qb.where('g.visibility = :shared', { shared: 'shared' }).andWhere('g.status = :published', { published: 'published' });
    } else {
      qb.where('(g.workspaceId = :workspaceId OR (g.visibility = :shared AND g.status = :published))', {
        workspaceId,
        shared: 'shared',
        published: 'published'
      });
    }

    const status = text(query?.status, 20);
    if (status && ['draft', 'published', 'archived'].includes(status)) {
      qb.andWhere('g.status = :status', { status });
    } else if (scope !== 'shared') {
      qb.andWhere('g.status <> :archived', { archived: 'archived' });
    }

    const search = text(query?.search, 120);
    if (search) {
      qb.andWhere('(g.title ILIKE :q OR g.description ILIKE :q OR g.topic ILIKE :q OR g.subject ILIKE :q)', {
        q: '%' + search.replace(/[\\%_]/g, '\\$&') + '%'
      });
    }
    const filters: Array<[string, string]> = [
      ['grade', 'g.grade'],
      ['subject', 'g.subject'],
      ['chapter', 'g.chapter'],
      ['topic', 'g.topic'],
      ['difficulty', 'g.difficulty']
    ];
    filters.forEach(([name, column]) => {
      const value = text(query?.[name], 160);
      if (value) qb.andWhere(column + ' = :' + name, { [name]: value });
    });
    const type = text(query?.type || query?.gameType, 30);
    if (type && (G.typeInfo(type) || type === 'html5')) qb.andWhere('g.gameType = :gameType', { gameType: type });
    const format = text(query?.format, 20);
    if (format === 'native' || format === 'html5') qb.andWhere('g.format = :format', { format });

    const rows = await qb.orderBy('g.updatedAt', 'DESC').take(300).getMany();
    const list = rows.map((row) => this.gameView(row, userId));
    // A plain workspace list (no `scope`) also carries the legacy metadata-only
    // records the offline client stores, so existing clients keep working. The
    // scoped bank queries the server UI uses return real games only.
    if (query?.scope === undefined && !search && !type && !status && !format) {
      const legacy = await this.legacyGames.find({ where: { workspaceId }, order: { createdAt: 'DESC' } });
      legacy.forEach((row) => list.push(this.legacyGameView(row) as any));
    }
    return list;
  }

  async getGame(userId: string, id: string) {
    const legacy = isUuid(id) ? await this.legacyGames.findOne({ where: { id } }) : null;
    if (legacy) {
      await this.access.requireMember(userId, legacy.workspaceId);
      return this.legacyGameView(legacy);
    }
    const game = await this.findAccessibleGame(userId, id);
    return this.gameView(game, userId, { content: true });
  }

  async createGame(userId: string, workspaceId: string, body: any) {
    await this.access.requireManager(userId, workspaceId);
    if (String(body?.type || body?.format || '') === 'html5') {
      return this.createHtml5Game(userId, workspaceId, body);
    }
    // Legacy metadata-only payloads (no game type, no content) still create a
    // workspace game record instead of a playable game.
    if (body && !body.type && !body.gameType && !body.content) {
      const title = text(body.title, 160);
      if (!title) throw errors.validation('نام بازی الزامی است.');
      const row = await this.legacyGames.save({
        workspaceId,
        title,
        subject: text(body.subject, 60),
        grade: text(body.grade, 20),
        description: text(body.description, 1000),
        status: 'metadata_only',
        createdBy: userId
      });
      await this.audit.record({ workspaceId, actorUserId: userId, action: 'game.created', entity: 'game', entityId: row.id });
      return this.legacyGameView(row);
    }
    const result = G.validateGame(body || {});
    if (!result.ok) throw errors.validation(result.errors[0], { errors: result.errors });
    const game = result.game;
    const row = await this.games.save({
      workspaceId,
      ownerUserId: userId,
      title: game.title,
      description: game.description,
      grade: game.grade,
      subject: game.subject,
      chapter: game.chapter,
      topic: game.topic,
      gameType: game.type,
      difficulty: game.difficulty,
      instructions: game.instructions,
      estimatedMinutes: game.estimatedMinutes,
      coverImage: game.coverImage,
      visibility: 'private',
      status: 'draft',
      content: game.content,
      settings: game.settings,
      contentHash: gameContentHash({ gameType: game.type, title: game.title, content: game.content }),
      version: 1,
      publishedVersion: null,
      publishedAt: null,
      createdBy: userId
    });
    await this.audit.record({ workspaceId, actorUserId: userId, action: 'game.created', entity: 'game', entityId: row.id });
    return this.gameView(row, userId, { content: true });
  }

  /**
   * Creates a bank entry from an already validated HTML5 package.
   *
   * An uploaded game is never server-verified: the API cannot independently
   * check an arbitrary third-party game, so it is either self-reported or
   * scoreless. Native games keep the server-verified engine.
   */
  private async createHtml5Game(userId: string, workspaceId: string, body: any) {
    const packageId = String(body?.packageId || '');
    if (!isUuid(packageId)) throw errors.validation('بستهٔ بازی انتخاب نشده است.');
    const pkg = await this.packages.findOne({ where: { id: packageId } });
    if (!pkg || pkg.workspaceId !== workspaceId) throw errors.validation('بستهٔ بازی پیدا نشد.');
    const report = (pkg.validation || {}) as any;
    if (report.status === 'failed') throw errors.validation('این بسته از اعتبارسنجی عبور نکرده و قابل استفاده نیست.');

    const resultMode = body?.resultMode === 'self_reported' ? 'self_reported' : 'none';
    const title = text(body?.title, 200) || pkg.originalName.replace(/\.[^.]+$/, '') || 'بازی HTML5';
    const difficulty = ['آسان', 'متوسط', 'دشوار'].includes(String(body?.difficulty)) ? String(body.difficulty) : 'متوسط';
    const row = await this.games.save({
      workspaceId,
      ownerUserId: userId,
      title,
      description: text(body?.description, 2000),
      grade: text(body?.grade, 60),
      subject: text(body?.subject, 120),
      chapter: text(body?.chapter, 160),
      topic: text(body?.topic, 160),
      gameType: 'html5',
      format: 'html5',
      resultMode,
      packageId: pkg.id,
      difficulty,
      instructions: text(body?.instructions, 4000),
      estimatedMinutes: Math.round(Math.min(600, Math.max(0, num(body?.estimatedMinutes, 0)))),
      coverImage: text(body?.coverImage, 900000),
      visibility: 'private',
      status: 'draft',
      content: { stages: [] },
      settings: { showScore: resultMode === 'self_reported' },
      version: 1,
      publishedVersion: null,
      publishedAt: null,
      createdBy: userId
    });
    await this.packages.update({ id: pkg.id }, { gameId: row.id, updatedAt: new Date() });
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'game.created',
      entity: 'game',
      entityId: row.id,
      metadata: { format: 'html5', packageId: pkg.id, resultMode }
    });
    return this.gameView(row, userId, { content: true });
  }

  async updateGame(userId: string, id: string, body: any) {
    const row = await this.games.findOne({ where: { id } });
    if (!row) throw errors.notFound('بازی پیدا نشد.');
    this.assertOwner(userId, row);
    if (row.format === 'html5') return this.updateHtml5Game(userId, row, body);
    const currentContent = (row.content || {}) as any;
    const merged = {
      type: body?.type != null ? body.type : row.gameType,
      title: body?.title != null ? body.title : row.title,
      description: body?.description != null ? body.description : row.description,
      grade: body?.grade != null ? body.grade : row.grade,
      subject: body?.subject != null ? body.subject : row.subject,
      chapter: body?.chapter != null ? body.chapter : row.chapter,
      topic: body?.topic != null ? body.topic : row.topic,
      difficulty: body?.difficulty != null ? body.difficulty : row.difficulty,
      instructions: body?.instructions != null ? body.instructions : row.instructions,
      estimatedMinutes: body?.estimatedMinutes != null ? body.estimatedMinutes : row.estimatedMinutes,
      coverImage: body?.coverImage != null ? body.coverImage : row.coverImage,
      content: body?.content != null ? body.content : currentContent,
      settings: Object.assign({}, row.settings || {}, body?.settings && typeof body.settings === 'object' ? body.settings : {})
    };
    const result = G.validateGame(merged);
    if (!result.ok) throw errors.validation(result.errors[0], { errors: result.errors });
    const game = result.game;
    const contentChanged =
      JSON.stringify(game.content) !== JSON.stringify(currentContent) ||
      JSON.stringify(game.settings) !== JSON.stringify(row.settings || {}) ||
      game.type !== row.gameType;
    await this.games.update(
      { id },
      {
        title: game.title,
        description: game.description,
        grade: game.grade,
        subject: game.subject,
        chapter: game.chapter,
        topic: game.topic,
        gameType: game.type,
        difficulty: game.difficulty,
        instructions: game.instructions,
        estimatedMinutes: game.estimatedMinutes,
        coverImage: game.coverImage,
        content: game.content,
        settings: game.settings,
        contentHash: gameContentHash({ gameType: game.type, title: game.title, content: game.content }),
        version: contentChanged ? row.version + 1 : row.version,
        updatedAt: new Date()
      }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: userId,
      action: 'game.updated',
      entity: 'game',
      entityId: id,
      metadata: { contentChanged }
    });
    return this.gameView(await this.games.findOneOrFail({ where: { id } }), userId, { content: true });
  }

  /**
   * Metadata edit of an uploaded game. Replacing the package is a new package
   * version; existing assignments keep their frozen snapshot and package, so a
   * replacement never changes a game that was already handed out.
   */
  private async updateHtml5Game(userId: string, row: Game, body: any) {
    const patch: any = { updatedAt: new Date() };
    if (body?.title !== undefined) {
      const title = text(body.title, 200);
      if (!title) throw errors.validation('نام بازی الزامی است.');
      patch.title = title;
    }
    const simple: Array<[string, number]> = [
      ['description', 2000],
      ['grade', 60],
      ['subject', 120],
      ['chapter', 160],
      ['topic', 160],
      ['instructions', 4000]
    ];
    simple.forEach(([field, max]) => {
      if (body?.[field] !== undefined) patch[field] = text(body[field], max);
    });
    if (body?.coverImage !== undefined) patch.coverImage = text(body.coverImage, 900000);
    if (body?.estimatedMinutes !== undefined) {
      patch.estimatedMinutes = Math.round(Math.min(600, Math.max(0, num(body.estimatedMinutes, 0))));
    }
    if (body?.difficulty !== undefined && ['آسان', 'متوسط', 'دشوار'].includes(String(body.difficulty))) {
      patch.difficulty = String(body.difficulty);
    }
    if (body?.resultMode !== undefined) {
      patch.resultMode = body.resultMode === 'self_reported' ? 'self_reported' : 'none';
      patch.settings = Object.assign({}, row.settings || {}, { showScore: patch.resultMode === 'self_reported' });
    }
    let version = row.version;
    if (body?.packageId !== undefined && String(body.packageId) !== String(row.packageId || '')) {
      const packageId = String(body.packageId || '');
      if (!isUuid(packageId)) throw errors.validation('بستهٔ بازی معتبر نیست.');
      const pkg = await this.packages.findOne({ where: { id: packageId } });
      if (!pkg || pkg.workspaceId !== row.workspaceId) throw errors.validation('بستهٔ بازی پیدا نشد.');
      if (((pkg.validation || {}) as any).status === 'failed') {
        throw errors.validation('بستهٔ جایگزین از اعتبارسنجی عبور نکرده است.');
      }
      patch.packageId = pkg.id;
      version = row.version + 1;
      patch.version = version;
      await this.packages.update({ id: pkg.id }, { gameId: row.id, updatedAt: new Date() });
    }
    await this.games.update({ id: row.id }, patch);
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: userId,
      action: 'game.updated',
      entity: 'game',
      entityId: row.id,
      metadata: { format: 'html5', version }
    });
    return this.gameView(await this.games.findOneOrFail({ where: { id: row.id } }), userId, { content: true });
  }

  async duplicateGame(userId: string, workspaceId: string, id: string) {
    await this.access.requireManager(userId, workspaceId);
    const source = await this.findAccessibleGame(userId, id);
    const row = await this.games.save({
      workspaceId,
      ownerUserId: userId,
      title: text(source.title + ' (کپی)', 200),
      description: source.description,
      grade: source.grade,
      subject: source.subject,
      chapter: source.chapter,
      topic: source.topic,
      gameType: source.gameType,
      format: source.format === 'html5' ? 'html5' : 'native',
      resultMode: source.format === 'html5' ? source.resultMode : 'server_verified',
      packageId: source.format === 'html5' ? source.packageId : null,
      difficulty: source.difficulty,
      instructions: source.instructions,
      estimatedMinutes: source.estimatedMinutes,
      coverImage: source.coverImage,
      visibility: 'private',
      status: 'draft',
      content: U.deepClone(source.content || { stages: [] }),
      settings: U.deepClone(source.settings || {}),
      version: 1,
      publishedVersion: null,
      publishedAt: null,
      createdBy: userId
    });
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'game.duplicated',
      entity: 'game',
      entityId: row.id,
      metadata: { sourceGameId: source.id }
    });
    return this.gameView(row, userId, { content: true });
  }

  async archiveGame(userId: string, id: string) {
    const row = await this.games.findOne({ where: { id } });
    if (!row) {
      // Legacy metadata records are deleted, exactly as the old endpoint did.
      const legacy = await this.legacyGames.findOne({ where: { id } });
      if (!legacy) throw errors.notFound('بازی پیدا نشد.');
      await this.access.requireManager(userId, legacy.workspaceId);
      await this.legacyGames.delete({ id });
      await this.audit.record({ workspaceId: legacy.workspaceId, actorUserId: userId, action: 'game.deleted', entity: 'game', entityId: id });
      return { ok: true };
    }
    this.assertOwner(userId, row);
    await this.games.update({ id }, { status: 'archived', visibility: 'private', updatedAt: new Date() });
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: userId, action: 'game.archived', entity: 'game', entityId: id });
    return this.gameView(await this.games.findOneOrFail({ where: { id } }), userId);
  }

  async publishGame(userId: string, id: string) {
    const row = await this.games.findOne({ where: { id } });
    if (!row) throw errors.notFound('بازی پیدا نشد.');
    this.assertOwner(userId, row);
    if (row.format === 'html5') {
      if (!row.packageId) throw errors.validation('این بازی بستهٔ HTML5 ندارد.');
      const pkg = await this.packages.findOne({ where: { id: row.packageId } });
      if (!pkg) throw errors.validation('بستهٔ بازی پیدا نشد.');
      if (((pkg.validation || {}) as any).status === 'failed') {
        throw errors.validation('بستهٔ بازی از اعتبارسنجی عبور نکرده و قابل انتشار نیست.');
      }
    } else {
      const stages = ((row.content || {}) as any).stages;
      if (!Array.isArray(stages) || !stages.length) throw errors.validation('بازی بدون مرحله قابل انتشار نیست.');
    }
    await this.games.update(
      { id },
      { status: 'published', publishedVersion: row.version, publishedAt: new Date(), updatedAt: new Date() }
    );
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: userId, action: 'game.published', entity: 'game', entityId: id });
    return this.gameView(await this.games.findOneOrFail({ where: { id } }), userId, { content: true });
  }

  async setSharing(userId: string, id: string, shared: boolean) {
    const row = await this.games.findOne({ where: { id } });
    if (!row) throw errors.notFound('بازی پیدا نشد.');
    this.assertOwner(userId, row);
    if (shared && row.status !== 'published') {
      throw errors.validation('فقط بازی منتشرشده را می‌توان با بانک اشتراکی به اشتراک گذاشت.');
    }
    await this.games.update({ id }, { visibility: shared ? 'shared' : 'private', updatedAt: new Date() });
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: userId,
      action: shared ? 'game.shared' : 'game.unshared',
      entity: 'game',
      entityId: id
    });
    return this.gameView(await this.games.findOneOrFail({ where: { id } }), userId);
  }

  // ------------------------------------------------------------- assignments

  async createAssignment(userId: string, workspaceId: string, body: any) {
    await this.access.requireManager(userId, workspaceId);
    const gameId = String(body?.gameId || '');
    if (!isUuid(gameId)) throw errors.validation('بازی انتخاب‌شده معتبر نیست.');
    const game = await this.games.findOne({ where: { id: gameId } });
    if (!game) throw errors.validation('بازی انتخاب‌شده پیدا نشد.');
    if (game.workspaceId !== workspaceId) {
      if (!(game.visibility === 'shared' && game.status === 'published')) {
        throw errors.forbidden('این بازی در دسترس فضای کاری شما نیست.');
      }
    }
    if (game.status !== 'published') throw errors.validation('فقط بازی منتشرشده قابل تخصیص است.');

    const classIds = cleanIds(body?.classIds);
    const studentIds = cleanIds(body?.studentIds);
    if (!classIds.length && !studentIds.length) throw errors.validation('دست‌کم یک کلاس یا دانش‌آموز را انتخاب کنید.');

    if (classIds.length) {
      const found = await this.classes.find({ where: { workspaceId } });
      const known = new Set(found.map((row) => row.id));
      if (classIds.some((id) => !known.has(id))) throw errors.validation('یکی از کلاس‌های انتخاب‌شده متعلق به این فضای کاری نیست.');
    }
    if (studentIds.length) {
      const known = await workspaceStudentIds(this.dataSource, workspaceId);
      if (studentIds.some((id) => !known.has(id))) throw errors.validation('یکی از دانش‌آموزان انتخاب‌شده متعلق به این فضای کاری نیست.');
    }

    const startAt = parseDate(body?.startAt);
    const endAt = parseDate(body?.endAt);
    if (startAt && endAt && endAt.getTime() <= startAt.getTime()) throw errors.validation('پایان تخصیص باید بعد از شروع آن باشد.');

    let snapshotSource: any = { ...(game as any), type: game.gameType };
    if (game.format === 'html5') {
      const pkg = game.packageId ? await this.packages.findOne({ where: { id: game.packageId } }) : null;
      if (!pkg) throw errors.validation('بستهٔ بازی پیدا نشد.');
      snapshotSource = { ...snapshotSource, format: 'html5', packageId: pkg.id, entryPath: pkg.entryPath, resultMode: game.resultMode };
    }
    const snapshot = G.buildSnapshot(snapshotSource) as Snapshot;
    const maxAttempts = Math.round(Math.min(10, Math.max(1, num(body?.maxAttempts, 1))));
    const allowReplay = body?.allowReplay === true;
    const requestedLimit = body?.timeLimitSeconds;
    const timeLimitSeconds =
      requestedLimit == null || requestedLimit === ''
        ? Number(snapshot.settings?.timeLimitSeconds) || null
        : Math.round(Math.min(7200, Math.max(20, num(requestedLimit, 0))));
    const now = new Date();
    const status = startAt && startAt.getTime() > now.getTime() ? 'scheduled' : 'active';

    const row = await this.assignments.save({
      workspaceId,
      gameId: game.id,
      gameVersion: game.version,
      title: snapshot.title,
      snapshot,
      classIds,
      studentIds,
      startAt,
      endAt,
      maxAttempts,
      allowReplay,
      timeLimitSeconds,
      instructions: text(body?.instructions, 2000) || game.instructions,
      status,
      createdBy: userId
    });
    await this.audit.record({
      workspaceId,
      actorUserId: userId,
      action: 'game.assignment.created',
      entity: 'game_assignment',
      entityId: row.id,
      metadata: { gameId: game.id, classCount: classIds.length, studentCount: studentIds.length }
    });
    return this.assignmentView(row, await this.attempts.find({ where: { assignmentId: row.id } }));
  }

  async listAssignments(userId: string, workspaceId: string, query: Record<string, any>) {
    await this.access.requireMember(userId, workspaceId);
    const rows = await this.assignments.find({ where: { workspaceId }, order: { createdAt: 'DESC' } });
    const status = text(query?.status, 20);
    const filtered = status
      ? rows.filter((row) => row.status === status)
      : rows.filter((row) => row.status !== 'archived');
    const attempts = await this.attempts.find({ where: { workspaceId } });
    const roster = await this.students.find({ where: { workspaceId } });
    const byAssignment = new Map<string, GameAttempt[]>();
    attempts.forEach((attempt) => {
      if (!byAssignment.has(attempt.assignmentId)) byAssignment.set(attempt.assignmentId, []);
      byAssignment.get(attempt.assignmentId)!.push(attempt);
    });
    return filtered.map((row) =>
      this.assignmentView(row, byAssignment.get(row.id) || [], this.rosterIds(row, roster).length)
    );
  }

  async updateAssignment(userId: string, id: string, body: any) {
    const row = await this.assignments.findOne({ where: { id } });
    if (!row) throw errors.notFound('تخصیص بازی پیدا نشد.');
    await this.access.requireManager(userId, row.workspaceId);
    const patch: any = { updatedAt: new Date() };
    if (body?.startAt !== undefined) patch.startAt = parseDate(body.startAt);
    if (body?.endAt !== undefined) patch.endAt = parseDate(body.endAt);
    const startAt = patch.startAt !== undefined ? patch.startAt : row.startAt;
    const endAt = patch.endAt !== undefined ? patch.endAt : row.endAt;
    if (startAt && endAt && new Date(endAt).getTime() <= new Date(startAt).getTime()) {
      throw errors.validation('پایان تخصیص باید بعد از شروع آن باشد.');
    }
    if (body?.maxAttempts !== undefined) patch.maxAttempts = Math.round(Math.min(10, Math.max(1, num(body.maxAttempts, 1))));
    if (body?.allowReplay !== undefined) patch.allowReplay = body.allowReplay === true;
    if (body?.timeLimitSeconds !== undefined) {
      patch.timeLimitSeconds =
        body.timeLimitSeconds == null || body.timeLimitSeconds === ''
          ? null
          : Math.round(Math.min(7200, Math.max(20, num(body.timeLimitSeconds, 0))));
    }
    if (body?.instructions !== undefined) patch.instructions = text(body.instructions, 2000);
    if (body?.status !== undefined) {
      const status = text(body.status, 20);
      if (!['scheduled', 'active', 'completed', 'archived'].includes(status)) throw errors.validation('وضعیت تخصیص معتبر نیست.');
      patch.status = status;
    }
    await this.assignments.update({ id }, patch);
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: userId,
      action: 'game.assignment.updated',
      entity: 'game_assignment',
      entityId: id
    });
    const fresh = await this.assignments.findOneOrFail({ where: { id } });
    return this.assignmentView(fresh, await this.attempts.find({ where: { assignmentId: id } }));
  }

  async archiveAssignment(userId: string, id: string) {
    const row = await this.assignments.findOne({ where: { id } });
    if (!row) throw errors.notFound('تخصیص بازی پیدا نشد.');
    await this.access.requireManager(userId, row.workspaceId);
    await this.assignments.update({ id }, { status: 'archived', updatedAt: new Date() });
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: userId,
      action: 'game.assignment.archived',
      entity: 'game_assignment',
      entityId: id
    });
    return { ok: true, archived: true };
  }

  // --------------------------------------------------------------- analytics

  async assignmentReport(userId: string, id: string, query: Record<string, any>) {
    const assignment = await this.assignments.findOne({ where: { id } });
    if (!assignment) throw errors.notFound('تخصیص بازی پیدا نشد.');
    await this.access.requireManager(userId, assignment.workspaceId);

    const roster = await this.rosterFor(assignment);
    const attempts = await this.attempts.find({ where: { assignmentId: id }, order: { attemptNumber: 'ASC' } });
    const assignmentView = this.assignmentView(assignment, attempts, roster.length);
    const finalized = attempts.filter((row) => row.status !== 'in_progress');
    const snapshot = assignment.snapshot as Snapshot;

    const summary = G.summarizeAssignment({
      rosterIds: roster.map((row) => row.id),
      attempts: finalized.map((row) => ({
        studentId: row.studentId,
        status: row.status,
        score: num(row.score),
        maxScore: num(row.maxScore),
        durationSeconds: row.durationSeconds == null ? null : num(row.durationSeconds),
        attemptNumber: row.attemptNumber,
        stages: ((row.result || {}) as any).stages || []
      })),
      stages: snapshot.stages || []
    });

    const byStudent = new Map<string, GameAttempt[]>();
    attempts.forEach((row) => {
      if (!byStudent.has(row.studentId)) byStudent.set(row.studentId, []);
      byStudent.get(row.studentId)!.push(row);
    });
    const classNames = await this.classNameMap(assignment.workspaceId);

    let students = roster.map((student) => {
      const list = (byStudent.get(student.id) || []).slice().sort((a, b) => a.attemptNumber - b.attemptNumber);
      const done = list.filter((row) => row.status !== 'in_progress');
      const latest = done.length ? done[done.length - 1] : null;
      const inProgress = list.find((row) => row.status === 'in_progress') || null;
      const best = done.reduce<GameAttempt | null>((top, row) => (!top || num(row.score) > num(top.score) ? row : top), null);
      const status = inProgress ? 'in_progress' : done.length ? 'completed' : 'not_started';
      return {
        studentId: student.id,
        studentName: student.fullName,
        studentCode: student.code,
        className: student.classId ? classNames.get(student.classId) || '' : '',
        attempts: list.length,
        status,
        attemptId: latest ? latest.id : inProgress ? inProgress.id : null,
        latestScore: latest && latest.score != null ? num(latest.score) : null,
        bestScore: best ? num(best.score) : null,
        maxScore: latest && latest.maxScore != null ? num(latest.maxScore) : num(snapshot.totalPoints) || null,
        durationSeconds: latest ? (latest.durationSeconds == null ? null : num(latest.durationSeconds)) : null,
        completedAt: latest ? iso(latest.completedAt) : null,
        history: list.map((row) => ({
          attemptId: row.id,
          attemptNumber: row.attemptNumber,
          status: row.status,
          score: row.score == null ? null : num(row.score),
          maxScore: row.maxScore == null ? null : num(row.maxScore),
          durationSeconds: row.durationSeconds,
          startedAt: iso(row.startedAt),
          completedAt: iso(row.completedAt)
        }))
      };
    });

    const statusFilter = text(query?.status, 20);
    if (statusFilter && ['not_started', 'in_progress', 'completed'].includes(statusFilter)) {
      students = students.filter((row) => row.status === statusFilter);
    }
    const classFilter = text(query?.classId, 40);
    if (classFilter) students = students.filter((row) => (roster.find((s) => s.id === row.studentId)?.classId || '') === classFilter);
    const search = text(query?.search, 120);
    if (search) {
      const needle = U.normalizeSearch(search);
      students = students.filter((row) => U.normalizeSearch(row.studentName + ' ' + row.studentCode).includes(needle));
    }
    const sort = text(query?.sort, 30);
    const byName = (a: any, b: any) => String(a.studentName).localeCompare(String(b.studentName), 'fa');
    if (sort === 'score_desc') students.sort((a, b) => (b.latestScore == null ? -1 : b.latestScore) - (a.latestScore == null ? -1 : a.latestScore));
    else if (sort === 'score_asc') students.sort((a, b) => (a.latestScore == null ? Infinity : a.latestScore) - (b.latestScore == null ? Infinity : b.latestScore));
    else if (sort === 'duration_desc') students.sort((a, b) => (b.durationSeconds || 0) - (a.durationSeconds || 0));
    else students.sort(byName);

    const resultMode = snapshot.resultMode || (snapshot.format === 'html5' ? 'none' : 'server_verified');
    const scoreless = snapshot.format === 'html5' && resultMode === 'none';
    const startedStudents = new Set(attempts.map((row) => row.studentId)).size;
    const completedStudents = new Set(finalized.map((row) => row.studentId)).size;
    if (scoreless) {
      // A game without a score must never show a misleading average.
      summary.averageScore = null;
      summary.averagePercent = null;
      summary.highestScore = null;
      summary.lowestScore = null;
      summary.maxScore = null;
    }
    return {
      assignment: assignmentView,
      format: snapshot.format === 'html5' ? 'html5' : 'native',
      resultMode,
      resultModeLabel: G.resultModeLabel(resultMode),
      scoreless,
      participation: {
        assigned: roster.length,
        started: startedStudents,
        completed: completedStudents,
        completionRate: roster.length ? U.roundTo((completedStudents / roster.length) * 100, 1) : 0
      },
      summary,
      stagePerformance: summary.stagePerformance,
      students,
      attempts: attempts.map((row) => ({
        attemptId: row.id,
        studentId: row.studentId,
        attemptNumber: row.attemptNumber,
        status: row.status,
        score: row.score == null ? null : num(row.score),
        maxScore: row.maxScore == null ? null : num(row.maxScore),
        durationSeconds: row.durationSeconds,
        startedAt: iso(row.startedAt),
        completedAt: iso(row.completedAt)
      }))
    };
  }

  async attemptResult(userId: string, attemptId: string) {
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('نتیجهٔ بازی پیدا نشد.');
    await this.access.requireManager(userId, attempt.workspaceId);
    const student = await this.students.findOne({ where: { id: attempt.studentId } });
    const snapshot = attempt.snapshot as Snapshot;
    const assignment = await this.assignments.findOne({ where: { id: attempt.assignmentId } });
    const result = (attempt.result || {}) as any;
    const stages = (Array.isArray(result.stages) ? result.stages : []).map((stage: any) => {
      const source = (snapshot.stages || []).find((row: any) => row.id === stage.stageId);
      return {
        stageId: stage.stageId,
        prompt: stage.prompt || (source ? G.stagePrompt(source) : ''),
        kind: stage.kind,
        points: num(stage.points),
        earned: num(stage.earned),
        correct: stage.correct === true,
        answered: stage.answered === true,
        answer: this.answerLabel(source, (attempt.answers || {})[stage.stageId]),
        correctAnswer: this.correctAnswerLabel(source)
      };
    });
    return {
      attemptId: attempt.id,
      assignmentId: attempt.assignmentId,
      gameId: attempt.gameId,
      gameTitle: snapshot.title,
      format: snapshot.format === 'html5' ? 'html5' : 'native',
      resultMode: snapshot.resultMode || 'server_verified',
      resultModeLabel: G.resultModeLabel(snapshot.resultMode),
      trust: result.trust || (snapshot.format === 'html5' ? snapshot.resultMode : 'server_verified'),
      summary: result.summary || '',
      assignmentTitle: assignment ? assignment.title : snapshot.title,
      studentId: attempt.studentId,
      studentName: student ? student.fullName : '',
      studentCode: student ? student.code : '',
      attemptNumber: attempt.attemptNumber,
      status: attempt.status,
      startedAt: iso(attempt.startedAt),
      completedAt: iso(attempt.completedAt),
      durationSeconds: attempt.durationSeconds,
      score: attempt.score == null ? null : num(attempt.score),
      maxScore: attempt.maxScore == null ? null : num(attempt.maxScore),
      correctCount: attempt.correctCount,
      incorrectCount: attempt.incorrectCount,
      unansweredCount: attempt.unansweredCount,
      stages
    };
  }

  async workspaceReport(userId: string, workspaceId: string) {
    await this.access.requireMember(userId, workspaceId);
    const [games, assignments, attempts, roster] = await Promise.all([
      this.games.find({ where: { workspaceId } }),
      this.assignments.find({ where: { workspaceId } }),
      this.attempts.find({ where: { workspaceId } }),
      this.students.find({ where: { workspaceId } })
    ]);
    const activeAssignments = assignments.filter((row) => row.status === 'active' || row.status === 'scheduled');
    const studentMap = new Map(roster.map((row) => [row.id, row]));
    const assignedPairs = new Set<string>();
    assignments
      .filter((row) => row.status !== 'archived')
      .forEach((row) => {
        const ids = this.rosterIds(row, roster);
        ids.forEach((id) => assignedPairs.add(row.id + ':' + id));
      });
    const startedPairs = new Set(attempts.map((row) => row.assignmentId + ':' + row.studentId));
    const completedPairs = new Set(
      attempts.filter((row) => row.status !== 'in_progress').map((row) => row.assignmentId + ':' + row.studentId)
    );
    const finalized = attempts.filter((row) => row.status !== 'in_progress');
    // Scoreless HTML5 games must not pull the average toward zero.
    const scores = finalized.filter((row) => row.score != null).map((row) => num(row.score));
    return {
      games: {
        total: games.length,
        published: games.filter((row) => row.status === 'published').length,
        drafts: games.filter((row) => row.status === 'draft').length,
        shared: games.filter((row) => row.visibility === 'shared').length,
        html5: games.filter((row) => row.format === 'html5').length
      },
      assignments: {
        total: assignments.length,
        active: activeAssignments.length,
        scheduled: assignments.filter((row) => row.status === 'scheduled').length,
        completed: assignments.filter((row) => row.status === 'completed').length,
        archived: assignments.filter((row) => row.status === 'archived').length
      },
      attempts: {
        total: attempts.length,
        inProgress: attempts.filter((row) => row.status === 'in_progress').length,
        completed: finalized.length,
        expired: attempts.filter((row) => row.status === 'expired').length
      },
      participation: {
        assigned: assignedPairs.size,
        started: startedPairs.size,
        completed: completedPairs.size,
        rate: assignedPairs.size ? U.roundTo((startedPairs.size / assignedPairs.size) * 100, 1) : 0
      },
      averageScore: scores.length ? U.roundTo(U.sum(scores) / scores.length, 1) : null,
      recentAssignments: await Promise.all(
        assignments
          .slice()
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, 5)
          .map((row) =>
            this.assignmentView(
              row,
              attempts.filter((attempt) => attempt.assignmentId === row.id),
              this.rosterIds(row, roster).length
            )
          )
      ),
      studentCount: studentMap.size
    };
  }

  // ---------------------------------------------------------------- students

  async listStudentGames(studentId: string) {
    const student = await this.requireStudent(studentId);
    const contexts = await studentContexts(this.dataSource, student.id);
    const workspaceIds = contexts.map((context) => context.workspaceId);
    if (!workspaceIds.length) return [];
    const rows = await this.assignments.find({ where: { workspaceId: In(workspaceIds) }, order: { createdAt: 'DESC' } });
    const attempts = await this.attempts.find({ where: { studentId }, order: { attemptNumber: 'ASC' } });
    const now = new Date();
    const out: any[] = [];
    for (const assignment of rows) {
      if (!this.isEligible(assignment, student.id, contexts)) continue;
      if (assignment.status === 'archived') continue;
      const list = attempts.filter((row) => row.assignmentId === assignment.id);
      const inProgress = list.find((row) => row.status === 'in_progress') || null;
      const done = list.filter((row) => row.status !== 'in_progress');
      const snapshot = assignment.snapshot as Snapshot;
      const maxAttempts = assignment.allowReplay ? assignment.maxAttempts : 1;
      const notStarted = !!(assignment.startAt && assignment.startAt.getTime() > now.getTime());
      const ended = !!(assignment.endAt && assignment.endAt.getTime() <= now.getTime());
      const latest = done.length ? done[done.length - 1] : null;
      const isHtml5 = snapshot.format === 'html5';
      const showScore = isHtml5
        ? snapshot.resultMode === 'self_reported' && (snapshot.settings || {}).showScore !== false
        : (snapshot.settings || {}).showScore !== false;
      out.push({
        assignmentId: assignment.id,
        workspaceId: assignment.workspaceId,
        gameId: assignment.gameId,
        title: snapshot.title,
        type: snapshot.type,
        typeLabel: G.typeLabel(snapshot.type),
        format: isHtml5 ? 'html5' : 'native',
        resultMode: snapshot.resultMode || 'server_verified',
        resultModeLabel: G.resultModeLabel(snapshot.resultMode),
        subject: snapshot.subject,
        grade: snapshot.grade,
        difficulty: snapshot.difficulty,
        instructions: assignment.instructions || snapshot.instructions,
        stageCount: (snapshot.stages || []).length,
        totalPoints: num(snapshot.totalPoints),
        timeLimitSeconds: assignment.timeLimitSeconds || num(snapshot.settings?.timeLimitSeconds) || 0,
        startAt: iso(assignment.startAt),
        endAt: iso(assignment.endAt),
        status: assignment.status,
        attemptsUsed: list.length,
        maxAttempts,
        attemptId: inProgress ? inProgress.id : null,
        lastAttemptId: latest ? latest.id : null,
        completed: done.length > 0,
        score: showScore && latest ? num(latest.score) : null,
        maxScore: showScore && latest ? num(latest.maxScore) : null,
        canStart: !inProgress && !notStarted && !ended && list.length < maxAttempts,
        canResume: !!inProgress,
        notStarted,
        ended
      });
    }
    return out;
  }

  async getStudentGame(studentId: string, assignmentId: string) {
    const student = await this.requireStudent(studentId);
    const contexts = await studentContexts(this.dataSource, student.id);
    const assignment = await this.assignments.findOne({ where: { id: assignmentId } });
    if (!assignment || !contextFor(contexts, assignment.workspaceId)) throw errors.notFound('این بازی برای شما تخصیص نیافته است.');
    if (!this.isEligible(assignment, student.id, contexts)) throw errors.forbidden('این بازی برای شما تخصیص نیافته است.');
    const snapshot = assignment.snapshot as Snapshot;
    return {
      assignmentId: assignment.id,
      title: snapshot.title,
      type: snapshot.type,
      typeLabel: G.typeLabel(snapshot.type),
      format: snapshot.format === 'html5' ? 'html5' : 'native',
      resultMode: snapshot.resultMode || 'server_verified',
      resultModeLabel: G.resultModeLabel(snapshot.resultMode),
      instructions: assignment.instructions || snapshot.instructions,
      subject: snapshot.subject,
      grade: snapshot.grade,
      difficulty: snapshot.difficulty,
      stageCount: (snapshot.stages || []).length,
      totalPoints: num(snapshot.totalPoints),
      timeLimitSeconds: assignment.timeLimitSeconds || num(snapshot.settings?.timeLimitSeconds) || 0,
      startAt: iso(assignment.startAt),
      endAt: iso(assignment.endAt),
      allowReplay: assignment.allowReplay,
      maxAttempts: assignment.allowReplay ? assignment.maxAttempts : 1
    };
  }

  async startGame(studentId: string, assignmentId: string) {
    const student = await this.requireStudent(studentId);
    const contexts = await studentContexts(this.dataSource, student.id);
    const assignment = await this.assignments.findOne({ where: { id: assignmentId } });
    if (!assignment || !contextFor(contexts, assignment.workspaceId) || assignment.status === 'archived') {
      throw errors.notFound('این بازی برای شما تخصیص نیافته است.');
    }
    if (!this.isEligible(assignment, student.id, contexts)) throw errors.forbidden('این بازی برای شما تخصیص نیافته است.');
    const now = new Date();
    if (assignment.startAt && assignment.startAt.getTime() > now.getTime()) {
      throw errors.conflict('زمان شروع این بازی هنوز فرا نرسیده است.');
    }
    if (assignment.endAt && assignment.endAt.getTime() <= now.getTime()) {
      throw errors.expired('زمان این بازی به پایان رسیده است.');
    }

    const existing = await this.attempts.find({
      where: { assignmentId, studentId },
      order: { attemptNumber: 'ASC' }
    });
    const inProgress = existing.find((row) => row.status === 'in_progress');
    if (inProgress) {
      const state = await this.expireIfNeeded(inProgress);
      if (!state.expired) {
        await this.refreshAttemptToken(state.attempt);
        return { resumed: true, attempt: await this.attemptView(state.attempt) };
      }
      const refreshed = await this.attempts.find({ where: { assignmentId, studentId }, order: { attemptNumber: 'ASC' } });
      existing.splice(0, existing.length, ...refreshed);
    }

    const maxAttempts = assignment.allowReplay ? assignment.maxAttempts : 1;
    if (existing.length >= maxAttempts) {
      throw errors.conflict('شما به سقف تعداد تلاش‌های مجاز این بازی رسیده‌اید.', {
        attemptsUsed: existing.length,
        maxAttempts
      });
    }

    const snapshot = assignment.snapshot as Snapshot;
    const isHtml5 = snapshot.format === 'html5';
    const bridgeNonce = isHtml5 ? randomToken(24) : null;
    const limitSeconds = assignment.timeLimitSeconds || num(snapshot.settings?.timeLimitSeconds);
    let expiresAt: Date | null = limitSeconds > 0 ? new Date(now.getTime() + limitSeconds * 1000) : null;
    if (assignment.endAt && (!expiresAt || assignment.endAt.getTime() < expiresAt.getTime())) expiresAt = assignment.endAt;

    let row: GameAttempt;
    try {
      row = await this.attempts.save({
        workspaceId: student.workspaceId,
        assignmentId,
        gameId: assignment.gameId,
        studentId: student.id,
        classId: student.classId || null,
        attemptNumber: existing.length + 1,
        status: 'in_progress',
        startedAt: now,
        completedAt: null,
        lastSeenAt: now,
        expiresAt,
        score: null,
        maxScore: null,
        correctCount: null,
        incorrectCount: null,
        unansweredCount: null,
        durationSeconds: null,
        snapshot,
        answers: {},
        result: null,
        finalizeToken: null,
        bridgeNonce,
        contentToken: null
      });
    } catch (error: any) {
      // Two simultaneous starts: the unique constraint keeps one attempt.
      if (error && error.code === '23505') {
        const again = await this.attempts.findOne({ where: { assignmentId, studentId, attemptNumber: existing.length + 1 } });
        if (again) return { resumed: true, attempt: await this.attemptView(again) };
      }
      throw error;
    }
    if (isHtml5 && snapshot.packageId) {
      const minutes = Math.min(1440, Math.max(60, Math.ceil((limitSeconds || 0) / 60) + 60));
      const issued = await this.packageService.issueToken({
        packageId: snapshot.packageId,
        studentId: student.id,
        attemptId: row.id,
        minutes
      });
      await this.attempts.update({ id: row.id }, { contentToken: issued.token });
      row.contentToken = issued.token;
    }
    await this.audit.record({
      workspaceId: student.workspaceId,
      actorStudentId: student.id,
      action: 'game.attempt.started',
      entity: 'game_attempt',
      entityId: row.id,
      metadata: { assignmentId, attemptNumber: row.attemptNumber }
    });
    return { resumed: false, attempt: await this.attemptView(row) };
  }

  async getStudentAttempt(studentId: string, attemptId: string) {
    const attempt = await this.requireOwnedAttempt(studentId, attemptId);
    const state = await this.expireIfNeeded(attempt);
    if (state.expired) {
      return {
        expired: true,
        status: 'expired',
        attemptId: attempt.id,
        serverNow: new Date().toISOString(),
        result: this.studentResultPayload(state.attempt)
      };
    }
    return this.attemptView(state.attempt);
  }

  async saveProgress(studentId: string, attemptId: string, answers: unknown) {
    const attempt = await this.requireOwnedAttempt(studentId, attemptId);
    if (attempt.status !== 'in_progress') throw errors.conflict('این بازی به پایان رسیده و قابل ویرایش نیست.');
    const state = await this.expireIfNeeded(attempt);
    if (state.expired) throw errors.expired('زمان این بازی به پایان رسیده است.');
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw errors.validation('پاسخ‌ها معتبر نیستند.');

    const snapshot = attempt.snapshot as Snapshot;
    const stages = Array.isArray(snapshot.stages) ? snapshot.stages : [];
    const byId = new Map(stages.map((stage: any) => [stage.id, stage]));
    const merged: Record<string, unknown> = Object.assign({}, attempt.answers || {});
    const keys = Object.keys(answers as Record<string, unknown>).slice(0, G.MAX_STAGES);
    for (const key of keys) {
      const stage = byId.get(key);
      if (!stage) throw errors.validation('یکی از مراحل بازی معتبر نیست.');
      try {
        merged[key] = G.sanitizeAnswer(stage, (answers as Record<string, unknown>)[key]);
      } catch (error) {
        throw errors.validation((error as Error)?.message || 'پاسخ ارسال‌شده معتبر نیست.');
      }
    }
    await this.attempts.update({ id: attemptId }, { answers: merged, lastSeenAt: new Date(), updatedAt: new Date() });
    return { savedAt: new Date().toISOString(), answers: merged };
  }

  /**
   * Accepts a bridge message from an uploaded HTML5 game.
   *
   * Only `game_completed` / `game_score` finalize an attempt. The nonce must
   * match the one issued with the attempt, the student must own it, and the
   * stored result is always labelled with its trust category — a self-reported
   * score is never presented as verified.
   */
  async submitHtmlResult(studentId: string, attemptId: string, body: any) {
    await this.requireStudent(studentId);
    const type = text(body?.type, 40);
    const allowed = ['game_ready', 'game_started', 'game_progress', 'game_completed', 'game_score', 'game_error'];
    if (!allowed.includes(type)) throw errors.validation('نوع پیام پل بازی معتبر نیست.');
    const nonce = text(body?.nonce, 80);
    const owns = await this.requireOwnedAttempt(studentId, attemptId);
    if (!owns.bridgeNonce || nonce !== owns.bridgeNonce) {
      throw errors.forbidden('شناسهٔ امنیتی بازی معتبر نیست.');
    }
    if (type !== 'game_completed' && type !== 'game_score') {
      if (owns.status === 'in_progress') {
        await this.attempts.update({ id: attemptId }, { lastSeenAt: new Date() });
      }
      return { accepted: true, type };
    }

    return this.dataSource.transaction(async (tx) => {
      const locked = await tx.query('SELECT id, status FROM game_attempts WHERE id = $1 FOR UPDATE', [attemptId]);
      if (!locked || !locked[0]) throw errors.notFound('این بازی پیدا نشد.');
      const fresh = await tx.findOne(GameAttempt, { where: { id: attemptId } });
      if (!fresh) throw errors.notFound('این بازی پیدا نشد.');
      if (fresh.status !== 'in_progress') {
        return { duplicate: true, status: fresh.status, result: this.studentResultPayload(fresh) };
      }
      if (fresh.expiresAt && new Date(fresh.expiresAt).getTime() <= Date.now()) {
        throw errors.expired('زمان این بازی به پایان رسیده است.');
      }
      const snapshot = fresh.snapshot as Snapshot;
      if (snapshot.format !== 'html5') throw errors.validation('این بازی بستهٔ HTML5 ندارد.');
      const resultMode = snapshot.resultMode === 'self_reported' ? 'self_reported' : 'none';
      const now = new Date();
      const durationSeconds = Math.max(0, Math.round((now.getTime() - new Date(fresh.startedAt).getTime()) / 1000));

      let score: number | null = null;
      let maxScore: number | null = null;
      if (resultMode === 'self_reported') {
        const reportedMax = Math.round(Math.min(1000, Math.max(1, num(body?.maxScore, 100))));
        const reportedScore = num(body?.score, 0);
        if (!Number.isFinite(reportedScore) || reportedScore < 0) throw errors.validation('امتیاز ارسال‌شده معتبر نیست.');
        maxScore = reportedMax;
        score = Math.min(reportedMax, reportedScore);
      }
      const result = {
        format: 'html5',
        trust: resultMode,
        source: 'bridge',
        type: type,
        score: score,
        maxScore: maxScore,
        durationSeconds: durationSeconds,
        summary: text(body?.summary, 1000),
        completedAt: now.toISOString()
      };
      await tx.update(
        GameAttempt,
        { id: attemptId },
        {
          status: 'submitted',
          completedAt: now,
          lastSeenAt: now,
          durationSeconds,
          score: score == null ? null : String(score),
          maxScore: maxScore == null ? null : String(maxScore),
          result,
          updatedAt: now
        }
      );
      await this.audit.record({
        workspaceId: fresh.workspaceId,
        actorStudentId: studentId,
        action: 'game.attempt.finished',
        entity: 'game_attempt',
        entityId: attemptId,
        metadata: { format: 'html5', trust: resultMode, score }
      });
      const saved = await tx.findOne(GameAttempt, { where: { id: attemptId } });
      return { duplicate: false, status: 'submitted', result: this.studentResultPayload(saved || fresh) };
    });
  }

  async finishAttempt(studentId: string, attemptId: string, token?: string) {
    await this.requireStudent(studentId);
    const outcome = await this.finalizeAttempt(attemptId, studentId, token);
    return {
      duplicate: outcome.duplicate,
      expired: outcome.expired,
      attemptId: outcome.attempt.id,
      status: outcome.attempt.status,
      result: this.studentResultPayload(outcome.attempt)
    };
  }

  async getStudentResult(studentId: string, attemptId: string) {
    const attempt = await this.requireOwnedAttempt(studentId, attemptId);
    const state = await this.expireIfNeeded(attempt);
    const fresh = state.attempt;
    if (fresh.status === 'in_progress') {
      return { completed: false, status: 'in_progress', attemptId: fresh.id };
    }
    return Object.assign({ completed: true }, this.studentResultPayload(fresh));
  }

  // ------------------------------------------------------------------ internals

  private assertOwner(userId: string, game: Game) {
    if (game.ownerUserId !== userId) throw errors.forbidden('فقط سازندهٔ این بازی می‌تواند آن را تغییر دهد.');
  }

  private async findAccessibleGame(userId: string, id: string): Promise<Game> {
    const game = await this.games.findOne({ where: { id } });
    if (!game) throw errors.notFound('بازی پیدا نشد.');
    try {
      await this.access.requireMember(userId, game.workspaceId);
      return game;
    } catch (error) {
      if ((error as any)?.code === 'FORBIDDEN' && game.visibility === 'shared' && game.status === 'published') return game;
      throw error;
    }
  }

  private gameView(row: Game, userId: string, options: { content?: boolean } = {}) {
    const content = (row.content || {}) as any;
    const stages = Array.isArray(content.stages) ? content.stages : [];
    const view: any = {
      id: row.id,
      workspaceId: row.workspaceId,
      title: row.title,
      description: row.description,
      grade: row.grade,
      subject: row.subject,
      chapter: row.chapter,
      topic: row.topic,
      type: row.gameType,
      typeLabel: G.typeLabel(row.gameType),
      format: row.format === 'html5' ? 'html5' : 'native',
      formatLabel: row.format === 'html5' ? G.FORMAT_LABELS.html5 : G.FORMAT_LABELS.native,
      resultMode: row.resultMode || 'server_verified',
      resultModeLabel: G.resultModeLabel(row.resultMode),
      packageId: row.packageId || null,
      difficulty: row.difficulty,
      instructions: row.instructions,
      estimatedMinutes: row.estimatedMinutes,
      coverImage: row.coverImage,
      visibility: row.visibility,
      status: row.status,
      version: row.version,
      publishedVersion: row.publishedVersion,
      publishedAt: iso(row.publishedAt),
      stageCount: stages.length,
      totalPoints: U.roundTo(U.sum(stages, (stage: any) => num(stage.points)), 2),
      settings: row.settings || {},
      isHtml5: row.format === 'html5',
      isOwner: row.ownerUserId === userId,
      isShared: row.visibility === 'shared',
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt)
    };
    if (options.content) view.content = { stages };
    return view;
  }

  private legacyGameView(row: WorkspaceGame) {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      title: row.title,
      subject: row.subject,
      grade: row.grade,
      description: row.description,
      status: row.status,
      legacy: true,
      createdAt: iso(row.createdAt)
    };
  }

  private assignmentView(row: GameAssignment, attempts: GameAttempt[], assignedCount?: number) {
    const snapshot = row.snapshot as Snapshot;
    const started = new Set(attempts.map((attempt) => attempt.studentId));
    const completed = new Set(attempts.filter((attempt) => attempt.status !== 'in_progress').map((attempt) => attempt.studentId));
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      gameId: row.gameId,
      gameVersion: row.gameVersion,
      title: row.title || snapshot.title,
      type: snapshot.type,
      typeLabel: G.typeLabel(snapshot.type),
      format: snapshot.format === 'html5' ? 'html5' : 'native',
      resultMode: snapshot.resultMode || 'server_verified',
      resultModeLabel: G.resultModeLabel(snapshot.resultMode),
      subject: snapshot.subject,
      grade: snapshot.grade,
      stageCount: (snapshot.stages || []).length,
      totalPoints: num(snapshot.totalPoints),
      classIds: Array.isArray(row.classIds) ? row.classIds : [],
      studentIds: Array.isArray(row.studentIds) ? row.studentIds : [],
      startAt: iso(row.startAt),
      endAt: iso(row.endAt),
      maxAttempts: row.allowReplay ? row.maxAttempts : 1,
      allowReplay: row.allowReplay,
      timeLimitSeconds: row.timeLimitSeconds,
      instructions: row.instructions,
      status: row.status,
      assignedCount: assignedCount == null ? 0 : assignedCount,
      startedCount: started.size,
      completedCount: completed.size,
      attemptCount: attempts.length,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt)
    };
  }

  private async requireStudent(studentId: string): Promise<Student> {
    const student = await this.students.findOne({ where: { id: studentId } });
    if (!student || student.status !== 'active') throw errors.unauthorized('حساب دانش‌آموز فعال نیست.');
    return student;
  }

  private async requireOwnedAttempt(studentId: string, attemptId: string): Promise<GameAttempt> {
    const attempt = await this.attempts.findOne({ where: { id: attemptId } });
    if (!attempt) throw errors.notFound('این بازی پیدا نشد.');
    if (attempt.studentId !== studentId) throw errors.forbidden('این بازی متعلق به شما نیست.');
    return attempt;
  }

  private isEligible(assignment: GameAssignment, studentId: string, contexts: Array<{ workspaceId: string; classId: string | null }>): boolean {
    return eligibleFor(
      { workspaceId: assignment.workspaceId, studentIds: assignment.studentIds, classIds: assignment.classIds },
      studentId,
      contexts
    );
  }

  private rosterIds(assignment: GameAssignment, students: Student[]): string[] {
    const studentIds = Array.isArray(assignment.studentIds) ? assignment.studentIds : [];
    const classIds = Array.isArray(assignment.classIds) ? assignment.classIds : [];
    return students
      .filter((student) => studentIds.includes(student.id) || (!!student.classId && classIds.includes(student.classId)))
      .map((student) => student.id);
  }

  private async rosterFor(assignment: GameAssignment): Promise<Student[]> {
    const students = await this.students.find({ where: { workspaceId: assignment.workspaceId } });
    const attemptStudents = new Set(
      (await this.attempts.find({ where: { assignmentId: assignment.id } })).map((row) => row.studentId)
    );
    const ids = this.rosterIds(assignment, students);
    return students.filter((student) => ids.includes(student.id) && (student.status === 'active' || attemptStudents.has(student.id)));
  }

  private async classNameMap(workspaceId: string): Promise<Map<string, string>> {
    const rows = await this.classes.find({ where: { workspaceId } });
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  private async attemptView(attempt: GameAttempt) {
    const snapshot = attempt.snapshot as Snapshot;
    const now = new Date();
    const remaining = attempt.expiresAt ? Math.max(0, Math.round((new Date(attempt.expiresAt).getTime() - now.getTime()) / 1000)) : null;
    return {
      id: attempt.id,
      status: attempt.status,
      attemptNumber: attempt.attemptNumber,
      startedAt: iso(attempt.startedAt),
      expiresAt: iso(attempt.expiresAt),
      remainingSeconds: remaining,
      serverNow: now.toISOString(),
      game: G.toStudentSnapshot(snapshot),
      answers: attempt.answers || {},
      totalPoints: num(snapshot.totalPoints),
      html5: snapshot.format === 'html5'
        ? {
            packageId: snapshot.packageId,
            entryPath: snapshot.entryPath || 'index.html',
            resultMode: snapshot.resultMode || 'none',
            nonce: attempt.bridgeNonce,
            contentUrl:
              attempt.contentToken && snapshot.packageId
                ? this.packageService.contentUrl(attempt.contentToken, snapshot.entryPath || 'index.html')
                : null
          }
        : null
    };
  }

  /** Re-issues the iframe capability token (and nonce) of a resumed attempt. */
  private async refreshAttemptToken(attempt: GameAttempt): Promise<GameAttempt> {
    const snapshot = attempt.snapshot as Snapshot;
    if (snapshot.format !== 'html5' || !snapshot.packageId) return attempt;
    const patch: any = {};
    if (!attempt.bridgeNonce) {
      patch.bridgeNonce = randomToken(24);
      attempt.bridgeNonce = patch.bridgeNonce;
    }
    const issued = await this.packageService.issueToken({
      packageId: snapshot.packageId,
      studentId: attempt.studentId,
      attemptId: attempt.id,
      minutes: 1440
    });
    patch.contentToken = issued.token;
    attempt.contentToken = issued.token;
    await this.attempts.update({ id: attempt.id }, patch);
    return attempt;
  }

  /** Server-authoritative expiry; finalizes exactly once. */
  private async expireIfNeeded(attempt: GameAttempt): Promise<{ expired: boolean; attempt: GameAttempt }> {
    if (attempt.status !== 'in_progress') return { expired: false, attempt };
    if (!attempt.expiresAt || new Date(attempt.expiresAt).getTime() > Date.now()) {
      await this.attempts.update({ id: attempt.id }, { lastSeenAt: new Date() });
      return { expired: false, attempt };
    }
    const outcome = await this.finalizeAttempt(attempt.id, attempt.studentId, null);
    return { expired: outcome.attempt.status === 'expired', attempt: outcome.attempt };
  }

  /**
   * Locks the attempt row, grades the stored answers and writes the final
   * record. Running twice returns the same record instead of regrading, which
   * is what makes reconnects and double taps safe.
   */
  private async finalizeAttempt(attemptId: string, studentId: string, token?: string) {
    return this.dataSource.transaction(async (tx) => {
      const locked = await tx.query('SELECT * FROM game_attempts WHERE id = $1 FOR UPDATE', [attemptId]);
      const row = locked && locked[0];
      if (!row) throw errors.notFound('این بازی پیدا نشد.');
      if (row.student_id !== studentId) throw errors.forbidden('این بازی متعلق به شما نیست.');
      const fresh = await tx.findOne(GameAttempt, { where: { id: attemptId } });
      if (!fresh) throw errors.notFound('این بازی پیدا نشد.');
      if (fresh.status !== 'in_progress') return { duplicate: true, expired: fresh.status === 'expired', attempt: fresh };

      const now = new Date();
      const expired = !!fresh.expiresAt && new Date(fresh.expiresAt).getTime() <= now.getTime();
      const snapshot = fresh.snapshot as Snapshot;
      const startedAt = new Date(fresh.startedAt).getTime();
      const durationSeconds = Math.max(0, Math.round((now.getTime() - startedAt) / 1000));
      const isHtml5 = snapshot.format === 'html5';
      const graded = isHtml5 ? null : G.gradeAttempt(snapshot, fresh.answers || {});
      const result = isHtml5
        ? {
            format: 'html5',
            trust: snapshot.resultMode === 'self_reported' ? 'self_reported' : 'none',
            source: 'manual',
            score: null,
            maxScore: null,
            durationSeconds,
            finishedAt: now.toISOString(),
            expired
          }
        : {
            gameTitle: snapshot.title,
            totalPoints: num(snapshot.totalPoints),
            score: graded.score,
            maxScore: graded.maxScore,
            percentage: graded.maxScore > 0 ? U.roundTo((graded.score / graded.maxScore) * 100, 1) : 0,
            correctCount: graded.correctCount,
            incorrectCount: graded.incorrectCount,
            unansweredCount: graded.unansweredCount,
            stages: graded.stages,
            finishedAt: now.toISOString(),
            expired
          };
      await tx.update(
        GameAttempt,
        { id: attemptId },
        {
          status: expired ? 'expired' : 'submitted',
          completedAt: now,
          lastSeenAt: now,
          score: graded ? String(graded.score) : null,
          maxScore: graded ? String(graded.maxScore) : null,
          correctCount: graded ? graded.correctCount : null,
          incorrectCount: graded ? graded.incorrectCount : null,
          unansweredCount: graded ? graded.unansweredCount : null,
          durationSeconds,
          result,
          finalizeToken: token ? String(token).slice(0, 80) : fresh.finalizeToken,
          updatedAt: now
        }
      );
      await this.audit.record({
        workspaceId: fresh.workspaceId,
        actorStudentId: studentId,
        action: 'game.attempt.finished',
        entity: 'game_attempt',
        entityId: attemptId,
        metadata: { expired, score: graded ? graded.score : null, maxScore: graded ? graded.maxScore : null }
      });
      const saved = await tx.findOne(GameAttempt, { where: { id: attemptId } });
      return { duplicate: false, expired, attempt: saved || fresh };
    });
  }

  private studentResultPayload(attempt: GameAttempt) {
    const snapshot = attempt.snapshot as Snapshot;
    const showScore = (snapshot.settings || {}).showScore !== false;
    if (attempt.status === 'in_progress') return { status: 'in_progress', showScore };
    const result = (attempt.result || {}) as any;
    if (snapshot.format === 'html5') {
      const resultMode = snapshot.resultMode === 'self_reported' ? 'self_reported' : 'none';
      if (resultMode === 'none') {
        return {
          status: attempt.status,
          format: 'html5',
          resultMode: 'none',
          showScore: false,
          completed: true,
          durationSeconds: attempt.durationSeconds,
          message: 'بازی کامل شد. این بازی امتیاز ندارد و شرکت شما ثبت شده است.'
        };
      }
      const score = num(result.score);
      const maxScore = num(result.maxScore);
      return {
        status: attempt.status,
        format: 'html5',
        resultMode: 'self_reported',
        trust: 'self_reported',
        selfReported: true,
        showScore: true,
        completed: true,
        attemptNumber: attempt.attemptNumber,
        score,
        maxScore,
        percentage: maxScore > 0 ? U.roundTo((score / maxScore) * 100, 1) : 0,
        durationSeconds: attempt.durationSeconds,
        summary: result.summary || '',
        message: 'این امتیاز توسط خود بازی گزارش شده و توسط سرور تأیید نشده است.'
      };
    }
    if (!showScore) {
      return {
        status: attempt.status,
        showScore: false,
        completed: true,
        message: 'پاسخ‌های شما ثبت شد. نتیجهٔ این بازی توسط معلم اعلام می‌شود.'
      };
    }
    return {
      status: attempt.status,
      showScore: true,
      completed: true,
      attemptNumber: attempt.attemptNumber,
      score: num(result.score),
      maxScore: num(result.maxScore),
      percentage: num(result.percentage),
      correctCount: num(result.correctCount),
      incorrectCount: num(result.incorrectCount),
      unansweredCount: num(result.unansweredCount),
      durationSeconds: attempt.durationSeconds,
      stages: (Array.isArray(result.stages) ? result.stages : []).map((stage: any) => ({
        stageId: stage.stageId,
        prompt: stage.prompt,
        kind: stage.kind,
        points: num(stage.points),
        earned: num(stage.earned),
        correct: stage.correct === true,
        answered: stage.answered === true
      }))
    };
  }

  private answerLabel(stage: any, answer: unknown): string {
    if (!stage) return '';
    if (answer == null || answer === '') return '';
    if (stage.kind === 'choice') return (stage.options || [])[Number(answer)] || '';
    if (stage.kind === 'boolean') return answer === true ? 'درست' : 'نادرست';
    if (stage.kind === 'text') return String(answer);
    if (stage.kind === 'matching') {
      const pairs = stage.pairs || [];
      return pairs
        .map((pair: any) => {
          const target = (answer as any)[pair.id];
          const right = pairs.find((row: any) => row.id === target);
          return right ? pair.left + ' ← ' + right.right : '';
        })
        .filter(Boolean)
        .join('؛ ');
    }
    return '';
  }

  private correctAnswerLabel(stage: any): string {
    if (!stage) return '';
    if (stage.kind === 'choice') return (stage.options || [])[stage.correctIndex] || '';
    if (stage.kind === 'boolean') return stage.correct ? 'درست' : 'نادرست';
    if (stage.kind === 'text') return stage.answer || '';
    if (stage.kind === 'matching') return (stage.pairs || []).map((pair: any) => pair.left + ' ← ' + pair.right).join('؛ ');
    return '';
  }
}
