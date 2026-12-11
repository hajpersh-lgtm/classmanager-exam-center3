import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  CreatorPublication,
  Exam,
  Game,
  TeacherProfile,
  TeacherProfilePhoto,
  User,
  Workspace
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { CreatorController } from './creator.controller';
import { CreatorService } from './creator.service';
import { PublicCreatorController } from './public-creator.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      CreatorPublication,
      TeacherProfile,
      TeacherProfilePhoto,
      Exam,
      Game,
      User,
      Workspace
    ]),
    AuditModule
  ],
  controllers: [CreatorController, PublicCreatorController],
  providers: [CreatorService]
})
export class CreatorModule {}
