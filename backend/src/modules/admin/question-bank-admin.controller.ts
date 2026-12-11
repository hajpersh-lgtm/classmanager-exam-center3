import { Body, Controller, Get, Headers, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { REAUTH_SCOPES, ReauthService } from './reauth.service';
import { QuestionBankAdminService } from './question-bank-admin.service';

class ModerateQuestionDto {
  @IsOptional() @IsString() @MaxLength(40) action?: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

/** Super-admin administration of the official/shared question bank. */
@Controller('admin/question-bank')
@UseGuards(SessionGuard, PermissionsGuard)
export class AdminQuestionBankController {
  constructor(
    private readonly bank: QuestionBankAdminService,
    private readonly reauth: ReauthService
  ) {}

  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Get()
  async directory(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.bank.directory(principal.userId, query);
  }

  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Get(':id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.bank.detail(principal.userId, id);
  }

  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Get(':id/history')
  async history(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Query() query: Record<string, string>
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.bank.history(principal.userId, id, query);
  }

  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Get(':id/duplicates')
  async duplicates(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.bank.duplicates(principal.userId, id);
  }

  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Post(':id/moderate')
  async moderate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ModerateQuestionDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.QUESTION_MODERATE, reauthToken);
    return this.bank.moderate(principal.userId, id, dto.action || '', dto.reason, { ip: ipOf(req) });
  }
}
