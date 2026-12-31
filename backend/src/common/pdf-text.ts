import zlib from 'node:zlib';

/**
 * A bounded, dependency-free PDF text extractor.
 *
 * It never executes or renders a PDF: it reads the object table, inflates
 * FlateDecode streams with a hard output cap, walks the page tree and reads
 * text operators (Tj/TJ/'/"). ToUnicode CMaps are honoured for Type0/Identity-H
 * fonts so Persian text encoded as glyph ids decodes back to Unicode; UTF-16BE
 * strings (with BOM) are decoded directly. Logical line order is preserved and
 * characters are never reversed, so RTL Persian text stays in reading order.
 *
 * A page with no extractable text and an image XObject is flagged `isScanned`
 * instead of pretending the document was read. Anything malformed throws a
 * controlled `PDF_*` error that the caller stores or reports.
 *
 * It lives here, not in one feature, because two independent features need the
 * *same* reading of the same bytes: the Content Studio reads uploaded books to
 * generate content, and CMQ grounds imported questions in the document the
 * teacher uploaded. Both must agree on what the file says.
 */

export interface PdfTextPage {
  pageNumber: number;
  text: string;
  isScanned: boolean;
  chapterTitle: string;
  sectionTitle: string;
}

export interface PdfTextResult {
  pageCount: number;
  pages: PdfTextPage[];
  /** True when every page is image-only and needs OCR. */
  needsOcr: boolean;
  /** Some pages had no extractable text while others did. */
  partial: boolean;
}

/** The largest PDF the API accepts anywhere. */
export const MAX_PDF_BYTES = 20 * 1024 * 1024;
/** Refuse pathological page trees before walking or extracting their streams. */
export const MAX_PDF_PAGES = 400;
/** Per-stream and aggregate decompressed byte budgets for one PDF extraction. */
export const MAX_PDF_STREAM_BYTES = 8 * 1024 * 1024;
export const MAX_PDF_DECODED_BYTES = 32 * 1024 * 1024;

interface DecodeBudget {
  remaining: number;
  cache: Map<number, string>;
}

interface PdfObject {
  id: number;
  body: string;
  stream: Buffer | null;
}

/**
 * Validates only the PDF envelope and size before bounded server-side parsing.
 *
 * PDF action dictionaries (JavaScript, Launch, OpenAction, attachments, etc.)
 * are never executed or rendered by this application. The shared extractor
 * reads a bounded set of text operators from private database bytes only.
 * Scanning the raw byte stream for action-name strings is unsafe as a gate:
 * those strings can appear in compressed streams, scanned metadata, examples,
 * or ordinary educational text and reject otherwise readable books.
 */
export function inspectPdfUpload(buffer: Buffer, maxBytes: number = MAX_PDF_BYTES): void {
  if (!buffer || buffer.length < 8) throw new Error('PDF_INVALID');
  if (buffer.length > maxBytes) throw new Error('PDF_TOO_LARGE');
  const head = buffer.subarray(0, 1024).toString('latin1');
  if (!head.includes('%PDF-')) throw new Error('PDF_INVALID');
  const raw = buffer.toString('latin1');
  if (!/%%EOF/.test(raw.slice(-2048))) throw new Error('PDF_INVALID');
}

