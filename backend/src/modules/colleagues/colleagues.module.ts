import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Exam, Game, Question, TeacherAvatar, TeacherProfile, User } from '../../database/entities';
import { ColleaguesController } from './colleagues.controller';

@Module({
  imports: [TypeOrmModule.forFeature([User, TeacherProfile, TeacherAvatar, Question, Exam, Game])],
  controllers: [ColleaguesController]
})
export class ColleaguesModule {}
