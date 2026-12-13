import { Body, Controller, Delete, Get, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { IsArray, IsBoolean, IsEmail, IsOptional, IsString, Length, MinLength } from 'class-validator';
import { Response } from 'express';
import { DataSource } from 'typeorm';
import { config, cookiePolicy } from '../../config';
import { ApiError, errors } from '../../common/errors';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { SessionGuard } from './session.guard';
import { AuthService } from './auth.service';
import { AuthEventsService } from './auth-events.service';
import {
  accountFailureRateLimitKey,
  createAccountFailureCounter,
  createAuthLimiter,
  createFailureLimiter,
  createRefreshLimiter,
  DbRateLimiter,
  delay,
  failedLoginRateLimitKey,
  loginDelayMs
} from './rate-limit';
import { nationalCodeHmac } from './national-code';
import { randomToken } from './password';

class RegisterTeacherDto {
  @IsString() @Length(2, 160) name: string;
  @IsEmail() email: string;
  @IsString() @MinLength(8) password: string;
  @IsOptional() @IsString() @Length(2, 160) workspaceName?: string;
}

class TeacherLoginDto {
  @IsEmail() email: string;
  @IsString() password: string;
}

class StudentLoginDto {
  /** The only sign-in contract: the global national code and the account password. */
  @IsOptional() @IsString() nationalCode?: string;
  @IsOptional() @IsString() password?: string;
  /**
   * The retired sign-in shapes are still *accepted* by this DTO so an old
   * client receives the same 401 as a wrong password instead of a 400
   * validation error. They are ignored: the service signs a student in only
   * by national code, and nothing in the codebase reads these fields.
   */
  @IsOptional() @IsString() username?: string;
  @IsOptional() @IsString() workspace?: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() pin?: string;
}

class StudentNationalCodeDto {
  @IsString() nationalCode: string;
  @IsString() password: string;
}

/**
 * The teacher's own profile. Every value is re-validated by the service: the
 * national code by its check digit and global uniqueness, the phone by the
 * Iranian mobile rule, the grade against the platform's grade list.
 */
class TeacherProfileDto {
  // The identity fields are required to *complete* the profile, but a later
  // settings card may update only the professional part: the service keeps the
  // stored identity when a field is omitted.
  @IsOptional() @IsString() @Length(2, 80) firstName?: string;
  @IsOptional() @IsString() @Length(2, 80) lastName?: string;
  @IsOptional() @IsString() nationalCode?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() @Length(0, 40) grade?: string;
  // Professional profile. Every field is optional so the first-login form and
  // the settings cards can each send only what they edit; the service validates
  // each one again and keeps the stored value when it is omitted.
  @IsOptional() @IsString() @Length(0, 120) displayName?: string;
  @IsOptional() @IsString() @Length(0, 40) username?: string;
  @IsOptional() @IsString() @Length(0, 60) province?: string;
  @IsOptional() @IsString() @Length(0, 80) city?: string;
  @IsOptional() @IsString() @Length(0, 160) schoolName?: string;
  @IsOptional() @IsString() @Length(0, 120) jobTitle?: string;
  @IsOptional() @IsArray() teachingGrades?: unknown;
  @IsOptional() @IsArray() teachingSubjects?: unknown;
  @IsOptional() @IsString() @Length(0, 600) bio?: string;
  @IsOptional() @IsArray() specialties?: unknown;
  @IsOptional() @IsString() @Length(0, 160) supportEmail?: string;
  @IsOptional() @IsString() @Length(0, 20) supportPhone?: string;
  @IsOptional() @IsString() contactVisibility?: string;
  @IsOptional() @IsBoolean() publicEnabled?: boolean;
  @IsOptional() @IsString() @Length(0, 60) publicSlug?: string;
  @IsOptional() @IsString() @Length(0, 160) publicHeadline?: string;
}

/** The standardized square image the settings screen already cropped. */
class TeacherAvatarDto {
  @IsString() data: string;
}

/** The last grade/class the teacher worked with, for the smart preselection. */
class TeacherPreferencesDto {
  @IsOptional() @IsString() defaultClassId?: string | null;
  @IsOptional() @IsString() @Length(0, 40) grade?: string;
}

class RefreshDto {
  @IsOptional() @IsString() refreshToken?: string;
}

class ChangePasswordDto {
  @IsString() currentPassword: string;
  @IsString() @MinLength(8) newPassword: string;
}

function meta(req: any) {
  return { ip: req.ip || req.socket?.remoteAddress || '', userAgent: req.headers['user-agent'] || '' };
}

/** The account identity a session-scoped authentication event belongs to. */
function identityOf(principal: Principal): { userId?: string; studentId?: string } {
  return principal.kind === 'user' ? { userId: principal.userId } : { studentId: principal.studentId };
}

/**
 * The sign-in identity of a student request. A national code is keyed by its
 * HMAC (never the raw value), so Persian/Arabic digits, spaces and separators
 * that normalize to the same code land in one bucket.
 */
function studentIdentity(dto: StudentLoginDto): string {
  // A request with no national code (the retired username or workspace+code
  // shapes) shares one bucket: every such attempt is refused anyway.
  return dto.nationalCode != null ? `nc:${nationalCodeHmac(dto.nationalCode)}` : 'nc:missing';
}

/** The per-address sign-in limiter key for a student attempt. */
export function studentLoginRateLimitKey(ip: string, dto: StudentLoginDto): string {
  return `student:${ip}:${studentIdentity(dto)}`;
}

/**
 * The account-wide failure key. It feeds the bounded sign-in delay only and is
 * never a refusal path, so an attacker can no longer lock a named victim out
 * (R10-M2). The raw national code never reaches it: the key carries the HMAC.
 */
export function studentAccountFailureKey(dto: StudentLoginDto): string {
  return accountFailureRateLimitKey(`student:${studentIdentity(dto)}`);
}

@Controller('auth')
export class AuthController {
  private readonly limiter: DbRateLimiter;
  private readonly refreshLimiter: DbRateLimiter;
  private readonly accountFailures: DbRateLimiter;
  private readonly failureLimiter: DbRateLimiter;

  constructor(
    private readonly auth: AuthService,
    private readonly events: AuthEventsService,
    dataSource: DataSource
  ) {
    this.limiter = createAuthLimiter(dataSource);
    this.refreshLimiter = createRefreshLimiter(dataSource);
    this.accountFailures = createAccountFailureCounter(dataSource);
    this.failureLimiter = createFailureLimiter(dataSource);
  }

  /**
   * Refuses a sign-in once this address has spent its failure budget, before a
   * password is verified. The budget is charged only after a credential check
   * failed (see `chargeFailure`), so a successful sign-in never consumes it.
   */
  private async assertAddressBudget(m: { ip?: string; userAgent?: string }) {
    if (await this.failureLimiter.exceeded(failedLoginRateLimitKey(m.ip || ''))) {
      await this.recordRateLimited('address', m);
      throw errors.rateLimited();
    }
  }

  /**
   * Charges the address-wide budget for a refused credential check. Only a 401
   * counts: a pending or suspended account answered a correct password, and a
   * request already refused by a limiter must not be charged twice.
   *
   * The same rejection feeds the account-wide counter, which only ever adds a
   * delay. Neither write carries the password or the raw identifier.
   */
  private async chargeFailure(error: unknown, m: { ip?: string; userAgent?: string }, accountFailureKey: string) {
    if (!(error instanceof ApiError) || error.status !== 401) return;
    try {
      await this.failureLimiter.hit(failedLoginRateLimitKey(m.ip || ''));
    } catch {
      /* the next request is refused by assertAddressBudget */
    }
    try {
      await this.accountFailures.charge(accountFailureKey);
    } catch {
      /* the delay is best-effort; the request has already been answered */
    }
  }

  /**
   * R10-M2 — a bounded delay before the password is verified. It grows with the
   * failures this address has spent on this identity, plus one step once the
   * account-wide counter is high, and is capped by `AUTH_DELAY_MAX_MS`. It never
   * refuses: the victim of a distributed attempt still signs in, only slower.
   */
  private async applyLoginDelay(sourceKey: string, accountFailureKey: string) {
    const ms = loginDelayMs(await this.limiter.count(sourceKey), await this.accountFailures.count(accountFailureKey));
    await delay(ms);
  }

  /**
   * A successful sign-in clears both counters for this source: the address's
   * budget for this identity, and the account-wide failure counter. The
   * address-wide failure budget is left alone — it is keyed on the address
   * only and is not this sign-in's to spend.
   */
  private async resetSource(sourceKey: string, accountFailureKey: string) {
    await this.limiter.reset(sourceKey);
    await this.accountFailures.reset(accountFailureKey);
  }

  @Post('teacher/register')
  async register(@Body() dto: RegisterTeacherDto, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    await this.limiter.hit(`register:${meta(req).ip}`);
    const result = await this.auth.registerTeacher(dto, meta(req));
    return this.finish(res, result);
  }

  /**
   * A throttled attempt is still a refused sign-in, so it is recorded as one.
   * The reason is an internal code and carries no identity.
   */
  private async recordRateLimited(scope: string, m: { ip?: string; userAgent?: string }) {
    await this.events.record({
      eventType: 'login.failed',
      outcome: 'failure',
      reason: 'rate_limited',
      ip: m.ip,
      userAgent: m.userAgent,
      metadata: { scope }
    });
  }

  @Post('teacher/login')
  async teacherLogin(@Body() dto: TeacherLoginDto, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    const m = meta(req);
    const email = String(dto.email || '').trim().toLowerCase();
    const key = `teacher:${m.ip}:${email}`;
    const accountKey = accountFailureRateLimitKey(`teacher:${email}`);
    try {
      await this.limiter.hit(key);
    } catch (error) {
      await this.recordRateLimited('teacher', m);
      throw error;
    }
    await this.assertAddressBudget(m);
    await this.applyLoginDelay(key, accountKey);
    let result;
    try {
      result = await this.auth.loginTeacher(dto, m);
    } catch (error) {
      await this.chargeFailure(error, m, accountKey);
      throw error;
    }
    await this.resetSource(key, accountKey);
    return this.finish(res, result);
  }

  @Post('student/login')
  async studentLogin(@Body() dto: StudentLoginDto, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    const m = meta(req);
    const key = studentLoginRateLimitKey(m.ip || '', dto);
    const accountKey = studentAccountFailureKey(dto);
    try {
      await this.limiter.hit(key);
    } catch (error) {
      await this.recordRateLimited('student', m);
      throw error;
    }
    await this.assertAddressBudget(m);
    await this.applyLoginDelay(key, accountKey);
    let result;
    try {
      result = await this.auth.loginStudent(dto, m);
    } catch (error) {
      await this.chargeFailure(error, m, accountKey);
      throw error;
    }
    await this.resetSource(key, accountKey);
    return this.finish(res, result);
  }

  /** A signed-in legacy student attaches their national code to the identity. */
  @UseGuards(SessionGuard)
  @Post('student/national-code')
  async setNationalCode(@CurrentPrincipal() principal: Principal, @Body() dto: StudentNationalCodeDto, @Req() req: any) {
    if (principal.kind !== 'student') throw errors.forbidden('این عملیات فقط برای حساب دانش‌آموزی است.');
    return this.auth.setStudentNationalCode(principal.studentId, dto.nationalCode, dto.password, meta(req));
  }

  @Post('refresh')
  async refresh(@Body() dto: RefreshDto, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    await this.refreshLimiter.hit(`refresh:${meta(req).ip}`);
    const token = dto.refreshToken || (req.cookies ? req.cookies.cmec_rt : '');
    const result = await this.auth.refresh(token, meta(req));
    return this.finish(res, result);
  }

  @UseGuards(SessionGuard)
  @Post('logout')
  async logout(@CurrentPrincipal() principal: Principal, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(identityOf(principal), principal.sessionId, meta(req));
    this.clearCookies(res);
    return { ok: true };
  }

  @UseGuards(SessionGuard)
  @Post('logout-all')
  async logoutAll(@CurrentPrincipal() principal: Principal, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    await this.auth.logoutEverywhere(identityOf(principal), meta(req));
    this.clearCookies(res);
    return { ok: true };
  }

  /**
   * The signed-in account's own authentication history (sign-ins, sign-outs,
   * expired/revoked sessions). The identity comes from the session, so a caller
   * can only ever read rows that carry their own id.
   */
  @UseGuards(SessionGuard)
  @Get('events')
  async myEvents(
    @CurrentPrincipal() principal: Principal,
    @Query('page') page: string,
    @Query('pageSize') pageSize: string
  ) {
    return this.events.forUser(identityOf(principal), { page, pageSize });
  }

  @UseGuards(SessionGuard)
  @Post('password')
  async changePassword(@CurrentPrincipal() principal: Principal, @Body() dto: ChangePasswordDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden('این عملیات فقط برای حساب‌های کاربری معلم و مدیر کل است.');
    return this.auth.changePassword(principal.userId, dto.currentPassword, dto.newPassword, meta(req), principal.sessionId);
  }

  /**
   * A student changes their own password. Teacher-initiated resets stay
   * available to the workspace that owns the identity, but a shared student is
   * never locked into a password only another teacher knows.
   */
  @UseGuards(SessionGuard)
  @Post('student/password')
  async changeStudentPassword(@CurrentPrincipal() principal: Principal, @Body() dto: ChangePasswordDto, @Req() req: any) {
    if (principal.kind !== 'student') throw errors.forbidden('این عملیات فقط برای حساب دانش‌آموزی است.');
    return this.auth.changeStudentPassword(principal.studentId, dto.currentPassword, dto.newPassword, meta(req), principal.sessionId);
  }

  @UseGuards(SessionGuard)
  @Get('me')
  async me(@CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) res: Response) {
    // A fresh CSRF token is issued on every session read, so a page reload
    // always has a usable double-submit token even if the readable cookie was
    // dropped by a proxy.
    const csrfToken = randomToken(24);
    res.cookie('cmec_csrf', csrfToken, { httpOnly: false, path: '/', ...this.sessionCookiePolicy() });
    return { ...(await this.auth.me(principal)), csrfToken };
  }

  /**
   * Completes (or edits) the signed-in teacher's own profile. The account is
   * always the session's own user; no id is accepted from the client.
   */
  @UseGuards(SessionGuard)
  @Patch('me/profile')
  async updateTeacherProfile(@CurrentPrincipal() principal: Principal, @Body() dto: TeacherProfileDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden('این عملیات فقط برای حساب معلم است.');
    return this.auth.saveTeacherProfile(principal.userId, dto, meta(req));
  }

  /**
   * Stores the signed-in teacher's own avatar. The body is one base64 image the
   * browser already cropped to the square profile size; the server re-reads its
   * real format and dimensions before saving, exactly like a student photo.
   */
  @UseGuards(SessionGuard)
  @Put('me/avatar')
  async updateTeacherAvatar(@CurrentPrincipal() principal: Principal, @Body() dto: TeacherAvatarDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden('این عملیات فقط برای حساب معلم است.');
    return this.auth.saveTeacherAvatar(principal.userId, dto, meta(req));
  }

  @UseGuards(SessionGuard)
  @Delete('me/avatar')
  async deleteTeacherAvatar(@CurrentPrincipal() principal: Principal, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden('این عملیات فقط برای حساب معلم است.');
    return this.auth.removeTeacherAvatar(principal.userId, meta(req));
  }

  /** The owner's own avatar. Anonymous access goes through the public route. */
  @UseGuards(SessionGuard)
  @Get('me/avatar')
  async getTeacherAvatar(@CurrentPrincipal() principal: Principal, @Res() res: Response) {
    if (principal.kind !== 'user') throw errors.forbidden('این عملیات فقط برای حساب معلم است.');
    const photo = await this.auth.teacherAvatar(principal.userId);
    if (!photo) throw errors.notFound('تصویر پروفایلی ثبت نشده است.');
    res.setHeader('Content-Type', photo.mime);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(photo.data);
  }

  /** Remembers the last chosen class/grade for the automatic preselection. */
  @UseGuards(SessionGuard)
  @Patch('me/preferences')
  async updateTeacherPreferences(
    @CurrentPrincipal() principal: Principal,
    @Body() dto: TeacherPreferencesDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden('این عملیات فقط برای حساب معلم است.');
    return this.auth.saveTeacherPreferences(principal.userId, dto, meta(req));
  }

  /**
   * Attributes shared by every session cookie: host-only (no `domain`),
   * `HttpOnly` on the tokens, `Secure` in production, and `SameSite=Lax` unless
   * an operator explicitly opts into a cross-site deployment. `none` forces
   * `Secure` inside `cookiePolicy`, so it can never be emitted without it.
   */
  private sessionCookiePolicy() {
    return cookiePolicy(config.cookieSameSite, config.secureDeployment);
  }

  private finish(res: Response, result: any) {
    // A pending teacher registration has no session: never set empty cookies.
    if (!result || !result.accessToken) return result;
    const policy = this.sessionCookiePolicy();
    res.cookie('cmec_at', result.accessToken, {
      httpOnly: true,
      ...policy,
      path: '/',
      expires: result.expiresAt
    });
    res.cookie('cmec_rt', result.refreshToken, {
      httpOnly: true,
      ...policy,
      path: '/api/v1/auth',
      maxAge: config.refreshTokenDays * 24 * 60 * 60 * 1000
    });
    res.cookie('cmec_csrf', result.csrfToken, {
      httpOnly: false,
      ...policy,
      path: '/'
    });
    const body: Record<string, any> = {
      csrfToken: result.csrfToken,
      expiresAt: result.expiresAt,
      ...(result.user ? { user: result.user } : {}),
      ...(result.student ? { student: result.student } : {}),
      ...(result.enrollments ? { enrollments: result.enrollments } : {}),
      ...(result.workspace !== undefined ? { workspace: result.workspace } : {})
    };
    // The tokens are already in httpOnly cookies. `AUTH_BEARER_TOKENS=0` keeps
    // them out of the body entirely (cookie-only clients), while the default
    // keeps the existing Bearer contract working during the migration.
    if (config.bearerTokensInBody) {
      body.accessToken = result.accessToken;
      body.refreshToken = result.refreshToken;
    }
    return body;
  }

  private clearCookies(res: Response) {
    res.clearCookie('cmec_at', { path: '/' });
    res.clearCookie('cmec_rt', { path: '/api/v1/auth' });
    res.clearCookie('cmec_csrf', { path: '/' });
  }
}
