import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { shared } from '../shared/engine';

const H = shared.html5Package;
const G = shared.gameEngine;

// The ZIP writer lives in the repository test support folder (shared with the
// frontend suite); the compiled test runs from backend/dist/test.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildZip, entry } = require(path.resolve(__dirname, '../../../tests/support/zip.js'));

const BRIDGE_HTML = [
  '<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width"></head><body><script>',
  'window.parent.postMessage({ channel: "xdars-game", version: 1, type: "game_completed" }, "*");',
  '</script></body></html>'
].join('\n');

test('the API uses the same package validator as the browser', async () => {
  const zip = buildZip([entry('index.html', BRIDGE_HTML), entry('assets/a.js', 'x=1;')]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(report.ok, true);
  assert.equal(report.entryPath, 'index.html');
  const files = H.extractable(report, (await H.readFiles(zip)).files);
  assert.equal(files.length, 2);
  assert.ok(files.every((file: any) => !H.pathProblem(file.path)));
});

test('the validator rejects traversal entries in the API too', async () => {
  const zip = buildZip([entry('index.html', BRIDGE_HTML), entry('../../escape.js', 'x=1;')]);
  const report = await H.inspect(zip, { kind: 'zip', resultMode: 'self_reported' });
  assert.equal(report.ok, false);
  assert.ok(report.checks.some((check: any) => check.id === 'unsafe_paths' && check.status === 'failed'));
});

test('an html5 snapshot keeps its format, package and result mode', () => {
  const snapshot = G.buildSnapshot({
    id: 'game-1',
    type: 'html5',
    format: 'html5',
    packageId: '11111111-1111-4111-8111-111111111111',
    resultMode: 'self_reported',
    entryPath: 'index.html',
    title: 'بازی',
    settings: {},
    content: { stages: [] }
  });
  assert.equal(snapshot.format, 'html5');
  assert.equal(snapshot.resultMode, 'self_reported');
  assert.equal(snapshot.packageId, '11111111-1111-4111-8111-111111111111');
  assert.equal(snapshot.entryPath, 'index.html');
  const student = G.toStudentSnapshot(snapshot);
  assert.equal(student.format, 'html5');
  assert.equal(student.resultMode, 'self_reported');
  assert.equal(G.typeLabel('html5').length > 0, true);
});

test('a native snapshot keeps the server-verified mode', () => {
  const snapshot = G.buildSnapshot({ type: 'mcq', content: { stages: [] }, settings: {} });
  assert.equal(snapshot.format, 'native');
  assert.equal(snapshot.resultMode, 'server_verified');
});
