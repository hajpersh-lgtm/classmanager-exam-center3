'use strict';
/*
 * A big image is re-encoded before it is stored, and the asset must describe
 * what was actually stored.
 *
 * `shrink` falls back from PNG to JPEG, and a WebP is only ever stored as a
 * JPEG, so the data URL that comes back is no longer the type the teacher
 * picked. The asset is built from that data URL, and the server refuses any
 * asset whose declared type disagrees with the bytes it carries — so a wrong
 * type here is not a cosmetic mismatch, it is a picture the teacher can never
 * save. These tests drive the real `assetFromFile` through a stub browser and
 * check the stored image is the one the API will accept.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.join(__dirname, '..');
const images = require(path.join(root, 'src/core/question-images.js'));

const LIMIT = images.LIMITS.maxAssetLength;

const SIGNATURES = {
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  'image/jpeg': [0xff, 0xd8, 0xff, 0xe0],
  'image/webp': [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]
};

/** A data URL of about `chars` characters whose first bytes prove `mime`. */
function encoded(mime, chars) {
  const prefix = 'data:' + mime + ';base64,';
  const payloadChars = Math.max(0, chars - prefix.length);
  const bytes = Buffer.alloc(Math.ceil((payloadChars * 3) / 4));
  SIGNATURES[mime].forEach((value, index) => {
    bytes[index] = value;
  });
  return prefix + bytes.toString('base64');
}

/** A file the picker hands over: its bytes are what decide its real type. */
function file(mime, name, byteLength) {
  const bytes = new Uint8Array(byteLength);
  SIGNATURES[mime].forEach((value, index) => {
    bytes[index] = value;
  });
  return { name: name, type: mime, size: bytes.length, bytes: bytes };
}

/**
 * The browser bits `assetFromFile` needs: a reader, an image and a canvas that
 * refuses to make the source format fit but does fit as a JPEG.
 */
function stubBrowser() {
  const saved = {
    document: globalThis.document,
    Image: globalThis.Image,
    FileReader: globalThis.FileReader
  };
  const encodedAs = [];

  class StubReader {
    readAsArrayBuffer(target) {
      const bytes = target.bytes;
      this.result = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      setTimeout(() => {
        if (this.onload) this.onload();
      }, 0);
    }

    readAsDataURL(blob) {
      blob.arrayBuffer().then((buffer) => {
        this.result = 'data:' + blob.type + ';base64,' + Buffer.from(buffer).toString('base64');
        if (this.onload) this.onload();
      });
    }
  }

  class StubImage {
    constructor() {
      this.naturalWidth = 1600;
      this.naturalHeight = 1200;
    }

    set src(value) {
      this._src = value;
      setTimeout(() => {
        if (this.onload) this.onload();
      }, 0);
    }

    get src() {
      return this._src;
    }
  }

  globalThis.FileReader = StubReader;
  globalThis.Image = StubImage;
  globalThis.document = {
    createElement(tag) {
      if (tag !== 'canvas') return {};
      return {
        width: 0,
        height: 0,
        getContext: () => ({ clearRect() {}, drawImage() {} }),
        toDataURL(type, quality) {
          encodedAs.push({ type: type, quality: quality });
          const fits = type === 'image/jpeg' && quality <= 0.85;
          return encoded(type, fits ? 2048 : LIMIT + 4096);
        }
      };
    }
  };

  return {
    encodedAs: encodedAs,
    restore() {
      ['document', 'Image', 'FileReader'].forEach((key) => {
        if (saved[key] === undefined) delete globalThis[key];
        else globalThis[key] = saved[key];
      });
    }
  };
}

/** The server's own rule: the declared type must agree with the stored bytes. */
function serverWouldStore(asset) {
  const match = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(asset.dataUrl || ''));
  if (!match) return false;
  if ('image/' + match[1] !== asset.mime) return false;
  if (images.sniff(new Uint8Array(Buffer.from(match[2].slice(0, 32), 'base64'))) !== asset.mime) return false;
  return asset.dataUrl.length <= 280 * 1024;
}

test('a WebP too big to store is saved as the JPEG it was compressed into', async () => {
  const browser = stubBrowser();
  try {
    const asset = await images.assetFromFile(file('image/webp', 'شکل.webp', 220 * 1024), []);

    assert.ok(asset, 'the image is stored, not refused');
    assert.equal(asset.mime, 'image/jpeg', 'the asset carries the type it was re-encoded into');
    assert.match(asset.dataUrl, /^data:image\/jpeg;base64,/);
    assert.equal(asset.size, images.bytesOfDataUrl(asset.dataUrl));
    assert.ok(asset.dataUrl.length <= LIMIT, 'the compressed image is inside the budget');
    assert.equal(asset.alt, 'شکل', 'the teacher still gets an alternative text');
    assert.equal(serverWouldStore(asset), true, 'the API accepts the stored image');
  } finally {
    browser.restore();
  }
});

test('a PNG too big to store is saved as the JPEG it was compressed into', async () => {
  const browser = stubBrowser();
  try {
    const asset = await images.assetFromFile(file('image/png', 'نمودار.png', 220 * 1024), []);

    assert.ok(asset, 'the image is stored, not refused');
    assert.equal(asset.mime, 'image/jpeg');
    assert.match(asset.dataUrl, /^data:image\/jpeg;base64,/);
    assert.ok(asset.dataUrl.length <= LIMIT);
    assert.equal(serverWouldStore(asset), true, 'the API accepts the stored image');
    // The re-encode is what made it fit, so the source format was tried first.
    assert.equal(browser.encodedAs[0].type, 'image/png');
  } finally {
    browser.restore();
  }
});

test('an image that already fits keeps its own type and is never re-encoded', async () => {
  const browser = stubBrowser();
  try {
    const asset = await images.assetFromFile(file('image/png', 'کوچک.png', 64), []);

    assert.equal(asset.mime, 'image/png', 'a PNG that fits stays a PNG');
    assert.match(asset.dataUrl, /^data:image\/png;base64,/);
    assert.equal(browser.encodedAs.length, 0, 'nothing was re-encoded');
    assert.equal(serverWouldStore(asset), true);
  } finally {
    browser.restore();
  }
});

test('the compressed image joins the question and can be replaced and removed', async () => {
  const browser = stubBrowser();
  try {
    const first = await images.assetFromFile(file('image/webp', 'یک.webp', 220 * 1024), []);
    const list = [first];
    assert.equal(list.length, 1);

    const second = await images.assetFromFile(file('image/png', 'دو.png', 220 * 1024), list);
    assert.notEqual(second.path, first.path, 'the second image keeps its own path');
    const both = list.concat([second]);
    assert.equal(both.length, 2);

    const replaced = images.replace(both, 0, second);
    assert.equal(replaced[0].mime, 'image/jpeg');
    assert.equal(images.remove(both, 0).length, 1);
    assert.equal(images.summary(both).count, 2);
  } finally {
    browser.restore();
  }
});
