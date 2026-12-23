import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContentEvidence } from '../modules/questions/cmq-source-verify';

/**
 * The server-side content verdict of a grouped true/false question.
 *
 * A grouped question states several claims at once, and its instruction line
 * says nothing about them. If only the question text were matched, a package
 * could ship statements invented outside the document and still be recorded as
 * `verified`. These tests pin the per-statement evidence the server now
 * computes from the extraction it made of the uploaded file.
 */

const FILE_HASH = 'a'.repeat(64);

function source() {
  return {
    documentId: 'doc-0001',
    fileHash: FILE_HASH,
    fileName: 'jozve.pdf',
    extractionStatus: 'complete',
    pageCount: 1,
    pages: [
      { page: 1, text: 'فصل دوم: جمع و تفریق. در این فصل جمع عددهای طبیعی را تمرین می‌کنیم.' }
    ]
  };
}

function groupedDraft(statements: Array<Record<string, any>>) {
  return {
    type: 'tf',
    text: 'فصل دوم: جمع و تفریق.',
    options: [],
    correct: null,
    correctIndexes: [],
    statements,
    points: 1,
    grade: 'ششم',
    subject: 'ریاضی',
    chapter: 'فصل دوم: جمع و تفریق',
    difficulty: 'آسان',
    explanation: '',
    mediaUrl: '',
    assets: [],
    warnings: []
  };
}

test('the server grounds every statement of a grouped question on its own', () => {
  const evidence = buildContentEvidence(
    groupedDraft([
      { id: 's-1', text: 'در این فصل جمع عددهای طبیعی را تمرین می‌کنیم.', correct: true, points: 0.5 },
      { id: 's-2', text: 'پایتخت استرالیا کانبرا است.', correct: false, points: 0.5 }
    ]),
    { page: 1, sourceProvenance: 'explicit' },
    source(),
    FILE_HASH
  );

  assert.equal(evidence.statements.length, 2, 'one evidence row per statement');
  assert.deepEqual(evidence.statements.map((row) => row.state), ['matched', 'missing']);
  assert.equal(evidence.statements[1].text, 'پایتخت استرالیا کانبرا است.');
  assert.ok(
    evidence.reasons.some((row) => row.code === 'CONTENT_STATEMENT_NOT_IN_SOURCE'),
    'an invented statement is named as unsourced'
  );
  assert.equal(evidence.verdict, 'rejected');
  assert.equal(evidence.answer && evidence.answer.state, 'missing', 'the answer evidence is the statements\' evidence');
});

test('a grouped question whose statements are all in the source is verified', () => {
  const evidence = buildContentEvidence(
    groupedDraft([
      { id: 's-1', text: 'فصل دوم: جمع و تفریق.', correct: true, points: 0.5 },
      { id: 's-2', text: 'در این فصل جمع عددهای طبیعی را تمرین می‌کنیم.', correct: true, points: 0.5 }
    ]),
    { page: 1, sourceProvenance: 'explicit' },
    source(),
    FILE_HASH
  );

  assert.equal(evidence.verdict, 'verified');
  assert.deepEqual(evidence.statements.map((row) => row.state), ['matched', 'matched']);
  assert.equal(evidence.answer && evidence.answer.state, 'matched');
  assert.equal(
    evidence.reasons.some((row) => row.code.indexOf('CONTENT_STATEMENT') === 0),
    false,
    'a grounded statement raises no statement reason'
  );
});

test('a plain single true/false question keeps its own answer evidence', () => {
  const evidence = buildContentEvidence(
    {
      type: 'tf',
      text: 'فصل دوم: جمع و تفریق.',
      options: [],
      correct: true,
      correctIndexes: [],
      points: 1,
      grade: 'ششم',
      subject: 'ریاضی',
      chapter: 'فصل دوم: جمع و تفریق',
      difficulty: 'آسان',
      explanation: '',
      mediaUrl: '',
      assets: [],
      warnings: []
    },
    { page: 1, sourceProvenance: 'explicit' },
    source(),
    FILE_HASH
  );

  assert.deepEqual(evidence.statements, []);
  assert.equal(evidence.answer && evidence.answer.state, 'matched');
  assert.equal(evidence.verdict, 'verified');
});
