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

  /** One supervision event from the student's own browser (proctored exams). */
  @Post('attempts/:attemptId/proctoring')
  proctoring(
    @CurrentPrincipal() principal: Principal,
    @Param('attemptId') attemptId: string,
    @Body() body: any
  ) {
    return this.service.recordProctoring(studentId(principal), attemptId, body?.type);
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
