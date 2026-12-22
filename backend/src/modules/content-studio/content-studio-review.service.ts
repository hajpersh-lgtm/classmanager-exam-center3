import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { createHash } from 'node:crypto';
import { Question } from '../../database/entities';
import { AuditService } from '../audit/audit.service';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import { shared } from '../../shared/engine';
import { ContentStudioValidationService, StudioQuestionContext } from './content-studio-validation.service';
import {
  cleanText,
  COMPLIANCE_MODES,
  isOneOf,
  licenseAllowsInternalUse,
  licenseAllowsPublicTransfer,
  licenseRightsFromRow,
  requireReason,
  STUDIO_DIFFICULTIES,
  STUDIO_QUESTION_TYPES,
  studioErrors
} from './content-studio.constants';
import { questionView, requestView } from './content-studio.views';
import { payloadClaimsCmq, registerQuestion } from '../questions/cmq-question-registry';
import { questionContentFingerprint } from '../questions/cmq-import-approval';

const OFFICIAL_WORKSPACE_SLUG = 'xdars-official-bank';

function questionContentHash(payload: any): string {
  const p = payload || {};
  const canonical = shared.dedup.canonicalJson({
    type: p.type || '',
    text: p.text || '',
    options: p.options || [],
    correct: p.correct === undefined ? null : p.correct,
    correctIndexes: p.correctIndexes || [],
    pairs: p.pairs || [],
    numericAnswer: p.numericAnswer === undefined ? null : p.numericAnswer,
    tolerance: p.tolerance === undefined ? 0 : p.tolerance,
    acceptedAnswers: p.acceptedAnswers || [],
    explanation: p.explanation || '',
    mediaUrl: p.mediaUrl || '',
    formulas: p.formulas || []
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Human review, editing, approval, rejection and central-bank transfer.
 *
 * No generated question ever reaches the public bank without an explicit
 * super-admin approval: transfer re-checks the stored approval state, the
 * validation issues, the source license and a central-bank content hash inside
 * one transaction, and is idempotent for repeated requests.
 */
@Injectable()
export class ContentStudioReviewService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly validation: ContentStudioValidationService
  ) {}

  async listQuestions(query: Record<string, string>) {
    const page = Math.max(1, Math.floor(Number(query?.page) || 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(query?.pageSize) || 20)));
    const where: string[] = [];
    const args: any[] = [];
    const add = (clause: string, value: any) => {
      args.push(value);
      where.push(clause.replace('?', `$${args.length}`));
    };
    const status = cleanText(query?.status, 30);
    if (status) add('q.status = ?', status);
    const sourceId = cleanText(query?.sourceId, 64);
    if (sourceId && isUuid(sourceId)) add('q.source_id = ?', sourceId);
    const requestId = cleanText(query?.requestId, 64);
    if (requestId && isUuid(requestId)) add('q.request_id = ?', requestId);
    const grade = cleanText(query?.grade, 60);
    if (grade) add('q.grade = ?', grade);
    const subject = cleanText(query?.subject, 120);
    if (subject) add('q.subject = ?', subject);
    if (query?.duplicate === 'true') where.push('q.duplicate_flag = true');
    const search = cleanText(query?.q, 200);
    if (search) add('(q.payload->>\'text\') ILIKE ?', `%${search}%`);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const totalRows: any[] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM ai_content_questions q ${clause}`,
      args
    );
    const total = Number(totalRows[0]?.n || 0);
    const rows: any[] = await this.dataSource.query(
      `SELECT q.*, s.title AS source_title
         FROM ai_content_questions q
         LEFT JOIN educational_sources s ON s.id = q.source_id
         ${clause}
         ORDER BY q.created_at DESC
         LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]
    );
    const countsRows: any[] = await this.dataSource.query(
      `SELECT status, count(*)::int AS n FROM ai_content_questions GROUP BY status`
    );
    const counts: Record<string, number> = {};
    for (const row of countsRows) counts[row.status] = Number(row.n);
    return {
      items: rows.map((row) => Object.assign(questionView(row), { sourceTitle: row.source_title || '' })),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      counts
    };
  }

  /**
   * One shared public-transfer policy used by single approval, batch approval
   * and transfer: the source must exist, be active, not archived, not in a
   * blocking license status and carry the explicit independent
   * `allowPublicDistribution` right. Approval alone never grants that right,
   * and changing a source's license/rights after generation is honoured.
   */
  private sourceAllowsPublicTransfer(source: any): boolean {
    if (!source) return false;
    if (source.active === false || source.status === 'archived') return false;
    return licenseAllowsPublicTransfer(source.license_status, licenseRightsFromRow(source));
  }

  private async assertPublicTransferLicense(sourceId: string | null): Promise<void> {
    if (!sourceId) throw studioErrors.licenseBlocked();
    const rows: any[] = await this.dataSource.query(
      `SELECT id, license_status, allow_internal_use, allow_derivative_creation,
              allow_external_ai_processing, allow_public_distribution, status, active
         FROM educational_sources WHERE id = $1`,
      [sourceId]
    );
    if (!this.sourceAllowsPublicTransfer(rows[0])) throw studioErrors.licenseBlocked();
  }

  private async findRow(id: string): Promise<any> {
    if (!isUuid(id)) throw errors.notFound('سؤال تولیدشده پیدا نشد.');
    const rows: any[] = await this.dataSource.query(`SELECT * FROM ai_content_questions WHERE id = $1`, [id]);
    if (!rows.length) throw errors.notFound('سؤال تولیدشده پیدا نشد.');
    return rows[0];
  }

  async detail(id: string) {
    const row = await this.findRow(id);
    const sourceRows: any[] = row.source_id
      ? await this.dataSource.query(
          `SELECT id, title, grade, subject, license_status, allow_internal_use,
                  allow_derivative_creation, allow_external_ai_processing,
                  allow_public_distribution, status, active
             FROM educational_sources WHERE id = $1`,
          [row.source_id]
        )
      : [];
    const requestRows: any[] = await this.dataSource.query(`SELECT * FROM ai_content_requests WHERE id = $1`, [row.request_id]);
    const sourceRow = sourceRows.length ? sourceRows[0] : null;
    const sourceRights = sourceRow ? licenseRightsFromRow(sourceRow) : null;
    return Object.assign(questionView(row), {
      source: sourceRow
        ? Object.assign({}, sourceRow, {
            rights: sourceRights,
            allowInternalUse: sourceRights.allowInternalUse,
            allowDerivativeCreation: sourceRights.allowDerivativeCreation,
            allowExternalAiProcessing: sourceRights.allowExternalAiProcessing,
            allowPublicDistribution: sourceRights.allowPublicDistribution
          })
        : null,
      request: requestRows.length ? requestView(requestRows[0]) : null
    });
  }

  private async contextFor(row: any): Promise<StudioQuestionContext> {
    const sourceRows: any[] = row.source_id
      ? await this.dataSource.query(`SELECT * FROM educational_sources WHERE id = $1`, [row.source_id])
      : [];
    const source = sourceRows[0] || null;
    // Internal source text is only loaded when the independent internal-use
    // right is active; otherwise validation runs without page evidence.
    const internalAllowed = !!source && licenseAllowsInternalUse(source.license_status, licenseRightsFromRow(source));
    const pages: any[] = row.source_id && internalAllowed
      ? await this.dataSource.query(
          `SELECT page_number, text, is_scanned FROM educational_source_pages WHERE source_id = $1 ORDER BY page_number ASC`,
          [row.source_id]
        )
      : [];
    return {
      requestId: row.request_id,
      sourceId: row.source_id,
      sourceTitle: source?.title || '',
      licenseStatus: source?.license_status || 'needs_review',
      grade: row.grade,
      subject: row.subject,
      chapter: row.chapter,
      topic: row.topic,
      subtopic: row.subtopic,
      learningObjective: row.learning_objective,
      difficulty: row.difficulty,
      requestedType: row.question_type,
      complianceMode: row.compliance_mode,
      provider: row.payload?.provider || '',
      model: row.payload?.model || '',
      pages: pages.map((page) => ({
        pageNumber: Number(page.page_number),
        text: String(page.text || ''),
        isScanned: page.is_scanned === true
      })),
      pageFrom: row.source_page,
      pageTo: row.source_page
    };
  }

  /**
   * Applies a human edit on top of the stored payload, re-runs the full
   * validation and duplicate checks, and keeps `original_payload` untouched so
   * the AI's first version remains in the history.
   */
  async updateQuestion(actor: string, id: string, body: any, meta: { ip?: string } = {}) {
    const row = await this.findRow(id);
    if (['transferred', 'archived'].includes(row.status)) {
      throw errors.conflict('سؤال منتقل‌شده یا آرشیوشده قابل ویرایش نیست.');
    }
    const current = row.payload && typeof row.payload === 'object' ? row.payload : {};
    const patch: Record<string, any> = {};
    const allowed = [
      'text',
      'type',
      'options',
      'correct',
      'correctIndexes',
      'pairs',
      'numericAnswer',
      'tolerance',
      'acceptedAnswers',
      'accepted',
      'explanation',
      'difficulty',
      'chapter',
      'topic',
      'subtopic',
      'learningObjective',
      'sourcePage',
      'points',
      'formulas',
      'tags',
      'gradingGuide',
      'complianceMode'
    ];
    for (const key of allowed) {
      if (body && body[key] !== undefined) patch[key] = body[key];
    }
    if (patch.type && !isOneOf(STUDIO_QUESTION_TYPES, patch.type) && !['mcq', 'multi', 'tf', 'essay', 'fill', 'matching', 'numeric', 'short'].includes(String(patch.type))) {
      throw errors.validation('نوع سؤال معتبر نیست.');
    }
    if (patch.difficulty && !isOneOf(STUDIO_DIFFICULTIES, patch.difficulty)) {
      throw errors.validation('سطح دشواری معتبر نیست.');
    }
    if (patch.complianceMode && !isOneOf(COMPLIANCE_MODES, patch.complianceMode)) {
      throw errors.validation('حالت انطباق با کتاب معتبر نیست.');
    }
    const merged = Object.assign({}, current, patch);
    // Map app types back to the validator's accepted names when needed.
    if (patch.type) merged.type = patch.type;
    const ctx = await this.contextFor(row);
    if (patch.difficulty) ctx.difficulty = String(patch.difficulty);
    if (patch.complianceMode) ctx.complianceMode = String(patch.complianceMode);
    if (patch.sourcePage !== undefined) ctx.pageFrom = Number(patch.sourcePage) || null;
    if (patch.chapter !== undefined) ctx.chapter = String(patch.chapter);
    if (patch.topic !== undefined) ctx.topic = String(patch.topic);
    if (patch.subtopic !== undefined) ctx.subtopic = String(patch.subtopic);
    if (patch.learningObjective !== undefined) ctx.learningObjective = String(patch.learningObjective);
    if (patch.difficulty !== undefined) row.difficulty = String(patch.difficulty);
    if (patch.complianceMode !== undefined) row.compliance_mode = String(patch.complianceMode);

    const validation = this.validation.validate(merged, ctx);
    const duplicate = await this.validation.findDuplicate(validation.payload, id);
    const issues = validation.issues.slice();
    if (duplicate.duplicateFlag) {
      issues.push({
        code: 'DUPLICATE_SUSPECTED',
        severity: 'warning',
        message:
          duplicate.matchType === 'exact'
            ? 'این سؤال با یک سؤال موجود دقیقاً یکسان است.'
            : `این سؤال حدود ${Math.round(duplicate.score * 100)}٪ با یک سؤال موجود شباهت دارد.`
      });
    }
    const payload = Object.assign({}, validation.payload, {
      humanReviewStatus: 'pending',
      duplicateSuspected: duplicate.duplicateFlag
    });
    const status = validation.blocking ? 'needs_revision' : 'pending_approval';
    await this.dataSource.query(
      `UPDATE ai_content_questions
          SET payload = $2::jsonb, validation_issues = $3::jsonb, duplicate_flag = $4,
              duplicate_score = $5, duplicate_of_question_id = $6, source_verified = $7,
              source_verification_note = $8, beyond_textbook = $9, source_page = $10,
              difficulty = $11, compliance_mode = $12, status = $13,
              reviewed_by = NULL, reviewed_at = NULL, rejection_reason = '', updated_at = now()
        WHERE id = $1`,
      [
        id,
        JSON.stringify(payload),
        JSON.stringify(issues),
        duplicate.duplicateFlag,
        duplicate.score,
        duplicate.duplicateOfQuestionId,
        validation.sourceVerified,
        validation.sourceVerificationNote,
        validation.beyondTextbook,
        validation.sourcePage,
        row.difficulty,
        row.compliance_mode,
        status
      ]
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.question.edited',
      entity: 'ai_content_question',
      entityId: id,
      metadata: { status, blocking: validation.blocking, duplicate: duplicate.duplicateFlag },
      ip: meta.ip
    });
    return this.detail(id);
  }

  async approve(actor: string, id: string, meta: { ip?: string } = {}) {
    const row = await this.findRow(id);
    if (row.status === 'transferred') throw errors.conflict('این سؤال پیش‌تر به بانک سؤال منتقل شده است.');
    if (!['pending_approval', 'needs_revision'].includes(row.status)) {
      throw errors.conflict('این سؤال در وضعیت قابل تأیید نیست.');
    }
    const issues = Array.isArray(row.validation_issues) ? row.validation_issues : [];
    const blocking = issues.filter((issue: any) => issue && issue.severity === 'error');
    if (blocking.length) throw studioErrors.validationBlocked(blocking);
    await this.assertPublicTransferLicense(row.source_id);
    const payload = Object.assign({}, row.payload || {}, {
      humanReviewStatus: 'approved',
      reviewedBy: actor,
      reviewedAt: new Date().toISOString()
    });
    await this.dataSource.query(
      `UPDATE ai_content_questions
          SET status = 'approved', payload = $2::jsonb, reviewed_by = $3, reviewed_at = now(),
              rejection_reason = '', updated_at = now()
        WHERE id = $1`,
      [id, JSON.stringify(payload), actor]
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.question.approved',
      entity: 'ai_content_question',
      entityId: id,
      metadata: { duplicateFlag: row.duplicate_flag === true, sourceVerified: row.source_verified === true },
      ip: meta.ip
    });
    return this.detail(id);
  }

  async reject(actor: string, id: string, reason: unknown, meta: { ip?: string } = {}) {
    const note = requireReason(reason);
    const row = await this.findRow(id);
    if (['transferred', 'archived'].includes(row.status)) {
      throw errors.conflict('سؤال منتقل‌شده یا آرشیوشده قابل رد نیست.');
    }
    const payload = Object.assign({}, row.payload || {}, {
      humanReviewStatus: 'rejected',
      reviewedBy: actor,
      reviewedAt: new Date().toISOString(),
      rejectionReason: note
    });
    await this.dataSource.query(
      `UPDATE ai_content_questions
          SET status = 'rejected', payload = $2::jsonb, reviewed_by = $3, reviewed_at = now(),
              rejection_reason = $4, updated_at = now()
        WHERE id = $1`,
      [id, JSON.stringify(payload), actor, note]
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.question.rejected',
      entity: 'ai_content_question',
      entityId: id,
      metadata: { reason: note },
      ip: meta.ip
    });
    return this.detail(id);
  }

  /**
   * Batch approval. A question with a validation error, a duplicate flag or a
   * source whose license does not allow public transfer is never auto-approved
   * — it is reported as skipped with the reason.
   */
  async batchApprove(actor: string, ids: unknown, meta: { ip?: string } = {}) {
    if (!Array.isArray(ids) || !ids.length) throw errors.validation('فهرست سؤال‌ها خالی است.');
    if (ids.length > 100) throw errors.validation('حداکثر ۱۰۰ سؤال در یک تأیید گروهی.');
    const approved: string[] = [];
    const skipped: Array<{ id: string; code: string; message: string }> = [];
    for (const rawId of ids) {
      const id = String(rawId || '');
      if (!isUuid(id)) {
        skipped.push({ id, code: 'INVALID_ID', message: 'شناسهٔ سؤال معتبر نیست.' });
        continue;
      }
      const rows: any[] = await this.dataSource.query(`SELECT * FROM ai_content_questions WHERE id = $1`, [id]);
      if (!rows.length) {
        skipped.push({ id, code: 'NOT_FOUND', message: 'سؤال پیدا نشد.' });
        continue;
      }
      const row = rows[0];
      if (row.status !== 'pending_approval') {
        skipped.push({ id, code: 'STATUS', message: 'سؤال در وضعیت در انتظار تأیید نیست.' });
        continue;
      }
      const issues = Array.isArray(row.validation_issues) ? row.validation_issues : [];
      if (issues.some((issue: any) => issue && issue.severity === 'error')) {
        skipped.push({ id, code: 'VALIDATION_ERROR', message: 'سؤال خطای اعتبارسنجی دارد و باید ابتدا اصلاح شود.' });
        continue;
      }
      if (!row.source_id) {
        skipped.push({ id, code: 'LICENSE_BLOCKED', message: 'منبع این سؤال مشخص نیست و انتشار عمومی مجاز نیست.' });
        continue;
      }
      const sourceRows: any[] = await this.dataSource.query(
        `SELECT license_status, allow_internal_use, allow_derivative_creation,
                allow_external_ai_processing, allow_public_distribution, status, active
           FROM educational_sources WHERE id = $1`,
        [row.source_id]
      );
      if (!this.sourceAllowsPublicTransfer(sourceRows[0])) {
        skipped.push({ id, code: 'LICENSE_BLOCKED', message: 'وضعیت مجوز منبع اجازهٔ انتشار عمومی را نمی‌دهد.' });
        continue;
      }
      if (row.duplicate_flag === true) {
        skipped.push({ id, code: 'DUPLICATE_SUSPECTED', message: 'سؤال مشکوک به تکرار است و باید به‌صورت فردی بررسی شود.' });
        continue;
      }
      const payload = Object.assign({}, row.payload || {}, {
        humanReviewStatus: 'approved',
        reviewedBy: actor,
        reviewedAt: new Date().toISOString()
      });
      await this.dataSource.query(
        `UPDATE ai_content_questions
            SET status = 'approved', payload = $2::jsonb, reviewed_by = $3, reviewed_at = now(),
                rejection_reason = '', updated_at = now()
          WHERE id = $1`,
        [id, JSON.stringify(payload), actor]
      );
      approved.push(id);
    }
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.questions.batch_approved',
      entity: 'ai_content_question',
      entityId: approved[0] || '',
      metadata: { approved: approved.length, skipped: skipped.length, skippedIds: skipped.map((item) => item.id).slice(0, 50) },
      ip: meta.ip
    });
    return { approved, skipped };
  }

  private async officialWorkspaceId(tx: any): Promise<string> {
    const existing: any[] = await tx.query(`SELECT id FROM workspaces WHERE slug = $1`, [OFFICIAL_WORKSPACE_SLUG]);
    if (existing.length) return String(existing[0].id);
    await tx.query(
      `INSERT INTO workspaces (name, slug, type, status) VALUES ($1, $2, 'school', 'active')
       ON CONFLICT (slug) DO NOTHING`,
      ['بانک سؤال رسمی ایکس درس', OFFICIAL_WORKSPACE_SLUG]
    );
    const rows: any[] = await tx.query(`SELECT id FROM workspaces WHERE slug = $1`, [OFFICIAL_WORKSPACE_SLUG]);
    return String(rows[0].id);
  }

  /**
   * Transfers one approved question to the central question bank.
   *
   * Everything happens in one transaction under a row lock: repeated requests
   * return the same central question id, an unapproved/blocked/license-blocked
   * question is refused, and an existing central duplicate prevents a second
   * copy. The source metadata stays on the question payload.
   */
  async transfer(actor: string, id: string, meta: { ip?: string } = {}) {
    if (!isUuid(id)) throw errors.notFound('سؤال تولیدشده پیدا نشد.');
    return this.dataSource.transaction(async (tx) => {
      const lockedRows: any[] = await tx.query(`SELECT * FROM ai_content_questions WHERE id = $1 FOR UPDATE`, [id]);
      if (!lockedRows.length) throw errors.notFound('سؤال تولیدشده پیدا نشد.');
      const row = lockedRows[0];
      if (row.status === 'transferred' && row.transferred_question_id) {
        const existing: any[] = await tx.query(`SELECT id FROM questions WHERE id = $1`, [row.transferred_question_id]);
        return {
          questionId: row.transferred_question_id,
          alreadyTransferred: true,
          transferred: existing.length > 0
        };
      }
      let source: any = null;
      if (row.source_id) {
        const sourceRows: any[] = await tx.query(
          `SELECT id, title, license_status, allow_internal_use, allow_derivative_creation,
                  allow_external_ai_processing, allow_public_distribution,
                  status, active, book_version, school_year
             FROM educational_sources WHERE id = $1 FOR SHARE`,
          [row.source_id]
        );
        source = sourceRows[0] || null;
        if (!this.sourceAllowsPublicTransfer(source)) throw studioErrors.licenseBlocked();
      } else {
        throw studioErrors.licenseBlocked();
      }
      if (row.status !== 'approved') throw studioErrors.notApproved();
      const issues = Array.isArray(row.validation_issues) ? row.validation_issues : [];
      const blocking = issues.filter((issue: any) => issue && issue.severity === 'error');
      if (blocking.length) throw studioErrors.validationBlocked(blocking);

      const payload: Record<string, any> = Object.assign({}, row.payload || {}, {
        humanReviewStatus: 'transferred',
        source: Object.assign({}, (row.payload || {}).source || {}, {
          sourceId: source.id,
          title: source.title,
          licenseStatus: source.license_status,
          bookVersion: source.book_version || '',
          schoolYear: source.school_year || '',
          page: row.source_page
        }),
        sourcePage: row.source_page,
        beyondTextbook: row.beyond_textbook === true,
        transferredAt: new Date().toISOString(),
        transferredBy: actor
      });
      const contentHash = questionContentHash(payload);
      const duplicateRows: any[] = await tx.query(
        `SELECT id FROM questions WHERE content_hash = $1 AND status = 'active' LIMIT 1`,
        [contentHash]
      );
      if (duplicateRows.length) {
        throw errors.conflict('سؤالی با همین محتوا از قبل در بانک سؤال مرکزی وجود دارد.', {
          existingQuestionId: duplicateRows[0].id
        });
      }

      const workspaceId = await this.officialWorkspaceId(tx);
      const repo = tx.getRepository(Question);
      // A transferred question is a question the server is creating, so it gets
      // a registry entry like every other created row. The studio's own payload
      // carries a CMQ block (its provenance metadata), so the row is registered
      // `cmq`: a copy of it in a teacher's workspace then keeps the source gate
      // instead of becoming an ordinary question with no record of where it came
      // from. The studio's human approval is the publication decision, as before.
      const claimsCmq = payloadClaimsCmq(payload);
      const saved = await repo.save({
        workspaceId,
        type: String(payload.type || 'mcq'),
        payload,
        searchText: shared.taxonomy.searchText(payload),
        status: 'active',
        createdBy: actor,
        visibility: 'shared',
        publishStatus: 'published',
        sharedAt: new Date(),
        sharedBy: actor,
        reportCount: 0,
        moderationNote: '',
        sourceQuestionId: null,
        bankVersion: 1,
        contentHash,
        publicationState: 'active',
        canonicalQuestionId: null
      });
      const registered = await registerQuestion(tx, {
        questionId: saved.id,
        workspaceId,
        classification: claimsCmq ? 'cmq' : 'ordinary',
        classificationSource: 'server_create',
        reviewStatus: claimsCmq ? 'needs_review' : 'approved',
        contentFingerprint: questionContentFingerprint(payload)
      });
      if (!registered) {
        // Without a signing key the classification can not be recorded, and a
        // question with no registry entry is refused everywhere it matters. The
        // transfer rolls back instead of leaving an unusable row behind.
        throw errors.validation('ثبت طبقه‌بندی سؤال ممکن نشد؛ کلید امضای CMQ روی سرور تنظیم نشده است.');
      }
      await tx.query(
        `UPDATE ai_content_questions
            SET status = 'transferred', transferred_question_id = $2,
                payload = $3::jsonb, reviewed_by = COALESCE(reviewed_by, $4),
                reviewed_at = COALESCE(reviewed_at, now()), updated_at = now()
          WHERE id = $1`,
        [id, saved.id, JSON.stringify(payload), actor]
      );
      await this.audit.record(
        {
          actorUserId: actor,
          action: 'content_studio.question.transferred',
          entity: 'ai_content_question',
          entityId: id,
          metadata: {
            questionId: saved.id,
            sourceId: source.id,
            licenseStatus: source.license_status,
            sourcePage: row.source_page
          },
          ip: meta.ip
        },
        tx
      );
      return { questionId: saved.id, alreadyTransferred: false, transferred: true };
    });
  }

  async bank(query: Record<string, string>) {
    const page = Math.max(1, Math.floor(Number(query?.page) || 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(query?.pageSize) || 20)));
    const totalRows: any[] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM ai_content_questions WHERE status = 'transferred'`
    );
    const total = Number(totalRows[0]?.n || 0);
    const rows: any[] = await this.dataSource.query(
      `SELECT q.*, s.title AS source_title, cq.id AS bank_question_id, cq.visibility, cq.publish_status
         FROM ai_content_questions q
         LEFT JOIN educational_sources s ON s.id = q.source_id
         LEFT JOIN questions cq ON cq.id = q.transferred_question_id
        WHERE q.status = 'transferred'
        ORDER BY q.updated_at DESC
        LIMIT $1 OFFSET $2`,
      [pageSize, (page - 1) * pageSize]
    );
    return {
      items: rows.map((row) =>
        Object.assign(questionView(row), {
          sourceTitle: row.source_title || '',
          bankQuestionId: row.bank_question_id || row.transferred_question_id,
          visibility: row.visibility || '',
          publishStatus: row.publish_status || ''
        })
      ),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
  }
}
