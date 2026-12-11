import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  CreatorPublication,
  Exam,
  Game,
  TeacherProfile,
  TeacherProfilePhoto,
  User,
  Workspace
} from '../../database/entities';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { publicCreatorProfile } from '../auth/teacher-profile';

interface Meta {
  ip?: string;
  userAgent?: string;
}

export const PUBLICATION_KINDS = ['exam', 'game', 'note'] as const;
export const PUBLICATION_STATUSES = ['draft', 'published', 'disabled'] as const;

/** The owner's own row: everything the settings screen needs to manage it. */
function ownPublication(row: CreatorPublication) {
  return {
    id: row.id,
    kind: row.kind,
    refId: row.refId,
    title: row.title,
    summary: row.summary,
    subject: row.subject,
    grade: row.grade,
    status: row.status,
    publishedAt: row.publishedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

/**
 * The anonymous public row. It carries only curated metadata: the referenced
 * exam/game is never read here, so questions, answer keys, packages and student
 * data cannot leak through the public page.
 */
function publicPublication(row: CreatorPublication) {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    subject: row.subject,
    grade: row.grade,
    publishedAt: row.publishedAt
  };
}

function cleanText(value: unknown, label: string, max: number, required: boolean): string {
  const text = String(value == null ? '' : value).trim();
  if (required && !text) throw errors.validation(label + ' را وارد کنید.');
  if (text.length > max) throw errors.validation(label + ' بیش از حد طولانی است.');
  return text;
}

/**
 * Ownership, status transitions and the public projection of a teacher's
 * published educational content.
 *
 * The creator account is always the session's own user; no id is accepted from
 * the client for ownership. A platform administrator may moderate (edit or
 * delete) any row, which is the only path that is not the creator themselves.
 */
@Injectable()
export class CreatorService {
  constructor(
    @InjectRepository(CreatorPublication) private readonly publications: Repository<CreatorPublication>,
    @InjectRepository(TeacherProfile) private readonly profiles: Repository<TeacherProfile>,
    @InjectRepository(TeacherProfilePhoto) private readonly photos: Repository<TeacherProfilePhoto>,
    @InjectRepository(Exam) private readonly exams: Repository<Exam>,
    @InjectRepository(Game) private readonly games: Repository<Game>,
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly audit: AuditService
  ) {}

  /**
   * The account status is the authority for a public page: suspending, rejecting
   * or deleting a teacher must take their page offline even when the profile's
   * own `public_enabled` flag was never flipped.
   */
  private async ownerIsActive(userId: string): Promise<boolean> {
    const user = await this.users.findOne({ where: { id: userId }, select: ['id', 'status'] });
    return !!user && user.status === 'active';
  }

  async listOwn(userId: string) {
    const rows = await this.publications.find({ where: { ownerUserId: userId }, order: { updatedAt: 'DESC' } });
    return rows.map(ownPublication);
  }

  /**
   * A referenced exam or game must belong to the creator: either they created
   * the row itself, or they own the workspace it lives in. A workspace they are
   * merely a member of is not enough to publish it as their own content.
   */
  private async assertReferenceOwned(userId: string, kind: string, refId: string) {
    if (kind === 'note') {
      if (refId) throw errors.validation('محتوای آزاد نباید به آزمون یا بازی متصل باشد.');
      return;
    }
    if (kind === 'exam') {
      const exam = await this.exams.findOne({ where: { id: refId } });
      if (!exam) throw errors.validation('آزمون انتخاب‌شده پیدا نشد.');
      if (exam.createdBy === userId) return;
      const workspace = await this.workspaces.findOne({ where: { id: exam.workspaceId } });
      if (workspace && workspace.ownerUserId === userId) return;
      throw errors.forbidden('فقط آزمون ساخته‌شده توسط خودتان یا فضای کاری خودتان قابل انتشار است.');
    }
    if (kind === 'game') {
      const game = await this.games.findOne({ where: { id: refId } });
      if (!game) throw errors.validation('بازی انتخاب‌شده پیدا نشد.');
      if (game.ownerUserId === userId || game.createdBy === userId) return;
      const workspace = await this.workspaces.findOne({ where: { id: game.workspaceId } });
      if (workspace && workspace.ownerUserId === userId) return;
      throw errors.forbidden('فقط بازی ساخته‌شده توسط خودتان یا فضای کاری خودتان قابل انتشار است.');
    }
    throw errors.validation('نوع محتوا معتبر نیست.');
  }

  async create(userId: string, input: Record<string, unknown>, meta: Meta) {
    const kind = String(input.kind == null ? 'note' : input.kind).trim();
    if ((PUBLICATION_KINDS as readonly string[]).indexOf(kind) < 0) throw errors.validation('نوع محتوا معتبر نیست.');
    const title = cleanText(input.title, 'عنوان', 200, true);
    if (title.length < 2) throw errors.validation('عنوان باید حداقل ۲ نویسه باشد.');
    const refId = String(input.refId == null ? '' : input.refId).trim() || null;
    if (kind !== 'note' && !refId) throw errors.validation('برای انتشار آزمون یا بازی، آن را انتخاب کنید.');
    if (refId) await this.assertReferenceOwned(userId, kind, refId);

    const row = await this.publications.save({
      ownerUserId: userId,
      kind,
      refId,
      title,
      summary: cleanText(input.summary, 'خلاصه', 600, false),
      subject: cleanText(input.subject, 'درس', 120, false),
      grade: cleanText(input.grade, 'پایه', 60, false),
      status: 'draft',
      publishedAt: null,
      updatedAt: new Date()
    });
    await this.audit.record({
      actorUserId: userId,
      action: 'creator.content.created',
      entity: 'creator_publication',
      entityId: row.id,
      metadata: { kind, refId },
      ip: meta.ip
    });
    return ownPublication(row);
  }

  /** The owner (or a platform administrator) may read one row. */
  private async findManaged(userId: string, id: string, isAdmin: boolean): Promise<CreatorPublication> {
    const row = await this.publications.findOne({ where: { id } });
    if (!row) throw errors.notFound('این محتوا پیدا نشد.');
    if (row.ownerUserId !== userId && !isAdmin) throw errors.notFound('این محتوا پیدا نشد.');
    return row;
  }

  async update(userId: string, id: string, input: Record<string, unknown>, isAdmin: boolean, meta: Meta) {
    const row = await this.findManaged(userId, id, isAdmin);
    const kind = input.kind === undefined ? row.kind : String(input.kind).trim();
    if ((PUBLICATION_KINDS as readonly string[]).indexOf(kind) < 0) throw errors.validation('نوع محتوا معتبر نیست.');
    const refId = input.refId === undefined ? row.refId : String(input.refId == null ? '' : input.refId).trim() || null;
    if (input.kind !== undefined || input.refId !== undefined) {
      // Only the creator's own reference is acceptable, even for an admin edit:
      // moderation changes metadata, it never attaches someone else's content.
      if (refId) await this.assertReferenceOwned(row.ownerUserId, kind, refId);
      if (kind !== 'note' && !refId) throw errors.validation('برای انتشار آزمون یا بازی، آن را انتخاب کنید.');
    }
    const patch: Partial<CreatorPublication> = {
      kind,
      refId,
      updatedAt: new Date()
    };
    if (input.title !== undefined) {
      patch.title = cleanText(input.title, 'عنوان', 200, true);
      if (patch.title.length < 2) throw errors.validation('عنوان باید حداقل ۲ نویسه باشد.');
    }
    if (input.summary !== undefined) patch.summary = cleanText(input.summary, 'خلاصه', 600, false);
    if (input.subject !== undefined) patch.subject = cleanText(input.subject, 'درس', 120, false);
    if (input.grade !== undefined) patch.grade = cleanText(input.grade, 'پایه', 60, false);
    if (input.status !== undefined) {
      const status = String(input.status).trim();
      // `published` is only reachable through the publish action, which
      // re-checks ownership; an update may only withdraw or disable.
      if (status !== 'draft' && status !== 'disabled') throw errors.validation('وضعیت انتخاب‌شده معتبر نیست.');
      patch.status = status;
      if (status === 'draft') patch.publishedAt = null;
    }
    await this.publications.update({ id: row.id }, patch);
    await this.audit.record({
      actorUserId: userId,
      action: 'creator.content.updated',
      entity: 'creator_publication',
      entityId: row.id,
      metadata: { status: patch.status, admin: isAdmin && row.ownerUserId !== userId },
      ip: meta.ip
    });
    return ownPublication(await this.publications.findOneOrFail({ where: { id: row.id } }));
  }

  async publish(userId: string, id: string, isAdmin: boolean, meta: Meta) {
    const row = await this.findManaged(userId, id, isAdmin);
    if (row.refId) await this.assertReferenceOwned(row.ownerUserId, row.kind, row.refId);
    if (!row.title.trim()) throw errors.validation('برای انتشار، عنوان لازم است.');
    await this.publications.update(
      { id: row.id },
      { status: 'published', publishedAt: row.publishedAt || new Date(), updatedAt: new Date() }
    );
    await this.audit.record({
      actorUserId: userId,
      action: 'creator.content.published',
      entity: 'creator_publication',
      entityId: row.id,
      metadata: { kind: row.kind },
      ip: meta.ip
    });
    return ownPublication(await this.publications.findOneOrFail({ where: { id: row.id } }));
  }

  async unpublish(userId: string, id: string, isAdmin: boolean, meta: Meta) {
    const row = await this.findManaged(userId, id, isAdmin);
    await this.publications.update({ id: row.id }, { status: 'draft', publishedAt: null, updatedAt: new Date() });
    await this.audit.record({
      actorUserId: userId,
      action: 'creator.content.unpublished',
      entity: 'creator_publication',
      entityId: row.id,
      ip: meta.ip
    });
    return ownPublication(await this.publications.findOneOrFail({ where: { id: row.id } }));
  }

  async remove(userId: string, id: string, isAdmin: boolean, meta: Meta) {
    const row = await this.findManaged(userId, id, isAdmin);
    await this.publications.delete({ id: row.id });
    await this.audit.record({
      actorUserId: userId,
      action: 'creator.content.deleted',
      entity: 'creator_publication',
      entityId: row.id,
      metadata: { admin: isAdmin && row.ownerUserId !== userId },
      ip: meta.ip
    });
    return { ok: true };
  }

  /**
   * The anonymous public page. A disabled or missing page is a plain 404: the
   * public API never reveals that an account exists but chose not to publish.
   */
  async publicPage(rawSlug: string) {
    const slug = String(rawSlug || '').trim().toLowerCase();
    if (!slug) throw errors.notFound('صفحه عمومی پیدا نشد.');
    const profile = await this.profiles.findOne({ where: { publicSlug: slug } });
    if (!profile || profile.publicEnabled !== true) throw errors.notFound('صفحه عمومی پیدا نشد.');
    if (!(await this.ownerIsActive(profile.userId))) throw errors.notFound('صفحه عمومی پیدا نشد.');
    const photo = await this.photos.findOne({ where: { userId: profile.userId }, select: ['userId'] });
    const items = await this.publications.find({
      where: { ownerUserId: profile.userId, status: 'published' },
      order: { publishedAt: 'DESC' },
      take: 100
    });
    return {
      profile: publicCreatorProfile(profile, !!photo),
      items: items.map(publicPublication)
    };
  }

  /** The avatar is only readable while the public page is enabled. */
  async publicAvatar(rawSlug: string) {
    const slug = String(rawSlug || '').trim().toLowerCase();
    if (!slug) return null;
    const profile = await this.profiles.findOne({ where: { publicSlug: slug } });
    if (!profile || profile.publicEnabled !== true) return null;
    if (!(await this.ownerIsActive(profile.userId))) return null;
    return this.photos.findOne({ where: { userId: profile.userId } });
  }
}
