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
    AdminModule
  ],
  controllers: [TaxonomyController],
  providers: [TaxonomyService],
  exports: [TaxonomyService]
})
export class TaxonomyModule {}
