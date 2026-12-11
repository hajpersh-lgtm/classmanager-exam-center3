import { Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { NotificationsService } from './notifications.service';

function userOnly(principal: Principal) {
  if (principal.kind !== 'user' || !principal.userId) {
    throw errors.forbidden('این بخش فقط برای حساب کاربری معلم یا مدیر در دسترس است.');
  }
  return principal;
}

/**
 * The signed-in account's own inbox. Every route reads the user id from the
 * session, so a notification id from another account can never be marked read.
 */
@Controller('notifications')
@UseGuards(SessionGuard)
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    return this.notifications.list(userOnly(principal).userId!, query);
  }

  @Get('unread-count')
  async unread(@CurrentPrincipal() principal: Principal) {
    const userId = userOnly(principal).userId!;
    return { unreadCount: await this.notifications.unreadCount(userId) };
  }

  @Post('read-all')
  async readAll(@CurrentPrincipal() principal: Principal) {
    return this.notifications.markAllRead(userOnly(principal).userId!);
  }

  @Post(':id/read')
  async read(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.notifications.markRead(userOnly(principal).userId!, id);
  }
}
