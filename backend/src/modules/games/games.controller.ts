import { Body, Controller, Delete, Get, Param, Post, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WorkspaceGame } from '../../database/entities';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';

function userId(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

function text(value: unknown, max: number): string {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/**
 * Educational-game metadata of a workspace — the same records the offline
 * workspace keeps (title, subject, grade, description). The offline app does
 * not run games either, so this endpoint never claims more than metadata.
 */
@Controller()
@UseGuards(SessionGuard)
export class GamesController {
  constructor(
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    @InjectRepository(WorkspaceGame) private readonly games: Repository<WorkspaceGame>
  ) {}

  @Get('workspaces/:workspaceId/games')
  async list(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    await this.access.requireMember(userId(principal), workspaceId);
    const rows = await this.games.find({ where: { workspaceId }, order: { createdAt: 'DESC' } });
    return rows.map((row) => this.view(row));
  }

  @Post('workspaces/:workspaceId/games')
  async create(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const title = text(body?.title, 160);
    if (!title) throw errors.validation('نام بازی الزامی است.');
    const row = await this.games.save({
      workspaceId,
      title,
      subject: text(body?.subject, 60),
      grade: text(body?.grade, 20),
      description: text(body?.description, 1000),
      status: 'metadata_only',
      createdBy: actor
    });
    await this.audit.record({ workspaceId, actorUserId: actor, action: 'game.created', entity: 'game', entityId: row.id });
    return this.view(row);
  }

  @Delete('games/:id')
  async remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.games.findOne({ where: { id } });
    if (!row) throw errors.notFound('بازی پیدا نشد.');
    const actor = userId(principal);
    await this.access.requireManager(actor, row.workspaceId);
    await this.games.delete({ id });
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: actor, action: 'game.deleted', entity: 'game', entityId: id });
    return { ok: true };
  }

  private view(row: WorkspaceGame) {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      title: row.title,
      subject: row.subject,
      grade: row.grade,
      description: row.description,
      status: row.status,
      createdAt: row.createdAt
    };
  }
}
