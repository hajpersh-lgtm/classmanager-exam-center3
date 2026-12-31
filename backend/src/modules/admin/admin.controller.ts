import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { IsBoolean, IsEmail, IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';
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
import { TeacherDirectoryService } from './teacher-directory.service';
import { TeacherRecoveryService } from './teacher-recovery.service';

class BootstrapSuperAdminDto {
  @IsEmail() email: string;
  // Length is enforced in the service so every rejection keeps the API's
  // consistent { error: { code, message } } shape.
  @IsString() @MaxLength(200) password: string;
  @IsOptional() @IsString() @Length(2, 160) name?: string;
}

/**
 * A destructive account decision always carries a reason.
 *
 * The field is optional on the DTO on purpose: body validation runs before the
 * handler, and a sensitive route must answer REAUTH_REQUIRED before it says
 * anything about the payload. The service therefore enforces the required
 * reason *after* the scoped re-authentication has been verified, so an
 * unconfirmed request can never probe the validation rules. The length cap and
 * the whitelist still keep an unexpected payload out of the handler.
 */
class ReasonDto {
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

class OptionalReasonDto {
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

/**
 * The restricted teacher profile edit. Only these non-security fields exist on
 * the DTO, and the global ValidationPipe rejects any other key, so a role,
 * status, ownership or platform-admin field cannot even reach the handler.
 */
class UpdateTeacherDto {
  @IsOptional() @IsString() @Length(2, 160) name?: string;
  @IsOptional() @IsEmail() @MaxLength(255) email?: string;
  @IsOptional() @IsString() @MaxLength(120) displayName?: string;
  @IsOptional() @IsString() @MaxLength(160) schoolName?: string;
  @IsOptional() @IsString() @MaxLength(60) province?: string;
  @IsOptional() @IsString() @MaxLength(80) city?: string;
  @IsOptional() @IsString() @MaxLength(120) jobTitle?: string;
}

/**
 * The class-count permission for one teacher account. A boolean is required, so
 * a missing or textual value is refused instead of being read as "off".
 */
class ClassAllowanceDto {
  @IsBoolean() allowMultipleClasses: boolean;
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
    private readonly directory: TeacherDirectoryService,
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

  /** One teacher's profile, real content counts and security summary. */
  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  @Get('teachers/:id')
  async teacherDetail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.directory.detail(principal.userId, id);
  }

  /** The account's administrative trail: filtered, paginated, read-only. */
  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  @Get('teachers/:id/history')
  async teacherHistory(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.directory.history(principal.userId, id, query);
  }

  /**
   * Restricted profile edit. A profile change is a sensitive administrative
   * action, so it needs a fresh scoped re-authentication confirmation.
   */
  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Patch('teachers/:id')
  async updateTeacher(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: UpdateTeacherDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.TEACHER_PROFILE, reauthToken);
    return this.directory.update(principal.userId, id, dto as Record<string, unknown>, meta(req));
  }

  /**
   * The permission for one teacher to own more than one class. Only this route
   * writes it, it needs the teacher-management permission, and every change is
   * recorded in the account's administrative trail.
   */
  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Patch('teachers/:id/class-allowance')
  async updateClassAllowance(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: ClassAllowanceDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.directory.setClassAllowance(principal.userId, id, dto.allowMultipleClasses, meta(req));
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
  async reject(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: ReasonDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.rejectTeacher(principal.userId, id, dto.reason, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Post('teachers/:id/suspend')
  async suspend(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReasonDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    // Suspension is destructive (it ends every open session), so it needs a
    // fresh password confirmation for this exact operation and a written reason.
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.TEACHER_SUSPEND, reauthToken);
    return this.admin.suspendTeacher(principal.userId, id, dto.reason, meta(req));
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
  async reactivate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: OptionalReasonDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.reactivateTeacher(principal.userId, id, meta(req), dto.reason || '');
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Delete('teachers/:id')
  async remove(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReasonDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    // Soft deletion is irreversible from the panel, so it needs a fresh
    // confirmation and a written reason recorded in the audit trail.
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.TEACHER_DELETE, reauthToken);
    return this.admin.deleteTeacher(principal.userId, id, dto.reason, meta(req));
  }

  // The student directory, profile, relationships and class management live in
  // their own controllers (student-admin.controller.ts / class-admin.controller.ts)
  // so this file stays the teacher-and-platform surface.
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
