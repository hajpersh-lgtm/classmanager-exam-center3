import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  CmqAnswerConfirmation,
  CmqImportApproval,
  CmqImportReview,
  CmqSourceDocument,
  Question,
  QuestionReport,
  User,
  Workspace
} from '../../database/entities';
import { AdminModule } from '../admin/admin.module';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { TaxonomyModule } from '../taxonomy/taxonomy.module';
import { DedupModule } from '../dedup/dedup.module';
import { QuestionsController } from './questions.controller';
import { CmqSourceDocumentsService } from './cmq-source-documents.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Question,
      QuestionReport,
      Workspace,
      User,
      CmqImportReview,
      CmqImportApproval,
      CmqAnswerConfirmation,
      CmqSourceDocument
    ]),
    AuditModule,
    AdminModule,
    WorkspacesModule,
    TaxonomyModule,
    DedupModule
  ],
  controllers: [QuestionsController],
  providers: [CmqSourceDocumentsService]
})
export class QuestionsModule {}
