import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { AiLearningAnalysisController } from './ai-learning-analysis.controller';
import { AiLearningAnalysisService } from './ai-learning-analysis.service';

@Module({
  imports: [AiModule, AuditModule, WorkspacesModule],
  controllers: [AiLearningAnalysisController],
  providers: [AiLearningAnalysisService]
})
export class AiLearningAnalysisModule {}
