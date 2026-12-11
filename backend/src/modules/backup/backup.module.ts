import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  BackupDownloadToken,
  BackupRecord,
  BackupRestoreJob,
  BackupSetting
} from '../../database/entities';
import { AuditModule } from '../audit/audit.module';
import { AdminModule } from '../admin/admin.module';
import { BackupAdminController } from './backup-admin.controller';
import { BackupExecutor } from './backup.executor';
import { BackupRestoreService } from './backup-restore.service';
import { BackupRunner } from './backup-runner.service';
import { BackupService } from './backup.service';

/**
 * Backup & Restore Center (Phase I-3).
 *
 * Reuses the platform permission guard, the scoped re-authentication service
 * and the audit trail from `AdminModule`. Its only storage is the four additive
 * tables from migration 33 plus encrypted archives under `BACKUP_DIR`.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([BackupRecord, BackupRestoreJob, BackupDownloadToken, BackupSetting]),
    AuditModule,
    AdminModule
  ],
  controllers: [BackupAdminController],
  providers: [BackupService, BackupExecutor, BackupRestoreService, BackupRunner],
  exports: [BackupService]
})
export class BackupModule {}
