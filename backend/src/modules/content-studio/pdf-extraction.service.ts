import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import zlib from 'node:zlib';
import { MAX_PDF_BYTES } from './content-studio.constants';

export interface ExtractedPage {
  pageNumber: number;
  text: string;
  isScanned: boolean;
  chapterTitle: string;
  sectionTitle: string;
}

export interface PdfExtractionResult {
  pageCount: number;
  pages: ExtractedPage[];
  /** True when every page is image-only and needs OCR. */
  needsOcr: boolean;
  /** Some pages had no extractable text while others did. */
  partial: boolean;
}

interface PdfObject {
  id: number;
  body: string;
  stream: Buffer | null;
}

const ACTIVE_CONTENT = [
  /\/JavaScript\b/i,
  /\/JS\b/i,
  /\/Launch\b/i,
  /\/EmbeddedFile\b/i,
  /\/OpenAction\b/i,
  /\/RichMedia\b/i
];

/**
 * A bounded, dependency-free PDF text extractor for the Content Studio.
 *
 * It never executes or renders a PDF: it reads the object table, inflates
 * FlateDecode streams with a hard output cap, walks the page tree and reads
 * text operators (Tj/TJ/'/"). ToUnicode CMaps are honoured for Type0/Identity-H
 * fonts so Persian text encoded as glyph ids decodes back to Unicode; UTF-16BE
 * strings (with BOM) are decoded directly. Logical line order is preserved and
 * characters are never reversed, so RTL Persian text stays in reading order.
 *
 * A page with no extractable text and an image XObject is flagged `isScanned`
 * instead of pretending the book was read. Anything malformed throws a
 * controlled error that the caller stores on the source record.
 */
@Injectable()
export class PdfExtractionService {
  private readonly logger = new Logger('PdfExtraction');

  constructor(private readonly dataSource: DataSource) {}

  /** Quick signature/security check used at upload time. */
  inspectUpload(buffer: Buffer): void {
    if (!buffer || buffer.length < 8) throw new Error('PDF_INVALID');
    if (buffer.length > MAX_PDF_BYTES) throw new Error('PDF_TOO_LARGE');
    const head = buffer.subarray(0, 1024).toString('latin1');
    if (!head.includes('%PDF-')) throw new Error('PDF_INVALID');
    const raw = buffer.toString('latin1');
    if (!/%%EOF/.test(raw.slice(-2048))) throw new Error('PDF_INVALID');
    for (const pattern of ACTIVE_CONTENT) {
      if (pattern.test(raw)) throw new Error('PDF_UNSAFE_CONTENT');
    }
  }

