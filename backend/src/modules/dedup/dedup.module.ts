import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ContentDuplicate, Game, Question, SharedExam } from '../../database/entities';
import { AdminModule } from '../admin/admin.module';
import { DedupController } from './dedup.controller';
import { DedupService } from './dedup.service';

@Module({
  imports: [TypeOrmModule.forFeature([ContentDuplicate, Question, SharedExam, Game]), AdminModule],
  controllers: [DedupController],
  providers: [DedupService],
  exports: [DedupService]
})
export class DedupModule {}
