import { Body, Controller, Get, Headers, Post, Req, UseGuards } from '@nestjs/common';
import { IsEmail, IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { bootstrapLimiter } from '../auth/rate-limit';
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

@Controller('admin')
export class AdminController {
  constructor(private readonly admin: PlatformAdminService) {}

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
    bootstrapLimiter.hit(key);
    const result = await this.admin.bootstrap(dto, secret || '', {
      ip,
      userAgent: req.headers['user-agent'] || ''
    });
    bootstrapLimiter.reset(key);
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
}
