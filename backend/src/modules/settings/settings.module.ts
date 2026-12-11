import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PlatformSetting } from '../../database/entities';
import { MaintenanceInterceptor } from './maintenance.interceptor';
import { PlatformSettingsService } from './platform-settings.service';

@Module({
  imports: [TypeOrmModule.forFeature([PlatformSetting])],
  providers: [PlatformSettingsService, { provide: APP_INTERCEPTOR, useClass: MaintenanceInterceptor }],
  exports: [PlatformSettingsService]
})
export class SettingsModule {}
