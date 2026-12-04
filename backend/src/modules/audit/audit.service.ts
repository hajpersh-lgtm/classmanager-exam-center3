import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditEvent } from '../../database/entities';

export interface AuditInput {
  workspaceId?: string | null;
  actorUserId?: string | null;
  actorStudentId?: string | null;
  action: string;
  entity?: string;
  entityId?: string;
  metadata?: Record<string, unknown>;
  ip?: string;
}

@Injectable()
export class AuditService {
  constructor(@InjectRepository(AuditEvent) private readonly events: Repository<AuditEvent>) {}

  async record(input: AuditInput): Promise<void> {
    await this.events.insert({
      workspaceId: input.workspaceId ?? null,
      actorUserId: input.actorUserId ?? null,
      actorStudentId: input.actorStudentId ?? null,
      action: input.action,
      entity: input.entity ?? '',
      entityId: input.entityId ?? '',
      metadata: input.metadata ?? {},
      ip: input.ip ?? ''
    });
  }

  async list(workspaceId: string, limit = 100) {
    return this.events.find({ where: { workspaceId }, order: { createdAt: 'DESC' }, take: Math.min(limit, 500) });
  }
}
