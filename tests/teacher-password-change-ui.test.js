'use strict';
/*
 * Teacher workspace — the «تغییر رمز عبور» card.
 *
 * The card is presentation only: the API (`POST /auth/password`) owns the
 * current-password check, the eight-character floor and the session revocation,
 * and its tests live in backend/src/test/teacher-password-change.test.ts. What
 * this file pins is the screen's own contract, because a silent change there is
 * invisible until a teacher cannot change their password:
 *
 *  - three fields — current, new, repeat — each with a reveal control;
 *  - the form refuses an empty field, a new password under eight characters and
 *    a repeat that does not match, before it sends anything;
 *  - the request is the session-scoped account route and carries only the two
 *    password values: no account id, so the screen cannot address someone else;
 *  - success is stated in words, and a failure is shown inline;
 *  - the card is reachable from the settings screen and the security screen.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src', 'ui', 'server-teacher.js'), 'utf8');

/** The `accountSecurityCard()` function body, so assertions stay inside it. */
function cardSource() {
  const start = source.indexOf('function accountSecurityCard()');
  assert.ok(start > 0, 'the account security card exists');
  const end = source.indexOf('async function renderSettings(body)', start);
  assert.ok(end > start, 'the card is defined before the settings screen');
  return source.slice(start, end);
}

test('the card offers the three password fields, each with a reveal control', () => {
  const card = cardSource();
  assert.match(card, /placeholder: 'رمز عبور فعلی'/, 'the current password field exists');
  assert.match(card, /placeholder: 'رمز عبور جدید'/, 'the new password field exists');
  assert.match(card, /placeholder: 'تکرار رمز عبور جدید'/, 'the repeat field exists');

  ['currentPassword', 'newPassword', 'confirmPassword'].forEach((name) => {
    assert.match(card, new RegExp(`const ${name} = D\\.input\\(\\{ type: 'password'`), `${name} is a password input`);
    assert.match(card, new RegExp(`D\\.passwordToggle\\(${name}\\)`), `${name} can be revealed`);
  });
  assert.equal(
    (card.match(/D\.passwordToggle\(/g) || []).length,
    3,
    'every password field is wrapped, and nothing else is'
  );
});

test('the form validates emptiness, length and the repeat before it sends', () => {
  const card = cardSource();
  assert.match(card, /if \(!currentPassword\.value \|\| !newPassword\.value \|\| !confirmPassword\.value\)/, 'empty fields are refused');
  assert.match(card, /if \(newPassword\.value\.length < 8\)/, 'the eight-character floor is checked');
  assert.match(card, /if \(newPassword\.value !== confirmPassword\.value\)/, 'the repeat is compared');

  // Each refusal returns before the request: the POST comes after every guard.
  const postAt = card.indexOf("client().post('/auth/password'");
  assert.ok(postAt > 0, 'the card posts to the account password route');
  [
    'if (!currentPassword.value || !newPassword.value || !confirmPassword.value)',
    'if (newPassword.value.length < 8)',
    'if (newPassword.value !== confirmPassword.value)'
  ].forEach((guard) => {
    const at = card.indexOf(guard);
    assert.ok(at > 0 && at < postAt, `${guard} runs before the request`);
    assert.match(card.slice(at, postAt), /return;/, `${guard} returns before the request`);
  });
});

test('the request is the session-scoped route and carries only the two passwords', () => {
  const card = cardSource();
  const post = card.match(/client\(\)\.post\('\/auth\/password', \{([^}]*)\}\)/);
  assert.ok(post, 'the account route is called');
  const body = post[1].replace(/\s+/g, ' ');
  assert.match(body, /currentPassword: currentPassword\.value/, 'the current password is sent');
  assert.match(body, /newPassword: newPassword\.value/, 'the new password is sent');
  assert.equal(/userId|studentId|accountId|email|id:/.test(body), false, 'no account id travels with the request');
});

test('success and failure are both stated, and nothing is logged', () => {
  const card = cardSource();
  assert.match(card, /D\.toast\('رمز عبور با موفقیت تغییر کرد\.', 'success'\)/, 'the success message is the expected sentence');
  assert.match(card, /errorHost\.appendChild\(D\.notice\(/, 'a failure is shown inline');
  assert.match(card, /error && error\.message/, "the server's own message reaches the teacher");
  assert.equal(/console\.(log|warn|error|info)/.test(card), false, 'no password value is ever logged');
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(card), false, 'the card builds nodes with text, never with HTML');
  assert.match(card, /currentPassword\.value = '';[\s\S]*newPassword\.value = '';[\s\S]*confirmPassword\.value = '';/, 'the fields are cleared after a successful change');
});

test('the card is reachable from the settings screen and the security screen', () => {
  assert.match(source, /accountSecurityCard\(\),\n/, 'the settings screen draws the card');
  assert.match(source, /body\.appendChild\(accountSecurityCard\(\)\)/, 'the security screen draws the card too');
  assert.match(source, /\['security', 'امنیت حساب', 'shield'\]/, 'the sidebar offers the security screen');
});

test('the teacher card does not touch the student reset path', () => {
  const card = cardSource();
  assert.equal(card.includes('/auth/student/password'), false, 'a student route is not part of the teacher card');
  assert.equal(card.includes('students'), false, 'no student record is reachable from the card');
});
