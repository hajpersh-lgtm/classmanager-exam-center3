import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Not, Repository } from 'typeorm';
import {
  ClassRoom,
  RefreshSession,
  Student,
  StudentCredential,
  TeacherAvatar,
  TeacherProfile,
  User,
  Workspace,
  WorkspaceMembership
} from '../../database/entities';
import { config } from '../../config';
import { errors } from '../../common/errors';
import { parseImagePayload } from '../../common/image';
import { AuditService } from '../audit/audit.service';
import { DUMMY_PASSWORD_HASH, hashSecret, randomToken, sha256, verifySecret } from './password';
import { normalizeUsername } from './student-account';
import { publicUser } from './public-user';
import { STUDENT_ROLE, permissionsForRole, roleForUser } from '../admin/permissions';
import { assertNationalCode, encryptNationalCode, lastFour, nationalCodeHmac } from './national-code';
import {
  assignNationalCode,
  findStudentByNationalCode,
  listEnrollments,
  publicStudentShape
} from './student-identity';
import {
  assertActivityType,
  assertPhone,
  assertProfileCombination,
  assertTeacherGrade,
  assertTeacherGrades,
  assertTeacherSchools,
  assertTeacherSubjects,
  maskedNationalCode,
  publicTeacherProfile,
  teacherProfileComplete
} from './teacher-profile';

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
    @InjectRepository(TeacherProfile) private readonly teacherProfiles: Repository<TeacherProfile>,
    @InjectRepository(TeacherAvatar) private readonly avatars: Repository<TeacherAvatar>,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>,
    private readonly audit: AuditService
  ) {}

  // -------------------------------------------------------- teacher profile

  /** The teacher's own profile row, or null when it was never completed. */
  async profileFor(userId: string): Promise<TeacherProfile | null> {
    return this.teacherProfiles.findOne({ where: { userId } });
  }

  async teacherProfile(userId: string) {
    return publicTeacherProfile(await this.profileFor(userId));
  }

  /**
   * Saves the authenticated teacher's own profile. Identity fields are bound to
   * the signed-in account (never a client-supplied id) and re-validated here:
   * the browser check is a convenience, not the control.
   *
   * The national code is a global identity: it must be valid, must not belong
   * to another teacher, and must not already be a student's identity.
   */
  async saveTeacherProfile(
    userId: string,
    input: {
      firstName: string;
      lastName: string;
      nationalCode: string;
      phone: string;
      grade?: string;
      activityType?: string;
      grades?: string[];
      subjects?: string[];
      schools?: string[];
    },
    meta: Meta
  ) {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) throw errors.unauthorized();

    const firstName = String(input.firstName == null ? '' : input.firstName).trim();
    const lastName = String(input.lastName == null ? '' : input.lastName).trim();
    if (firstName.length < 2 || firstName.length > 80) throw errors.validation('نام باید بین ۲ تا ۸۰ نویسه باشد.');
    if (lastName.length < 2 || lastName.length > 80) throw errors.validation('نام خانوادگی باید بین ۲ تا ۸۰ نویسه باشد.');
    const nationalCode = assertNationalCode(input.nationalCode);
    const phone = assertPhone(input.phone);

    const hmac = nationalCodeHmac(nationalCode);
    const existing = await this.teacherProfiles.findOne({ where: { nationalCodeHmac: hmac } });
    if (existing && existing.userId !== userId) {
      throw errors.conflict('این کد ملی برای حساب دیگری ثبت شده است.');
    }
    // One national code is one identity: a code already used by a student
    // account cannot also become a teacher profile.
    const studentClash = await this.students.findOne({ where: { nationalCodeHmac: hmac } });
    if (studentClash) throw errors.conflict('این کد ملی برای حساب دانش‌آموزی ثبت شده است.');

    const previous = await this.profileFor(userId);
    // The extra profile fields are edited independently: a request that omits
    // one keeps what the teacher already saved.
    const activityType =
      input.activityType === undefined ? (previous ? previous.activityType || '' : '') : assertActivityType(input.activityType);
    const grades =
      input.grades === undefined
        ? previous && Array.isArray(previous.grades)
          ? previous.grades.slice()
          : []
        : assertTeacherGrades(input.grades);
    const subjects =
      input.subjects === undefined
        ? previous && Array.isArray(previous.subjects)
          ? previous.subjects.slice()
          : []
        : assertTeacherSubjects(input.subjects);
    const schools =
      input.schools === undefined
        ? previous && Array.isArray(previous.schools)
          ? previous.schools.slice()
          : []
        : assertTeacherSchools(input.schools);
    assertProfileCombination(activityType, grades, subjects);
    // The single grade column keeps driving the class/grade preselection; it
    // follows the first chosen grade, and an explicit grade still wins when no
    // grade list is sent.
    const grade = grades.length ? grades[0] : assertTeacherGrade(input.grade);

    const merged = Object.assign(new TeacherProfile(), previous || {}, {
      userId,
      firstName,
      lastName,
      nationalCodeHmac: hmac,
      phone,
      activityType,
      grades,
      subjects,
      schools
    });
    const complete = teacherProfileComplete(merged);

    const saved = await this.teacherProfiles.save({
      userId,
      firstName,
      lastName,
      nationalCodeHmac: hmac,
      nationalCodeEnc: encryptNationalCode(nationalCode),
      nationalCodeLast4: lastFour(nationalCode),
      phone,
      grade,
      activityType,
      grades,
      subjects,
      schools,
      lastSubject: previous ? previous.lastSubject || '' : '',
      defaultClassId: previous ? previous.defaultClassId : null,
      completedAt: complete ? (previous && previous.completedAt) || new Date() : null,
      updatedAt: new Date()
    });

    // The account's display name follows the real profile, so every existing
    // screen (topbar, workspace, exports) shows the same name.
    const fullName = (firstName + ' ' + lastName).trim();
    if (user.name !== fullName) await this.users.update({ id: userId }, { name: fullName, updatedAt: new Date() });

    const wasComplete = !!(previous && teacherProfileComplete(previous));
    await this.audit.record({
      actorUserId: userId,
      action: complete && !wasComplete ? 'teacher.profile.completed' : 'teacher.profile.updated',
      entity: 'user',
      entityId: userId,
      // The raw national code never reaches the audit log; only its mask.
      metadata: {
        nationalCodeChanged: !previous || previous.nationalCodeHmac !== hmac,
        nationalCodeMasked: maskedNationalCode(nationalCode),
        grade
      },
      ip: meta.ip
    });

    return {
      user: publicUser(await this.users.findOneOrFail({ where: { id: userId } })),
      profile: publicTeacherProfile(saved)
    };
  }

  /**
   * Replaces the teacher's optional profile picture. The bytes stay in the
   * database and are only readable through the authorized colleague endpoint.
   */
  async saveTeacherAvatar(userId: string, body: any, meta: Meta) {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) throw errors.unauthorized();
    let parsed: { contentType: string; buffer: Buffer };
    try {
      parsed = parseImagePayload(body);
    } catch (error: any) {
      if (error?.message === 'UNSUPPORTED_TYPE') throw errors.validation('فرمت تصویر پشتیبانی نمی‌شود؛ JPG، PNG یا WebP بفرستید.');
      if (error?.message === 'TOO_LARGE') throw errors.validation('حجم تصویر بیش از حد مجاز است (حداکثر ۲ مگابایت).');
      throw errors.validation('فایل تصویر معتبر نیست.');
    }
    await this.avatars.save({
      userId,
      contentType: parsed.contentType,
      sizeBytes: parsed.buffer.length,
      content: parsed.buffer,
      updatedAt: new Date()
    } as any);
    await this.audit.record({
      actorUserId: userId,
      action: 'teacher.avatar.saved',
      entity: 'user',
      entityId: userId,
      metadata: { sizeBytes: parsed.buffer.length, contentType: parsed.contentType },
      ip: meta.ip
    });
    return { ok: true, sizeBytes: parsed.buffer.length, avatarUrl: '/api/v1/colleagues/' + userId + '/avatar' };
  }

  async deleteTeacherAvatar(userId: string, meta: Meta) {
    await this.avatars.delete({ userId });
    await this.audit.record({ actorUserId: userId, action: 'teacher.avatar.deleted', entity: 'user', entityId: userId, ip: meta.ip });
    return { ok: true };
  }

  /**
   * Remembers the grade/class the teacher last worked with, so the next visit
   * preselects it. The class must belong to a workspace this teacher manages.
   */
  async saveTeacherPreferences(
    userId: string,
    input: { defaultClassId?: string | null; grade?: string },
    meta: Meta
  ) {
    const previous = await this.profileFor(userId);
    if (!previous) throw errors.profileIncomplete();

    const patch: Partial<TeacherProfile> = { updatedAt: new Date() };
    if (input.grade !== undefined) patch.grade = assertTeacherGrade(input.grade);
    if (input.defaultClassId !== undefined) {
      const classId = input.defaultClassId == null || input.defaultClassId === '' ? null : String(input.defaultClassId);
      if (classId) {
        const classroom = await this.classes.findOne({ where: { id: classId } });
        if (!classroom) throw errors.validation('کلاس انتخاب‌شده پیدا نشد.');
        const workspace = await this.workspaces.findOne({ where: { id: classroom.workspaceId } });
        const owner = !!workspace && workspace.ownerUserId === userId;
        const member = owner
          ? null
          : await this.memberships.findOne({ where: { workspaceId: classroom.workspaceId, userId, status: 'active' } });
        if (!owner && !member) throw errors.forbidden('به این کلاس دسترسی ندارید.');
      }
      patch.defaultClassId = classId;
    }
    await this.teacherProfiles.update({ userId }, patch);
    return { profile: publicTeacherProfile(await this.profileFor(userId)) };
  }

  // ---------------------------------------------------------------- teachers

  /**
   * Public teacher registration. The account and its workspace are created in
   * `pending`: no session is issued and no workspace API is reachable until the
   * platform administrator approves the account. Approval is independent of
   * email ownership.
   */
  async registerTeacher(input: { name: string; email: string; password: string; workspaceName?: string }, meta: Meta) {
    const email = String(input.email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw errors.validation('ایمیل معتبر نیست.');
    if (!input.password || input.password.length < 8) throw errors.validation('گذرواژه باید حداقل ۸ نویسه باشد.');

    // Any existing account blocks re-registration, including a rejected or
    // suspended one, so the approval decision cannot be bypassed by signing up
    // again with the same address.
    const existing = await this.users.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
    if (existing) throw errors.conflict('این ایمیل قبلاً ثبت شده است.');

    const slug = await this.uniqueSlug(input.workspaceName || input.name || 'workspace');
    const passwordHash = hashSecret(input.password);

    const created = await this.dataSource.transaction(async (tx) => {
      const user = await tx.save(User, {
        name: String(input.name || '').trim() || 'معلم',
        email,
        passwordHash,
        status: 'pending',
        // Public registration can never create a platform admin.
        isPlatformAdmin: false,
        mustChangePassword: false
      });
      const workspace = await tx.save(Workspace, {
        name: String(input.workspaceName || '').trim() || 'فضای کاری من',
        slug,
        type: 'teacher',
        ownerUserId: user.id,
        status: 'pending'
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

    return {
      pending: true,
      message: 'درخواست ساخت حساب شما ثبت شد. پس از تأیید مدیر کل سامانه می‌توانید وارد شوید.',
      user: publicUser(created.user),
      workspace: { id: created.workspace.id, name: created.workspace.name, slug: created.workspace.slug }
    };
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
      const profile = await this.profileFor(user.id);
      return {
        kind: 'user',
        role,
        user: publicUser(user),
        memberships,
        permissions: permissionsForRole(role),
        mustChangePassword: user.mustChangePassword === true,
        // The client gates the teacher panel on `profile.complete`; the API
        // enforces the same rule for every workspace route.
        profile: publicTeacherProfile(profile),
        profileComplete: teacherProfileComplete(profile)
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
