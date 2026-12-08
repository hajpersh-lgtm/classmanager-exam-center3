import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Not, Repository } from 'typeorm';
import {
  RefreshSession,
  Student,
  StudentCredential,
  TeacherRegistrationRequest,
  User,
  Workspace,
  WorkspaceMembership
} from '../../database/entities';
import { config } from '../../config';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { DUMMY_PASSWORD_HASH, hashSecret, randomToken, sha256, verifySecret } from './password';
import { normalizeUsername } from './student-account';
import { publicUser } from './public-user';
import { STUDENT_ROLE, permissionsForRole, roleForUser } from '../admin/permissions';
import { assertNationalCode } from './national-code';
import {
  assignNationalCode,
  findStudentByNationalCode,
  listEnrollments,
  publicStudentShape
} from './student-identity';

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
    @InjectRepository(TeacherRegistrationRequest) private readonly registrationRequests: Repository<TeacherRegistrationRequest>,
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(WorkspaceMembership) private readonly memberships: Repository<WorkspaceMembership>,
    @InjectRepository(Student) private readonly students: Repository<Student>,
    @InjectRepository(StudentCredential) private readonly credentials: Repository<StudentCredential>,
    @InjectRepository(RefreshSession) private readonly sessions: Repository<RefreshSession>,
    private readonly audit: AuditService
  ) {}

  // ---------------------------------------------------------------- teachers

  /**
   * Public teacher registration is a *request*, never an account.
   *
   * It stores no password and no session, and it never creates a `User`, a
   * workspace or any other login material. A platform administrator reviews the
   * request and, on approval, creates the account with the initial password they
   * set (see PlatformAdminService.approveTeacherRequest).
   *
   * A duplicate is answered with the same accepted message, whether the email
   * belongs to an existing account or to a pending request: the route must not
   * become a way to discover which addresses are registered.
   */
  async requestTeacherRegistration(input: { name: string; email: string; workspaceName?: string }, meta: Meta) {
    const email = String(input.email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw errors.validation('ایمیل معتبر نیست.');
    const name = String(input.name || '').trim().slice(0, 160);
    if (name.length < 2) throw errors.validation('نام معلم را کامل وارد کنید.');
    const workspaceName = String(input.workspaceName || '').trim().slice(0, 160);

    const accepted = {
      pending: true,
      message: 'درخواست ساخت حساب شما ثبت شد. پس از تأیید مدیر کل سامانه می‌توانید وارد شوید.'
    };

    const existingUser = await this.users.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
    if (existingUser) return accepted;

    // A reviewed request (approved or rejected) also answers with the same
    // message: re-submitting must never reopen a decision, and the route must
    // not reveal which of these states an address is in.
    const existingRequest = await this.registrationRequests
      .createQueryBuilder('r')
      .where('lower(r.email) = :email', { email })
      .getOne();
    if (existingRequest) return accepted;

    let created: TeacherRegistrationRequest;
    try {
      created = await this.registrationRequests.save({ name, email, workspaceName, status: 'pending' });
    } catch (error: any) {
      // Two submissions racing on the same address: the partial unique index
      // rejects the second one, which is exactly the accepted outcome.
      if (error?.code === '23505') return accepted;
      throw error;
    }

    await this.audit.record({
      action: 'auth.teacher.registration_requested',
      entity: 'teacher_registration_request',
      entityId: created.id,
      ip: meta.ip
    });

    return { ...accepted, requestId: created.id };
  }

  async loginTeacher(input: { email: string; password: string }, meta: Meta) {
    const email = String(input.email || '').trim().toLowerCase();
    const user = await this.users.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
    // An unknown address is verified against a dummy hash, so the response time
    // never reveals whether the email is registered.
    const ok = verifySecret(input.password || '', user ? user.passwordHash : DUMMY_PASSWORD_HASH);
    if (!ok || !user) throw errors.unauthorized('ایمیل یا گذرواژه نادرست است.');

    // The account state is revealed only after the password proves ownership.
    if (user.status === 'pending') {
      throw errors.forbidden('حساب شما هنوز تأیید نشده است. پس از تأیید مدیر کل سامانه می‌توانید وارد شوید.');
    }
    if (user.status === 'rejected') {
      throw errors.forbidden(
        user.rejectionReason
          ? `درخواست حساب شما رد شده است. دلیل: ${user.rejectionReason}`
          : 'درخواست حساب شما رد شده است.'
      );
    }
    if (user.status === 'suspended') throw errors.forbidden('حساب شما به‌طور موقت تعلیق شده است.');
    if (user.status !== 'active') throw errors.forbidden('این حساب غیرفعال است.');

    const session = await this.issue(user.id, null, null, meta);
    await this.audit.record({ actorUserId: user.id, action: 'auth.teacher.login', entity: 'user', entityId: user.id, ip: meta.ip });
    const workspace = await this.workspaces.findOne({ where: { ownerUserId: user.id, status: 'active' } });
    return { user: publicUser(user), workspace: workspace || null, ...session };
  }

  // ---------------------------------------------------------------- students

  async loginStudent(
    input: { nationalCode?: string; password?: string; username?: string; workspace?: string; code?: string; pin?: string },
    meta: Meta
  ) {
    // The product contract is national code + password. The two older shapes
    // stay available only while the migration flag is on.
    if (input.nationalCode != null) {
      return this.loginStudentByNationalCode(input.nationalCode, input.password, meta);
    }
    if (input.username != null || input.password != null) {
      if (!config.studentLegacyLogin) {
        throw errors.unauthorized('کد ملی یا رمز عبور نادرست است.');
      }
      return this.loginStudentByUsername(input.username, input.password, meta);
    }
    if (!config.studentLegacyLogin) throw errors.unauthorized('کد ملی یا رمز عبور نادرست است.');
    return this.loginStudentLegacy(input.workspace || '', input.code || '', input.pin || '', meta);
  }

  /** The final sign-in: one global identity, keyed by the national code. */
  private async loginStudentByNationalCode(nationalCodeInput: unknown, passwordInput: unknown, meta: Meta) {
    const generic = errors.unauthorized('کد ملی یا رمز عبور نادرست است.');
    const password = String(passwordInput == null ? '' : passwordInput);
    if (!password) throw generic;
    let code: string;
    try {
      code = assertNationalCode(nationalCodeInput);
    } catch (error) {
      // An invalid code and a wrong password answer identically.
      throw generic;
    }

    const student = await findStudentByNationalCode(this.dataSource, code);
    if (!student) throw generic;
    const credential = await this.credentials.findOne({ where: { studentId: student.id } });
    if (!credential || !verifySecret(password, credential.passwordHash)) throw generic;

    if (student.status !== 'active') {
      throw errors.forbidden('حساب دانش‌آموزی شما غیرفعال است. برای فعال‌سازی با معلم خود تماس بگیرید.');
    }

    const session = await this.issue(null, student.id, null, meta);
    await this.students.update({ id: student.id }, { lastLoginAt: new Date() });
    await this.audit.record({
      actorStudentId: student.id,
      action: 'auth.student.login',
      entity: 'student',
      entityId: student.id,
      ip: meta.ip
    });
    return this.studentSession(student, session);
  }

  /**
   * Transitional sign-in with the teacher-chosen username. Off by default; the
   * operator enables it with STUDENT_LEGACY_LOGIN=1 only for a controlled
   * migration window while existing accounts are moved to national codes.
   */
  private async loginStudentByUsername(usernameInput: unknown, passwordInput: unknown, meta: Meta) {
    const generic = errors.unauthorized('نام کاربری یا رمز عبور نادرست است.');
    const username = normalizeUsername(usernameInput);
    const password = String(passwordInput == null ? '' : passwordInput);
    if (!username || !password) throw generic;

    const student = await this.students
      .createQueryBuilder('s')
      .where('lower(s.username) = :username', { username })
      .getOne();
    if (!student) throw generic;

    const credential = await this.credentials.findOne({ where: { studentId: student.id } });
    if (!credential || !verifySecret(password, credential.passwordHash)) throw generic;

    if (student.status !== 'active') {
      throw errors.forbidden('حساب دانش‌آموزی شما غیرفعال است. برای فعال‌سازی با معلم خود تماس بگیرید.');
    }

    const session = await this.issue(null, student.id, null, meta);
    await this.students.update({ id: student.id }, { lastLoginAt: new Date() });
    await this.audit.record({
      workspaceId: student.workspaceId || undefined,
      actorStudentId: student.id,
      action: 'auth.student.login',
      entity: 'student',
      entityId: student.id,
      metadata: { method: 'username' },
      ip: meta.ip
    });
    return this.studentSession(student, session);
  }

  /** Legacy sign-in (workspace slug + code + PIN) for accounts created before usernames. */
  private async loginStudentLegacy(workspaceInput: string, codeInput: string, pinInput: string, meta: Meta) {
    const workspaceKey = String(workspaceInput || '').trim();
    const workspace = await this.workspaces.findOne({
      where: [{ slug: workspaceKey.toLowerCase() }, { slug: workspaceKey }]
    });
    const generic = errors.unauthorized('کد دانش‌آموزی یا رمز ورود نادرست است.');
    if (!workspace || workspace.status !== 'active') throw generic;

    const student = await this.students.findOne({
      where: { workspaceId: workspace.id, code: String(codeInput || '').trim().toUpperCase() }
    });
    if (!student || student.status !== 'active') throw generic;
    const credential = await this.credentials.findOne({ where: { studentId: student.id } });
    if (!credential || !verifySecret(String(pinInput || ''), credential.passwordHash)) throw generic;

    const session = await this.issue(null, student.id, null, meta);
    await this.students.update({ id: student.id }, { lastLoginAt: new Date() });
    await this.audit.record({
      workspaceId: workspace.id,
      actorStudentId: student.id,
      action: 'auth.student.login.legacy',
      entity: 'student',
      entityId: student.id,
      ip: meta.ip
    });
    return this.studentSession(student, session);
  }

  /** One public shape for a student session, shared by every sign-in path. */
  private async studentSession(student: Student, session: IssuedSession) {
    const enrollments = await listEnrollments(this.dataSource, student.id);
    // Only an accepted membership defines the default workspace; a pending
    // request never grants access or becomes the session's workspace.
    const primary = enrollments.find((row) => row.status === 'active') || null;
    return {
      student: {
        ...publicStudentShape(student),
        code: student.code,
        username: student.username,
        classId: student.classId,
        workspaceId: primary ? primary.workspaceId : student.workspaceId
      },
      workspace: primary
        ? { id: primary.workspaceId, name: primary.workspaceName, slug: primary.workspaceSlug }
        : null,
      enrollments,
      ...session
    };
  }

  /**
   * A legacy student adds (or replaces) their national code while signed in.
   * The current password is required, so an open session alone cannot hijack
   * the identity by attaching a different code.
   */
  async setStudentNationalCode(studentId: string, nationalCode: unknown, password: unknown, meta: Meta) {
    const student = await this.students.findOne({ where: { id: studentId } });
    if (!student) throw errors.unauthorized();
    const credential = await this.credentials.findOne({ where: { studentId } });
    if (!credential || !verifySecret(String(password == null ? '' : password), credential.passwordHash)) {
      throw errors.validation('رمز عبور نادرست است.');
    }
    const code = assertNationalCode(nationalCode);
    await assignNationalCode(this.dataSource, studentId, code);
    await this.audit.record({
      actorStudentId: studentId,
      action: 'auth.student.national_code.set',
      entity: 'student',
      entityId: studentId,
      ip: meta.ip
    });
    return { ok: true, student: publicStudentShape(await this.students.findOneOrFail({ where: { id: studentId } })) };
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

  async changePassword(userId: string, currentPassword: string, newPassword: string, meta: Meta, sessionId?: string) {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) throw errors.unauthorized();
    if (!verifySecret(currentPassword || '', user.passwordHash)) throw errors.validation('گذرواژه فعلی نادرست است.');
    // The platform administrator holds every permission, so its password keeps
    // the same 12-character floor the bootstrap enforces. Ordinary teacher
    // accounts keep the existing 8-character policy.
    const isPlatformAdmin = user.isPlatformAdmin === true;
    if (!newPassword || newPassword.length < (isPlatformAdmin ? 12 : 8)) {
      throw errors.validation(
        isPlatformAdmin
          ? 'گذرواژه جدید باید حداقل ۱۲ نویسه باشد.'
          : 'گذرواژه جدید باید حداقل ۸ نویسه باشد.'
      );
    }
    if (newPassword === currentPassword) throw errors.validation('گذرواژه جدید باید با گذرواژه فعلی متفاوت باشد.');
    await this.users.update(
      { id: userId },
      { passwordHash: hashSecret(newPassword), mustChangePassword: false, updatedAt: new Date() }
    );
    // Keep the session that performed the change (so a forced first-login
    // change does not immediately sign the user out) and revoke every other one.
    if (sessionId) {
      await this.sessions.update({ userId, id: Not(sessionId) }, { revokedAt: new Date() });
    } else {
      await this.sessions.update({ userId }, { revokedAt: new Date() });
    }
    await this.audit.record({ actorUserId: userId, action: 'auth.password.changed', entity: 'user', entityId: userId, ip: meta.ip });
    return { ok: true };
  }

  /**
   * The forced first sign-in change for a provisioned teacher account. It is
   * only reachable for the signed-in account that still carries
   * `must_change_password`, so it can never be used as a generic password
   * reset for someone else.
   */
  async changeInitialPassword(userId: string, currentPassword: string, newPassword: string, meta: Meta, sessionId?: string) {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) throw errors.unauthorized();
    if (user.mustChangePassword !== true) {
      throw errors.conflict('تغییر گذرواژه اولیه برای این حساب لازم نیست.');
    }
    return this.changePassword(userId, currentPassword, newPassword, meta, sessionId);
  }

  /**
   * A student changes their own password. The current password is required, so
   * an open session on a shared device cannot silently lock the owner out.
   */
  async changeStudentPassword(studentId: string, currentPassword: string, newPassword: string, meta: Meta, sessionId?: string) {
    const student = await this.students.findOne({ where: { id: studentId } });
    if (!student) throw errors.unauthorized();
    const credential = await this.credentials.findOne({ where: { studentId } });
    if (!credential || !verifySecret(currentPassword || '', credential.passwordHash)) {
      throw errors.validation('گذرواژه فعلی نادرست است.');
    }
    if (!newPassword || newPassword.length < 8) throw errors.validation('گذرواژه جدید باید حداقل ۸ نویسه باشد.');
    if (newPassword === currentPassword) throw errors.validation('گذرواژه جدید باید با گذرواژه فعلی متفاوت باشد.');
    await this.credentials.update(
      { studentId },
      { passwordHash: hashSecret(newPassword), mustChange: false, updatedAt: new Date() }
    );
    // Keep the session that made the change, revoke every other one.
    if (sessionId) {
      await this.sessions.update({ studentId, id: Not(sessionId) }, { revokedAt: new Date() });
    } else {
      await this.sessions.update({ studentId }, { revokedAt: new Date() });
    }
    await this.audit.record({
      actorStudentId: studentId,
      action: 'auth.student.password.changed',
      entity: 'student',
      entityId: studentId,
      ip: meta.ip
    });
    return { ok: true };
  }

  async me(principal: { kind: string; userId?: string; studentId?: string }) {
    if (principal.kind === 'user' && principal.userId) {
      const user = await this.users.findOne({ where: { id: principal.userId } });
      if (!user) throw errors.unauthorized();
      const memberships = await this.memberships.find({ where: { userId: user.id, status: 'active' } });
      const role = roleForUser(user);
      return {
        kind: 'user',
        role,
        user: publicUser(user),
        memberships,
        permissions: permissionsForRole(role),
        mustChangePassword: user.mustChangePassword === true
      };
    }
    const student = await this.students.findOne({ where: { id: principal.studentId! } });
    if (!student) throw errors.unauthorized();
    const enrollments = await listEnrollments(this.dataSource, student.id);
    const active = enrollments.find((row) => row.status === 'active') || null;
    return {
      kind: 'student',
      role: STUDENT_ROLE,
      permissions: [],
      student: {
        ...publicStudentShape(student),
        code: student.code,
        username: student.username,
        classId: student.classId,
        workspaceId: active ? active.workspaceId : student.workspaceId
      },
      enrollments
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

}
