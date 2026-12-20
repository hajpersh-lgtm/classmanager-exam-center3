import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import crypto from 'node:crypto';
import { CmqSourceDocument } from '../../database/entities';
import { errors } from '../../common/errors';
import { extractPdfText, MAX_PDF_BYTES } from '../../common/pdf-text';

/** The largest source document a CMQ review may be grounded in. */
export const MAX_CMQ_SOURCE_BYTES = MAX_PDF_BYTES;

/** Bounds on what one document may contribute, matching the shared matcher. */
const MAX_STORED_PAGES = 400;
const MAX_PAGE_CHARS = 20000;
const MAX_TOTAL_CHARS = 4000000;

export interface CmqSourceExtraction {
  status: 'complete' | 'partial' | 'none' | 'unsupported';
  reason: string | null;
  pageCount: number;
  pages: Array<{ page: number; text: string }>;
  emptyPages: number[];
  chars: number;
}

/**
 * The uploaded source document, read by the server.
 *
 * This is the trust boundary of CMQ grounding. A package arrives as a ZIP that
 * contains both the questions *and* the page text it claims they came from, so
 * matching a question against that text proves only that the package agrees with
 * itself. The evidence that counts is this: the bytes the teacher uploaded, the
 * SHA-256 of exactly those bytes, and the text this server extracted from them.
 *
 * Extraction never throws at the caller: a file the server cannot read is
 * recorded as such (`unsupported` / `none` / `partial`) and grounds nothing, so
 * an unreadable document can never quietly turn into a verified question.
 */
@Injectable()
export class CmqSourceDocumentsService {
  private readonly logger = new Logger('CmqSourceDocuments');

  constructor(
    @InjectRepository(CmqSourceDocument) private readonly documents: Repository<CmqSourceDocument>
  ) {}

  /**
   * Reads one uploaded document, or returns the record already stored for the
   * same bytes. Re-uploading an identical file is the same document, so it
   * keeps one identity and one hash instead of a second, competing record.
   */
  async ingest(workspaceId: string, actor: string, body: any): Promise<CmqSourceDocument> {
    const fileName = String((body && body.fileName) || 'source.pdf').replace(/[\\/]/g, '_').slice(0, 200) || 'source.pdf';
    const encoded = String((body && body.dataBase64) || '');
    if (!encoded.trim()) throw errors.validation('فایل منبع (PDF) ارسال نشده است.');
    const buffer = Buffer.from(encoded.replace(/\s+/g, ''), 'base64');
    if (!buffer.length) throw errors.validation('فایل منبع ارسال‌شده خالی یا نامعتبر است.');
    if (buffer.length > MAX_CMQ_SOURCE_BYTES) {
      throw errors.validation('حجم فایل منبع بیش از حد مجاز (۲۰ مگابایت) است.');
    }

    const fileHash = crypto.createHash('sha256').update(buffer).digest('hex');
    const existing = await this.documents.findOne({ where: { workspaceId, fileHash } });
    if (existing) return existing;

    const extraction = this.extract(buffer);
    const row = this.documents.create({
      workspaceId,
      uploadedBy: actor,
      fileName,
      fileHash,
      byteSize: buffer.length,
      pageCount: extraction.pageCount,
      extractionStatus: extraction.status,
      extractionReason: extraction.reason,
      emptyPages: extraction.emptyPages,
      pages: extraction.pages,
      charCount: extraction.chars
    });
    try {
      return await this.documents.save(row);
    } catch (error) {
      // Two identical uploads at once: the unique (workspace, hash) index makes
      // one of them lose, and the winner's record is the same document.
      const raced = await this.documents.findOne({ where: { workspaceId, fileHash } });
      if (raced) return raced;
      throw error;
    }
  }

  /** One stored document of this workspace, or 404. */
  async load(workspaceId: string, id: string): Promise<CmqSourceDocument> {
    const row = await this.documents.findOne({ where: { id: String(id || ''), workspaceId } });
    if (!row) throw errors.notFound('سند منبع پیدا نشد.');
    return row;
  }

