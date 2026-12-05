import { Body, Controller, Get, Post, Req, Res, UseGuards } from '@nestjs/common';
import { IsEmail, IsOptional, IsString, Length, MinLength } from 'class-validator';
import { Response } from 'express';
import { config } from '../../config';
import { errors } from '../../common/errors';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { SessionGuard } from './session.guard';
import { AuthService } from './auth.service';
import { loginLimiter } from './rate-limit';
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
  /** Current contract: the teacher-chosen username and password. */
  @IsOptional() @IsString() username?: string;
  @IsOptional() @IsString() password?: string;
  /** Legacy contract (accounts created before usernames existed). */
  @IsOptional() @IsString() workspace?: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() pin?: string;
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

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('teacher/register')
  async register(@Body() dto: RegisterTeacherDto, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    loginLimiter.hit(`register:${meta(req).ip}`);
    const result = await this.auth.registerTeacher(dto, meta(req));
    return this.finish(res, result);
  }

  @Post('teacher/login')
  async teacherLogin(@Body() dto: TeacherLoginDto, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    const key = `teacher:${meta(req).ip}:${String(dto.email || '').toLowerCase()}`;
    loginLimiter.hit(key);
    const result = await this.auth.loginTeacher(dto, meta(req));
    loginLimiter.reset(key);
    return this.finish(res, result);
  }

  @Post('student/login')
  async studentLogin(@Body() dto: StudentLoginDto, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    const identity = dto.username != null ? String(dto.username).trim().toLowerCase() : `${String(dto.workspace || '').toLowerCase()}:${String(dto.code || '').toUpperCase()}`;
    const key = `student:${meta(req).ip}:${identity}`;
    loginLimiter.hit(key);
    const result = await this.auth.loginStudent(dto, meta(req));
    loginLimiter.reset(key);
    return this.finish(res, result);
  }

  @Post('refresh')
  async refresh(@Body() dto: RefreshDto, @Req() req: any, @Res({ passthrough: true }) res: Response) {
    const token = dto.refreshToken || (req.cookies ? req.cookies.cmec_rt : '');
    const result = await this.auth.refresh(token, meta(req));
    return this.finish(res, result);
  }

  @UseGuards(SessionGuard)
  @Post('logout')
  async logout(@CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(principal.sessionId);
    this.clearCookies(res);
    return { ok: true };
  }

  @UseGuards(SessionGuard)
  @Post('logout-all')
  async logoutAll(@CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) res: Response) {
    await this.auth.logoutEverywhere({ userId: principal.kind === 'user' ? principal.userId : undefined, studentId: principal.kind === 'student' ? principal.studentId : undefined });
    this.clearCookies(res);
    return { ok: true };
  }

  @UseGuards(SessionGuard)
  @Post('password')
  async changePassword(@CurrentPrincipal() principal: Principal, @Body() dto: ChangePasswordDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden('این عملیات فقط برای حساب‌های کاربری معلم و مدیر کل است.');
    return this.auth.changePassword(principal.userId, dto.currentPassword, dto.newPassword, meta(req), principal.sessionId);
  }

  @UseGuards(SessionGuard)
  @Get('me')
  async me(@CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) res: Response) {
    // A fresh CSRF token is issued on every session read, so a page reload
    // always has a usable double-submit token even if the readable cookie was
    // dropped by a proxy.
    const csrfToken = randomToken(24);
    res.cookie('cmec_csrf', csrfToken, { httpOnly: false, sameSite: 'lax', secure: config.isProd, path: '/' });
    return { ...(await this.auth.me(principal)), csrfToken };
  }

  private finish(res: Response, result: any) {
    const secure = config.isProd;
    res.cookie('cmec_at', result.accessToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      expires: result.expiresAt
    });
    res.cookie('cmec_rt', result.refreshToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/api/v1/auth',
      maxAge: config.refreshTokenDays * 24 * 60 * 60 * 1000
    });
    res.cookie('cmec_csrf', result.csrfToken, {
      httpOnly: false,
      sameSite: 'lax',
      secure,
      path: '/'
    });
    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      csrfToken: result.csrfToken,
      expiresAt: result.expiresAt,
      ...(result.user ? { user: result.user } : {}),
      ...(result.student ? { student: result.student } : {}),
      ...(result.workspace !== undefined ? { workspace: result.workspace } : {})
    };
  }

  private clearCookies(res: Response) {
    res.clearCookie('cmec_at', { path: '/' });
    res.clearCookie('cmec_rt', { path: '/api/v1/auth' });
    res.clearCookie('cmec_csrf', { path: '/' });
  }
}
