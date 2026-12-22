import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { extractPdfText, inspectPdfUpload, MAX_PDF_BYTES, PdfTextPage, PdfTextResult } from '../../common/pdf-text';

export type ExtractedPage = PdfTextPage;
export type PdfExtractionResult = PdfTextResult;

/**
 * The Content Studio's extraction queue.
 *
 * The reading of the PDF itself lives in `common/pdf-text` because CMQ needs the
 * same reading of the same bytes to ground imported questions; this service adds
 * what is specific to the studio: running the work off the request path, and
 * writing the page rows and status of one `educational_sources` record.
 */
@Injectable()
export class PdfExtractionService {
  private readonly logger = new Logger('PdfExtraction');

  constructor(private readonly dataSource: DataSource) {}

  /** Quick signature/security check used at upload time. */
  inspectUpload(buffer: Buffer): void {
    inspectPdfUpload(buffer, MAX_PDF_BYTES);
  }

  /** Pure extraction over the bytes; used by the queue and directly by tests. */
  extract(buffer: Buffer): PdfExtractionResult {
    return extractPdfText(buffer, MAX_PDF_BYTES);
  }

  /**
   * Runs extraction off the request path. A single worker processes one source
   * at a time and yields between pages, so a large PDF never blocks sign-in,
   * exam attempts or result reads.
   */
  schedule(sourceId: string, buffer: Buffer): void {
    setImmediate(() => {
      void this.run(sourceId, buffer);
    });
  }

  private async run(sourceId: string, buffer: Buffer): Promise<void> {
    try {
      await this.dataSource.query(
        `UPDATE educational_sources SET status = 'processing', extraction_error = '', updated_at = now() WHERE id = $1`,
        [sourceId]
      );
      // Yield once so the upload response is flushed before the CPU work.
      await new Promise((resolve) => setImmediate(resolve));
      const result = this.extract(buffer);
      const pages = result.pages;
      await this.dataSource.transaction(async (tx) => {
        // Same lock order as the source services: source row first, then any
        // expired send leases. An active lease blocks replacing page content.
        const locked: any[] = await tx.query(
          `SELECT id FROM educational_sources WHERE id = $1 FOR UPDATE`,
          [sourceId]
        );
        if (!locked.length) return;
        await tx.query(
          `UPDATE source_send_leases
              SET released_at = now(), release_reason = 'expired'
            WHERE source_id = $1 AND released_at IS NULL AND expires_at <= now()`,
          [sourceId]
        );
        const active: any[] = await tx.query(
          `SELECT count(*)::int AS n FROM source_send_leases
            WHERE source_id = $1 AND released_at IS NULL AND expires_at > now()`,
          [sourceId]
        );
        if (Number(active[0]?.n || 0) > 0) {
          throw new Error('SOURCE_SEND_LEASE_ACTIVE');
        }
        await tx.query(`DELETE FROM educational_source_pages WHERE source_id = $1`, [sourceId]);
        for (const page of pages) {
          await tx.query(
            `INSERT INTO educational_source_pages (source_id, page_number, text, is_scanned, chapter_title, section_title)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [sourceId, page.pageNumber, page.text, page.isScanned, page.chapterTitle, page.sectionTitle]
          );
        }
        const status = result.needsOcr ? 'needs_ocr' : result.partial ? 'needs_review' : 'ready';
        await tx.query(
          `UPDATE educational_sources
              SET status = $2, page_count = $3, extracted_pages = $4,
                  content_revision = content_revision + 1,
                  extraction_error = '', processed_at = now(), updated_at = now()
            WHERE id = $1`,
          [sourceId, status, result.pageCount, pages.filter((page) => !page.isScanned && page.text).length]
        );
      });
    } catch (error) {
      const code = error instanceof Error && /^PDF_/.test(error.message) ? error.message : 'PDF_PROCESSING_FAILED';
      this.logger.warn(`Source ${sourceId} extraction failed: ${code}`);
      await this.dataSource
        .query(
          `UPDATE educational_sources
              SET status = 'failed', extraction_error = $2, processed_at = now(), updated_at = now()
            WHERE id = $1`,
          [sourceId, code]
        )
        .catch(() => undefined);
    }
  }
}
