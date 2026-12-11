import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ContentDuplicate, Game, Question, SharedExam } from '../../database/entities';
import { AdminModule } from '../admin/admin.module';
import { AuditModule } from '../audit/audit.module';
import { DedupController } from './dedup.controller';
import { DedupService } from './dedup.service';

@Module({
  // AdminModule now imports GamesModule, which imports this module; the
  // forwardRef defers reading AdminModule until both sides have loaded.
  imports: [
    TypeOrmModule.forFeature([ContentDuplicate, Question, SharedExam, Game]),
    forwardRef(() => AdminModule),
    AuditModule
  ],
  controllers: [DedupController],
  providers: [DedupService],
  exports: [DedupService]
})
export class DedupModule {}