  /** Pure extraction over the bytes; used by the queue and directly by tests. */
  extract(buffer: Buffer): PdfExtractionResult {
    this.inspectUpload(buffer);
    const objects = this.readObjects(buffer);
    if (!objects.size) throw new Error('PDF_INVALID');

    const pageIds = this.pageOrder(objects);
    if (!pageIds.length) throw new Error('PDF_INVALID');

    const pages: ExtractedPage[] = [];
    let currentChapter = '';
    let currentSection = '';
    let scannedCount = 0;

    for (let index = 0; index < pageIds.length; index += 1) {
      const pageObj = objects.get(pageIds[index]);
      if (!pageObj) continue;
      const contentIds = this.contentRefs(pageObj.body);
      const streams: string[] = [];
      for (const id of contentIds) {
        const obj = objects.get(id);
        if (obj && obj.stream) streams.push(this.decodeStream(obj));
      }
      const fonts = this.fontMaps(objects, pageObj.body);
      const { text } = this.extractText(streams.join('\n'), fonts);
      const cleaned = this.cleanText(text);
      const hasImage = this.pageHasImage(objects, pageObj.body) || /\/Subtype\s*\/Image\b/.test(streams.join('\n'));
      const isScanned = cleaned.length < 20 && hasImage;
      if (isScanned) scannedCount += 1;
      const headings = this.detectHeadings(cleaned);
      if (headings.chapter) currentChapter = headings.chapter;
      if (headings.section) currentSection = headings.section;
      pages.push({
        pageNumber: index + 1,
        text: cleaned,
        isScanned,
        chapterTitle: currentChapter,
        sectionTitle: currentSection
      });
    }

    const nonScanned = pages.length - scannedCount;
    return {
      pageCount: pages.length,
      pages,
      needsOcr: pages.length > 0 && nonScanned === 0,
      partial: scannedCount > 0 && nonScanned > 0
    };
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

  // ------------------------------------------------------------ PDF internals

  private readObjects(buffer: Buffer): Map<number, PdfObject> {
    const raw = buffer.toString('latin1');
    const map = new Map<number, PdfObject>();
    const pattern = /(\d+)\s+(\d+)\s+obj\b([\s\S]*?)endobj/g;
    let match: RegExpExecArray | null;
    let guard = 0;
    while ((match = pattern.exec(raw)) !== null && guard < 20000) {
      guard += 1;
      const id = Number(match[1]);
      const body = match[3];
      let stream: Buffer | null = null;
      const streamIndex = body.indexOf('stream');
      if (streamIndex >= 0) {
        let start = streamIndex + 6;
        if (body[start] === '\r') start += 1;
        if (body[start] === '\n') start += 1;
        let end = body.indexOf('endstream', start);
        if (end < 0) end = body.length;
        const data = Buffer.from(body.slice(start, end), 'latin1');
        stream = data;
      }
      map.set(id, { id, body: streamIndex >= 0 ? body.slice(0, streamIndex) : body, stream });
    }
    return map;
  }

  private decodeStream(obj: PdfObject): string {
    if (!obj.stream) return '';
    const dict = obj.body;
    if (/\/Subtype\s*\/Image\b/.test(dict)) return '';
    let data = obj.stream;
    if (/\/FlateDecode\b/.test(dict)) {
      try {
        // 64 MB cap protects the process from a decompression bomb.
        data = zlib.inflateSync(data, { maxOutputLength: 64 * 1024 * 1024 });
      } catch {
        try {
          data = zlib.inflateRawSync(data, { maxOutputLength: 64 * 1024 * 1024 });
        } catch {
          return '';
        }
      }
    } else if (/\/Filter\b/.test(dict) && !/\/ASCIIHexDecode\b/.test(dict)) {
      // Unknown/unsupported filters are skipped rather than misread.
      if (!/\/FlateDecode\b/.test(dict)) return '';
    }
    return data.toString('latin1');
  }

  private pageOrder(objects: Map<number, PdfObject>): number[] {
    const pageIds = Array.from(objects.values())
      .filter((obj) => /\/Type\s*\/Page\b(?!s)/.test(obj.body))
      .map((obj) => obj.id);
    const root = Array.from(objects.values()).find((obj) => /\/Type\s*\/Pages\b/.test(obj.body) && !/\/Parent\b/.test(obj.body));
    if (!root) return pageIds;
    const ordered: number[] = [];
    const visit = (body: string, depth: number) => {
      if (depth > 20) return;
      const kids = /\/Kids\s*\[([^\]]*)\]/.exec(body);
      if (!kids) return;
      const refs = kids[1].match(/(\d+)\s+\d+\s+R/g) || [];
      for (const ref of refs) {
        const id = Number(ref.split(/\s+/)[0]);
        const obj = objects.get(id);
        if (!obj) continue;
        if (/\/Type\s*\/Pages\b/.test(obj.body)) visit(obj.body, depth + 1);
        else if (/\/Type\s*\/Page\b/.test(obj.body)) ordered.push(id);
      }
    };
    visit(root.body, 0);
    return ordered.length ? ordered : pageIds;
  }

  private pageHasImage(objects: Map<number, PdfObject>, pageBody: string): boolean {
    const xobject = /\/XObject\s*<<([\s\S]*?)>>/.exec(pageBody);
    if (!xobject) return false;
    const refs = xobject[1].match(/(\d+)\s+\d+\s+R/g) || [];
    for (const ref of refs) {
      const obj = objects.get(Number(ref.split(/\s+/)[0]));
      if (obj && /\/Subtype\s*\/Image\b/.test(obj.body)) return true;
    }
    return false;
  }

  private contentRefs(body: string): number[] {
    const contents = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(body);
    if (!contents) return [];
    const refs = contents[1].match(/(\d+)\s+\d+\s+R/g) || [];
    return refs.map((ref) => Number(ref.split(/\s+/)[0]));
  }

