import { Body, Controller, Delete, Get, Headers, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { IsEmail, IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { DataSource } from 'typeorm';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { DbRateLimiter } from '../auth/rate-limit';
import { PlatformAdminService } from './admin.service';
import { AdminAnalyticsService } from './admin-analytics.service';
import { CsvExportResult, CsvExportService } from './csv-export.service';
import { REAUTH_SCOPES, REAUTH_SCOPES_LIST, ReauthScope, ReauthService } from './reauth.service';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { TeacherRecoveryService } from './teacher-recovery.service';

class BootstrapSuperAdminDto {
  @IsEmail() email: string;
  // Length is enforced in the service so every rejection keeps the API's
  // consistent { error: { code, message } } shape.
  @IsString() @MaxLength(200) password: string;
  @IsOptional() @IsString() @Length(2, 160) name?: string;
}

class RejectTeacherDto {
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

class ReauthDto {
  // The password is validated against the stored hash in the service; the
  // maximum length only keeps an absurd payload out of the request parser.
  @IsString() @MaxLength(200) password: string;
  @IsIn(REAUTH_SCOPES_LIST as unknown as string[]) scope: ReauthScope;
}

@Controller('admin')
export class AdminController {
  private readonly bootstrapLimiter: DbRateLimiter;

  constructor(
    private readonly admin: PlatformAdminService,
    private readonly analytics: AdminAnalyticsService,
    private readonly csv: CsvExportService,
    private readonly reauth: ReauthService,
    private readonly recovery: TeacherRecoveryService,
    dataSource: DataSource
  ) {
    this.bootstrapLimiter = new DbRateLimiter(dataSource, 10, 15 * 60 * 1000);
  }

  /**
   * One-time creation of the first super admin. This route is intentionally
   * outside the public registration flow and is disabled unless the server
   * holds a bootstrap secret.
   */
  @Post('bootstrap')
  async bootstrap(
    @Body() dto: BootstrapSuperAdminDto,
    @Headers('x-super-admin-bootstrap-secret') secret: string,
    @Req() req: any
  ) {
    const ip = req.ip || req.socket?.remoteAddress || '';
    const key = `bootstrap:${ip}`;
    await this.bootstrapLimiter.hit(key);
    const result = await this.admin.bootstrap(dto, secret || '', {
      ip,
      userAgent: req.headers['user-agent'] || ''
    });
    await this.bootstrapLimiter.reset(key);
    return result;
  }

  /**
   * Confirms the current super-admin password for one sensitive operation and
   * returns a short-lived, scope-bound token. The raw token is returned once;
   * only its hash is stored.
   */
  @UseGuards(SessionGuard, PermissionsGuard)
  @Post('reauth')
  async reauthConfirm(@CurrentPrincipal() principal: Principal, @Body() dto: ReauthDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden();
    const user = await this.admin.requireSuperAdmin(principal.userId);
    return this.reauth.confirm(user, dto.scope, dto.password, { ip: ipOf(req) });
  }

  /** Read-only platform status for the controlled admin landing page. */
  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.OVERVIEW_VIEW)
  @Get('overview')
  async overview(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.overview(principal.userId);
  }

  /** The operational dashboard: real aggregates, trends and alerts. */
  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.OVERVIEW_VIEW)
  @Get('dashboard')
  async dashboard(@CurrentPrincipal() principal: Principal, @Query('range') range: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.OVERVIEW_VIEW);
    return this.analytics.dashboard(range);
  }

  /** Recent administrative activity, safe for the dashboard feed. */
  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.OVERVIEW_VIEW)
  @Get('activity')
  async activity(@CurrentPrincipal() principal: Principal, @Query('limit') limit: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.admin.requirePermission(principal.userId, PERMISSIONS.OVERVIEW_VIEW);
    return { items: await this.analytics.activity(limit) };
  }

  // --------------------------------------------------------------- exports

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  @Get('export/teachers.csv')
  async exportTeachers(
    @CurrentPrincipal() principal: Principal,
    @Query() query: Record<string, string>,
    @Res({ passthrough: true }) res: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return csvResponse(res, await this.csv.teachers(principal.userId, query));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Get('export/students.csv')
  async exportStudents(
    @CurrentPrincipal() principal: Principal,
    @Query() query: Record<string, string>,
    @Res({ passthrough: true }) res: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return csvResponse(res, await this.csv.students(principal.userId, query));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Get('export/questions.csv')
  async exportQuestions(
    @CurrentPrincipal() principal: Principal,
    @Query() query: Record<string, string>,
    @Res({ passthrough: true }) res: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return csvResponse(res, await this.csv.questions(principal.userId, query));
  }

  // ------------------------------------------------------------- teachers

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  @Get('teachers')
  async teachers(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.listTeachers(principal.userId, query);
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Post('teachers/:id/approve')
  async approve(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.approveTeacher(principal.userId, id, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Post('teachers/:id/reject')
  async reject(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: RejectTeacherDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.rejectTeacher(principal.userId, id, dto.reason || '', meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Post('teachers/:id/suspend')
  async suspend(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    // Suspension is destructive (it ends every open session), so it needs a
    // fresh password confirmation for this exact operation.
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.TEACHER_SUSPEND, reauthToken);
    return this.admin.suspendTeacher(principal.userId, id, meta(req));
  }

  /**
   * Issues a one-time teacher password-recovery token. The plaintext token is
   * returned exactly once and only its hash is stored; the teacher spends it on
   * the public reset page. A credential operation, so it needs a fresh scoped
   * re-authentication confirmation.
   */
  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Post('teachers/:id/recovery')
  async issueRecovery(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.TEACHER_RECOVERY, reauthToken);
    return this.recovery.issue(principal.userId, id, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Post('teachers/:id/reactivate')
  async reactivate(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.reactivateTeacher(principal.userId, id, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Delete('teachers/:id')
  async remove(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.TEACHER_DELETE, reauthToken);
    return this.admin.deleteTeacher(principal.userId, id, meta(req));
  }

  // ------------------------------------------------------------- students

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Get('students')
  async students(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.listStudents(principal.userId, query);
  }
}

function meta(req: any) {
  return { ip: ipOf(req), userAgent: req.headers['user-agent'] || '' };
}

function ipOf(req: any): string {
  return req.ip || req.socket?.remoteAddress || '';
}

function csvResponse(res: any, result: CsvExportResult) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  return result.csv;
}
