import { Body, Controller, Get, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { IsArray, IsBoolean, IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from '../admin/admin.guard';
import { PERMISSIONS } from '../admin/permissions';
import { SUPPORT_MAX_BODY, TICKET_STATUSES } from './support.service';
import { SupportAdminService } from './support-admin.service';

class AssignDto {
  @IsOptional() @IsString() @MaxLength(64) assigneeId?: string;
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
}

class StatusDto {
  @IsString() @IsIn([...TICKET_STATUSES]) status: string;
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
}

class AdminReplyDto {
  @IsString() @Length(1, SUPPORT_MAX_BODY) body: string;
  @IsOptional() @IsBoolean() internal?: boolean;
  @IsOptional() @IsArray() attachments?: unknown[];
  @IsOptional() @IsIn([...TICKET_STATUSES]) status?: string;
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

/** Super-admin support inbox. Every route is gated by the support permission. */
@Controller('admin/support')
@UseGuards(SessionGuard, PermissionsGuard)
export class SupportAdminController {
  constructor(private readonly support: SupportAdminService) {}

  @RequirePermissions(PERMISSIONS.SUPPORT_MANAGE)
  @Get('tickets')
  async directory(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.support.directory(principal.userId, query);
  }

  @RequirePermissions(PERMISSIONS.SUPPORT_MANAGE)
  @Get('assignees')
  async assignees(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.support.assignees(principal.userId);
  }

  @RequirePermissions(PERMISSIONS.SUPPORT_MANAGE)
  @Get('tickets/:id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.support.detail(principal.userId, id);
  }

  @RequirePermissions(PERMISSIONS.SUPPORT_MANAGE)
  @Post('tickets/:id/assign')
  async assign(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: AssignDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return { item: await this.support.assign(principal.userId, id, dto.assigneeId, dto.reason, { ip: ipOf(req) }) };
  }

  @RequirePermissions(PERMISSIONS.SUPPORT_MANAGE)
  @Post('tickets/:id/status')
  async status(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: StatusDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return { item: await this.support.changeStatus(principal.userId, id, dto.status, dto.reason, { ip: ipOf(req) }) };
  }

  @RequirePermissions(PERMISSIONS.SUPPORT_MANAGE)
  @Post('tickets/:id/messages')
  async reply(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: AdminReplyDto, @Req() req: any) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return { item: await this.support.reply(principal.userId, id, dto, { ip: ipOf(req) }) };
  }

  @RequirePermissions(PERMISSIONS.SUPPORT_MANAGE)
  @Get('tickets/:id/attachments/:attachmentId')
  async attachment(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
    @Res() res: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    const file = await this.support.attachment(principal.userId, id, attachmentId);
    res.setHeader('Content-Type', file.mime);
    res.setHeader('Content-Disposition', 'inline; filename="attachment"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(file.data);
  }
}
