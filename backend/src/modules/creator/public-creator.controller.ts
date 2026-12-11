import { Controller, Get, Param, Res } from '@nestjs/common';
import { Response } from 'express';
import { errors } from '../../common/errors';
import { CreatorService } from './creator.service';

/**
 * The shareable public creator page — deliberately unauthenticated.
 *
 * It returns only the fields a teacher explicitly published (display name,
 * headline, bio, specialties, grades, subjects, avatar and the opted-in support
 * contact) plus curated content metadata. It never exposes a real name, national
 * code, private phone/email, school, workspace, students or exam questions.
 */
@Controller('public/creators')
export class PublicCreatorController {
  constructor(private readonly creator: CreatorService) {}

  @Get(':slug/avatar')
  async avatar(@Param('slug') slug: string, @Res() res: Response) {
    const photo = await this.creator.publicAvatar(slug);
    if (!photo) throw errors.notFound('تصویر پروفایل پیدا نشد.');
    res.setHeader('Content-Type', photo.mime);
    // No cache: disabling the public page must take effect immediately.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(photo.data);
  }

  @Get(':slug')
  async page(@Param('slug') slug: string) {
    return this.creator.publicPage(slug);
  }
}
