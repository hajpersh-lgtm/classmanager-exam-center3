import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ContentStudioGatewayService } from './content-studio-gateway.service';
import { ContentStudioQuotaService } from './content-studio-quota.service';
import { requestView } from './content-studio.views';

/**
 * Super-admin dashboard for the Content Studio. Every number comes from a real
 * query over the studio tables and the central questions table; nothing is
 * mocked or estimated.
 */
@Injectable()
export class ContentStudioDashboardService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly quota: ContentStudioQuotaService,
    private readonly gateway: ContentStudioGatewayService
  ) {}

  async dashboard() {
    const sourceRows: any[] = await this.dataSource.query(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (WHERE active = true)::int AS active,
         count(*) FILTER (WHERE status = 'ready')::int AS ready,
         count(*) FILTER (WHERE status = 'processing' OR status = 'uploaded')::int AS processing,
         count(*) FILTER (WHERE status = 'needs_ocr')::int AS needs_ocr,
         count(*) FILTER (WHERE status = 'needs_review')::int AS needs_review,
         count(*) FILTER (WHERE status = 'failed')::int AS failed,
         count(*) FILTER (WHERE status = 'archived')::int AS archived
       FROM educational_sources`
    );
    const pagesRows: any[] = await this.dataSource.query(
      `SELECT
         (SELECT count(*)::int FROM educational_source_pages WHERE NOT is_scanned AND text <> '') AS extracted_pages,
         (SELECT count(*)::int FROM educational_source_pages WHERE is_scanned) AS scanned_pages`
    );
    const questionRows: any[] = await this.dataSource.query(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (WHERE status = 'generated')::int AS generated,
         count(*) FILTER (WHERE status = 'pending_validation')::int AS pending_validation,
         count(*) FILTER (WHERE status = 'needs_revision')::int AS needs_revision,
         count(*) FILTER (WHERE status = 'pending_approval')::int AS pending_approval,
         count(*) FILTER (WHERE status = 'approved')::int AS approved,
         count(*) FILTER (WHERE status = 'rejected')::int AS rejected,
         count(*) FILTER (WHERE status = 'transferred')::int AS transferred,
         count(*) FILTER (WHERE status = 'archived')::int AS archived,
         count(*) FILTER (WHERE duplicate_flag = true)::int AS duplicate_suspected
       FROM ai_content_questions`
    );
    const requestRows: any[] = await this.dataSource.query(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (WHERE status = 'running' OR status = 'pending')::int AS running,
         count(*) FILTER (WHERE status = 'completed')::int AS completed,
         count(*) FILTER (WHERE status = 'partial')::int AS partial,
         count(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM ai_content_requests`
    );
    const recentRequests: any[] = await this.dataSource.query(
      `SELECT * FROM ai_content_requests ORDER BY created_at DESC LIMIT 10`
    );
    const recentErrors: any[] = await this.dataSource.query(
      `SELECT id, status, error_code, error_message, created_at, finished_at
         FROM ai_content_requests
        WHERE error_code IS NOT NULL OR status = 'failed'
        ORDER BY created_at DESC LIMIT 10`
    );
    const usage = await this.quota.summary();
    const provider = await this.gateway.describe();
    const providerRows: any[] = await this.dataSource.query(
      `SELECT provider, model, enabled, is_paid FROM ai_content_providers ORDER BY provider`
    );
    const auditRows: any[] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action LIKE 'content_studio.%'`
    );
    const source = sourceRows[0] || {};
    const pages = pagesRows[0] || {};
    const questions = questionRows[0] || {};
    const requests = requestRows[0] || {};
    return {
      sources: {
        total: Number(source.total || 0),
        active: Number(source.active || 0),
        ready: Number(source.ready || 0),
        processing: Number(source.processing || 0),
        needsOcr: Number(source.needs_ocr || 0),
        needsReview: Number(source.needs_review || 0),
        failed: Number(source.failed || 0),
        archived: Number(source.archived || 0)
      },
      pages: {
        extracted: Number(pages.extracted_pages || 0),
        scanned: Number(pages.scanned_pages || 0)
      },
      questions: {
        total: Number(questions.total || 0),
        generated: Number(questions.generated || 0),
        pendingValidation: Number(questions.pending_validation || 0),
        needsRevision: Number(questions.needs_revision || 0),
        pendingApproval: Number(questions.pending_approval || 0),
        approved: Number(questions.approved || 0),
        rejected: Number(questions.rejected || 0),
        transferred: Number(questions.transferred || 0),
        archived: Number(questions.archived || 0),
        duplicateSuspected: Number(questions.duplicate_suspected || 0)
      },
      requests: {
        total: Number(requests.total || 0),
        running: Number(requests.running || 0),
        completed: Number(requests.completed || 0),
        partial: Number(requests.partial || 0),
        failed: Number(requests.failed || 0),
        recent: recentRequests.map((row: any) => requestView(row)),
        recentErrors: recentErrors.map((row) => ({
          id: row.id,
          status: row.status,
          errorCode: row.error_code,
          errorMessage: row.error_message || '',
          createdAt: new Date(row.created_at).toISOString()
        }))
      },
      usage,
      provider,
      providers: providerRows.map((row) => {
        const policy = this.gateway.policyFor(String(row.provider));
        return {
          provider: row.provider,
          model: row.model,
          enabled: policy.allowed && row.enabled === true,
          isPaid: policy.isPaid,
          costStatus: policy.costStatus,
          costLabel: policy.costLabel,
          requiresOptIn: policy.requiresOptIn,
          allowed: policy.allowed
        };
      }),
      auditEvents: Number(auditRows[0]?.n || 0)
    };
  }

  async activity(query: Record<string, string>) {
    const page = Math.max(1, Math.floor(Number(query?.page) || 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(query?.pageSize) || 30)));
    const args: any[] = [];
    const where: string[] = [`e.action LIKE 'content_studio.%'`];
    const action = String(query?.action || '').trim();
    if (action) {
      args.push(`${action}%`);
      where.push(`e.action LIKE $${args.length}`);
    }
    const clause = `WHERE ${where.join(' AND ')}`;
    const totalRows: any[] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM audit_events e ${clause}`,
      args
    );
    const total = Number(totalRows[0]?.n || 0);
    const rows: any[] = await this.dataSource.query(
      `SELECT e.id, e.action, e.entity, e.entity_id, e.metadata, e.ip, e.created_at,
              u.name AS actor_name, u.email AS actor_email
         FROM audit_events e
         LEFT JOIN users u ON u.id = e.actor_user_id
         ${clause}
         ORDER BY e.created_at DESC
         LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]
    );
    return {
      items: rows.map((row) => ({
        id: row.id,
        action: row.action,
        entity: row.entity,
        entityId: row.entity_id,
        metadata: row.metadata || {},
        ip: row.ip || '',
        actorName: row.actor_name || '',
        actorEmail: row.actor_email || '',
        createdAt: new Date(row.created_at).toISOString()
      })),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
  }
}
