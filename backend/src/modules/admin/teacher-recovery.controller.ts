import { Body, Controller, Post, Req } from '@nestjs/common';
import { IsString, MaxLength } from 'class-validator';
import { DataSource } from 'typeorm';
import { DbRateLimiter } from '../auth/rate-limit';
import { TeacherRecoveryService } from './teacher-recovery.service';

class TeacherRecoveryResetDto {
  // The token format and the password policy are validated in the service, so
  // every rejection keeps the same generic shape. The length caps only keep an
  // absurd payload out of the request parser.
  @IsString() @MaxLength(200) token: string;
  @IsString() @MaxLength(200) newPassword: string;
}

/** Enough for a teacher who mistypes a few times, without inviting abuse. */
const RESET_ATTEMPT_LIMIT = 30;
const RESET_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

/**
 * The public, anonymous half of password recovery: the teacher spends the
 * one-time token the super admin delivered and chooses a new password. No
 * session is involved, so the route carries no guard; the token is the only
 * credential and the service validates it against its stored hash.
 */
@Controller('auth/teacher/recovery')
export class TeacherRecoveryController {
  private readonly limiter: DbRateLimiter;

  constructor(
    private readonly recovery: TeacherRecoveryService,
    dataSource: DataSource
  ) {
    this.limiter = new DbRateLimiter(dataSource, RESET_ATTEMPT_LIMIT, RESET_ATTEMPT_WINDOW_MS);
  }

  @Post('reset')
  async reset(@Body() dto: TeacherRecoveryResetDto, @Req() req: any) {
    const ip = req.ip || req.socket?.remoteAddress || '';
    // A wrong token is cheap to reject, but the route is anonymous; the shared
    // database limiter keeps it from becoming an audit-log hammer.
    await this.limiter.hit(`recovery:${ip}`);
    return this.recovery.reset(dto.token, dto.newPassword, { ip, userAgent: req.headers['user-agent'] || '' });
  }
}
