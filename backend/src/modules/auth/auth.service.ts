import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Not, Repository } from 'typeorm';
import {
  ClassRoom,
  RefreshSession,
  Student,
  StudentCredential,
  TeacherProfile,
  TeacherProfilePhoto,
  User,
  Workspace,
  WorkspaceMembership
} from '../../database/entities';
import { config } from '../../config';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { FeatureFlagsService } from '../features/feature-flags.service';
import { PlatformSettingsService } from '../settings/platform-settings.service';
import { AuthEventsService } from './auth-events.service';
import { DUMMY_PASSWORD_HASH, hashSecret, randomToken, sha256, verifySecret } from './password';
import { normalizeUsername } from './student-account';
import { publicUser } from './public-user';
import { STUDENT_ROLE, permissionsForRole, roleForUser } from '../admin/permissions';
import {
  assertNationalCode,
  decryptNationalCode,
  encryptNationalCode,
  lastFour,
  nationalCodeHmac
} from './national-code';
import {
  assignNationalCode,
  findStudentByNationalCode,
  listEnrollments,
  publicStudentShape
} from './student-identity';
import {
  assertBio,
  assertCity,
  assertContactVisibility,
  assertDisplayName,
  assertJobTitle,
  assertPhone,
  isValidPhone,
  assertProvince,
  assertPublicHeadline,
  assertPublicSlug,
  assertSchoolName,
  assertSpecialties,
  assertSupportEmail,
  assertSupportPhone,
  assertTeacherGrade,
  assertTeacherUsername,
  assertTeachingGrades,
  assertTeachingSubjects,
  maskedNationalCode,
  publicTeacherProfile,
  suggestPublicSlug,
  teacherProfileComplete
} from './teacher-profile';
import { decodePhotoPart, detectImage, ImageFailure, ImageValidationError } from '../workspaces/student-photo';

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
    @InjectRepository(TeacherProfilePhoto) private readonly profilePhotos: Repository<TeacherProfilePhoto>,
    @InjectRepository(ClassRoom) private readonly classes: Repository<ClassRoom>,
    private readonly audit: AuditService,
    private readonly events: AuthEventsService,
    private readonly flags: FeatureFlagsService,
    private readonly settings: PlatformSettingsService
  ) {}

  private async hasProfilePhoto(userId: string): Promise<boolean> {
    return !!(await this.profilePhotos.findOne({ where: { userId }, select: ['userId'] }));
  }

  /**
   * A username is unique across teacher accounts. Only the owner can change
   * their own (the route is bound to the session), and the database index on
   * `lower(username)` is the final guard against a concurrent claim.
   */
  private async resolveUsername(
    userId: string,
    input: unknown,
    previous: TeacherProfile | null
  ): Promise<string | null> {
    if (input === undefined) return (previous && previous.username) || null;
    const next = assertTeacherUsername(input);
    if (!next) return null;
    if (previous && previous.username === next) return next;
    const clash = await this.teacherProfiles.findOne({ where: { username: next } });
    if (clash && clash.userId !== userId) throw errors.conflict('این نام کاربری برای حساب دیگری ثبت شده است.');
    return next;
  }

  /** Picks a free public slug from the teacher's own choice or a suggestion. */
  private async resolvePublicSlug(
    userId: string,
    input: unknown,
    previous: TeacherProfile | null,
    enabled: boolean,
    suggestion: string
  ): Promise<string | null> {
    let slug = (previous && previous.publicSlug) || null;
    const explicit = input !== undefined && String(input == null ? '' : input).trim() !== '';
    if (input !== undefined) {
      slug = explicit ? assertPublicSlug(input) : null;
    }
    if (!slug && enabled) slug = suggestion;
    if (!slug) return null;
    if (previous && previous.publicSlug === slug) return slug;
    // A teacher's own choice is never silently renamed: a clash is a conflict.
    if (explicit) {
      const clash = await this.teacherProfiles.findOne({ where: { publicSlug: slug } });
      if (clash && clash.userId !== userId) throw errors.conflict('این شناسه عمومی برای حساب دیگری ثبت شده است.');
      return slug;
    }
    // A generated suggestion may collide; pick the first free variant.
    let candidate = slug;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const clash = await this.teacherProfiles.findOne({ where: { publicSlug: candidate } });
      if (!clash || clash.userId === userId) return candidate;
      candidate = (slug + '-' + crypto.randomBytes(2).toString('hex')).slice(0, 40);
    }
    throw errors.conflict('این شناسه عمومی در دسترس نیست؛ شناسه دیگری انتخاب کنید.');
  }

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
      firstName?: string;
      lastName?: string;
      nationalCode?: string;
      phone?: string;
      grade?: string;
      displayName?: unknown;
      username?: unknown;
      province?: unknown;
      city?: unknown;
      schoolName?: unknown;
      jobTitle?: unknown;
      teachingGrades?: unknown;
      teachingSubjects?: unknown;
      bio?: unknown;
      specialties?: unknown;
      supportEmail?: unknown;
      supportPhone?: unknown;
      contactVisibility?: unknown;
      publicEnabled?: unknown;
      publicSlug?: unknown;
      publicHeadline?: unknown;
    },
    meta: Meta
  ) {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) throw errors.unauthorized();

    const previous = await this.profileFor(userId);
    // An omitted identity field keeps the stored value, so the settings cards
    // can save only the professional part without re-sending the national code.
    const firstName = String(input.firstName === undefined ? (previous && previous.firstName) || '' : input.firstName).trim();
    const lastName = String(input.lastName === undefined ? (previous && previous.lastName) || '' : input.lastName).trim();
    if (firstName.length < 2 || firstName.length > 80) throw errors.validation('نام باید بین ۲ تا ۸۰ نویسه باشد.');
    if (lastName.length < 2 || lastName.length > 80) throw errors.validation('نام خانوادگی باید بین ۲ تا ۸۰ نویسه باشد.');
    const nationalCode =
      input.nationalCode === undefined
        ? decryptNationalCode(previous ? previous.nationalCodeEnc : null)
        : assertNationalCode(input.nationalCode);
    if (!nationalCode) throw errors.validation('کد ملی را وارد کنید.');
    const phone =
      input.phone === undefined ? String((previous && previous.phone) || '') : assertPhone(input.phone);
    if (!isValidPhone(phone)) throw errors.validation('شماره تماس معتبر نیست؛ مانند ۰۹۱۲۳۴۵۶۷۸۹.');

    const hmac = nationalCodeHmac(nationalCode);
    const existing = await this.teacherProfiles.findOne({ where: { nationalCodeHmac: hmac } });
    if (existing && existing.userId !== userId) {
      throw errors.conflict('این کد ملی برای حساب دیگری ثبت شده است.');
    }
    // One national code is one identity: a code already used by a student
    // account cannot also become a teacher profile.
    const studentClash = await this.students.findOne({ where: { nationalCodeHmac: hmac } });
    if (studentClash) throw errors.conflict('این کد ملی برای حساب دانش‌آموزی ثبت شده است.');

    // A missing row (`previous` is null) reads as a missing list, not as a null
    // value: the columns are NOT NULL with an empty-array default.
    const keep = <T>(provided: unknown, fallback: T): T => (provided == null ? fallback : (provided as T));

    const grade = input.grade === undefined ? (previous && previous.grade) || '' : assertTeacherGrade(input.grade);
    const displayName =
      input.displayName === undefined ? (previous && previous.displayName) || '' : assertDisplayName(input.displayName);
    const username = await this.resolveUsername(userId, input.username, previous);
    const province = input.province === undefined ? (previous && previous.province) || '' : assertProvince(input.province);
    const city = input.city === undefined ? (previous && previous.city) || '' : assertCity(input.city);
    const schoolName =
      input.schoolName === undefined ? (previous && previous.schoolName) || '' : assertSchoolName(input.schoolName);
    const jobTitle =
      input.jobTitle === undefined ? (previous && previous.jobTitle) || '' : assertJobTitle(input.jobTitle);
    const teachingGrades =
      input.teachingGrades === undefined
        ? keep(previous && previous.teachingGrades, [])
        : assertTeachingGrades(input.teachingGrades);
    const teachingSubjects =
      input.teachingSubjects === undefined
        ? keep(previous && previous.teachingSubjects, [])
        : assertTeachingSubjects(input.teachingSubjects);
    const bio = input.bio === undefined ? (previous && previous.bio) || '' : assertBio(input.bio);
    const specialties =
      input.specialties === undefined ? keep(previous && previous.specialties, []) : assertSpecialties(input.specialties);
    const supportEmail =
      input.supportEmail === undefined ? (previous && previous.supportEmail) || '' : assertSupportEmail(input.supportEmail);
    const supportPhone =
      input.supportPhone === undefined ? (previous && previous.supportPhone) || '' : assertSupportPhone(input.supportPhone);
    const contactVisibility =
      input.contactVisibility === undefined
        ? (previous && previous.contactVisibility) || 'private'
        : assertContactVisibility(input.contactVisibility);
    const publicHeadline =
      input.publicHeadline === undefined
        ? (previous && previous.publicHeadline) || ''
        : assertPublicHeadline(input.publicHeadline);
    const publicEnabled = input.publicEnabled === undefined ? previous?.publicEnabled === true : input.publicEnabled === true;

    // Enabling the page without a slug derives one from the display name or
    // username; a teacher may always replace it with their own choice.
    if (publicEnabled && !displayName) {
      throw errors.validation('برای فعال‌کردن صفحه عمومی، ابتدا نام نمایشی را وارد کنید.');
    }
    const publicSlug = await this.resolvePublicSlug(
      userId,
      input.publicSlug,
      previous,
      publicEnabled,
      suggestPublicSlug({ ...(previous || ({} as TeacherProfile)), displayName, username }, 'teacher')
    );

    const merged = Object.assign(new TeacherProfile(), previous || {}, {
      userId,
      firstName,
      lastName,
      nationalCodeHmac: hmac,
      phone,
      displayName,
      publicEnabled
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
      defaultClassId: previous ? previous.defaultClassId : null,
      completedAt: complete ? (previous && previous.completedAt) || new Date() : null,
      displayName,
      username,
      province,
      city,
      schoolName,
      jobTitle,
      teachingGrades,
      teachingSubjects,
      bio,
      specialties,
      supportEmail,
      supportPhone,
      contactVisibility,
      publicEnabled,
      publicSlug,
      publicHeadline,
      updatedAt: new Date()
    });

    // The account's display name follows the real profile, so every existing
    // screen (topbar, workspace, exports) shows the same name.
    const fullName = (firstName + ' ' + lastName).trim();
    if (user.name !== fullName) await this.users.update({ id: userId }, { name: fullName, updatedAt: new Date() });

    const wasComplete = !!(previous && teacherProfileComplete(previous));
    const usernameChanged = (previous?.username || '') !== (username || '');
    const publicChanged = (previous?.publicEnabled === true) !== publicEnabled;
    await this.audit.record({
      actorUserId: userId,
      action: complete && !wasComplete ? 'teacher.profile.completed' : 'teacher.profile.updated',
      entity: 'user',
      entityId: userId,
      // The raw national code never reaches the audit log; only its mask.
      metadata: {
        nationalCodeChanged: !previous || previous.nationalCodeHmac !== hmac,
        nationalCodeMasked: maskedNationalCode(nationalCode),
        grade,
        usernameChanged,
        publicEnabled,
        publicChanged
      },
      ip: meta.ip
    });

    return {
      user: publicUser(await this.users.findOneOrFail({ where: { id: userId } })),
      profile: publicTeacherProfile(saved, await this.hasProfilePhoto(userId))
    };
  }

  // ---------------------------------------------------------- teacher avatar

  /**
   * Stores the standardized square avatar. The bytes are validated exactly like
   * a student photo (real format read from the header, bounded dimensions), and
   * they live only in the database: there is no file path and no public URL.
   */
  async saveTeacherAvatar(userId: string, part: unknown, meta: Meta) {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) throw errors.unauthorized();
    const messages: Record<ImageFailure, string> = {
      missing: 'انتخاب نشده است.',
      invalid: 'معتبر نیست.',
      too_large: 'باید کمتر از ۵ مگابایت باشد.',
      unsupported: 'باید تصویر JPEG، PNG یا WebP باشد.',
      corrupt: 'خراب است یا کامل بارگذاری نشده؛ فایل سالم دیگری انتخاب کنید.',
      dimensions: 'ابعاد آن بیش از حد مجاز است (حداکثر ۱۰۰۰۰ پیکسل در هر ضلع و ۴۰ مگاپیکسل).',
      mime_mismatch: 'نوع اعلام‌شده با محتوای واقعی تصویر هم‌خوان نیست.'
    };
    let decoded: { mime: string; data: Buffer };
    try {
      decoded = decodePhotoPart(part);
    } catch (error) {
      if (error instanceof ImageValidationError) {
        throw errors.validation('تصویر پروفایل ' + messages[error.reason]);
      }
      throw error;
    }
    const detected = detectImage(decoded.data);
    await this.profilePhotos.save({
      userId,
      mime: decoded.mime,
      data: decoded.data,
      size: decoded.data.length,
      width: detected.width || 0,
      height: detected.height || 0,
      updatedAt: new Date()
    });
    await this.audit.record({
      actorUserId: userId,
      action: 'teacher.avatar.updated',
      entity: 'user',
      entityId: userId,
      metadata: { mime: decoded.mime, bytes: decoded.data.length },
      ip: meta.ip
    });
    return { ok: true, hasAvatar: true };
  }

  async removeTeacherAvatar(userId: string, meta: Meta) {
    await this.profilePhotos.delete({ userId });
    await this.audit.record({
      actorUserId: userId,
      action: 'teacher.avatar.removed',
      entity: 'user',
      entityId: userId,
      ip: meta.ip
    });
    return { ok: true, hasAvatar: false };
  }

  async teacherAvatar(userId: string): Promise<TeacherProfilePhoto | null> {
    return this.profilePhotos.findOne({ where: { userId } });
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
    // The owner view always reports the avatar, exactly like `GET /auth/me`.
    return { profile: publicTeacherProfile(await this.profileFor(userId), await this.hasProfilePhoto(userId)) };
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

    // Registration policy is a server-side gate: the public form cannot create
    // an account while the flag is off or the policy is `closed`, and `open`
    // activates the account immediately instead of queueing it for approval.
    const registrationEnabled = await this.flags.isEnabled('registration.teacher');
    const policy = await this.settings.get<string>('registration.policy');
    if (!registrationEnabled || policy === 'closed') {
      throw errors.forbidden('ثبت‌نام معلمان در حال حاضر بسته است.');
    }
    const autoApprove = policy === 'open';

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
        status: autoApprove ? 'active' : 'pending',
        // Public registration can never create a platform admin.
        isPlatformAdmin: false,
        mustChangePassword: false,
        approvedAt: autoApprove ? new Date() : null
      });
      const workspace = await tx.save(Workspace, {
        name: String(input.workspaceName || '').trim() || 'فضای کاری من',
        slug,
        type: 'teacher',
        ownerUserId: user.id,
        status: autoApprove ? 'active' : 'pending'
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
      pending: !autoApprove,
      approved: autoApprove,
      message: autoApprove
        ? 'حساب شما ساخته و فعال شد. اکنون می‌توانید وارد شوید.'
        : 'درخواست ساخت حساب شما ثبت شد. پس از تأیید مدیر کل سامانه می‌توانید وارد شوید.',
      user: publicUser(created.user),
      workspace: { id: created.workspace.id, name: created.workspace.name, slug: created.workspace.slug }
    };
  }

  /**
   * Records a refused sign-in.
   *
   * The account id is attached only when the caller already proved ownership of
   * it (a wrong password is recorded without any identity), so the log itself
   * never becomes a way to tell whether an address or code exists.
   */
  private async recordLoginFailure(
    reason: string,
    meta: Meta,
    ids: { userId?: string; studentId?: string } = {}
  ): Promise<void> {
    await this.events.record({
      userId: ids.userId,
      studentId: ids.studentId,
      eventType: 'login.failed',
      outcome: 'failure',
      reason,
      ip: meta.ip,
      userAgent: meta.userAgent
    });
  }

  async loginTeacher(input: { email: string; password: string }, meta: Meta) {
    const email = String(input.email || '').trim().toLowerCase();
    const user = await this.users.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
    // An unknown address is verified against a dummy hash, so the response time
    // never reveals whether the email is registered.
    const ok = verifySecret(input.password || '', user ? user.passwordHash : DUMMY_PASSWORD_HASH);
    if (!ok || !user) {
      await this.recordLoginFailure('invalid_credentials', meta);
      throw errors.unauthorized('ایمیل یا گذرواژه نادرست است.');
    }

    // The account state is revealed only after the password proves ownership.
    if (user.status === 'pending') {
      await this.recordLoginFailure('account_pending', meta, { userId: user.id });
      throw errors.forbidden('حساب شما هنوز تأیید نشده است. پس از تأیید مدیر کل سامانه می‌توانید وارد شوید.');
    }
    if (user.status === 'rejected') {
      await this.recordLoginFailure('account_rejected', meta, { userId: user.id });
      throw errors.forbidden(
        user.rejectionReason
          ? `درخواست حساب شما رد شده است. دلیل: ${user.rejectionReason}`
          : 'درخواست حساب شما رد شده است.'
      );
    }
    if (user.status === 'suspended') {
      await this.recordLoginFailure('account_suspended', meta, { userId: user.id });
      throw errors.forbidden('حساب شما به‌طور موقت تعلیق شده است.');
    }
    if (user.status !== 'active') {
      await this.recordLoginFailure('account_inactive', meta, { userId: user.id });
      throw errors.forbidden('این حساب غیرفعال است.');
    }

    const session = await this.issue(user.id, null, null, meta);
    // Recorded only after every check passed: a failed or refused sign-in never
    // touches this value, and existing accounts start at NULL.
    await this.users.update({ id: user.id }, { lastLoginAt: new Date() });
    await this.audit.record({ actorUserId: user.id, action: 'auth.teacher.login', entity: 'user', entityId: user.id, ip: meta.ip });
    await this.events.record({
      userId: user.id,
      eventType: 'login.success',
      outcome: 'success',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { method: 'password' }
    });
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
        await this.recordLoginFailure('method_disabled', meta);
        throw errors.unauthorized('کد ملی یا رمز عبور نادرست است.');
      }
      return this.loginStudentByUsername(input.username, input.password, meta);
    }
    if (!config.studentLegacyLogin) {
      await this.recordLoginFailure('method_disabled', meta);
      throw errors.unauthorized('کد ملی یا رمز عبور نادرست است.');
    }
    return this.loginStudentLegacy(input.workspace || '', input.code || '', input.pin || '', meta);
  }

  /** The final sign-in: one global identity, keyed by the national code. */
  private async loginStudentByNationalCode(nationalCodeInput: unknown, passwordInput: unknown, meta: Meta) {
    const generic = errors.unauthorized('کد ملی یا رمز عبور نادرست است.');
    const password = String(passwordInput == null ? '' : passwordInput);
    if (!password) {
      await this.recordLoginFailure('invalid_credentials', meta);
      throw generic;
    }
    let code: string;
    try {
      code = assertNationalCode(nationalCodeInput);
    } catch (error) {
      // An invalid code and a wrong password answer identically.
      await this.recordLoginFailure('invalid_credentials', meta);
      throw generic;
    }

    const student = await findStudentByNationalCode(this.dataSource, code);
    const credential = student ? await this.credentials.findOne({ where: { studentId: student.id } }) : null;
    // Exactly one password verification runs on every path, including an
    // unknown national code. The code space is only 10^8 and its checksum is
    // public, so a fast "no such account" answer would let an attacker build a
    // census of registered students by timing each attempt. This mirrors the
    // dummy-hash rule the teacher sign-in already follows.
    const passwordOk = verifySecret(password, credential ? credential.passwordHash : DUMMY_PASSWORD_HASH);
    if (!student || !credential || !passwordOk) {
      await this.recordLoginFailure('invalid_credentials', meta);
      throw generic;
    }

    if (student.status !== 'active') {
      await this.recordLoginFailure('account_inactive', meta, { studentId: student.id });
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
    await this.events.record({
      studentId: student.id,
      eventType: 'login.success',
      outcome: 'success',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { method: 'national_code' }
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
    if (!username || !password) {
      await this.recordLoginFailure('invalid_credentials', meta);
      throw generic;
    }

    const student = await this.students
      .createQueryBuilder('s')
      .where('lower(s.username) = :username', { username })
      .getOne();
    const credential = student ? await this.credentials.findOne({ where: { studentId: student.id } }) : null;
    // Same dummy-hash rule as the national-code path: an unknown username must
    // cost the same work as a wrong password.
    const passwordOk = verifySecret(password, credential ? credential.passwordHash : DUMMY_PASSWORD_HASH);
    if (!student || !credential || !passwordOk) {
      await this.recordLoginFailure('invalid_credentials', meta);
      throw generic;
    }

    if (student.status !== 'active') {
      await this.recordLoginFailure('account_inactive', meta, { studentId: student.id });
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
    await this.events.record({
      studentId: student.id,
      eventType: 'login.success',
      outcome: 'success',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { method: 'username' }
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
    if (!workspace || workspace.status !== 'active') {
      await this.recordLoginFailure('invalid_credentials', meta);
      throw generic;
    }

    const student = await this.students.findOne({
      where: { workspaceId: workspace.id, code: String(codeInput || '').trim().toUpperCase() }
    });
    if (!student || student.status !== 'active') {
      await this.recordLoginFailure('invalid_credentials', meta);
      throw generic;
    }
    const credential = await this.credentials.findOne({ where: { studentId: student.id } });
    if (!credential || !verifySecret(String(pinInput || ''), credential.passwordHash)) {
      await this.recordLoginFailure('invalid_credentials', meta);
      throw generic;
    }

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
    await this.events.record({
      studentId: student.id,
      eventType: 'login.success',
      outcome: 'success',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { method: 'legacy' }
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
    if (!session) {
      await this.events.record({
        eventType: 'session.expired',
        outcome: 'failure',
        reason: 'unknown_token',
        ip: meta.ip,
        userAgent: meta.userAgent
      });
      throw errors.unauthorized('نشست شما معتبر نیست. دوباره وارد شوید.');
    }

    if (session.revokedAt) {
      // A rotated/revoked refresh token came back: assume theft, kill the family.
      await this.sessions.update({ familyId: session.familyId }, { revokedAt: new Date() });
      await this.events.record({
        userId: session.userId,
        studentId: session.studentId,
        eventType: 'session.revoked',
        outcome: 'failure',
        reason: 'refresh_reuse',
        ip: meta.ip,
        userAgent: meta.userAgent
      });
      throw errors.unauthorized('نشست شما باطل شده است. دوباره وارد شوید.');
    }
    if (session.refreshExpiresAt.getTime() <= Date.now()) {
      // The architecture expires a session through its refresh token; that is
      // the moment an expiry becomes a real, actionable security event.
      await this.events.record({
        userId: session.userId,
        studentId: session.studentId,
        eventType: 'session.expired',
        outcome: 'failure',
        reason: 'refresh_expired',
        ip: meta.ip,
        userAgent: meta.userAgent
      });
      throw errors.unauthorized('نشست شما منقضی شده است.');
    }

    await this.sessions.update({ id: session.id }, { revokedAt: new Date(), lastUsedAt: new Date() });
    const issued = await this.issue(session.userId, session.studentId, session.familyId, meta, session.id);
    return issued;
  }

  async logout(principal: { userId?: string; studentId?: string }, sessionId: string, meta: Meta = {}) {
    if (sessionId) await this.sessions.update({ id: sessionId }, { revokedAt: new Date() });
    await this.events.record({
      userId: principal.userId,
      studentId: principal.studentId,
      eventType: 'logout',
      outcome: 'success',
      ip: meta.ip,
      userAgent: meta.userAgent
    });
    return { ok: true };
  }

  async logoutEverywhere(principal: { userId?: string; studentId?: string }, meta: Meta = {}) {
    let revoked = 0;
    if (principal.userId) {
      revoked = (await this.sessions.update({ userId: principal.userId }, { revokedAt: new Date() })).affected || 0;
    }
    if (principal.studentId) {
      revoked = (await this.sessions.update({ studentId: principal.studentId }, { revokedAt: new Date() })).affected || 0;
    }
    await this.events.record({
      userId: principal.userId,
      studentId: principal.studentId,
      eventType: 'session.revoked',
      outcome: 'success',
      reason: 'logout_all',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { count: revoked }
    });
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
    let revoked = 0;
    if (sessionId) {
      revoked = (await this.sessions.update({ userId, id: Not(sessionId) }, { revokedAt: new Date() })).affected || 0;
    } else {
      revoked = (await this.sessions.update({ userId }, { revokedAt: new Date() })).affected || 0;
    }
    // A password change invalidates any outstanding re-authentication
    // confirmation, so a grant issued under the old password cannot be reused.
    await this.dataSource.query(
      `UPDATE admin_reauth_grants SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId]
    );
    await this.audit.record({ actorUserId: userId, action: 'auth.password.changed', entity: 'user', entityId: userId, ip: meta.ip });
    await this.events.record({
      userId,
      eventType: 'session.revoked',
      outcome: 'success',
      reason: 'password.changed',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { count: revoked }
    });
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
    let revoked = 0;
    if (sessionId) {
      revoked = (await this.sessions.update({ studentId, id: Not(sessionId) }, { revokedAt: new Date() })).affected || 0;
    } else {
      revoked = (await this.sessions.update({ studentId }, { revokedAt: new Date() })).affected || 0;
    }
    await this.audit.record({
      actorStudentId: studentId,
      action: 'auth.student.password.changed',
      entity: 'student',
      entityId: studentId,
      ip: meta.ip
    });
    await this.events.record({
      studentId,
      eventType: 'session.revoked',
      outcome: 'success',
      reason: 'password.changed',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { count: revoked }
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
        profile: publicTeacherProfile(profile, await this.hasProfilePhoto(user.id)),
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
