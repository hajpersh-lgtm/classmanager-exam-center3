import { Controller, Get, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { ParticipationTitlesService } from './titles.service';

/**
 * The student's own participation title.
 *
 * The identity comes from the authenticated session and nothing else: the route
 * takes no id, and a `studentId` smuggled into the query string is ignored
 * rather than honoured. The route is read-only, so a student can never write
 * their counter or their title.
 */
@Controller('student')
@UseGuards(SessionGuard)
export class ParticipationTitlesController {
  constructor(private readonly titles: ParticipationTitlesService) {}

  @Get('titles')
  mine(@CurrentPrincipal() principal: Principal) {
    if (principal.kind !== 'student') throw errors.forbidden('این بخش مخصوص دانش‌آموزان است.');
    return this.titles.forStudent(principal.studentId);
  }
}
