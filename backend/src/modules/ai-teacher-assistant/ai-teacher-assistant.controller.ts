import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { AiTeacherAssistantService } from './ai-teacher-assistant.service';

@Controller('teacher')
@UseGuards(SessionGuard)
export class AiTeacherAssistantController {
  constructor(private readonly service: AiTeacherAssistantService) {}

  @Post('ai-assistant')
  ask(@CurrentPrincipal() principal: Principal, @Body() body: { question?: unknown }) {
    if (principal.kind !== 'user') throw errors.forbidden('این قابلیت مخصوص معلمان است.');
    return this.service.ask(principal, body?.question);
  }
}
