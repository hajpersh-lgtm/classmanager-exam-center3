import { Body, Controller, Get, Post, Req, Res, UseGuards } from '@nestjs/common';
import { IsEmail, IsOptional, IsString, Length, MaxLength, MinLength } from 'class-validator';
import { Response } from 'express';
import { DataSource } from 'typeorm';
import { config, cookiePolicy } from '../../config';
import { errors } from '../../common/errors';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { AllowPendingPasswordChange, SessionGuard } from './session.guard';
import { AuthService } from './auth.service';
import { createAccountLimiter, createAuthLimiter, createRefreshLimiter, DbRateLimiter } from './rate-limit';
import { nationalCodeHmac } from './national-code';
import { randomToken } from './password';

class RegisterTeacherDto {
  @IsString() @Length(2, 160) name: string;
  @IsEmail() email: string;
  /**
   * Accepted only so the current sign-up screen keeps working; it is discarded
   * before the handler runs and never stored. Public registration creates a
   * request, and the platform administrator sets the password on approval.
   */
  @IsOptional() @IsString() @MaxLength(200) password?: string;
  @IsOptional() @IsString() @Length(2, 160) workspaceName?: string;
}

class TeacherLoginDto {
  @IsEmail() email: string;
  @IsString() password: string;
}

class StudentLoginDto {
  /** Final contract: the global national code and the account password. */
  @IsOptional() @IsString() nationalCode?: string;
  @IsOptional() @IsString() password?: string;
  /** Transitional contract (STUDENT_LEGACY_LOGIN): teacher-chosen username. */
  @IsOptional() @IsString() username?: string;
  /** Legacy contract (accounts created before usernames existed). */
  @IsOptional() @IsString() workspace?: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() pin?: string;
}

class StudentNationalCodeDto {
  @IsString() nationalCode: string;
  @IsString() password: string;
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

/**
 * The sign-in identity of a student request. A national code is keyed by its
 * HMAC (never the raw value), so Persian/Arabic digits, spaces and separators
 * that normalize to the same code land in one bucket.
 */
function studentIdentity(dto: StudentLoginDto): string {
  return dto.nationalCode != null
    ? `nc:${nationalCodeHmac(dto.nationalCode)}`
    : dto.username != null
      ? String(dto.username).trim().toLowerCase()
      : `${String(dto.workspace || '').toLowerCase()}:${String(dto.code || '').toUpperCase()}`;
}

/** The per-address sign-in limiter key for a student attempt. */
export function studentLoginRateLimitKey(ip: string, dto: StudentLoginDto): string {
  return `student:${ip}:${studentIdentity(dto)}`;
}

/** The same identity without the address, for the distributed-attempt window. */
export function studentAccountRateLimitKey(dto: StudentLoginDto): string {
  return `student:acct:${studentIdentity(dto)}`;
}

@Controller('auth')
export class AuthController {
  private readonly limiter: DbRateLimiter;
  private readonly refreshLimiter: DbRateLimiter;
  private readonly accountLimiter: DbRateLimiter;

  constructor(
    private readonly auth: AuthService,
    dataSource: DataSource
  ) {
    this.limiter = createAuthLimiter(dataSource);
    this.refreshLimiter = createRefreshLimiter(dataSource);
    this.accountLimiter = createAccountLimiter(dataSource);
  }

  @Post('teacher/register')
  async register(@Body() dto: RegisterTeacherDto, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    await this.limiter.hit(`register:${meta(req).ip}`);
    // The DTO may carry a password for wire compatibility; only the fields a
    // request needs are passed on, so nothing credential-like is stored.
    const result = await this.auth.requestTeacherRegistration(
      { name: dto.name, email: dto.email, workspaceName: dto.workspaceName },
      meta(req)
    );
    return this.finish(res, result);
  }

  @Post('teacher/login')
  async teacherLogin(@Body() dto: TeacherLoginDto, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    const email = String(dto.email || '').trim().toLowerCase();
    const key = `teacher:${meta(req).ip}:${email}`;
    const accountKey = `teacher:acct:${email}`;
    await this.limiter.hit(key);
    await this.accountLimiter.hit(accountKey);
    const result = await this.auth.loginTeacher(dto, meta(req));
    await this.limiter.reset(key);
    await this.accountLimiter.reset(accountKey);
    return this.finish(res, result);
  }

  @Post('student/login')
  async studentLogin(@Body() dto: StudentLoginDto, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    const key = studentLoginRateLimitKey(meta(req).ip, dto);
    const accountKey = studentAccountRateLimitKey(dto);
    await this.limiter.hit(key);
    await this.accountLimiter.hit(accountKey);
    const result = await this.auth.loginStudent(dto, meta(req));
    await this.limiter.reset(key);
    await this.accountLimiter.reset(accountKey);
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
  @AllowPendingPasswordChange()
  @Post('logout')
  async logout(@CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(principal.sessionId);
    this.clearCookies(res);
    return { ok: true };
  }

  @UseGuards(SessionGuard)
  @AllowPendingPasswordChange()
  @Post('logout-all')
  async logoutAll(@CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) res: Response) {
    await this.auth.logoutEverywhere({ userId: principal.kind === 'user' ? principal.userId : undefined, studentId: principal.kind === 'student' ? principal.studentId : undefined });
    this.clearCookies(res);
    return { ok: true };
  }

  @UseGuards(SessionGuard)
  @AllowPendingPasswordChange()
  @Post('password')
  async changePassword(@CurrentPrincipal() principal: Principal, @Body() dto: ChangePasswordDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden('این عملیات فقط برای حساب‌های کاربری معلم و مدیر کل است.');
    return this.auth.changePassword(principal.userId, dto.currentPassword, dto.newPassword, meta(req), principal.sessionId);
  }

  /**
   * The forced first sign-in change. A provisioned teacher signs in with the
   * password the platform administrator set and must replace it before any
   * teacher route opens; this is the only route that accepts the change.
   */
  @UseGuards(SessionGuard)
  @AllowPendingPasswordChange()
  @Post('initial-password')
  async changeInitialPassword(@CurrentPrincipal() principal: Principal, @Body() dto: ChangePasswordDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden('این عملیات فقط برای حساب‌های کاربری معلم و مدیر کل است.');
    return this.auth.changeInitialPassword(principal.userId, dto.currentPassword, dto.newPassword, meta(req), principal.sessionId);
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
  @AllowPendingPasswordChange()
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
   * Attributes shared by every session cookie: host-only (no `domain`),
   * `HttpOnly` on the tokens, `Secure` in production, and `SameSite=Lax` unless
   * an operator explicitly opts into a cross-site deployment. `none` forces
   * `Secure` inside `cookiePolicy`, so it can never be emitted without it.
   */
  private sessionCookiePolicy() {
    return cookiePolicy(config.cookieSameSite, config.isProd);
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
    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      csrfToken: result.csrfToken,
      expiresAt: result.expiresAt,
      ...(result.user ? { user: result.user } : {}),
      ...(result.student ? { student: result.student } : {}),
      ...(result.enrollments ? { enrollments: result.enrollments } : {}),
      ...(result.workspace !== undefined ? { workspace: result.workspace } : {})
    };
  }

  private clearCookies(res: Response) {
    res.clearCookie('cmec_at', { path: '/' });
    res.clearCookie('cmec_rt', { path: '/api/v1/auth' });
    res.clearCookie('cmec_csrf', { path: '/' });
  }
}
