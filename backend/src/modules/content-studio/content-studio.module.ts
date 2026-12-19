import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Question } from '../../database/entities';
import { AdminModule } from '../admin/admin.module';
import { AiModule } from '../ai/ai.module';
import { AuditModule } from '../audit/audit.module';
import { ContentStudioController } from './content-studio.controller';
import { ContentStudioCredentialsService } from './content-studio-credentials.service';
import { ContentStudioCurriculumService } from './content-studio-curriculum.service';
import { ContentStudioDashboardService } from './content-studio-dashboard.service';
import { ContentStudioGatewayService } from './content-studio-gateway.service';
import { ContentStudioGenerationService } from './content-studio-generation.service';
import { ContentStudioQuotaService } from './content-studio-quota.service';
import { ContentStudioReviewService } from './content-studio-review.service';
import { ContentStudioSourcesService } from './content-studio-sources.service';
import { ContentStudioValidationService } from './content-studio-validation.service';
import { PdfExtractionService } from './pdf-extraction.service';

@Module({
  imports: [TypeOrmModule.forFeature([Question]), AdminModule, AuditModule, AiModule],
  controllers: [ContentStudioController],
  providers: [
    PdfExtractionService,
    ContentStudioSourcesService,
    ContentStudioCurriculumService,
    ContentStudioQuotaService,
    ContentStudioCredentialsService,
    ContentStudioGatewayService,
    ContentStudioValidationService,
    ContentStudioGenerationService,
    ContentStudioReviewService,
    ContentStudioDashboardService
  ],
  exports: [PdfExtractionService, ContentStudioValidationService, ContentStudioGenerationService]
})
export class ContentStudioModule {}
