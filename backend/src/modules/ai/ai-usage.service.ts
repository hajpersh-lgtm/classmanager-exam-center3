import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AiUsageEvent } from '../../database/entities';
import { AiProviderUsage } from './providers/ai-provider';

export interface AiUsageInput {
  userId: string;
  workspaceId?: string | null;
  feature: string;
  provider: string;
  model: string;
  status: 'succeeded' | 'failed' | 'rejected';
  errorCode?: string | null;
  usage?: AiProviderUsage;
  latencyMs?: number;
  metadata?: Record<string, unknown>;
}

/**
 * Usage ledger. Only routing and accounting fields are stored — never prompts,
 * generated text or provider responses.
 */
@Injectable()
export class AiUsageService {
  constructor(@InjectRepository(AiUsageEvent) private readonly events: Repository<AiUsageEvent>) {}

  /** Returns the stored event id; the gateway uses it as the refund token. */
  async record(input: AiUsageInput): Promise<string | null> {
    const inserted = await this.events.insert({
      userId: input.userId,
      workspaceId: input.workspaceId ?? null,
      feature: input.feature,
      provider: input.provider,
      model: input.model,
      status: input.status,
      errorCode: input.errorCode ?? null,
      promptTokens: input.usage?.promptTokens ?? null,
      completionTokens: input.usage?.completionTokens ?? null,
      totalTokens: input.usage?.totalTokens ?? null,
      latencyMs: Math.max(0, Math.round(input.latencyMs ?? 0)),
      metadata: input.metadata ?? {}
    });
    const id = inserted.identifiers[0]?.id;
    return typeof id === 'string' ? id : null;
  }

  /** Newest-first history for one teacher. Other teachers are never included. */
  async listForUser(userId: string, limit = 20) {
    return this.events.find({
      where: { userId },
      order: { createdAt: 'DESC' },
      take: Math.min(Math.max(limit, 1), 100)
    });
  }
}
