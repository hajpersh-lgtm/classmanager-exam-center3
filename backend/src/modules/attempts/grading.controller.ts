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

  @Get('exams/:examId/ai-grading-batches/latest')
  latestAiGradingBatch(@CurrentPrincipal() principal: Principal, @Param('examId') examId: string) {
    return this.service.getLatestAiGradingBatch(teacherId(principal), examId);
  }

  @Post('exams/:examId/ai-grading-batches')
  createAiGradingBatch(@CurrentPrincipal() principal: Principal, @Param('examId') examId: string) {
    return this.service.createAiGradingBatch(teacherId(principal), examId);
  }

  @Get('ai-grading-batches/:batchId')
  aiGradingBatch(@CurrentPrincipal() principal: Principal, @Param('batchId') batchId: string) {
    return this.service.getAiGradingBatch(teacherId(principal), batchId);
  }

  @Post('ai-grading-batches/:batchId/approve-ready')
  approveReadyAiGradingBatch(@CurrentPrincipal() principal: Principal, @Param('batchId') batchId: string) {
    return this.service.approveReadyAiGradingBatch(teacherId(principal), batchId);
  }

  @Post('ai-grading-batches/:batchId/retry-failed')
  retryFailedAiGradingBatch(@CurrentPrincipal() principal: Principal, @Param('batchId') batchId: string) {
    return this.service.retryFailedAiGradingBatch(teacherId(principal), batchId);
  }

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

  @Post('submissions/:attemptId/ai-grading-suggestions')
  suggestAiGrading(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string) {
    return this.service.suggestAiGrading(principal, attemptId);
  }

  @Patch('submissions/:attemptId/grade')
  grade(@CurrentPrincipal() principal: Principal, @Param('attemptId') attemptId: string, @Body() body: any) {
    return this.service.grade(teacherId(principal), attemptId, body?.scores || {}, body?.feedback);
  }

  /**
   * One question's mark, adjusted on its own. Any question may be adjusted —
   * an automatically graded one included — and a grouped true/false question
   * takes a per-statement map. The whole-sheet route above stays the batch path.
   */
  @Patch('submissions/:attemptId/questions/:questionId/score')
  adjustQuestion(
    @CurrentPrincipal() principal: Principal,
    @Param('attemptId') attemptId: string,
    @Param('questionId') questionId: string,
    @Body() body: any
  ) {
    return this.service.adjustQuestionScore(teacherId(principal), attemptId, questionId, {
      score: body?.score,
      statements: body?.statements,
      feedback: body?.feedback
    });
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
