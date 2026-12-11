import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  Announcement,
  Notification,
  SupportAttachment,
  SupportEvent,
  SupportMessage,
  SupportTicket,
  User,
  Workspace
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { AdminModule } from '../admin/admin.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { SupportAdminController } from './support-admin.controller';
import { SupportAdminService } from './support-admin.service';
import { SupportController } from './support.controller';
import { SupportService } from './support.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      SupportTicket,
      SupportMessage,
      SupportAttachment,
      SupportEvent,
      Notification,
      Announcement,
      User,
      Workspace
    ]),
    AuditModule,
    NotificationsModule,
    AdminModule,
    WorkspacesModule
  ],
  controllers: [SupportController, SupportAdminController],
  providers: [SupportService, SupportAdminService]
})
export class SupportModule {}
