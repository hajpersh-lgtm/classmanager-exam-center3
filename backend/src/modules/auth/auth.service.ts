import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { RefreshSession, Student, StudentCredential, User, Workspace, WorkspaceMembership } from '../../database/entities';
import { config } from '../../config';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { hashSecret, randomToken, sha256, verifySecret } from './password';

interface Meta {
  ip?: string;
  userAgent?: string;
}

export interface IssuedSession {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  expiresAt: Date;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(WorkspaceMembership) private readonly memberships: Repository<WorkspaceMembership>,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(StudentCredential) private readonly credentials: Repository<StudentCredential>,
    @InjectRepository(RefreshSession) private readonly sessions: Repository<RefreshSession>,
    private readonly audit: AuditService
  ) {}

  // ---------------------------------------------------------------- teachers

  async registerTeacher(input: { name: string; email: string; password: string; workspaceName?: string }, meta: Meta) {
    const email = String(input.email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw errors.validation('ایمیل معتبر نیست.');
    if (!input.password || input.password.length < 8) throw errors.validation('گذرواژه باید حداقل ۸ نویسه باشد.');

    const existing = await this.users
      .createQueryBuilder('u')
      .where('lower(u.email) = :email', { email })
      .getOne();
    if (existing) throw errors.conflict('این ایمیل قبلاً ثبت شده است.');

    const slug = await this.uniqueSlug(input.workspaceName || input.name || 'workspace');
    const passwordHash = hashSecret(input.password);

    const created = await this.dataSource.transaction(async (tx) => {
      const user = await tx.save(User, {
        name: String(input.name || '').trim() || 'معلم',
        email,
        passwordHash,
        status: 'active'
      });
      const workspace = await tx.save(Workspace, {
        name: String(input.workspaceName || '').trim() || 'فضای کاری من',
        slug,
        type: 'teacher',
        ownerUserId: user.id,
        status: 'active'
      });
      await tx.save(WorkspaceMembership, { workspaceId: workspace.id, userId: user.id, role: 'owner', status: 'active' });
      return { user, workspace };
    });

    await this.audit.record({
      workspaceId: created.workspace.id,
      actorUserId: created.user.id,
      action: 'auth.teacher.registered',
      entity: 'user',
      entityId: created.user.id,
      ip: meta.ip
    });

    const session = await this.issue(created.user.id, null, null, meta);
    return { user: this.publicUser(created.user), workspace: created.workspace, ...session };
  }

  async loginTeacher(input: { email: string; password: string }, meta: Meta) {
    const email = String(input.email || '').trim().toLowerCase();
    const user = await this.users.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
    const ok = user ? verifySecret(input.password || '', user.passwordHash) : false;
    if (!ok || !user) throw errors.unauthorized('ایمیل یا گذرواژه نادرست است.');
    if (user.status !== 'active') throw errors.forbidden('این حساب غیرفعال است.');

    const session = await this.issue(user.id, null, null, meta);
    await this.audit.record({ actorUserId: user.id, action: 'auth.teacher.login', entity: 'user', entityId: user.id, ip: meta.ip });
    const workspace = await this.workspaces.findOne({ where: { ownerUserId: user.id } });
    return { user: this.publicUser(user), workspace: workspace || null, ...session };
  }

  // ---------------------------------------------------------------- students

  async loginStudent(input: { workspace: string; code: string; pin: string }, meta: Meta) {
    const workspaceKey = String(input.workspace || '').trim();
    const workspace = await this.workspaces.findOne({
      where: [{ slug: workspaceKey.toLowerCase() }, { slug: workspaceKey }]
    });
    const generic = errors.unauthorized('کد دانش‌آموزی یا رمز ورود نادرست است.');
    if (!workspace || workspace.status !== 'active') throw generic;

    const student = await this.students.findOne({
      where: { workspaceId: workspace.id, code: String(input.code || '').trim().toUpperCase() }
    });
    if (!student || student.status !== 'active') throw generic;
    const credential = await this.credentials.findOne({ where: { studentId: student.id } });
    if (!credential || !verifySecret(String(input.pin || ''), credential.pinHash)) throw generic;

    const session = await this.issue(null, student.id, null, meta);
    await this.audit.record({
      workspaceId: workspace.id,
      actorStudentId: student.id,
      action: 'auth.student.login',
      entity: 'student',
      entityId: student.id,
      ip: meta.ip
    });
    return {
      student: {
        id: student.id,
        code: student.code,
        fullName: student.fullName,
        classId: student.classId,
        workspaceId: student.workspaceId
      },
      workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
      ...session
    };
  }

  // ---------------------------------------------------------------- sessions

  async refresh(refreshToken: string, meta: Meta) {
    if (!refreshToken) throw errors.unauthorized();
    const session = await this.sessions.findOne({ where: { refreshHash: sha256(refreshToken) } });
    if (!session) throw errors.unauthorized('نشست شما معتبر نیست. دوباره وارد شوید.');

    if (session.revokedAt) {
      // A rotated/revoked refresh token came back: assume theft, kill the family.
      await this.sessions.update({ familyId: session.familyId }, { revokedAt: new Date() });
      throw errors.unauthorized('نشست شما باطل شده است. دوباره وارد شوید.');
    }
    if (session.refreshExpiresAt.getTime() <= Date.now()) throw errors.unauthorized('نشست شما منقضی شده است.');

    await this.sessions.update({ id: session.id }, { revokedAt: new Date(), lastUsedAt: new Date() });
    const issued = await this.issue(session.userId, session.studentId, session.familyId, meta, session.id);
    return issued;
  }

  async logout(sessionId: string) {
    if (sessionId) await this.sessions.update({ id: sessionId }, { revokedAt: new Date() });
    return { ok: true };
  }

  async logoutEverywhere(principal: { userId?: string; studentId?: string }) {
    if (principal.userId) await this.sessions.update({ userId: principal.userId }, { revokedAt: new Date() });
    if (principal.studentId) await this.sessions.update({ studentId: principal.studentId }, { revokedAt: new Date() });
    return { ok: true };
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string, meta: Meta) {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) throw errors.unauthorized();
    if (!verifySecret(currentPassword || '', user.passwordHash)) throw errors.validation('گذرواژه فعلی نادرست است.');
    if (!newPassword || newPassword.length < 8) throw errors.validation('گذرواژه جدید باید حداقل ۸ نویسه باشد.');
    await this.users.update({ id: userId }, { passwordHash: hashSecret(newPassword), updatedAt: new Date() });
    await this.sessions.update({ userId }, { revokedAt: new Date() });
    await this.audit.record({ actorUserId: userId, action: 'auth.password.changed', entity: 'user', entityId: userId, ip: meta.ip });
    return { ok: true };
  }

  async me(principal: { kind: string; userId?: string; studentId?: string }) {
    if (principal.kind === 'user' && principal.userId) {
      const user = await this.users.findOne({ where: { id: principal.userId } });
      if (!user) throw errors.unauthorized();
      const memberships = await this.memberships.find({ where: { userId: user.id, status: 'active' } });
      return { kind: 'user', user: this.publicUser(user), memberships };
    }
    const student = await this.students.findOne({ where: { id: principal.studentId! } });
    if (!student) throw errors.unauthorized();
    return {
      kind: 'student',
      student: {
        id: student.id,
        code: student.code,
        fullName: student.fullName,
        classId: student.classId,
        workspaceId: student.workspaceId
      }
    };
  }

  // ---------------------------------------------------------------- helpers

  private async issue(
    userId: string | null,
    studentId: string | null,
    familyId: string | null,
    meta: Meta,
    rotatedFrom: string | null = null
  ): Promise<IssuedSession> {
    const accessToken = randomToken(32);
    const refreshToken = randomToken(48);
    const csrfToken = randomToken(24);
    const now = Date.now();
    const expiresAt = new Date(now + config.accessTokenMinutes * 60 * 1000);
    const refreshExpiresAt = new Date(now + config.refreshTokenDays * 24 * 60 * 60 * 1000);

    await this.sessions.insert({
      familyId: familyId || crypto.randomUUID(),
      userId,
      studentId,
      accessHash: sha256(accessToken),
      refreshHash: sha256(refreshToken),
      rotatedFrom,
      userAgent: (meta.userAgent || '').slice(0, 400),
      ip: (meta.ip || '').slice(0, 64),
      expiresAt,
      refreshExpiresAt
    });

    return { accessToken, refreshToken, csrfToken, expiresAt };
  }

  private publicUser(user: User) {
    return { id: user.id, name: user.name, email: user.email, status: user.status, isPlatformAdmin: user.isPlatformAdmin === true };
  }

  private async uniqueSlug(name: string): Promise<string> {
    const base =
      String(name)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || `ws-${randomToken(4).toLowerCase()}`;
    let candidate = base;
    for (let i = 0; i < 5; i += 1) {
      const taken = await this.workspaces.findOne({ where: { slug: candidate } });
      if (!taken) return candidate;
      candidate = `${base}-${randomToken(2).toLowerCase()}`;
    }
    return `${base}-${Date.now().toString(36)}`;
  }
}
