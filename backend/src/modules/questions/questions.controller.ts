import { randomUUID } from 'node:crypto';
import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import {
  CmqAnswerConfirmation,
  CmqImportApproval,
  CmqImportReview,
  CmqSourceDocument,
  Question,
  QuestionReport,
  User,
  Workspace
} from '../../database/entities';
import { CmqSourceDocumentsService } from './cmq-source-documents.service';
import {
  buildContentEvidence,
  carryContentApproval,
  cmqMandatoryBlocker,
  cmqRouteContentBlocker,
  CONTENT_APPROVAL_UNAVAILABLE_MESSAGE,
  preserveSourceEvidence,
  withContentApproval
} from './cmq-source-verify';
import { SessionGuard } from '../auth/session.guard';
import { CurrentPrincipal, Principal } from '../../common/principal';
import { errors } from '../../common/errors';
import { isUuid } from '../../common/uuid';
import { pageResult, parsePagination } from '../../common/pagination';
import { shared } from '../../shared/engine';
import { WorkspaceAccess } from '../workspaces/access.service';
import { AuditService } from '../audit/audit.service';
import { TaxonomyService } from '../taxonomy/taxonomy.service';
import { PlatformAdminService } from '../admin/admin.service';
import { PERMISSIONS } from '../admin/permissions';
import { REAUTH_SCOPES, ReauthService } from '../admin/reauth.service';
import { DedupService } from '../dedup/dedup.service';
import { cmqBankVerdict, cmqProvenanceStatus, examQuestionMessage } from '../exams/exam-question-policy';
import {
  CmqClassification,
  CmqClassificationSource,
  effectiveClassification,
  readRegistry,
  registerQuestion,
  verifyRegistrySignature
} from './cmq-question-registry';
import { assertBankPublishable as assertBankPublishableWith } from './cmq-bank-gate';
import {
  answerChanged,
  autoGradeAnswerTraceable,
  carryCmqProvenance,
  CmqAnswerConfirmationRecord,
  CmqStampOptions,
  confirmationSigningAvailable,
  mergeCmqProvenance,
  sanitizeCmqProvenance,
  signAnswerConfirmation,
  signConfirmation,
  verifyAnswerConfirmationSignature,
  verifyRestoredCmqProvenance
} from './cmq-provenance';
import {
  answerKeyFingerprint,
  approvalContentHash,
  approvalExpired,
  IMPORT_REVIEW_TTL_MS,
  MAX_IMPORT_QUESTIONS,
  questionContentFingerprint,
  readDraftKey
} from './cmq-import-approval';

/**
 * The refusal when this instance can not sign an answer confirmation. Storing an
 * unsigned one would record a teacher's action the server can never prove, so the
 * confirmation is refused and the configuration problem is named instead.
 */
const ANSWER_CONFIRMATION_UNAVAILABLE_MESSAGE =
  'تأیید درستی پاسخ ثبت نشد: کلید امضای تأییدهای CMQ روی سرور تنظیم نشده است. تا تنظیم CMQ_CONFIRMATION_HMAC_KEY هیچ تأیید پاسخی صادر نمی‌شود.';

function userId(principal: Principal): string {
  if (principal.kind !== 'user') throw errors.forbidden();
  return principal.userId;
}

function ipOf(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || '';
}

/**
 * The ids of a batch operation, read from the body and checked as a set.
 *
 * A batch is bounded and every id must be a real question id: a duplicate id is
 * collapsed (so one question is never published or removed twice) and anything
 * that is not a question id refuses the whole request, so a malformed body can
 * never be answered with a misleading partial success.
 */
const MAX_BULK_QUESTIONS = 200;
function bulkIds(body: any): string[] {
  const raw = body && Array.isArray(body.ids) ? body.ids : null;
  if (!raw || !raw.length) throw errors.validation('هیچ سؤالی انتخاب نشده است.');
  const ids: string[] = Array.from(new Set<string>(raw.map((value: unknown) => String(value == null ? '' : value).trim())));
  if (ids.length > MAX_BULK_QUESTIONS) {
    throw errors.validation('در هر عملیات گروهی حداکثر ' + MAX_BULK_QUESTIONS + ' سؤال قابل انتخاب است.');
  }
  const invalid = ids.filter((id: string) => !isUuid(id));
  if (invalid.length) throw errors.validation('شناسهٔ سؤال انتخاب‌شده معتبر نیست.', { ids: invalid });
  return ids;
}

/** The written reason every moderation decision must carry. */
function requiredReason(value: unknown): string {
  const note = String(value == null ? '' : value).trim().slice(0, 1000);
  if (note.length < 3) throw errors.validation('ثبت دلیل این تصمیم الزامی است.');
  return note;
}

@Controller()
@UseGuards(SessionGuard)
export class QuestionsController {
  constructor(
    private readonly access: WorkspaceAccess,
    private readonly audit: AuditService,
    private readonly taxonomy: TaxonomyService,
    @InjectRepository(Question) private readonly questions: Repository<Question>,
    @InjectRepository(QuestionReport) private readonly reports: Repository<QuestionReport>,
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(CmqImportReview) private readonly reviews: Repository<CmqImportReview>,
    @InjectRepository(CmqImportApproval) private readonly approvals: Repository<CmqImportApproval>,
    @InjectRepository(CmqAnswerConfirmation)
    private readonly answerConfirmations: Repository<CmqAnswerConfirmation>,
    private readonly admin: PlatformAdminService,
    private readonly reauth: ReauthService,
    private readonly dedup: DedupService,
    private readonly cmqSources: CmqSourceDocumentsService,
    private readonly dataSource: DataSource
  ) {}

  // ------------------------------------------------------------ personal bank

  @Get('workspaces/:workspaceId/questions')
  async list(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Query() query: Record<string, string>
  ) {
    await this.access.requireMember(userId(principal), workspaceId);
    const qb = this.questions
      .createQueryBuilder('q')
      .where('q.workspace_id = :workspaceId', { workspaceId })
      .andWhere("q.status = 'active'");
    this.applyFilters(qb, query);
    // A paged request gets an envelope; the plain call keeps returning an array
    // so every existing screen (and old client) keeps working unchanged. Either
    // way a row carries the server's own answer about the question — its
    // classification and provenance state — not just what the payload claims.
    if (this.isPaged(query)) return this.pagedResult(qb, query, (rows) => this.listView(workspaceId, rows));
    this.applySort(qb, query);
    return this.listView(workspaceId, await qb.getMany());
  }

