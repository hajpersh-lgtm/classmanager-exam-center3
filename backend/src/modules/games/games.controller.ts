import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { GamesService } from './games.service';

function teacherId(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden('این بخش مخصوص معلمان است.');
  return principal.userId;
}

/**
 * Teacher-facing educational-game API: the game bank, the builder's save
 * operations, publishing and assignment management, plus analytics.
 */
@Controller()
@UseGuards(SessionGuard)
export class GamesController {
  constructor(private readonly games: GamesService) {}

  // ------------------------------------------------------------------- bank

  @Get('workspaces/:workspaceId/games')
  list(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Query() query: Record<string, any>) {
    return this.games.listGames(teacherId(principal), workspaceId, query);
  }

  @Post('workspaces/:workspaceId/games')
  create(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    return this.games.createGame(teacherId(principal), workspaceId, body);
  }

  @Get('games/:id')
  get(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.games.getGame(teacherId(principal), id);
  }

  @Patch('games/:id')
  update(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    return this.games.updateGame(teacherId(principal), id, body);
  }

  @Delete('games/:id')
  archive(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.games.archiveGame(teacherId(principal), id);
  }

  @Post('workspaces/:workspaceId/games/:id/duplicate')
  duplicate(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Param('id') id: string) {
    return this.games.duplicateGame(teacherId(principal), workspaceId, id);
  }

  @Post('games/:id/publish')
  @HttpCode(200)
  publish(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.games.publishGame(teacherId(principal), id);
  }

  @Post('games/:id/share')
  @HttpCode(200)
  share(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    return this.games.setSharing(teacherId(principal), id, body?.shared === true);
  }

  // ------------------------------------------------------------- assignments

  @Get('workspaces/:workspaceId/game-assignments')
  listAssignments(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Query() query: Record<string, any>
  ) {
    return this.games.listAssignments(teacherId(principal), workspaceId, query);
  }

  @Post('workspaces/:workspaceId/game-assignments')
  createAssignment(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    return this.games.createAssignment(teacherId(principal), workspaceId, body);
  }

  @Patch('game-assignments/:id')
  updateAssignment(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    return this.games.updateAssignment(teacherId(principal), id, body);
  }

  @Delete('game-assignments/:id')
  archiveAssignment(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    return this.games.archiveAssignment(teacherId(principal), id);
  }

  // --------------------------------------------------------------- analytics

  @Get('game-assignments/:id/report')
  report(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() query: Record<string, any>) {
    return this.games.assignmentReport(teacherId(principal), id, query);
  }

  @Get('game-attempts/:attemptId/result')
  attemptResult(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string) {
    return this.games.attemptResult(teacherId(principal), attemptId);
  }

  @Get('workspaces/:workspaceId/game-reports')
  workspaceReport(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string) {
    return this.games.workspaceReport(teacherId(principal), workspaceId);
  }
}
