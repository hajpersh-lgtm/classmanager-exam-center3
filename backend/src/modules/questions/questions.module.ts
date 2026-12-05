import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Question, QuestionReport } from '../../database/entities';
import { AdminModule } from '../admin/admin.module';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { TaxonomyModule } from '../taxonomy/taxonomy.module';
import { QuestionsController } from './questions.controller';

@Module({
  imports: [TypeOrmModule.forFeature([Question, QuestionReport]), AuditModule, AdminModule, WorkspacesModule, TaxonomyModule],
  controllers: [QuestionsController]
})
export class QuestionsModule {}
