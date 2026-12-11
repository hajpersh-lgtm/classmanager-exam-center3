import { Body, Controller, Get, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { IsArray, IsIn, IsOptional, IsString, Length } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import {
  SUPPORT_MAX_BODY,
  SupportService,
  TICKET_CATEGORIES,
  TICKET_PRIORITIES
} from './support.service';

class CreateTicketDto {
  @IsString() @Length(1, 64) workspaceId: string;
  @IsString() @IsIn([...TICKET_CATEGORIES]) category: string;
  @IsString() @Length(2, 200) subject: string;
  @IsString() @Length(1, SUPPORT_MAX_BODY) body: string;
  @IsOptional() @IsIn([...TICKET_PRIORITIES]) priority?: string;
  /** Validated in the service through the shared image policy. */
  @IsOptional() @IsArray() attachments?: unknown[];
}

class ReplyDto {
  @IsString() @Length(1, SUPPORT_MAX_BODY) body: string;
  @IsOptional() @IsArray() attachments?: unknown[];
}

function teacherOnly(principal: Principal) {
  if (principal.kind !== 'user' || !principal.userId) {
    throw errors.forbidden('این بخش فقط برای حساب معلم در دسترس است.');
  }
  return principal;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

/**
 * The teacher's own support centre. The workspace id on a create is verified
 * against real membership; every other route is scoped by the session's user
 * id, so no request can name another teacher's ticket.
 */
@Controller('support')
@UseGuards(SessionGuard)
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Get('tickets')
  async list(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    return this.support.listOwn(teacherOnly(principal).userId!, query);
  }

  @Post('tickets')
  async create(@CurrentPrincipal() principal: Principal, @Body() dto: CreateTicketDto, @Req() req: any) {
    return { item: await this.support.create(teacherOnly(principal).userId!, dto, { ip: ipOf(req) }) };
  }

  @Get('tickets/:id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return { item: await this.support.detail(teacherOnly(principal).userId!, id) };
  }

  @Post('tickets/:id/messages')
  async reply(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() dto: ReplyDto, @Req() req: any) {
    return { item: await this.support.reply(teacherOnly(principal).userId!, id, dto, { ip: ipOf(req) }) };
  }

  @Get('tickets/:id/attachments/:attachmentId')
  async attachment(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
    @Res() res: any
  ) {
    const file = await this.support.attachment(teacherOnly(principal).userId!, id, attachmentId);
    res.setHeader('Content-Type', file.mime);
    res.setHeader('Content-Disposition', 'inline; filename="attachment"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(file.data);
  }
}
