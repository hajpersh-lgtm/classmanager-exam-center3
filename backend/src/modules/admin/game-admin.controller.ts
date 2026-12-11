import { Body, Controller, Get, Headers, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from './admin.guard';
import { PERMISSIONS } from './permissions';
import { REAUTH_SCOPES, ReauthService } from './reauth.service';
import { GameAdminService } from './game-admin.service';

class ModerateGameDto {
  @IsOptional() @IsString() @MaxLength(40) action?: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

/** Super-admin administration of the shared game directory. */
@Controller('admin/games')
@UseGuards(SessionGuard, PermissionsGuard)
export class AdminGamesController {
  constructor(
    private readonly games: GameAdminService,
    private readonly reauth: ReauthService
  ) {}

  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Get()
  async directory(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.games.directory(principal.userId, query);
  }

  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Get(':id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.games.detail(principal.userId, id);
  }

  /** Issues a short-lived sandbox token (HTML5) or returns the native content. */
  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Get(':id/preview')
  async preview(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    if (principal.kind !== 'user') throw errors.forbidden();
    return this.games.preview(principal.userId, id);
  }

  @RequirePermissions(PERMISSIONS.CONTENT_MANAGE)
  @Post(':id/moderate')
  async moderate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() dto: ModerateGameDto,
    @Req() req: any
  ) {
    if (principal.kind !== 'user') throw errors.forbidden();
    await this.reauth.verify(principal.userId, REAUTH_SCOPES.GAME_MODERATE, reauthToken);
    return this.games.moderate(principal.userId, id, dto.action || '', dto.reason, { ip: ipOf(req) });
  }
}
