import { Body, Controller, Get, Headers, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { REAUTH_SCOPES, ReauthService } from './reauth.service';
import { StudentAdminService } from './student-admin.service';

/**
 * The restricted student profile edit: only the display name.
 *
 * Every other identity or account field has its own dedicated, re-authenticated
 * route, and the global ValidationPipe rejects any key that is not declared
 * here, so a role, status or ownership value cannot even reach the handler.
 */
class UpdateStudentDto {
  @IsOptional() @IsString() @Length(2, 160) fullName?: string;
}

class NationalCodeDto {
  @IsString() @MaxLength(20) nationalCode: string;
}

class ApproveRelationshipDto {
  @IsOptional() @IsString() @MaxLength(64) classId?: string;
}

class MoveClassDto {
  @IsString() @MaxLength(64) classId: string;
}

/**
 * A destructive action carries its reason. The field is optional on the DTO so
 * that body validation cannot answer before the scoped re-authentication is
 * checked; the service enforces the required reason after that.
 */
class ReasonDto {
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

@Controller('admin')
export class AdminStudentsController {
  constructor(
    private readonly students: StudentAdminService,
    private readonly reauth: ReauthService
  ) {}

  // --------------------------------------------------------------- directory

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Get('students')
  async directory(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.students.directory(principal.userId, query);
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Get('students/:id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.students.detail(principal.userId, id);
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Get('students/:id/history')
  async history(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.students.history(principal.userId, id, query);
  }

  /** The only route that returns photo bytes: permission-checked, no-store, audited. */
  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Get('students/:id/photo')
  async photo(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Req() req: any,
    @Res() res: Response
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    const image = await this.students.photo(principal.userId, id, { ip: ipOf(req) });
    res.setHeader('Content-Type', image.mime);
    res.setHeader('Content-Disposition', 'inline');
    // A child's photo is private and must never be cached by a proxy or browser.
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(image.data);
  }

  // ----------------------------------------------------------- relationships

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Post('students/:id/relationships/:enrollmentId/approve')
  async approveRelationship(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('enrollmentId') enrollmentId: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ApproveRelationshipDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.STUDENT_RELATIONSHIP, reauthToken);
    return this.students.approveRelationship(principal.userId, id, enrollmentId, dto.classId || null, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Post('students/:id/relationships/:enrollmentId/reject')
  async rejectRelationship(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('enrollmentId') enrollmentId: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReasonDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.STUDENT_RELATIONSHIP, reauthToken);
    return this.students.rejectRelationship(principal.userId, id, enrollmentId, dto.reason, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Post('students/:id/relationships/:enrollmentId/revoke')
  async revokeRelationship(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('enrollmentId') enrollmentId: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReasonDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.STUDENT_RELATIONSHIP, reauthToken);
    return this.students.revokeRelationship(principal.userId, id, enrollmentId, dto.reason, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Post('students/:id/relationships/:enrollmentId/restore')
  async restoreRelationship(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('enrollmentId') enrollmentId: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ApproveRelationshipDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.STUDENT_RELATIONSHIP, reauthToken);
    return this.students.restoreRelationship(principal.userId, id, enrollmentId, dto.classId || null, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Post('students/:id/relationships/:enrollmentId/class')
  async moveClass(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('enrollmentId') enrollmentId: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: MoveClassDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.STUDENT_RELATIONSHIP, reauthToken);
    return this.students.moveClass(principal.userId, id, enrollmentId, dto.classId, meta(req));
  }

  // --------------------------------------------------------------- account

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Post('students/:id/suspend')
  async suspend(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReasonDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.STUDENT_SUSPEND, reauthToken);
    return this.students.suspend(principal.userId, id, dto.reason, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Post('students/:id/reactivate')
  async reactivate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ReasonDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    // The same scope covers both directions of the account state change.
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.STUDENT_SUSPEND, reauthToken);
    return this.students.reactivate(principal.userId, id, dto.reason, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Patch('students/:id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: UpdateStudentDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.STUDENT_PROFILE, reauthToken);
    return this.students.updateProfile(principal.userId, id, dto as Record<string, unknown>, meta(req));
  }

  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.STUDENTS_MANAGE)
  @Post('students/:id/national-code')
  async nationalCode(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: NationalCodeDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.STUDENT_IDENTITY, reauthToken);
    return this.students.correctNationalCode(principal.userId, id, dto.nationalCode, meta(req));
  }

  /** The students associated with one teacher, read-only under USERS_VIEW. */
  @UseGuards(SessionGuard, PermissionsGuard)
  @RequirePermissions(PERMISSIONS.USERS_VIEW)
  @Get('teachers/:id/students')
  async teacherStudents(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Query() query: Record<string, string>
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.students.teacherStudents(principal.userId, id, query);
  }
}

function meta(req: any) {
  return { ip: ipOf(req), userAgent: req.headers['user-agent'] || '' };
}

function ipOf(req: any): string {
  return req.ip || req.socket?.remoteAddress || '';
}
