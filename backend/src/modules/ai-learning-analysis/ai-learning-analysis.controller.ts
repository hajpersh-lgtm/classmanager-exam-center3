import { Controller, Param, Post, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { AiLearningAnalysisService } from './ai-learning-analysis.service';

@Controller()
@UseGuards(SessionGuard)
export class AiLearningAnalysisController {
  constructor(private readonly service: AiLearningAnalysisService) {}

  @Post('exams/:examId/ai-learning-analysis')
  analyzeExam(@CurrentPrincipal() principal: Principal, @Param('examId') examId: string) {
    if (principal.kind !== 'user') throw errors.forbidden('این قابلیت مخصوص معلمان است.');
    return this.service.analyzeExam(principal, examId);
  }
}
