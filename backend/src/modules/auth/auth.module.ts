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
import { FeaturesModule } from '../features/features.module';
import { SettingsModule } from '../settings/settings.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AuthEventsService } from './auth-events.service';
import { AuthEventRetention } from './auth-events-retention.service';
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
    AuditModule,
    FeaturesModule,
    SettingsModule
  ],
  controllers: [AuthController],
  // `AuthEventsService` is global like the rest of this module: the admin
  // panel, the recovery service and the moderation actions all record events.
  providers: [AuthService, AuthEventsService, AuthEventRetention, SessionGuard],
  exports: [AuthService, AuthEventsService, AuthEventRetention, SessionGuard]
})
export class AuthModule {}
