/*
 * Xdars — a question's own images, from the teacher's device.
 *
 * A question already carries `assets` (the CMQ shape: `{ path, mime, size,
 * dataUrl }`, at most eight, embedded as a data URL) and every surface already
 * renders them. This module is what turns a file the teacher picked — from the
 * file picker, a drag or the clipboard — into that same shape, so the new
 * upload path and the CMQ import path store one kind of image and the bank, the
 * exam snapshot and the student page keep reading it without a second format.
 *
 * The type is decided by the file's own first bytes, never by its name: a file
 * that claims to be a PNG but is not is refused, exactly as the server refuses
 * it on save. The budget is the server's budget (8 images, 280 KB per data URL,
 * 1.6 MB in total), so what the teacher sees on screen is what the API accepts.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const LIMITS = {
    maxCount: 8,
    // Characters of the data URL, matching the server's own bound.
    maxAssetLength: 280 * 1024,
    maxTotalLength: 1.6 * 1024 * 1024,
    // A file bigger than this is refused before it is read into memory.
    maxSourceBytes: 12 * 1024 * 1024,
    maxAltLength: 200,
    maxNameLength: 120
  };

  const SUPPORTED = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp'
  };

  const MESSAGES = {
    type: 'فقط تصویر PNG، JPG، WebP یا GIF پذیرفته می‌شود.',
    fake: 'محتوای این فایل با فرمت اعلام‌شده هم‌خوان نیست و پذیرفته نشد.',
    size: 'این فایل بیش از ۱۲ مگابایت است؛ تصویری کوچک‌تر انتخاب کنید.',
    count: 'برای هر سؤال حداکثر ۸ تصویر ذخیره می‌شود.',
    budget: 'حجم تصاویر این سؤال به سقف ۱٫۶ مگابایت رسیده است؛ یکی از تصویرها را حذف یا کوچک‌تر کنید.',
    unreadable: 'خواندن فایل تصویر ممکن نشد.'
  };

  function faNum(value) {
    if (CM.util && typeof CM.util.faNum === 'function') return CM.util.faNum(value);
    return String(value).replace(/[0-9]/g, (digit) => String.fromCharCode(0x06f0 + Number(digit)));
  }

  function formatBytes(bytes) {
    const size = Number(bytes) || 0;
    if (CM.studentPhoto && typeof CM.studentPhoto.formatBytes === 'function') return CM.studentPhoto.formatBytes(size);
    if (size >= 1024 * 1024) return faNum((Math.round((size / (1024 * 1024)) * 10) / 10).toFixed(1)).replace('.', '٫') + ' مگابایت';
    if (size >= 1024) return faNum(Math.round(size / 1024)) + ' کیلوبایت';
    return faNum(Math.round(size)) + ' بایت';
  }

  /** The image type its first bytes prove, or null when they prove nothing. */
  function sniff(bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
      && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) return 'image/png';
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
    if (data.length >= 6) {
      const head = String.fromCharCode(data[0], data[1], data[2], data[3], data[4], data[5]);
      if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
    }
    if (data.length >= 12) {
      const riff = String.fromCharCode(data[0], data[1], data[2], data[3]);
      const webp = String.fromCharCode(data[8], data[9], data[10], data[11]);
      if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp';
    }
    return null;
  }

  /**
   * Checks one file before it is read: the size ceiling and the real type.
   * `declaredType` is only used to explain a refusal, never to trust the file.
   */
  function checkFile(input) {
    const file = input || {};
    const size = Number(file.size) || 0;
    if (size > LIMITS.maxSourceBytes) return { ok: false, error: MESSAGES.size };
    const declared = String(file.type || '');
    if (declared && !SUPPORTED[declared]) return { ok: false, error: MESSAGES.type };
    return { ok: true };
  }

  /** The same check against the bytes that were actually read. */
  function checkBytes(bytes) {
    const mime = sniff(bytes);
    if (!mime) return { ok: false, error: MESSAGES.fake };
    return { ok: true, mime: mime };
  }

  function base64Length(dataUrl) {
    const text = String(dataUrl || '');
    const comma = text.indexOf(',');
    return comma < 0 ? 0 : text.length - comma - 1;
  }

  function bytesOfDataUrl(dataUrl) {
    return Math.floor((base64Length(dataUrl) * 3) / 4);
  }

  function totalLength(assets) {
    return (Array.isArray(assets) ? assets : []).reduce((sum, asset) => sum + String((asset && asset.dataUrl) || '').length, 0);
  }

  function sanitizeName(name) {
    const base = String(name || 'image').split(/[\\/]/).pop() || 'image';
    return base.replace(/[^\w.\u0600-\u06FF-]+/g, '-').slice(0, LIMITS.maxNameLength);
  }

  /** A path no other image of this question already uses. */
  function uniquePath(name, assets) {
    const list = Array.isArray(assets) ? assets : [];
    const taken = new Set(list.map((asset) => String((asset && asset.path) || '')));
    const clean = sanitizeName(name);
    const dot = clean.lastIndexOf('.');
    const stem = dot > 0 ? clean.slice(0, dot) : clean;
    const ext = dot > 0 ? clean.slice(dot) : '';
    let candidate = 'assets/' + clean;
    let index = 2;
    while (taken.has(candidate)) {
      candidate = 'assets/' + stem + '-' + index + ext;
      index += 1;
    }
    return candidate;
  }

  function sanitizeAlt(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, LIMITS.maxAltLength);
  }

  /**
   * Turns one read image into the asset the app stores. The size is the real
   * byte count of the data URL, and the alt text is what a screen reader reads
   * in place of the picture.
   */
  function makeAsset(input) {
    const data = input || {};
    const mime = SUPPORTED[data.mime] ? data.mime : null;
    if (!mime) return null;
    const dataUrl = String(data.dataUrl || '');
    if (dataUrl.indexOf('data:' + mime + ';base64,') !== 0) return null;
    const assets = Array.isArray(data.assets) ? data.assets : [];
    return {
      path: data.path || uniquePath(data.name, assets),
      mime: mime,
      size: bytesOfDataUrl(dataUrl),
      dataUrl: dataUrl,
      alt: sanitizeAlt(data.alt != null ? data.alt : String(data.name || '').replace(/\.[^.]+$/, ''))
    };
  }

  /**
   * Whether one more image may join this question. Both answers a teacher needs
   * are here: the count rule and the size budget, with the reason in words.
   */
  function canAdd(assets, dataUrl) {
    const list = Array.isArray(assets) ? assets : [];
    if (list.length >= LIMITS.maxCount) return { ok: false, error: MESSAGES.count };
    const next = String(dataUrl || '').length;
    if (!next) return { ok: false, error: MESSAGES.unreadable };
    if (next > LIMITS.maxAssetLength) return { ok: false, error: 'این تصویر پس از فشرده‌سازی هم بزرگ‌تر از سقف ' + formatBytes(LIMITS.maxAssetLength) + ' است.' };
    if (totalLength(list) + next > LIMITS.maxTotalLength) return { ok: false, error: MESSAGES.budget };
    return { ok: true };
  }

  /** Moves one image inside the question's list (order is what the reader sees). */
  function move(assets, from, to) {
    const list = (Array.isArray(assets) ? assets : []).slice();
    const start = Number(from);
    const end = Number(to);
    if (!Number.isInteger(start) || !Number.isInteger(end)) return list;
    if (start < 0 || start >= list.length || end < 0 || end >= list.length || start === end) return list;
    const item = list.splice(start, 1)[0];
    list.splice(end, 0, item);
    return list;
  }

  function replace(assets, index, asset) {
    const list = (Array.isArray(assets) ? assets : []).slice();
    const at = Number(index);
    if (!asset || !Number.isInteger(at) || at < 0 || at >= list.length) return list;
    list[at] = asset;
    return list;
  }

  function remove(assets, index) {
    const list = (Array.isArray(assets) ? assets : []).slice();
    const at = Number(index);
    if (!Number.isInteger(at) || at < 0 || at >= list.length) return list;
    list.splice(at, 1);
    return list;
  }

  /** What the field says above the images: count and the space actually used. */
  function summary(assets) {
    const list = Array.isArray(assets) ? assets : [];
    return {
      count: list.length,
      countText: faNum(list.length) + ' از ' + faNum(LIMITS.maxCount) + ' تصویر',
      sizeText: formatBytes(totalLength(list) / 4 * 3) + ' از ' + formatBytes(LIMITS.maxTotalLength / 4 * 3),
      full: list.length >= LIMITS.maxCount
    };
  }

  function limitsText() {
    return 'حداکثر ' + faNum(LIMITS.maxCount) + ' تصویر برای هر سؤال؛ هر تصویر تا ' + formatBytes(LIMITS.maxAssetLength / 4 * 3)
      + ' و در مجموع تا ' + formatBytes(LIMITS.maxTotalLength / 4 * 3) + '. فرمت‌های PNG، JPG، WebP و GIF.';
  }

  // ---------------------------------------------------------------- browser

  function readFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const buffer = reader.result || new ArrayBuffer(0);
        const bytes = new Uint8Array(buffer);
        const check = checkBytes(bytes);
        if (!check.ok) {
          reject(new Error(check.error));
          return;
        }
        resolve({ bytes: bytes, mime: check.mime, name: file.name, size: Number(file.size) || bytes.length });
      };
      reader.onerror = () => reject(new Error(MESSAGES.unreadable));
      reader.readAsArrayBuffer(file);
    });
  }

  function dataUrlOf(bytes, mime) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error(MESSAGES.unreadable));
      reader.readAsDataURL(new Blob([bytes], { type: mime }));
    });
  }

  /**
   * Re-encodes an image until it fits the per-image budget. The scale stays as
   * large as the budget allows, so a formula printed on the picture is still
   * readable; an image that cannot be brought under the limit returns null and
   * the field says so instead of dropping it.
   */
  function shrink(dataUrl, mime, limit) {
    const target = Number(limit) || LIMITS.maxAssetLength;
    if (typeof document === 'undefined' || typeof Image === 'undefined' || typeof Blob === 'undefined') {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const image = new Image();
      image.onload = () => {
        const canvas = document.createElement('canvas');
        const context = canvas.getContext && canvas.getContext('2d');
        if (!context) {
          resolve(null);
          return;
        }
        const sourceWidth = image.naturalWidth || image.width || 1;
        const sourceHeight = image.naturalHeight || image.height || 1;
        const scales = [1, 0.85, 0.7, 0.55, 0.42, 0.32, 0.24];
        const formats = mime === 'image/png' ? ['image/png', 'image/jpeg'] : ['image/jpeg'];
        const qualities = [0.92, 0.85, 0.75, 0.62];
        for (let s = 0; s < scales.length; s += 1) {
          const width = Math.max(1, Math.round(sourceWidth * scales[s]));
          const height = Math.max(1, Math.round(sourceHeight * scales[s]));
          canvas.width = width;
          canvas.height = height;
          context.clearRect(0, 0, width, height);
          context.drawImage(image, 0, 0, width, height);
          for (let f = 0; f < formats.length; f += 1) {
            for (let q = 0; q < qualities.length; q += 1) {
              const next = canvas.toDataURL(formats[f], qualities[q]);
              if (!next || next.indexOf('data:' + formats[f] + ';base64,') !== 0) continue;
              if (next.length <= target) {
                resolve({ dataUrl: next, mime: formats[f], size: bytesOfDataUrl(next) });
                return;
              }
            }
          }
        }
        resolve(null);
      };
      image.onerror = () => resolve(null);
      image.src = dataUrl;
    });
  }

  /**
   * Reads one file and returns an asset ready to store, compressing only when
   * the image does not already fit. The rejection always carries a Persian
   * reason, so the field can show it as it is.
   */
  async function assetFromFile(file, assets) {
    const precheck = checkFile(file);
    if (!precheck.ok) throw new Error(precheck.error);
    const read = await readFile(file);
    let dataUrl = await dataUrlOf(read.bytes, read.mime);
    // The type the stored data URL actually carries: compressing a PNG or a WebP
    // turns it into a JPEG, so the asset must be built from the re-encoded type,
    // never from the type of the file the teacher picked.
    let mime = read.mime;
    if (read.mime === 'image/gif' && dataUrl.length > LIMITS.maxAssetLength) {
      throw new Error('تصویر GIF متحرک بزرگ‌تر از سقف مجاز است؛ آن را کوچک‌تر کنید.');
    }
    if (dataUrl.length > LIMITS.maxAssetLength) {
      const smaller = await shrink(dataUrl, read.mime, LIMITS.maxAssetLength);
      if (!smaller) throw new Error('این تصویر پس از فشرده‌سازی هم بزرگ‌تر از سقف مجاز است.');
      dataUrl = smaller.dataUrl;
      mime = smaller.mime || mime;
    }
    const check = canAdd(assets, dataUrl);
    if (!check.ok) throw new Error(check.error);
    const asset = makeAsset({
      mime: mime,
      dataUrl: dataUrl,
      name: read.name,
      alt: String(read.name || '').replace(/\.[^.]+$/, ''),
      assets: assets
    });
    if (!asset) throw new Error(MESSAGES.fake);
    return asset;
  }

  CM.questionImages = {
    LIMITS: LIMITS,
    MESSAGES: MESSAGES,
    SUPPORTED: SUPPORTED,
    sniff: sniff,
    checkFile: checkFile,
    checkBytes: checkBytes,
    base64Length: base64Length,
    bytesOfDataUrl: bytesOfDataUrl,
    totalLength: totalLength,
    sanitizeName: sanitizeName,
    sanitizeAlt: sanitizeAlt,
    uniquePath: uniquePath,
    makeAsset: makeAsset,
    canAdd: canAdd,
    move: move,
    replace: replace,
    remove: remove,
    summary: summary,
    limitsText: limitsText,
    readFile: readFile,
    shrink: shrink,
    assetFromFile: assetFromFile,
    formatBytes: formatBytes
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.questionImages;
})(typeof window !== 'undefined' ? window : globalThis);
