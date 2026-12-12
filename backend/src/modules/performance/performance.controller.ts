import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { StudentPerformanceService } from './student-performance.service';

function studentId(principal: Principal): string {
  if (principal.kind !== 'student') throw errors.forbidden('این بخش مخصوص دانش‌آموزان است.');
  return principal.studentId;
}

/**
 * The student's own performance overview.
 *
 * The student is always the signed-in account: there is no student id in the
 * path or the query, so a request can never ask for somebody else's history.
 * The only accepted input narrows the view to one of the student's own
 * workspaces.
 */
@Controller('student')
@UseGuards(SessionGuard)
export class StudentPerformanceController {
  constructor(private readonly service: StudentPerformanceService) {}

  @Get('performance')
  performance(@CurrentPrincipal() principal: Principal, @Query('workspaceId') workspaceId?: string) {
    const scoped = String(workspaceId || '').trim();
    return this.service.overview(studentId(principal), scoped || undefined);
  }
}
