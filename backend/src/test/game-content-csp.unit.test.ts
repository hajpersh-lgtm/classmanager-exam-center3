import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gameContentCsp } from '../modules/games/game-packages.controller';

const repoRoot = path.resolve(__dirname, '../../..');

/**
 * R10-L6 / R11 — the sandboxed game document gets its own policy. The origin it
 * may load from is the deployment's configured `APP_ORIGIN`, never the request's
 * Host header: a client-chosen Host (DNS rebinding, a rewriting proxy) must not
 * be able to add an origin of its choosing to `default-src`.
 */
test('the game document policy is built from the configured origin', () => {
  const policy = gameContentCsp('https://exam.xdars.ir');
  assert.match(policy, /^sandbox allow-scripts /, 'the document stays sandboxed');
  assert.ok(policy.includes('default-src https://exam.xdars.ir data: blob:'), policy);
  assert.ok(policy.includes("connect-src 'none'"), 'the game cannot call the network');
  assert.ok(policy.includes("object-src 'none'"), policy);
  assert.ok(policy.includes("base-uri 'none'"), policy);
  assert.ok(policy.includes("form-action 'none'"), policy);
  assert.ok(policy.includes("frame-ancestors 'self'"), policy);
  assert.equal(/allow-same-origin/.test(policy), false, 'the sandbox must never regain the application origin');
});

test('every configured origin is allowed and nothing else', () => {
  const policy = gameContentCsp('https://exam.xdars.ir,https://api.exam.xdars.ir');
  assert.ok(policy.includes('https://exam.xdars.ir https://api.exam.xdars.ir'), policy);
  assert.equal(policy.includes('evil.example'), false);
});

test('an empty or hostile origin list cannot widen the policy', () => {
  assert.ok(gameContentCsp('').includes("default-src 'self' data: blob:"));
  for (const hostile of [
    'https://exam.xdars.ir; script-src *',
    'https://exam.xdars.ir\r\nX-Injected: 1',
    '*',
    'https://exam.xdars.ir/path',
    "https://exam.xdars.ir' 'unsafe-eval"
  ]) {
    const policy = gameContentCsp(hostile);
    assert.equal(policy.includes('*'), false, hostile);
    assert.equal(policy.includes('\r'), false, hostile);
    assert.equal(policy.includes('\n'), false, hostile);
    assert.equal(policy.split('; ').length, 7, 'the directive list must keep exactly its seven entries: ' + hostile);
  }
});

test('the content route never reads the request Host header', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'backend/src/modules/games/game-packages.controller.ts'), 'utf8');
  assert.equal(/headers\.host/.test(source), false, 'the game CSP must not be derived from Host');
  assert.match(source, /gameContentCsp\(config\.appOrigin\)/);
});
