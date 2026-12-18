import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { parseListWindow } from '../../common/pagination';
import { AttemptsService } from './attempts.service';

function teacherId(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden('این بخش مخصوص معلمان است.');
  return principal.userId;
}

@Controller()
@UseGuards(SessionGuard)
export class GradingController {
  constructor(private readonly service: AttemptsService) {}

  /**
   * `?page`/`?pageSize` opt into the paginated envelope; without them the route
   * answers with the bare array it always did, so no existing caller breaks.
   */
  @Get('exams/:examId/submissions')
  submissions(
    @CurrentPrincipal() principal: Principal,
    @Param('examId') examId: string,
    @Query() query?: Record<string, unknown>
  ) {
    return this.service.listSubmissions(teacherId(principal), examId, parseListWindow(query));
  }

  @Get('submissions/:attemptId')
  submission(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string) {
    return this.service.getSubmission(teacherId(principal), attemptId);
  }

  @Patch('submissions/:attemptId/grade')
  grade(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string, @Body() body: any) {
    return this.service.grade(teacherId(principal), attemptId, body?.scores || {}, body?.feedback);
  }

  @Post('submissions/:attemptId/finalize')
  finalize(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string) {
    return this.service.finalize(teacherId(principal), attemptId);
  }

  @Post('submissions/:attemptId/release')
  release(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string) {
    return this.service.release(teacherId(principal), attemptId);
  }

  @Post('submissions/:attemptId/reopen')
  reopen(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string) {
    return this.service.reopen(teacherId(principal), attemptId);
  }

  @Get('exams/:examId/report')
  report(@CurrentPrincipal() principal: Principal, @Param('examId') examId: string) {
    return this.service.report(teacherId(principal), examId);
  }
}
