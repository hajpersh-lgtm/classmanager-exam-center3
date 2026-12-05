import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { GamePackagesService } from './game-packages.service';

function teacherId(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden('این بخش مخصوص معلمان است.');
  return principal.userId;
}

/**
 * Teacher-facing package API. The upload body is the raw file itself
 * (`express.raw`), never multipart: the server reads the bytes and decides the
 * type from the filename and the magic bytes, not from a client MIME header.
 */
@Controller()
@UseGuards(SessionGuard)
export class GamePackagesController {
  constructor(private readonly packages: GamePackagesService) {}

  @Post('workspaces/:workspaceId/game-packages')
  upload(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Body() body: any,
    @Req() req: Request,
    @Query() query: Record<string, any>
  ) {
    let fileName = String(req.headers['x-file-name'] || '');
    try {
      fileName = decodeURIComponent(fileName);
    } catch (error) {
      /* keep the raw value when it is not percent-encoded */
    }
    const buffer = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
    return this.packages.upload(teacherId(principal), workspaceId, buffer, fileName, String(query?.resultMode || ''));
  }

  @Get('game-packages/:id')
  get(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.packages.get(teacherId(principal), id);
  }

  @Delete('game-packages/:id')
  remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.packages.remove(teacherId(principal), id);
  }

  @Post('games/:id/preview-token')
  @HttpCode(200)
  previewToken(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.packages.previewToken(teacherId(principal), id);
  }
}

/**
 * Serves the files of an uploaded game inside the sandboxed iframe.
 *
 * Access is granted by the capability token in the path (the sandboxed iframe
 * has an opaque origin, so session cookies are not available). Every response
 * carries a restrictive CSP with a sandbox directive, so even a direct visit
 * cannot reach the application origin, cookies or external network.
 */
@Controller()
export class GameContentController {
  constructor(private readonly packages: GamePackagesService) {}

  private csp(req: Request): string {
    const host = String(req.headers.host || '').replace(/[^A-Za-z0-9.:\-[\]]/g, '');
    const origin = host ? 'https://' + host + ' http://' + host : "'self'";
    return [
      'sandbox allow-scripts allow-forms allow-modals allow-pointer-lock allow-downloads',
      "default-src " + origin + " data: blob: 'unsafe-inline' 'unsafe-eval'",
      "connect-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'"
    ].join('; ');
  }

  @Get('game-content/:token/*')
  async content(
    @Param('token') token: string,
    @Param('0') filePath: string,
    @Req() req: Request,
    @Res() res: Response
  ) {
    const file = await this.packages.content(token, filePath);
    res.setHeader('Content-Type', file.contentType || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', this.csp(req));
    res.status(200).send(file.content);
  }
}
