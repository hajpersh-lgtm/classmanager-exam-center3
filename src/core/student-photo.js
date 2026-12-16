/*
 * Xdars — student photo rules.
 *
 * Pure helpers shared by the teacher UI (both modes) and the tests: what the
 * browser accepts before sending, how a photo is cropped to the square profile
 * size, and the two texts the teacher must see — the consent notice for
 * processing a child's photo and the copyable prompt for standardizing it
 * outside the app. Nothing here calls an AI service; the prompt is only text
 * the teacher may copy.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  /** Hard ceiling per file. The server enforces the same limit. */
  const MAX_BYTES = 5 * 1024 * 1024;

  /** The standardized profile copy is always a square of this many pixels. */
  const STANDARD_SIZE = 512;

  /** Dimension guards, mirrored by the server's header parser. */
  const MAX_DIMENSION = 10000;
  const MAX_PIXELS = 40000000;

  const ACCEPTED_MIME = ['image/jpeg', 'image/png', 'image/webp'];
  const ACCEPTED_EXT = ['.jpg', '.jpeg', '.png', '.webp'];

  /** Persian digits, so a size reads the same as the rest of the interface. */
  function faDigits(text) {
    return String(text).replace(/[0-9]/g, (digit) => String.fromCharCode(0x06f0 + Number(digit)));
  }

  /** "۳۸۴ کیلوبایت" — shown next to the upload control. */
  function formatBytes(bytes) {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return faDigits(Math.round(n)) + ' بایت';
    if (n < 1024 * 1024) return faDigits(Math.round(n / 1024)) + ' کیلوبایت';
    return faDigits((Math.round((n / (1024 * 1024)) * 10) / 10).toFixed(1)).replace('.', '٫') + ' مگابایت';
  }

  /** True when an image's pixel dimensions are within the stored limits. */
  function withinPixelLimit(width, height) {
    const w = Number(width) || 0;
    const h = Number(height) || 0;
    return w >= 1 && h >= 1 && w <= MAX_DIMENSION && h <= MAX_DIMENSION && w * h <= MAX_PIXELS;
  }

  /**
   * Shown next to the upload control. The photo belongs to a child, so the
   * teacher confirms the legal basis before the first upload; the server stores
   * the image privately and never exposes a public address for it.
   */
  const CONSENT_TEXT =
    'با بارگذاری عکس تأیید می‌کنم این تصویر با اطلاع دانش‌آموز و رضایت ولی یا قیم او ثبت می‌شود و تنها برای شناسایی ' +
    'دانش‌آموز در همین فضای کاری استفاده می‌شود. تصویر به‌صورت خصوصی نگهداری می‌شود، نشانی عمومی ندارد و بدون ' +
    'مجوز، در اختیار کسی قرار نمی‌گیرد.';

  /**
   * A ready prompt the teacher can copy into any image tool. It asks only for
   * framing, light, clothing and grooming corrections — never a changed face,
   * age or identity — because the photo identifies a real student.
   */
  const STANDARD_PROMPT = [
    'این تصویر را به یک پرترهٔ رسمی دانش‌آموز تبدیل کن:',
    'چهرهٔ کامل و رو به دوربین، با برش مربعی و مرکزیت چهره.',
    'لباس سفید، ساده و آراسته؛ برای دختران حجاب کامل و مناسب مطابق ضوابط جمهوری اسلامی ایران.',
    'موی سر مرتب و آراسته و پس‌زمینهٔ یکدست، روشن و تمیز، بدون نوشته یا لوگو.',
    'هویت واقعی دانش‌آموز را دقیقاً حفظ کن: چهره، ویژگی‌ها، سن و ظاهر او نباید تغییر کند.',
    'هرگز چهره را زیباتر، بازسازی یا جایگزین نکن و تغییر چهره نده؛ فقط کیفیت، نور، کادر و آراستگی را اصلاح کن.'
  ].join('\n');

  /** Mirrors the server contract so an obvious mistake never leaves the page. */
  function validateFile(file) {
    const size = Number(file && file.size) || 0;
    const type = String((file && file.type) || '').toLowerCase();
    const name = String((file && file.name) || '').toLowerCase();
    if (!size) return { ok: false, message: 'فایل تصویری انتخاب نشده است.' };
    if (ACCEPTED_MIME.indexOf(type) < 0) {
      return { ok: false, message: 'فقط تصویر JPEG، PNG یا WebP پذیرفته می‌شود.' };
    }
    // The browser derives `type` from the extension, so a renamed non-image can
    // still claim an image type; the server re-checks the real bytes. This is a
    // quick UX guard only.
    if (name) {
      const ext = name.slice(name.lastIndexOf('.'));
      if (ACCEPTED_EXT.indexOf(ext) < 0) {
        return { ok: false, message: 'پسوند فایل باید jpg، jpeg، png یا webp باشد.' };
      }
    }
    if (size > MAX_BYTES) {
      return { ok: false, message: 'حجم تصویر باید کمتر از ۵ مگابایت باشد.' };
    }
    return { ok: true, message: '' };
  }

  /**
   * Centre-crop geometry: the largest square of the source image, so the
   * standardized copy never stretches the face. Returned values are in source
   * pixels; the destination is always `size` × `size`.
   */
  function squareCrop(width, height, size) {
    const w = Math.max(1, Math.round(Number(width) || 0));
    const h = Math.max(1, Math.round(Number(height) || 0));
    const side = Math.min(w, h);
    return {
      sx: Math.round((w - side) / 2),
      sy: Math.round((h - side) / 2),
      side: side,
      outputSize: Math.max(1, Math.round(Number(size) || STANDARD_SIZE))
    };
  }

  CM.studentPhoto = {
    MAX_BYTES: MAX_BYTES,
    STANDARD_SIZE: STANDARD_SIZE,
    MAX_DIMENSION: MAX_DIMENSION,
    MAX_PIXELS: MAX_PIXELS,
    ACCEPTED_MIME: ACCEPTED_MIME,
    ACCEPTED_EXT: ACCEPTED_EXT,
    CONSENT_TEXT: CONSENT_TEXT,
    STANDARD_PROMPT: STANDARD_PROMPT,
    validateFile: validateFile,
    squareCrop: squareCrop,
    withinPixelLimit: withinPixelLimit,
    formatBytes: formatBytes
  };
})(typeof window !== 'undefined' ? window : globalThis);