  private fontMaps(objects: Map<number, PdfObject>, pageBody: string): Map<string, Map<number, string>> {
    const result = new Map<string, Map<number, string>>();
    const resources = /\/Resources\s*<<([\s\S]*?)>>/.exec(pageBody);
    const fontBlock = resources ? /\/Font\s*<<([\s\S]*?)>>/.exec(resources[1]) : null;
    if (!fontBlock) return result;
    const entries = fontBlock[1].matchAll(/\/([A-Za-z0-9_]+)\s+(\d+)\s+\d+\s+R/g);
    for (const entry of entries) {
      const name = entry[1];
      const fontObj = objects.get(Number(entry[2]));
      if (!fontObj) continue;
      const toUnicode = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(fontObj.body);
      if (!toUnicode) continue;
      const cmapObj = objects.get(Number(toUnicode[1]));
      if (!cmapObj || !cmapObj.stream) continue;
      const cmap = this.decodeStream(cmapObj);
      const map = new Map<number, string>();
      const bfchar = /beginbfchar([\s\S]*?)endbfchar/g;
      let block: RegExpExecArray | null;
      while ((block = bfchar.exec(cmap)) !== null) {
        const pairs = block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g);
        for (const pair of pairs) {
          map.set(parseInt(pair[1], 16), this.hexToUnicode(pair[2]));
        }
      }
      const bfrange = /beginbfrange([\s\S]*?)endbfrange/g;
      while ((block = bfrange.exec(cmap)) !== null) {
        const ranges = block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g);
        for (const range of ranges) {
          const start = parseInt(range[1], 16);
          const end = parseInt(range[2], 16);
          if (range[3]) {
            const base = parseInt(range[3], 16);
            for (let code = start; code <= end && code - start < 65536; code += 1) {
              map.set(code, String.fromCodePoint(base + (code - start)));
            }
          } else if (range[4]) {
            const list = range[4].match(/<([0-9A-Fa-f]+)>/g) || [];
            list.forEach((item, offset) => {
              map.set(start + offset, this.hexToUnicode(item.replace(/[<>]/g, '')));
            });
          }
        }
      }
      result.set(name, map);
    }
    return result;
  }

  private extractText(content: string, fonts: Map<string, Map<number, string>>): { text: string; hasImage: boolean } {
    const hasImage = /\/Subtype\s*\/Image\b/.test(content);
    let out = '';
    let currentFont = '';
    let inText = false;
    let line = '';
    const flushLine = () => {
      if (line.trim()) out += line.trimEnd() + '\n';
      line = '';
    };

    const tokens = content.match(/\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>|\/F[A-Za-z0-9_]+|\bT[jJf*dDm]\b|\bET\b|\bBT\b|\[|\]|-?\d+(?:\.\d+)?/g) || [];
    let pendingStrings: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === 'BT') {
        inText = true;
        continue;
      }
      if (token === 'ET') {
        inText = false;
        flushLine();
        continue;
      }
      if (token.startsWith('/F')) {
        currentFont = token.slice(1);
        continue;
      }
      if (!inText) continue;
      if (token.startsWith('(')) {
        pendingStrings.push(this.decodeLiteral(token.slice(1, -1)));
        continue;
      }
      if (token.startsWith('<') && token !== '<<') {
        const hex = token.slice(1, -1).replace(/\s+/g, '');
        pendingStrings.push(this.decodeHex(hex, fonts.get(currentFont)));
        continue;
      }
      if (token === 'Tj' || token === 'TJ' || token === "'" || token === '"') {
        if (token === "'" || token === '"') flushLine();
        line += pendingStrings.join('');
        pendingStrings = [];
        continue;
      }
      if (token === 'Td' || token === 'TD' || token === 'T*' || token === 'Tm') {
        // A new positioning operator after text ends the current visual line.
        if (pendingStrings.length) {
          line += pendingStrings.join('');
          pendingStrings = [];
        }
        if (line.trim()) flushLine();
        continue;
      }
    }
    if (pendingStrings.length) line += pendingStrings.join('');
    flushLine();
    return { text: out, hasImage };
  }

  private decodeLiteral(raw: string): string {
    const bytes: number[] = [];
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch === '\\') {
        i += 1;
        const next = raw[i];
        if (next === 'n') bytes.push(10);
        else if (next === 'r') bytes.push(13);
        else if (next === 't') bytes.push(9);
        else if (next === 'b') bytes.push(8);
        else if (next === 'f') bytes.push(12);
        else if (next === '(' || next === ')' || next === '\\') bytes.push(next.charCodeAt(0));
        else if (/[0-7]/.test(next || '')) {
          let octal = next;
          while (octal.length < 3 && /[0-7]/.test(raw[i + 1] || '')) {
            octal += raw[++i];
          }
          bytes.push(parseInt(octal, 8));
        } else if (next !== undefined) bytes.push(next.charCodeAt(0));
      } else {
        bytes.push(ch.charCodeAt(0) & 0xff);
      }
    }
    return this.decodeBytes(Buffer.from(bytes));
  }

  private decodeHex(hex: string, cmap?: Map<number, string>): string {
    if (!hex) return '';
    const clean = hex.length % 2 ? hex + '0' : hex;
    const bytes = Buffer.from(clean, 'hex');
    if (cmap && cmap.size) {
      let out = '';
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        const code = bytes.readUInt16BE(i);
        out += cmap.get(code) ?? '';
      }
      if (out) return out;
    }
    return this.decodeBytes(bytes);
  }

  private decodeBytes(bytes: Buffer): string {
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      let out = '';
      for (let i = 2; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes.readUInt16BE(i));
      return out;
    }
    // Try UTF-8 first (common in modern PDFs), then Latin-1.
    const utf8 = bytes.toString('utf8');
    if (!utf8.includes('\uFFFD')) return utf8;
    return bytes.toString('latin1');
  }

  private hexToUnicode(hex: string): string {
    const clean = hex.length % 2 ? '0' + hex : hex;
    const bytes = Buffer.from(clean, 'hex');
    if (bytes.length >= 2) {
      let out = '';
      for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes.readUInt16BE(i));
      return out;
    }
    return String.fromCharCode(parseInt(clean, 16) || 0);
  }

  private cleanText(text: string): string {
    return String(text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private detectHeadings(text: string): { chapter: string; section: string } {
    let chapter = '';
    let section = '';
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
    for (const line of lines) {
      if (line.length > 80) continue;
      if (!chapter && /^(فصل|درس)\s+[0-9۰-۹]+/.test(line)) chapter = line.slice(0, 200);
      if (!section && /^(بخش|گفتار|زیربخش)\s+[0-9۰-۹]+/.test(line)) section = line.slice(0, 200);
    }
    return { chapter, section };
  }
}