  @Post('workspaces/:workspaceId/questions')
  async create(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const { draft: payload, warnings, searchText } = await this.validate(body, actor);
    const row = await this.questions.save({
      workspaceId,
      type: payload.type,
      payload,
      searchText,
      status: 'active',
      visibility: 'private',
      publishStatus: 'private',
      bankVersion: 1,
      createdBy: actor
    });
    // The server, not the payload, records what this question is. A request that
    // *claims* CMQ origin is registered `cmq` even when its block was unusable:
    // a claim the server could not read must not be laundered into an ordinary
    // question, it must stay gated until a real source grounds it.
    const claimsCmq = !!body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'cmq');
    await this.registerClassification(row, claimsCmq ? 'cmq' : 'ordinary', 'server_create');
    await this.audit.record({ workspaceId, actorUserId: actor, action: 'question.created', entity: 'question', entityId: row.id });
    return { ...this.view(row), warnings };
  }

  @Patch('questions/:id')
  async update(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    const admin = await this.admin.superAdminOrNull(actor);
    if (!admin) await this.access.requireManager(actor, row.workspaceId);
    // An explicit re-approval of the (possibly edited) content. It is a teacher
    // action, not a client claim: the content must be complete and the server
    // must be able to sign the approval for this row and this exact content.
    const approveSource = body && body.approveSource === true;
    // Editing a question opens no document. Nothing here loads, extracts or
    // compares a source file with the content, so the historical evidence the
    // question carries is preserved exactly as it stands and the verdict it
    // records is never recomputed.
    // The stored payload is passed as the baseline: an edit can never rewrite
    // the provenance or confidence the import recorded.
    const { draft: payload, warnings, searchText, answerConfirmed, confirmationUnavailable, content, contentApprovalRecorded } =
      await this.validate(Object.assign({}, row.payload, body), actor, row.payload, {
        // The confirmation is bound to this question's own row id and to the
        // signed-in teacher. This is the only route that issues one.
        questionRowId: id,
        confirmedBy: actor,
        // No `source` is passed: this route reads no document, so it has no new
        // verdict to compute. The approval below is given for the content, and
        // an approval that no longer matches the edited content is dropped by
        // its fingerprint, never by a verdict.
        approveContentBy: approveSource ? actor : null
      });
    // A re-approval of an incomplete question is refused outright: the edit is
    // not saved either, so the row keeps the state it was in. No source document
    // is required — the teacher is approving the content they just reviewed.
    if (approveSource) {
      const incomplete = cmqMandatoryBlocker(payload);
      if (incomplete) throw errors.validation(incomplete);
      // An approval the server could not sign is not an approval: reporting
      // success would claim a review the exam gate can never honour.
      if (!content.approval) throw errors.validation(CONTENT_APPROVAL_UNAVAILABLE_MESSAGE);
    }
    // A rejected question stays out of the shared bank until the teacher
    // explicitly publishes it again; a published question keeps its status —
    // except a CMQ one. Its bank listing vouches for the content it was
    // published with, and an edit replaces that content, so the row leaves the
    // bank and has to pass the publication gate again.
    const rejected = row.publishStatus === 'rejected';
    const withdrawFromBank =
      row.publishStatus === 'published' && (await this.classificationOf(row)) === 'cmq';
    await this.questions.update(
      { id },
      {
        payload,
        searchText,
        type: payload.type,
        visibility: rejected || withdrawFromBank ? 'private' : row.visibility,
        publishStatus: rejected || withdrawFromBank ? 'private' : row.publishStatus,
        moderationNote: rejected ? '' : row.moderationNote,
        bankVersion: (row.bankVersion || 1) + 1,
        updatedAt: new Date()
      }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: actor,
      action: admin ? 'question.updated_by_admin' : 'question.updated',
      entity: 'question',
      entityId: id
    });
    // The teacher's own decision is its own event, so the audit trail records
    // who approved exactly which content of which question. It is named after
    // the decision — an approval of the question — and not after a source
    // document, because no document took part in it.
    if (contentApprovalRecorded) {
      await this.audit.record({
        workspaceId: row.workspaceId,
        actorUserId: actor,
        action: 'cmq.question_approved',
        entity: 'question',
        entityId: id,
        metadata: { decision: 'approved', contentFingerprint: content.contentFingerprint }
      });
    }
    // A review that confirmed the answer is its own event: the row says who
    // confirmed it and when, and the audit trail says it happened.
    if (answerConfirmed) {
      await this.audit.record({
        workspaceId: row.workspaceId,
        actorUserId: actor,
        action: 'question.answer_confirmed',
        entity: 'question',
        entityId: id,
        metadata: { method: 'answer_change' }
      });
    }
    // The answer really changed, but this instance has no usable signing key, so
    // no confirmation could be issued. The edit itself is saved; the response
    // names what is missing instead of pretending the answer was reviewed.
    if (confirmationUnavailable) {
      warnings.push({
        code: 'CMQ_CONFIRMATION_UNAVAILABLE',
        path: '',
        message: 'تأیید معلم ثبت نشد: کلید امضای تأییدهای CMQ روی سرور تنظیم نشده است. تغییر پاسخ ذخیره شد، اما تا تنظیم CMQ_CONFIRMATION_HMAC_KEY هیچ تأییدی صادر نمی‌شود.'
      });
    }
    return { ...this.view(await this.questions.findOneOrFail({ where: { id } })), warnings };
  }

  /** Copies a bank question with every option, media and answer key intact. */
  @Post('questions/:id/duplicate')
  async duplicate(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    const admin = await this.admin.superAdminOrNull(actor);
    if (!admin) await this.access.requireManager(actor, row.workspaceId);
    const payload: any = JSON.parse(JSON.stringify(row.payload || {}));
    delete payload.clientId;
    // What the source row is, decided before its block is rewritten: a copy of a
    // CMQ question is a CMQ question, and dropping the block below must not turn
    // the copy into an ordinary one.
    const sourceClassification = await this.classificationOf(row);
    // A copy is a new row, so a confirmation signed for the source row can never
    // verify here: the copy keeps the attribution and starts unconfirmed.
    const provenance = carryCmqProvenance(payload.cmq);
    if (provenance) payload.cmq = provenance;
    else if (sourceClassification === 'cmq') payload.cmq = { invalidSourceBlock: true };
    else delete payload.cmq;
    Object.assign(payload, shared.taxonomy.classification(payload));
    const copy = await this.questions.save({
      workspaceId: row.workspaceId,
      type: row.type,
      payload,
      searchText: shared.taxonomy.searchText(payload),
      status: 'active',
      visibility: 'private',
      publishStatus: 'private',
      sourceQuestionId: row.id,
      bankVersion: 1,
      createdBy: actor
    });
    // The copy inherits the source's classification, never its approval: the
    // approval signature is bound to the source row, so the copy starts
    // approvable-but-unapproved until a teacher reviews it again.
    await this.registerClassification(copy, sourceClassification, 'copy');
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: actor,
      action: 'question.duplicated',
      entity: 'question',
      entityId: copy.id,
      metadata: { sourceId: row.id }
    });
    return this.view(copy);
  }

  @Delete('questions/:id')
  async remove(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    const admin = await this.admin.superAdminOrNull(actor);
    if (!admin) await this.access.requireManager(actor, row.workspaceId);
    // Archiving also withdraws the question from the shared bank. Published
    // exam snapshots are independent rows, so they are never affected.
    await this.questions.update(
      { id },
      { status: 'archived', visibility: 'private', publishStatus: 'private', sharedAt: null, updatedAt: new Date() }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: actor,
      action: admin ? 'question.archived_by_admin' : 'question.archived',
      entity: 'question',
      entityId: id
    });
    return { ok: true };
  }

  /** Batch lookup for an exam's chosen questions (never the whole bank). */
  @Post('workspaces/:workspaceId/questions/lookup')
  async lookup(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    await this.access.requireMember(userId(principal), workspaceId);
    const ids: string[] = Array.isArray(body?.ids)
      ? body.ids.filter(isUuid).slice(0, 300)
      : [];
    if (!ids.length) return [];
    const rows = await this.questions.find({ where: { workspaceId, id: In(ids), status: 'active' } });
    return rows.map((row) => this.view(row, false));
  }

  /**
   * Records a teacher's classification decision for unclassified legacy rows.
   *
   * The registry back-fill could not prove what a pre-registry question was, so
   * it recorded `legacy_unclassified` rather than guessing `ordinary`. Such a
   * row may sit in a draft but is refused at exam publish and at bank
   * publication. This is the only route that resolves it, and it resolves it the
   * only honest way available: as an explicit, attributed, audited decision by a
   * workspace manager. There is no cryptographic evidence about the row's past
   * to check, so the record of who decided is the evidence.
   *
   * It can not be used to launder a CMQ question: a row the registry already
   * holds as `cmq` is refused, and so is a row whose payload still carries a CMQ
   * marker (the payload fallback makes that `cmq` too). The classification only
   * ever moves `legacy_unclassified` → `ordinary`, one direction, and the
   * database trigger refuses the opposite move for a `cmq` row.
   */
  @Post('workspaces/:workspaceId/questions/classify-legacy')
  async classifyLegacy(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Body() body: any
  ) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const ids: string[] = Array.isArray(body?.questionIds)
      ? Array.from(new Set<string>(body.questionIds.filter((value: unknown) => isUuid(value)).map((value: unknown) => String(value)))).slice(0, 500)
      : [];
    if (!ids.length) throw errors.validation('هیچ سؤالی برای طبقه‌بندی انتخاب نشده است.');
    const rows = await this.questions.find({ where: { workspaceId, id: In(ids) } });
    if (rows.length !== ids.length) throw errors.validation('یکی از سؤال‌های انتخاب‌شده در این فضای کاری پیدا نشد.');

    let classified = 0;
    const skipped: Array<{ questionId: string; reason: string }> = [];
    await this.dataSource.transaction(async (tx) => {
      const registry = await readRegistry(tx, workspaceId, ids);
      for (const row of rows) {
        const classification = effectiveClassification(registry.get(row.id), row.payload, workspaceId);
        if (classification !== 'legacy_unclassified') {
          // Already decided, or a CMQ row that can never be reclassified here.
          skipped.push({ questionId: row.id, reason: classification === 'cmq' ? 'cmq' : 'already_classified' });
          continue;
        }
        const written = await registerQuestion(tx, {
          questionId: row.id,
          workspaceId,
          classification: 'ordinary',
          classificationSource: 'teacher_classification',
          reviewStatus: 'approved',
          contentFingerprint: questionContentFingerprint(row.payload)
        });
        if (!written) {
          // No signing key: the decision could not be recorded, so nothing is
          // counted and no audit event claims a classification that does not
          // exist. The question stays unclassified and the caller is told.
          skipped.push({ questionId: row.id, reason: 'classification_unavailable' });
          continue;
        }
        await this.audit.record(
          {
            workspaceId,
            actorUserId: actor,
            action: 'cmq.question_classified_ordinary',
            entity: 'question',
            entityId: row.id,
            metadata: { previous: 'legacy_unclassified' }
          },
          tx
        );
        classified += 1;
      }
    });
    return { classified, skipped };
  }

  // ------------------------------------------- CMQ source document (Server Mode)

  /**
   * Uploads the document a CMQ package was extracted from.
   *
   * This is the trust boundary. A package arrives as a ZIP that contains both
   * the questions and the page text they claim to come from, so a fabricated
   * package can contain fabricated «evidence» too. The server therefore reads
   * the uploaded file itself: it hashes these exact bytes (SHA-256) and extracts
   * the text of every page. That hash and that text are the only evidence a
   * question can ever be verified against.
   *
   * Extraction runs here, synchronously, because the review that follows needs
   * the text: the browser validates the package against the same extraction the
   * server will re-check at approval and import time.
   *
   * Access: the document belongs to the workspace that uploaded it. Uploading,
   * reading and attaching it all pass `requireManager`, so a workspace owner or
   * teacher may use it and an `assistant` (or any other collaborator role) can
   * not — neither by id nor by attaching it to a review. Every lookup is scoped
   * by the workspace id from the route, so a document of another workspace is
   * indistinguishable from a missing one.
   */
  @Post('workspaces/:workspaceId/cmq-source-documents')
  async uploadCmqSource(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Body() body: any
  ) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const document = await this.cmqSources.ingest(workspaceId, actor, body);
    await this.audit.record({
      workspaceId,
      actorUserId: actor,
      action: 'cmq.source_document_uploaded',
      entity: 'cmq_source_document',
      entityId: document.id,
      metadata: {
        fileHash: document.fileHash,
        extractionStatus: document.extractionStatus,
        pageCount: document.pageCount
      }
    });
    return { document: this.cmqSources.view(document, { withPages: true }) };
  }

  /**
   * One stored source document, with the text the server extracted.
   *
   * Same access rule as the upload: an owner or teacher of this workspace only,
   * and only for a document of this workspace.
   */
  @Get('workspaces/:workspaceId/cmq-source-documents/:documentId')
  async readCmqSource(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('documentId') documentId: string
  ) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const document = await this.cmqSources.load(workspaceId, documentId);
    return { document: this.cmqSources.view(document, { withPages: true }) };
  }

  // ------------------------------------------- CMQ import review (Server Mode)

  /**
   * Opens one review session for one CMQ package.
   *
   * The session is what binds a later approval to this particular review: an
   * approval given in one session can never authorize an import through
   * another. It belongs to the signed-in teacher and the workspace, and expires
   * on its own, so an abandoned review leaves nothing that could be replayed.
   */
  @Post('workspaces/:workspaceId/cmq-reviews')
  async openCmqReview(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Body() body: any
  ) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    // The document the questions will be grounded in. It must belong to this
    // workspace; a review opened without one grounds nothing, which is exactly
    // what every question will report.
    const requested = String((body && body.sourceDocumentId) || '').trim();
    let sourceDocumentId: string | null = null;
    if (requested) {
      if (!isUuid(requested)) throw errors.validation('شناسه سند منبع معتبر نیست.');
      const document = await this.cmqSources.load(workspaceId, requested);
      sourceDocumentId = document.id;
    }
    // The hash the package claims for its own source, if the client read one out
    // of the manifest. It is only ever compared with the uploaded file's hash: a
    // package built from a different document grounds nothing.
    const claimed = String((body && body.sourceSha256) || '').trim().toLowerCase();
    const review = await this.reviews.save({
      workspaceId,
      teacherId: actor,
      sourceFile: String((body && body.sourceFile) || '').trim().slice(0, 180),
      sourceDocumentId,
      sourceClaimedHash: /^[a-f0-9]{64}$/.test(claimed) ? claimed : null,
      autoGradeOnly: !!(body && body.autoGradeOnly === true),
      status: 'open',
      importedCount: 0,
      expiresAt: new Date(Date.now() + IMPORT_REVIEW_TTL_MS)
    });
    return { review: this.reviewView(review) };
  }

  /**
   * The document a review's questions were grounded in, for the record only.
   *
   * The shared matcher wants the stored hash and the server-extracted page text,
   * and that is what the import writes beside the approval as history. It is
   * never a condition: a review with no document, a document row that is gone
   * (or one this workspace can not read) and a document whose extraction failed
   * all resolve to `null`, so a question keeps the verdict it can prove instead
   * of the import being refused.
   */
  private async reviewSource(review: CmqImportReview): Promise<Record<string, any> | null> {
    if (!review || !review.sourceDocumentId) return null;
    try {
      const document = await this.cmqSources.load(review.workspaceId, review.sourceDocumentId);
      return this.cmqSources.source(document);
    } catch (error) {
      return null;
    }
  }

  /** The approvals this teacher has given in this session (for resuming it). */  @Get('workspaces/:workspaceId/cmq-reviews/:reviewId')
  async readCmqReview(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('reviewId') reviewId: string
  ) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const review = await this.reviews.findOne({ where: { id: String(reviewId) } });
    if (!review || review.workspaceId !== workspaceId || review.teacherId !== actor) {
      throw errors.notFound('جلسه بازبینی پیدا نشد.');
    }
    const rows = await this.approvals.find({
      where: { reviewId: review.id, workspaceId, teacherId: actor },
      order: { position: 'ASC', approvedAt: 'ASC' }
    });
    return {
      review: this.reviewView(review),
      approvals: rows.map((row) => ({
        draftKey: row.draftKey,
        contentHash: row.contentHash,
        position: row.position,
        approvedAt: row.approvedAt
      }))
    };
  }

  /**
   * Records one explicit teacher approval of one reviewed question.
   *
   * The submitted draft is validated by the same pipeline the import uses, so a
   * question whose blocking problems are not fixed can never be approved — and
   * the approval stores the hash of the *validated* content, so the approval is
   * bound to exactly what the teacher reviewed. Nothing about the actor, the
   * workspace or the moment comes from the request.
   */
  @Post('workspaces/:workspaceId/cmq-reviews/:reviewId/approvals')
  async approveCmqDraft(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('reviewId') reviewId: string,
    @Body() body: any
  ) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const review = await this.usableReview(actor, workspaceId, reviewId);
    const draftKey = readDraftKey(body && body.draftKey);
    const question = body && body.question;
    if (!question || typeof question !== 'object') {
      throw errors.validation('محتوای سؤال برای تأیید ارسال نشده است.');
    }
    // Full validation of the question the teacher is approving. This route does
    // not open the review's document at all: no PDF, no extracted text, no file
    // hash and no match verdict takes part in the decision. Approving is the
    // teacher's judgement about a complete question, and the grounding evidence
    // a row may carry is history written by the import — never a condition here.
    const { draft, warnings } = await this.validate(question, actor, undefined, {
      importBatchId: review.id
    });
    // The teacher approves a complete question. Nothing here asks for a source
    // document, a PDF, extracted text or a match verdict: the approval is the
    // teacher's own decision, and the only content rule is the product's
    // mandatory-field contract.
    //
    // This route exists only to approve a draft of a CMQ review, so the gate is
    // applied to every draft it receives. Whether a request is CMQ is decided by
    // the route and the review session it names — never by the payload — so a
    // request that omits, nulls or empties the `cmq` block is refused instead of
    // falling through to the ordinary-question rules.
    // The answer confirmation is read from storage, never from the request: a
    // body can carry any string it likes, and only a row this server signed for
    // this session, this teacher and this draft proves the teacher confirmed
    // this key.
    const answerConfirmation = await this.answerConfirmations.findOne({
      where: { reviewId: review.id, workspaceId, teacherId: actor, draftKey }
    });
    this.assertAutoGradeOnlyDraft(review, draft, draftKey, answerConfirmation);
    const blocked = cmqRouteContentBlocker(draft);
    if (blocked) throw errors.validation(blocked);
    const incomplete = cmqMandatoryBlocker(draft);
    if (incomplete) throw errors.validation(incomplete);
    const contentHash = approvalContentHash(draft);
    const position = Number.isInteger(body && body.position) && body.position >= 0 && body.position < 10000
      ? body.position
      : 0;
    const approvedAt = new Date();
    // The approval is written under the same protocol as the import: the review
    // row is locked first, the session is re-checked, and only then is the
    // approval inserted or replaced — in one transaction, with its audit event.
    // A read before it (`usableReview`) refuses an obviously unusable session
    // early; it is not the claim, because a session can be imported, closed or
    // expired between that read and this write. Serializing on the session row
    // is what makes "no approval exists for an imported session" a fact.
    await this.dataSource.transaction(async (tx) => {
      const locked = await this.lockUsableReview(tx, actor, workspaceId, review.id);
      // The unique (review_id, draft_key) constraint is the final word on one
      // logical approval per draft: two simultaneous approvals of the same
      // draft serialize on the session lock above and this upsert leaves one
      // row, whose hash is the reviewed content of the approval that committed
      // last. The old hash stops existing, so it can never authorize anything.
      await tx.getRepository(CmqImportApproval).upsert(
        {
          reviewId: locked.id,
          workspaceId,
          teacherId: actor,
          draftKey,
          contentHash,
          position,
          approvedAt,
          consumedAt: null
        },
        ['reviewId', 'draftKey']
      );
      await this.audit.record(
        {
          workspaceId,
          actorUserId: actor,
          action: 'cmq.question_approved',
          entity: 'cmq_import_review',
          entityId: locked.id,
          metadata: { draftKey, contentHash }
        },
        tx
      );
    });
    return { approval: { draftKey, contentHash, approvedAt: approvedAt.toISOString(), position }, warnings };
  }

  /**
   * Records the teacher's explicit confirmation that one reviewed draft's answer
   * key is correct.
   *
   * This is the only way a key the teacher rewrote may count as a traceable
   * `teacher_confirmed` origin in the fully automatic mode, and it is
   * deliberately a separate action from approving the question's content: a
   * teacher can approve a question while still being unsure of its answer, and
   * approving the content never confirms the key.
   *
   * Nothing in the request decides who confirmed it, when, or for what. The
   * teacher comes from the session, the moment from the server clock, and the
   * answer and content from the validated draft. The stored row is signed over
   * all of it, so a confirmation can not be forged by a direct API request,
   * replayed onto another draft or session, or inherited by an answer that
   * changed afterwards.
   */
  @Post('workspaces/:workspaceId/cmq-reviews/:reviewId/answers/:draftKey/confirm')
  async confirmCmqAnswer(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('reviewId') reviewId: string,
    @Param('draftKey') draftKey: string,
    @Body() body: any
  ) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const review = await this.usableReview(actor, workspaceId, reviewId);
    const key = readDraftKey(String(draftKey));
    const question = body && body.question;
    if (!question || typeof question !== 'object') {
      throw errors.validation('محتوای سؤال برای تأیید پاسخ ارسال نشده است.');
    }
    // The same validation the approval and import use, so the fingerprints this
    // confirmation is bound to are exactly the ones those boundaries recompute.
    const { draft, warnings } = await this.validate(question, actor, undefined, { importBatchId: review.id });
    const blocked = cmqRouteContentBlocker(draft);
    if (blocked) throw errors.validation(blocked);
    const incomplete = cmqMandatoryBlocker(draft);
    if (incomplete) throw errors.validation(incomplete);
    // Only a key the teacher rewrote needs confirming: an answer the source
    // stated is already traceable, and recording a confirmation for it would
    // claim a teacher action that never happened.
    if (String((draft && draft.cmq && draft.cmq.sourceProvenance) || '') !== 'teacher_confirmed') {
      throw errors.validation(
        'تأیید درستی پاسخ فقط برای کلیدی است که معلم آن را در همین بازبینی بازنویسی کرده است؛ این سؤال پاسخ استخراج‌شده دارد.'
      );
    }
    const confirmedAt = new Date();
    const record: CmqAnswerConfirmationRecord = {
      reviewId: review.id,
      workspaceId,
      teacherId: actor,
      draftKey: key,
      answerFingerprint: answerKeyFingerprint(draft),
      contentHash: approvalContentHash(draft),
      confirmedAt: confirmedAt.toISOString()
    };
    // Fail closed: an unsigned confirmation looks like a teacher's action while
    // proving nothing, so it is refused instead of stored.
    const signature = signAnswerConfirmation(record);
    if (!signature) throw errors.validation(ANSWER_CONFIRMATION_UNAVAILABLE_MESSAGE);
    await this.dataSource.transaction(async (tx) => {
      const locked = await this.lockUsableReview(tx, actor, workspaceId, review.id);
      // One confirmation per draft of a session, exactly like an approval:
      // confirming again replaces the record, and the fingerprints it carried
      // stop existing, so a key confirmed earlier can not authorize a later one.
      await tx.getRepository(CmqAnswerConfirmation).upsert(
        {
          reviewId: locked.id,
          workspaceId,
          teacherId: actor,
          draftKey: key,
          answerFingerprint: record.answerFingerprint,
          contentHash: record.contentHash,
          confirmedAt,
          signature
        },
        ['reviewId', 'draftKey']
      );
      await this.audit.record(
        {
          workspaceId,
          actorUserId: actor,
          action: 'cmq.answer_confirmed',
          entity: 'cmq_import_review',
          entityId: locked.id,
          metadata: { draftKey: key, answerFingerprint: record.answerFingerprint }
        },
        tx
      );
    });
    return {
      confirmation: {
        draftKey: key,
        answerFingerprint: record.answerFingerprint,
        confirmedAt: record.confirmedAt
      },
      warnings
    };
  }

  /**
   * Withdraws an approval before the import; the question is simply not sent.
   *
   * Revocation is a mutation of the review session, so it takes the same lock
   * as the import and in the same order (session row, then the approval row).
   * A revocation that loses the race to an import therefore finds a closed
   * session or a consumed approval and reports that, instead of claiming it
   * withdrew an authorization the import had already used — and its audit event
   * commits with the deletion, so a refused revocation leaves no trace.
   */
  @Delete('workspaces/:workspaceId/cmq-reviews/:reviewId/approvals/:draftKey')
  async revokeCmqApproval(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Param('reviewId') reviewId: string,
    @Param('draftKey') draftKey: string
  ) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    // Early refusal only; the authoritative check happens under the lock below.
    const review = await this.usableReview(actor, workspaceId, reviewId);
    const key = readDraftKey(String(draftKey));
    await this.dataSource.transaction(async (tx) => {
      const locked = await this.lockUsableReview(tx, actor, workspaceId, review.id);
      const deleted = await tx
        .getRepository(CmqImportApproval)
        .delete({ reviewId: locked.id, draftKey: key, workspaceId, teacherId: actor });
      if (!deleted.affected) {
        // The import consumed this approval while the revocation waited for the
        // session lock: there is nothing left to withdraw, so this is not a
        // successful revocation and it must not be audited as one.
        throw errors.notFound('تأییدی برای این سؤال پیدا نشد؛ احتمالاً پیش‌تر وارد شده است.');
      }
      await this.audit.record(
        {
          workspaceId,
          actorUserId: actor,
          action: 'cmq.question_approval_revoked',
          entity: 'cmq_import_review',
          entityId: locked.id,
          metadata: { draftKey: key }
        },
        tx
      );
    });
    return { ok: true };
  }

  /**
   * Transfers a reviewed package to the question bank.
   *
   * Every question needs its own approval in this review session, given by this
   * teacher in this workspace, for exactly this content. A single unapproved,
   * excluded, foreign or changed question rejects the whole request before
   * anything is written, so a partial or unapproved import can never happen —
   * including when a client calls this route directly with a forged body.
   *
   * An approval is one-shot, and that includes under concurrency: the approvals
   * are re-read and consumed inside the import transaction, under a lock on the
   * review session, so of two simultaneous requests that started with the same
   * approvals only one can consume them.
   */
  @Post('workspaces/:workspaceId/questions/import')
  async importMany(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Body() body: any) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const review = await this.usableReview(actor, workspaceId, body && body.reviewId);
    const items: any[] = Array.isArray(body && body.questions) ? body.questions : [];
    if (!items.length) throw errors.validation('فهرست سؤال‌ها خالی است.');
    if (items.length > MAX_IMPORT_QUESTIONS) throw errors.validation('حداکثر ۵۰۰ سؤال در هر بار وارد کردن.');
    // One import request is one batch: the id is minted here, never taken from
    // the client, and stamped into every question that carries provenance.
    const importBatchId = randomUUID();
    // This read refuses an unapproved request early; it is not what authorizes
    // the import. The approvals are re-read and consumed inside the transaction
    // below, where the claim is atomic.
    const approvals = await this.approvals.find({ where: { reviewId: review.id, workspaceId, teacherId: actor } });
    const approvedByKey = new Map(approvals.map((row) => [row.draftKey, row]));
    // The answer confirmations this teacher recorded in this session, read once.
    // The automatic-mode gate below needs the one belonging to each draft, and it
    // is read from storage: the request can not hand the server a confirmation.
    // This read only refuses an obviously unauthorized request early. It is not
    // what authorizes the import: `confirmCmqAnswer` can replace a record while
    // this request is still being validated, so the records that decide the
    // import are read again, under a row lock, inside the transaction below.
    const confirmations = await this.answerConfirmations.find({
      where: { reviewId: review.id, workspaceId, teacherId: actor }
    });
    const confirmedByKey = new Map(confirmations.map((row) => [row.draftKey, row]));
    const warnings: Array<{ code: string; path: string; message: string }> = [];
    // The document this import was grounded in, loaded once for the record: the
    // evidence it produces is history written beside the approval. A review with
    // no document, a document row that is gone and one that failed extraction
    // all resolve to `null`, and the import goes on — the teacher's approval is
    // what authorizes it, never the file.
    const source = await this.reviewSource(review);
    const prepared: Array<{
      draftKey: string;
      payload: any;
      searchText: string;
      rowId: string;
    }> = [];
    const seen = new Set<string>();
    for (const item of items) {
      const draftKey = readDraftKey(item && item.draftKey);
      if (seen.has(draftKey)) throw errors.validation('یک سؤال دو بار در همین درخواست ارسال شده است.', { draftKey });
      seen.add(draftKey);
      const approval = approvedByKey.get(draftKey);
      if (!approval) {
        throw errors.forbidden('این سؤال تأیید معلم ندارد و به بانک سؤال منتقل نمی‌شود.');
      }
      // The payload is re-validated from scratch: an approval proves the teacher
      // reviewed this content, never that the content is valid.
      const { draft: payload, warnings: rowWarnings, searchText, content } = await this.validate(
        item && item.question,
        actor,
        undefined,
        { importBatchId, source, claimedHash: review.sourceClaimedHash }
      );
      // The same policy as approval, re-applied on the import itself: only a
      // complete question enters the bank, and the approval must still name this
      // exact content. The gate is unconditional, exactly as at approval: this
      // route only ever imports CMQ drafts, and a request that strips the `cmq`
      // block must not become an ordinary question that skips the check.
      this.assertAutoGradeOnlyDraft(review, payload, draftKey, confirmedByKey.get(draftKey));
      const blocked = cmqRouteContentBlocker(payload);
      if (blocked) {
        throw errors.validation(blocked, { draftKey });
      }
      const incomplete = cmqMandatoryBlocker(payload);
      if (incomplete) {
        throw errors.validation(incomplete, { draftKey });
      }
      // Bound to the exact reviewed content: an edit after approval, a swapped
      // answer key or a different question changes the hash and no longer
      // authorizes an import.
      if (approvalContentHash(payload) !== approval.contentHash) {
        throw errors.conflict('محتوای این سؤال پس از تأیید تغییر کرده است؛ دوباره بازبینی و تأیید کنید.', { draftKey });
      }
      // The teacher's explicit approval — proven by the approval row just
      // verified — is recorded on the question itself, after the hash check so
      // it never enters what the hash covers. The exam route reads it to tell
      // «approvable» apart from «approved»: a `needs_review` question whose
      // content only the teacher could settle is usable in an exam only because
      // this record exists.
      // The row id is minted here so the approval can be signed over it before
      // the insert: the signature binds this teacher's review to this question
      // and this exact content, and a backup file can never move it to another
      // row. Without a signing key nothing is recorded and the teacher is told.
      const rowId = randomUUID();
      const evidence = withContentApproval(content, actor, new Date(), rowId);
      if (!evidence.approval) {
        warnings.push({ code: 'CONTENT_APPROVAL_UNSIGNED', path: '', message: CONTENT_APPROVAL_UNAVAILABLE_MESSAGE });
      }
      payload.cmq = Object.assign({}, payload.cmq, { sourceEvidence: evidence });
      // The answer confirmation is deliberately not settled here: a record read
      // before the transaction can be replaced by `confirmCmqAnswer` while this
      // request waits for the review lock, so nothing decided above may become
      // the imported row's confirmation. The transaction re-reads the record it
      // uses, under a row lock, and only that one is signed onto the new row.
      rowWarnings.forEach((warning) => warnings.push(warning));
      prepared.push({ draftKey, payload, searchText, rowId });
    }
    // One transaction: either every approved question is stored and its approval
    // consumed, or nothing at all is written.
    //
    // The approvals are re-read here, inside the transaction and under a row
    // lock, because a read before it is not a claim: two requests that both see
    // the same unconsumed approval would both insert the question. Every import
    // of one session locks that session's row first, so concurrent imports are
    // serialized on it and the later one finds the approval already consumed.
    // Approval and revocation take the same two locks in the same order, so
    // this cannot deadlock.
    const saved = await this.dataSource.transaction(async (tx) => {
      // Same protocol as approval and revocation: session row first, re-checked
      // on the locked row, then the approval rows it needs.
      const locked = await this.lockUsableReview(tx, actor, workspaceId, review.id);
      // Under the same lock the approvals the request needs are read again: one
      // another request already consumed is simply gone from this transaction,
      // so this request is refused before it writes anything.
      const live = await tx
        .getRepository(CmqImportApproval)
        .createQueryBuilder('approval')
        .setLock('pessimistic_write')
        .where('approval.review_id = :reviewId', { reviewId: review.id })
        .andWhere('approval.workspace_id = :workspaceId', { workspaceId })
        .andWhere('approval.teacher_id = :teacherId', { teacherId: actor })
        .andWhere('approval.draft_key IN (:...draftKeys)', { draftKeys: prepared.map((item) => item.draftKey) })
        .getMany();
      const liveByKey = new Map(live.map((row) => [row.draftKey, row]));
      for (const item of prepared) {
        const approval = liveByKey.get(item.draftKey);
        if (!approval) {
          throw errors.forbidden('این سؤال تأیید معلم ندارد و به بانک سؤال منتقل نمی‌شود.');
        }
        if (approvalContentHash(item.payload) !== approval.contentHash) {
          throw errors.conflict('محتوای این سؤال پس از تأیید تغییر کرده است؛ دوباره بازبینی و تأیید کنید.', {
            draftKey: item.draftKey
          });
        }
      }
      // In the automatic mode an import needs a second authorization beside the
      // content approval, so the answer confirmations are read here as well —
      // under a row lock, inside the transaction and under the session lock it
      // already holds. What this read sees is what decides: a confirmation that
      // was replaced, invalidated or re-bound to another answer while this
      // request waited for the lock is refused here, and the pre-transaction
      // result never authorizes a row. `confirmCmqAnswer` takes the same session
      // lock before it writes, so it can not slip a replacement in between this
      // read and the commit, and the lock order (session, approvals,
      // confirmations) is the one every route uses, so this can not deadlock.
      const liveConfirmations = await tx
        .getRepository(CmqAnswerConfirmation)
        .createQueryBuilder('confirmation')
        .setLock('pessimistic_write')
        .where('confirmation.review_id = :reviewId', { reviewId: locked.id })
        .andWhere('confirmation.workspace_id = :workspaceId', { workspaceId })
        .andWhere('confirmation.teacher_id = :teacherId', { teacherId: actor })
        .andWhere('confirmation.draft_key IN (:...draftKeys)', { draftKeys: prepared.map((item) => item.draftKey) })
        .getMany();
      const liveConfirmationsByKey = new Map(liveConfirmations.map((row) => [row.draftKey, row]));
      // The automatic-mode provenance gate, re-decided on these records: a
      // confirmation that is missing, replaced or no longer matching this exact
      // key and content refuses the import before anything is written.
      const verifiedConfirmations = new Map<string, CmqAnswerConfirmation>();
      for (const item of prepared) {
        const confirmation = liveConfirmationsByKey.get(item.draftKey);
        this.assertAutoGradeOnlyDraft(locked, item.payload, item.draftKey, confirmation);
        if (confirmation && this.answerConfirmationProves(locked, item.draftKey, item.payload, confirmation)) {
          verifiedConfirmations.set(item.draftKey, confirmation);
        }
      }
      const created: any[] = [];
      for (const item of prepared) {
        // A key the teacher confirmed in this session keeps that confirmation on
        // the question itself, re-signed over the row id minted for it — exactly
        // like an answer rewritten on a stored question — so the imported row
        // names who confirmed the key, when and for what, and a backup file still
        // can not move it to another row. Only the record verified above, inside
        // this transaction, is signed; the block is written after the content
        // hash was checked, so it never changes what the approval authorized.
        const confirmed = verifiedConfirmations.get(item.draftKey);
        const answerConfirmedAt = confirmed ? new Date(confirmed.confirmedAt).toISOString() : null;
        const answerConfirmationSignature = answerConfirmedAt
          ? signConfirmation(item.rowId, { by: actor, at: answerConfirmedAt, method: 'answer_change' })
          : null;
        if (answerConfirmedAt && answerConfirmationSignature) {
          item.payload.cmq = Object.assign({}, item.payload.cmq, {
            provenance: 'teacher_confirmed',
            confirmation: {
              by: actor,
              at: answerConfirmedAt,
              method: 'answer_change',
              signature: answerConfirmationSignature
            }
          });
        }
        const row = await tx.getRepository(Question).save({
          // The id the approval was signed over, minted by the server above.
          id: item.rowId,
          workspaceId,
          type: item.payload.type,
          payload: item.payload,
          searchText: item.searchText,
          status: 'active',
          visibility: 'private',
          publishStatus: 'private',
          bankVersion: 1,
          createdBy: actor
        });
        // The registry row is written in this same transaction: a question that
        // arrives from a CMQ source is CMQ from the moment it exists, and no
        // later edit, copy or restore can turn it ordinary by dropping the block.
        await this.registerClassification(row, 'cmq', 'import', tx);
        created.push(this.view(row));
      }
      // A consumed approval leaves no permanent record: the import itself is the
      // lasting fact, and the audit trail names the review it came from.
      await tx.getRepository(CmqImportApproval).delete({
        reviewId: review.id,
        draftKey: In(prepared.map((item) => item.draftKey))
      });
      // The answer confirmation was given for this review of this draft, and the
      // question now carries its own signed record, so the review-time row is
      // consumed with the approval it accompanied.
      await tx.getRepository(CmqAnswerConfirmation).delete({
        reviewId: review.id,
        draftKey: In(prepared.map((item) => item.draftKey))
      });
      const remaining = await tx.getRepository(CmqImportApproval).count({ where: { reviewId: review.id } });
      await tx.getRepository(CmqImportReview).update(
        { id: review.id },
        {
          importedCount: (locked.importedCount || 0) + created.length,
          status: remaining === 0 ? 'imported' : 'open',
          updatedAt: new Date()
        }
      );
      return created;
    });
    await this.audit.record({
      workspaceId,
      actorUserId: actor,
      action: 'questions.imported',
      entity: 'question',
      metadata: { count: saved.length, reviewId: review.id }
    });
    return { created: saved.length, questions: saved, warnings };
  }

  /**
   * The one locking protocol every mutation of a review session uses.
   *
   * The review row is locked `FOR UPDATE` first, always, so approving,
   * revoking and importing one session are serialized: an approval can never be
   * inserted after the import closed the session, a revocation can never delete
   * an approval the import is consuming, and two imports can never consume the
   * same approval. Every route takes the session row and then the approval
   * rows, in that order, so this can not deadlock. Ownership, open status and
   * expiry are all decided on the locked row, never on an earlier read.
   */
  private async lockUsableReview(tx: EntityManager, actor: string, workspaceId: string, reviewId: string) {
    const review = await tx
      .getRepository(CmqImportReview)
      .createQueryBuilder('review')
      .setLock('pessimistic_write')
      .where('review.id = :id', { id: reviewId })
      .getOne();
    // A session of another teacher or another workspace is indistinguishable
    // from a missing one.
    if (!review || review.workspaceId !== workspaceId || review.teacherId !== actor) {
      throw errors.notFound('جلسه بازبینی پیدا نشد.');
    }
    if (review.status !== 'open') throw errors.conflict('این جلسه بازبینی بسته شده است.');
    if (approvalExpired(review.expiresAt)) {
      throw errors.conflict('جلسه بازبینی منقضی شده است؛ بسته را دوباره بارگذاری کنید.');
    }
    return review;
  }

  /** The review session this request may act on, or the reason it may not. */
  private async usableReview(actor: string, workspaceId: string, reviewId: unknown) {
    const id = String(reviewId == null ? '' : reviewId).trim();
    if (!isUuid(id)) throw errors.validation('جلسه بازبینی معتبر نیست؛ بسته را دوباره بارگذاری کنید.');
    const review = await this.reviews.findOne({ where: { id } });
    // A session of another teacher or another workspace is indistinguishable
    // from a missing one.
    if (!review || review.workspaceId !== workspaceId || review.teacherId !== actor) {
      throw errors.notFound('جلسه بازبینی پیدا نشد.');
    }
    if (review.status !== 'open') throw errors.conflict('این جلسه بازبینی بسته شده است.');
    if (approvalExpired(review.expiresAt)) {
      throw errors.conflict('جلسه بازبینی منقضی شده است؛ بسته را دوباره بارگذاری کنید.');
    }
    return review;
  }

  /**
   * Enforces the conversion-only policy at both server trust boundaries:
   * teacher approval and final import. The mode comes from the persisted
   * server review row, never from a client-supplied import flag.
   */
  private assertAutoGradeOnlyDraft(
    review: CmqImportReview,
    draft: any,
    draftKey?: string,
    confirmation?: CmqAnswerConfirmation | null
  ): void {
    if (!review.autoGradeOnly) return;
    // Exactly the six types the grader scores by itself. `short` and `essay`
    // need a human, so the fully automatic mode refuses both — a teacher's
    // approval can not carry a question past this type rule.
    const gradableTypes = new Set(['mcq', 'multi', 'tf', 'fill', 'matching', 'numeric']);
    if (!draft || !gradableTypes.has(String(draft.type || ''))) {
      throw errors.validation('حالت تبدیل خودکار فقط سؤال‌های دارای نوع قابل تصحیح خودکار را می‌پذیرد؛ سؤال پاسخ کوتاه، تشریحی یا پشتیبانی‌نشده رد شد.');
    }
    // Fill-in-the-blank belongs to the auto-grader only when its exact key is
    // short enough to compare reliably: one or two words, never three or more.
    if (String(draft.type || '') === 'fill') {
      const accepted = Array.isArray(draft.acceptedAnswers) ? draft.acceptedAnswers : [];
      const tooLong = !accepted.length || accepted.some((answer: unknown) =>
        String(answer == null ? '' : answer).trim().split(/\s+/).filter(Boolean).length > 2
      );
      if (tooLong) {
        throw errors.validation(
          'در تصحیح خودکار، پاسخ جای خالی باید حداکثر یک یا دو واژه باشد؛ پاسخ سه‌واژه‌ای یا بلندتر را به‌نوع دیگری تبدیل کنید یا سؤال را حذف کنید.'
        );
      }
    }
    // The type alone is not enough: the answer's origin must be traceable. This
    // is the same rule the review screen applies before it lets a teacher press
    // approve, re-decided here on the server's own sanitized block, so a direct
    // API request can not approve or import an answer the source never stated.
    // The mode comes from the persisted review row, never from the request.
    //
    // A key the teacher rewrote travels as the `teacher_confirmed` *claim* in
    // `sourceProvenance` — a string this very request can write. It is accepted
    // only together with the server's own signed answer-confirmation record for
    // this session, this draft and this exact answer and content, which a
    // request body can never supply: the record is read from storage here.
    const teacherAnswerConfirmed = this.answerConfirmationProves(review, draftKey, draft, confirmation);
    if (!autoGradeAnswerTraceable(draft.cmq, { teacherAnswerConfirmed })) {
      throw errors.validation(
        'حالت تبدیل خودکار سؤالی را که منشأ پاسخ آن نامشخص است نمی‌پذیرد؛ پاسخ باید از سند استخراج یا از همان سند استنباط شده باشد. این سؤال را در حالت تصحیح دستی وارد کنید.'
      );
    }
  }

  /**
   * Whether a stored answer-confirmation row really proves that this teacher
   * confirmed this draft's answer key, for exactly this content.
   *
   * Every field is re-checked against what the server knows now: the session,
   * the workspace, the teacher and the draft the row names must be the ones
   * being approved, and both fingerprints must match the draft as it is being
   * submitted — so a confirmation can not be reused for another question, another
   * session or another teacher, and an answer or content edited after the
   * confirmation no longer matches it. The row's own signature is verified last,
   * so a row written or altered outside this server proves nothing.
   */
  private answerConfirmationProves(
    review: CmqImportReview,
    draftKey: string | undefined,
    draft: any,
    row: CmqAnswerConfirmation | null | undefined
  ): boolean {
    if (!row || !draftKey) return false;
    if (row.reviewId !== review.id || row.workspaceId !== review.workspaceId) return false;
    if (row.teacherId !== review.teacherId || row.draftKey !== draftKey) return false;
    if (row.answerFingerprint !== answerKeyFingerprint(draft)) return false;
    if (row.contentHash !== approvalContentHash(draft)) return false;
    return verifyAnswerConfirmationSignature({
      reviewId: row.reviewId,
      workspaceId: row.workspaceId,
      teacherId: row.teacherId,
      draftKey: row.draftKey,
      answerFingerprint: row.answerFingerprint,
      contentHash: row.contentHash,
      confirmedAt: new Date(row.confirmedAt).toISOString(),
      signature: row.signature
    });
  }

  private reviewView(review: CmqImportReview) {
    return {
      id: review.id,
      sourceFile: review.sourceFile,
      sourceDocumentId: review.sourceDocumentId || null,
      sourceClaimedHash: review.sourceClaimedHash || null,
      autoGradeOnly: review.autoGradeOnly === true,
      status: review.status,
      importedCount: review.importedCount,
      expiresAt: review.expiresAt,
      createdAt: review.createdAt
    };
  }

  // -------------------------------------------------------------- shared bank

  /** The cross-workspace bank: only published, active questions, sanitized. */
  @Get('questions/shared')
  async listShared(
    @CurrentPrincipal() principal: Principal,
    @Query() query: Record<string, string>
  ) {
    userId(principal);
    const qb = this.questions
      .createQueryBuilder('q')
      .where("q.status = 'active'")
      .andWhere("q.visibility = 'shared'")
      .andWhere("q.publish_status = 'published'")
      // A duplicate copy leaves the public bank on its own; its owner keeps it.
      .andWhere("q.publication_state = 'active'");
    this.applyFilters(qb, query);
    const imported = await this.importedSourceIds(query?.workspaceId, userId(principal));
    // List payloads stay light: inline images are only returned by the detail
    // route, so a page of shared questions never carries megabytes of base64.
    if (this.isPaged(query)) {
      const { page, pageSize } = this.paging(query);
      const total = await qb.getCount();
      this.applySharedSort(qb, query);
      const rows = await qb.skip((page - 1) * pageSize).take(pageSize).getMany();
      return {
        items: rows.map((row) => this.sharedView(row, imported.has(row.id), false)),
        total,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(total / pageSize))
      };
    }
    const limit = Math.min(Math.max(Number(query?.limit) || 60, 1), 100);
    this.applySharedSort(qb, query);
    const rows = await qb.take(limit).getMany();
    return rows.map((row) => this.sharedView(row, imported.has(row.id), false));
  }

  @Get('questions/shared/:id')
  async getShared(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Query() query: Record<string, string>) {
    userId(principal);
    const row = await this.questions.findOne({ where: { id } });
    if (
      !row ||
      row.status !== 'active' ||
      row.visibility !== 'shared' ||
      row.publishStatus !== 'published' ||
      row.publicationState !== 'active'
    ) {
      throw errors.notFound('سؤال اشتراکی پیدا نشد.');
    }
    const imported = await this.importedSourceIds(query?.workspaceId, userId(principal));
    return this.sharedView(row, imported.has(row.id), true);
  }

  /** Copies a published shared question into a workspace's personal bank. */
  @Post('workspaces/:workspaceId/questions/from-shared/:id')
  async importShared(@CurrentPrincipal() principal: Principal, @Param('workspaceId') workspaceId: string, @Param('id') id: string) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const source = await this.questions.findOne({ where: { id } });
    if (
      !source ||
      source.status !== 'active' ||
      source.visibility !== 'shared' ||
      source.publishStatus !== 'published' ||
      source.publicationState !== 'active'
    ) {
      throw errors.notFound('سؤال اشتراکی پیدا نشد.');
    }
    const existing = await this.questions.findOne({ where: { workspaceId, sourceQuestionId: id, status: 'active' } });
    if (existing) return { ...this.view(existing), alreadyImported: true };
    const payload: any = JSON.parse(JSON.stringify(source.payload || {}));
    delete payload.clientId;
    // A received question is a new row, so nothing signed for the source row can
    // verify here: the copy keeps the attribution and the source facts, but it
    // starts unconfirmed and unapproved until this workspace's teacher reviews
    // it. Its classification, however, travels — a CMQ question stays CMQ.
    const sourceClassification = await this.classificationOf(source);
    const provenance = carryCmqProvenance(payload.cmq);
    if (provenance) payload.cmq = provenance;
    else if (sourceClassification === 'cmq') payload.cmq = { invalidSourceBlock: true };
    else delete payload.cmq;
    Object.assign(payload, shared.taxonomy.classification(payload));
    const copy = await this.questions.save({
      workspaceId,
      type: source.type,
      payload,
      searchText: shared.taxonomy.searchText(payload),
      status: 'active',
      visibility: 'private',
      publishStatus: 'private',
      sourceQuestionId: id,
      bankVersion: 1,
      createdBy: actor
    });
    await this.registerClassification(copy, sourceClassification, 'copy');
    await this.audit.record({
      workspaceId,
      actorUserId: actor,
      action: 'question.imported_shared',
      entity: 'question',
      entityId: copy.id,
      metadata: { sourceId: id }
    });
    return { ...this.view(copy), alreadyImported: false };
  }

  // ------------------------------------------------------------- publication

  @Post('questions/:id/publish')
  async publish(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    await this.access.requireManager(actor, row.workspaceId);
    return this.publishRow(actor, row);
  }

  /**
   * Adds several of the teacher's own questions to the shared bank in one
   * operation.
   *
   * Every id is checked on the server before anything is published: the row must
   * belong to the workspace the request names (a question of another workspace
   * or a shared original is refused, never published on the caller's behalf) and
   * the caller must be a manager of that workspace. Each question then goes
   * through exactly the same gate as a single publication — the CMQ bank gate,
   * the draft validation and the content-hash duplicate detection — so a batch
   * can never publish something the single route would refuse.
   *
   * The answer says what happened to each question: `published` (newly in the
   * shared bank), `duplicate` (already published, or its content is already
   * there) and `failed` with the server's own reason. One refused question never
   * hides the result of the others, and nothing is reported as published unless
   * the row really carries `publishStatus = published` afterwards.
   */
  @Post('workspaces/:workspaceId/questions/bulk-publish')
  async bulkPublish(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Body() body: any
  ) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const ids = bulkIds(body);
    const rows = await this.questions.find({ where: { id: In(ids) } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const published: any[] = [];
    const duplicate: any[] = [];
    const failed: any[] = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row || row.workspaceId !== workspaceId) {
        failed.push({ id, message: 'این سؤال در بانک شما نیست.' });
        continue;
      }
      if (row.publishStatus === 'published') {
        duplicate.push({ id, message: 'این سؤال از قبل در بانک اشتراکی است.' });
        continue;
      }
      try {
        const result = await this.publishRow(actor, row);
        if (result.duplicate) duplicate.push({ id, message: 'محتوای یکسان از قبل در بانک اشتراکی منتشر شده است.', canonicalId: result.duplicate.canonicalId });
        else published.push({ id, title: String((row.payload || {}).text || '').slice(0, 120) });
      } catch (error: any) {
        failed.push({ id, message: (error && error.message) || 'انتشار این سؤال انجام نشد.' });
      }
    }
    return {
      ok: failed.length === 0,
      publishedCount: published.length,
      duplicateCount: duplicate.length,
      failedCount: failed.length,
      published,
      duplicate,
      failed
    };
  }

  /**
   * Removes several questions from the teacher's own bank in one operation.
   *
   * The whole batch is refused when any id is not an active question of the
   * workspace the request names, so a half-applied selection can never be
   * reported as done. Removal is the same soft archive a single removal does:
   * the row leaves the personal and shared bank while every published exam keeps
   * its own frozen snapshot, so past exams, answers, grading and reports are
   * untouched.
   */
  @Post('workspaces/:workspaceId/questions/bulk-archive')
  async bulkArchive(
    @CurrentPrincipal() principal: Principal,
    @Param('workspaceId') workspaceId: string,
    @Body() body: any
  ) {
    const actor = userId(principal);
    await this.access.requireManager(actor, workspaceId);
    const ids = bulkIds(body);
    const rows = await this.questions.find({ where: { id: In(ids) } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const foreign = ids.filter((id) => {
      const row = byId.get(id);
      return !row || row.workspaceId !== workspaceId;
    });
    if (foreign.length) {
      throw errors.validation('برخی از سؤال‌های انتخاب‌شده در بانک شما نیستند؛ هیچ سؤالی حذف نشد.', { ids: foreign });
    }
    const active = rows.filter((row) => row.status === 'active');
    if (active.length) {
      await this.dataSource.transaction(async (tx) => {
        await tx
          .getRepository(Question)
          .update(
            { id: In(active.map((row) => row.id)) },
            { status: 'archived', visibility: 'private', publishStatus: 'private', sharedAt: null, updatedAt: new Date() }
          );
        for (const row of active) {
          await this.audit.record(
            {
              workspaceId,
              actorUserId: actor,
              action: 'question.archived',
              entity: 'question',
              entityId: row.id
            },
            tx
          );
        }
      });
    }
    return { ok: true, archivedCount: active.length, ids: active.map((row) => row.id) };
  }

  /** The body of one publication, after its permission checks. */
  private async publishRow(actor: string, row: Question) {
    const id = row.id;
    if (row.status !== 'active') throw errors.conflict('سؤال بایگانی‌شده قابل انتشار نیست.');
    // Publishing a bank question is a public CMQ boundary: the shared check asks
    // the registry what this question is, so removing its `cmq` block can not
    // walk it past the gate, and a valid block must still resolve to this
    // workspace's own source document.
    await this.assertBankPublishable(row);
    const normalized = shared.schema.normalizeQuestionDraft(row.payload);
    const problems = shared.schema.validateQuestionDraft(normalized);
    if (problems.length) throw errors.validation(problems[0], problems);
    // The content fingerprint is what duplicate detection compares: the same
    // text, options and answer is the same question, whatever its filing.
    const hash = this.dedup.questionHash(row.payload);
    await this.questions.update(
      { id },
      {
        visibility: 'shared',
        publishStatus: 'published',
        sharedAt: new Date(),
        sharedBy: actor,
        moderationNote: '',
        contentHash: hash,
        publicationState: 'active',
        canonicalQuestionId: null,
        updatedAt: new Date()
      }
    );
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: actor, action: 'question.published', entity: 'question', entityId: id });
    const payload: any = row.payload || {};
    const dedup = await this.dedup.inspect({
      kind: 'question',
      hash,
      text: row.searchText || String(payload.text || ''),
      excludeId: id,
      grade: String(payload.grade || ''),
      subject: String(payload.subject || ''),
      ownerUserId: actor,
      workspaceId: row.workspaceId,
      detectedBy: actor,
      // The earliest published row of a hash is the original: publishing an
      // older question must withdraw the already-published copies of it, never
      // the question being published.
      selfCreatedAt: row.createdAt,
      selfTitle: String(payload.text || '').replace(/\s+/g, ' ').trim().slice(0, 200)
    });
    let duplicate: { canonicalId: string; canonicalTitle: string } | null = null;
    if (dedup.exact) {
      await this.questions.update(
        { id },
        { publicationState: 'duplicate', canonicalQuestionId: dedup.exact.id, updatedAt: new Date() }
      );
      duplicate = { canonicalId: dedup.exact.id, canonicalTitle: dedup.exact.title };
      await this.audit.record({
        workspaceId: row.workspaceId,
        actorUserId: actor,
        action: 'question.duplicate_withdrawn',
        entity: 'question',
        entityId: id,
        metadata: { canonicalId: dedup.exact.id }
      });
    }
    // This question is itself the earliest published row of its content: it
    // stays public and the later copies are the ones withdrawn. Withdraw-only:
    // no row is deleted or merged, a copy only loses its place in the bank.
    const withdrewDuplicates = [];
    for (const copy of dedup.later) {
      await this.questions.update(
        { id: copy.id },
        { publicationState: 'duplicate', canonicalQuestionId: id, updatedAt: new Date() }
      );
      withdrewDuplicates.push({ id: copy.id, title: copy.title });
      await this.audit.record({
        workspaceId: row.workspaceId,
        actorUserId: actor,
        action: 'question.duplicate_withdrawn',
        entity: 'question',
        entityId: copy.id,
        metadata: { canonicalId: id }
      });
    }
    return Object.assign(this.view(await this.questions.findOneOrFail({ where: { id } })), {
      duplicate,
      withdrewDuplicates,
      similar: dedup.similar.map((item) => ({ id: item.id, title: item.title, score: Number(item.score.toFixed(3)) }))
    });
  }

  @Post('questions/:id/unpublish')
  async unpublish(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    await this.access.requireManager(actor, row.workspaceId);
    await this.questions.update(
      { id },
      { visibility: 'private', publishStatus: 'private', sharedAt: null, sharedBy: null, updatedAt: new Date() }
    );
    await this.audit.record({ workspaceId: row.workspaceId, actorUserId: actor, action: 'question.unpublished', entity: 'question', entityId: id });
    return this.view(await this.questions.findOneOrFail({ where: { id } }));
  }

  /**
   * Records a teacher's review decision on a CMQ bank question.
   *
   * This is the panel's «تأیید / رد / نیازمند اصلاح»: the teacher reviews the
   * question itself and decides. No source document is read, requested or
   * compared — the decision is theirs, and the server only proves that it was
   * made by this teacher, for this question and for exactly this content.
   *
   *  - `approved` signs an approval over the row id and the content fingerprint
   *    and refuses an incomplete question outright,
   *  - `rejected` and `needs_edit` drop any earlier approval and record the
   *    decision, so the question leaves every exam until it is reviewed again.
   *
   * Only a CMQ question can be reviewed here; an ordinary question has no CMQ
   * policy and needs none.
   */
  @Post('questions/:id/review')
  async reviewBankQuestion(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const actor = userId(principal);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    await this.access.requireManager(actor, row.workspaceId);
    if (row.status !== 'active') throw errors.conflict('سؤال بایگانی‌شده قابل بازبینی نیست.');
    const decision = String((body && body.decision) || '');
    if (decision !== 'approved' && decision !== 'rejected' && decision !== 'needs_edit') {
      throw errors.validation('تصمیم بازبینی معتبر نیست.');
    }
    const registry = await readRegistry(this.dataSource.manager, row.workspaceId, [id]);
    const classification = effectiveClassification(registry.get(id), row.payload, row.workspaceId);
    if (classification !== 'cmq') {
      throw errors.validation('این سؤال سؤال CMQ نیست و بازبینی معلم لازم ندارد.');
    }
    if (decision === 'approved') {
      const incomplete = cmqMandatoryBlocker(shared.schema.normalizeQuestionDraft(row.payload));
      if (incomplete) throw errors.validation(incomplete);
      const { draft } = await this.validate(row.payload, actor, row.payload, {
        approveContentBy: actor,
        questionRowId: id
      });
      const evidence: any = draft.cmq && draft.cmq.sourceEvidence;
      if (!evidence || !evidence.approval) {
        throw errors.validation(CONTENT_APPROVAL_UNAVAILABLE_MESSAGE);
      }
      await this.questions.update({ id }, { payload: draft, updatedAt: new Date() });
    } else {
      // The decision is written onto the stored block as-is: it only ever
      // removes authority, so no field of the question is re-normalized here.
      const payload: any = JSON.parse(JSON.stringify(row.payload || {}));
      payload.cmq = payload.cmq && typeof payload.cmq === 'object' && !Array.isArray(payload.cmq) ? payload.cmq : {};
      const previous =
        payload.cmq.sourceEvidence && typeof payload.cmq.sourceEvidence === 'object' && !Array.isArray(payload.cmq.sourceEvidence)
          ? payload.cmq.sourceEvidence
          : {};
      payload.cmq.sourceEvidence = Object.assign({}, previous, {
        approval: null,
        review: { status: decision, by: actor, at: new Date().toISOString() }
      });
      await this.questions.update({ id }, { payload, updatedAt: new Date() });
    }
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: actor,
      action: 'cmq.question_reviewed',
      entity: 'question',
      entityId: id,
      metadata: { decision }
    });
    const updated = await this.questions.findOneOrFail({ where: { id } });
    const fresh = await readRegistry(this.dataSource.manager, row.workspaceId, [id]);
    const kind = effectiveClassification(fresh.get(id), updated.payload, row.workspaceId);
    return Object.assign(this.view(updated), { provenance: cmqProvenanceStatus(updated.payload, id, kind) });
  }

  // --------------------------------------------------------- reports/moderation

  @Post('questions/:id/report')
  async report(@CurrentPrincipal() principal: Principal, @Param('id') id: string, @Body() body: any) {
    const actor = userId(principal);
    const row = await this.questions.findOne({ where: { id } });
    if (!row || row.status !== 'active') throw errors.notFound('سؤال پیدا نشد.');
    if (row.visibility !== 'shared' || row.publishStatus !== 'published') {
      throw errors.validation('فقط سؤال‌های منتشرشده در بانک اشتراکی قابل گزارش هستند.');
    }
    const reason = String(body?.reason || '').slice(0, 60);
    const note = String(body?.note || '').slice(0, 1000);

    // The legacy row and its unified mirror commit together, so the moderation
    // centre never misses a report and the legacy API keeps answering the same.
    const outcome = await this.dataSource.transaction(async (tx) => {
      const existing = await tx.getRepository(QuestionReport).findOne({
        where: { questionId: id, reporterUserId: actor }
      });
      if (existing) return { alreadyReported: true };
      const saved = await tx.getRepository(QuestionReport).save({
        questionId: id,
        reporterUserId: actor,
        workspaceId: null,
        reason,
        note,
        status: 'open'
      });
      await tx.query(
        `INSERT INTO content_reports
           (entity_type, entity_id, category, severity, description, evidence,
            reporter_user_id, reporter_workspace_id, reporter_anonymous,
            status, legacy_source, legacy_id)
         VALUES ('question', $1, 'content', 'medium', $2, $3::jsonb, $4, NULL, false,
                 'open', 'question_report_live', $5)
         ON CONFLICT DO NOTHING`,
        [id, note, JSON.stringify({ legacyReason: reason }), actor, saved.id]
      );
      await tx.getRepository(Question).increment({ id }, 'reportCount', 1);
      return { alreadyReported: false };
    });

    if (outcome.alreadyReported) {
      return { ok: true, alreadyReported: true, reportCount: row.reportCount || 0 };
    }
    await this.audit.record({ actorUserId: actor, action: 'question.reported', entity: 'question', entityId: id });
    const updated = await this.questions.findOneOrFail({ where: { id } });
    return { ok: true, alreadyReported: false, reportCount: updated.reportCount || 0 };
  }

  /** Platform-admin review queue. Teachers never reach this route. */
  @Get('questions/reports')
  async listReports(@CurrentPrincipal() principal: Principal) {
    await this.admin.requirePermission(userId(principal), PERMISSIONS.REPORTS_MANAGE);
    const reports = await this.reports.find({ where: { status: 'open' }, order: { createdAt: 'DESC' }, take: 100 });
    const ids = Array.from(new Set(reports.map((row) => row.questionId)));
    const rows = ids.length ? await this.questions.findByIds(ids) : [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    return reports.map((report) => {
      const question = byId.get(report.questionId);
      return {
        id: report.id,
        questionId: report.questionId,
        reason: report.reason,
        note: report.note,
        createdAt: report.createdAt,
        publishStatus: question ? question.publishStatus : null,
        question: question ? this.sharedView(question, false, true) : null
      };
    });
  }

  /**
   * One bank question with its inline images. List rows stay light (count only),
   * so this is the route the card uses when the teacher asks to see the images.
   */
  @Get('questions/:id')
  async detail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    const row = await this.questions.findOne({ where: { id } });
    if (!row || row.status !== 'active') throw errors.notFound('سؤال پیدا نشد.');
    const actor = userId(principal);
    if (!(await this.admin.superAdminOrNull(actor))) {
      await this.access.requireMember(actor, row.workspaceId);
    }
    return this.view(row, true);
  }

  @Post('questions/:id/moderate')
  async moderate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    // The same scoped confirmation and written reason the moderation centre
    // enforces: this legacy route may not be a way around them.
    await this.reauth.verify(admin.id, REAUTH_SCOPES.QUESTION_MODERATE, reauthToken);
    const actor = admin.id;
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const action = String(body?.action || '');
    if (action !== 'reject' && action !== 'restore') throw errors.validation('عملیات بازبینی معتبر نیست.');
    const note = requiredReason(body?.reason != null ? body.reason : body?.note);
    if (action === 'restore') {
      // Restoring a moderated question republishes it, so it runs the same
      // registry-aware publication check as every other route.
      await this.assertBankPublishable(row);
    }
    // The legacy queue and the unified centre settle together: the moderation
    // centre shows the same decision instead of a report that stays open.
    const unifiedStatus = action === 'reject' ? 'accepted' : 'rejected';
    await this.dataSource.transaction(async (tx) => {
      if (action === 'reject') {
        await tx.getRepository(Question).update(
          { id },
          { publishStatus: 'rejected', moderationNote: note, updatedAt: new Date() }
        );
        await tx.getRepository(QuestionReport).update(
          { questionId: id, status: 'open' },
          { status: 'resolved', resolvedBy: actor, resolvedAt: new Date() }
        );
      } else {
        await tx.getRepository(Question).update(
          { id },
          { visibility: 'shared', publishStatus: 'published', moderationNote: '', updatedAt: new Date() }
        );
        await tx.getRepository(QuestionReport).update(
          { questionId: id, status: 'open' },
          { status: 'dismissed', resolvedBy: actor, resolvedAt: new Date() }
        );
      }
      // The decision and its timeline event are one statement: the driver's
      // UPDATE … RETURNING result shape is never interpreted in JavaScript, so
      // the event can not end up with a missing report id.
      await tx.query(
        `WITH settled AS (
           UPDATE content_reports
              SET status = $2, decision = $2, decision_reason = $3,
                  resolved_by = $4, resolved_at = now(), updated_at = now()
            WHERE entity_type = 'question' AND entity_id = $1
              AND legacy_id IS NOT NULL AND status IN ('open', 'under_review')
           RETURNING id
         )
         INSERT INTO content_report_events
           (report_id, action, actor_user_id, reason, from_status, to_status, metadata)
         SELECT id, $2, $4, $3, 'open', $2, $5::jsonb FROM settled`,
        [id, unifiedStatus, note, actor, JSON.stringify({ source: 'legacy_question_moderate' })]
      );
    });
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: actor,
      action: action === 'reject' ? 'question.moderated.rejected' : 'question.moderated.restored',
      entity: 'question',
      entityId: id,
      metadata: { reason: note },
      ip: ipOf(req)
    });
    return this.view(await this.questions.findOneOrFail({ where: { id } }));
  }

  // ------------------------------------------------- super-admin question bank

  /** Every teacher's questions, with the owning workspace and teacher. */
  @Get('admin/questions')
  async adminList(@CurrentPrincipal() principal: Principal, @Query() query: Record<string, string>) {
    await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    const qb = this.questions.createQueryBuilder('q');
    const status = String(query?.status || 'active');
    if (status !== 'all') qb.andWhere('q.status = :status', { status });
    const workspaceId = String(query?.workspaceId || '').trim();
    if (workspaceId) qb.andWhere('q.workspace_id = :workspaceId', { workspaceId });
    const visibility = String(query?.visibility || '').trim();
    if (['private', 'shared'].includes(visibility)) qb.andWhere('q.visibility = :visibility', { visibility });
    const text = shared.taxonomy.normalizeTopic(query?.q || '');
    if (text) qb.andWhere('q.search_text LIKE :search', { search: `%${text}%` });
    const parsed = parsePagination(query, {
      sortable: {
        updatedAt: 'q.updated_at',
        createdAt: 'q.created_at',
        status: 'q.status',
        reportCount: 'q.report_count'
      },
      defaultSort: 'updatedAt',
      defaultOrder: 'DESC'
    });
    const total = await qb.clone().getCount();
    const rows = await qb.orderBy(parsed.column, parsed.order).skip(parsed.skip).take(parsed.take).getMany();
    const owners = await this.ownerInfo(rows.map((row) => row.workspaceId));
    const items = rows.map((row) => ({ ...this.view(row, false), owner: owners.get(row.workspaceId) || null }));
    return pageResult(items, total, parsed);
  }

  @Get('admin/questions/:id')
  async adminDetail(@CurrentPrincipal() principal: Principal, @Param('id') id: string) {
    await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const owners = await this.ownerInfo([row.workspaceId]);
    return { ...this.view(row, true), owner: owners.get(row.workspaceId) || null };
  }

  /**
   * Edit any teacher's question. Published exam snapshots stay untouched.
   *
   * Rewriting another teacher's content is a destructive administrative act, so
   * it needs the same scoped re-authentication as the moderation centre.
   */
  @Patch('admin/questions/:id')
  async adminUpdate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    await this.reauth.verify(admin.id, REAUTH_SCOPES.QUESTION_MODERATE, reauthToken);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    // Moderation is not a review of the answer, so no `confirmedBy` is passed:
    // an admin edit never issues a teacher confirmation, even when it changes
    // the answer, and it can not downgrade one either.
    const { draft: payload, warnings, searchText } = await this.validate(
      Object.assign({}, row.payload, body),
      admin.id,
      row.payload,
      {
        questionRowId: id
        // No `source` is passed: moderation opens no document either. The stored
        // evidence keeps naming the file it came from, with the verdict it
        // settled, because nothing re-reads it. Moderation is not a review of
        // the content, so no `confirmedBy` and no `approveContentBy` is passed.
      }
    );
    await this.questions.update(
      { id },
      { payload, searchText, type: payload.type, bankVersion: (row.bankVersion || 1) + 1, updatedAt: new Date() }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: admin.id,
      action: 'question.updated_by_admin',
      entity: 'question',
      entityId: id,
      ip: ipOf(req)
    });
    return { ...this.view(await this.questions.findOneOrFail({ where: { id } })), warnings };
  }

  /** Archive any teacher's question (soft delete; snapshots are independent). */
  @Delete('admin/questions/:id')
  async adminArchive(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Req() req: any
  ) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    await this.reauth.verify(admin.id, REAUTH_SCOPES.QUESTION_MODERATE, reauthToken);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    await this.questions.update(
      { id },
      { status: 'archived', visibility: 'private', publishStatus: 'private', sharedAt: null, updatedAt: new Date() }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: admin.id,
      action: 'question.archived_by_admin',
      entity: 'question',
      entityId: id,
      ip: ipOf(req)
    });
    return { ok: true };
  }

  @Post('admin/questions/:id/share')
  async adminShare(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Req() req: any
  ) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    await this.reauth.verify(admin.id, REAUTH_SCOPES.QUESTION_MODERATE, reauthToken);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    if (row.status !== 'active') throw errors.conflict('سؤال بایگانی‌شده قابل انتشار نیست.');
    // Platform-admin sharing is a publication boundary too, so it runs the very
    // same registry-aware check as the teacher publication route.
    await this.assertBankPublishable(row);
    const normalized = shared.schema.normalizeQuestionDraft(row.payload);
    const problems = shared.schema.validateQuestionDraft(normalized);
    if (problems.length) throw errors.validation(problems[0], problems);
    await this.questions.update(
      { id },
      {
        visibility: 'shared',
        publishStatus: 'published',
        sharedAt: new Date(),
        sharedBy: admin.id,
        moderationNote: '',
        updatedAt: new Date()
      }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: admin.id,
      action: 'question.published_by_admin',
      entity: 'question',
      entityId: id,
      ip: ipOf(req)
    });
    return this.view(await this.questions.findOneOrFail({ where: { id } }));
  }

  @Post('admin/questions/:id/unshare')
  async adminUnshare(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Req() req: any
  ) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    await this.reauth.verify(admin.id, REAUTH_SCOPES.QUESTION_MODERATE, reauthToken);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    await this.questions.update(
      { id },
      { visibility: 'private', publishStatus: 'private', sharedAt: null, sharedBy: null, updatedAt: new Date() }
    );
    await this.audit.record({
      workspaceId: row.workspaceId,
      actorUserId: admin.id,
      action: 'question.unpublished_by_admin',
      entity: 'question',
      entityId: id,
      ip: ipOf(req)
    });
    return this.view(await this.questions.findOneOrFail({ where: { id } }));
  }

  /**
   * Move a question to another teacher's bank; always audited and, because it
   * hands content to a different workspace, also re-authenticated.
   */
  @Post('admin/questions/:id/owner')
  async adminChangeOwner(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Headers('x-admin-reauth') reauthToken: string,
    @Body() body: any,
    @Req() req: any
  ) {
    const admin = await this.admin.requirePermission(userId(principal), PERMISSIONS.CONTENT_MANAGE);
    await this.reauth.verify(admin.id, REAUTH_SCOPES.QUESTION_MODERATE, reauthToken);
    const row = await this.questions.findOne({ where: { id } });
    if (!row) throw errors.notFound('سؤال پیدا نشد.');
    const workspaceId = String(body?.workspaceId || '').trim();
    if (!workspaceId) throw errors.validation('فضای کاری مقصد را انتخاب کنید.');
    const workspace = await this.workspaces.findOne({ where: { id: workspaceId } });
    if (!workspace) throw errors.notFound('فضای کاری مقصد پیدا نشد.');
    const previous = row.workspaceId;
    await this.questions.update({ id }, { workspaceId, updatedAt: new Date() });
    await this.audit.record({
      workspaceId,
      actorUserId: admin.id,
      action: 'question.owner_changed_by_admin',
      entity: 'question',
      entityId: id,
      metadata: { from: previous, to: workspaceId },
      ip: ipOf(req)
    });
    const owners = await this.ownerInfo([workspaceId]);
    return { ...this.view(await this.questions.findOneOrFail({ where: { id } })), owner: owners.get(workspaceId) || null };
  }

  /** Workspace/teacher identity for a set of question owners. */
  private async ownerInfo(workspaceIds: string[]) {
    const ids = Array.from(new Set(workspaceIds.filter(Boolean)));
    if (!ids.length) return new Map<string, any>();
    const workspaces = await this.workspaces.findByIds(ids);
    const ownerIds = workspaces.map((row) => row.ownerUserId).filter((id): id is string => !!id);
    const users = ownerIds.length ? await this.users.findByIds(ownerIds) : [];
    const userById = new Map(users.map((row) => [row.id, row]));
    return new Map(
      workspaces.map((workspace) => [
        workspace.id,
        {
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          workspaceStatus: workspace.status,
          teacherEmail: workspace.ownerUserId ? userById.get(workspace.ownerUserId)?.email || '' : '',
          teacherName: workspace.ownerUserId ? userById.get(workspace.ownerUserId)?.name || '' : ''
        }
      ])
    );
  }

  // ------------------------------------------------------------------ helpers

  /**
   * Shared, combinable filters. Text search and every classification filter run
   * on normalized keys, so "كسرها" matches "کسرها" and extra spaces never hide a
   * question. All work happens in SQL — the browser only receives one page.
   */
  private applyFilters(qb: any, query: Record<string, string>) {
    const text = shared.taxonomy.normalizeTopic(query?.q || query?.search || '');
    if (text) qb.andWhere('q.search_text LIKE :search', { search: `%${text}%` });
    const fields: Array<[string, string]> = [
      ['grade', 'gradeKey'],
      ['branch', 'branchKey'],
      ['field', 'fieldKey'],
      ['subject', 'subjectKey'],
      ['chapter', 'chapterKey'],
      ['topic', 'topicKey'],
      ['difficulty', 'difficultyKey']
    ];
    for (const [param, key] of fields) {
      const value = shared.taxonomy.normalizeTopic(query?.[param] || '');
      if (value) qb.andWhere(`q.payload->>'${key}' = :${param}`, { [param]: value });
    }
    const type = String(query?.type || '').trim();
    if (type) qb.andWhere('q.type = :type', { type });
    const tag = String(query?.tag || '').trim();
    if (tag) qb.andWhere("q.payload->'tags' @> CAST(:tag AS jsonb)", { tag: JSON.stringify([tag]) });
    return qb;
  }

  private isPaged(query: Record<string, string>) {
    return query?.page != null || query?.pageSize != null;
  }

  private paging(query: Record<string, string>) {
    const page = Math.max(1, Math.floor(Number(query?.page) || 1));
    const requested = Math.floor(Number(query?.pageSize) || 20);
    const pageSize = Math.min(Math.max(requested, 1), 100);
    return { page, pageSize };
  }

  private applySort(qb: any, query: Record<string, string>) {
    const sort = String(query?.sort || 'newest');
    if (sort === 'oldest') return qb.orderBy('q.created_at', 'ASC');
    if (sort === 'updated') return qb.orderBy('q.updated_at', 'DESC');
    if (sort === 'text') return qb.orderBy('q.search_text', 'ASC').addOrderBy('q.created_at', 'DESC');
    return qb.orderBy('q.created_at', 'DESC');
  }

  private applySharedSort(qb: any, query: Record<string, string>) {
    const sort = String(query?.sort || 'newest');
    if (sort === 'oldest') return qb.orderBy('q.shared_at', 'ASC', 'NULLS LAST').addOrderBy('q.created_at', 'ASC');
    if (sort === 'updated') return qb.orderBy('q.updated_at', 'DESC');
    return qb.orderBy('q.shared_at', 'DESC', 'NULLS LAST').addOrderBy('q.created_at', 'DESC');
  }

  private async pagedResult(qb: any, query: Record<string, string>, mapper: (rows: Question[]) => any) {
    const { page, pageSize } = this.paging(query);
    const total = await qb.getCount();
    this.applySort(qb, query);
    const rows = await qb.skip((page - 1) * pageSize).take(pageSize).getMany();
    return {
      items: await mapper(rows),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
  }

  /**
   * Question-bank rows carrying the server's own answer about each question.
   *
   * `cmqClassification` is the registry's verdict — never the payload's, so a
   * stripped marker does not read as an ordinary question — `cmqReviewStatus` is
   * the registry's review state (reported only for a row whose signature
   * verifies) and `cmqProvenance` says whether the question is usable and, when
   * it is not, the reason the exam gate would give. The source documents the
   * evidence names are resolved for the whole page in one query, scoped to this
   * workspace, so a question restored from another workspace shows its real
   * state instead of a claim it can not prove.
   */
  private async listView(workspaceId: string, rows: Question[]) {
    if (!rows.length) return [];
    const registry = await readRegistry(this.dataSource.manager, workspaceId, rows.map((row) => row.id));
    const classifications = new Map<string, CmqClassification>(
      rows.map((row) => [row.id, effectiveClassification(registry.get(row.id), row.payload, workspaceId)])
    );
    return rows.map((row) => {
      const registryRow = registry.get(row.id);
      const classification = classifications.get(row.id) as CmqClassification;
      return {
        ...this.view(row, false),
        cmqClassification: classification,
        cmqReviewStatus: registryRow && verifyRegistrySignature(registryRow) ? registryRow.reviewStatus : null,
        cmqProvenance: cmqProvenanceStatus(row.payload, row.id, classification)
      };
    });
  }

  private async importedSourceIds(workspaceId: string | undefined, actor: string): Promise<Set<string>> {
    if (!workspaceId) return new Set();
    try {
      await this.access.requireMember(actor, workspaceId);
    } catch (error) {
      return new Set();
    }
    const rows = await this.questions
      .createQueryBuilder('q')
      .select('q.source_question_id', 'source')
      .where('q.workspace_id = :workspaceId', { workspaceId })
      .andWhere("q.status = 'active'")
      .andWhere('q.source_question_id IS NOT NULL')
      .getRawMany();
    return new Set(rows.map((row) => row.source));
  }

  /**
   * What this question is, according to the server's own registry.
   *
   * The payload is deliberately not the authority: `effectiveClassification`
   * believes a registry row only when its signature verifies, and falls back to
   * what the payload can justify — which is `cmq` or `legacy_unclassified`,
   * never `ordinary`. Reading it inside the caller's transaction keeps the
   * decision and the write on the same snapshot.
   */
  private async classificationOf(row: Question, manager?: EntityManager): Promise<CmqClassification> {
    const registry = await readRegistry(manager || this.dataSource.manager, row.workspaceId, [row.id]);
    return effectiveClassification(registry.get(row.id), row.payload, row.workspaceId);
  }

  /**
   * Records the classification of a question the server just wrote.
   *
   * Called from every path that creates a question row, so a question is never
   * left with no registry entry: `ordinary` for a question built through the
   * ordinary route, `cmq` for one that arrived from a CMQ source. Without a
   * usable signing key no row is written at all — an unsigned row would be a
   * claim, not a classification — and the question stays `legacy_unclassified`,
   * which refuses it at exam publish rather than silently trusting it.
   */
  private async registerClassification(
    row: Question,
    classification: CmqClassification,
    source: CmqClassificationSource,
    manager?: EntityManager
  ): Promise<void> {
    const payload: any = row.payload || {};
    const block = payload.cmq && typeof payload.cmq === 'object' && !Array.isArray(payload.cmq) ? payload.cmq : null;
    const evidence = block && block.sourceEvidence && typeof block.sourceEvidence === 'object' ? block.sourceEvidence : null;
    await registerQuestion(manager || this.dataSource.manager, {
      questionId: row.id,
      workspaceId: row.workspaceId,
      classification,
      classificationSource: source,
      reviewStatus: classification === 'cmq' ? 'needs_review' : classification === 'ordinary' ? 'approved' : 'unclassified',
      sourceDocumentId: evidence && evidence.documentId ? String(evidence.documentId) : null,
      sourceDocumentHash: evidence && evidence.fileHash ? String(evidence.fileHash) : null,
      contentFingerprint: questionContentFingerprint(payload)
    });
  }

  /**
   * The bank-publication CMQ boundary, in one place.
   *
   * Every route that makes a question visible outside its workspace — the
   * teacher publish, the moderation restore and the platform-admin share — runs
   * exactly this check. It asks the registry what the question is, so a CMQ row
   * whose `cmq` block was removed is still gated, and it uses the bank verdict,
   * which leaves an ordinary or unclassified row to the bank rules (an
   * unclassified row is refused at *exam* publish, not here).
   */
  private async assertBankPublishable(row: Question, manager?: EntityManager): Promise<void> {
    await assertBankPublishableWith(manager || this.dataSource.manager, {
      id: row.id,
      workspaceId: row.workspaceId,
      payload: row.payload
    });
  }

  /**
   * Validates one incoming question and returns the payload the server stores.
   *
   * `existing` is the payload already in the database (an edit), which makes the
   * provenance block immutable: the import's own record is carried over instead
   * of being replaced by whatever the client sent. On a fresh write the block is
   * sanitized from the request and stamped with a server timestamp.
   */
  private async validate(input: any, actor?: string | null, existing?: any, stamp: CmqStampOptions = {}) {
    // Canonicalize against the shared taxonomy first, registering a legacy value
    // so an old question can always be saved again without losing its category.
    const canonical = await this.taxonomy.canonicalizePayload(Object.assign({}, input || {}), actor || null);
    const draft = shared.schema.normalizeQuestionDraft(canonical);
    const problems = shared.schema.validateQuestionDraft(draft);
    if (problems.length) throw errors.validation(problems[0], problems);
    if (input && input.id) draft.clientId = String(input.id).slice(0, 64);
    const media = this.mediaAssets(input);
    if (media.assets.length) draft.assets = media.assets;
    // Provenance/confidence the CMQ package carried. A question without any
    // keeps no block at all — nothing is invented, and a legacy package keeps
    // importing exactly as before.
    // Only a real rewrite of the answer by an authenticated teacher may promote
    // the answer state to `teacher_confirmed`; the server decides that by
    // comparing the stored answer with the submitted one and by naming the
    // reviewer from the session, never by trusting the client's claim.
    // The reviewer comes from the route, never from the body: only the
    // owner-teacher edit passes `confirmedBy`, so no other path can claim one.
    const reviewer = stamp.confirmedBy || null;
    const answerRewritten = existing
      ? answerChanged(shared.schema.normalizeQuestionDraft(existing), draft)
      : false;
    const cmq = existing
      ? mergeCmqProvenance(existing.cmq, (input || {}).cmq, {
          answerChanged: answerRewritten,
          confirmedBy: reviewer,
          questionRowId: stamp.questionRowId || null
        })
      : sanitizeCmqProvenance((input || {}).cmq, stamp);
    if (cmq) draft.cmq = cmq;
    // Grounding is computed here from the document the server itself extracted,
    // and only the import path supplies one. Whatever verdict the browser showed
    // the teacher is never what the bank relies on: the server's own check
    // decides, and the evidence it produces names the uploaded file's hash.
    const computed = buildContentEvidence(draft, cmq, stamp.source || null, stamp.claimedHash || null);
    // An edit opens no document at all, so it has no new verdict to record: the
    // stored record is carried forward as history — the document, the file hash,
    // the excerpts and the verdict that file settled — and only the content
    // fingerprint moves with the content, dropping the approval when it changes.
    const preserved = preserveSourceEvidence(
      existing && existing.cmq && existing.cmq.sourceEvidence,
      computed
    );
    // A stored approval belongs to one exact content, so it is carried onto the
    // new evidence only while the content fingerprint is unchanged: an edit that
    // rewrites the text, an option, the answer, the points or the explanation
    // drops it and the question must be approved again. The previous approval is
    // never rewritten — the audit log keeps that decision.
    // Approval is a fact about a complete question, not about a source document:
    // the teacher reviewed it and every mandatory field is present.
    const complete = shared.cmq.missingMandatoryFields(draft).length === 0;
    const carried = carryContentApproval(
      existing && existing.cmq && existing.cmq.sourceEvidence,
      preserved,
      complete,
      stamp.questionRowId || null
    );
    // A new approval is recorded only when this operation is the teacher's
    // explicit approval and the question is complete, so a request can never
    // approve a question with a mandatory field missing. An existing approval
    // for the same content is kept as it is.
    const approver = stamp.approveContentBy || null;
    const shouldApprove = !!approver && !carried.approval && complete;
    // The approval is signed over this question's own row, so only a stored row
    // can carry one: without a row id or a usable signing key nothing is
    // recorded, and the caller reports that instead of claiming a review landed.
    const content: any = shouldApprove
      ? withContentApproval(carried, approver as string, new Date(), stamp.questionRowId || null)
      : carried;
    const contentApprovalRecorded = shouldApprove && !!content.approval;
    // The teacher's decision is recorded beside the approval, so the bank can
    // show «تأییدشده» and a rejection survives an edit that keeps the content.
    if (contentApprovalRecorded) {
      content.review = { status: 'approved', by: approver, at: content.approval.at };
    }
    if (cmq) draft.cmq = Object.assign({}, cmq, { sourceEvidence: content });
    Object.assign(draft, shared.taxonomy.classification(draft));
    // A confirmation this edit just established is audited by the caller. The
    // moment is unique to one confirmation, so comparing it tells a new review
    // from an edit that merely carried the stored record along.
    const previousConfirmation = existing && existing.cmq && existing.cmq.confirmation ? existing.cmq.confirmation.at : null;
    const answerConfirmed = !!(cmq && cmq.confirmation && cmq.confirmation.at !== previousConfirmation);
    // An authenticated teacher rewrote the answer, but no confirmation was
    // recorded: the server has no usable signing key, so it refused to issue an
    // unprovable one. The caller reports it instead of implying a review landed.
    const confirmationUnavailable = !!(answerRewritten && reviewer && cmq && cmq.provenance !== 'teacher_confirmed');
    return {
      draft,
      warnings: media.warnings,
      searchText: shared.taxonomy.searchText(draft),
      answerConfirmed,
      confirmationUnavailable,
      content,
      contentApprovalRecorded
    };
  }

  /**
   * Inline question images carried by a CMQ package or added by the teacher.
   * The offline app keeps the same bounded set (8 files, 280 KB of data URL
   * each, 1.6 MB in total) so an image travels with its question. Anything the
   * server cannot store is reported in
   * `warnings` — an image is never dropped silently — and bytes whose signature
   * contradicts the declared type are rejected outright.
   */
  private mediaAssets(input: any) {
    const all = Array.isArray(input && input.assets) ? input.assets : [];
    const warnings: Array<{ code: string; path: string; message: string }> = [];
    if (all.length > 8) {
      warnings.push({ code: 'ASSET_LIMIT', path: '', message: 'حداکثر ۸ تصویر برای هر سؤال منتقل می‌شود.' });
    }
    const out: Array<{ path: string; mime: string; size: number; dataUrl: string; alt: string }> = [];
    let total = 0;
    for (const row of all.slice(0, 8)) {
      if (!row || typeof row !== 'object') continue;
      const path = String(row.path || '').slice(0, 180);
      const label = path || 'بدون نام';
      const mime = String(row.mime || '');
      if (!/^image\/(png|jpeg|gif|webp)$/.test(mime)) {
        warnings.push({ code: 'ASSET_UNSUPPORTED', path, message: `تصویر «${label}» فرمت پشتیبانی‌شده‌ای ندارد و منتقل نشد.` });
        continue;
      }
      const dataUrl = typeof row.dataUrl === 'string' ? row.dataUrl : '';
      const match = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
      if (!match) {
        warnings.push({ code: 'ASSET_INVALID', path, message: `داده تصویر «${label}» معتبر نیست و منتقل نشد.` });
        continue;
      }
      if (`image/${match[1]}` !== mime) {
        throw errors.validation(`فرمت اعلام‌شده تصویر «${label}» با محتوای آن هم‌خوان نیست.`);
      }
      if (!this.imageSignatureMatches(mime, match[2])) {
        throw errors.validation(`محتوای فایل تصویر «${label}» با فرمت اعلام‌شده هم‌خوان نیست.`);
      }
      if (dataUrl.length > 280 * 1024 || total + dataUrl.length > 1.6 * 1024 * 1024) {
        warnings.push({ code: 'ASSET_TOO_LARGE', path, message: `تصویر «${label}» از سقف حجم مجاز بزرگ‌تر است و منتقل نشد.` });
        continue;
      }
      total += dataUrl.length;
      // The teacher's own alternative text travels with the picture, so a screen
      // reader (and a student who cannot see the diagram) reads what the image
      // is for. It is plain text, bounded, and never markup.
      const alt = String(row.alt == null ? '' : row.alt).replace(/\s+/g, ' ').trim().slice(0, 200);
      out.push({
        path,
        mime,
        size: Number(row.size) || 0,
        dataUrl,
        alt
      });
    }
    return { assets: out, warnings };
  }

  /** Rejects a data URL whose leading bytes are not a real image of that type. */
  private imageSignatureMatches(mime: string, base64: string): boolean {
    const header = Buffer.from(base64.slice(0, 32), 'base64');
    if (mime === 'image/png') {
      return header.length >= 8 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a;
    }
    if (mime === 'image/jpeg') {
      return header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
    }
    if (mime === 'image/gif') {
      return header.length >= 6 && header.subarray(0, 6).toString('latin1').startsWith('GIF8');
    }
    if (mime === 'image/webp') {
      return header.length >= 12 && header.subarray(0, 4).toString('latin1') === 'RIFF' && header.subarray(8, 12).toString('latin1') === 'WEBP';
    }
    return false;
  }

  private view(row: Question, includeAssets = true) {
    const payload = (row.payload || {}) as any;
    const assetCount = Array.isArray(payload.assets) ? payload.assets.length : 0;
    // The row owns identity/ownership/workflow; a restored payload may carry
    // stale copies of those keys, so the authoritative values come last.
    const out: any = {
      ...payload,
      assetCount,
      id: row.id,
      workspaceId: row.workspaceId,
      status: row.status,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      points: Number(payload.points) > 0 ? Number(payload.points) : 1,
      visibility: row.visibility || 'private',
      publishStatus: row.publishStatus || 'private',
      sharedAt: row.sharedAt,
      reportCount: row.reportCount || 0,
      sourceQuestionId: row.sourceQuestionId,
      bankVersion: row.bankVersion || 1,
      /** active | duplicate — a duplicate is hidden from the shared bank. */
      publicationState: row.publicationState || 'active',
      canonicalQuestionId: row.canonicalQuestionId || null
    };
    if (!includeAssets) delete out.assets;
    // A block written before confirmations were verified may still claim a
    // teacher confirmation it can not prove, and a row copied from another one
    // carries a signature bound to that other row. Reading it back through the
    // restore rule — verified against *this* row's id — keeps the API honest
    // without rewriting stored history: an unprovable confirmation falls back to
    // `unknown` while the claim stays readable in `sourceProvenance`.
    if (payload.cmq) {
      const cmq = verifyRestoredCmqProvenance(payload.cmq, row.id);
      if (cmq) out.cmq = cmq;
      else delete out.cmq;
    }
    return out;
  }

  /**
   * A shared question as another workspace may see it: the academic content and
   * the answer key, but never the owning workspace id, the author id or any
   * moderation note.
   */
  private sharedView(row: Question, imported: boolean, includeAssets = false) {
    const payload = (row.payload || {}) as any;
    return {
      id: row.id,
      type: row.type,
      text: payload.text || '',
      subject: payload.subject || '',
      grade: payload.grade || '',
      branch: payload.branch || '',
      field: payload.field || '',
      chapter: payload.chapter || '',
      // Lesson numbers are academic content a shared reader needs; they stay
      // separate from the chapter name.
      lesson: Number.isInteger(payload.lesson) ? payload.lesson : null,
      lessonTo: Number.isInteger(payload.lessonTo) ? payload.lessonTo : null,
      topic: payload.topic || '',
      skill: payload.skill || '',
      difficulty: payload.difficulty || '',
      tags: Array.isArray(payload.tags) ? payload.tags : [],
      points: Number(payload.points) > 0 ? Number(payload.points) : 1,
      options: payload.options || [],
      correct: payload.correct,
      correctIndexes: payload.correctIndexes || [],
      // A grouped true/false question keeps its statements as the question's
      // content: dropping them would hand the shared bank (and the reports
      // queue) a question with no statements to answer. This is the same shape
      // the row stores, exactly as `correctIndexes` already is here; the
      // projection adds no key the payload does not already carry.
      statements: Array.isArray(payload.statements) ? payload.statements : [],
      pairs: payload.pairs || [],
      shuffleRight: payload.shuffleRight === true,
      numericAnswer: payload.numericAnswer,
      tolerance: payload.tolerance,
      caseSensitive: payload.caseSensitive,
      accepted: payload.accepted,
      acceptedAnswers: payload.acceptedAnswers || [],
      explanation: payload.explanation || '',
      mediaUrl: payload.mediaUrl || '',
      // Formula sources are part of the academic content a shared bank reader
      // needs; they are typeset by the bundled offline renderer.
      formulas: Array.isArray(payload.formulas) ? payload.formulas : [],
      ...(includeAssets ? { assets: payload.assets || [] } : {}),
      sharedAt: row.sharedAt,
      reportCount: row.reportCount || 0,
      imported
    };
  }
}