/** Pure extraction over the bytes. Throws a controlled `PDF_*` error on a bad file. */
export function extractPdfText(buffer: Buffer, maxBytes: number = MAX_PDF_BYTES): PdfTextResult {
  inspectPdfUpload(buffer, maxBytes);
  const objects = readObjects(buffer);
  if (!objects.size) throw new Error('PDF_INVALID');

  const pageIds = pageOrder(objects);
  if (!pageIds.length) throw new Error('PDF_INVALID');
  // Do not extract hundreds or thousands of pages and only then discover that
  // CMQ will store at most 400. Reject before any content stream is inflated.
  if (pageIds.length > MAX_PDF_PAGES) throw new Error('PDF_TOO_MANY_PAGES');

  // One shared budget covers every content stream and every ToUnicode CMap in
  // the document. The cache prevents a shared font CMap from being charged and
  // decompressed once per page.
  const budget: DecodeBudget = { remaining: MAX_PDF_DECODED_BYTES, cache: new Map() };
  const pages: PdfTextPage[] = [];
  let currentChapter = '';
  let currentSection = '';
  let scannedCount = 0;

  for (let index = 0; index < pageIds.length; index += 1) {
    const pageObj = objects.get(pageIds[index]);
    if (!pageObj) continue;
    const contentIds = contentRefs(pageObj.body);
    const streams: string[] = [];
    for (const id of contentIds) {
      const obj = objects.get(id);
      if (obj && obj.stream) streams.push(decodeStream(obj, budget));
    }
    const fonts = fontMaps(objects, pageObj.body, budget);
    const { text } = extractText(streams.join('\n'), fonts);
    const cleaned = cleanText(text);
    const hasImage = pageHasImage(objects, pageObj.body) || /\/Subtype\s*\/Image\b/.test(streams.join('\n'));
    const isScanned = cleaned.length < 20 && hasImage;
    if (isScanned) scannedCount += 1;
    const headings = detectHeadings(cleaned);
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

// ------------------------------------------------------------ PDF internals

function readObjects(buffer: Buffer): Map<number, PdfObject> {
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
      stream = Buffer.from(body.slice(start, end), 'latin1');
    }
    map.set(id, { id, body: streamIndex >= 0 ? body.slice(0, streamIndex) : body, stream });
  }

  // PDF 1.5+ may store Catalog, Pages, Page and Font dictionaries inside
  // compressed /ObjStm containers. A regex over indirect objects alone never
  // sees those dictionaries, so otherwise-valid modern PDFs look like they
  // contain zero pages. Expand bounded Flate object streams before walking the
  // page tree. The stream is data only; no PDF actions are interpreted.
  const objectStreams = Array.from(map.values()).filter(
    (obj) => obj.stream && /\/Type\s*\/ObjStm\b/.test(obj.body)
  );
  // Enforce an aggregate expansion budget as well as a per-container limit;
  // otherwise many individually-small object streams could amplify one upload.
  let objectStreamBudget = MAX_PDF_DECODED_BYTES;
  for (const container of objectStreams) {
    if (objectStreamBudget <= 0) break;
    const countMatch = /\/N\s+(\d+)\b/.exec(container.body);
    const firstMatch = /\/First\s+(\d+)\b/.exec(container.body);
    if (!countMatch || !firstMatch || !container.stream) continue;
    const count = Number(countMatch[1]);
    const first = Number(firstMatch[1]);
    if (!Number.isSafeInteger(count) || count < 1 || count > 20000 ||
        !Number.isSafeInteger(first) || first < 0) continue;

    const expansionLimit = Math.min(MAX_PDF_STREAM_BYTES, objectStreamBudget);
    let decoded: Buffer;
    try {
      if (/\/FlateDecode\b/.test(container.body)) {
        decoded = zlib.inflateSync(container.stream, { maxOutputLength: expansionLimit });
      } else if (!/\/Filter\b/.test(container.body)) {
        if (container.stream.length > expansionLimit) continue;
        decoded = container.stream;
      } else {
        continue;
      }
    } catch {
      continue;
    }
    if (decoded.length > expansionLimit || first > decoded.length) continue;
    objectStreamBudget -= decoded.length;
    const header = decoded.subarray(0, first).toString('latin1').trim();
    const pairs = header.match(/\d+\s+\d+/g) || [];
    if (pairs.length < count) continue;
    const entries = pairs.slice(0, count).map((pair) => {
      const values = pair.split(/\s+/).map(Number);
      return { id: values[0], offset: values[1] };
    });
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const nextOffset = entries[index + 1]?.offset ?? (decoded.length - first);
      if (!Number.isSafeInteger(entry.id) || entry.id < 1 ||
          !Number.isSafeInteger(entry.offset) || entry.offset < 0 ||
          nextOffset < entry.offset || first + nextOffset > decoded.length ||
          map.has(entry.id)) continue;
      const body = decoded.subarray(first + entry.offset, first + nextOffset).toString('latin1').trim();
      if (body) map.set(entry.id, { id: entry.id, body, stream: null });
    }
  }
  return map;
}

