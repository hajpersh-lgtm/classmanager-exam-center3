import { Body, Controller, Delete, Get, Headers, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { IsEmail, IsOptional, IsString, Length, MaxLength, MinLength } from 'class-validator';
import { DataSource } from 'typeorm';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { DbRateLimiter } from '../auth/rate-limit';
import { PlatformAdminService } from './admin.service';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';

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

class ApproveTeacherDto {
  /** Optional only for a legacy `pending` user; the request flow requires it. */
  @IsOptional() @IsString() @MaxLength(200) password?: string;
}

class SetTeacherPasswordDto {
  // The 8-character floor is enforced in the service so every rejection keeps
  // the API's consistent { error: { code, message } } shape.
  @IsString() @MinLength(8) @MaxLength(200) password: string;
}

@Controller('admin')
export class AdminController {
  private readonly bootstrapLimiter: DbRateLimiter;

  constructor(
    private readonly admin: PlatformAdminService,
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

  /** Read-only platform status for the controlled admin landing page. */
  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.OVERVIEW_VIEW)
  @Get('overview')
  async overview(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.overview(principal.userId);
  }

  // --------------------------------------------- teacher registration requests

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  @Get('teacher-requests')
  async teacherRequests(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.listTeacherRequests(principal.userId, query);
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Post('teacher-requests/:id/approve')
  async approveRequest(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: SetTeacherPasswordDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.approveTeacherRequest(principal.userId, id, dto?.password, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Post('teacher-requests/:id/reject')
  async rejectRequest(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: RejectTeacherDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.rejectTeacherRequest(principal.userId, id, dto.reason || '', meta(req));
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
  async approve(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: ApproveTeacherDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.approveTeacher(principal.userId, id, dto.password, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.TEACHERS_MANAGE)
  @Post('teachers/:id/reset-password')
  async resetPassword(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: SetTeacherPasswordDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.resetTeacherPassword(principal.userId, id, dto?.password, meta(req));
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
  async suspend(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.admin.suspendTeacher(principal.userId, id, meta(req));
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
  async remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden();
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
  return { ip: req.ip || req.socket?.remoteAddress || '', userAgent: req.headers['user-agent'] || '' };
}
