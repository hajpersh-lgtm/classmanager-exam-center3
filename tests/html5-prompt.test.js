'use strict';
/* The AI prompt generator must describe the protocol the app actually accepts. */
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../src/core/html5-prompt.js');

test('the prompt embeds the real bridge channel and version', () => {
  const prompt = P.buildPrompt({ subject: 'ریاضی', grade: 'هفتم' });
  assert.equal(P.CHANNEL, 'xdars-game');
  assert.equal(P.BRIDGE_VERSION, 1);
  assert.match(prompt, /channel: 'xdars-game'/);
  assert.match(prompt, /version: 1/);
  for (const type of ['game_ready', 'game_started', 'game_progress', 'game_completed', 'game_score', 'game_error']) {
    assert.ok(prompt.includes(type), 'the prompt mentions ' + type);
  }
});

test('the prompt describes the ZIP structure and the entry file', () => {
  const prompt = P.buildPrompt({});
  assert.match(prompt, /index\.html/);
  assert.match(prompt, /ZIP/);
  assert.match(prompt, /مسیرهای نسبی/);
});

test('a Persian game asks for RTL and Persian UI', () => {
  const prompt = P.buildPrompt({ language: 'فارسی' });
  assert.match(prompt, /dir="rtl"/);
  assert.match(prompt, /فارسی/);
});

test('a scoreless prompt never asks for a score', () => {
  const prompt = P.buildPrompt({ scoring: 'none' });
  assert.match(prompt, /بدون امتیاز/);
  assert.ok(prompt.includes('بدون score'));
});

test('a self-reported prompt explains that the score is not verified', () => {
  const prompt = P.buildPrompt({ scoring: 'self_reported' });
  assert.match(prompt, /خودگزارش‌شده/);
  assert.match(prompt, /تأییدشده/);
  assert.ok(prompt.includes('Xdars.completed({ score'));
});

test('teacher fields appear in the generated prompt', () => {
  const prompt = P.buildPrompt({
    subject: 'علوم',
    grade: 'پایهٔ هشتم',
    topic: 'فتوسنتز',
    objective: 'دانش‌آموز مراحل فتوسنتز را توضیح دهد.',
    idea: 'بازی مرتب‌کردن مراحل',
    difficulty: 'آسان',
    durationMinutes: 7
  });
  assert.match(prompt, /علوم/);
  assert.match(prompt, /پایهٔ هشتم/);
  assert.match(prompt, /فتوسنتز/);
  assert.match(prompt, /مراحل فتوسنتز/);
  assert.match(prompt, /مرتب‌کردن مراحل/);
  assert.match(prompt, /آسان/);
  assert.match(prompt, /۷|7/);
});

test('the prompt forbids secrets and external APIs', () => {
  const prompt = P.buildPrompt({});
  assert.match(prompt, /رمز|کلید|توکن/);
  assert.match(prompt, /API/);
});
