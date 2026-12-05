import { Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { IsBoolean, IsInt, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { errors } from '../../common/errors';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { isUuid } from '../../common/uuid';
import { aiLimiter } from '../auth/rate-limit';
import { SessionGuard } from '../auth/session.guard';
import { PermissionsGuard, RequirePermissions } from '../admin/admin.guard';
import { PERMISSIONS } from '../admin/permissions';
import { AuditService } from '../audit/audit.service';
import { AiGatewayService } from './ai-gateway.service';
import { AiQuotaService } from './ai-quota.service';
import { AiUsageService } from './ai-usage.service';

class AiGenerateDto {
  /** A stable feature key, so usage can be reported per feature later. */
  @IsString() @Length(1, 60) @Matches(/^[a-z0-9][a-z0-9._-]*$/) feature: string;
  @IsOptional() @IsString() @MaxLength(2_000) system?: string;
  @IsString() @Length(1, 8_000) prompt: string;
  @IsOptional() @IsBoolean() json?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(4_096) maxTokens?: number;
}

class SetTeacherLimitDto {
  /** `null` (or omitted) removes the override and restores the server default. */
  @IsOptional() @IsInt() @Min(0) @Max(100_000) dailyLimit?: number | null;
}

function requireTeacher(principal: Principal): string {
  if (!principal || principal.kind !== 'user' || !principal.userId) {
    throw errors.forbidden('این بخش فقط برای معلمان در دسترس است.');
  }
  return principal.userId;
}

/**
 * The only AI surface of the API. Every route is authenticated; there is no
 * anonymous path, and the teacher identity always comes from the session.
 */
@Controller('ai')
@UseGuards(SessionGuard)
export class AiController {
  constructor(
    private readonly gateway: AiGatewayService,
    private readonly quota: AiQuotaService,
    private readonly usage: AiUsageService,
    private readonly audit: AuditService
  ) {}

  @Get('status')
  async status(@CurrentPrincipal() principal: Principal) {
    const userId = requireTeacher(principal);
    return { ...this.gateway.describe(), quota: await this.quota.summary(userId) };
  }

  @Post('generate')
  async generate(@CurrentPrincipal() principal: Principal, @Body() dto: AiGenerateDto) {
    const userId = requireTeacher(principal);
    aiLimiter.hit(`ai:${userId}`);
    // Only the fields below are read: a teacher id, quota or provider override
    // in the body is ignored on purpose.
    return this.gateway.generate(principal, {
      feature: dto.feature,
      prompt: dto.prompt,
      system: dto.system,
      json: dto.json === true,
      maxTokens: dto.maxTokens
    });
  }

  @Get('usage')
  async usageHistory(@CurrentPrincipal() principal: Principal, @Query('limit') limit?: string) {
    const userId = requireTeacher(principal);
    const take = Math.min(Math.max(Number(limit) || 20, 1), 100);
    return {
      quota: await this.quota.summary(userId),
      events: await this.usage.listForUser(userId, take)
    };
  }

  /** Platform-admin quota override. The teacher id comes from the path, not a body. */
  @Put('admin/teachers/:userId/limit')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async setTeacherLimit(
    @Param('userId') userId: string,
    @Body() dto: SetTeacherLimitDto,
    @CurrentPrincipal() principal: Principal,
    @Req() req: any
  ) {
    if (!isUuid(userId)) throw errors.notFound('کاربر موردنظر پیدا نشد.');
    const dailyLimit = dto.dailyLimit === undefined || dto.dailyLimit === null ? null : dto.dailyLimit;
    // The effective limit before and after the change, so the audit row records
    // what the teacher could actually spend, not just the override value.
    const previousLimit = await this.quota.limitFor(userId);
    await this.quota.setLimit(userId, dailyLimit);
    const newLimit = await this.quota.limitFor(userId);

    // Only a successful change reaches this point: an unauthorized or invalid
    // attempt throws above and never writes an audit row. No prompt, credential
    // or token is part of this record.
    await this.audit.record({
      actorUserId: principal.kind === 'user' ? principal.userId : null,
      action: 'admin.ai_quota.updated',
      entity: 'user',
      entityId: userId,
      metadata: {
        teacherId: userId,
        previousLimit,
        newLimit,
        overrideCleared: dailyLimit === null
      },
      ip: req.ip || req.socket?.remoteAddress || ''
    });

    return { userId, dailyLimit };
  }
}
