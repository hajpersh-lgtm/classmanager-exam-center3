import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import crypto from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { errors } from '../../common/errors';
import { pageResult, parsePagination } from '../../common/pagination';
import { isUuid } from '../../common/uuid';
import { PdfExtractionService } from './pdf-extraction.service';
import {
  cleanText,
  defaultLicenseRights,
  isOneOf,
  LICENSE_STATUSES,
  LicenseRights,
  licenseAllowsGeneration,
  licenseAllowsInternalUse,
  licenseNeedsHumanReview,
  licenseRightsFromRow,
  MAX_PDF_BYTES,
  SOURCE_SEND_LEASE_MS,
  SOURCE_STATUSES,
  studioError,
  studioErrors
} from './content-studio.constants';

export interface GenerationProviderContext {
  provider: string;
  providerKind: string;
}

export interface RequestSourceSpec {
  sourceId: string;
  pageFrom: number | null;
  pageTo: number | null;
}

export interface GenerationPage {
  sourceId: string;
  sourceTitle: string;
  pageNumber: number;
  text: string;
  isScanned: boolean;
}

export interface GenerationSourceBundle {
  source: any;
  pageFrom: number | null;
  pageTo: number | null;
  pages: GenerationPage[];
}

export interface SourceRevisions {
  permissionRevision: number;
  contentRevision: number;
}

export interface Meta {
  ip?: string;
}

const SOURCE_SELECT_COLUMNS = `id, title, grade, subject, school_year, book_version, publisher, license_status,
  external_provider_allowed, allow_internal_use, allow_derivative_creation,
  allow_external_ai_processing, allow_public_distribution, permission_revision, content_revision,
  description, tags, active, status, previous_version_id, file_name, file_size,
  file_sha256, page_count, extracted_pages, extraction_error, processed_at,
  created_by, created_at, updated_at`;

/** Normalizes TypeORM/pg results: UPDATE ... RETURNING comes back as [rows, count]. */
function rowsOf(result: any): any[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') return result[0];
  return result;
}

