import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Question, QuestionReport, User } from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { TaxonomyModule } from '../taxonomy/taxonomy.module';
import { QuestionsController } from './questions.controller';

@Module({
  imports: [TypeOrmModule.forFeature([Question, QuestionReport, User]), AuditModule, WorkspacesModule, TaxonomyModule],
  controllers: [QuestionsController]
})
export class QuestionsModule {}
