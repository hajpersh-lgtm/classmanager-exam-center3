'use strict';
/*
 * Content duplicate detection — the pure rules.
 *
 * Exact duplicates are decided by the canonical JSON of the content, so the
 * same question with Arabic/Persian spelling noise, a different key order or a
 * different filing still hashes the same. Similar content is measured by token
 * overlap and is never withdrawn automatically.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM } = require('./support/harness');

const D = CM.dedup;

test('dedup — Persian spelling noise does not make a different text', () => {
  assert.equal(D.normalize('حاصل ۲+۲ چند است؟'), D.normalize('حاصل ۲ + ۲ چند است'));
  assert.equal(D.normalize('كتاب'), D.normalize('کتاب'), 'Arabic kaf and Persian kaf are the same word');
  assert.equal(D.normalize('يک'), D.normalize('یک'), 'Arabic yeh and Persian yeh are the same word');
  assert.equal(D.normalize('آزمونِ  رسمی'), D.normalize('آزمون رسمی'), 'diacritics are ignored');
  assert.notEqual(D.normalize('حاصل ۲+۲ چند است؟'), D.normalize('حاصل ۳+۳ چند است؟'));
});

test('dedup — canonical JSON ignores key order and normalizes text', () => {
  const left = { text: 'حاصل ۲+۲ چند است؟', options: ['۳', '۴'], correct: 1 };
  const right = { correct: 1, options: ['۳', '۴'], text: 'حاصل ۲ + ۲ چند است' };
  assert.equal(D.canonicalJson(left), D.canonicalJson(right));

  const reordered = { b: 2, a: 1 };
  assert.equal(D.canonicalJson(reordered), D.canonicalJson({ a: 1, b: 2 }));
  assert.notEqual(D.canonicalJson({ a: 1 }), D.canonicalJson({ a: 2 }));
});

test('dedup — similarity is token overlap, and only near content is reported', () => {
  const base = 'پایتخت ایران کدام شهر است و در کدام استان قرار دارد';
  assert.equal(D.similarity(base, base), 1);
  assert.equal(D.similarity(base, ''), 0);

  const almost = base.replace('کدام', 'چه');
  const score = D.similarity(base, almost);
  assert.ok(score >= D.SIMILAR_THRESHOLD, 'one changed word still counts as similar: ' + score);
  assert.equal(D.classifySimilarity(score), 'similar');

  const unrelated = D.similarity(base, 'معادله درجه دوم را حل کنید و ریشه‌ها را بنویسید');
  assert.equal(D.classifySimilarity(unrelated), '');
});

test('dedup — labels and the audit sentence name both sides and the metric', () => {
  assert.equal(D.kindLabel('game'), 'بازی');
  assert.equal(D.matchLabel('exact'), 'تکراری دقیق');
  assert.equal(D.statusLabel('auto_withdrawn'), 'از بانک عمومی خارج شد');
  assert.equal(D.statusTone('reported'), 'violet');

  const sentence = D.findingSentence({
    kind: 'exam',
    matchType: 'similar',
    score: 0.87,
    canonicalTitle: 'آزمون ریاضی',
    duplicateTitle: 'آزمون ریاضی ۲'
  });
  assert.match(sentence, /آزمون/);
  assert.match(sentence, /۸۷|87/, 'the score is shown');
  assert.match(sentence, /آزمون ریاضی/);
});
