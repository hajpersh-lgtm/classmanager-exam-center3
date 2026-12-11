import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  Question,
  TaxonomyChapter,
  TaxonomyField,
  TaxonomyFieldSubject,
  TaxonomyGrade,
  TaxonomyGradeSubject,
  TaxonomySubject,
  TaxonomyTopic
} from '../../database/entities';
import { AdminModule } from '../admin/admin.module';
import { AuditModule } from '../audit/audit.module';
import { TaxonomyAdminController } from './taxonomy-admin.controller';
import { TaxonomyController } from './taxonomy.controller';
import { TaxonomyService } from './taxonomy.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      TaxonomyGrade,
      TaxonomySubject,
      TaxonomyGradeSubject,
      TaxonomyChapter,
      TaxonomyTopic,
      TaxonomyField,
      TaxonomyFieldSubject,
      Question
    ]),
    AdminModule,
    AuditModule
  ],
  controllers: [TaxonomyController, TaxonomyAdminController],
  providers: [TaxonomyService],
  exports: [TaxonomyService]
})
export class TaxonomyModule {}