  /**
   * The document behind stored evidence, resolved inside one workspace only.
   *
   * The document id the evidence names is tried first. A question that arrived
   * from another workspace — an imported shared-bank question, a received shared
   * exam — names a document this workspace can not read, so the lookup falls
   * back to the evidence's own file hash: when this workspace has uploaded the
   * exact same bytes, that document *is* the same source and the verdict can be
   * re-proved against it. Nothing is ever read across a workspace boundary: the
   * fallback is a workspace-scoped lookup of identical bytes, never an access
   * right the sender handed over with the question.
   */
  async sourceForEvidence(workspaceId: string, evidence: any): Promise<Record<string, any> | null> {
    if (!evidence || typeof evidence !== 'object') return null;
    const id = typeof evidence.documentId === 'string' ? evidence.documentId : '';
    if (id) {
      const row = await this.documents.findOne({ where: { id, workspaceId } });
      if (row) return this.source(row);
    }
    const fileHash = typeof evidence.fileHash === 'string' ? evidence.fileHash.toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(fileHash)) return null;
    const byHash = await this.documents.findOne({ where: { workspaceId, fileHash } });
    return byHash ? this.source(byHash) : null;
  }

  /**
   * The descriptor the shared matcher grounds questions against. Everything in
   * it comes from the stored row — the hash of the uploaded bytes and the text
   * the server extracted — and nothing from a package.
   */
  source(row: CmqSourceDocument | null): Record<string, any> | null {
    if (!row) return null;
    return {
      documentId: row.id,
      fileHash: row.fileHash,
      fileName: row.fileName,
      extractionStatus: row.extractionStatus,
      pageCount: row.pageCount,
      pages: Array.isArray(row.pages) ? row.pages : [],
      emptyPages: Array.isArray(row.emptyPages) ? row.emptyPages : []
    };
  }

  /** What the client may see of a document: metadata, and optionally its text. */
  view(row: CmqSourceDocument, options: { withPages?: boolean } = {}): Record<string, any> {
    const view: Record<string, any> = {
      id: row.id,
      fileName: row.fileName,
      fileHash: row.fileHash,
      byteSize: row.byteSize,
      pageCount: row.pageCount,
      extractionStatus: row.extractionStatus,
      extractionReason: row.extractionReason,
      emptyPages: Array.isArray(row.emptyPages) ? row.emptyPages : [],
      charCount: row.charCount,
      createdAt: row.createdAt
    };
    if (options.withPages) view.pages = Array.isArray(row.pages) ? row.pages : [];
    return view;
  }

  /**
   * Server-side extraction with the CMQ bounds applied.
   *
   * `complete` is the only status that can ground a question. A page that is an
   * image with no text layer is content the server could not read, so the
   * document is `partial`; a page that is simply blank (no text and no image)
   * is part of the document as written and does not downgrade it. A document
   * with no readable text at all is `none`, and an unreadable file is
   * `unsupported` — neither grounds anything.
   */
  extract(buffer: Buffer): CmqSourceExtraction {
    let result: ReturnType<typeof extractPdfText>;
    try {
      result = extractPdfText(buffer, MAX_CMQ_SOURCE_BYTES);
    } catch (error) {
      const code = error instanceof Error && /^PDF_/.test(error.message) ? error.message : 'PDF_PROCESSING_FAILED';
      this.logger.warn(`CMQ source extraction failed: ${code}`);
      return { status: 'unsupported', reason: code.toLowerCase().replace(/^pdf_/, ''), pageCount: 0, pages: [], emptyPages: [], chars: 0 };
    }

    const pages: Array<{ page: number; text: string }> = [];
    const emptyPages: number[] = [];
    let chars = 0;
    let truncated = false;
    for (const page of result.pages) {
      const text = String(page.text || '').replace(/\s+/g, ' ').trim();
      if (!text) {
        // An image page is content that exists but could not be read; a blank
        // page is simply blank. Only the first is an extraction failure.
        if (page.isScanned) emptyPages.push(page.pageNumber);
        continue;
      }
      if (pages.length >= MAX_STORED_PAGES || chars + text.length > MAX_TOTAL_CHARS) {
        truncated = true;
        continue;
      }
      // A clipped page is an incomplete extraction just like a skipped page.
      // Never let a question that happens to occur after this boundary become
      // `verified` against a silently truncated source.
      if (text.length > MAX_PAGE_CHARS) truncated = true;
      const clipped = text.slice(0, MAX_PAGE_CHARS);
      chars += clipped.length;
      pages.push({ page: page.pageNumber, text: clipped });
    }

    if (!pages.length) {
      return {
        status: 'none',
        reason: result.needsOcr ? 'no-text-layer' : 'no-text',
        pageCount: result.pageCount,
        pages: [],
        emptyPages: result.pages.map((page) => page.pageNumber),
        chars: 0
      };
    }
    if (truncated) {
      return { status: 'partial', reason: 'page-limit', pageCount: result.pageCount, pages, emptyPages, chars };
    }
    if (emptyPages.length) {
      return { status: 'partial', reason: 'no-text-layer', pageCount: result.pageCount, pages, emptyPages, chars };
    }
    return { status: 'complete', reason: null, pageCount: result.pageCount, pages, emptyPages, chars };
  }
}
