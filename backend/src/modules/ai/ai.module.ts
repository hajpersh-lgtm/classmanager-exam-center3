import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiTeacherLimit, AiUsageCounter, AiUsageEvent } from '../../database/entities';
import { AdminModule } from '../admin/admin.module';
import { AuditModule } from '../audit/audit.module';
import { AiController } from './ai.controller';
import { AiGatewayService } from './ai-gateway.service';
import { AiQuotaService } from './ai-quota.service';
import { AiUsageService } from './ai-usage.service';
import { AiProviderRegistry, createDefaultProviderRegistry } from './providers/registry';

@Module({
  imports: [TypeOrmModule.forFeature([AiUsageEvent, AiUsageCounter, AiTeacherLimit]), AdminModule, AuditModule],
  controllers: [AiController],
  providers: [
    AiQuotaService,
    AiUsageService,
    AiGatewayService,
    { provide: AiProviderRegistry, useFactory: createDefaultProviderRegistry }
  ],
  exports: [AiGatewayService]
})
export class AiModule {}
