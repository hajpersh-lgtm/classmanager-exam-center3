'use strict';
/*
 * ZIP path handling of a CMQ package.
 *
 * A real teacher hit «مسیر «assets/» تلاش برای خروج از پوشه بسته دارد»: a ZIP
 * that carries the empty `assets/` directory entry was rejected as a traversal
 * attempt, because the trailing slash split into an empty path segment. The
 * directory marker is not a path segment — these tests pin that, and they pin
 * every hostile path that must still be refused, so the fix can never become a
 * way around the hardening.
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
    text: 'حاصل ۲+۲ چند است؟',
    options: [{ id: 'a', text: '۳' }, { id: 'b', text: '۴' }, { id: 'c', text: '۵' }],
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

function codes(result) {
  return result.errors.map((row) => row.code);
}

function assertRejected(result, code, label) {
  assert.equal(result.ok, false, label + ' must be rejected');
  assert.ok(codes(result).indexOf(code) >= 0, label + ' must be reported as ' + code + ', got ' + codes(result).join(','));
}

// ------------------------------------------------------ directories are fine
test('an empty assets/ directory entry is not a traversal attempt', async () => {
  const result = await CM.CMQ.validatePackage(pack([entry('assets/', Buffer.alloc(0))]));
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.equal(result.questions.length, 1);
  assert.equal(result.questions[0].status !== 'invalid', true);
  assert.ok(result.ignored.indexOf('assets/') >= 0, 'the directory entry is skipped, not stored');
});

test('a package without an assets folder is valid', async () => {
  const result = await CM.CMQ.validatePackage(pack([]));
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.equal(result.assets.size, 0);
  assert.equal(result.questions[0].assets.length, 0);
});

test('a nested directory entry is skipped too', async () => {
  const result = await CM.CMQ.validatePackage(pack([entry('assets/img/', Buffer.alloc(0))]));
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
});

test('a referenced asset still has to exist, and travels with its question', async () => {
  const withAsset = await CM.CMQ.validatePackage(pack([
    entry('assets/', Buffer.alloc(0)),
    entry('assets/q-001-diagram.png', PNG)
  ], { assets: ['assets/q-001-diagram.png'] }));
  assert.equal(withAsset.ok, true);
  assert.equal(withAsset.questions[0].assets.length, 1);
  assert.equal(withAsset.questions[0].assets[0].path, 'assets/q-001-diagram.png');
  assert.equal(withAsset.stats.assetCount, 1);

  const missing = await CM.CMQ.validatePackage(pack([entry('assets/', Buffer.alloc(0))], {
    assets: ['assets/not-there.png']
  }));
  assert.equal(missing.ok, true, 'a missing asset invalidates the question, not the whole package');
  const warnings = missing.questions[0].warnings.map((row) => row.code);
  assert.ok(warnings.indexOf('ASSET_MISSING') >= 0, 'the missing asset is reported on the question');
  assert.equal(missing.questions[0].status, 'invalid');
});

// --------------------------------------------- entry names and their encoding
test('a Persian entry name written without the UTF-8 flag is decoded, not mangled', async () => {
  // A ZIP tool that does not set general-purpose flag bit 11 writes entry names
  // in the system code page; for a Persian asset that is the Arabic code page.
  // Decoding those bytes as UTF-8 produced U+FFFD, so the asset the question
  // referenced looked like an unexpected file and was dropped.
  const persian = 'assets/سلام.png';
  const legacyDecoder = new TextDecoder('windows-1256');
  const toLegacy = (text) =>
    Buffer.from(
      Array.from(text).map((ch) => {
        for (let byte = 0; byte < 256; byte += 1) {
          if (legacyDecoder.decode(Uint8Array.of(byte)) === ch) return byte;
        }
        throw new Error('no windows-1256 byte for ' + ch);
      })
    );
  const legacyName = toLegacy(persian);
  const placeholder = Buffer.from('assets/xxxx.png');
  assert.equal(legacyName.length, placeholder.length, 'the swap keeps every offset intact');

  const raw = Buffer.from(pack([entry('assets/xxxx.png', PNG)], { assets: [persian] }));
  let at = raw.indexOf(placeholder);
  while (at >= 0) {
    legacyName.copy(raw, at);
    at = raw.indexOf(placeholder, at + legacyName.length);
  }

  const result = await CM.CMQ.validatePackage(raw, { fileName: 'riazi-sheshom-dars-1.cmq.zip' });
  assert.deepEqual(result.errors, []);
  assert.equal(result.questions[0].assets.length, 1, 'the asset the question references is found');
  assert.equal(result.questions[0].assets[0].path, persian);
  assert.equal(result.ignored.indexOf(persian), -1, 'the Persian name is not an unexpected file');
});

// --------------------------------------------------- hostile paths still die
test('a traversal file is refused', async () => {
  assertRejected(await CM.CMQ.validatePackage(pack([entry('../evil.png', PNG)])), 'PATH_TRAVERSAL', '../evil.png');
});

test('a traversal below assets/ is refused', async () => {
  assertRejected(await CM.CMQ.validatePackage(pack([entry('assets/../../evil.png', PNG)])), 'PATH_TRAVERSAL', 'assets/../../evil.png');
});

test('a traversal hidden in a directory name is refused', async () => {
  assertRejected(await CM.CMQ.validatePackage(pack([entry('assets/../', Buffer.alloc(0))])), 'PATH_TRAVERSAL', 'assets/../');
});

test('the empty assets/ entry does not mask a traversal in the same package', async () => {
  const result = await CM.CMQ.validatePackage(pack([
    entry('assets/', Buffer.alloc(0)),
    entry('assets/../../evil.png', PNG)
  ]));
  assertRejected(result, 'PATH_TRAVERSAL', 'assets/ + assets/../../evil.png');
});

test('an absolute path is refused', async () => {
  assertRejected(await CM.CMQ.validatePackage(pack([entry('/etc/passwd', PNG)])), 'ABSOLUTE_PATH', '/etc/passwd');
});

test('a drive prefix is refused', async () => {
  assertRejected(await CM.CMQ.validatePackage(pack([entry('C:/windows/x.png', PNG)])), 'ABSOLUTE_PATH', 'C:/windows/x.png');
});

test('a backslash path is refused', async () => {
  assertRejected(await CM.CMQ.validatePackage(pack([entry('assets\\x.png', PNG)])), 'BAD_PATH', 'assets\\x.png');
});

test('a NUL byte in a path is refused', async () => {
  assertRejected(await CM.CMQ.validatePackage(pack([entry('assets/x\u0000.png', PNG)])), 'BAD_PATH', 'assets/x<NUL>.png');
});

test('an inner empty segment is a malformed path, not a directory marker', async () => {
  assertRejected(await CM.CMQ.validatePackage(pack([entry('assets//x.png', PNG)])), 'BAD_PATH', 'assets//x.png');
});

test('a directory entry is held to the content rules as well', async () => {
  assertRejected(await CM.CMQ.validatePackage(pack([entry('assets/payload.html/', Buffer.alloc(0))])), 'EXECUTABLE_CONTENT', 'assets/payload.html/');
});

test('the same path twice is refused', async () => {
  const result = await CM.CMQ.validatePackage(pack([
    entry('assets/q-001-diagram.png', PNG),
    entry('assets/q-001-diagram.png', PNG)
  ], { assets: ['assets/q-001-diagram.png'] }));
  assertRejected(result, 'DUPLICATE_ENTRY', 'assets/q-001-diagram.png twice');
});

test('an empty directory name is refused', async () => {
  const result = await CM.CMQ.validatePackage(pack([entry('/', Buffer.alloc(0))]));
  assert.equal(result.ok, false);
  assert.ok(['BAD_PATH', 'ABSOLUTE_PATH'].indexOf(codes(result)[0]) >= 0, 'a bare slash is not a path');
});

// ---------------------------------------------------- CMQ archive filenames
test('a single CMQ archive requires a lowercase Finglish ASCII .cmq.zip filename', async () => {
  const valid = await CM.CMQ.validatePackage(pack([]), { fileName: 'riazi-sheshom-dars-1.cmq.zip' });
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));

  for (const name of [
    'ریاضی ششم.cmq.zip',
    'riazi sheshom.cmq.zip',
    'Riazi-sheshom-dars-1.cmq.zip',
    'riazi-sheshom.zip',
    'riazi-sheshom.cmq.zip.bak'
  ]) {
    assertRejected(await CM.CMQ.validatePackage(pack([]), { fileName: name }), 'CMQ_FILENAME_INVALID', name);
  }
});

test('a batch container keeps its Finglish outer name and rejects a Persian outer name', async () => {
  const inner = pack([]);
  const outer = buildZip([
    entry('packages/01-riazi-sheshom-dars-1.cmq.zip', inner),
    entry('batch-manifest.json', JSON.stringify({ files: [] }))
  ]);
  const validName = await CM.CMQ.validatePackage(outer, { fileName: 'exam-batch.zip' });
  assertRejected(validName, 'BATCH_CONTAINER', 'the valid batch container');
  assert.equal(codes(validName).includes('CMQ_FILENAME_INVALID'), false, 'the outer name is valid ASCII');

  assertRejected(await CM.CMQ.validatePackage(outer, { fileName: 'آزمون.zip' }), 'CMQ_FILENAME_INVALID', 'a Persian batch filename');
});

test('every inner package path in a batch must be a flat lowercase Finglish .cmq.zip name', async () => {
  const inner = pack([]);
  for (const path of [
    'packages/ریاضی-ششم.cmq.zip',
    'packages/riazi sheshom.cmq.zip',
    'packages/01-Riazi.cmq.zip',
    'packages/01-riazi.zip',
    'packages/nested/01-riazi.cmq.zip'
  ]) {
    const outer = buildZip([
      entry(path, inner),
      entry('batch-manifest.json', JSON.stringify({ files: [] }))
    ]);
    const result = await CM.CMQ.validatePackage(outer, { fileName: 'exam-batch.zip' });
    assertRejected(result, 'CMQ_FILENAME_INVALID', path);
    const filenameError = result.errors.find((row) => row.code === 'CMQ_FILENAME_INVALID');
    assert.match(filenameError.message, /فینگلیش/);
    assert.ok(filenameError.message.includes(path), 'the report identifies the invalid ZIP entry');
  }
});

// ------------------------------------------------------- the batch container
test('a batch ZIP is recognised as a container and names the packages inside', async () => {
  const inner = pack([]);
  const outer = buildZip([
    entry('packages/01-olum.cmq.zip', inner),
    entry('packages/02-riazi.cmq.zip', inner),
    entry('batch-manifest.json', JSON.stringify({ files: [] })),
    entry('batch-report.md', '# گزارش')
  ]);
  const result = await CM.CMQ.validatePackage(outer, { fileName: 'exam-batch.zip' });
  assert.equal(result.ok, false);
  // One clear message: the inner packages are not reported as executable
  // content, because the container is recognised before its entries are read.
  assert.deepEqual(codes(result), ['BATCH_CONTAINER']);
  const message = result.errors.find((row) => row.code === 'BATCH_CONTAINER').message;
  assert.match(message, /ZIP مادر دسته‌ای/);
  assert.match(message, /packages\/01-olum\.cmq\.zip/);
  assert.match(message, /packages\/02-riazi\.cmq\.zip/);
});

test('each package of a batch imports on its own', async () => {
  const inner = pack([]);
  const first = await CM.CMQ.validatePackage(inner);
  assert.equal(first.ok, true, JSON.stringify(first.errors));
  assert.equal(first.questions.length, 1);
});
