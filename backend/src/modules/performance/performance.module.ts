import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Exam, ExamAttempt, GradingRecord, PublishedResult, Student, Workspace } from '../../database/entities';
import { StudentPerformanceService } from './student-performance.service';
import { StudentPerformanceController } from './performance.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([Student, ExamAttempt, GradingRecord, PublishedResult, Exam, Workspace])
  ],
  controllers: [StudentPerformanceController],
  providers: [StudentPerformanceService]
})
export class PerformanceModule {}
