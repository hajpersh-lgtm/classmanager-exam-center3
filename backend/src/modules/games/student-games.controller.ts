import { Body, Controller, Get, HttpCode, Param, Post, Put, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { GamesService } from './games.service';

function studentId(principal: Principal): string {
  if (principal.kind !== 'student') throw errors.forbidden('این بخش مخصوص دانش‌آموزان است.');
  return principal.studentId;
}

/**
 * Student gameplay API. The identity always comes from the session; the
 * student id is never read from the request.
 */
@Controller('student')
@UseGuards(SessionGuard)
export class StudentGamesController {
  constructor(private readonly games: GamesService) {}

  @Get('games')
  list(@CurrentPrincipal() principal: Principal) {
    return this.games.listStudentGames(studentId(principal));
  }

  @Get('games/:assignmentId')
  game(@CurrentPrincipal() principal: Principal, @Param('assignmentId') assignmentId: string) {
    return this.games.getStudentGame(studentId(principal), assignmentId);
  }

  @Post('games/:assignmentId/start')
  start(@CurrentPrincipal() principal: Principal, @Param('assignmentId') assignmentId: string) {
    return this.games.startGame(studentId(principal), assignmentId);
  }

  @Get('game-attempts/:attemptId')
  attempt(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string) {
    return this.games.getStudentAttempt(studentId(principal), attemptId);
  }

  @Put('game-attempts/:attemptId/progress')
  progress(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string, @Body() body: any) {
    return this.games.saveProgress(studentId(principal), attemptId, body?.answers);
  }

  @Post('game-attempts/:attemptId/finish')
  finish(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string, @Body() body: any) {
    return this.games.finishAttempt(studentId(principal), attemptId, body?.token ? String(body.token) : undefined);
  }

  /** A bridge message from an uploaded HTML5 game (completion / score). */
  @Post('game-attempts/:attemptId/result')
  @HttpCode(200)
  htmlResult(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string, @Body() body: any) {
    return this.games.submitHtmlResult(studentId(principal), attemptId, body);
  }

  @Get('game-attempts/:attemptId/result')
  result(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string) {
    return this.games.getStudentResult(studentId(principal), attemptId);
  }
}
