import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  Question,
  TaxonomyChapter,
  TaxonomyGrade,
  TaxonomyGradeSubject,
  TaxonomySubject,
  TaxonomyTopic,
  User
} from '../../database/entities';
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
      Question,
      User
    ])
  ],
  controllers: [TaxonomyController],
  providers: [TaxonomyService],
  exports: [TaxonomyService]
})
export class TaxonomyModule {}
