'use strict';
/*
 * A question's picture in a CMQ package.
 *
 * A question that needs a diagram and arrives without one is the question a
 * student cannot answer, so the package is asked to say so (`imageNeeded`) and
 * the review reports the gap instead of importing it silently. The teacher's
 * own alternative text (`assets: [{ path, alt }]`) travels with the picture all
 * the way to the student's page, so the image is never unlabelled.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM } = require('./support/harness');
const { buildZip, entry } = require('./support/zip');

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f5f0000000049454e44ae426082',
  'hex'
);

function manifest(overrides) {
  return Object.assign({
    format: 'classmanager-cmq',
    schemaVersion: '1.0.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'test-suite',
    source: { fileName: 'riazi.pdf', pageCount: 2, subject: 'ریاضی', grade: 'ششم', language: 'fa' },
    questionCount: 1
  }, overrides || {});
}

function question(overrides) {
  return Object.assign({
    id: 'q-001',
    number: '1',
    type: 'single_choice',
    text: 'در شکل زیر، اندازهٔ زاویهٔ $\\angle A$ چند درجه است؟',
    options: [{ id: 'a', text: '۳۰' }, { id: 'b', text: '۴۵' }, { id: 'c', text: '۶۰' }],
    answer: { value: 'b', provenance: 'explicit' },
    score: 1,
    difficulty: 'medium',
    subject: 'ریاضی',
    confidence: { overall: 0.9, text: 0.9, options: 0.9, answer: 0.9, score: 0.9 }
  }, overrides || {});
}

function pack(extra, questionOverrides) {
  const questions = { format: 'classmanager-cmq', schemaVersion: '1.0.0', questions: [question(questionOverrides)] };
  return buildZip([
    entry('manifest.json', JSON.stringify(manifest())),
    entry('questions.json', JSON.stringify(questions))
  ].concat(extra || []));
}

const codesOf = (draft) => (draft.warnings || []).map((row) => row.code);

test('the teacher’s alternative text travels with the picture and into the server payload', async () => {
  const result = await CM.CMQ.validatePackage(pack(
    [entry('assets/angle.png', PNG)],
    { assets: [{ path: 'assets/angle.png', alt: '  مثلث  با   زاویهٔ ۴۵ درجه ' }] }
  ));
  assert.equal(result.ok, true);
  const draft = result.questions[0];
  assert.equal(draft.assets.length, 1);
  assert.equal(draft.assets[0].path, 'assets/angle.png');
  assert.equal(draft.assets[0].alt, 'مثلث با زاویهٔ ۴۵ درجه', 'one plain line, exactly as the teacher wrote it');

  const payload = CM.CMQ.toServerPayload(draft, {});
  assert.equal(payload.assets.length, 1);
  assert.equal(payload.assets[0].alt, 'مثلث با زاویهٔ ۴۵ درجه');
  // The shared asset map is not mutated by one question's own alt text.
  assert.equal(result.assets.get('assets/angle.png').alt, undefined);
});

test('an alternative text is bounded like the server bounds it', async () => {
  const result = await CM.CMQ.validatePackage(pack(
    [entry('assets/angle.png', PNG)],
    { assets: [{ path: 'assets/angle.png', alt: 'ط'.repeat(500) }] }
  ));
  assert.equal(result.questions[0].assets[0].alt.length, 200);
});

test('a question that states it needs a picture but carries none is reported in the review', async () => {
  const result = await CM.CMQ.validatePackage(pack([], { imageNeeded: true }));
  assert.equal(result.ok, true, 'the package still imports; the gap is a review item');
  const draft = result.questions[0];
  assert.ok(codesOf(draft).indexOf('ASSET_REQUIRED_MISSING') >= 0, 'the missing picture is named: ' + codesOf(draft).join(','));
  const row = draft.warnings.find((item) => item.code === 'ASSET_REQUIRED_MISSING');
  assert.match(row.message, /تصویر یا نمودار نیاز دارد/);
});

test('a question that needs a picture and carries it says nothing', async () => {
  const result = await CM.CMQ.validatePackage(pack(
    [entry('assets/angle.png', PNG)],
    { imageNeeded: true, assets: [{ path: 'assets/angle.png', alt: 'زاویه' }] }
  ));
  assert.equal(result.ok, true);
  assert.equal(codesOf(result.questions[0]).indexOf('ASSET_REQUIRED_MISSING'), -1);
});

test('a question that never claimed to need a picture is not nagged', async () => {
  const result = await CM.CMQ.validatePackage(pack([]));
  assert.equal(codesOf(result.questions[0]).indexOf('ASSET_REQUIRED_MISSING'), -1);
});

test('a picture the package names but does not carry still marks the question invalid', async () => {
  const result = await CM.CMQ.validatePackage(pack([], { assets: [{ path: 'assets/gone.png', alt: 'زاویه' }] }));
  const draft = result.questions[0];
  assert.equal(draft.assets.length, 0, 'a missing file is never invented');
  assert.ok(codesOf(draft).indexOf('ASSET_MISSING') >= 0, 'the missing file is named: ' + codesOf(draft).join(','));
  assert.equal(draft.status, 'invalid', 'and the question can not be approved as it stands');
});
