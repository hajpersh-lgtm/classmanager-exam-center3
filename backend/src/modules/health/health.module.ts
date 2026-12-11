import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HealthIncident } from '../../database/entities';
import { AdminModule } from '../admin/admin.module';
import { HealthAdminController } from './health-admin.controller';
import { HealthController } from './health.controller';
import { HealthService } from './health.service';

/**
 * Operational health (Phase I-2).
 *
 * `HealthController` is the public liveness/readiness surface; the detailed
 * diagnostics live in `HealthAdminController`, which reuses the platform
 * permission guard from `AdminModule`. The incident table is its only own
 * storage, and it is deliberately not the audit trail.
 */
@Module({
  imports: [TypeOrmModule.forFeature([HealthIncident]), AdminModule],
  controllers: [HealthController, HealthAdminController],
  providers: [HealthService],
  exports: [HealthService]
})
export class HealthModule {}
