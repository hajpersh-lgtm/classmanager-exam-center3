import { Body, Controller, Delete, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { IsIn, IsOptional, IsString, Length } from 'class-validator';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { SessionGuard } from '../auth/session.guard';
import { CreatorService } from './creator.service';

/**
 * The teacher's own educational content, published on their public creator
 * page. Every route acts on the signed-in account; no owner id is accepted from
 * the client. Ownership and the public projection live in the service.
 */
class CreatePublicationDto {
  @IsOptional() @IsIn(['exam', 'game', 'note']) kind?: string;
  @IsOptional() @IsString() refId?: string;
  @IsString() @Length(2, 200) title: string;
  @IsOptional() @IsString() @Length(0, 600) summary?: string;
  @IsOptional() @IsString() @Length(0, 120) subject?: string;
  @IsOptional() @IsString() @Length(0, 60) grade?: string;
}

class UpdatePublicationDto {
  @IsOptional() @IsIn(['exam', 'game', 'note']) kind?: string;
  @IsOptional() @IsString() refId?: string;
  @IsOptional() @IsString() @Length(2, 200) title?: string;
  @IsOptional() @IsString() @Length(0, 600) summary?: string;
  @IsOptional() @IsString() @Length(0, 120) subject?: string;
  @IsOptional() @IsString() @Length(0, 60) grade?: string;
  /** Only withdrawal states; publishing has its own action. */
  @IsOptional() @IsIn(['draft', 'disabled']) status?: string;
}

function meta(req: any) {
  return { ip: req.ip || req.socket?.remoteAddress || '', userAgent: req.headers['user-agent'] || '' };
}

function teacherOnly(principal: Principal) {
  if (principal.kind !== 'user') throw errors.forbidden('این بخش فقط برای حساب معلم است.');
  return principal;
}

@Controller('creator/content')
@UseGuards(SessionGuard)
export class CreatorController {
  constructor(private readonly creator: CreatorService) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal) {
    return { items: await this.creator.listOwn(teacherOnly(principal).userId) };
  }

  @Post()
  async create(@CurrentPrincipal() principal: Principal, @Body() dto: CreatePublicationDto, @Req() req: any) {
    const p = teacherOnly(principal);
    return { item: await this.creator.create(p.userId, dto as unknown as Record<string, unknown>, meta(req)) };
  }

  @Patch(':id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: UpdatePublicationDto,
    @Req() req: any
  ) {
    const p = teacherOnly(principal);
    return {
      item: await this.creator.update(p.userId, id, dto as unknown as Record<string, unknown>, p.isPlatformAdmin === true, meta(req))
    };
  }

  @Post(':id/publish')
  async publish(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    const p = teacherOnly(principal);
    return { item: await this.creator.publish(p.userId, id, p.isPlatformAdmin === true, meta(req)) };
  }

  @Post(':id/unpublish')
  async unpublish(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    const p = teacherOnly(principal);
    return { item: await this.creator.unpublish(p.userId, id, p.isPlatformAdmin === true, meta(req)) };
  }

  @Delete(':id')
  async remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Req() req: any) {
    const p = teacherOnly(principal);
    return this.creator.remove(p.userId, id, p.isPlatformAdmin === true, meta(req));
  }
}
