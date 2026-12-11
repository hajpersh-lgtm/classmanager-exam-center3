import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { AnalyticsService } from './analytics.service';

function teacherId(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden('این بخش مخصوص معلمان است.');
  return principal.userId;
}

/**
 * Exam analytics. Every route is teacher-only and resolves the workspace from
 * the exam itself, so a teacher can never read another workspace's data.
 */
@Controller('analytics')
@UseGuards(SessionGuard)
export class AnalyticsController {
  constructor(private readonly service: AnalyticsService) {}

  @Get('exams/:examId')
  examDashboard(
    @CurrentPrincipal() principal: Principal,
    @Param('examId') examId: string,
    @Query() query: Record<string, string>
  ) {
    return this.service.examDashboard(teacherId(principal), examId, {
      classId: query.classId || undefined,
      subject: query.subject || undefined,
      from: query.from || undefined,
      to: query.to || undefined
    });
  }

  @Get('exams/:examId/students/:studentId')
  studentAnalysis(
    @CurrentPrincipal() principal: Principal,
    @Param('examId') examId: string,
    @Param('studentId') studentId: string
  ) {
    return this.service.studentAnalysis(teacherId(principal), examId, studentId);
  }
}
