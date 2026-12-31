import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { extractPdfText } from '../common/pdf-text';

function objectStreamPdf(): Buffer {
  const embedded = [
    '1 0 << /Type /Catalog /Pages 2 0 R >>',
    '2 0 << /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '3 0 << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '4 0 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  let offset = 0;
  const offsets: number[] = [];
  const bodies: string[] = [];
  for (const item of embedded) {
    const split = item.indexOf(' ');
    const body = item.slice(split + 1);
    offsets.push(offset);
    bodies.push(body);
    offset += Buffer.byteLength(body + ' ', 'latin1');
  }
  const header = embedded.map((item, index) => {
    const id = item.slice(0, item.indexOf(' '));
    return id + ' ' + offsets[index];
  }).join(' ') + ' ';
  const first = Buffer.byteLength(header, 'latin1');
  const payload = Buffer.from(header + bodies.map((body) => body + ' ').join(''), 'latin1');
  const compressed = deflateSync(payload);
  const content = 'BT /F1 12 Tf 72 720 Td (Object stream extraction works) Tj ET';
  const pdf = [
    '%PDF-1.5',
    '5 0 obj',
    `<< /Length ${content.length} >>`,
    'stream',
    content,
    'endstream',
    'endobj',
    '10 0 obj',
    `<< /Type /ObjStm /N ${embedded.length} /First ${first} /Filter /FlateDecode /Length ${compressed.length} >>`,
    'stream',
    compressed.toString('latin1'),
    'endstream',
    'endobj',
    'trailer',
    '<< /Root 1 0 R >>',
    '%%EOF'
  ].join('\\n');
  return Buffer.from(pdf, 'latin1');
}

test('extracts pages whose dictionaries are stored in a compressed PDF object stream', () => {
  const result = extractPdfText(objectStreamPdf());
  assert.equal(result.pageCount, 1);
  assert.match(result.pages[0].text, /Object stream extraction works/);
  assert.equal(result.pages[0].isScanned, false);
});
