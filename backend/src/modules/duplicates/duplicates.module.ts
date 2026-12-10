import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ContentDuplicate, Exam, Game, Question, SharedExam, User, Workspace } from '../../database/entities';
import { AdminModule } from '../admin/admin.module';
import { AuditModule } from '../audit/audit.module';
import { DuplicatesController } from './duplicates.controller';
import { DuplicatesService } from './duplicates.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([ContentDuplicate, Question, Exam, Game, SharedExam, User, Workspace]),
    AdminModule,
    AuditModule
  ],
  controllers: [DuplicatesController],
  providers: [DuplicatesService],
  exports: [DuplicatesService]
})
export class DuplicatesModule {}
