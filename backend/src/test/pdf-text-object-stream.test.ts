import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { extractPdfText } from '../common/pdf-text';

function objectStreamPdf(): Buffer {
  const embedded = [
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>' },
    { id: 4, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' }
  ];
  let offset = 0;
  const offsets: number[] = [];
  for (const item of embedded) {
    offsets.push(offset);
    offset += Buffer.byteLength(item.body + ' ', 'latin1');
  }
  const header = embedded.map((item, index) => item.id + ' ' + offsets[index]).join(' ') + ' ';
  const first = Buffer.byteLength(header, 'latin1');
  const payload = Buffer.from(header + embedded.map((item) => item.body + ' ').join(''), 'latin1');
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
