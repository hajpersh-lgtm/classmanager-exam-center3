import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { AdminController } from './admin.controller';
import { PermissionsGuard } from './admin.guard';
import { PlatformAdminService } from './admin.service';

@Module({
  imports: [TypeOrmModule.forFeature([User]), AuditModule],
  controllers: [AdminController],
  providers: [PlatformAdminService, PermissionsGuard],
  exports: [PlatformAdminService, PermissionsGuard]
})
export class AdminModule {}
