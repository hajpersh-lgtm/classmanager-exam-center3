import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ClassRoom,
  RefreshSession,
  Student,
  StudentCredential,
  TeacherProfile,
  TeacherProfilePhoto,
  User,
  Workspace,
  WorkspaceMembership
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { SessionGuard } from './session.guard';

@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([
      User,
      Workspace,
      WorkspaceMembership,
      Student,
      StudentCredential,
      RefreshSession,
      TeacherProfile,
      TeacherProfilePhoto,
      ClassRoom
    ]),
    AuditModule
  ],
  controllers: [AuthController],
  providers: [AuthService, SessionGuard],
  exports: [AuthService, SessionGuard]
})
export class AuthModule {}
