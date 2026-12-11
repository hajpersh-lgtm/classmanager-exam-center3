import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Question, QuestionReport, User, Workspace } from '../../database/entities';
import { AdminModule } from '../admin/admin.module';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { TaxonomyModule } from '../taxonomy/taxonomy.module';
import { DedupModule } from '../dedup/dedup.module';
import { QuestionsController } from './questions.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([Question, QuestionReport, Workspace, User]),
    AuditModule,
    AdminModule,
    WorkspacesModule,
    TaxonomyModule,
    DedupModule
  ],
  controllers: [QuestionsController]
})
export class QuestionsModule {}
