import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiQuotaAdjustment, AiTeacherLimit, AiUsageCounter, AiUsageEvent } from '../../database/entities';
import { AdminModule } from '../admin/admin.module';
import { AuditModule } from '../audit/audit.module';
import { FeaturesModule } from '../features/features.module';
import { SettingsModule } from '../settings/settings.module';
import { AiAdminController } from './ai-admin.controller';
import { AiAdminService } from './ai-admin.service';
import { AiController } from './ai.controller';
import { AiGatewayService } from './ai-gateway.service';
import { AiQuotaService } from './ai-quota.service';
import { AiStatusService } from './ai-status.service';
import { AiTaskRouterService } from './ai-task-router.service';
import { AiProviderCircuitBreakerService } from './ai-provider-circuit-breaker.service';
import { AiTaskSpendBudgetService } from './ai-task-spend-budget.service';
import { AiObservabilityService } from './ai-observability.service';
import { AiProviderCredentialsService } from './ai-provider-credentials.service';
import { AiUsageService } from './ai-usage.service';
import { AiWorkflowService } from './ai-workflow.service';
import { AiProviderRegistry, createDefaultProviderRegistry } from './providers/registry';

@Module({
  imports: [
    TypeOrmModule.forFeature([AiUsageEvent, AiUsageCounter, AiTeacherLimit, AiQuotaAdjustment]),
    AdminModule,
    AuditModule,
    FeaturesModule,
    SettingsModule
  ],
  controllers: [AiController, AiAdminController],
  providers: [
    AiQuotaService,
    AiUsageService,
    AiAdminService,
    AiStatusService,
    AiTaskRouterService,
    AiProviderCircuitBreakerService,
    AiTaskSpendBudgetService,
    AiObservabilityService,
    AiProviderCredentialsService,
    AiGatewayService,
    AiWorkflowService,
    { provide: AiProviderRegistry, useFactory: createDefaultProviderRegistry }
  ],
  exports: [AiGatewayService, AiProviderRegistry, AiWorkflowService]
})
export class AiModule {}