function decodeStream(obj: PdfObject, budget: DecodeBudget): string {
  if (!obj.stream) return '';
  const cached = budget.cache.get(obj.id);
  if (cached !== undefined) return cached;
  const dict = obj.body;
  if (/\/Subtype\s*\/Image\b/.test(dict)) {
    budget.cache.set(obj.id, '');
    return '';
  }
  const limit = Math.min(MAX_PDF_STREAM_BYTES, budget.remaining);
  if (limit <= 0) {
    budget.cache.set(obj.id, '');
    return '';
  }
  let data = obj.stream;
  if (/\/FlateDecode\b/.test(dict)) {
    try {
      data = zlib.inflateSync(data, { maxOutputLength: limit });
    } catch {
      try {
        data = zlib.inflateRawSync(data, { maxOutputLength: limit });
      } catch {
        // A stream exceeding either budget is skipped, never partially decoded.
        budget.cache.set(obj.id, '');
        return '';
      }
    }
  } else if (/\/Filter\b/.test(dict) && !/\/ASCIIHexDecode\b/.test(dict)) {
    // Unknown/unsupported filters are skipped rather than misread.
    if (!/\/FlateDecode\b/.test(dict)) {
      budget.cache.set(obj.id, '');
      return '';
    }
  }
  if (data.length > limit) {
    budget.cache.set(obj.id, '');
    return '';
  }
  budget.remaining -= data.length;
  const decoded = data.toString('latin1');
  budget.cache.set(obj.id, decoded);
  return decoded;
}

function pageOrder(objects: Map<number, PdfObject>): number[] {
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

function pageHasImage(objects: Map<number, PdfObject>, pageBody: string): boolean {
  const xobject = /\/XObject\s*<<([\s\S]*?)>>/.exec(pageBody);
  if (!xobject) return false;
  const refs = xobject[1].match(/(\d+)\s+\d+\s+R/g) || [];
  for (const ref of refs) {
    const obj = objects.get(Number(ref.split(/\s+/)[0]));
    if (obj && /\/Subtype\s*\/Image\b/.test(obj.body)) return true;
  }
  return false;
}

function contentRefs(body: string): number[] {
  const contents = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(body);
  if (!contents) return [];
  const refs = contents[1].match(/(\d+)\s+\d+\s+R/g) || [];
  return refs.map((ref) => Number(ref.split(/\s+/)[0]));
}

function fontMaps(objects: Map<number, PdfObject>, pageBody: string, budget: DecodeBudget): Map<string, Map<number, string>> {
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
    const cmap = decodeStream(cmapObj, budget);
    const map = new Map<number, string>();
    const bfchar = /beginbfchar([\s\S]*?)endbfchar/g;
    let block: RegExpExecArray | null;
    while ((block = bfchar.exec(cmap)) !== null) {
      const pairs = block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g);
      for (const pair of pairs) {
        map.set(parseInt(pair[1], 16), hexToUnicode(pair[2]));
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
            map.set(start + offset, hexToUnicode(item.replace(/[<>]/g, '')));
          });
        }
      }
    }
    result.set(name, map);
  }
  return result;
}

function extractText(content: string, fonts: Map<string, Map<number, string>>): { text: string; hasImage: boolean } {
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
      pendingStrings.push(decodeLiteral(token.slice(1, -1)));
      continue;
    }
    if (token.startsWith('<') && token !== '<<') {
      const hex = token.slice(1, -1).replace(/\s+/g, '');
      pendingStrings.push(decodeHex(hex, fonts.get(currentFont)));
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

function decodeLiteral(raw: string): string {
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
  return decodeBytes(Buffer.from(bytes));
}

function decodeHex(hex: string, cmap?: Map<number, string>): string {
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
  return decodeBytes(bytes);
}

function decodeBytes(bytes: Buffer): string {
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

function hexToUnicode(hex: string): string {
  const clean = hex.length % 2 ? '0' + hex : hex;
  const bytes = Buffer.from(clean, 'hex');
  if (bytes.length >= 2) {
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes.readUInt16BE(i));
    return out;
  }
  return String.fromCharCode(parseInt(clean, 16) || 0);
}

function cleanText(text: string): string {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function detectHeadings(text: string): { chapter: string; section: string } {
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
