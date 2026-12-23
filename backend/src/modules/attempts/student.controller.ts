import { Body, Controller, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { AttemptsService } from './attempts.service';

function studentId(principal: Principal): string {
  if (principal.kind !== 'student') throw errors.forbidden('این بخش مخصوص دانش‌آموزان است.');
  return principal.studentId;
}

@Controller('student')
@UseGuards(SessionGuard)
export class StudentAttemptsController {
  constructor(private readonly service: AttemptsService) {}

  @Get('assignments')
  assignments(@CurrentPrincipal() principal: Principal) {
    return this.service.listStudentAssignments(studentId(principal));
  }

  @Post('assignments/:assignmentId/start')
  start(@CurrentPrincipal() principal: Principal, @Param('assignmentId') assignmentId: string) {
    return this.service.start(studentId(principal), assignmentId);
  }

  @Get('attempts/:attemptId')
  get(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string) {
    return this.service.getAttempt(studentId(principal), attemptId);
  }

  @Put('attempts/:attemptId/answers/:questionId')
  saveAnswer(
    @CurrentPrincipal() principal: Principal,
    @Param('attemptId') attemptId: string,
    @Param('questionId') questionId: string,
    @Body() body: any
  ) {
    return this.service.saveAnswer(studentId(principal), attemptId, questionId, body?.answer);
  }

  @Post('attempts/:attemptId/flag')
  flag(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string, @Body() body: any) {
    return this.service.setFlag(studentId(principal), attemptId, String(body?.questionId || ''), body?.flagged === true);
  }

  /**
   * Moves to a question in the attempt's own order. With «امکان بازگشت به سؤال
   * قبلی» off, a position before the one already reached is refused here — the
   * page hides the way back, the API is what enforces it.
   */
  @Post('attempts/:attemptId/position')
  position(
    @CurrentPrincipal() principal: Principal,
    @Param('attemptId') attemptId: string,
    @Body() body: any
  ) {
    return this.service.setPosition(studentId(principal), attemptId, body?.index);
  }

  /**
   * One monitoring event (`tab_hidden`, `paste`, `offline`, …). The server owns
   * the clock, the accepted kinds and the per-attempt cap; the body carries no
   * content, only what happened and how long it lasted.
   */
  @Post('attempts/:attemptId/events')
  event(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string, @Body() body: any) {
    return this.service.recordProctoringEvent(studentId(principal), attemptId, body);
  }

  @Post('attempts/:attemptId/submit')
  submit(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string) {
    return this.service.submit(studentId(principal), attemptId);
  }

  @Get('attempts/:attemptId/result')
  result(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string) {
    return this.service.getResult(studentId(principal), attemptId);
  }
}
