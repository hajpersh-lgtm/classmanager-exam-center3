'use strict';
/*
 * Shared game bank — the pure helpers the browser uses for the bank query,
 * provenance and update wording. The server owns the rules; these tests keep
 * the client from drifting away from them.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM } = require('./support/harness');

const SG = CM.sharedGames;

test('shared games — the bank query drops empty filters', () => {
  assert.equal(SG.buildQuery({}), '');
  assert.equal(SG.buildQuery({ grade: '', subject: '  ' }), '');
  const query = SG.buildQuery({ search: 'جمع', grade: 'ششم', topic: 'کسرها', type: 'mcq', scope: 'shared' });
  assert.match(query, /^\?/);
  assert.match(query, /search=%D8%AC%D9%85%D8%B9/);
  assert.match(query, /grade=%D8%B4%D8%B4%D9%85/);
  assert.match(query, /scope=shared/);
  assert.match(query, /type=mcq/);
});

test('shared games — provenance keeps the designer name and the received version', () => {
  assert.equal(SG.originLabel({}), '');
  const label = SG.originLabel({ originGameId: 'g-1', originDesignerName: 'سارا کریمی', originVersion: 2 });
  assert.match(label, /سارا کریمی/);
  assert.match(label, /۲/, 'the version is shown in Persian digits');
});

test('shared games — update wording and tones', () => {
  assert.equal(SG.updateStatusLabel('pending'), 'در انتظار تصمیم');
  assert.equal(SG.updateStatusTone('accepted'), 'green');
  const notice = SG.updateNotice({ toVersion: 3, gameTitle: 'بازی جمع', designerName: 'سارا' });
  assert.match(notice, /بازی جمع/);
  assert.match(notice, /۳/);
  assert.match(notice, /سارا/);
});

test('shared games — a duplicate is explained, an active game is not', () => {
  assert.equal(SG.duplicateNotice({ publicationState: 'active' }), '');
  const notice = SG.duplicateNotice({ publicationState: 'duplicate' });
  assert.match(notice, /خارج/);
  assert.match(notice, /حفظ/);
});

test('shared games — game type labels come from the one engine', () => {
  assert.equal(SG.typeLabel('mcq'), CM.gameEngine.typeLabel('mcq'));
  assert.equal(SG.typeLabel('html5'), 'بازی HTML5 (بارگذاری‌شده)');
});
