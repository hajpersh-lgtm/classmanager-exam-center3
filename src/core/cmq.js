/*
 * ClassManager Question Format (CMQ) — package reader and validator.
 *
 * Pure logic: no DOM, no storage. Reads a ZIP package, validates the manifest
 * and questions against the CMQ 1.0 schema, checks every referenced asset and
 * maps each question to a reviewable draft. Nothing here trusts the package:
 * every field is type-checked, clamped and reported through issues.
 *
 * A CMQ package is:
 *   manifest.json
 *   questions.json
 *   assets/<relative paths>
 *
 * Security limits mirror what a future server-side validator must enforce:
 * entry count, per-entry and total uncompressed size, compression ratio,
 * path traversal, absolute paths, executable/active content, unknown files.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;

  const FORMAT = 'classmanager-cmq';
  // The package contract this app's prompt produces, and the one the reader
  // holds to the strict rules: grouped true/false statements and the strict
  // option counts. A package that declares the older 1.0.0 keeps the wider
  // legacy rule, so published packages and old bank data stay readable.
  const SCHEMA_VERSION = '1.1.0';
  const SUPPORTED_MAJOR = 1;

  const LIMITS = {
    maxPackageBytes: 20 * 1024 * 1024,
    maxEntries: 500,
    maxJsonBytes: 8 * 1024 * 1024,
    maxEntryBytes: 8 * 1024 * 1024,
    maxTotalUncompressed: 60 * 1024 * 1024,
    maxCompressionRatio: 120,
    maxQuestions: 500,
    maxOptions: 8,
    maxQuestionText: 4000,
    maxAssetsPerQuestion: 8,
    maxNameLength: 180,
    // Persistence budget for inline image bytes. In a browser, larger images
    // are re-encoded by optimizeAssets() before they are reported as dropped.
    maxPersistedAssetBytes: 200 * 1024,
    maxPersistedTotalBytes: 1.5 * 1024 * 1024
  };

  const THRESHOLDS = { high: 0.85, review: 0.5 };

  const PROVENANCE = ['explicit', 'inferred', 'teacher_confirmed', 'unknown'];

  /**
   * Per-question content verdicts. They are deliberately separate from the
   * package-level errors: a package can be structurally perfect while one of
   * its questions is not backed by the uploaded document.
   */
  const CONTENT = {
    verified: 'verified',
    needs_review: 'needs_review',
    rejected: 'rejected'
  };
  const PROVENANCE_LABELS = {
    explicit: 'صریح در متن منبع',
    inferred: 'استنباط هوش مصنوعی',
    teacher_confirmed: 'تأییدشده توسط معلم',
    unknown: 'نامشخص / در منبع نیامده'
  };

  const CMQ_TYPES = {
    single_choice: 'چهارگزینه‌ای (تک‌پاسخ)',
    multiple_select: 'چندگزینه‌ای (چندپاسخ)',
    true_false: 'درست و نادرست',
    essay: 'تشریحی',
    fill_blank: 'جای‌خالی',
    matching: 'جورکردنی',
    numeric: 'پاسخ عددی',
    short_answer: 'پاسخ کوتاه'
  };

  // CMQ type -> question type understood by this application.
  const APP_TYPE = {
    single_choice: 'mcq',
    multiple_select: 'multi',
    true_false: 'tf',
    essay: 'essay',
    fill_blank: 'fill',
    matching: 'matching',
    numeric: 'numeric',
    short_answer: 'short'
  };
  // The six app types the live grader scores by itself. `short` and `essay` are
  // deliberately absent: the fully automatic CMQ mode may not produce them,
  // while every other part of the product keeps supporting them.
  const AUTO_GRADABLE_TYPES = ['mcq', 'multi', 'tf', 'fill', 'matching', 'numeric'];

  const DIFFICULTY_MAP = {
    easy: 'آسان',
    'آسان': 'آسان',
    medium: 'متوسط',
    'متوسط': 'متوسط',
    hard: 'دشوار',
    'دشوار': 'دشوار'
  };

  const ASSET_MIME = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp'
  };

  // Active or executable content is never accepted inside a package.
  const BLOCKED_EXT = [
    'html', 'htm', 'xhtml', 'shtml', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx',
    'exe', 'dll', 'so', 'dylib', 'bat', 'cmd', 'com', 'sh', 'bash', 'zsh', 'ps1',
    'py', 'rb', 'php', 'pl', 'jar', 'class', 'wasm', 'vbs', 'scr', 'msi', 'app',
    'svg', 'xml', 'xsl', 'zip', '7z', 'rar', 'tar', 'gz', 'bz2', 'iso', 'apk', 'dmg'
  ];

  const ALLOWED_ROOT_FILES = ['manifest.json', 'questions.json'];

  function issue(code, message, severity, extra) {
    return Object.assign({ code: code, message: message, severity: severity || 'error' }, extra || {});
  }

  function stripBom(text) {
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }

  function decodeText(bytes) {
    return stripBom(new TextDecoder('utf-8').decode(bytes));
  }

  function extOf(name) {
    const base = String(name || '').split('/').pop() || '';
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  }

  function baseName(name) {
    return String(name || '').split('/').pop() || '';
  }

  // ------------------------------------------------------------ ZIP reading
  function u16(bytes, offset) {
    return bytes[offset] | (bytes[offset + 1] << 8);
  }

  function u32(bytes, offset) {
    return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
  }

  function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'function') {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Response(stream).arrayBuffer().then((buf) => new Uint8Array(buf));
    }
    if (typeof require === 'function') {
      try {
        const zlib = require('node:zlib');
        return Promise.resolve(new Uint8Array(zlib.inflateRawSync(bytes)));
      } catch (err) {
        /* fall through to the rejection below */
      }
    }
    return Promise.reject(new Error('این مرورگر از باز کردن بسته‌های فشرده پشتیبانی نمی‌کند.'));
  }

  function findEndOfCentralDirectory(bytes) {
    if (bytes.length < 22) return -1;
    const min = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= min; i -= 1) {
      if (u32(bytes, i) === 0x06054b50) return i;
    }
    return -1;
  }

  /**
   * Reads the ZIP central directory and inflates every entry.
   * Resolves {entries, errors}; never throws for malformed input.
   */
  function parseZip(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const errors = [];
    if (!bytes || bytes.length < 22) {
      return Promise.resolve({ entries: [], errors: [issue('ZIP_EMPTY', 'فایل انتخاب‌شده یک بسته ZIP معتبر نیست.')] });
    }
    if (bytes.length > LIMITS.maxPackageBytes) {
      return Promise.resolve({
        entries: [],
        errors: [issue('PACKAGE_TOO_LARGE', 'حجم بسته بیش از حد مجاز (' + Math.round(LIMITS.maxPackageBytes / 1048576) + ' مگابایت) است.')]
      });
    }
    const eocd = findEndOfCentralDirectory(bytes);
    if (eocd < 0) {
      return Promise.resolve({ entries: [], errors: [issue('ZIP_INVALID', 'ساختار ZIP پیدا نشد؛ فایل ممکن است ناقص یا خراب باشد.')] });
    }
    const totalEntries = u16(bytes, eocd + 10);
    const cdSize = u32(bytes, eocd + 12);
    const cdOffset = u32(bytes, eocd + 16);
    if (totalEntries === 0xffff || cdOffset === 0xffffffff) {
      return Promise.resolve({ entries: [], errors: [issue('ZIP64_UNSUPPORTED', 'بسته‌های ZIP64 پشتیبانی نمی‌شوند؛ بسته را با ساختار معمولی ZIP بسازید.')] });
    }
    if (totalEntries > LIMITS.maxEntries) {
      return Promise.resolve({ entries: [], errors: [issue('TOO_MANY_ENTRIES', 'تعداد فایل‌های داخل بسته بیش از حد مجاز است.')] });
    }
    if (cdOffset + cdSize > bytes.length) {
      return Promise.resolve({ entries: [], errors: [issue('ZIP_INVALID', 'فهرست محتوای ZIP از محدوده فایل بیرون است.')] });
    }

    // ZIP entry names are UTF-8 only when the entry says so (general-purpose
    // flag bit 11). Tools that do not set it write the name in the system code
    // page, which for a Persian asset name is the Arabic code page; decoding
    // those bytes as UTF-8 turned the name into U+FFFD and the asset was then
    // reported as an unexpected file. The name is therefore read strictly as
    // UTF-8 first and falls back to that legacy code page instead of guessing.
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const legacyDecoder = new TextDecoder('windows-1256');
    function decodeEntryName(start, length, flags) {
      const raw = bytes.subarray(start, start + length);
      if (flags & 0x800) return new TextDecoder('utf-8').decode(raw);
      try {
        return decoder.decode(raw);
      } catch (err) {
        return legacyDecoder.decode(raw);
      }
    }
    const entries = [];
    let cursor = cdOffset;
    let totalUncompressed = 0;
    const tasks = [];

    for (let i = 0; i < totalEntries; i += 1) {
      if (cursor + 46 > bytes.length || u32(bytes, cursor) !== 0x02014b50) {
        errors.push(issue('ZIP_INVALID', 'فهرست محتوای ZIP خوانده نشد.'));
        break;
      }
      const flags = u16(bytes, cursor + 8);
      const method = u16(bytes, cursor + 10);
      const compressedSize = u32(bytes, cursor + 20);
      const uncompressedSize = u32(bytes, cursor + 24);
      const nameLen = u16(bytes, cursor + 28);
      const extraLen = u16(bytes, cursor + 30);
      const commentLen = u16(bytes, cursor + 32);
      const localOffset = u32(bytes, cursor + 42);
      const name = decodeEntryName(cursor + 46, nameLen, flags);
      cursor += 46 + nameLen + extraLen + commentLen;

      if (flags & 0x1) {
        errors.push(issue('ZIP_ENCRYPTED', 'فایل «' + name + '» رمزگذاری شده است و پذیرفته نمی‌شود.'));
        continue;
      }
      if (uncompressedSize > LIMITS.maxEntryBytes) {
        errors.push(issue('ENTRY_TOO_LARGE', 'فایل «' + name + '» بیش از حد بزرگ است.'));
        continue;
      }
      if (compressedSize > 0 && uncompressedSize / compressedSize > LIMITS.maxCompressionRatio) {
        errors.push(issue('ZIP_BOMB_SUSPECT', 'نسبت فشرده‌سازی فایل «' + name + '» مشکوک است (احتمال بمب ZIP).'));
        continue;
      }
      totalUncompressed += uncompressedSize;
      if (totalUncompressed > LIMITS.maxTotalUncompressed) {
        errors.push(issue('PACKAGE_TOO_LARGE', 'حجم باز‌شده بسته بیش از حد مجاز است.'));
        break;
      }
      if (method !== 0 && method !== 8) {
        errors.push(issue('ZIP_METHOD_UNSUPPORTED', 'روش فشرده‌سازی فایل «' + name + '» پشتیبانی نمی‌شود.'));
        continue;
      }
      if (localOffset + 30 > bytes.length || u32(bytes, localOffset) !== 0x04034b50) {
        errors.push(issue('ZIP_INVALID', 'سرآیند فایل «' + name + '» معتبر نیست.'));
        continue;
      }
      const localNameLen = u16(bytes, localOffset + 26);
      const localExtraLen = u16(bytes, localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      if (dataStart + compressedSize > bytes.length) {
        errors.push(issue('ZIP_INVALID', 'داده‌های فایل «' + name + '» از محدوده بسته بیرون است.'));
        continue;
      }
      const raw = bytes.subarray(dataStart, dataStart + compressedSize);
      const entry = {
        name: name,
        method: method,
        size: uncompressedSize,
        compressedSize: compressedSize,
        data: null
      };
      entries.push(entry);
      if (method === 0) {
        entry.data = raw;
      } else {
        tasks.push(
          inflateRaw(raw).then(
            (out) => {
              if (out.length !== uncompressedSize) {
                errors.push(issue('ZIP_INVALID', 'حجم باز‌شده فایل «' + name + '» با فهرست بسته نمی‌خواند.'));
                return;
              }
              entry.data = out;
            },
            () => {
              errors.push(issue('ZIP_INFLATE_FAILED', 'باز کردن فایل فشرده «' + name + '» ممکن نشد.'));
            }
          )
        );
      }
    }

    return Promise.all(tasks).then(() => ({ entries: entries, errors: errors }));
  }

  // --------------------------------------------------------- path hardening
  function checkEntryName(name, errors, warnings, ignored) {
    const raw = String(name || '');
    if (!raw || raw.length > LIMITS.maxNameLength) {
      errors.push(issue('BAD_PATH', 'نام فایل داخل بسته معتبر نیست.'));
      return null;
    }
    if (raw.indexOf('\\') >= 0) {
      errors.push(issue('BAD_PATH', 'مسیر «' + raw + '» از بک‌اسلش استفاده می‌کند؛ مسیرها باید با «/» باشند.'));
      return null;
    }
    if (/[\u0000-\u001f\u007f]/.test(raw)) {
      errors.push(issue('BAD_PATH', 'مسیر «' + raw + '» نویسه کنترلی دارد.'));
      return null;
    }
    if (raw.charAt(0) === '/' || /^[a-zA-Z]:/.test(raw)) {
      errors.push(issue('ABSOLUTE_PATH', 'مسیر مطلق «' + raw + '» در بسته پذیرفته نمی‌شود.'));
      return null;
    }
    if (raw.indexOf('__MACOSX/') === 0) {
      warnings.push(issue('MACOSX_ARTIFACT', 'فایل‌های جانبی macOS نادیده گرفته شد.', 'warn'));
      ignored.push(raw);
      return null;
    }
    // A ZIP may carry directory entries (`assets/`, `assets/img/`). The trailing
    // slash is the directory marker, not an empty path segment: the path is
    // checked without it and the entry is skipped, because a directory holds no
    // content. Every traversal rule below still applies to what is left, so a
    // directory name can never smuggle a path out of the package.
    const isDirectory = raw.slice(-1) === '/';
    const path = isDirectory ? raw.slice(0, -1) : raw;
    if (!path) {
      errors.push(issue('BAD_PATH', 'نام مسیر «' + raw + '» معتبر نیست.'));
      return null;
    }
    const segments = path.split('/');
    if (segments.some((seg) => seg === '..')) {
      errors.push(issue('PATH_TRAVERSAL', 'مسیر «' + raw + '» تلاش برای خروج از پوشه بسته دارد.'));
      return null;
    }
    if (segments.some((seg) => seg === '')) {
      errors.push(issue('BAD_PATH', 'مسیر «' + raw + '» بخش خالی دارد؛ مسیرهای داخل بسته باید یکدست باشند.'));
      return null;
    }
    if (segments.some((seg) => seg.charAt(0) === '.')) {
      warnings.push(issue('HIDDEN_FILE', 'فایل پنهان «' + raw + '» نادیده گرفته شد.', 'warn'));
      ignored.push(raw);
      return null;
    }
    // A directory carries no data, but its name is still held to the same
    // content rules: being a folder is never a way past them.
    const ext = extOf(path);
    if (BLOCKED_EXT.indexOf(ext) >= 0) {
      errors.push(issue('EXECUTABLE_CONTENT', 'فایل «' + raw + '» از نوع اجرایی یا فعال است و پذیرفته نمی‌شود.'));
      return null;
    }
    if (isDirectory) {
      ignored.push(raw);
      return null;
    }
    if (ALLOWED_ROOT_FILES.indexOf(raw) < 0) {
      if (raw.indexOf('assets/') !== 0) {
        warnings.push(issue('UNEXPECTED_FILE', 'فایل «' + raw + '» خارج از ساختار CMQ است و نادیده گرفته شد.', 'warn'));
        ignored.push(raw);
        return null;
      }
      if (!ASSET_MIME[ext]) {
        warnings.push(issue('UNSUPPORTED_ASSET', 'نوع فایل «' + raw + '» به‌عنوان دارایی آموزشی پشتیبانی نمی‌شود.', 'warn'));
        ignored.push(raw);
        return null;
      }
    }
    return raw;
  }

  // ------------------------------------------------------ field normalizers
  function toNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value.replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))));
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  function normalizeConfidence(input) {
    const out = { overall: null, text: null, options: null, answer: null, score: null, image: null };
    if (input == null) return out;
    if (typeof input === 'number' || typeof input === 'string') {
      const n = toNumber(input);
      out.overall = n == null ? null : U.clamp(n, 0, 1);
      return out;
    }
    if (typeof input !== 'object') return out;
    ['overall', 'text', 'options', 'answer', 'score', 'image'].forEach((key) => {
      const n = toNumber(input[key]);
      if (n != null) out[key] = U.clamp(n, 0, 1);
    });
    if (out.overall == null) {
      const values = ['text', 'options', 'answer', 'score', 'image'].map((k) => out[k]).filter((v) => v != null);
      out.overall = values.length ? Math.min.apply(null, values) : null;
    }
    return out;
  }

  function normalizeProvenance(value, warnings) {
    const raw = String(value || '').trim().toLowerCase();
    if (PROVENANCE.indexOf(raw) >= 0) return raw;
    if (!raw) {
      warnings.push(issue('MISSING_PROVENANCE', 'منشأ پاسخ در بسته مشخص نشده است.', 'warn'));
      return 'unknown';
    }
    warnings.push(issue('UNKNOWN_PROVENANCE', 'منشأ پاسخ «' + value + '» شناخته نشد؛ نامشخص در نظر گرفته شد.', 'warn'));
    return 'unknown';
  }

  /**
   * A package may write a subject in any spelling ("مطالعات", "مطالعات اجتماعی",
   * "ریاضیات"). It is resolved to the standard catalog entry so one subject is
   * never stored twice. A name the catalog does not know is kept exactly as
   * written and reported — it is never replaced by a different subject.
   */
  function canonicalSubject(value, list) {
    const raw = U.safeText(value || '', 60);
    if (!raw) return { name: '', standard: true };
    const T = CM.taxonomy;
    if (!T || typeof T.resolveSubject !== 'function') return { name: raw, standard: true };
    const names = Array.isArray(list) && list.length ? list : (T.SUBJECTS || []);
    const resolved = T.resolveSubject(names, raw);
    return { name: resolved || raw, standard: !!resolved };
  }

  /**
   * A package may write the lesson number as a number, a numeric string, an
   * array of numbers (a question that belongs to several lessons) or a
   * {from,to} range. Anything unusable is reported and dropped — never mapped
   * to some other lesson.
   */
  function lessonFromPackage(q, warnings) {
    const raw = q.lesson != null ? q.lesson : q.lessonFrom;
    let from = null;
    let to = null;
    if (Array.isArray(raw)) {
      const numbers = raw.map((value) => toNumber(value)).filter((value) => value != null);
      if (numbers.length) {
        from = Math.min.apply(null, numbers);
        to = Math.max.apply(null, numbers);
      }
    } else if (raw && typeof raw === 'object') {
      from = toNumber(raw.from);
      to = toNumber(raw.to);
    } else {
      from = toNumber(raw);
      to = toNumber(q.lessonTo);
    }
    const range = CM.schema.normalizeLessonRange({ lesson: from, lessonTo: to });
    if (raw != null && range.lesson == null) {
      warnings.push(issue(
        'LESSON_INVALID',
        'شماره درس «' + U.safeText(String(raw), 40) + '» معتبر نیست (عدد صحیح بین ۱ و ۹۹).',
        'warn'
      ));
    }
    return range;
  }

  function optionTexts(rawOptions) {
    if (!Array.isArray(rawOptions)) return null;
    const texts = rawOptions.map((opt) => {
      if (typeof opt === 'string') return U.safeText(opt, 400);
      if (opt && typeof opt === 'object') return U.safeText(opt.text || opt.label || '', 400);
      return '';
    });
    return texts;
  }

  function optionIdAt(rawOptions, index) {
    const opt = rawOptions[index];
    return opt && typeof opt === 'object' && opt.id != null ? String(opt.id) : null;
  }

  /**
   * A stable hash so a package's option layout is identical every time it is
   * read — no Math.random, so re-opening the same package never moves the key.
   */
  function stableHash(text) {
    let hash = 2166136261;
    const str = String(text == null ? '' : text);
    for (let i = 0; i < str.length; i += 1) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  /**
   * Spreads the correct option across every position. A model tends to put the
   * key first; the package must not. Option texts and their relation to the
   * answer are untouched — only the position changes, and `correct` is remapped
   * to the new position, so the stored key still points at the right option.
   *
   * Targets are handed out from a scrambled question order and always pick the
   * least-used position, so across the set every position is used equally often
   * (differing by at most one) while the sequence stays unpredictable.
   */
  function balanceOptionPositions(drafts) {
    const rows = [];
    (drafts || []).forEach((draft) => {
      if (!draft || draft.type !== 'mcq') return;
      const options = Array.isArray(draft.options) ? draft.options : [];
      if (options.length < 2) return;
      if (!Number.isInteger(draft.correct) || draft.correct < 0 || draft.correct >= options.length) return;
      rows.push(draft);
    });
    if (rows.length < 2) return;
    const order = rows
      .map((draft, index) => ({ draft: draft, key: stableHash(draft.text + '|' + draft.cmqId), index: index }))
      .sort((a, b) => (a.key - b.key) || (a.index - b.index));
    const used = new Map();
    order.forEach((entry) => {
      const draft = entry.draft;
      const count = draft.options.length;
      let target = 0;
      let best = Infinity;
      for (let pos = 0; pos < count; pos += 1) {
        const seen = used.get(pos) || 0;
        if (seen < best) {
          best = seen;
          target = pos;
        }
      }
      used.set(target, (used.get(target) || 0) + 1);
      if (target === draft.correct) return;
      const next = draft.options.slice();
      const moved = next.splice(draft.correct, 1)[0];
      next.splice(target, 0, moved);
      draft.options = next;
      draft.correct = target;
    });
  }

  /**
   * Review flags (never rejections) for a distractor that repeats the stem, or
   * options so close to each other that the key blurs. They mark the question
   * for the teacher instead of refusing the whole package.
   */
  function optionQualityWarnings(type, stem, options, correct) {
    const rows = [];
    const texts = Array.isArray(options) ? options : [];
    const keySet = new Set(type === 'multi'
      ? (Array.isArray(correct && correct.correctIndexes) ? correct.correctIndexes : [])
      : (Number.isInteger(correct && correct.correct) ? [correct.correct] : []));
    const stemNorm = U.normalizeAnswer(stem || '');
    if (stemNorm) {
      texts.forEach((text, index) => {
        const norm = U.normalizeAnswer(text || '');
        if (!norm || keySet.has(index)) return;
        if (norm === stemNorm) {
          rows.push(issue('OPTION_REPEATS_STEM', 'گزینهٔ «' + U.safeText(text, 60) + '» همان متن صورت سؤال است؛ آن را بازنویسی کنید.', 'warn'));
        } else if (norm.length >= 4 && stemNorm.indexOf(norm) >= 0) {
          rows.push(issue('OPTION_REPEATS_STEM', 'گزینهٔ «' + U.safeText(text, 60) + '» عبارتی از صورت سؤال را تکرار می‌کند و پاسخ را لو می‌دهد.', 'warn'));
        }
      });
    }
    // Two options where one contains the other are not a real choice.
    for (let i = 0; i < texts.length; i += 1) {
      const a = U.normalizeAnswer(texts[i] || '');
      if (!a || a.length < 4) continue;
      for (let j = 0; j < texts.length; j += 1) {
        if (i === j) continue;
        const b = U.normalizeAnswer(texts[j] || '');
        if (!b || b.length < 4) continue;
        if (a !== b && b.indexOf(a) >= 0) {
          rows.push(issue('OPTION_TOO_SIMILAR', 'گزینه‌های «' + U.safeText(texts[i], 40) + '» و «' + U.safeText(texts[j], 40) + '» بیش از حد به هم نزدیک‌اند.', 'warn'));
          return rows;
        }
      }
    }
    return rows;
  }

  /**
   * Resolves a CMQ answer value to the shape this application grades:
   * {correct} for mcq/tf, {acceptedAnswers} for short/fill.
   */
  function normalizeAnswer(type, value, rawOptions, warnings) {
    const appType = APP_TYPE[type];
    if (appType === 'mcq') {
      const options = optionTexts(rawOptions) || [];
      if (Array.isArray(value)) {
        if (value.length === 1) return normalizeAnswer(type, value[0], rawOptions, warnings);
        warnings.push(issue('INVALID_ANSWER', 'سؤال تک‌گزینه‌ای بیش از یک پاسخ صحیح دارد.', 'error'));
        return { correct: null };
      }
      if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim()))) {
        const index = Number(value);
        if (index >= 0 && index < options.length) return { correct: index };
        warnings.push(issue('INVALID_ANSWER', 'شماره گزینه صحیح خارج از محدوده گزینه‌ها است.', 'error'));
        return { correct: null };
      }
      if (typeof value === 'string' && value.trim()) {
        const wanted = U.normalizeAnswer(value);
        let index = options.findIndex((text) => U.normalizeAnswer(text) === wanted);
        if (index < 0) {
          index = rawOptions.findIndex((opt) => opt && typeof opt === 'object' && String(opt.id) === value);
        }
        if (index >= 0) return { correct: index };
        warnings.push(issue('INVALID_ANSWER', 'پاسخ صحیح با هیچ‌یک از گزینه‌ها مطابقت ندارد.', 'error'));
        return { correct: null };
      }
      return { correct: null };
    }
    if (appType === 'multi') {
      const options = optionTexts(rawOptions) || [];
      const list = Array.isArray(value) ? value : [value];
      const indexes = [];
      list.forEach((item) => {
        let index = -1;
        if (typeof item === 'number' || (typeof item === 'string' && /^\d+$/.test(item.trim()))) {
          index = Number(item);
        } else if (typeof item === 'string' && item.trim()) {
          const wanted = U.normalizeAnswer(item);
          index = options.findIndex((text) => U.normalizeAnswer(text) === wanted);
          if (index < 0) {
            index = rawOptions.findIndex((opt) => opt && typeof opt === 'object' && String(opt.id) === item);
          }
        }
        if (Number.isInteger(index) && index >= 0 && index < options.length && indexes.indexOf(index) < 0) {
          indexes.push(index);
        } else {
          warnings.push(issue('INVALID_ANSWER', 'یکی از پاسخ‌های صحیح چندگزینه‌ای با گزینه‌ها مطابقت ندارد.', 'error'));
        }
      });
      indexes.sort((a, b) => a - b);
      if (!indexes.length) warnings.push(issue('INVALID_ANSWER', 'سؤال چندگزینه‌ای پاسخ صحیح ندارد.', 'error'));
      return { correctIndexes: indexes };
    }
    if (appType === 'matching') {
      const list = Array.isArray(value) ? value : [];
      const pairs = [];
      list.forEach((item, index) => {
        let left = '';
        let right = '';
        if (Array.isArray(item)) {
          left = item[0];
          right = item[1];
        } else if (item && typeof item === 'object') {
          left = item.left;
          right = item.right;
        }
        const cleanLeft = U.safeText(left == null ? '' : left, 400);
        const cleanRight = U.safeText(right == null ? '' : right, 400);
        if (!cleanLeft || !cleanRight) {
          warnings.push(issue('INVALID_ANSWER', 'جفت شماره ' + U.faNum(index + 1) + ' در پاسخ تطبیق کامل نیست.', 'error'));
          return;
        }
        pairs.push({ id: 'pair_cmq_' + (index + 1), left: cleanLeft, right: cleanRight });
      });
      if (pairs.length < 2) {
        warnings.push(issue('INVALID_ANSWER', 'سؤال تطبیق باید حداقل دو جفت داشته باشد.', 'error'));
      }
      return { pairs: pairs };
    }
    if (appType === 'numeric') {
      const n = toNumber(value);
      if (n == null) {
        warnings.push(issue('INVALID_ANSWER', 'پاسخ عددی قابل خواندن نیست.', 'error'));
        return { numericAnswer: null };
      }
      return { numericAnswer: n };
    }
    if (appType === 'tf') {
      if (value === true || value === 'true' || value === 'درست' || value === 1 || value === '1') return { correct: true };
      if (value === false || value === 'false' || value === 'نادرست' || value === 0 || value === '0') return { correct: false };
      if (value != null) warnings.push(issue('INVALID_ANSWER', 'پاسخ درست/نادرست باید true یا false باشد.', 'error'));
      return { correct: null };
    }
    if (appType === 'short' || appType === 'fill') {
      const list = Array.isArray(value) ? value : [value];
      const accepted = list
        .map((item) => (typeof item === 'object' && item ? item.value : item))
        .map((item) => (item == null ? '' : U.safeText(String(item), 300)))
        .filter(Boolean);
      if (!accepted.length && value != null) {
        warnings.push(issue('INVALID_ANSWER', 'پاسخ کوتاه قابل خواندن نیست.', 'error'));
      }
      return { acceptedAnswers: accepted };
    }
    return {};
  }

  // ------------------------------------------------------------- validation
  function normalizeManifest(raw, ctx) {
    const errors = ctx.errors;
    const warnings = ctx.warnings;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(issue('MANIFEST_INVALID', 'manifest.json باید یک شیء JSON باشد.'));
      return null;
    }
    if (String(raw.format || '') !== FORMAT) {
      errors.push(issue('FORMAT_UNKNOWN', 'شناسه قالب «' + String(raw.format || '—') + '» نیست؛ این فایل بسته CMQ نیست.'));
    }
    const version = String(raw.schemaVersion || '');
    if (!/^\d+\.\d+\.\d+$/.test(version)) {
      errors.push(issue('MANIFEST_INVALID', 'نسخه schemaVersion در manifest.json معتبر نیست.'));
    } else if (Number(version.split('.')[0]) !== SUPPORTED_MAJOR) {
      errors.push(issue('SCHEMA_UNSUPPORTED', 'نسخه قالب CMQ (' + version + ') با این نسخه برنامه سازگار نیست.'));
    }
    if (raw.createdAt && Number.isNaN(Date.parse(raw.createdAt))) {
      warnings.push(issue('MANIFEST_WARNING', 'زمان ساخت بسته (createdAt) قابل خواندن نیست.', 'warn'));
    }
    const source = raw.source && typeof raw.source === 'object' ? raw.source : {};
    if (!source.fileName && !raw.sourceFileName) {
      warnings.push(issue('MANIFEST_WARNING', 'نام سند منبع در بسته ثبت نشده است.', 'warn'));
    }
    // Page text inside the package is a claim about the source, not the source:
    // it arrives in the same ZIP as the questions, so a fabricated question can
    // bring a fabricated «evidence» page with it. It is never used to ground
    // anything — the app extracts the uploaded document itself and matches
    // against that. The text is still counted, so a package that relies on it
    // is told plainly that it will not be used.
    const claimedPages = CM.cmqSource.normalizePages(source.pages).length;
    if (claimedPages) {
      warnings.push(issue(
        'SOURCE_TEXT_IGNORED',
        'متن صفحه‌های همراه بسته (' + U.faNum(claimedPages) + ' صفحه) به‌عنوان شاهد پذیرفته نمی‌شود؛ تطبیق هر سؤال فقط با متنی انجام می‌شود که برنامه خودش از فایل بارگذاری‌شده استخراج می‌کند.',
        'warn'
      ));
    }
    const claimedHash = String(source.sha256 || source.fileHash || '').trim().toLowerCase();
    const extraction = raw.extraction && typeof raw.extraction === 'object' ? raw.extraction : {};
    // The whole exam's mark, when the source states one. It is only ever
    // compared with the question scores: the package's total is never rewritten
    // here, and a missing total stays missing.
    const totalScoreRaw = raw.totalScore != null ? raw.totalScore : (source.totalScore != null ? source.totalScore : null);
    const totalScore = CM.scoring.readScore(totalScoreRaw);
    if (totalScore.state === 'invalid') {
      warnings.push(issue('MANIFEST_WARNING', 'بارم کل اعلام‌شده در manifest معتبر نیست و نادیده گرفته شد.', 'warn'));
    }
    return {
      format: FORMAT,
      schemaVersion: version || null,
      createdAt: raw.createdAt || null,
      generator: U.safeText(raw.generator || '', 120),
      source: {
        fileName: U.safeText(source.fileName || raw.sourceFileName || '', 200),
        pageCount: toNumber(source.pageCount),
        subject: U.safeText(source.subject || '', 60),
        grade: U.safeText(source.grade || '', 20),
        language: U.safeText(source.language || '', 20),
        // The file hash the package *claims* for its source, when it states
        // one. It is only ever compared with the hash of the file the teacher
        // actually uploaded; a mismatch means the package was built from a
        // different document, so nothing in it can be verified against this one.
        sha256: /^[a-f0-9]{64}$/.test(claimedHash) ? claimedHash : null,
        // Page text the package carries. Kept only to report that it is
        // ignored as evidence — never passed to the matcher.
        claimedPages: claimedPages
      },
      questionCount: toNumber(raw.questionCount),
      assetCount: toNumber(raw.assetCount),
      totalScore: totalScore.state === 'ok' ? totalScore.value : null,
      questionTypes: Array.isArray(raw.questionTypes) ? raw.questionTypes.map((t) => U.safeText(t, 40)).filter(Boolean) : [],
      extraction: {
        provider: U.safeText(extraction.provider || '', 80),
        model: U.safeText(extraction.model || '', 80),
        promptVersion: U.safeText(extraction.promptVersion || '', 40)
      },
      integrity: raw.integrity && typeof raw.integrity === 'object' ? {
        algorithm: U.safeText(raw.integrity.algorithm || '', 20),
        questionsSha256: U.safeText(raw.integrity.questionsSha256 || '', 80)
      } : null,
      notes: U.safeText(raw.notes || '', 1000)
    };
  }

  /**
   * A note the extractor writes about its own work — how it converted a
   * question, where it took the answer from, what the source did not say — is
   * review material, not feedback for the student. The auto-grade prompt asks
   * the model to describe its conversion "in explanation", so the note arrives
   * in the explanation field and used to travel all the way into the released
   * result. It is separated once, here, where the draft is built.
   *
   * The markers are deliberately narrow: each one is about the question or the
   * source document itself, never about the subject the question teaches
   * («انرژی پتانسیل به جنبشی تبدیل شده است» is an explanation, not a note).
   */
  const INTERNAL_NOTE_PATTERNS = [
    /روش تبدیل/,
    /(?:سؤال|پرسش|صورت سؤال|متن سؤال)[^.؟!\n]{0,60}?تبدیل\s*(?:شده|شد)(?:\s*(?:است|بود))?/,
    /عیناً از\s*(?:متن|جدول|سند|فایل|پاسخنامه)/,
    /(?:پاسخ[\u200c‌]?نامه|کلید\s+پاسخ|راهنمای\s+پاسخ)[^.!؟\n]{0,100}(?:می[‌ ]?گوید|آمده(?:\s+است)?|نوشته(?:\s+است)?|ذکر(?:\s+شده)?|نشان\s+می[‌ ]?دهد|بیان\s+می[‌ ]?کند)/,
    /^\s*این سؤال از\s*(?:متن|جدول|سند)/,
    /(?:متن|صورت) سؤال[^.؟!\n]{0,40}?(?:بازنویسی|تغییر)\s*شد/,
    // A note that points at the document instead of teaching the subject. The
    // answer sheet is written for the student, so a page, file, source or
    // «در تصویر می‌بینیم» reference is the extractor talking, not the lesson.
    /پاسخ[\u200c\s]?نامهٔ?\s*صفحه/,
    /(?:در|از|طبق)\s*(?:فایل|سند)\s*(?:PDF\s*)?(?:بارگذاری‌شده|آمده|استخراج|مربوط|اصلی)/,
    /طبق\s*(?:سند|پاسخنامه)/,
    /(?:در|طبق)\s*تصویر\s*(?:مشاهده|می‌بینیم|دیده)/
  ];

  function isInternalExtractionNote(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return false;
    return INTERNAL_NOTE_PATTERNS.some((pattern) => pattern.test(text));
  }

  /**
   * Splits an extractor-supplied explanation into the part a student may read
   * and the extraction note that stays with the review (`qcNote`). The result
   * says where the explanation came from, so nothing downstream has to guess
   * again: `extraction_note` is never released, `source` and `author` are.
   */
  function splitExtractedExplanation(value) {
    const text = U.safeText(value == null ? '' : value, LIMITS.maxQuestionText);
    if (!text) return { explanation: '', qcNote: '', explanationSource: '' };
    if (isInternalExtractionNote(text)) {
      return { explanation: '', qcNote: text, explanationSource: 'extraction_note' };
    }
    return { explanation: text, qcNote: '', explanationSource: 'source' };
  }

  /**
   * The explanation a student's result may show.
   *
   * The stored `explanationSource` decides for a question drafted under this
   * rule, and the same narrow markers decide for a question stored before it
   * (those rows carry no flag). A question whose explanation is an extraction
   * note releases nothing.
   */
  function releaseableExplanation(question) {
    const q = question || {};
    const text = String(q.explanation == null ? '' : q.explanation).trim();
    if (!text) return '';
    if (q.explanationSource === 'extraction_note') return '';
    if (isInternalExtractionNote(text)) return '';
    return text;
  }

  /**
   * The visible form of one string a student may read.
   *
   * Every visible field of a package — the question, its options, the grouped
   * statements, the pairs of a matching question, the accepted answers and the
   * explanation — goes through the shared normalizer, so the same text is
   * written the same way wherever it appears: Persian digits, a real ellipsis
   * instead of `\ldots`, and a formula that keeps its delimiters and its own
   * left-to-right order. What could not be repaired with certainty is returned
   * unchanged together with a finding, so the teacher sees it in review rather
   * than the student seeing raw code (src/core/cmq-visible-text.js).
   */
  function visibleText(value, findings, label) {
    const source = String(value == null ? '' : value);
    if (!source.trim() || !CM.cmqVisibleText) return source;
    const result = CM.cmqVisibleText.normalize(source, { label: label });
    result.findings.forEach((finding) => findings.push(finding));
    return result.text;
  }

  /**
   * The visible form of a question's standalone formulas.
   *
   * A formula entry is bare LaTeX that the renderer typesets exactly as stored
   * (`CM.math.formulaNode`), so it is normalized as one formula and never as a
   * sentence: its digits become Persian, its lengths and environment names keep
   * Latin digits, no `$` is added, and one that would not typeset is reported
   * under «فرمول مستقل» instead of being guessed into shape.
   */
  function visibleFormulas(input, findings) {
    const list = CM.schema.normalizeFormulas(input);
    if (!CM.cmqVisibleText || typeof CM.cmqVisibleText.normalizeFormula !== 'function') return list;
    return list.map((latex) => {
      const result = CM.cmqVisibleText.normalizeFormula(latex, { label: 'فرمول مستقل' });
      result.findings.forEach((finding) => findings.push(finding));
      return result.text;
    });
  }

  /**
   * Every visible string of a question, with the field it belongs to and the
   * name the teacher knows it by.
   *
   * One list for both rules that have to look at all of them: the importer's
   * normalization, and the approval gate's "is anything raw still in there?".
   */
  function visibleTextFields(draft) {
    const q = draft || {};
    const rows = [];
    const push = (field, label, value, options) => {
      const text = value == null ? '' : String(value);
      if (!text.trim()) return;
      const row = { field: field, label: label, value: text };
      if (options && options.formula) row.formula = true;
      rows.push(row);
    };
    const textOf = (value) => (value && typeof value === 'object' ? value.text : value);
    push('text', 'متن سؤال', textOf(q.text));
    (Array.isArray(q.options) ? q.options : []).forEach((option, index) => {
      push('options', 'گزینهٔ ' + U.faNum(index + 1), textOf(option));
    });
    (Array.isArray(q.statements) ? q.statements : []).forEach((row, index) => {
      push('text', 'گزارهٔ ' + U.faNum(index + 1), textOf(row));
    });
    (Array.isArray(q.pairs) ? q.pairs : []).forEach((pair, index) => {
      push('answer', 'جفت تطبیقی ' + U.faNum(index + 1), pair && pair.left);
      push('answer', 'جفت تطبیقی ' + U.faNum(index + 1), pair && pair.right);
    });
    (Array.isArray(q.acceptedAnswers) ? q.acceptedAnswers : []).forEach((answer, index) => {
      push('answer', 'پاسخ پذیرفته‌شدهٔ ' + U.faNum(index + 1), textOf(answer));
    });
    // A standalone formula is what `CM.math.formulaNode` typesets, so it is read
    // as one formula and not as a sentence that may contain formulas: no `$` is
    // added to it and none belongs in it.
    (Array.isArray(q.formulas) ? q.formulas : []).forEach((formula) => {
      const latex = typeof formula === 'string' ? formula : (formula && formula.latex);
      push('formulas', 'فرمول مستقل', latex, { formula: true });
    });
    push('explanation', 'توضیح پاسخ‌نامه', q.explanation);
    return rows;
  }

  /**
   * The final result a source answer sheet states, when it states one.
   *
   * A sheet states its result in one of two shapes: after a closing label
   * («پاسخ نهایی: ۴۹»، «جواب صحیح = ۴۹»), or as the right-hand side of the last
   * calculation it shows (`$5 + 11 \times 4 = 49$`). Nothing else counts as the
   * answer: a number that merely appears in the prose (a page number, a count of
   * steps, a year) is not a claim about the result, and reading one as such
   * would report a contradiction that does not exist.
   *
   * Two limits keep a false contradiction out of the review:
   *
   *  - the generic «نتیجه» is only read as a label (`نتیجه:` / `نتیجه =`). A step
   *    sentence («در نتیجه ۱۱ بار ۴ واحد اضافه می‌کنیم») is not a final answer,
   *    and its ۱۱ is not one either;
   *  - the result must be one plain number. A fraction (`\frac{1}{2}`), a root,
   *    a power or an expression is never guessed from its first number: it is
   *    returned as `unclear` for the teacher, never compared.
   */
  const FINAL_ANSWER_LABEL = /(?:پاسخ\s+نهایی|پاسخ\s+صحیح|جواب\s+نهایی|جواب\s+صحیح|نتیجه[ٔ]?\s+نهایی)\s*[:=]?\s*/g;
  const RESULT_LABEL = /نتیجه\s*[:=]\s*/g;
  // A number that is the whole result: digits, optionally signed and decimal.
  const SHEET_NUMBER = /^[-+]?\d+(?:[.,]\d+)?/;
  // What may not follow it — another number, a fraction bar, a power, a brace or
  // a command — because then the value is more than one number.
  const SHEET_NUMBER_TAIL = /^\s*(?:\d|\/|\^|\{|\}|\\[a-zA-Z])/;
  const PERSIAN_TO_LATIN = (value) => String(value == null ? '' : value)
    .replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)))
    .replace(/٫/g, '.');

  /** The plain number a fragment starts with, or null when it is more than a number. */
  function plainResultNumber(fragment) {
    const text = PERSIAN_TO_LATIN(fragment).trim();
    const match = SHEET_NUMBER.exec(text);
    if (!match) return null;
    if (SHEET_NUMBER_TAIL.test(text.slice(match[0].length))) return null;
    const value = Number(match[0].replace(',', '.'));
    return Number.isFinite(value) ? { value: value, raw: match[0] } : null;
  }

  function statedFinalResult(explanation) {
    const text = String(explanation == null ? '' : explanation);
    if (!text.trim()) return null;

    // A closing label is the strongest statement the sheet can make.
    let marker = null;
    let match;
    FINAL_ANSWER_LABEL.lastIndex = 0;
    while ((match = FINAL_ANSWER_LABEL.exec(text))) marker = match;
    if (!marker) {
      RESULT_LABEL.lastIndex = 0;
      while ((match = RESULT_LABEL.exec(text))) marker = match;
    }
    if (marker) {
      const after = text.slice(marker.index + marker[0].length);
      const stated = plainResultNumber(after);
      if (stated) return stated;
      return { unclear: true, raw: after.replace(/\s+/g, ' ').trim().slice(0, 60) };
    }

    // Otherwise: the right-hand side of the last calculation the sheet shows.
    const segments = (CM.mathText && typeof CM.mathText.parse === 'function') ? CM.mathText.parse(text) : [];
    let last = null;
    segments.forEach((segment) => {
      if (segment.type !== 'math') return;
      const latex = PERSIAN_TO_LATIN(segment.latex).replace(/\\[a-zA-Z]+/g, ' ');
      const equals = latex.lastIndexOf('=');
      if (equals < 0) return;
      const right = latex.slice(equals + 1);
      const stated = plainResultNumber(right);
      last = stated || { unclear: true, raw: right.replace(/\s+/g, ' ').trim().slice(0, 60) };
    });
    return last;
  }

  /**
   * The contradiction between an answer sheet and the key it is stored with.
   *
   * The sheet is what the student reads and the key is what the question is
   * graded on, so the two must state the same result. When they do not, the
   * recorded answer is kept exactly as the source stated it — a model's own
   * arithmetic never replaces the reference answer — and the question waits for
   * the teacher to settle which one is right.
   *
   * A result that cannot be read as one number is never turned into a
   * contradiction: it comes back as `unclear` so the teacher compares it by
   * hand, because a fraction or a root read as its first number would report a
   * disagreement the source never made.
   */
  function answerSheetConflict(draft) {
    const q = draft || {};
    const key = q.numericAnswer;
    // Only a numeric key can be compared with a stated result; without one there
    // is nothing to contradict.
    if (key == null || !Number.isFinite(Number(key))) return null;
    const stated = statedFinalResult(q.explanation);
    if (!stated) return null;
    if (stated.unclear) {
      return {
        unclear: true,
        raw: stated.raw,
        message: 'نتیجهٔ پاسخ‌نامه به‌صورت یک عدد روشن نوشته نشده است («' + (stated.raw || '—') +
          '»)؛ تعارضی ثبت نشد و مقایسهٔ پاسخ برای بررسی معلم علامت گذاشته شد.'
      };
    }
    if (stated.value === Number(key)) return null;
    return {
      stated: stated.value,
      key: Number(key),
      message: 'پاسخ نهایی در پاسخ‌نامه («' + U.faNum(stated.value) + '») با پاسخ ثبت‌شده («' + U.faNum(key) +
        '») یکی نیست؛ پاسخ ثبت‌شده بدون تغییر نگه داشته شد. پیش از تأیید، پاسخ‌نامه یا کلید را با پاسخ‌نامهٔ منبع هماهنگ کنید.'
    };
  }

  function normalizeQuestion(raw, index, ctx) {
    const warnings = [];
    const invalid = [];
    const errors = ctx.errors;
    const q = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    if (!q) {
      errors.push(issue('QUESTION_INVALID', 'سؤال شماره ' + U.faNum(index + 1) + ' ساختار معتبری ندارد.'));
      return null;
    }
    const cmqId = U.safeText(q.id || q.questionId || '', 80);
    if (!cmqId) {
      errors.push(issue('QUESTION_INVALID', 'شناسه سؤال شماره ' + U.faNum(index + 1) + ' خالی است.'));
      return null;
    }
    if (ctx.seenIds.has(cmqId)) {
      errors.push(issue('DUPLICATE_QUESTION_ID', 'شناسه سؤال «' + cmqId + '» تکراری است.'));
      return null;
    }
    ctx.seenIds.add(cmqId);

    const questionType = String(q.type || '');
    const claimedOriginalType = String(q.originalType || questionType);
    const originalType = CMQ_TYPES[claimedOriginalType] ? claimedOriginalType : questionType;
    if (!CMQ_TYPES[questionType]) {
      warnings.push(issue('UNSUPPORTED_TYPE', 'نوع سؤال «' + (questionType || '—') + '» در قالب CMQ شناخته نشده است.', 'warn'));
    }
    const appType = APP_TYPE[questionType] || null;
    if (CMQ_TYPES[questionType] && !appType) {
      warnings.push(issue('TYPE_NOT_GRADABLE', 'نوع «' + CMQ_TYPES[questionType] + '» در این نسخه تصحیح خودکار نمی‌شود؛ پیش از تأیید، نوع سؤال را تغییر دهید یا آن را حذف کنید.', 'warn'));
    }

    // Every visible string of this question is normalized once, here, and the
    // findings it produced are reported on the question below.
    const visibleFindings = [];
    const text = visibleText(U.safeText(q.text || '', LIMITS.maxQuestionText), visibleFindings, 'متن سؤال');
    if (!text) invalid.push(issue('QUESTION_TEXT_MISSING', 'متن سؤال خالی است.', 'error'));

    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const options = (optionTexts(rawOptions) || [])
      .map((option, optionIndex) => visibleText(option, visibleFindings, 'گزینهٔ ' + U.faNum(optionIndex + 1)));
    const needsOptions = questionType === 'single_choice' || questionType === 'multiple_select';
    if (needsOptions) {
      if (options.length < 2) invalid.push(issue('OPTIONS_INVALID', 'سؤال گزینه‌ای باید حداقل دو گزینه داشته باشد.', 'error'));
      if (options.length > LIMITS.maxOptions) invalid.push(issue('OPTIONS_INVALID', 'تعداد گزینه‌ها بیش از حد مجاز است.', 'error'));
      if (options.some((opt) => !opt)) invalid.push(issue('OPTIONS_INVALID', 'یکی از گزینه‌ها خالی است.', 'error'));
    }

    const answer = q.answer && typeof q.answer === 'object' ? q.answer : { value: q.answer };
    const provenance = normalizeProvenance(answer.provenance, warnings);
    // A grouped true/false question states its answers on its statements, not
    // in a single `answer.value`, so it counts as answered.
    const hasStatements = questionType === 'true_false' && Array.isArray(q.statements) && q.statements.length > 0;
    const hasAnswerValue = hasStatements || (answer.value !== undefined && answer.value !== null && answer.value !== '');
    if (!hasAnswerValue && appType && appType !== 'essay') {
      warnings.push(issue('ANSWER_MISSING', 'پاسخ صحیح در بسته نیامده است؛ معلم باید آن را تعیین کند.', 'warn'));
    }
    const normalized = hasAnswerValue ? normalizeAnswer(questionType, answer.value, rawOptions, warnings) : {};
    warnings.forEach((w) => {
      if (w.severity === 'error') invalid.push(w);
    });
    // A shallow question whose distractors repeat the stem or each other is
    // kept for the teacher but flagged, not silently approved.
    if (needsOptions) {
      optionQualityWarnings(appType, text, options, normalized).forEach((w) => warnings.push(w));
    }

    // The package's score is kept exactly as stated: no rounding, no fallback.
    // A missing score and an unusable one stay distinct, because the teacher
    // must decide each of them and the two need different guidance.
    const scoreRaw = q.score != null ? q.score : q.points;
    const scored = CM.scoring.readScore(scoreRaw);
    if (scored.state === 'missing') {
      warnings.push(issue('SCORE_MISSING', 'بارم سؤال در بسته مشخص نشده است؛ بارم را تعیین کنید یا از پیشنهاد هوش مصنوعی استفاده کنید.', 'warn'));
    } else if (scored.state === 'invalid') {
      warnings.push(issue('SCORE_INVALID', 'بارم «' + U.safeText(String(scoreRaw), 40) + '» در بسته معتبر نیست (باید بیشتر از صفر و حداکثر ۱۰۰ باشد)؛ آن را اصلاح کنید.', 'warn'));
    }
    const points = scored.state === 'ok' ? scored.value : null;
    const scoreState = scored.state === 'ok' ? 'pdf' : scored.state;

    // Grouped true/false (CMQ 3.0): every statement carries its own text, its
    // own true/false answer and its own mark. A package that states statements
    // is never read as one boolean claim, and a statement is never dropped
    // silently — a broken one becomes an error-level warning on the question.
    const statements = [];
    if (questionType === 'true_false' && Array.isArray(q.statements) && q.statements.length) {
      q.statements.forEach((raw, statementIndex) => {
        const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        const label = U.faNum(statementIndex + 1);
        const statementText = visibleText(
          U.safeText(row.text != null ? row.text : row.statement, 1000),
          visibleFindings,
          'گزارهٔ ' + label
        );
        const rawValue = row.answer !== undefined ? row.answer : (row.value !== undefined ? row.value : row.correct);
        let statementCorrect = null;
        if (rawValue === true || rawValue === 'true' || rawValue === 'درست') statementCorrect = true;
        else if (rawValue === false || rawValue === 'false' || rawValue === 'نادرست') statementCorrect = false;
        // Whether the package stated the answer as a real JSON boolean. A string
        // or a 0/1 is still read (legacy packages), but a package that declares
        // the CMQ 3.0 contract is held to the boolean rule it was written for.
        const answerStated = rawValue === true || rawValue === false;
        const statementScore = CM.scoring.readScore(row.score != null ? row.score : row.points);
        if (!statementText) {
          warnings.push(issue('STATEMENT_TEXT_MISSING', 'متن گزارهٔ ' + label + ' در بسته نیامده است.', 'error'));
        }
        if (statementCorrect == null) {
          warnings.push(issue('STATEMENT_ANSWER_MISSING', 'پاسخ درست یا نادرست گزارهٔ ' + label + ' مشخص نیست.', 'error'));
        }
        if (statementScore.state !== 'ok') {
          warnings.push(issue(
            'STATEMENT_SCORE_INVALID',
            statementScore.reason === 'QUARTER'
              ? 'بارم گزارهٔ ' + label + ' باید مضربی از ۰٫۲۵ باشد.'
              : 'بارم گزارهٔ ' + label + ' باید عددی بین ۰٫۲۵ و ۱۰۰ باشد.',
            'error'
          ));
        }
        statements.push({
          id: U.safeText(row.id || ('stmt-' + (statementIndex + 1)), 80),
          text: statementText,
          correct: statementCorrect,
          points: statementScore.state === 'ok' ? statementScore.value : null,
          scoreState: statementScore.state === 'ok' ? 'pdf' : statementScore.state,
          answerStated: answerStated
        });
      });
    }

    // A package that declares the CMQ 3.0 contract must state, at the question
    // level, where the grouped answers came from. A missing or unknown origin is
    // an error on the question — never a silent default — so the teacher can not
    // approve an answer whose origin the package never stated. The check runs
    // when the package is read: a teacher who later confirms or edits the answer
    // legitimately moves the provenance to `teacher_confirmed`, and that is a
    // reviewed state, not a package claim.
    if (ctx.structureStrict && questionType === 'true_false' && statements.length) {
      if (provenance !== 'explicit' && provenance !== 'inferred') {
        invalid.push(issue(
          'STATEMENT_PROVENANCE_REQUIRED',
          'منشأ پاسخ سؤال درست و نادرست گروهی باید در answer.provenance سطح سؤال explicit یا inferred باشد.',
          'error'
        ));
      }
    }

    const confidence = normalizeConfidence(q.confidence);
    if (confidence.overall == null) {
      warnings.push(issue('CONFIDENCE_MISSING', 'شاخص اطمینان استخراج ثبت نشده است.', 'warn'));
    }

    const assetPaths = [];
    // The teacher's own alternative text for each picture, keyed by its path;
    // it travels to the gallery and to the student's page, so a diagram is
    // never an unlabelled image.
    const assetAlts = {};
    const rawAssets = Array.isArray(q.assets) ? q.assets : (q.assets ? [q.assets] : []);
    rawAssets.slice(0, LIMITS.maxAssetsPerQuestion).forEach((asset) => {
      const path = typeof asset === 'string' ? asset : (asset && asset.path) || '';
      const clean = String(path).trim();
      if (!clean) return;
      if (clean.indexOf('..') >= 0 || clean.charAt(0) === '/' || clean.indexOf('\\') >= 0) {
        invalid.push(issue('ASSET_PATH_INVALID', 'مسیر دارایی «' + clean + '» مجاز نیست.', 'error'));
        return;
      }
      if (!ctx.assets.has(clean)) {
        invalid.push(issue('ASSET_MISSING', 'دارایی «' + clean + '» در بسته وجود ندارد.', 'error'));
        return;
      }
      assetPaths.push(clean);
      if (asset && typeof asset === 'object') {
        const alt = U.safeText(String(asset.alt == null ? '' : asset.alt).replace(/\s+/g, ' ').trim(), 200);
        if (alt) assetAlts[clean] = alt;
      }
    });
    if (rawAssets.length > LIMITS.maxAssetsPerQuestion) {
      warnings.push(issue('ASSET_LIMIT', 'تعداد تصاویر سؤال بیش از حد مجاز است؛ بقیه نادیده گرفته شد.', 'warn'));
    }
    // A question the package itself says needs a figure, with no picture
    // attached, is exactly the question that would reach a student unreadable.
    // It stays reviewable, and the review says what is missing.
    const imageNeeded = q.imageNeeded === true || q.needsImage === true;
    if (imageNeeded && !assetPaths.length) {
      warnings.push(issue(
        'ASSET_REQUIRED_MISSING',
        'این سؤال به تصویر یا نمودار نیاز دارد، اما هیچ تصویری به آن پیوست نشده است؛ تصویر را از PDF جدا کنید یا دستی بیفزایید.',
        'warn'
      ));
    }

    // Bounded by the shared schema, then written the way a reader sees it, so the
    // offline review, the server payload and the bank carry exactly the same
    // sources with the same digits.
    const formulas = visibleFormulas(q.formulas, visibleFindings);

    const difficulty = DIFFICULTY_MAP[String(q.difficulty || '').toLowerCase()] || DIFFICULTY_MAP[q.difficulty] || '';
    if (!difficulty) warnings.push(issue('DIFFICULTY_MISSING', 'سطح دشواری مشخص نشده است؛ آن را تعیین کنید یا از هوش مصنوعی بخواهید آن را استخراج کند.', 'warn'));

    const subject = canonicalSubject(q.subject, ctx.subjects);
    if (!subject.standard) {
      warnings.push(issue('SUBJECT_UNKNOWN', 'درس «' + subject.name + '» در فهرست استاندارد درس‌ها نیست؛ آن را از فهرست درس‌ها انتخاب کنید.', 'warn'));
    }
    const lessonRange = lessonFromPackage(q, warnings);

    const extractorWarnings = (Array.isArray(q.warnings) ? q.warnings : [])
      .map((w) => (typeof w === 'string' ? w : (w && (w.message || w.code)) || ''))
      .map((w) => U.safeText(String(w), 300))
      .filter(Boolean)
      .slice(0, 20);

    // The package's explanation is separated once, before it can reach the
    // student: an extraction note stays with the review, an explanation of the
    // subject travels as the question's explanation.
    const extractedExplanation = splitExtractedExplanation(q.explanation || q.rubric || '');
    // A note that points at the document instead of teaching the subject is
    // kept for the review and never released — and the teacher is told why the
    // student will see no explanation, instead of an empty field appearing
    // without an explanation of its own.
    if (extractedExplanation.explanationSource === 'extraction_note') {
      warnings.push(issue(
        'EXPLANATION_SOURCE_NOTE',
        'توضیح ارسالی به فرایند استخراج یا پاسخ‌نامه ارجاع می‌دهد و برای دانش‌آموز منتشر نمی‌شود؛ آن را به شکل آموزش مستقیم موضوع بازنویسی کنید.',
        'warn'
      ));
    }

    const draft = {
      id: null,
      cmqId: cmqId,
      order: index,
      number: U.safeText(q.number != null ? String(q.number) : '', 20),
      type: appType || 'unsupported',
      originalType: originalType || 'unknown',
      text: text,
      options: options,
      correct: statements.length ? null : (normalized.correct == null ? null : normalized.correct),
      // A grouped question states its answers on its statements. A top-level
      // answer.value that actually carries a value is the shape the 3.0
      // contract refuses; a null placeholder is tolerated, because it states
      // no second answer.
      answerValueStated: statements.length > 0 && answer.value !== undefined && answer.value !== null && answer.value !== '',
      correctIndexes: normalized.correctIndexes || [],
      statements: statements,
      // The two columns of a matching question and the accepted forms of a
      // written answer are read by the student too, so they are written the
      // same way as the question itself.
      pairs: (normalized.pairs || []).map((pair) => ({
        id: pair.id,
        left: visibleText(pair.left, visibleFindings, 'جفت تطبیقی'),
        right: visibleText(pair.right, visibleFindings, 'جفت تطبیقی')
      })),
      shuffleRight: false,
      numericAnswer: normalized.numericAnswer == null ? null : normalized.numericAnswer,
      tolerance: 0,
      caseSensitive: false,
      acceptedAnswers: (normalized.acceptedAnswers || [])
        .map((answer) => visibleText(answer, visibleFindings, 'پاسخ')),
      points: points,
      scoreState: scoreState,
      scoreRaw: scored.state === 'ok' ? null : scoreRaw,
      subject: subject.name,
      topic: U.safeText(q.topic || '', 60),
      chapter: U.safeText(q.chapter || '', 120),
      lesson: lessonRange.lesson,
      lessonTo: lessonRange.lessonTo,
      difficulty: difficulty,
      explanation: visibleText(extractedExplanation.explanation, visibleFindings, 'توضیح'),
      // An extraction note is review material: it stays in the review and the
      // student's result never receives it (see releaseableExplanation).
      qcNote: extractedExplanation.qcNote,
      explanationSource: extractedExplanation.explanationSource,
      page: toNumber(q.page != null ? q.page : q.sourcePage),
      formulas: formulas,
      assets: assetPaths,
      assetAlts: assetAlts,
      imageNeeded: imageNeeded,
      provenance: provenance,
      confidence: confidence,
      extractorWarnings: extractorWarnings,
      warnings: [],
      status: 'review',
      approved: false,
      edited: false,
      // Which option-count contract this question is held to: the CMQ 3.0 one
      // for a package that declares it, the wider legacy rule otherwise.
      structureStrict: !!ctx.structureStrict,
      bankQuestionId: null
    };

    // One warning per distinct visible-text finding: the same stray command in
    // four options is one thing to repair, not four lines of review noise. It
    // runs here, after every visible field above — the question, the options,
    // the statements, the pairs, the accepted answers and the explanation — has
    // been normalized, so a finding from any of them reaches the teacher.
    const seenVisibleFindings = new Set();
    visibleFindings.forEach((finding) => {
      const key = finding.code + '|' + finding.message;
      if (seenVisibleFindings.has(key)) return;
      seenVisibleFindings.add(key);
      warnings.push(issue(finding.code, finding.message, finding.severity));
    });

    // The sheet and the key must tell the student the same thing. A
    // contradiction is reported here as well as blocking approval, so the
    // teacher reads it on the review card and not only on the field.
    const sheetConflict = answerSheetConflict(draft);
    if (sheetConflict) {
      // A stated result that cannot be read as one number is a «compare this by
      // hand» note, not a contradiction: it keeps its own code so the review
      // card says which of the two the teacher is looking at.
      warnings.push(issue(
        sheetConflict.unclear ? 'ANSWER_SHEET_RESULT_UNCLEAR' : 'ANSWER_SHEET_CONFLICT',
        sheetConflict.message,
        'warn'
      ));
    }

    invalid.forEach((item) => draft.warnings.push(item));
    warnings.forEach((item) => {
      if (item.severity !== 'error') draft.warnings.push(item);
    });
    draft.status = deriveStatus(draft, ctx.thresholds);
    return draft;
  }

  /**
   * Whether a package declares the CMQ 3.0 contract (schema 1.1.0 or later).
   * Such a package is held to the strict question rules — four options for a
   * single-answer question, four or five for a multiple-answer one — while an
   * older package keeps the wider rule it was written against.
   */
  function packageDeclaresContract(manifest) {
    const version = String((manifest && manifest.schemaVersion) || '');
    const parts = version.split('.');
    if (parts.length < 2) return false;
    const major = Number(parts[0]);
    const minor = Number(parts[1]);
    if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
    return major > 1 || (major === 1 && minor >= 1);
  }

  /**
   * A fill-in-the-blank question is a real sentence with the removed part
   * replaced by one blank marker, and its answer is exactly that removed part.
   * The prompt asks for it; these helpers measure it, so a package that copied
   * the rest of the source sentence into its key is caught here instead of
   * being stored as a "correct answer".
   */
  // The blank the prompt asks for is a run of underscores. An ellipsis counts as
  // a blank only when the question carries no underscore blank at all, so a
  // sentence that simply ends with «…» is punctuation, not a second blank.
  const FILL_BLANK_UNDERSCORES = /_{2,}/g;
  const FILL_BLANK_ELLIPSES = /\.{3,}|…/g;
  // A phrase longer than this is not refused — a genuinely long removed part is
  // allowed — but its boundary has to be looked at by the teacher.
  const FILL_ANSWER_MAX_WORDS = 12;
  // Auto-grade conversion accepts fill keys of one or two words only. The wider
  // legacy/manual fill-answer rule above remains unchanged.
  const FILL_AUTO_GRADE_MAX_WORDS = 2;

  function fillBlankPattern(text) {
    return String(text == null ? '' : text).match(FILL_BLANK_UNDERSCORES)
      ? FILL_BLANK_UNDERSCORES
      : FILL_BLANK_ELLIPSES;
  }

  function fillBlankCount(text) {
    const source = String(text == null ? '' : text);
    const matches = source.match(fillBlankPattern(source));
    return matches ? matches.length : 0;
  }

  function fillWordCount(value) {
    return String(value == null ? '' : value).trim().split(/\s+/).filter(Boolean).length;
  }

  function fillSentenceCount(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return 0;
    // A dot inside a number («۲٫۵», «1.5») is not the end of a sentence.
    return text
      .replace(/([0-9۰-۹])[.٫]([0-9۰-۹])/g, '$1$2')
      .split(/[.؟!؛]+/)
      .map((part) => part.trim())
      .filter(Boolean).length;
  }

  /** The answer put back in its blank: the sentence the teacher will read. */
  function fillCompletedSentence(text, answer) {
    const source = String(text == null ? '' : text);
    return source.replace(new RegExp(fillBlankPattern(source).source), String(answer == null ? '' : answer));
  }

  /** The words on each side of the blank, for the insertion test. */
  function fillNeighbours(text) {
    const source = String(text == null ? '' : text);
    const match = source.match(new RegExp(fillBlankPattern(source).source));
    if (!match) return { before: [], after: [] };
    const before = source.slice(0, match.index).trim().split(/\s+/).filter(Boolean);
    const after = source.slice(match.index + match[0].length).trim().split(/\s+/).filter(Boolean);
    return { before: before.slice(-2), after: after.slice(0, 2) };
  }

  /**
   * What the insertion test finds wrong with one fill question, as findings.
   *
   * `error` findings are wrong beyond doubt: the question has no blank, hides
   * several blanks behind one answer, answers with more than one sentence, or
   * answers with text that already stands next to the blank (so the completed
   * sentence reads twice). `warn` findings are the boundary doubts only a
   * teacher settles — an unusually long phrase is reported, never refused on
   * its length alone.
   */
  function fillAnswerFindings(question) {
    const q = question || {};
    const text = String(q.text == null ? '' : q.text);
    const answers = (Array.isArray(q.acceptedAnswers) ? q.acceptedAnswers : [])
      .map((value) => String(value == null ? '' : value).trim())
      .filter(Boolean);
    const findings = [];
    const push = (code, severity, message) => findings.push({ code: code, severity: severity, message: message });
    const blanks = fillBlankCount(text);
    if (!blanks) {
      push(
        'FILL_BLANK_MARKER_MISSING',
        'error',
        'صورت این سؤال هیچ جای خالی ندارد؛ سؤال جای خالی باید یک جملهٔ ناقص با یک جای خالی باشد، نه یک پرسش کامل.'
      );
    } else if (blanks > 1) {
      push(
        'FILL_BLANK_MULTIPLE',
        'error',
        'این سؤال ' + U.faNum(blanks) + ' جای خالی دارد؛ هر سؤال جای خالی فقط یک جای خالی دارد و هر جای خالی باید سؤال جداگانه با پاسخ مستقل خودش باشد.'
      );
    }
    const neighbours = fillNeighbours(text);
    const beforePhrase = U.normalizeAnswer(neighbours.before.join(' '));
    const afterPhrase = U.normalizeAnswer(neighbours.after.join(' '));
    answers.forEach((answer) => {
      const label = '«' + U.safeText(answer, 60) + '»';
      if (fillSentenceCount(answer) > 1) {
        push(
          'FILL_ANSWER_PARAGRAPH',
          'error',
          'پاسخ ' + label + ' بیش از یک جملهٔ مستقل دارد؛ پاسخ جای خالی فقط همان عبارت حذف‌شده است، نه ادامهٔ جملهٔ سند.'
        );
        return;
      }
      const normalized = U.normalizeAnswer(answer);
      const repeatsBefore = !!beforePhrase && normalized.indexOf(beforePhrase) === 0;
      const repeatsAfter = !!afterPhrase && normalized.length >= afterPhrase.length &&
        normalized.lastIndexOf(afterPhrase) === normalized.length - afterPhrase.length;
      if (repeatsBefore || repeatsAfter) {
        push(
          'FILL_ANSWER_REPEATS_CONTEXT',
          'error',
          'پاسخ ' + label + ' متنی را تکرار می‌کند که در صورت سؤال کنار جای خالی آمده است؛ جملهٔ کامل‌شده «' +
            U.safeText(fillCompletedSentence(text, answer), 120) + '» دو بار خوانده می‌شود.'
        );
        return;
      }
      if (fillWordCount(answer) > FILL_ANSWER_MAX_WORDS || (/[.؟!؛]\s*$/.test(answer) && fillWordCount(answer) > 4)) {
        push(
          'FILL_ANSWER_TOO_LONG',
          'warn',
          'پاسخ ' + label + ' برای یک جای خالی غیرعادی بلند است؛ مرز عبارت حذف‌شده و آزمون جایگذاری باید بررسی شود.'
        );
      }
    });
    return findings;
  }

  /**
   * Every structural rule a question must satisfy before it may be approved,
   * imported or put in an exam — in one function, used by the review state, the
   * approval gate, the auto-grade gate and the package report. It is never
   * enough for the prompt to *ask* for a shape: the package is measured.
   *
   * `strict` selects the CMQ 3.0 contract (exactly four options for a
   * single-answer question, four or five for a multiple-answer one). It is set
   * on a draft read from a package that declares the 3.0 contract, so a package
   * produced before it (schema 1.0.0) and a question written by hand keep the
   * wider 2–8 rule and stay readable.
   */
  function structureIssues(question, options) {
    const q = question || {};
    const opts = options || {};
    const strict = opts.strict != null ? opts.strict === true : q.structureStrict === true;
    const issues = [];
    const add = (code, message) => issues.push({ code: code, message: message, severity: 'error' });
    const type = q.type;
    if (!CM.schema.QUESTION_TYPES[type]) {
      add('TYPE_UNSUPPORTED', 'نوع این سؤال پشتیبانی نمی‌شود.');
      return issues;
    }

    const score = CM.scoring.readScore(q.points);
    if (score.state === 'missing') add('SCORE_MISSING', 'بارم سؤال مشخص نشده است.');
    else if (score.state === 'invalid') {
      add('SCORE_INVALID', score.reason === 'QUARTER'
        ? CM.scoring.QUARTER_MESSAGE
        : 'بارم سؤال باید عددی بین ۰٫۲۵ و ۱۰۰ باشد.');
    }

    const optionsList = (Array.isArray(q.options) ? q.options : [])
      .map((option) => (option && typeof option === 'object' ? option.text : option))
      .map((text) => U.safeText(text == null ? '' : String(text), 400))
      .filter(Boolean);
    if (type === 'mcq' || type === 'multi') {
      const seen = new Set();
      const duplicated = [];
      optionsList.forEach((text) => {
        const key = U.normalizeAnswer(text);
        if (seen.has(key) && duplicated.indexOf(text) < 0) duplicated.push(text);
        seen.add(key);
      });
      if (duplicated.length) {
        add('OPTION_DUPLICATE', 'گزینهٔ تکراری در این سؤال هست: «' + U.safeText(duplicated[0], 60) + '».');
      }
      // «همه موارد» and «هیچ‌کدام» are meta options: they say nothing about the
      // subject of the question, so a question that offers both of them can not
      // be answered at all, and a multiple-answer key must not point at one.
      // They are never treated as automatically correct — only reported.
      if (strict) {
        const META_ALL = /(?:همه|تمام)(?:[\s\u200c\u0654]|ی)*موارد/;
        const META_NONE = /هیچ(?:[\s\u200c\u0654]|ی)*کدام/;
        const metaAll = [];
        const metaNone = [];
        optionsList.forEach((text, index) => {
          const normalized = U.normalizeAnswer(text);
          if (META_ALL.test(normalized)) metaAll.push(index);
          else if (META_NONE.test(normalized)) metaNone.push(index);
        });
        if (metaAll.length && metaNone.length) {
          add('OPTION_META_CONFLICT', 'گزینه‌های «همه موارد» و «هیچ‌کدام» نباید هم‌زمان در یک سؤال باشند.');
        }
        if (type === 'multi') {
          const indexes = Array.isArray(q.correctIndexes) ? q.correctIndexes : [];
          if (indexes.some((index) => metaAll.indexOf(index) >= 0 || metaNone.indexOf(index) >= 0)) {
            add('MULTI_META_ANSWER', 'گزینهٔ «همه موارد» یا «هیچ‌کدام» را در کلید چندپاسخی قرار ندهید؛ این حالت باید تک‌پاسخی باشد.');
          }
        }
      }
    }

    if (type === 'mcq') {
      if (strict) {
        if (optionsList.length !== 4) {
          add('MCQ_OPTION_COUNT', 'سؤال چهارگزینه‌ای باید دقیقاً چهار گزینه داشته باشد (اکنون ' + U.faNum(optionsList.length) + ').');
        }
      } else if (optionsList.length < 2) {
        add('OPTIONS_INVALID', 'سؤال گزینه‌ای باید دست‌کم دو گزینه داشته باشد.');
      }
      if (optionsList.length > LIMITS.maxOptions) add('OPTIONS_INVALID', 'تعداد گزینه‌ها بیش از حد مجاز است.');
      if (!Number.isInteger(q.correct) || q.correct < 0 || q.correct >= optionsList.length) {
        add('MCQ_ANSWER_INVALID', 'گزینهٔ صحیح این سؤال مشخص نیست.');
      }
    }

    if (type === 'multi') {
      if (strict) {
        if (optionsList.length !== 4 && optionsList.length !== 5) {
          add('MULTI_OPTION_COUNT', 'سؤال چندگزینه‌ای باید چهار یا پنج گزینه داشته باشد (اکنون ' + U.faNum(optionsList.length) + ').');
        }
      } else if (optionsList.length < 2) {
        add('OPTIONS_INVALID', 'سؤال چندگزینه‌ای باید دست‌کم دو گزینه داشته باشد.');
      }
      const indexes = Array.isArray(q.correctIndexes) ? q.correctIndexes : [];
      const unique = Array.from(new Set(indexes));
      if (unique.length < 2) {
        add('MULTI_ANSWER_COUNT', 'سؤال چندگزینه‌ای باید دست‌کم دو پاسخ صحیح داشته باشد.');
      }
      if (unique.some((index) => !Number.isInteger(index) || index < 0 || index >= optionsList.length)) {
        add('MULTI_ANSWER_INVALID', 'یکی از پاسخ‌های صحیح این سؤال معتبر نیست.');
      }
      if (optionsList.length && unique.length >= optionsList.length) {
        add('MULTI_NO_INCORRECT', 'سؤال چندگزینه‌ای باید دست‌کم یک گزینهٔ نادرست داشته باشد.');
      }
    }

    if (type === 'tf') {
      const statements = Array.isArray(q.statements) ? q.statements : [];
      // The product rule for a grouped question, read from the one place that
      // states it, so a package can never carry a shape the bank refuses.
      const limits = CM.schema.STATEMENT_LIMITS;
      // A package that declares the CMQ 3.0 contract is held to the grouped
      // rule the prompt states: no single-statement true/false, its answers on
      // its statements only, a traceable origin, and a real boolean per
      // statement. A legacy package and a hand-written question keep the wider
      // rule they were written against, so old data stays readable.
      if (strict) {
        if (!statements.length) {
          add(
            'STATEMENT_GROUP_REQUIRED',
            'در قرارداد ۳٫۰ سؤال درست و نادرست باید گروهی باشد و ' + U.faNum(limits.min) + ' تا ' + U.faNum(limits.max) +
              ' گزارهٔ مستقل داشته باشد؛ سؤال درست و نادرست تک‌گزاره‌ای مجاز نیست.'
          );
        } else {
          if (q.answerValueStated) {
            add('STATEMENT_ANSWER_AT_QUESTION_LEVEL', 'پاسخ سؤال درست و نادرست گروهی فقط در statements[].answer قرار می‌گیرد؛ answer.value در سطح سؤال مجاز نیست.');
          }
          statements.forEach((statement, index) => {
            if (statement && statement.answerStated === false) {
              add('STATEMENT_ANSWER_NOT_BOOLEAN', 'پاسخ گزارهٔ ' + U.faNum(index + 1) + ' باید بولی واقعی true یا false باشد، نه رشته یا عدد.');
            }
          });
        }
      }
      if (statements.length) {
        if (statements.length < limits.min || statements.length > limits.max) {
          add(
            'STATEMENT_COUNT',
            'سؤال درست و نادرست چندعبارتی باید ' + U.faNum(limits.min) + ' تا ' + U.faNum(limits.max) +
              ' گزاره داشته باشد؛ این سؤال ' + U.faNum(statements.length) + ' گزاره دارد.'
          );
        }
        let sum = 0;
        const seenText = new Set();
        statements.forEach((statement, index) => {
          const label = U.faNum(index + 1);
          const text = U.safeText(statement && statement.text, 1000);
          if (!text) add('STATEMENT_TEXT_MISSING', 'متن گزارهٔ ' + label + ' خالی است.');
          else {
            const key = U.normalizeAnswer(text);
            if (seenText.has(key)) add('STATEMENT_DUPLICATE', 'گزارهٔ ' + label + ' تکراری است.');
            seenText.add(key);
          }
          if (!statement || (statement.correct !== true && statement.correct !== false)) {
            add('STATEMENT_ANSWER_MISSING', 'پاسخ درست یا نادرست گزارهٔ ' + label + ' مشخص نیست.');
          }
          const value = Number(statement && statement.points);
          if (!(value > 0)) add('STATEMENT_SCORE_INVALID', 'بارم گزارهٔ ' + label + ' باید بزرگ‌تر از صفر باشد.');
          else if (!CM.scoring.isQuarter(value)) add('STATEMENT_SCORE_INVALID', 'بارم گزارهٔ ' + label + ' باید مضربی از ۰٫۲۵ باشد.');
          else sum += value;
        });
        if (sum > 0 && Number.isFinite(Number(q.points)) && Math.abs(sum - Number(q.points)) > 0.001) {
          add('STATEMENT_SCORE_TOTAL', 'مجموع بارم گزاره‌ها (' + U.faNum(sum) + ') با بارم سؤال (' + U.faNum(q.points) + ') برابر نیست.');
        }
      } else if (q.correct !== true && q.correct !== false) {
        add('TF_ANSWER_MISSING', 'پاسخ درست یا نادرست این سؤال مشخص نیست.');
      }
    }

    if (type === 'matching') {
      const pairs = (Array.isArray(q.pairs) ? q.pairs : []).filter((pair) => pair && U.safeText(pair.left, 400) && U.safeText(pair.right, 400));
      if (pairs.length < 2) add('MATCHING_PAIRS', 'سؤال جورکردنی باید دست‌کم دو جفت کامل داشته باشد.');
    }

    if (type === 'numeric' && (q.numericAnswer == null || !Number.isFinite(Number(q.numericAnswer)))) {
      add('NUMERIC_ANSWER_MISSING', 'پاسخ عددی این سؤال مشخص نیست.');
    }

    if (type === 'short' || type === 'fill') {
      const accepted = (Array.isArray(q.acceptedAnswers) ? q.acceptedAnswers : []).filter((value) => U.safeText(value, 300));
      if (!accepted.length) add('ACCEPTED_ANSWER_MISSING', 'برای این سؤال دست‌کم یک پاسخ پذیرفته‌شده لازم است.');
      // The blank and its answer are measured, not trusted: a full question with
      // no blank, several blanks behind one answer, a paragraph as the key, or a
      // key that repeats the words around the blank. Only a package that
      // declares the 3.0 contract is held to it, so a legacy 1.0.0 package and a
      // hand-written bank question stay readable.
      if (type === 'fill' && strict) {
        fillAnswerFindings({ text: q.text, acceptedAnswers: accepted })
          .filter((row) => row.severity === 'error')
          .forEach((row) => add(row.code, row.message));
      }
    }

    return issues;
  }

  /**
   * The 20-point policy of a CMQ package, measured rather than trusted.
   *
   * When the package states a total (`manifest.totalScore`) — every 3.0 package
   * does — that total must be exactly 20 and the question marks must add up to
   * it. A package that states another total, leaves marks missing, or carries a
   * fractional mark that is not a quarter is refused: it can never quietly
   * become an exam worth a different number of points.
   */
  function packageScoreIssues(drafts, manifestTotal) {
    const rows = Array.isArray(drafts) ? drafts : [];
    const issues = [];
    const add = (code, message) => issues.push({ code: code, message: message, severity: 'error' });
    const summary = scoreSummary(rows);
    if (summary.missing) add('SCORE_MISSING', U.faNum(summary.missing) + ' سؤال بارم ندارد؛ بارم کل باید دقیقاً ۲۰ باشد.');
    if (summary.invalid) add('SCORE_INVALID', U.faNum(summary.invalid) + ' سؤال بارم نامعتبر دارد (هر بارم باید مضربی از ۰٫۲۵ باشد).');
    const total = CM.scoring.DEFAULT_TOTAL;
    if (manifestTotal != null && Math.abs(Number(manifestTotal) - total) > 1e-9) {
      add('TOTAL_SCORE_POLICY', 'بارم کل اعلام‌شدهٔ بسته باید دقیقاً ۲۰ باشد (اکنون ' + U.faNum(manifestTotal) + ').');
    }
    if (Math.abs(summary.sum - total) > 1e-9) {
      add('TOTAL_SCORE_MISMATCH', 'مجموع بارم سؤال‌ها باید دقیقاً ۲۰ باشد (اکنون ' + U.faNum(summary.sum) + ').');
    }
    return issues;
  }


  /**
   * Three review states, deliberately never inferred from "the AI said so":
   * invalid (cannot be approved as-is), review (needs teacher attention),
   * high (clean extraction — still requires explicit teacher approval).
   */
  function deriveStatus(draft, thresholds) {
    const t = thresholds || THRESHOLDS;
    if (!draft) return 'invalid';
    if (!draft.text) return 'invalid';
    if (draft.type === 'unsupported') return 'invalid';
    // A question without a usable score is not ready to be approved: the
    // teacher must set it or confirm a suggestion first.
    if (draft.scoreState === 'invalid' || draft.scoreState === 'missing') return 'invalid';
    if (!(Number(draft.points) > 0)) return 'invalid';
    // Every structural rule of the question (option counts, answer references,
    // sub-statement integrity, quarter-point marks) is decided in one place and
    // applies to the review state, the approval gate and the package report.
    if (structureIssues(draft).length) return 'invalid';
    if ((draft.warnings || []).some((w) => w.severity === 'error')) return 'invalid';
    // A fill answer the insertion test could not settle is never reported as a
    // clean extraction: the question stays reviewable and the teacher decides.
    if (draft.type === 'fill' && fillAnswerFindings(draft).some((row) => row.severity === 'warn')) return 'review';

    const c = draft.confidence || {};
    const overall = c.overall;
    const fieldValues = ['text', 'options', 'answer', 'score', 'image'].map((k) => c[k]).filter((v) => v != null);
    const clean =
      draft.provenance === 'explicit' &&
      !draft.edited &&
      !(draft.warnings || []).length &&
      !(draft.extractorWarnings || []).length &&
      overall != null && overall >= t.high &&
      fieldValues.every((v) => v >= t.high);
    if (clean) return 'high';
    return 'review';
  }

  function contentReason(code, message, severity) {
    return { code: code, message: message, severity: severity || 'error' };
  }

  /**
   * A content-rejected draft stays reviewable and editable — it is the teacher's
   * record of what the package contained — but it can never be approved, so it
   * never reaches the bank or an exam.
   */
  function isContentRejected(draft) {
    return !!(draft && draft.content && draft.content.verdict === CONTENT.rejected);
  }

  /**
   * The only verdict that may be approved, imported or put in an exam.
   *
   * `needs_review` is not a soft state on the way in: it means the uploaded
   * document did not settle some part of the question, so there is nothing to
   * approve yet. The server applies the same rule, so this is the UI agreeing
   * with the API rather than a rule of its own.
   */
  function isContentVerified(draft) {
    return !!(draft && draft.content && draft.content.verdict === CONTENT.verified);
  }

  /**
   * The reasons a teacher's own explicit approval settles.
   *
   * Each of them says what the *extractor* could not settle — where in the file
   * the question sits, and whether the answer was read from the document or
   * inferred. None of them says the content is absent: the text, every option
   * and the explanation were all found in the uploaded file. That is exactly
   * the case the review exists for, so an explicit per-question approval is
   * what settles them, and the reasons stay on the record for the teacher.
   *
   * Every other reason — a document that is missing, unreadable, of another
   * file or not fully extracted, text or an option that was not found, an
   * answer or explanation the document does not contain, a page beyond the
   * document — is a source problem no approval can repair, so it always blocks.
   * `CONTENT_TEXT_ON_OTHER_PAGE` sits here too: the text was found in the file
   * (the reason carries the page it was really found on), so only the recorded
   * page number is the extractor's mistake.
   */
  const SETTLED_BY_APPROVAL = [
    'CONTENT_NO_LOCATION',
    // The question's own text was found in the uploaded file, but on a different
    // page than the one the package recorded. The content exists in the source;
    // only the extractor's page attribution is wrong, so this is the extractor's
    // own uncertainty and the teacher's explicit approval settles it. It is not
    // a missing-content reason: the excerpt and the page the matcher really found
    // stay on the evidence, so the teacher sees what the document says.
    'CONTENT_TEXT_ON_OTHER_PAGE',
    'CONTENT_ANSWER_NOT_IN_SOURCE',
    'CONTENT_UNSOURCED_ANSWER',
    'CONTENT_INFERRED_ANSWER'
  ];

  /**
   * Whether a teacher may approve a question with this content verdict.
   *
   * `verified` is always approvable and `rejected` never is. A `needs_review`
   * verdict is approvable only when every one of its reasons is a fact the
   * teacher settles by approving; a verdict with no reason at all claims
   * nothing, so it is not approvable either.
   */
  function canApproveContent(content) {
    if (!content || content.verdict === CONTENT.rejected) return false;
    const reasons = Array.isArray(content.reasons) ? content.reasons : [];
    if (!reasons.length) return content.verdict === CONTENT.verified;
    return reasons.every((row) => SETTLED_BY_APPROVAL.indexOf(row && row.code) >= 0);
  }

  /**
   * The mandatory fields of one CMQ question, in the order the teacher reads
   * them. They are the product contract, not a suggestion: a question missing
   * any of them is incomplete and can not be approved, imported or examined.
   *
   * The teacher's approval is a decision about the question itself, so nothing
   * here depends on a source document, a PDF, extracted text or a match verdict.
   */
  const MANDATORY_LABELS = {
    grade: 'پایه تحصیلی',
    subject: 'درس',
    chapter: 'فصل یا مبحث',
    difficulty: 'سطح دشواری',
    type: 'نوع سؤال',
    text: 'متن سؤال',
    points: 'بارم',
    options: 'گزینه‌ها',
    answer: 'پاسخ صحیح',
    explanation: 'توضیح پاسخ‌نامه'
  };

  function trimmed(value) {
    return String(value == null ? '' : value).trim();
  }

  function hasOptionText(option) {
    if (option && typeof option === 'object') return !!trimmed(option.text);
    return !!trimmed(option);
  }

  /**
   * Every mandatory field this question is missing, each with a Persian reason
   * the review screen shows verbatim on the field itself.
   *
   * The shape is the normalized question (what the server stores and what the
   * review draft carries), so the same function decides the rule in the browser
   * and on the server.
   */
  function missingMandatoryFields(draft) {
    const q = draft || {};
    const missing = [];
    const add = (field, message, label) => missing.push({
      field: field,
      label: label || MANDATORY_LABELS[field] || field,
      message: message
    });
    if (CM.schema.GRADES.indexOf(trimmed(q.grade)) < 0) {
      add('grade', 'پایه تحصیلی این سؤال مشخص نیست؛ یکی از پایه‌های اول تا دوازدهم را انتخاب کنید.');
    }
    if (!trimmed(q.subject)) add('subject', 'درس این سؤال مشخص نیست.');
    if (!trimmed(q.chapter) && !trimmed(q.topic)) add('chapter', 'فصل یا مبحث این سؤال مشخص نیست.');
    if (CM.schema.DIFFICULTIES.indexOf(trimmed(q.difficulty)) < 0) add('difficulty', 'سطح دشواری این سؤال مشخص نیست.');
    if (!q.type || !CM.schema.QUESTION_TYPES[q.type]) add('type', 'نوع این سؤال مشخص یا پشتیبانی‌شده نیست.');
    if (!trimmed(q.text)) add('text', 'متن سؤال خالی است.');
    const score = CM.scoring.readScore(q.points);
    if (score.state !== 'ok' || !(Number(score.value) > 0)) {
      add('points', score.reason === 'QUARTER'
        ? CM.scoring.QUARTER_MESSAGE
        : 'بارم سؤال باید عددی و بزرگ‌تر از صفر باشد.');
    }
    const options = Array.isArray(q.options) ? q.options : [];
    const usableOptions = options.filter(hasOptionText);
    if (q.type === 'mcq') {
      if (usableOptions.length < 2) add('options', 'سؤال تک‌گزینه‌ای باید دست‌کم دو گزینه داشته باشد.');
      if (!Number.isInteger(q.correct) || q.correct < 0 || q.correct >= usableOptions.length) {
        add('answer', 'گزینهٔ صحیح این سؤال مشخص نیست.');
      }
    } else if (q.type === 'multi') {
      if (usableOptions.length < 2) add('options', 'سؤال چندگزینه‌ای باید دست‌کم دو گزینه داشته باشد.');
      const indexes = Array.isArray(q.correctIndexes) ? q.correctIndexes : [];
      if (!indexes.length || indexes.some((index) => index < 0 || index >= usableOptions.length)) {
        add('answer', 'پاسخ‌های صحیح این سؤال مشخص نیست.');
      }
    } else if (q.type === 'tf') {
      const statements = Array.isArray(q.statements) ? q.statements : [];
      if (!statements.length && q.correct !== true && q.correct !== false) {
        add('answer', 'پاسخ درست یا نادرست این سؤال مشخص نیست.');
      }
    } else if (q.type === 'matching') {
      const pairs = (Array.isArray(q.pairs) ? q.pairs : []).filter((pair) => pair && trimmed(pair.left) && trimmed(pair.right));
      if (pairs.length < 2) add('answer', 'سؤال تطبیق باید دست‌کم دو جفت کامل داشته باشد.');
    } else if (q.type === 'numeric') {
      if (q.numericAnswer == null || !Number.isFinite(Number(q.numericAnswer))) add('answer', 'پاسخ عددی صحیح این سؤال مشخص نیست.');
    } else if (q.type === 'short' || q.type === 'fill') {
      const answers = (Array.isArray(q.acceptedAnswers) ? q.acceptedAnswers : []).filter((value) => trimmed(value));
      if (!answers.length) add('answer', 'برای این سؤال دست‌کم یک پاسخ پذیرفته‌شده لازم است.');
    }
    // The remaining structural rules (the strict option counts, duplicate
    // options, statement integrity, sub-score totals) are appended from the one
    // shared validator, so the approval gate can never drift from it. Codes the
    // blocks above already reported are skipped to avoid a duplicate message.
    const covered = [
      'TYPE_UNSUPPORTED', 'OPTIONS_INVALID', 'MCQ_ANSWER_INVALID', 'MULTI_ANSWER_INVALID', 'TF_ANSWER_MISSING',
      'MATCHING_PAIRS', 'NUMERIC_ANSWER_MISSING', 'ACCEPTED_ANSWER_MISSING', 'SCORE_MISSING', 'SCORE_INVALID'
    ];
    structureIssues(q).forEach((row) => {
      if (covered.indexOf(row.code) >= 0) return;
      const field = /SCORE/.test(row.code)
        ? 'points'
        : /OPTION/.test(row.code)
          ? 'options'
          : /FILL_BLANK/.test(row.code)
            ? 'text'
            : 'answer';
      add(field, row.message);
    });
    // Nothing raw may reach a student. A math command the importer could not
    // convert with certainty, a `$` left without its pair, or a standalone
    // formula that would not typeset (an unbalanced brace, an unpaired `\left`
    // or environment, a command without its arguments) stays in the text exactly
    // as the package wrote it; the question may not be approved or published
    // until a teacher fixes that field. This is the same scan the importer
    // reports as a warning, asked here as a blocking field — on the server too,
    // because this function is the one gate every approval, import and publish
    // path calls.
    if (CM.cmqVisibleText && typeof CM.cmqVisibleText.rawCode === 'function') {
      const reported = new Set();
      visibleTextFields(q).forEach((row) => {
        const findings = CM.cmqVisibleText.rawCode(row.value, row.label, { formula: row.formula === true });
        if (!findings.length) return;
        const key = row.field + '|' + row.label;
        if (reported.has(key)) return;
        reported.add(key);
        add(row.field, findings[0].message, row.label);
      });
    }
    // A question whose answer sheet contradicts its own key is not complete:
    // one of the two is wrong, and publishing it would grade a correct student
    // wrong. The recorded answer is left untouched and the teacher decides.
    // A result that cannot be read as one number is not a contradiction: it is
    // flagged for the teacher (as a warning on import) and never blocks a
    // question the source may state perfectly well.
    const conflict = answerSheetConflict(q);
    if (conflict && !conflict.unclear) add('answer', conflict.message);
    return missing;
  }

  /**
   * Whether a teacher may approve this question now. Approval is the teacher's
   * own review of a complete question — a source document is never required,
   * and its absence blocks nothing.
   */
  function isTeacherApprovable(draft) {
    return !!draft && missingMandatoryFields(draft).length === 0;
  }

  /**
   * Kept as the single name the review screens already call: a draft is
   * approvable when it is complete. The old rule — "the uploaded document must
   * have settled the content" — is deliberately gone, because approving a
   * question is the teacher's decision, not the file's.
   */
  function isApprovable(draft) {
    return isTeacherApprovable(draft);
  }

  /** One answer value, or the correct option text, that must be in the source. */
  function answerTexts(draft) {
    const options = Array.isArray(draft.options) ? draft.options : [];
    if (draft.type === 'numeric') return draft.numericAnswer == null ? [] : [String(draft.numericAnswer)];
    if (draft.type === 'matching') {
      return (draft.pairs || []).map((pair) => (pair && pair.right) || '').filter(Boolean);
    }
    if (draft.type === 'short' || draft.type === 'fill') return (draft.acceptedAnswers || []).filter(Boolean);
    if (draft.type === 'mcq' || draft.type === 'multi') {
      const indexes = draft.type === 'mcq' ? [draft.correct] : (draft.correctIndexes || []);
      return indexes.map((index) => options[index]).filter((text) => typeof text === 'string' && text);
    }
    return [];
  }

  function evidenceRow(found) {
    if (!found) return null;
    return { state: found.state, page: found.page == null ? null : found.page, excerpt: found.excerpt || '' };
  }

  /**
   * Why the uploaded document can not ground this question, or `null` when it
   * can. Every branch here means «needs the teacher», never «verified»: a
   * document the app could not read is not evidence of anything, and the one
   * thing a package must never be able to do is vouch for itself.
   */
  function groundingFailure(uploaded, claimedHash) {
    if (!uploaded) {
      return contentReason(
        'CONTENT_SOURCE_UNVERIFIED',
        'فایل اصلی منبع در دسترس نیست؛ محتوای این سؤال با سند بارگذاری‌شده تطبیق داده نشد و باید توسط معلم بررسی شود.',
        'warn'
      );
    }
    if (!uploaded.fileHash) {
      return contentReason(
        'CONTENT_SOURCE_HASH_MISSING',
        'اثر انگشت (SHA-256) فایل منبع ثبت نشده است؛ شاهد متن به فایل مشخصی قابل ارجاع نیست و سؤال تأیید خودکار نمی‌شود.',
        'warn'
      );
    }
    if (claimedHash && claimedHash !== uploaded.fileHash) {
      return contentReason(
        'CONTENT_SOURCE_HASH_MISMATCH',
        'اثر انگشت فایل منبعی که بسته اعلام می‌کند با فایل بارگذاری‌شده یکسان نیست؛ این بسته از سند دیگری ساخته شده و محتوای آن با این فایل تطبیق داده نشد.',
        'warn'
      );
    }
    if (uploaded.extractionStatus !== 'complete') {
      const empty = uploaded.emptyPages.length
        ? ' (صفحه‌های بدون متن: ' + uploaded.emptyPages.slice(0, 8).map((p) => U.faNum(p)).join('، ') + ')'
        : '';
      return contentReason(
        'CONTENT_SOURCE_EXTRACTION_INCOMPLETE',
        'متن کامل سند بارگذاری‌شده استخراج نشد' + empty + '؛ تا استخراج کامل، هیچ سؤالی به‌صورت خودکار تأیید نمی‌شود.',
        'warn'
      );
    }
    if (!uploaded.pages.length) {
      return contentReason(
        'CONTENT_SOURCE_TEXT_MISSING',
        'از سند بارگذاری‌شده متنی استخراج نشد؛ محتوای این سؤال با فایل تطبیق داده نشد و باید توسط معلم بررسی شود.',
        'warn'
      );
    }
    return null;
  }

  /**
   * Checks one extracted question against the document it claims to come from.
   *
   * Nothing the package says *about itself* can verify a question: `explicit`
   * provenance, a confidence score and a page number inside the page count are
   * claims the extractor wrote, and an invented question can carry all three.
   * The page text the package carries (`manifest.source.pages`) is not evidence
   * either: it travels in the same ZIP as the questions, so a fabricated package
   * can fabricate both. The only text this function grounds against is
   * `options.source` — the extraction the app made of the document the teacher
   * actually uploaded, named by that file's SHA-256:
   *
   *  - the question text must be found in that extraction; when none of its
   *    content words exist anywhere in the document, the question is rejected —
   *    it was not taken from this file,
   *  - every option, the correct answer and the explanation are matched the
   *    same way; a field that is not found keeps the question in `needs_review`
   *    so the teacher decides, with the evidence and the excerpt in front of
   *    them,
   *  - without that extraction nothing can be grounded, so every question stays
   *    `needs_review` — never `verified`,
   *  - a page the document can not have rejects the question, exactly as before.
   *
   * The evidence — the page each field was found on and the excerpt that
   * supported it — is returned on `content.evidence` and shown during review.
   */
  function evaluateContent(draft, options) {
    const opts = options || {};
    if (!draft) {
      return { verdict: CONTENT.rejected, reasons: [contentReason('CONTENT_EMPTY', 'سؤال ساختار معتبری ندارد.')], page: null, evidence: null };
    }
    const reasons = [];
    // The current server extractor proves text only; it does not compare an
    // attached image or external media URL with pixels in the uploaded PDF.
    // Such media must therefore stay out of verified/approvable CMQ content.
    const hasUnverifiedMedia = !!String(draft.mediaUrl || '').trim() ||
      (Array.isArray(draft.assets) && draft.assets.length > 0);
    if (hasUnverifiedMedia) {
      reasons.push(contentReason(
        'CONTENT_MEDIA_NOT_VERIFIED',
        'رسانه یا تصویر این سؤال با سند PDF تطبیق داده نشده است؛ تا زمانی که خود رسانه از منبع قابل اثبات نباشد، این سؤال قابل تأیید نیست.',
        'warn'
      ));
    }
    const page = toNumber(draft.page);
    const hasPage = page != null && page > 0;
    // The extraction the app itself made of the uploaded file, if the caller
    // has one. A package's own page text is never passed here: it travels in
    // the same ZIP as the questions and proves nothing.
    const uploaded = CM.cmqSource.normalizeSource(opts.source);
    // The document's own page count wins over the manifest's claim.
    const pageCount = uploaded && uploaded.pageCount ? uploaded.pageCount : toNumber(opts.pageCount);
    const manual = draft.type === 'essay' || draft.type === 'unsupported';
    const answerMissing = (draft.warnings || []).some((w) => w.code === 'ANSWER_MISSING' || w.code === 'INVALID_ANSWER');
    // What the source actually supported, field by field. It is stored on the
    // draft so the teacher sees the page and the excerpt behind a verdict, and
    // it names the file it was taken from — the uploaded document's hash, not
    // anything the package says about itself.
    const evidence = {
      sourcePages: 0,
      documentId: uploaded ? uploaded.documentId : null,
      fileHash: uploaded ? uploaded.fileHash : null,
      extractionStatus: uploaded ? uploaded.extractionStatus : null,
      text: null,
      options: [],
      // One row per statement of a grouped true/false question: each statement
      // is a claim of its own and is matched against the document separately.
      statements: [],
      answer: null,
      explanation: null
    };

    if (!manual) {
      // A missing or unsourced answer keeps the question in review instead of
      // rejecting it: the document may state the answer in words the matcher can
      // not read, and the teacher's decision is what the review exists for. The
      // hard rejection below is reserved for content the document does not
      // contain at all — a question that was not extracted from this file.
      if (answerMissing) {
        reasons.push(contentReason(
          'CONTENT_ANSWER_NOT_IN_SOURCE',
          'پاسخ صحیح در فایل منبع پیدا نشد؛ درستی آن مستند نیست و تأیید معلم لازم است.',
          'warn'
        ));
      } else if (draft.provenance === 'unknown') {
        reasons.push(contentReason(
          'CONTENT_UNSOURCED_ANSWER',
          'منشأ پاسخ در فایل بارگذاری‌شده مشخص نیست؛ ممکن است از دانش عمومی یا منبع بیرونی آمده باشد.',
          'warn'
        ));
      } else if (draft.provenance === 'inferred') {
        reasons.push(contentReason(
          'CONTENT_INFERRED_ANSWER',
          'پاسخ در فایل به‌صورت صریح نیامده و استنباط شده است؛ پیش از ورود، تأیید معلم لازم است.',
          'warn'
        ));
      }
    }

    // A fill answer is the removed phrase itself. The insertion test is measured
    // here so a suspicious key is never auto-verified — the reason reaches the
    // teacher, and a package that declares the 3.0 contract is refused outright
    // by the structural rule as well.
    if (draft.type === 'fill') {
      fillAnswerFindings(draft).forEach((row) => {
        reasons.push(contentReason('CONTENT_' + row.code, row.message, 'warn'));
      });
    }

    if (!hasPage) {
      reasons.push(contentReason(
        'CONTENT_NO_LOCATION',
        'محل سؤال در فایل منبع (شماره صفحه) ثبت نشده است؛ تطبیق با فایل ممکن نیست.',
        'warn'
      ));
    } else if (pageCount != null && pageCount > 0 && page > pageCount) {
      reasons.push(contentReason(
        'CONTENT_PAGE_OUT_OF_RANGE',
        'شماره صفحهٔ ' + U.faNum(page) + ' بیرون از محدودهٔ فایل منبع (' + U.faNum(pageCount) + ' صفحه) است؛ این ادعا با فایل نمی‌خواند.'
      ));
    }

    if (draft.type === 'unsupported') {
      reasons.push(contentReason('CONTENT_TYPE_UNSUPPORTED', 'نوع این سؤال در برنامه پشتیبانی نمی‌شود.', 'warn'));
    }

    // ---- grounding against the document the app itself read ------------------
    // The only evidence accepted here is the text this app extracted from the
    // file the teacher uploaded. A package's own page text, its provenance
    // label, its confidence and its page number are all claims it makes about
    // itself — a fabricated package can make every one of them — so when the
    // uploaded file can not be checked the question is never verified.
    const untrusted = groundingFailure(uploaded, String(opts.claimedHash || '').trim().toLowerCase());
    const source = untrusted ? null : CM.cmqSource.index(uploaded.pages);
    evidence.sourcePages = source ? source.pages : 0;
    if (untrusted) {
      reasons.push(untrusted);
    } else {
      const cited = hasPage ? page : null;
      if (cited != null && !source.byPage.has(cited)) {
        reasons.push(contentReason(
          'CONTENT_PAGE_NOT_IN_SOURCE',
          'متن صفحهٔ ' + U.faNum(cited) + ' در بستهٔ منبع نیست؛ تطبیق سؤال با همان صفحه ممکن نشد.',
          'warn'
        ));
      }

      const text = CM.cmqSource.locate(source, draft.text, cited);
      evidence.text = evidenceRow(text);
      if (text.state === 'missing') {
        reasons.push(contentReason(
          'CONTENT_TEXT_NOT_IN_SOURCE',
          'متن این سؤال در سند بارگذاری‌شده پیدا نشد؛ محتوای آن از این فایل استخراج نشده است.'
        ));
      } else if (text.state === 'partial') {
        reasons.push(contentReason(
          'CONTENT_TEXT_PARTIAL',
          'تنها بخشی از واژه‌های متن سؤال در سند منبع پیدا شد؛ تطبیق کامل نشد و بررسی معلم لازم است.',
          'warn'
        ));
      } else if (text.state === 'none') {
        reasons.push(contentReason(
          'CONTENT_TEXT_UNMATCHABLE',
          'متن سؤال واژهٔ محتوایی قابل تطبیق با سند ندارد؛ تطبیق خودکار ممکن نیست.',
          'warn'
        ));
      } else if (cited != null && text.page !== cited) {
        reasons.push(contentReason(
          'CONTENT_TEXT_ON_OTHER_PAGE',
          'متن سؤال در صفحهٔ ' + U.faNum(text.page) + ' پیدا شد، نه صفحهٔ ' + U.faNum(cited) + ' که ثبت شده است.',
          'warn'
        ));
      }

      // Every option must come from the document: a distractor invented from
      // general knowledge is exactly what this check exists to catch.
      if (draft.type === 'mcq' || draft.type === 'multi') {
        (draft.options || []).forEach((option, index) => {
          const found = CM.cmqSource.locate(source, option, cited);
          evidence.options.push(Object.assign({ index: index, text: U.safeText(option, 120) }, evidenceRow(found)));
          if (found.state === 'matched') return;
          const number = U.faNum(index + 1);
          if (found.state === 'missing') {
            reasons.push(contentReason(
              'CONTENT_OPTION_NOT_IN_SOURCE',
              'گزینهٔ ' + number + ' («' + U.safeText(option, 60) + '») در متن منبع پیدا نشد؛ گزینهٔ ساخته‌شده بیرون از فایل مجاز نیست.',
              'warn'
            ));
          } else if (found.state === 'partial') {
            reasons.push(contentReason(
              'CONTENT_OPTION_PARTIAL',
              'گزینهٔ ' + number + ' فقط بخشی از واژه‌هایش در منبع پیدا شد؛ بررسی معلم لازم است.',
              'warn'
            ));
          } else {
            reasons.push(contentReason(
              'CONTENT_OPTION_UNMATCHABLE',
              'گزینهٔ ' + number + ' واژهٔ محتوایی قابل تطبیق با سند ندارد؛ بررسی معلم لازم است.',
              'warn'
            ));
          }
        });
      }

      // Every statement of a grouped true/false question must come from the
      // document as well: a statement invented outside the file is exactly what
      // this check exists to catch, and one that is only half present can not be
      // called extracted content.
      if (draft.type === 'tf') {
        (Array.isArray(draft.statements) ? draft.statements : []).forEach((statement, index) => {
          const text = U.safeText(statement && statement.text, 1000);
          if (!text) return;
          const found = CM.cmqSource.locate(source, text, cited);
          evidence.statements.push(Object.assign({ index: index, text: U.safeText(text, 200) }, evidenceRow(found)));
          if (found.state === 'matched') return;
          const number = U.faNum(index + 1);
          if (found.state === 'partial') {
            reasons.push(contentReason(
              'CONTENT_STATEMENT_PARTIAL',
              'گزارهٔ ' + number + ' فقط بخشی از واژه‌هایش در سند پیدا شد؛ درستی این گزاره باید بررسی شود.',
              'warn'
            ));
          } else if (found.state === 'missing') {
            reasons.push(contentReason(
              'CONTENT_STATEMENT_NOT_IN_SOURCE',
              'گزارهٔ ' + number + ' در سند منبع پیدا نشد؛ گزاره‌ای که از فایل استخراج نشده مجاز نیست.'
            ));
          } else {
            reasons.push(contentReason(
              'CONTENT_STATEMENT_UNMATCHABLE',
              'گزارهٔ ' + number + ' واژهٔ محتوایی قابل تطبیق با سند ندارد؛ تطبیق خودکار ممکن نیست.',
              'warn'
            ));
          }
        });
      }

      // The correct answer itself must be in the source: for a choice question
      // that is the correct option's own evidence, a true/false claim is the
      // statement, and every other type is matched by its accepted value.
      if (!manual) {
        if (draft.type === 'mcq' || draft.type === 'multi') {
          const indexes = draft.type === 'mcq' ? [draft.correct] : (draft.correctIndexes || []);
          const picked = indexes
            .map((index) => evidence.options.find((row) => row.index === index))
            .filter(Boolean);
          if (picked.length) {
            const unmatched = picked.find((row) => row.state !== 'matched');
            evidence.answer = unmatched
              ? { state: unmatched.state, page: unmatched.page, excerpt: unmatched.excerpt }
              : { state: 'matched', page: picked[0].page, excerpt: picked[0].excerpt };
          }
        } else if (draft.type === 'tf') {
          // A grouped true/false question answers with its statements, so the
          // answer evidence is the statements' own evidence; a plain single
          // true/false claim is still answered by the question text.
          const rows = evidence.statements || [];
          if (rows.length) {
            const unmatched = rows.find((row) => row.state !== 'matched');
            evidence.answer = unmatched
              ? { state: unmatched.state, page: unmatched.page, excerpt: unmatched.excerpt }
              : { state: 'matched', page: rows[0].page, excerpt: rows[0].excerpt };
          } else {
            evidence.answer = evidence.text;
          }
        } else {
          const values = answerTexts(draft);
          if (values.length) {
            const found = values.map((value) => CM.cmqSource.locate(source, value, cited));
            const unmatched = found.find((row) => row.state !== 'matched');
            evidence.answer = unmatched
              ? { state: unmatched.state, page: unmatched.page, excerpt: unmatched.excerpt }
              : { state: 'matched', page: found[0].page, excerpt: found[0].excerpt };
            // A fill key has to be the phrase itself. Sharing most of its words
            // with the page is not enough: a key extended with its neighbours or
            // with an explanation still matches by coverage, so it stays a
            // review item instead of being reported as a clean extraction.
            if (draft.type === 'fill' && !values.some((value) => CM.cmqSource.containsPhrase(source, value))) {
              reasons.push(contentReason(
                'CONTENT_FILL_ANSWER_NOT_EXACT',
                'پاسخ در سند فقط به‌صورت پراکنده پیدا شد، نه به‌عنوان همان عبارت پیوسته؛ پاسخ جای خالی باید عیناً همان عبارت حذف‌شده باشد.',
                'warn'
              ));
            }
          }
        }
        if (evidence.answer && evidence.answer.state !== 'matched') {
          reasons.push(contentReason(
            'CONTENT_ANSWER_NOT_FOUND_IN_TEXT',
            'پاسخ صحیح در متن منبع پیدا نشد؛ درستی آن از فایل بارگذاری‌شده قابل اثبات نیست.',
            'warn'
          ));
        }
      }

      // An explanation the document does not contain is the extractor's own
      // reasoning, so it can never pass as extracted content.
      if (draft.explanation) {
        const found = CM.cmqSource.locate(source, draft.explanation, cited);
        evidence.explanation = evidenceRow(found);
        if (found.state !== 'matched') {
          reasons.push(contentReason(
            'CONTENT_EXPLANATION_NOT_IN_SOURCE',
            'توضیح یا پاسخ تشریحی در متن منبع پیدا نشد؛ بخشی از آن نوشتهٔ استخراج‌کننده است و باید بررسی شود.',
            'warn'
          ));
        }
      }
    }

    const rejected = reasons.some((row) => row.severity === 'error');
    return {
      verdict: rejected ? CONTENT.rejected : reasons.length ? CONTENT.needs_review : CONTENT.verified,
      reasons: reasons,
      page: hasPage ? page : null,
      evidence: evidence
    };
  }

  /** The validation report the teacher sees before anything is imported. */
  function contentSummary(drafts) {
    const rows = Array.isArray(drafts) ? drafts : [];
    const out = {
      total: rows.length,
      verified: 0,
      needsReview: 0,
      rejected: 0,
      // How many pages of the uploaded document the app itself extracted:
      // zero means no question could be matched against the file at all.
      sourcePages: 0,
      // Which file the evidence belongs to — the hash of the uploaded bytes,
      // never a value the package supplied.
      sourceFileHash: null,
      sourceDocumentId: null,
      extractionStatus: null,
      rejectedQuestions: [],
      reviewQuestions: []
    };
    rows.forEach((draft, index) => {
      if (!draft) return;
      const content = draft.content || { verdict: CONTENT.needs_review, reasons: [] };
      const evidence = content.evidence || null;
      if (evidence && evidence.sourcePages > out.sourcePages) out.sourcePages = evidence.sourcePages;
      if (evidence && evidence.fileHash && !out.sourceFileHash) out.sourceFileHash = evidence.fileHash;
      if (evidence && evidence.documentId && !out.sourceDocumentId) out.sourceDocumentId = evidence.documentId;
      if (evidence && evidence.extractionStatus && !out.extractionStatus) out.extractionStatus = evidence.extractionStatus;
      const row = {
        number: draft.number || U.faNum(index + 1),
        text: U.safeText(draft.text || '', 120),
        page: draft.page == null ? null : draft.page,
        reasons: (content.reasons || []).map((reason) => reason.message),
        // The page and excerpt the source actually supported, so the report
        // shows what was checked instead of only what failed.
        evidencePage: evidence && evidence.text ? evidence.text.page : null,
        excerpt: evidence && evidence.text ? U.safeText(evidence.text.excerpt || '', 200) : ''
      };
      if (content.verdict === CONTENT.rejected) {
        out.rejected += 1;
        out.rejectedQuestions.push(row);
        return;
      }
      if (content.verdict === CONTENT.verified) {
        out.verified += 1;
        return;
      }
      out.needsReview += 1;
      out.reviewQuestions.push(row);
    });
    return out;
  }

  /**
   * Whether a draft's answer origin can carry a fully automatic question.
   *
   * The package states where its key came from: `explicit` (the document stated
   * it), `inferred` (the same document supports it), or `teacher_confirmed` (a
   * teacher rewrote the key in the review screen). The last one is the only
   * origin a client can claim for itself, so it counts only together with an
   * explicit confirmation of that key — `answerConfirmed`, which in Server Mode
   * is set only after the server recorded the teacher's confirmation and which
   * an edit clears again. `unknown` means the answer has no traceable origin, so
   * it can never be approved or imported in this mode — the same rule the server
   * applies in `assertAutoGradeOnlyDraft`, where the confirmation is a signed
   * record rather than a flag.
   */
  function hasTraceableAnswerProvenance(draft) {
    const provenance = draft && draft.provenance;
    return provenance === 'explicit' ||
      provenance === 'inferred' ||
      (provenance === 'teacher_confirmed' && draft.answerConfirmed === true);
  }

  /**
   * Strict gate used when the teacher selected essay-to-auto-grade conversion.
   * A question must map to a type the live grader handles and pass the same
   * answer/score validation used by the review workspace. Inferred answers are
   * allowed but remain in review for explicit teacher approval.
   */
  function autoGradeConversionIssues(questions) {
    const rows = Array.isArray(questions) ? questions : [];
    const issues = [];
    if (!rows.length) {
      issues.push(issue('QUESTIONS_EMPTY', 'بسته هیچ سؤالی برای تبدیل ندارد.', 'error'));
      return issues;
    }
    rows.forEach((draft, index) => {
      const number = U.faNum(index + 1);
      if (!draft || AUTO_GRADABLE_TYPES.indexOf(draft.type) < 0) {
        issues.push(issue('AUTO_GRADE_TYPE_REQUIRED', 'سؤال ' + number + ' از نوع قابل تصحیح خودکار نیست؛ نوع پاسخ کوتاه، تشریحی یا پشتیبانی‌نشده در این حالت مجاز نیست.', 'error'));
        return;
      }
      // A fill key is auto-gradable only when its exact answer is one or two
      // words. Longer keys must use another auto-grade type or be omitted.
      if (draft.type === 'fill') {
        const accepted = Array.isArray(draft.acceptedAnswers) ? draft.acceptedAnswers : [];
        const tooLong = !accepted.length || accepted.some((answer) => fillWordCount(answer) > FILL_AUTO_GRADE_MAX_WORDS);
        if (tooLong) {
          issues.push(issue(
            'AUTO_GRADE_FILL_ANSWER_TOO_LONG',
            'در تصحیح خودکار، پاسخ جای خالی باید حداکثر یک یا دو واژه باشد؛ پاسخ سه‌واژه‌ای یا بلندتر را به‌نوع دیگری تبدیل کنید یا سؤال را حذف کنید.',
            'error'
          ));
          return;
        }
      }
      // A structurally valid answer is not enough: its origin must be
      // traceable. Unknown provenance is never allowed through the
      // conversion-only approval and import gates.
      if (!hasTraceableAnswerProvenance(draft)) {
        issues.push(issue('AUTO_GRADE_PROVENANCE_REQUIRED', 'منشأ پاسخ سؤال ' + number + ' نامشخص یا تأیید معلم آن قابل احراز نیست؛ پاسخ باید از منبع استخراج، به‌صورت علمی استنباط، یا در همین بازبینی توسط معلم تأیید شود.', 'error'));
        return;
      }
      if (deriveStatus(draft) === 'invalid') {
        issues.push(issue('AUTO_GRADE_ANSWER_INVALID', 'سؤال ' + number + ' پاسخ، ساختار یا بارم معتبر برای تصحیح خودکار ندارد.', 'error'));
      }
    });
    return issues;
  }

  function isAutoGradableDraft(draft) {
    return autoGradeConversionIssues([draft]).length === 0;
  }

  /**
   * The sentence a review card shows when the auto-grade mode blocks approval.
   * It names the reason the teacher has to act on — the type or the answer —
   * instead of a generic refusal.
   */
  const AUTO_GRADE_BLOCK_MESSAGE =
    'این سؤال هنوز در قالب کاملاً قابل تصحیح خودکار نیست. نوع سؤال، ساختار و منشأ پاسخ یا شرط یک‌/دوواژه‌ای جای خالی باید اصلاح شود.';

  /** Why this draft can not be approved in auto-grade mode, or `null`. */
  function autoGradeBlockReason(draft) {
    return isAutoGradableDraft(draft) ? null : AUTO_GRADE_BLOCK_MESSAGE;
  }

  /**
   * Package names are part of the interchange contract, not display content.
   * Keep the rule here so both import surfaces and direct package validation
   * use the same decision. Batch containers have their own plain .zip name;
   * the CMQ packages inside them must carry the full .cmq.zip suffix.
   */
  function packageFileNameIssue(fileName, isBatch) {
    if (fileName == null) return null;
    const name = String(fileName);
    const valid = isBatch
      ? /^[a-z0-9-]+\.zip$/.test(name)
      : /^[a-z0-9-]+\.cmq\.zip$/.test(name);
    if (valid) return null;
    const rule = isBatch
      ? 'نام فایل ZIP مادر باید فقط شامل حروف کوچک لاتین، ارقام لاتین و خط تیره و پسوند .zip باشد.'
      : 'نام فایل بستهٔ CMQ باید فینگلیش و فقط شامل حروف کوچک لاتین، ارقام لاتین و خط تیره با پسوند دقیق .cmq.zip باشد.';
    return issue('CMQ_FILENAME_INVALID', rule + ' نام فعلی: «' + name + '».');
  }

  /**
   * Validates a set of inflated ZIP entries as a CMQ package.
   * Returns a full import report; nothing is stored here.
   */
  function validateEntries(entries, options) {
    const opts = options || {};
    const thresholds = Object.assign({}, THRESHOLDS, opts.thresholds || {});
    const errors = [];
    const warnings = [];
    const ignored = [];
    const map = new Map();

    // A batch ZIP (exam-batch.zip) is a container of independent CMQ packages,
    // not a package itself: the prompt asks for `packages/*.cmq.zip` beside
    // `batch-manifest.json`, and each of those imports on its own. Importing the
    // container directly used to fail with a bare "manifest.json missing" (and
    // an executable-content error per inner ZIP); the report now says what the
    // file is and names the packages inside, so the teacher imports each one.
    const rawNames = (entries || []).map((row) => String((row && row.name) || ''));
    // Ignore the optional packages/ directory marker; every actual entry below
    // it must be one flat Finglish CMQ archive, never a Persian or nested path.
    const packagePaths = rawNames.filter((name) => name.indexOf('packages/') === 0 && name !== 'packages/');
    const innerPackages = packagePaths.filter((name) => /^packages\/[^/]+\.cmq\.zip$/i.test(name));
    const batchContainer = packagePaths.length > 0 || rawNames.indexOf('batch-manifest.json') >= 0;
    const hasRootPackage = rawNames.indexOf('manifest.json') >= 0 && rawNames.indexOf('questions.json') >= 0;
    if (batchContainer && !hasRootPackage) {
      packagePaths
        .filter((name) => !/^packages\/[a-z0-9-]+\.cmq\.zip$/.test(name))
        .forEach((name) => errors.push(issue(
          'CMQ_FILENAME_INVALID',
          'نام بستهٔ داخل ZIP مادر باید فینگلیش و در مسیر packages/ با الگوی packages/{name}.cmq.zip باشد؛ فقط حروف کوچک لاتین، ارقام لاتین و خط تیره مجازند. مسیر نامعتبر: «' + name + '».'
        )));
      const containerNameIssue = packageFileNameIssue(opts.fileName, true);
      if (containerNameIssue) errors.push(containerNameIssue);
      errors.push(issue(
        'BATCH_CONTAINER',
        'این فایل یک ZIP مادر دسته‌ای (exam-batch) است، نه یک بستهٔ CMQ. هر بستهٔ داخل packages/ را جداگانه در همین صفحه وارد کنید' +
          (innerPackages.length ? ': ' + innerPackages.join('، ') : '.')
      ));
      return report(errors, warnings, null, [], new Map(), ignored);
    }
    const packageNameIssue = packageFileNameIssue(opts.fileName, false);
    if (packageNameIssue) return report([packageNameIssue], warnings, null, [], new Map(), ignored);

    (entries || []).forEach((entry) => {
      const name = checkEntryName(entry.name, errors, warnings, ignored);
      if (!name) return;
      if (map.has(name)) {
        errors.push(issue('DUPLICATE_ENTRY', 'فایل «' + name + '» دوبار در بسته آمده است.'));
        return;
      }
      map.set(name, entry);
    });

    const manifestEntry = map.get('manifest.json');
    const questionsEntry = map.get('questions.json');
    if (!manifestEntry || !manifestEntry.data) {
      errors.push(issue('MANIFEST_MISSING', 'فایل manifest.json در بسته پیدا نشد.'));
    }
    if (!questionsEntry || !questionsEntry.data) {
      errors.push(issue('QUESTIONS_MISSING', 'فایل questions.json در بسته پیدا نشد.'));
    }
    if (manifestEntry && manifestEntry.size > LIMITS.maxJsonBytes) {
      errors.push(issue('MANIFEST_INVALID', 'فایل manifest.json بیش از حد بزرگ است.'));
    }
    if (questionsEntry && questionsEntry.size > LIMITS.maxJsonBytes) {
      errors.push(issue('QUESTIONS_INVALID', 'فایل questions.json بیش از حد بزرگ است.'));
    }
    if (errors.length) return report(errors, warnings, null, [], new Map(), ignored);

    let manifestRaw;
    let questionsRaw;
    try {
      manifestRaw = JSON.parse(decodeText(manifestEntry.data));
    } catch (err) {
      errors.push(issue('MANIFEST_INVALID', 'manifest.json یک JSON معتبر نیست.'));
    }
    try {
      questionsRaw = JSON.parse(decodeText(questionsEntry.data));
    } catch (err) {
      errors.push(issue('QUESTIONS_INVALID', 'questions.json یک JSON معتبر نیست.'));
    }
    if (errors.length) return report(errors, warnings, null, [], map, ignored);

    const manifest = normalizeManifest(manifestRaw, { errors: errors, warnings: warnings });
    if (errors.length) return report(errors, warnings, manifest, [], map, ignored);

    if (questionsRaw && !Array.isArray(questionsRaw) && typeof questionsRaw === 'object' && !Array.isArray(questionsRaw.questions)) {
      errors.push(issue('QUESTIONS_INVALID', 'questions.json باید آرایه‌ای از سؤال‌ها یا شیئی با کلید questions باشد.'));
      return report(errors, warnings, manifest, [], map, ignored);
    }
    let list = Array.isArray(questionsRaw) ? questionsRaw : (questionsRaw.questions || []);
    if (Array.isArray(questionsRaw)) {
      warnings.push(issue('QUESTIONS_SHAPE', 'questions.json به‌صورت آرایه خالص آمده است؛ ساختار استاندارد شیء با کلید questions است.', 'warn'));
    }
    if (!Array.isArray(list) || !list.length) {
      errors.push(issue('QUESTIONS_EMPTY', 'بسته هیچ سؤالی ندارد.'));
      return report(errors, warnings, manifest, [], map, ignored);
    }
    if (list.length > LIMITS.maxQuestions) {
      errors.push(issue('TOO_MANY_QUESTIONS', 'تعداد سؤال‌ها بیش از حد مجاز (' + U.faNum(LIMITS.maxQuestions) + ') است.'));
      return report(errors, warnings, manifest, [], map, ignored);
    }

    const assets = new Map();
    // Raw bytes stay beside the report (never on the draft) so a browser can
    // re-encode an oversized image instead of dropping it.
    const assetBytes = new Map();
    let persistedBytes = 0;
    map.forEach((entry, name) => {
      if (name.indexOf('assets/') !== 0) return;
      const ext = extOf(name);
      const mime = ASSET_MIME[ext];
      if (!mime || !entry.data) return;
      assetBytes.set(name, entry.data);
      let dataUrl = null;
      let persisted = false;
      if (entry.size <= LIMITS.maxPersistedAssetBytes && persistedBytes + entry.size <= LIMITS.maxPersistedTotalBytes) {
        dataUrl = 'data:' + mime + ';base64,' + bytesToBase64(entry.data);
        persistedBytes += entry.size;
        persisted = true;
      }
      assets.set(name, { path: name, mime: mime, size: entry.size, dataUrl: dataUrl, persisted: persisted });
    });

    const ctx = {
      errors: errors,
      warnings: warnings,
      assets: assets,
      seenIds: new Set(),
      thresholds: thresholds,
      // The CMQ 3.0 contract (schema 1.1.0+) is the strict one; a package that
      // declares an older schema keeps the wider legacy option rule.
      structureStrict: packageDeclaresContract(manifest),
      // The workspace's standard subject list; without one the catalog decides.
      subjects: Array.isArray(opts.subjects) ? opts.subjects : null
    };
    const drafts = [];
    list.forEach((raw, index) => {
      const draft = normalizeQuestion(raw, index, ctx);
      if (draft) drafts.push(draft);
    });
    // The key must not sit in the same slot on every question. This runs after
    // every question is read and before the structural checks, so the stored
    // key and the option that is displayed always agree.
    balanceOptionPositions(drafts);

    if (manifest.questionCount != null && manifest.questionCount !== drafts.length) {
      warnings.push(issue('COUNT_MISMATCH', 'تعداد سؤال اعلام‌شده در manifest با محتوای بسته یکسان نیست.', 'warn'));
    }
    // The CMQ 3.0 contract, measured rather than trusted. Every question is
    // checked against the structural rules (option counts, answer references,
    // sub-statement integrity, quarter-point marks); a package that declares
    // the contract must also add up to exactly 20 points. A failure is a
    // package error there, so an invalid package can never quietly become an
    // exam. A legacy package keeps its question-level verdicts and its old
    // "review item, not rejection" total warning.
    const strictPackage = !!ctx.structureStrict;
    drafts.forEach((draft) => {
      draft.structure = structureIssues(draft);
      if (strictPackage) {
        draft.structure.forEach((row) => {
          // A fill question's key is checked per question: one answer that
          // carries the rest of the sentence is a review item for that question
          // (it can not be approved as-is), not a reason to refuse the package
          // and the other questions with it.
          if (row.code.indexOf('FILL_') === 0) return;
          errors.push(issue(row.code, 'سؤال ' + U.faNum(draft.order + 1) + ': ' + row.message));
        });
      }
    });
    if (strictPackage || manifest.totalScore != null) {
      packageScoreIssues(drafts, manifest.totalScore).forEach((row) => errors.push(issue(row.code, row.message)));
    }
    const referenced = new Set();
    drafts.forEach((d) => d.assets.forEach((path) => referenced.add(path)));
    let assetCount = 0;
    assets.forEach((asset, path) => {
      if (referenced.has(path)) assetCount += 1;
      else warnings.push(issue('ORPHAN_ASSET', 'دارایی «' + path + '» به هیچ سؤالی متصل نیست.', 'warn'));
    });
    if (manifest.assetCount != null && manifest.assetCount !== assetCount) {
      warnings.push(issue('COUNT_MISMATCH', 'تعداد دارایی اعلام‌شده در manifest با بسته یکسان نیست.', 'warn'));
    }

    const pageCount = manifest.source ? manifest.source.pageCount : null;
    drafts.forEach((draft) => {
      draft.assets = draft.assets
        .map((path) => {
          const asset = assets.get(path);
          if (!asset) return null;
          const alt = draft.assetAlts && draft.assetAlts[path];
          // The shared map entry is never mutated: a copy carries the teacher's
          // own alternative text for this question's picture.
          return alt ? Object.assign({}, asset, { alt: alt }) : asset;
        })
        .filter(Boolean);
      // The alt map has done its work; the asset objects carry it from here.
      delete draft.assetAlts;
      draft.assets.forEach((asset) => {
        if (!asset.persisted) {
          draft.warnings.push(issue('ASSET_NOT_PERSISTED', 'تصویر «' + asset.path + '» از سقف حجم مجاز بزرگ‌تر است و منتقل نشد؛ آن را کوچک‌تر یا دستی پیوست کنید.', 'warn'));
        }
      });
      // Content grounding is decided per question and never rejects the
      // package: a single out-of-source question is marked and kept out of the
      // import while the rest stay reviewable.
      draft.sourcePageCount = pageCount;
      // Grounding uses the extraction the app made of the uploaded document
      // (`opts.source`), never the page text the package carries. Without it
      // every question stays in review — which is the honest answer when the
      // app has not read the file itself.
      draft.content = evaluateContent(draft, {
        pageCount: pageCount,
        source: opts.source || null,
        claimedHash: manifest.source ? manifest.source.sha256 : null
      });
      draft.status = deriveStatus(draft, thresholds);
    });

    // The marks are reported, never repaired: a package whose scores do not add
    // up to its own stated total keeps both numbers and is flagged for review.
    const score = scoreSummary(drafts);
    if (manifest.totalScore != null && Math.abs(score.sum - manifest.totalScore) > 0.005) {
      warnings.push(issue(
        'SCORE_TOTAL_MISMATCH',
        'مجموع بارم سؤال‌ها (' + U.faNum(score.sum) + ') با بارم کل اعلام‌شده در بسته (' + U.faNum(manifest.totalScore) + ') برابر نیست؛ بارم‌ها را در بازبینی اصلاح کنید.',
        'warn'
      ));
    }

    const stats = summarize(drafts, assets);
    stats.score = score;
    stats.totalScore = manifest.totalScore;
    stats.content = contentSummary(drafts);
    stats.structure = drafts.reduce((sum, draft) => sum + ((draft && draft.structure) || []).length, 0);
    return report(errors, warnings, manifest, drafts, assets, ignored, stats, assetBytes);
  }

  /**
   * The marks of a review set: the sum of the usable scores plus what is still
   * missing or unusable. Nothing is filled in here — a package with an empty
   * score stays visibly empty until a teacher decides it.
   */
  function scoreSummary(drafts) {
    const rows = Array.isArray(drafts) ? drafts : [];
    let sum = 0;
    let missing = 0;
    let invalid = 0;
    rows.forEach((row) => {
      const state = row && row.scoreState;
      if (state === 'missing') {
        missing += 1;
        return;
      }
      if (state === 'invalid') {
        invalid += 1;
        return;
      }
      const points = Number(row && row.points);
      if (Number.isFinite(points) && points > 0) sum += points;
      else missing += 1;
    });
    return { count: rows.length, sum: U.roundTo(sum, 2), missing: missing, invalid: invalid };
  }

  function summarize(drafts, assets) {
    const byStatus = { high: 0, review: 0, invalid: 0 };
    const byType = {};
    drafts.forEach((d) => {
      byStatus[d.status] = (byStatus[d.status] || 0) + 1;
      byType[d.originalType] = (byType[d.originalType] || 0) + 1;
    });
    let assetCount = 0;
    if (assets && assets.forEach) assets.forEach(() => { assetCount += 1; });
    return { questionCount: drafts.length, byStatus: byStatus, byType: byType, assetCount: assetCount };
  }

  function report(errors, warnings, manifest, questions, assets, ignored, stats, assetBytes) {
    const summary = stats || summarize(questions || [], assets);
    if (!summary.content) summary.content = contentSummary(questions || []);
    return {
      ok: errors.length === 0,
      errors: errors,
      warnings: warnings,
      ignored: ignored || [],
      manifest: manifest,
      questions: questions || [],
      assets: assets || new Map(),
      assetBytes: assetBytes || new Map(),
      stats: summary
    };
  }

  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    if (typeof btoa === 'function') return btoa(binary);
    return Buffer.from(bytes).toString('base64');
  }

  /**
   * Re-encodes one oversized package image so it fits the persistence budget.
   * Browser-only; resolves to null when no usable encoding is small enough.
   */
  function compressImage(asset, bytes, limit) {
    const blob = new Blob([bytes], { type: asset.mime });
    const url = URL.createObjectURL(blob);
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('image decode failed'));
      };
      image.onload = () => {
        URL.revokeObjectURL(url);
        try {
          const width = image.naturalWidth || image.width || 1;
          const height = image.naturalHeight || image.height || 1;
          const canvas = document.createElement('canvas');
          const context = canvas.getContext('2d');
          if (!context) return reject(new Error('canvas unavailable'));
          // Largest faithful encoding first; only shrink further when needed.
          const attempts = [
            [1600, 'image/webp', 0.82],
            [1600, 'image/webp', 0.62],
            [1200, 'image/webp', 0.7],
            [1200, 'image/jpeg', 0.72],
            [900, 'image/webp', 0.66],
            [900, 'image/jpeg', 0.68],
            [700, 'image/webp', 0.6],
            [600, 'image/jpeg', 0.6]
          ];
          for (const [maxSide, mime, quality] of attempts) {
            const scale = Math.min(1, maxSide / Math.max(width, height));
            canvas.width = Math.max(1, Math.round(width * scale));
            canvas.height = Math.max(1, Math.round(height * scale));
            context.clearRect(0, 0, canvas.width, canvas.height);
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
            const dataUrl = canvas.toDataURL(mime, quality);
            if (!dataUrl || dataUrl.indexOf('data:' + mime + ';base64,') !== 0) continue;
            const size = Math.floor(((dataUrl.length - dataUrl.indexOf(',') - 1) * 3) / 4);
            if (size <= limit) return resolve({ mime: mime, size: size, dataUrl: dataUrl });
          }
          resolve(null);
        } catch (err) {
          reject(err);
        }
      };
      image.src = url;
    });
  }

  /**
   * Browser-only: shrinks package images that exceed the persistence budget so
   * they travel with their question. Assets that cannot be compressed keep the
   * explicit «not transferred» warning instead of disappearing silently.
   * In Node (tests) there is no canvas, so the report is returned unchanged.
   */
  async function optimizeAssets(report, options) {
    const opts = options || {};
    if (!report || !report.assets || !report.assetBytes) return report;
    if (typeof document === 'undefined' || typeof Image === 'undefined' || typeof Blob === 'undefined') return report;
    const perAsset = Number(opts.maxBytes) || LIMITS.maxPersistedAssetBytes;
    const perTotal = Number(opts.maxTotalBytes) || LIMITS.maxPersistedTotalBytes;
    let total = 0;
    report.assets.forEach((asset) => {
      if (asset && asset.persisted) total += asset.size;
    });
    const pending = Array.from(report.assets.values()).filter((asset) => asset && !asset.persisted && asset.mime !== 'image/gif');
    for (const asset of pending) {
      const bytes = report.assetBytes.get(asset.path);
      const room = perTotal - total;
      if (!bytes || room <= 0) continue;
      try {
        const next = await compressImage(asset, bytes, Math.min(perAsset, room));
        if (!next) continue;
        asset.dataUrl = next.dataUrl;
        asset.mime = next.mime;
        asset.size = next.size;
        asset.persisted = true;
        asset.compressed = true;
        total += next.size;
      } catch (err) {
        /* the asset keeps its original, explicitly reported state */
      }
    }
    refreshAssetWarnings(report);
    return report;
  }

  /** Rebuilds the per-question image warnings after a compression pass. */
  function refreshAssetWarnings(report) {
    (report.questions || []).forEach((draft) => {
      if (!draft) return;
      draft.warnings = (draft.warnings || []).filter(
        (row) => !row || (row.code !== 'ASSET_NOT_PERSISTED' && row.code !== 'ASSET_COMPRESSED')
      );
      (draft.assets || []).forEach((asset) => {
        if (!asset) return;
        if (!asset.persisted) {
          draft.warnings.push(issue(
            'ASSET_NOT_PERSISTED',
            'تصویر «' + asset.path + '» از سقف حجم مجاز بزرگ‌تر است و فشرده‌سازی هم کافی نبود؛ آن را دستی و کوچک‌تر پیوست کنید.',
            'warn'
          ));
        } else if (asset.compressed) {
          draft.warnings.push(issue('ASSET_COMPRESSED', 'تصویر «' + asset.path + '» برای انتقال، به‌طور خودکار فشرده شد.', 'info'));
        }
      });
    });
  }

  function digestHex(bytes) {
    if (root.crypto && root.crypto.subtle && typeof root.crypto.subtle.digest === 'function') {
      return root.crypto.subtle.digest('SHA-256', bytes).then((buf) => {
        return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
      });
    }
    if (typeof require === 'function') {
      try {
        const nodeCrypto = require('node:crypto');
        return Promise.resolve(nodeCrypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex'));
      } catch (err) {
        /* ignore */
      }
    }
    return Promise.resolve(null);
  }

  /**
   * Full package validation: ZIP parse + CMQ schema + integrity fingerprint.
   */
  function validatePackage(input, options) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes.length > LIMITS.maxPackageBytes) {
      return Promise.resolve(report(
        [issue('PACKAGE_TOO_LARGE', 'حجم بسته بیش از حد مجاز است.')], [], null, [], new Map(), []
      ));
    }
    return parseZip(bytes).then((parsed) => {
      const result = validateEntries(parsed.entries, options);
      // The extraction of the uploaded document this package was checked
      // against, so the review session and every later edit keep grounding
      // against the same file instead of the package's own page text.
      result.source = CM.cmqSource.normalizeSource(options && options.source);
      parsed.errors.forEach((err) => result.errors.push(err));
      if (result.errors.length) result.ok = false;
      const expected = result.manifest && result.manifest.integrity && result.manifest.integrity.questionsSha256;
      const questionsEntry = parsed.entries.find((e) => e.name === 'questions.json');
      const integrityCheck = expected && questionsEntry && questionsEntry.data
        ? digestHex(questionsEntry.data).then((hex) => {
            if (!hex) return null;
            if (hex.toLowerCase() !== String(expected).toLowerCase()) {
              result.errors.push(issue('INTEGRITY_MISMATCH', 'چکیده امنیتی questions.json با مقدار manifest هم‌خوانی ندارد.'));
              result.ok = false;
            }
            return hex;
          })
        : Promise.resolve(null);
      return integrityCheck.then(() => digestHex(bytes)).then((packageHash) => {
        result.packageHash = packageHash || null;
        result.byteSize = bytes.length;
        return result;
      });
    });
  }

  // ------------------------------------------------------- draft operations
  function createDraftQuestion(input, order) {
    const data = input || {};
    const type = CM.schema.QUESTION_TYPES[data.type] ? data.type : 'mcq';
    // A question the teacher writes by hand starts with the score they typed;
    // an unusable value is flagged instead of being replaced silently. A form
    // that sent no score at all gets the usual default of 1.
    const scored = CM.scoring.readScore(data.points);
    const lessonRange = CM.schema.normalizeLessonRange(data);
    const draft = {
      id: null,
      cmqId: U.safeText(data.cmqId || 'manual-' + U.uid('q').slice(-6), 80),
      order: order || 0,
      number: '',
      type: type,
      originalType: data.originalType || 'manual',
      text: U.safeText(data.text || '', LIMITS.maxQuestionText),
      options: Array.isArray(data.options) ? data.options.map((o) => U.safeText(o, 400)).filter(Boolean) : [],
      correct: type === 'tf' ? (Array.isArray(data.statements) && data.statements.length ? null : data.correct === true) : (Number.isInteger(Number(data.correct)) ? Number(data.correct) : null),
      correctIndexes: CM.schema.normalizeCorrectIndexes(data.correctIndexes, (Array.isArray(data.options) ? data.options : []).length),
      pairs: CM.schema.normalizeMatchingPairs(data.pairs),
      statements: type === 'tf'
        ? CM.schema.normalizeStatements(data.statements, { points: scored.state === 'ok' ? scored.value : 1 })
        : [],
      shuffleRight: data.shuffleRight === true,
      numericAnswer: data.numericAnswer != null && String(data.numericAnswer).trim() !== '' && Number.isFinite(Number(data.numericAnswer))
        ? Number(data.numericAnswer)
        : null,
      tolerance: Number.isFinite(Number(data.tolerance)) && Number(data.tolerance) >= 0 ? Number(data.tolerance) : 0,
      caseSensitive: data.caseSensitive === true,
      acceptedAnswers: Array.isArray(data.acceptedAnswers) ? data.acceptedAnswers.map((a) => U.safeText(a, 300)).filter(Boolean) : [],
      points: scored.state === 'invalid' ? null : (scored.state === 'ok' ? scored.value : 1),
      scoreState: scored.state === 'invalid' ? 'invalid' : 'teacher',
      scoreRaw: scored.state === 'invalid' ? data.points : null,
      subject: U.safeText(data.subject || '', 60),
      topic: U.safeText(data.topic || '', 60),
      chapter: U.safeText(data.chapter || '', 120),
      lesson: lessonRange.lesson,
      lessonTo: lessonRange.lessonTo,
      difficulty: CM.schema.DIFFICULTIES.indexOf(data.difficulty) >= 0 ? data.difficulty : '',
      explanation: U.safeText(data.explanation || '', LIMITS.maxQuestionText),
      // A question the teacher writes carries their own explanation, which is
      // educational feedback the student's result may show.
      qcNote: '',
      explanationSource: data.explanation ? 'author' : '',
      page: null,
      formulas: CM.schema.normalizeFormulas(data.formulas),
      assets: [],
      provenance: 'teacher_confirmed',
      // A question the teacher writes here has no server-recorded answer
      // confirmation behind it, so its key starts unconfirmed like any other.
      answerConfirmed: false,
      confidence: { overall: null, text: null, options: null, answer: null, score: null, image: null },
      extractorWarnings: [],
      warnings: [],
      status: 'review',
      approved: false,
      edited: true,
      bankQuestionId: null
    };
    // A question the teacher wrote themselves carries no source evidence, so it
    // is never reported as matching the document: it is theirs to review and
    // approve, and the card says so.
    draft.content = {
      verdict: CONTENT.needs_review,
      reasons: [contentReason('CONTENT_MANUAL_NO_SOURCE', 'این سؤال دستی نوشته شده است و شاهدی از فایل منبع ندارد؛ تأیید آن با معلم است.', 'warn')],
      page: null,
      manual: true,
      evidence: null
    };
    draft.status = deriveStatus(draft);
    return draft;
  }

  /**
   * Applies a teacher edit to a draft and recomputes its review state.
   * Editing an answer marks provenance as teacher-confirmed — the package's
   * own claim is never silently kept once a human changed the content.
   */
  function applyDraftPatch(draft, patch, options) {
    const opts = options || {};
    const next = U.deepClone(draft);
    const p = patch || {};
    if (p.text != null) next.text = U.safeText(p.text, LIMITS.maxQuestionText);
    if (p.type != null && CM.schema.QUESTION_TYPES[p.type] && p.type !== next.type) {
      next.type = p.type;
      // A type change starts from a clean answer shape; stale keys from the
      // previous type must never be graded against the new one.
      next.options = [];
      next.correct = null;
      next.correctIndexes = [];
      next.pairs = [];
      next.statements = [];
      next.numericAnswer = null;
      next.tolerance = 0;
      next.acceptedAnswers = [];
    }
    if (p.options != null) next.options = (Array.isArray(p.options) ? p.options : []).map((o) => U.safeText(o, 400)).filter(Boolean);
    if (Object.prototype.hasOwnProperty.call(p, 'correct')) {
      if (next.type === 'tf') {
        next.correct = p.correct == null || p.correct === '' ? null : (p.correct === true || p.correct === 'true');
      } else if (next.type === 'mcq') {
        if (p.correct == null || p.correct === '') next.correct = null;
        else {
          const index = Number(p.correct);
          next.correct = Number.isInteger(index) ? index : null;
        }
      }
    }
    if (p.correctIndexes != null) {
      next.correctIndexes = CM.schema.normalizeCorrectIndexes(p.correctIndexes, (next.options || []).length);
    }
    if (p.pairs != null) next.pairs = CM.schema.normalizeMatchingPairs(p.pairs);
    if (p.shuffleRight != null) next.shuffleRight = p.shuffleRight === true;
    if (Object.prototype.hasOwnProperty.call(p, 'numericAnswer')) {
      next.numericAnswer = p.numericAnswer == null || p.numericAnswer === '' ? null : toNumber(p.numericAnswer);
    }
    if (p.tolerance != null) {
      const tolerance = toNumber(p.tolerance);
      next.tolerance = tolerance != null && tolerance >= 0 ? tolerance : 0;
    }
    if (p.caseSensitive != null) next.caseSensitive = p.caseSensitive === true;
    if (p.acceptedAnswers != null) {
      const list = Array.isArray(p.acceptedAnswers) ? p.acceptedAnswers : String(p.acceptedAnswers).split(/\r?\n|\|/);
      next.acceptedAnswers = list.map((a) => U.safeText(a, 300)).filter(Boolean);
    }
    // Formula sources stay editable during review; they are bounded by the
    // shared schema and never parsed here.
    if (p.formulas != null) next.formulas = CM.schema.normalizeFormulas(p.formulas);
    if (Object.prototype.hasOwnProperty.call(p, 'points')) {
      const scored = CM.scoring.readScore(p.points);
      next.points = scored.state === 'ok' ? scored.value : null;
      // `suggested` marks a value the teacher applied from the AI suggestion;
      // any other edit is their own. A PDF score stops being locked once the
      // teacher changes it themselves.
      next.scoreState = scored.state === 'ok' ? (p.scoreState === 'suggested' ? 'suggested' : 'teacher') : scored.state;
      next.scoreRaw = scored.state === 'ok' ? null : p.points;
      // Score warnings must describe the current value, not a previous one.
      next.warnings = (next.warnings || []).filter((w) => w.code !== 'SCORE_MISSING' && w.code !== 'SCORE_INVALID');
      if (scored.state === 'missing') {
        next.warnings.push(issue('SCORE_MISSING', 'بارم سؤال مشخص نشده است؛ بارم را تعیین کنید.', 'warn'));
      } else if (scored.state === 'invalid') {
        next.warnings.push(issue(
          'SCORE_INVALID',
          scored.reason === 'QUARTER'
            ? CM.scoring.QUARTER_MESSAGE
            : 'بارم واردشده معتبر نیست (باید بیشتر از صفر و حداکثر ۱۰۰ باشد).',
          'warn'
        ));
      }
    }
    // A grouped true/false question is edited statement by statement: each
    // statement keeps its own text, answer and mark, and its id is preserved so
    // a saved student answer still points at the same statement.
    if (p.statements != null && next.type === 'tf') {
      next.statements = CM.schema.normalizeStatements(p.statements, { points: next.points });
      next.correct = next.statements.length ? null : next.correct;
      next.warnings = (next.warnings || []).filter((w) => !/^STATEMENT_/.test(w.code));
    }
    // The package's grade can be corrected during review; an unsupported value
    // is ignored instead of being stored.
    if (p.grade != null && CM.schema.GRADES.indexOf(p.grade) >= 0) next.grade = p.grade;
    if (p.subject != null) next.subject = U.safeText(p.subject, 60);
    if (p.topic != null) next.topic = U.safeText(p.topic, 60);
    if (p.chapter != null) next.chapter = U.safeText(p.chapter, 120);
    // درس number and its range are edited as numbers; an unusable value is
    // dropped instead of being stored as free text.
    if (Object.prototype.hasOwnProperty.call(p, 'lesson') || Object.prototype.hasOwnProperty.call(p, 'lessonTo')) {
      const lessonRange = CM.schema.normalizeLessonRange({
        lesson: Object.prototype.hasOwnProperty.call(p, 'lesson') ? p.lesson : next.lesson,
        lessonTo: Object.prototype.hasOwnProperty.call(p, 'lessonTo') ? p.lessonTo : next.lessonTo
      });
      next.lesson = lessonRange.lesson;
      next.lessonTo = lessonRange.lessonTo;
    }
    if (p.difficulty != null && CM.schema.DIFFICULTIES.indexOf(p.difficulty) >= 0) next.difficulty = p.difficulty;
    if (p.explanation != null) {
      next.explanation = U.safeText(p.explanation, LIMITS.maxQuestionText);
      // The wording is the teacher's own now, so it is educational feedback; an
      // emptied field releases nothing. The extraction note stays in `qcNote`.
      next.explanationSource = next.explanation ? 'author' : '';
    }
    // The teacher can correct the page the package claimed: a location the
    // source can not have is what makes a question look out-of-source.
    if (Object.prototype.hasOwnProperty.call(p, 'page')) {
      const page = toNumber(p.page);
      next.page = page != null && page > 0 ? page : null;
    }

    const answerTouched = p.correct != null || p.acceptedAnswers != null || p.correctIndexes != null ||
      p.pairs != null || p.numericAnswer != null || p.tolerance != null || p.statements != null;
    if (answerTouched) next.provenance = 'teacher_confirmed';
    // A rewritten key starts unconfirmed: the confirmation belongs to the key
    // that was confirmed, so an edit clears it and the teacher confirms the new
    // one explicitly (Server Mode: a signed record; offline: the edit itself).
    if (answerTouched) next.answerConfirmed = false;
    next.edited = true;
    next.approved = false;

    // Extractor warnings about the answer no longer apply once a human fixed it.
    if (answerTouched) {
      next.warnings = (next.warnings || []).filter((w) => w.code !== 'ANSWER_MISSING' && w.code !== 'INVALID_ANSWER');
      next.extractorWarnings = (next.extractorWarnings || []).filter((w) => !/answer|پاسخ/i.test(w));
    }
    if (p.type != null && CM.schema.QUESTION_TYPES[p.type]) {
      next.warnings = (next.warnings || []).filter((w) => w.code !== 'TYPE_NOT_GRADABLE' && w.code !== 'UNSUPPORTED_TYPE');
    }
    // Re-decide the content verdict for the edited question only; a teacher
    // confirmation is what can clear a rejected answer, never a silent default.
    if (next.content) {
      // An edit is re-grounded against the same uploaded document, so fixing a
      // question can earn evidence and a fabricated one can never keep it.
      next.content = evaluateContent(next, {
        pageCount: next.sourcePageCount,
        source: opts.source || null,
        claimedHash: opts.claimedHash || null
      });
    }
    next.status = deriveStatus(next);
    return next;
  }

  /**
   * The question payload server mode sends for a reviewed draft.
   *
   * The review screen's draft becomes the API payload here, in one testable
   * place, instead of only inside the teacher UI. The provenance/confidence
   * block travels with the question; the server re-validates every field of it
   * and stamps the import moment itself.
   */
  function toServerPayload(draft, report) {
    const manifest = (report && report.manifest) || {};
    const grade = manifest.source ? manifest.source.grade : '';
    return {
      text: draft.text,
      type: draft.type,
      subject: draft.subject || '',
      // The teacher may correct the package's grade during review; without a
      // correction the manifest's grade is used exactly as before.
      grade: CM.schema.GRADES.indexOf(draft.grade) >= 0
        ? draft.grade
        : (CM.schema.GRADES.indexOf(grade) >= 0 ? grade : ''),
      chapter: draft.chapter || '',
      // Lesson numbers are metadata beside the chapter, never merged into it.
      lesson: draft.lesson == null ? null : draft.lesson,
      lessonTo: draft.lessonTo == null ? null : draft.lessonTo,
      topic: draft.topic || '',
      // Only a level the package or the teacher actually stated travels; the
      // caller never sends a draft without one (approval requires it), so an
      // invented "easy" can not appear here.
      difficulty: draft.difficulty || '',
      // A score the PDF states is kept exactly; the caller never sends a draft
      // without a usable score, so there is no silent fallback here.
      points: CM.scoring.readScore(draft.points).value,
      // `pdf` keeps the value locked in the exam builder; a teacher value or an
      // accepted AI suggestion stays adjustable.
      scoreState: draft.scoreState === 'pdf' ? 'pdf' : (draft.scoreState === 'suggested' ? 'suggested' : 'teacher'),
      explanation: draft.explanation || '',
      options: draft.options || [],
      correct: draft.correct,
      correctIndexes: draft.correctIndexes || [],
      // A grouped true/false question travels with its statements — each one's
      // text, answer and mark — so the server stores, snapshots and grades the
      // same statements the teacher reviewed.
      statements: (draft.statements || []).map((statement) => ({
        id: statement.id,
        text: statement.text,
        correct: statement.correct,
        points: statement.points
      })),
      pairs: draft.pairs || [],
      shuffleRight: draft.shuffleRight === true,
      numericAnswer: draft.numericAnswer,
      tolerance: draft.tolerance || 0,
      caseSensitive: draft.caseSensitive === true,
      acceptedAnswers: draft.acceptedAnswers || [],
      // Formula sources travel with the question in server mode too, so a
      // reload shows the same typeset content the package carried.
      formulas: draft.formulas || [],
      tags: ['CMQ'],
      assets: (draft.assets || [])
        .filter((asset) => asset && asset.dataUrl)
        // The teacher's own alternative text travels with the picture, so the
        // bank, the exam and the student's page label it the same way.
        .map((asset) => ({ path: asset.path, mime: asset.mime, size: asset.size, dataUrl: asset.dataUrl, alt: asset.alt || '' })),
      // Where the question came from and how sure the extractor was. The server
      // re-validates every field and stamps the import moment itself, so a
      // package can never talk its way into a stronger provenance claim.
      cmq: {
        packageHash: (report && report.packageHash) || null,
        sourceFile: (manifest.source && manifest.source.fileName) || '',
        questionId: draft.cmqId || '',
        originalType: draft.originalType || '',
        page: draft.page == null ? null : draft.page,
        extraction: manifest.extraction || null,
        provenance: draft.provenance || 'unknown',
        confidence: draft.confidence || null,
        // Which question contract this draft was reviewed under, so the server
        // applies the same strict option counts the package was held to.
        contract: draft.structureStrict ? '3.0' : '1.0'
      }
    };
  }

  CM.CMQ = {
    FORMAT,
    SCHEMA_VERSION,
    SUPPORTED_MAJOR,
    LIMITS,
    THRESHOLDS,
    PROVENANCE,
    PROVENANCE_LABELS,
    CONTENT,
    CMQ_TYPES,
    APP_TYPE,
    parseZip,
    validateEntries,
    validatePackage,
    optimizeAssets,
    deriveStatus,
    structureIssues,
    packageScoreIssues,
    packageDeclaresContract,
    evaluateContent,
    contentSummary,
    isContentRejected,
    isContentVerified,
    canApproveContent,
    missingMandatoryFields,
    isTeacherApprovable,
    isApprovable,
    visibleTextFields,
    statedFinalResult,
    answerSheetConflict,
    AUTO_GRADABLE_TYPES,
    AUTO_GRADE_BLOCK_MESSAGE,
    autoGradeConversionIssues,
    hasTraceableAnswerProvenance,
    isAutoGradableDraft,
    autoGradeBlockReason,
    createDraftQuestion,
    applyDraftPatch,
    toServerPayload,
    // An extractor's own note never reaches a student: the draft keeps it in
    // `qcNote`, and only a real explanation is released.
    isInternalExtractionNote,
    splitExtractedExplanation,
    releaseableExplanation,
    normalizeConfidence,
    summarize,
    scoreSummary,
    canonicalSubject,
    extOf,
    baseName
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.CMQ;
})(typeof window !== 'undefined' ? window : globalThis);
