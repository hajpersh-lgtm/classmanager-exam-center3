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
  isOneOf,
  LICENSE_STATUSES,
  licenseAllowsGeneration,
  MAX_PDF_BYTES,
  SOURCE_STATUSES,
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

export interface Meta {
  ip?: string;
}

function sourceView(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    grade: row.grade,
    subject: row.subject,
    schoolYear: row.school_year,
    bookVersion: row.book_version,
    publisher: row.publisher,
    licenseStatus: row.license_status,
    externalProviderAllowed: row.external_provider_allowed === true,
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
      `SELECT id, title, grade, subject, school_year, book_version, publisher, license_status,
              external_provider_allowed, description, tags, active, status, previous_version_id,
              file_name, file_size, file_sha256, page_count, extracted_pages, extraction_error,
              processed_at, created_by, created_at, updated_at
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
      `SELECT id, title, grade, subject, school_year, book_version, publisher, license_status,
              external_provider_allowed, description, tags, active, status, previous_version_id,
              file_name, file_size, file_sha256, page_count, extracted_pages, extraction_error,
              processed_at, created_by, created_at, updated_at
         FROM educational_sources WHERE id = $1`,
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
      externalProviderAllowed:
        body?.externalProviderAllowed === undefined
          ? existing?.external_provider_allowed === true
          : body.externalProviderAllowed === true,
      description: cleanText(body?.description !== undefined ? body.description : existing?.description, 4000),
      tags,
      active: body?.active === undefined ? (existing ? existing.active === true : true) : body.active === true
    };
  }

  async upload(actor: string, body: any, meta: Meta = {}) {
    const fields = this.metadata(body);
    const { buffer, fileName, mime } = this.parseUpload(body);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const inserted: any[] = await this.dataSource.transaction(async (tx) => {
      const rows: any[] = await tx.query(
        `INSERT INTO educational_sources
           (title, grade, subject, school_year, book_version, publisher, license_status,
            external_provider_allowed, description, tags, active, status, file_name, file_size,
            file_sha256, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, 'processing', $12, $13, $14, $15)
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
          fields.description,
          JSON.stringify(fields.tags),
          fields.active,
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
      return rows;
    });
    const id = String(inserted[0].id);
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.source.uploaded',
      entity: 'educational_source',
      entityId: id,
      metadata: { title: fields.title, fileName, size: buffer.length, licenseStatus: fields.licenseStatus },
      ip: meta.ip
    });
    this.pdf.schedule(id, buffer);
    return sourceView(await this.findSource(id));
  }

  async update(actor: string, id: string, body: any, meta: Meta = {}) {
    const existing = await this.findSource(id);
    const fields = this.metadata(body, existing);
    await this.dataSource.query(
      `UPDATE educational_sources
          SET title = $2, grade = $3, subject = $4, school_year = $5, book_version = $6,
              publisher = $7, license_status = $8, external_provider_allowed = $9,
              description = $10, tags = $11::jsonb, active = $12, updated_at = now()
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
        fields.description,
        JSON.stringify(fields.tags),
        fields.active
      ]
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.source.updated',
      entity: 'educational_source',
      entityId: id,
      metadata: { licenseStatus: fields.licenseStatus, active: fields.active },
      ip: meta.ip
    });
    return sourceView(await this.findSource(id));
  }

  async archive(actor: string, id: string, meta: Meta = {}) {
    const existing = await this.findSource(id);
    if (existing.status === 'archived') return sourceView(existing);
    const pendingRows: any[] = await this.dataSource.query(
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
    const runningRows: any[] = await this.dataSource.query(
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
    await this.dataSource.query(
      `UPDATE educational_sources SET status = 'archived', active = false, updated_at = now() WHERE id = $1`,
      [id]
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.source.archived',
      entity: 'educational_source',
      entityId: id,
      ip: meta.ip
    });
    return sourceView(await this.findSource(id));
  }

  /** Creates a new version row and keeps the previous version as inactive history. */
  async replaceVersion(actor: string, id: string, body: any, meta: Meta = {}) {
    const existing = await this.findSource(id);
    const merged = Object.assign({}, existing, body, {
      title: body?.title !== undefined ? body.title : existing.title,
      grade: body?.grade !== undefined ? body.grade : existing.grade,
      subject: body?.subject !== undefined ? body.subject : existing.subject,
      schoolYear: body?.schoolYear !== undefined ? body.schoolYear : existing.school_year,
      bookVersion: body?.bookVersion !== undefined ? body.bookVersion : existing.book_version,
      publisher: body?.publisher !== undefined ? body.publisher : existing.publisher,
      licenseStatus: body?.licenseStatus !== undefined ? body.licenseStatus : existing.license_status,
      description: body?.description !== undefined ? body.description : existing.description,
      tags: body?.tags !== undefined ? body.tags : existing.tags
    });
    const created = await this.upload(actor, merged, meta);
    await this.dataSource.query(
      `UPDATE educational_sources SET previous_version_id = $2, updated_at = now() WHERE id = $1`,
      [created.id, id]
    );
    await this.dataSource.query(
      `UPDATE educational_sources SET active = false, updated_at = now() WHERE id = $1`,
      [id]
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.source.version_replaced',
      entity: 'educational_source',
      entityId: created.id,
      metadata: { previousVersionId: id },
      ip: meta.ip
    });
    return sourceView(await this.findSource(created.id));
  }

  async reprocess(actor: string, id: string, meta: Meta = {}) {
    await this.findSource(id);
    const rows: any[] = await this.dataSource.query(`SELECT data FROM educational_source_files WHERE source_id = $1`, [id]);
    if (!rows.length) throw errors.notFound('فایل این منبع پیدا نشد.');
    const buffer = Buffer.isBuffer(rows[0].data) ? rows[0].data : Buffer.from(rows[0].data);
    await this.dataSource.query(
      `UPDATE educational_sources SET status = 'processing', extraction_error = '', updated_at = now() WHERE id = $1`,
      [id]
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.source.reprocessed',
      entity: 'educational_source',
      entityId: id,
      ip: meta.ip
    });
    this.pdf.schedule(id, buffer);
    return sourceView(await this.findSource(id));
  }

  async pages(id: string, query: Record<string, string>) {
    await this.findSource(id);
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

  async updatePage(actor: string, id: string, pageId: string, body: any, meta: Meta = {}) {
    await this.findSource(id);
    if (!isUuid(pageId)) throw errors.notFound('صفحهٔ منبع پیدا نشد.');
    const rows: any[] = await this.dataSource.query(
      `SELECT id FROM educational_source_pages WHERE id = $1 AND source_id = $2`,
      [pageId, id]
    );
    if (!rows.length) throw errors.notFound('صفحهٔ منبع پیدا نشد.');
    const text = body?.text !== undefined ? String(body.text).slice(0, 200_000) : undefined;
    const chapterTitle = body?.chapterTitle !== undefined ? cleanText(body.chapterTitle, 200) : undefined;
    const sectionTitle = body?.sectionTitle !== undefined ? cleanText(body.sectionTitle, 200) : undefined;
    const isScanned = body?.isScanned !== undefined ? body.isScanned === true : undefined;
    await this.dataSource.query(
      `UPDATE educational_source_pages
          SET text = COALESCE($3, text),
              chapter_title = COALESCE($4, chapter_title),
              section_title = COALESCE($5, section_title),
              is_scanned = COALESCE($6, is_scanned)
        WHERE id = $1 AND source_id = $2`,
      [pageId, id, text ?? null, chapterTitle ?? null, sectionTitle ?? null, isScanned ?? null]
    );
    await this.dataSource.query(
      `UPDATE educational_sources
          SET extracted_pages = (SELECT count(*) FROM educational_source_pages WHERE source_id = $1 AND NOT is_scanned AND text <> ''),
              updated_at = now()
        WHERE id = $1`,
      [id]
    );
    await this.audit.record({
      actorUserId: actor,
      action: 'content_studio.source_page.updated',
      entity: 'educational_source_page',
      entityId: pageId,
      metadata: { sourceId: id },
      ip: meta.ip
    });
    return { ok: true };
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
      source.external_provider_allowed === true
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
   * are locked FOR SHARE so a concurrent archive/license change cannot commit
   * between this check and the write that follows in the same transaction.
   */
  async assertSourcesUsableInTx(
    tx: { query: (sql: string, params?: any[]) => Promise<any> },
    ids: string[],
    provider: GenerationProviderContext
  ): Promise<void> {
    for (const id of ids) {
      const rows: any[] = await tx.query(
        `SELECT id, title, license_status, external_provider_allowed, active, status
           FROM educational_sources WHERE id = $1 FOR SHARE`,
        [id]
      );
      if (!rows.length) throw errors.validation('منبع این درخواست در دسترس نیست.');
      this.assertSourceUsable(rows[0], provider);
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
