import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { AiTeacherAssistantController } from './ai-teacher-assistant.controller';
import { AiTeacherAssistantService } from './ai-teacher-assistant.service';

@Module({
  imports: [AiModule, AuditModule, WorkspacesModule],
  controllers: [AiTeacherAssistantController],
  providers: [AiTeacherAssistantService]
})
export class AiTeacherAssistantModule {}