function sourceView(row: any) {
  if (!row) return null;
  const rights = licenseRightsFromRow(row);
  return {
    id: row.id,
    title: row.title,
    grade: row.grade,
    subject: row.subject,
    schoolYear: row.school_year,
    bookVersion: row.book_version,
    publisher: row.publisher,
    licenseStatus: row.license_status,
    rights,
    allowInternalUse: rights.allowInternalUse,
    allowDerivativeCreation: rights.allowDerivativeCreation,
    allowExternalAiProcessing: rights.allowExternalAiProcessing,
    allowPublicDistribution: rights.allowPublicDistribution,
    licenseNeedsReview: licenseNeedsHumanReview(row.license_status, rights),
    permissionRevision: Number(row.permission_revision || 1),
    contentRevision: Number(row.content_revision || 1),
    // Legacy name kept as an alias of the effective independent right.
    externalProviderAllowed: rights.allowExternalAiProcessing,
    description: row.description,
    tags: Array.isArray(row.tags) ? row.tags : [],
    active: row.active === true,
    status: row.status,
    previousVersionId: row.previous_version_id,
    fileName: row.file_name,
    fileSize: Number(row.file_size || 0),
    fileSha256: row.file_sha256,
    pageCount: Number(row.page_count || 0),
    extractedPages: Number(row.extracted_pages || 0),
    extractionError: row.extraction_error || '',
    processedAt: row.processed_at ? new Date(row.processed_at).toISOString() : null,
    createdBy: row.created_by,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

/**
 * Educational source library.
 *
 * The uploaded PDF is stored privately in `educational_source_files` as bytes;
 * there is no public URL and no filesystem path derived from the file name, so
 * path traversal and unauthenticated access are structurally impossible. The
 * heavy extraction runs after the response through PdfExtractionService.
 */
@Injectable()
export class ContentStudioSourcesService {
  private readonly logger = new Logger('ContentStudioSources');

  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly pdf: PdfExtractionService
  ) {}

  async list(query: Record<string, string>) {
    const qb: string[] = [];
    const args: any[] = [];
    const add = (clause: string, value: any) => {
      args.push(value);
      qb.push(clause.replace('?', `$${args.length}`));
    };
    const search = cleanText(query?.q, 200);
    if (search) {
      args.push(`%${search}%`);
      const p = `$${args.length}`;
      qb.push(`(title ILIKE ${p} OR publisher ILIKE ${p} OR description ILIKE ${p})`);
    }
    const grade = cleanText(query?.grade, 60);
    if (grade) add('grade = ?', grade);
    const subject = cleanText(query?.subject, 120);
    if (subject) add('subject = ?', subject);
    const status = cleanText(query?.status, 20);
    if (isOneOf(SOURCE_STATUSES, status)) add('status = ?', status);
    const license = cleanText(query?.licenseStatus, 30);
    if (isOneOf(LICENSE_STATUSES, license)) add('license_status = ?', license);
    const active = cleanText(query?.active, 10);
    if (active === 'true') qb.push('active = true');
    if (active === 'false') qb.push('active = false');
    const where = qb.length ? `WHERE ${qb.join(' AND ')}` : '';
    const parsed = parsePagination(query, {
      sortable: { createdAt: 'created_at', title: 'title', updatedAt: 'updated_at' },
      defaultSort: 'createdAt',
      defaultOrder: 'DESC'
    });
    const totalRows: any[] = await this.dataSource.query(`SELECT count(*)::int AS n FROM educational_sources ${where}`, args);
    const total = Number(totalRows[0]?.n || 0);
    const rows: any[] = await this.dataSource.query(
      `SELECT ${SOURCE_SELECT_COLUMNS}
         FROM educational_sources ${where}
         ORDER BY created_at DESC
         LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
      [...args, parsed.take, parsed.skip]
    );
    return Object.assign(pageResult(rows.map(sourceView), total, parsed), {
      options: { statuses: SOURCE_STATUSES, licenses: LICENSE_STATUSES }
    });
  }

  async get(id: string) {
    const row = await this.findSource(id);
    return sourceView(row);
  }

  private async findSource(id: string): Promise<any> {
    if (!isUuid(id)) throw errors.notFound('منبع آموزشی پیدا نشد.');
    const rows: any[] = await this.dataSource.query(
      `SELECT ${SOURCE_SELECT_COLUMNS} FROM educational_sources WHERE id = $1`,
      [id]
    );
    if (!rows.length) throw errors.notFound('منبع آموزشی پیدا نشد.');
    return rows[0];
  }

  private parseUpload(body: any): { buffer: Buffer; fileName: string; mime: string } {
    const fileBase64 = String(body?.fileBase64 || '').trim();
    if (!fileBase64) throw errors.validation('فایل PDF کتاب ارسال نشده است.');
    const match = /^data:([^;]+);base64,(.*)$/i.exec(fileBase64);
    const rawBase64 = match ? match[2] : fileBase64;
    if (!/^[A-Za-z0-9+/=\s]+$/.test(rawBase64)) throw errors.validation('دادهٔ فایل PDF معتبر نیست.');
    const buffer = Buffer.from(rawBase64, 'base64');
    if (!buffer.length) throw errors.validation('فایل PDF خالی است.');
    if (buffer.length > MAX_PDF_BYTES) throw errors.validation('حجم فایل PDF بیش از حد مجاز (۲۰ مگابایت) است.');
    try {
      this.pdf.inspectUpload(buffer);
    } catch (error) {
      const code = error instanceof Error ? error.message : 'PDF_INVALID';
      if (code === 'PDF_UNSAFE_CONTENT') {
        throw errors.validation('این فایل حاوی محتوای فعال یا اجرایی است و برای پردازش پذیرفته نمی‌شود.');
      }
      throw errors.validation('فایل انتخاب‌شده یک PDF معتبر نیست یا ساختار آن خراب است.');
    }
    const fileName = cleanText(body?.fileName || 'book.pdf', 255).replace(/[\\/]/g, '_') || 'book.pdf';
    return { buffer, fileName, mime: 'application/pdf' };
  }

  /**
   * Resolves the four independent rights. When a source's license status
   * changes, rights are reset to the conservative defaults of the new status
   * unless the caller explicitly provides them; otherwise existing rights are
   * preserved. Blocking statuses always clear every right.
   */
  private resolveRights(body: any, existing: any | undefined, licenseStatus: string): LicenseRights {
    const defaults = defaultLicenseRights(licenseStatus);
    const statusChanged = !!existing && licenseStatus !== existing.license_status;
    const spec: Array<[keyof LicenseRights, string]> = [
      ['allowInternalUse', 'allow_internal_use'],
      ['allowDerivativeCreation', 'allow_derivative_creation'],
      ['allowExternalAiProcessing', 'allow_external_ai_processing'],
      ['allowPublicDistribution', 'allow_public_distribution']
    ];
    const rights = {} as LicenseRights;
    for (const [key, column] of spec) {
      if (body && body[key] !== undefined) {
        if (typeof body[key] !== 'boolean') {
          throw errors.validation('مقدار مجوزهای منبع باید true یا false باشد.');
        }
        rights[key] = body[key] === true;
      } else if (existing && !statusChanged) {
        rights[key] = existing[column] === true;
      } else {
        rights[key] = defaults[key];
      }
    }
    if (licenseStatus === 'needs_review' || licenseStatus === 'prohibited') {
      rights.allowInternalUse = false;
      rights.allowDerivativeCreation = false;
      rights.allowExternalAiProcessing = false;
      rights.allowPublicDistribution = false;
    }
    return rights;
  }

  private metadata(body: any, existing?: any) {
    const title = cleanText(body?.title !== undefined ? body.title : existing?.title, 200);
    if (title.length < 2) throw errors.validation('عنوان کتاب را وارد کنید.');
    const license = cleanText(
      body?.licenseStatus !== undefined ? body.licenseStatus : existing?.license_status,
      30
    );
    const licenseStatus = isOneOf(LICENSE_STATUSES, license) ? license : 'needs_review';
    if (body?.licenseStatus !== undefined && !isOneOf(LICENSE_STATUSES, license)) {
      throw errors.validation('وضعیت مجوز منبع معتبر نیست.');
    }
    const rights = this.resolveRights(body, existing, licenseStatus);
    const tagsInput = body?.tags !== undefined ? body.tags : existing?.tags;
    const tags = Array.isArray(tagsInput)
      ? Array.from(new Set(tagsInput.map((tag: any) => cleanText(tag, 40)).filter(Boolean))).slice(0, 30)
      : [];
    return {
      title,
      grade: cleanText(body?.grade !== undefined ? body.grade : existing?.grade, 60),
      subject: cleanText(body?.subject !== undefined ? body.subject : existing?.subject, 120),
      schoolYear: cleanText(body?.schoolYear !== undefined ? body.schoolYear : existing?.school_year, 40),
      bookVersion: cleanText(body?.bookVersion !== undefined ? body.bookVersion : existing?.book_version, 60),
      publisher: cleanText(body?.publisher !== undefined ? body.publisher : existing?.publisher, 200),
      licenseStatus,
      rights,
      // Legacy column kept in sync for historical readers only.
      externalProviderAllowed: rights.allowExternalAiProcessing,
      description: cleanText(body?.description !== undefined ? body.description : existing?.description, 4000),
      tags,
      active: body?.active === undefined ? (existing ? existing.active === true : true) : body.active === true
    };
  }

  private async insertSourceRowInTx(
    tx: any,
    input: {
      fields: ReturnType<ContentStudioSourcesService['metadata']>;
      fileName: string;
      buffer: Buffer;
      mime: string;
      sha256: string;
      actor: string;
      previousVersionId?: string | null;
    }
  ): Promise<string> {
    const { fields, fileName, buffer, mime, sha256, actor, previousVersionId = null } = input;
    const rows: any[] = await tx.query(
      `INSERT INTO educational_sources
         (title, grade, subject, school_year, book_version, publisher, license_status,
          external_provider_allowed, allow_internal_use, allow_derivative_creation,
          allow_external_ai_processing, allow_public_distribution, permission_revision,
          description, tags, active, status, previous_version_id, file_name, file_size, file_sha256, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14::jsonb, $15, 'processing', $16, $17, $18, $19, $20)
       RETURNING id`,
      [
        fields.title,
        fields.grade,
        fields.subject,
        fields.schoolYear,
        fields.bookVersion,
        fields.publisher,
        fields.licenseStatus,
        fields.externalProviderAllowed,
        fields.rights.allowInternalUse,
        fields.rights.allowDerivativeCreation,
        fields.rights.allowExternalAiProcessing,
        fields.rights.allowPublicDistribution,
        fields.description,
        JSON.stringify(fields.tags),
        fields.active,
        previousVersionId,
        fileName,
        buffer.length,
        sha256,
        actor
      ]
    );
    const id = String(rows[0].id);
    await tx.query(
      `INSERT INTO educational_source_files (source_id, mime, data, size) VALUES ($1, $2, $3, $4)`,
      [id, mime, buffer, buffer.length]
    );
    return id;
  }

  async upload(actor: string, body: any, meta: Meta = {}) {
    const fields = this.metadata(body);
    const { buffer, fileName, mime } = this.parseUpload(body);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const id = await this.dataSource.transaction((tx) =>
      this.insertSourceRowInTx(tx, { fields, fileName, buffer, mime, sha256, actor })
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.source.uploaded',
      entity: 'educational_source',
      entityId: id,
      metadata: {
        title: fields.title,
        fileName,
        size: buffer.length,
        licenseStatus: fields.licenseStatus,
        rights: fields.rights
      },
      ip: meta.ip
    });
    this.pdf.schedule(id, buffer);
    return sourceView(await this.findSource(id));
  }

  async update(actor: string, id: string, body: any, meta: Meta = {}) {
    if (!isUuid(id)) throw errors.notFound('منبع آموزشی پیدا نشد.');
    const result = await this.dataSource.transaction(async (tx) => {
      const rows: any[] = await tx.query(`SELECT * FROM educational_sources WHERE id = $1 FOR UPDATE`, [id]);
      if (!rows.length) throw errors.notFound('منبع آموزشی پیدا نشد.');
      const existing = rows[0];
      await this.releaseExpiredSendLeasesInTx(tx, id, actor, meta.ip);
      await this.assertNoActiveSendLeaseInTx(tx, id);
      const fields = this.metadata(body, existing);
      const permissionChanged =
        fields.licenseStatus !== existing.license_status ||
        fields.rights.allowInternalUse !== (existing.allow_internal_use === true) ||
        fields.rights.allowDerivativeCreation !== (existing.allow_derivative_creation === true) ||
        fields.rights.allowExternalAiProcessing !== (existing.allow_external_ai_processing === true) ||
        fields.rights.allowPublicDistribution !== (existing.allow_public_distribution === true) ||
        fields.active !== (existing.active === true);
      const revision = Number(existing.permission_revision || 1) + (permissionChanged ? 1 : 0);
      await tx.query(
        `UPDATE educational_sources
            SET title = $2, grade = $3, subject = $4, school_year = $5, book_version = $6,
                publisher = $7, license_status = $8, external_provider_allowed = $9,
                allow_internal_use = $10, allow_derivative_creation = $11,
                allow_external_ai_processing = $12, allow_public_distribution = $13,
                permission_revision = $14, description = $15, tags = $16::jsonb,
                active = $17, updated_at = now()
          WHERE id = $1`,
        [
          id,
          fields.title,
          fields.grade,
          fields.subject,
          fields.schoolYear,
          fields.bookVersion,
          fields.publisher,
          fields.licenseStatus,
          fields.externalProviderAllowed,
          fields.rights.allowInternalUse,
          fields.rights.allowDerivativeCreation,
          fields.rights.allowExternalAiProcessing,
          fields.rights.allowPublicDistribution,
          revision,
          fields.description,
          JSON.stringify(fields.tags),
          fields.active
        ]
      );
      await this.audit.record(
        {
          actorUserId: actor,
          action: 'content_studio.source.updated',
          entity: 'educational_source',
          entityId: id,
          metadata: {
            licenseStatus: fields.licenseStatus,
            rights: fields.rights,
            active: fields.active,
            permissionChanged,
            permissionRevision: revision
          },
          ip: meta.ip
        },
        tx
      );
      return { permissionChanged, revision };
    });
    return sourceView(await this.findSource(id));
  }

  async archive(actor: string, id: string, meta: Meta = {}) {
    if (!isUuid(id)) throw errors.notFound('منبع آموزشی پیدا نشد.');
    await this.dataSource.transaction(async (tx) => {
      const rows: any[] = await tx.query(`SELECT * FROM educational_sources WHERE id = $1 FOR UPDATE`, [id]);
      if (!rows.length) throw errors.notFound('منبع آموزشی پیدا نشد.');
      const existing = rows[0];
      if (existing.status === 'archived') return;
      await this.releaseExpiredSendLeasesInTx(tx, id, actor, meta.ip);
      await this.assertNoActiveSendLeaseInTx(tx, id);
      const pendingRows: any[] = await tx.query(
        `SELECT count(*)::int AS n FROM ai_content_questions
          WHERE source_id = $1 AND status NOT IN ('rejected', 'archived', 'transferred')`,
        [id]
      );
      const pending = Number(pendingRows[0]?.n || 0);
      if (pending > 0) {
        throw errors.conflict(
          `این منبع ${pending} سؤال وابسته دارد که هنوز بررسی یا آرشیو نشده‌اند؛ ابتدا وضعیت آن‌ها را تعیین کنید.`,
          { pendingQuestions: pending }
        );
      }
      const runningRows: any[] = await tx.query(
        `SELECT count(DISTINCT r.id)::int AS n
           FROM ai_content_requests r
           LEFT JOIN ai_content_request_sources rs ON rs.request_id = r.id
          WHERE (r.source_id = $1 OR rs.source_id = $1)
            AND r.status IN ('pending', 'running')`,
        [id]
      );
      if (Number(runningRows[0]?.n || 0) > 0) {
        throw errors.conflict('برای این منبع درخواست تولید در حال اجراست؛ پس از پایان آن آرشیو کنید.');
      }
      await tx.query(
        `UPDATE educational_sources
            SET status = 'archived', active = false,
                permission_revision = permission_revision + 1, updated_at = now()
          WHERE id = $1`,
        [id]
      );
      await this.audit.record(
        {
          actorUserId: actor,
          action: 'content_studio.source.archived',
          entity: 'educational_source',
          entityId: id,
          ip: meta.ip
        },
        tx
      );
    });
    return sourceView(await this.findSource(id));
  }

  /**
   * Creates a new version row and keeps the previous version as inactive history.
   *
   * Everything commits in one transaction under a FOR UPDATE lock on the
   * previous version (the same source-first lock order used by update,
   * archive, updatePage, reprocess and the PDF worker). The new row copies
   * metadata and all four independent rights from the locked row, an active
   * send lease stops the operation with 409, and any failure rolls back the
   * new row, stored file, previous-version change, revisions and audit rows
   * together. PDF extraction is scheduled only after the commit succeeds.
   */
  async replaceVersion(actor: string, id: string, body: any, meta: Meta = {}) {
    if (!isUuid(id)) throw errors.notFound('منبع آموزشی پیدا نشد.');
    const { buffer, fileName, mime } = this.parseUpload(body);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const createdId = await this.dataSource.transaction(async (tx) => {
      const rows: any[] = await tx.query(`SELECT * FROM educational_sources WHERE id = $1 FOR UPDATE`, [id]);
      if (!rows.length) throw errors.notFound('منبع آموزشی پیدا نشد.');
      const existing = rows[0];
      await this.releaseExpiredSendLeasesInTx(tx, id, actor, meta.ip);
      await this.assertNoActiveSendLeaseInTx(tx, id);
      const metadataBody = Object.assign({}, body, {
        active: body?.active === undefined ? true : body.active === true
      });
      const fields = this.metadata(metadataBody, existing);
      const nextId = await this.insertSourceRowInTx(tx, {
        fields,
        fileName,
        buffer,
        mime,
        sha256,
        actor,
        previousVersionId: id
      });
      await tx.query(
        `UPDATE educational_sources
            SET active = false,
                permission_revision = permission_revision + 1,
                content_revision = content_revision + 1,
                updated_at = now()
          WHERE id = $1`,
        [id]
      );
      await this.audit.record(
        {
          actorUserId: actor,
          action: 'content_studio.source.uploaded',
          entity: 'educational_source',
          entityId: nextId,
          metadata: {
            title: fields.title,
            fileName,
            size: buffer.length,
            licenseStatus: fields.licenseStatus,
            rights: fields.rights
          },
          ip: meta.ip
        },
        tx
      );
      await this.audit.record(
        {
          actorUserId: actor,
          action: 'content_studio.source.version_replaced',
          entity: 'educational_source',
          entityId: nextId,
          metadata: { previousVersionId: id },
          ip: meta.ip
        },
        tx
      );
      return nextId;
    });
    this.pdf.schedule(createdId, buffer);
    return sourceView(await this.findSource(createdId));
  }

  async reprocess(actor: string, id: string, meta: Meta = {}) {
    if (!isUuid(id)) throw errors.notFound('منبع آموزشی پیدا نشد.');
    const buffer = await this.dataSource.transaction(async (tx) => {
      const rows: any[] = await tx.query(`SELECT * FROM educational_sources WHERE id = $1 FOR UPDATE`, [id]);
      if (!rows.length) throw errors.notFound('منبع آموزشی پیدا نشد.');
      await this.releaseExpiredSendLeasesInTx(tx, id, actor, meta.ip);
      await this.assertNoActiveSendLeaseInTx(tx, id);
      const fileRows: any[] = await tx.query(
        `SELECT data FROM educational_source_files WHERE source_id = $1`,
        [id]
      );
      if (!fileRows.length) throw errors.notFound('فایل این منبع پیدا نشد.');
      await tx.query(
        `UPDATE educational_sources
            SET status = 'processing', extraction_error = '',
                content_revision = content_revision + 1, updated_at = now()
          WHERE id = $1`,
        [id]
      );
      await this.audit.record(
        {
          actorUserId: actor,
          action: 'content_studio.source.reprocessed',
          entity: 'educational_source',
          entityId: id,
          metadata: { contentChanged: true },
          ip: meta.ip
        },
        tx
      );
      return Buffer.isBuffer(fileRows[0].data) ? fileRows[0].data : Buffer.from(fileRows[0].data);
    });
    this.pdf.schedule(id, buffer);
    return sourceView(await this.findSource(id));
  }

  async pages(id: string, query: Record<string, string>) {
    const source = await this.findSource(id);
    if (!licenseAllowsInternalUse(source.license_status, licenseRightsFromRow(source))) {
      throw studioErrors.sourceInternalUseBlocked({
        id: source.id,
        title: source.title,
        licenseStatus: String(source.license_status || '')
      });
    }
    const parsed = parsePagination(query, {
      sortable: { pageNumber: 'page_number' },
      defaultSort: 'pageNumber',
      defaultOrder: 'ASC'
    });
    const totalRows: any[] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM educational_source_pages WHERE source_id = $1`,
      [id]
    );
    const total = Number(totalRows[0]?.n || 0);
    const rows: any[] = await this.dataSource.query(
      `SELECT id, page_number, text, is_scanned, chapter_title, section_title
         FROM educational_source_pages WHERE source_id = $1
         ORDER BY page_number ASC LIMIT $2 OFFSET $3`,
      [id, parsed.take, parsed.skip]
    );
    return pageResult(
      rows.map((row) => ({
        id: row.id,
        pageNumber: Number(row.page_number),
        text: row.text || '',
        isScanned: row.is_scanned === true,
        chapterTitle: row.chapter_title || '',
        sectionTitle: row.section_title || ''
      })),
      total,
      parsed
    );
  }

  /**
   * Edits extracted page content. Runs in one transaction under a row lock on
   * the source, checks the send lease (409 while a provider call is in flight)
   * and bumps the independent `content_revision` only when the content or its
   * extracted evidence actually changes.
   */
  async updatePage(actor: string, id: string, pageId: string, body: any, meta: Meta = {}) {
    if (!isUuid(id) || !isUuid(pageId)) throw errors.notFound('صفحهٔ منبع پیدا نشد.');
    return this.dataSource.transaction(async (tx) => {
      const sourceRows: any[] = await tx.query(
        `SELECT * FROM educational_sources WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (!sourceRows.length) throw errors.notFound('منبع آموزشی پیدا نشد.');
      await this.releaseExpiredSendLeasesInTx(tx, id, actor, meta.ip);
      await this.assertNoActiveSendLeaseInTx(tx, id);
      const pageRows: any[] = await tx.query(
        `SELECT id, text, chapter_title, section_title, is_scanned
           FROM educational_source_pages
          WHERE id = $1 AND source_id = $2
          FOR UPDATE`,
        [pageId, id]
      );
      if (!pageRows.length) throw errors.notFound('صفحهٔ منبع پیدا نشد.');
      const existing = pageRows[0];
      const text = body?.text !== undefined ? String(body.text).slice(0, 200_000) : undefined;
      const chapterTitle = body?.chapterTitle !== undefined ? cleanText(body.chapterTitle, 200) : undefined;
      const sectionTitle = body?.sectionTitle !== undefined ? cleanText(body.sectionTitle, 200) : undefined;
      const isScanned = body?.isScanned !== undefined ? body.isScanned === true : undefined;
      const nextText = text ?? existing.text ?? '';
      const nextChapter = chapterTitle ?? existing.chapter_title ?? '';
      const nextSection = sectionTitle ?? existing.section_title ?? '';
      const nextScanned = isScanned ?? existing.is_scanned === true;
      const contentChanged =
        nextText !== String(existing.text ?? '') ||
        nextChapter !== String(existing.chapter_title ?? '') ||
        nextSection !== String(existing.section_title ?? '') ||
        nextScanned !== (existing.is_scanned === true);
      await tx.query(
        `UPDATE educational_source_pages
            SET text = $3, chapter_title = $4, section_title = $5, is_scanned = $6
          WHERE id = $1 AND source_id = $2`,
        [pageId, id, nextText, nextChapter, nextSection, nextScanned]
      );
      const updatedSource: any[] = rowsOf(
        await tx.query(
          `UPDATE educational_sources
              SET extracted_pages = (SELECT count(*) FROM educational_source_pages WHERE source_id = $1 AND NOT is_scanned AND text <> ''),
                  content_revision = content_revision + $2,
                  updated_at = now()
            WHERE id = $1
            RETURNING content_revision`,
          [id, contentChanged ? 1 : 0]
        )
      );
      const contentRevision = Number(updatedSource[0]?.content_revision || 1);
      await this.audit.record(
        {
          actorUserId: actor,
          action: 'content_studio.source_page.updated',
          entity: 'educational_source_page',
          entityId: pageId,
          metadata: { sourceId: id, contentChanged, contentRevision },
          ip: meta.ip
        },
        tx
      );
      return { ok: true, contentChanged, contentRevision };
    });
  }

  /**
   * Legal/license gate for sending a source to an AI provider.
   *
   * Runs on the current database row every time (so a license change after a
   * source was selected is always honoured) and is fail-closed for unknown
   * licenses and unknown provider kinds.
   */
  private assertLicenseForProvider(source: any, provider: GenerationProviderContext): void {
    const check = licenseAllowsGeneration(
      source.license_status,
      provider.providerKind,
      licenseRightsFromRow(source)
    );
    if (!check.allowed) {
      throw studioErrors.licenseNotUsable(
        { id: source.id, title: source.title, licenseStatus: String(source.license_status || '') },
        provider.provider,
        provider.providerKind,
        check.reason
      );
    }
  }

  private licenseChangedError(details?: Record<string, unknown>) {
    return studioError(
      'CONTENT_STUDIO_LICENSE_CHANGED',
      'مجوز یا وضعیت منبع پس از ثبت درخواست تغییر کرده است؛ ارسال متن به ارائه‌دهنده متوقف شد.',
      409,
      details
    );
  }

  private ownershipLostError() {
    return studioError(
      'CONTENT_STUDIO_RUN_OWNERSHIP_LOST',
      'مالکیت اجرای این درخواست تغییر کرده است؛ نتیجهٔ این اجرا ثبت نمی‌شود.',
      409
    );
  }

  /** Re-reads the source and enforces the license policy right before a provider call. */
  async assertLicenseForProviderById(id: string, provider: GenerationProviderContext): Promise<any> {
    const source = await this.findSource(id);
    this.assertLicenseForProvider(source, provider);
    return source;
  }

  /**
   * Checks that a source row is currently usable for generation: active, not
   * archived/replaced, processed, and licensed for the given provider kind.
   * Shared by the read path and the transactional re-check so both enforce the
   * exact same rules.
   */
  private assertSourceUsable(source: any, provider: GenerationProviderContext): void {
    if (!source.active) throw errors.validation('منبع انتخاب‌شده غیرفعال یا جایگزین شده است.');
    if (source.status === 'processing' || source.status === 'uploaded') {
      throw errors.validation('پردازش متن این کتاب هنوز کامل نشده است.');
    }
    if (source.status === 'failed') throw errors.validation('پردازش این کتاب ناموفق بود؛ ابتدا آن را دوباره پردازش کنید.');
    if (source.status === 'needs_ocr') {
      throw errors.validation('صفحات این کتاب اسکن‌شده‌اند و متن قابل استفاده‌ای استخراج نشد؛ نیاز به OCR یا بررسی انسانی دارد.');
    }
    if (source.status === 'archived') throw errors.validation('این منبع آرشیو شده است.');
    this.assertLicenseForProvider(source, provider);
  }

  /**
   * Re-reads every source from the database and checks usability + license.
   * Called right before the provider call and before persisting a result.
   */
  async assertSourcesUsable(ids: string[], provider: GenerationProviderContext): Promise<any[]> {
    const sources: any[] = [];
    for (const id of ids) {
      const source = await this.findSource(id);
      this.assertSourceUsable(source, provider);
      sources.push(source);
    }
    return sources;
  }

  /**
   * Transactional variant used inside the claim/persistence transaction. Rows
   * are locked FOR SHARE in deterministic id order so a concurrent
   * archive/license change cannot commit between this check and the write that
   * follows in the same transaction. Returns each source's current permission
   * revision; when `expectedRevisions` is supplied, any mismatch is rejected.
   */
  async assertSourcesUsableInTx(
    tx: { query: (sql: string, params?: any[]) => Promise<any> },
    ids: string[],
    provider: GenerationProviderContext,
    expectedRevisions?: Record<string, number>,
    expectedContentRevisions?: Record<string, number>
  ): Promise<Map<string, SourceRevisions>> {
    const sortedIds = Array.from(new Set(ids)).sort();
    const rows: any[] = await tx.query(
      `SELECT id, title, license_status, allow_internal_use, allow_derivative_creation,
              allow_external_ai_processing, allow_public_distribution,
              permission_revision, content_revision, active, status
         FROM educational_sources
        WHERE id = ANY($1::uuid[])
        ORDER BY id
        FOR SHARE`,
      [sortedIds]
    );
    const byId = new Map<string, any>(rows.map((row) => [String(row.id), row]));
    const revisions = new Map<string, SourceRevisions>();
    for (const id of sortedIds) {
      const source = byId.get(id);
      if (!source) throw errors.validation('منبع این درخواست در دسترس نیست.');
      this.assertSourceUsable(source, provider);
      const permissionRevision = Number(source.permission_revision || 1);
      const contentRevision = Number(source.content_revision || 1);
      if (expectedRevisions) {
        const expected = expectedRevisions[id];
        if (expected == null || Number(expected) !== permissionRevision) {
          throw this.licenseChangedError({ sourceId: id, expected, actual: permissionRevision });
        }
      }
      if (expectedContentRevisions) {
        const expectedContent = expectedContentRevisions[id];
        if (expectedContent == null || Number(expectedContent) !== contentRevision) {
          throw studioErrors.sourceContentChanged({
            sourceId: id,
            expected: expectedContent,
            actual: contentRevision
          });
        }
      }
      revisions.set(id, { permissionRevision, contentRevision });
    }
    return revisions;
  }

  // --------------------------------------------------- send lease coordination

  private async releaseExpiredSendLeasesInTx(
    tx: any,
    sourceId: string,
    actor: string | null,
    ip?: string
  ): Promise<void> {
    const rows: any[] = rowsOf(
      await tx.query(
        `UPDATE source_send_leases
            SET released_at = now(), release_reason = 'expired'
          WHERE source_id = $1 AND released_at IS NULL AND expires_at <= now()
          RETURNING id, request_id`,
        [sourceId]
      )
    );
    if (rows.length) {
      await this.audit.record(
        {
          actorUserId: actor,
          action: 'content_studio.source_send_lease.expired',
          entity: 'educational_source',
          entityId: sourceId,
          metadata: {
            expiredLeases: rows.length,
            leaseIds: rows.map((row: any) => String(row.id)),
            requestIds: rows.map((row: any) => String(row.request_id)),
            reason: 'expired'
          },
          ip
        },
        tx
      );
    }
  }

  private async expireRequestSendLeasesInTx(
    tx: any,
    requestId: string,
    runToken: string
  ): Promise<void> {
    const rows: any[] = rowsOf(
      await tx.query(
        `UPDATE source_send_leases
            SET released_at = now(), release_reason = 'expired'
          WHERE request_id = $1 AND run_token = $2
            AND released_at IS NULL AND expires_at <= now()
          RETURNING id, source_id`,
        [requestId, runToken]
      )
    );
    if (rows.length) {
      await this.audit.record(
        {
          actorUserId: null,
          action: 'content_studio.source_send_lease.expired',
          entity: 'ai_content_request',
          entityId: requestId,
          metadata: {
            expiredLeases: rows.length,
            leaseIds: rows.map((row: any) => String(row.id)),
            sourceIds: rows.map((row: any) => String(row.source_id)),
            reason: 'expired'
          }
        },
        tx
      );
    }
  }

  private async assertNoActiveSendLeaseInTx(tx: any, sourceId: string): Promise<void> {
    const rows: any[] = await tx.query(
      `SELECT count(*)::int AS n
         FROM source_send_leases
        WHERE source_id = $1 AND released_at IS NULL AND expires_at > now()`,
      [sourceId]
    );
    if (Number(rows[0]?.n || 0) > 0) {
      throw studioError(
        'CONTENT_STUDIO_SOURCE_SEND_IN_PROGRESS',
        'ارسال متن این منبع به ارائه‌دهنده در حال انجام است؛ پس از پایان آن دوباره تلاش کنید.',
        409,
        { sourceId }
      );
    }
  }

  async assertNoActiveSendLease(sourceId: string): Promise<void> {
    const rows: any[] = await this.dataSource.query(
      `SELECT count(*)::int AS n
         FROM source_send_leases
        WHERE source_id = $1 AND released_at IS NULL AND expires_at > now()`,
      [sourceId]
    );
    if (Number(rows[0]?.n || 0) > 0) {
      throw studioError(
        'CONTENT_STUDIO_SOURCE_SEND_IN_PROGRESS',
        'ارسال متن این منبع به ارائه‌دهنده در حال انجام است؛ پس از پایان آن دوباره تلاش کنید.',
        409,
        { sourceId }
      );
    }
  }

  /**
   * Acquires a short-lived send lease for every source of a run and verifies
   * the claimed permission revision inside one transaction.
   *
   * The transaction only locks rows briefly and commits before the provider
   * call, so no database lock is held across the network. While the lease is
   * active, license/archive/deactivate updates are rejected (see update/archive),
   * which closes the check-then-send race without a long lock. Lock order is
   * request FOR SHARE then sources FOR UPDATE in id order to avoid deadlocks.
   */
  async acquireSendLeases(input: {
    requestId: string;
    runToken: string;
    provider: GenerationProviderContext;
    sources: Array<{
      sourceId: string;
      expectedRevision: number | null;
      expectedContentRevision: number | null;
    }>;
  }): Promise<
    Array<{
      id: string;
      sourceId: string;
      permissionRevision: number;
      contentRevision: number;
      expiresAt: string;
    }>
  > {
    return this.dataSource.transaction(async (tx) => {
      const requestRows: any[] = await tx.query(
        `SELECT id, run_token, status FROM ai_content_requests WHERE id = $1 FOR SHARE`,
        [input.requestId]
      );
      if (
        !requestRows.length ||
        requestRows[0].run_token !== input.runToken ||
        requestRows[0].status !== 'running'
      ) {
        throw this.ownershipLostError();
      }
      const expectedById = new Map<string, { permission: number | null; content: number | null }>();
      for (const item of input.sources) {
        expectedById.set(item.sourceId, {
          permission: item.expectedRevision,
          content: item.expectedContentRevision
        });
      }
      const ids = Array.from(expectedById.keys()).sort();
      const rows: any[] = await tx.query(
        `SELECT id, title, license_status, allow_internal_use, allow_derivative_creation,
                allow_external_ai_processing, allow_public_distribution,
                permission_revision, content_revision, active, status
           FROM educational_sources
          WHERE id = ANY($1::uuid[])
          ORDER BY id
          FOR UPDATE`,
        [ids]
      );
      const byId = new Map<string, any>(rows.map((row) => [String(row.id), row]));
      for (const id of ids) {
        const source = byId.get(id);
        if (!source) throw errors.validation('منبع این درخواست در دسترس نیست.');
        this.assertSourceUsable(source, input.provider);
        const expected = expectedById.get(id)!;
        const actualPermission = Number(source.permission_revision || 1);
        if (expected.permission == null || Number(expected.permission) !== actualPermission) {
          throw this.licenseChangedError({
            sourceId: id,
            expected: expected.permission,
            actual: actualPermission
          });
        }
        const actualContent = Number(source.content_revision || 1);
        if (expected.content == null || Number(expected.content) !== actualContent) {
          throw studioErrors.sourceContentChanged({
            sourceId: id,
            expected: expected.content,
            actual: actualContent
          });
        }
      }
      const leases: Array<{
        id: string;
        sourceId: string;
        permissionRevision: number;
        contentRevision: number;
        expiresAt: string;
      }> = [];
      for (const id of ids) {
        const source = byId.get(id);
        // Reconcile and audit any expired lease left behind by a crashed run
        // before acquiring the new one.
        await this.releaseExpiredSendLeasesInTx(tx, id, null, undefined);
        const inserted: any[] = rowsOf(
          await tx.query(
            `INSERT INTO source_send_leases
               (source_id, request_id, run_token, permission_revision, content_revision, provider_kind, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, now() + ($7::int * interval '1 millisecond'))
             RETURNING id, source_id, permission_revision, content_revision, expires_at`,
            [
              id,
              input.requestId,
              input.runToken,
              Number(source.permission_revision || 1),
              Number(source.content_revision || 1),
              input.provider.providerKind,
              SOURCE_SEND_LEASE_MS
            ]
          )
        );
        leases.push({
          id: String(inserted[0].id),
          sourceId: id,
          permissionRevision: Number(inserted[0].permission_revision),
          contentRevision: Number(inserted[0].content_revision),
          expiresAt: new Date(inserted[0].expires_at).toISOString()
        });
      }
      return leases;
    });
  }

  /**
   * Checks, inside a caller-owned transaction, that every send lease is still
   * active and that both the permission and content revisions of every source
   * still match what was claimed. Shared by the pre-send check and the
   * persistence transaction after the provider response.
   */
  async assertSendLeasesActiveInTx(
    tx: { query: (sql: string, params?: any[]) => Promise<any> },
    input: {
      requestId: string;
      runToken: string;
      provider: GenerationProviderContext;
      sources: Array<{
        sourceId: string;
        expectedRevision: number | null;
        expectedContentRevision: number | null;
      }>;
    }
  ): Promise<void> {
    const expectedById = new Map<string, { permission: number | null; content: number | null }>();
    for (const item of input.sources) {
      expectedById.set(item.sourceId, {
        permission: item.expectedRevision,
        content: item.expectedContentRevision
      });
    }
    const ids = Array.from(expectedById.keys()).sort();
    const leaseRows: any[] = await tx.query(
      `SELECT l.source_id, l.permission_revision, l.content_revision, l.expires_at,
              s.title, s.license_status, s.allow_internal_use, s.allow_derivative_creation,
              s.allow_external_ai_processing, s.allow_public_distribution,
              s.permission_revision AS current_permission_revision,
              s.content_revision AS current_content_revision,
              s.active, s.status
         FROM source_send_leases l
         JOIN educational_sources s ON s.id = l.source_id
        WHERE l.request_id = $1 AND l.run_token = $2
          AND l.released_at IS NULL AND l.expires_at > now()`,
      [input.requestId, input.runToken]
    );
    const bySource = new Map<string, any>(leaseRows.map((row) => [String(row.source_id), row]));
    for (const id of ids) {
      const row = bySource.get(id);
      if (!row) {
        throw studioError(
          'CONTENT_STUDIO_SEND_LEASE_INVALID',
          'اعتبار ارسال متن منبع به پایان رسیده یا lease معتبر نیست؛ ارسال متوقف شد.',
          409,
          { sourceId: id, reason: 'lease_missing_or_expired' }
        );
      }
      const expected = expectedById.get(id)!;
      if (
        expected.permission == null ||
        Number(row.permission_revision) !== Number(expected.permission) ||
        Number(row.current_permission_revision) !== Number(expected.permission)
      ) {
        throw this.licenseChangedError({ sourceId: id, expected: expected.permission });
      }
      if (
        expected.content == null ||
        Number(row.content_revision) !== Number(expected.content) ||
        Number(row.current_content_revision) !== Number(expected.content)
      ) {
        throw studioErrors.sourceContentChanged({
          sourceId: id,
          expected: expected.content,
          actual: Number(row.current_content_revision)
        });
      }
      this.assertSourceUsable(
        {
          id,
          title: row.title,
          license_status: row.license_status,
          allow_internal_use: row.allow_internal_use,
          allow_derivative_creation: row.allow_derivative_creation,
          allow_external_ai_processing: row.allow_external_ai_processing,
          allow_public_distribution: row.allow_public_distribution,
          active: row.active,
          status: row.status
        },
        input.provider
      );
    }
  }

  /**
   * Final pre-send verification: the lease must still be active, the request
   * must still belong to this run, and every source's permission revision,
   * content revision and license must still match. Any mismatch throws before
   * the provider is called. Expired leases are closed with an explicit reason
   * and audited once.
   */
  async verifySendLeases(input: {
    requestId: string;
    runToken: string;
    provider: GenerationProviderContext;
    sources: Array<{
      sourceId: string;
      expectedRevision: number | null;
      expectedContentRevision: number | null;
    }>;
  }): Promise<void> {
    await this.dataSource.transaction(async (tx) => {
      const requestRows: any[] = await tx.query(
        `SELECT id, run_token, status FROM ai_content_requests WHERE id = $1 FOR SHARE`,
        [input.requestId]
      );
      if (
        !requestRows.length ||
        requestRows[0].run_token !== input.runToken ||
        requestRows[0].status !== 'running'
      ) {
        throw this.ownershipLostError();
      }
      await this.expireRequestSendLeasesInTx(tx, input.requestId, input.runToken);
      await this.assertSendLeasesActiveInTx(tx, input);
    });
  }

  async releaseSendLeases(requestId: string, runToken: string, reason: string): Promise<void> {
    const cleanedReason = cleanText(reason, 40);
    const rows: any[] = rowsOf(
      await this.dataSource.query(
        `UPDATE source_send_leases
            SET released_at = now(), release_reason = $3
          WHERE request_id = $1 AND run_token = $2 AND released_at IS NULL
          RETURNING id, source_id`,
        [requestId, runToken, cleanedReason]
      )
    );
    if (rows.length) {
      await this.audit.record({
        actorUserId: null,
        action: 'content_studio.source_send_lease.released',
        entity: 'ai_content_request',
        entityId: requestId,
        metadata: {
          releasedLeases: rows.length,
          leaseIds: rows.map((row: any) => String(row.id)),
          sourceIds: rows.map((row: any) => String(row.source_id)),
          reason: cleanedReason
        }
      });
    }
  }

  /** Source + pages used by the generation pipeline. */
  async forGeneration(id: string, provider: GenerationProviderContext) {
    const source = await this.findSource(id);
    this.assertSourceUsable(source, provider);
    const pages: any[] = await this.dataSource.query(
      `SELECT page_number, text, is_scanned FROM educational_source_pages WHERE source_id = $1 ORDER BY page_number ASC`,
      [id]
    );
    const usable = pages.filter((page) => !page.is_scanned && String(page.text || '').trim().length > 0);
    if (!usable.length) throw errors.validation('هیچ متن قابل استفاده‌ای در این منبع استخراج نشده است.');
    return {
      source,
      pages: pages.map((page) => ({
        sourceId: String(source.id),
        sourceTitle: String(source.title || ''),
        pageNumber: Number(page.page_number),
        text: String(page.text || ''),
        isScanned: page.is_scanned === true
      }))
    };
  }

  /**
   * Resolves every source attached to a request with its own page range.
   *
   * Every source must pass the usability + license gate, and every source must
   * have at least one usable page inside its selected range. Pages keep their
   * owning `sourceId`/`sourceTitle` so question attribution can never fall back
   * to a bare page number shared by multiple books.
   */
  async forGenerationSources(specs: RequestSourceSpec[], provider: GenerationProviderContext) {
    const bundles: GenerationSourceBundle[] = [];
    for (const spec of specs) {
      const resolved = await this.forGeneration(spec.sourceId, provider);
      const scoped = resolved.pages.filter((page) => {
        if (spec.pageFrom != null && page.pageNumber < spec.pageFrom) return false;
        if (spec.pageTo != null && page.pageNumber > spec.pageTo) return false;
        return !page.isScanned && page.text.trim().length > 0;
      });
      if (!scoped.length) {
        throw errors.validation(
          `در محدودهٔ صفحات انتخاب‌شده برای منبع «${resolved.source.title}» متن قابل استفاده‌ای وجود ندارد.`
        );
      }
      bundles.push({
        source: resolved.source,
        pageFrom: spec.pageFrom,
        pageTo: spec.pageTo,
        pages: scoped
      });
    }
    return { bundles, sources: bundles.map((bundle) => bundle.source) };
  }

  /**
   * Legacy helper retained for callers that only pass source ids; resolves
   * every source and applies the same per-source gate.
   */
  async forGenerationMany(ids: string[], provider: GenerationProviderContext) {
    return this.forGenerationSources(
      ids.map((sourceId) => ({ sourceId, pageFrom: null, pageTo: null })),
      provider
    );
  }

  async sourceFileMeta(id: string) {
    await this.findSource(id);
    const rows: any[] = await this.dataSource.query(
      `SELECT source_id, mime, size, created_at FROM educational_source_files WHERE source_id = $1`,
      [id]
    );
    if (!rows.length) throw errors.notFound('فایل این منبع پیدا نشد.');
    return {
      sourceId: rows[0].source_id,
      mime: rows[0].mime,
      size: Number(rows[0].size),
      createdAt: new Date(rows[0].created_at).toISOString()
    };
  }
}
