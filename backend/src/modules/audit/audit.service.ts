import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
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

  /**
   * Writes one audit row. An optional manager lets a caller record the event in
   * the same transaction as the change it describes, so a failed operation can
   * never leave an audit row for a decision that did not commit.
   */
  async record(input: AuditInput, manager?: EntityManager): Promise<void> {
    const target = manager ? manager.getRepository(AuditEvent) : this.events;
    await target.insert({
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
