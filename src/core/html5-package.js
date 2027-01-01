/*
 * HTML5 game package validation.
 *
 * This module is loaded by the browser (teacher upload flow) and by the
 * NestJS API (authoritative validation before publishing). It reads a ZIP or a
 * single HTML file and returns a report made of individual checks with one of
 * four states:
 *
 *   passed          the check succeeded
 *   warning         the game may work, but the teacher should review it
 *   failed          publishing must be blocked
 *   not_verifiable  the check needs a real browser/preview, so it is not
 *                   a security guarantee and never claims to be one
 *
 * It never executes uploaded scripts. JavaScript is only parsed (`new Function`)
 * to detect syntax errors, which is a static check, not a sandbox.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const LIMITS = {
    maxPackageBytes: 25 * 1024 * 1024,
    maxEntries: 400,
    maxEntryBytes: 8 * 1024 * 1024,
    maxTotalUncompressed: 60 * 1024 * 1024,
    maxCompressionRatio: 120,
    maxPathLength: 240,
    maxJsCheckBytes: 300 * 1024
  };

  const BLOCKED_EXT = [
    'exe', 'dll', 'so', 'dylib', 'bat', 'cmd', 'com', 'msi', 'scr', 'apk', 'jar', 'class', 'wasm',
    'sh', 'bash', 'zsh', 'ps1', 'php', 'phtml', 'py', 'rb', 'pl', 'cgi', 'asp', 'aspx', 'jsp',
    'zip', '7z', 'rar', 'tar', 'gz', 'bz2', 'iso', 'dmg', 'lnk', 'reg'
  ];

  const CONTENT_TYPES = {
    html: 'text/html; charset=utf-8',
    htm: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    json: 'application/json; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
    md: 'text/plain; charset=utf-8',
    xml: 'application/xml; charset=utf-8',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    avif: 'image/avif',
    ico: 'image/x-icon',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    mp4: 'video/mp4',
    webm: 'video/webm',
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
    otf: 'font/otf',
    eot: 'application/vnd.ms-fontobject'
  };

  function check(id, label, status, message) {
    return { id: id, label: label, status: status, message: message || '' };
  }

  function extOf(name) {
    const base = String(name || '').split('/').pop() || '';
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  }

  function contentTypeFor(name) {
    return CONTENT_TYPES[extOf(name)] || 'application/octet-stream';
  }

  function decodeText(bytes) {
    const text = new TextDecoder('utf-8').decode(bytes);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }

  // ------------------------------------------------------------ ZIP reading
  function u16(bytes, offset) {
    return bytes[offset] | (bytes[offset + 1] << 8);
  }

  function u32(bytes, offset) {
    return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
  }

  function inflateRaw(bytes) {
    if (typeof require === 'function') {
      try {
        const zlib = require('node:zlib');
        return Promise.resolve(new Uint8Array(zlib.inflateRawSync(bytes)));
      } catch (err) {
        /* fall through to the browser path */
      }
    }
    if (typeof DecompressionStream === 'function') {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Response(stream).arrayBuffer().then((buf) => new Uint8Array(buf));
    }
    return Promise.reject(new Error('باز کردن فایل فشرده در این محیط پشتیبانی نمی‌شود.'));
  }

  function findEndOfCentralDirectory(bytes) {
    if (bytes.length < 22) return -1;
    const min = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= min; i -= 1) {
      if (u32(bytes, i) === 0x06054b50) return i;
    }
    return -1;
  }

  /** Reads the central directory; resolves {entries, error}. Never throws. */
  async function parseZip(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (!bytes || bytes.length < 22) return { entries: [], error: 'فایل انتخاب‌شده یک بسته ZIP معتبر نیست.' };
    if (bytes.length > LIMITS.maxPackageBytes) {
      return { entries: [], error: 'حجم بسته بیش از حد مجاز (' + Math.round(LIMITS.maxPackageBytes / 1048576) + ' مگابایت) است.' };
    }
    const eocd = findEndOfCentralDirectory(bytes);
    if (eocd < 0) return { entries: [], error: 'ساختار ZIP پیدا نشد؛ فایل ممکن است ناقص یا خراب باشد.' };
    const totalEntries = u16(bytes, eocd + 10);
    const cdSize = u32(bytes, eocd + 12);
    const cdOffset = u32(bytes, eocd + 16);
    if (totalEntries === 0xffff || cdOffset === 0xffffffff) {
      return { entries: [], error: 'بسته‌های ZIP64 پشتیبانی نمی‌شوند؛ بسته را با ساختار معمولی ZIP بسازید.' };
    }
    if (totalEntries === 0) return { entries: [], error: 'بسته ZIP خالی است.' };
    if (totalEntries > LIMITS.maxEntries) {
      return { entries: [], error: 'تعداد فایل‌های داخل بسته بیش از حد مجاز (' + LIMITS.maxEntries + ') است.' };
    }
    if (cdOffset + cdSize > bytes.length) return { entries: [], error: 'فهرست محتوای ZIP از محدوده فایل بیرون است.' };

    const decoder = new TextDecoder('utf-8');
    const entries = [];
    const tasks = [];
    let cursor = cdOffset;
    let totalUncompressed = 0;

    for (let i = 0; i < totalEntries; i += 1) {
      if (cursor + 46 > bytes.length || u32(bytes, cursor) !== 0x02014b50) {
        return { entries: [], error: 'فهرست محتوای ZIP خوانده نشد.' };
      }
      const flags = u16(bytes, cursor + 8);
      const method = u16(bytes, cursor + 10);
      const compressedSize = u32(bytes, cursor + 20);
      const uncompressedSize = u32(bytes, cursor + 24);
      const nameLen = u16(bytes, cursor + 28);
      const extraLen = u16(bytes, cursor + 30);
      const commentLen = u16(bytes, cursor + 32);
      const externalAttrs = u32(bytes, cursor + 38);
      const localOffset = u32(bytes, cursor + 42);
      const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
      cursor += 46 + nameLen + extraLen + commentLen;

      if (flags & 0x1) return { entries: [], error: 'فایل «' + name + '» رمزگذاری شده است و پذیرفته نمی‌شود.' };
      if (method !== 0 && method !== 8) {
        return { entries: [], error: 'روش فشرده‌سازی فایل «' + name + '» پشتیبانی نمی‌شود.' };
      }
      if (uncompressedSize > LIMITS.maxEntryBytes) {
        return { entries: [], error: 'فایل «' + name + '» بیش از حد بزرگ است.' };
      }
      if (compressedSize > 0 && uncompressedSize / compressedSize > LIMITS.maxCompressionRatio) {
        return { entries: [], error: 'نسبت فشرده‌سازی فایل «' + name + '» مشکوک است (احتمال بمب ZIP).' };
      }
      totalUncompressed += uncompressedSize;
      if (totalUncompressed > LIMITS.maxTotalUncompressed) {
        return { entries: [], error: 'حجم بازشده بسته بیش از حد مجاز است.' };
      }
      if (localOffset + 30 > bytes.length || u32(bytes, localOffset) !== 0x04034b50) {
        return { entries: [], error: 'سرآیند فایل «' + name + '» معتبر نیست.' };
      }
      const localNameLen = u16(bytes, localOffset + 26);
      const localExtraLen = u16(bytes, localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      if (dataStart + compressedSize > bytes.length) {
        return { entries: [], error: 'داده‌های فایل «' + name + '» از محدوده بسته بیرون است.' };
      }
      const raw = bytes.subarray(dataStart, dataStart + compressedSize);
      const entry = {
        name: name,
        size: uncompressedSize,
        compressedSize: compressedSize,
        externalAttrs: externalAttrs,
        data: null
      };
      entries.push(entry);
      if (method === 0) {
        entry.data = raw;
      } else {
        tasks.push(
          inflateRaw(raw).then(
            (out) => {
              if (out.length !== uncompressedSize) throw new Error('حجم بازشده فایل «' + name + '» با فهرست بسته نمی‌خواند.');
              entry.data = out;
            },
            () => {
              throw new Error('باز کردن فایل فشرده «' + name + '» ممکن نشد.');
            }
          )
        );
      }
    }

    try {
      await Promise.all(tasks);
    } catch (error) {
      return { entries: [], error: (error && error.message) || 'باز کردن محتوای ZIP ممکن نشد.' };
    }
    return { entries: entries, error: null };
  }

  // ------------------------------------------------------------ path safety
  function normalizePath(name) {
    return String(name == null ? '' : name).replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  }

  function pathProblem(raw) {
    const name = normalizePath(raw);
    if (!name) return 'مسیر خالی است.';
    if (name.length > LIMITS.maxPathLength) return 'مسیر بیش از حد طولانی است.';
    if (name.indexOf('\u0000') >= 0) return 'مسیر دارای نویسهٔ غیرمجاز است.';
    if (name.charAt(0) === '/') return 'مسیر مطلق مجاز نیست.';
    if (/^[a-zA-Z]:/.test(name)) return 'مسیر درایو مجاز نیست.';
    const parts = name.split('/');
    if (parts.some((part) => part === '..')) return 'مسیر دارای «..» (خروج از پوشه) است.';
    if (parts.some((part) => part === '.')) return 'مسیر دارای بخش «.» است.';
    if (parts.some((part) => part === '')) return 'مسیر دارای بخش خالی است.';
    if (parts.some((part) => part.charAt(0) === '.')) return 'فایل‌های مخفی پذیرفته نمی‌شوند.';
    return '';
  }

  function isDirectory(entry) {
    return /\/$/.test(normalizePath(entry.name));
  }

  function isSymlink(entry) {
    // Unix symlink mode is stored in the high 16 bits of the external attrs.
    const mode = (entry.externalAttrs >>> 16) & 0xf000;
    return mode === 0xa000;
  }

  // ------------------------------------------------------------ HTML checks
  function stripComments(html) {
    return String(html || '').replace(/<!--[\s\S]*?-->/g, '');
  }

  function attributeRefs(html) {
    const refs = [];
    const re = /(?:src|href|poster)\s*=\s*["']([^"']+)["']/gi;
    let match;
    while ((match = re.exec(html))) refs.push(match[1].trim());
    return refs;
  }

  function cssRefs(css) {
    const refs = [];
    const re = /url\(\s*["']?([^"')]+)["']?\s*\)/gi;
    let match;
    while ((match = re.exec(css))) refs.push(match[1].trim());
    return refs;
  }

  function isExternalRef(ref) {
    return /^(https?:)?\/\//i.test(ref) || /^(data|blob|mailto|tel|javascript|about):/i.test(ref);
  }

  function isLocalRef(ref) {
    return !!ref && ref.charAt(0) !== '#' && !isExternalRef(ref);
  }

  function resolveRef(fromPath, ref) {
    const clean = ref.split('#')[0].split('?')[0];
    if (!clean) return '';
    const baseParts = fromPath.split('/').slice(0, -1);
    const parts = clean.charAt(0) === '/' ? clean.slice(1).split('/') : baseParts.concat(clean.split('/'));
    const out = [];
    parts.forEach((part) => {
      if (!part || part === '.') return;
      if (part === '..') out.pop();
      else out.push(part);
    });
    return out.join('/');
  }

  function inlineScripts(html) {
    const scripts = [];
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = re.exec(html))) {
      const attrs = match[1] || '';
      if (/\bsrc\s*=/.test(attrs)) continue;
      if (/type\s*=\s*["'](?:module|application\/json|text\/template)["']/i.test(attrs)) {
        scripts.push({ code: match[2], module: true });
      } else {
        scripts.push({ code: match[2], module: false });
      }
    }
    return scripts;
  }

  /**
   * Static syntax check. Returns true (valid), false (syntax error) or null
   * (cannot be checked here). A page Content-Security-Policy without
   * 'unsafe-eval' blocks `new Function`, and that is not a syntax error in the
   * game: the check is simply unverifiable in this browser. The API runs the
   * same module in Node, where the parse always happens, so the server verdict
   * remains authoritative.
   */
  function parseScript(code) {
    const source = String(code || '');
    if (!source.trim() || source.length > LIMITS.maxJsCheckBytes) return true;
    try {
      // Parsing only: the function is never called.
      // eslint-disable-next-line no-new-func
      new Function(source);
      return true;
    } catch (err) {
      if (err && err.name === 'EvalError') return null;
      return false;
    }
  }

  function checkSyntax(files) {
    let parsed = 0;
    let failed = [];
    let unverifiable = 0;
    files.forEach((file) => {
      const ext = extOf(file.path);
      const text = file.data ? decodeText(file.data) : '';
      if (ext === 'js' || ext === 'mjs') {
        if (text.length > LIMITS.maxJsCheckBytes) {
          unverifiable += 1;
          return;
        }
        const parsedOk = parseScript(text);
        if (parsedOk === null) {
          unverifiable += 1;
          return;
        }
        parsed += 1;
        if (parsedOk === false) failed.push(file.path);
      }
      if (ext === 'html' || ext === 'htm') {
        inlineScripts(text).forEach((script) => {
          if (script.module) {
            unverifiable += 1;
            return;
          }
          const parsedOk = parseScript(script.code);
          if (parsedOk === null) {
            unverifiable += 1;
            return;
          }
          parsed += 1;
          if (parsedOk === false) failed.push(file.path);
        });
      }
    });
    if (failed.length) {
      return check('js_syntax', 'نحو JavaScript', 'warning', 'خطای احتمالی نحو در: ' + failed.slice(0, 4).join('، '));
    }
    if (unverifiable > 0) {
      return check('js_syntax', 'نحو JavaScript', 'not_verifiable', 'برخی اسکریپت‌ها (module یا بزرگ) به‌صورت ایستا بررسی نشدند.');
    }
    return check('js_syntax', 'نحو JavaScript', 'passed', parsed ? 'همهٔ اسکریپت‌ها از نظر نحو معتبرند.' : 'اسکریپت مستقیمی برای بررسی پیدا نشد.');
  }

  function detectBridge(text) {
    return {
      present: /postMessage/.test(text) && /game_(?:completed|score|started)/.test(text),
      started: /game_started/.test(text),
      progress: /game_progress/.test(text),
      completed: /game_completed/.test(text),
      score: /game_score/.test(text),
      error: /game_error/.test(text)
    };
  }

  // ------------------------------------------------------------- inspection
  function fileView(entry, path) {
    return { path: path, size: entry.size, data: entry.data };
  }

  function detectEntry(files) {
    const paths = files.map((file) => file.path);
    if (paths.indexOf('index.html') >= 0) return { prefix: '', entryPath: 'index.html' };
    const candidates = paths.filter((path) => /(^|\/)index\.html$/.test(path));
    if (candidates.length === 1) {
      const path = candidates[0];
      const prefix = path.slice(0, path.length - 'index.html'.length);
      // Only accept a single wrapper folder (the usual "exported game" layout).
      const segments = prefix.split('/').filter(Boolean);
      if (segments.length <= 1) return { prefix: prefix, entryPath: path };
    }
    if (candidates.length > 1) return { error: 'چند فایل index.html پیدا شد؛ بسته باید یک نقطهٔ ورود روشن داشته باشد.' };
    return { error: 'فایل index.html (نقطهٔ ورود بازی) در بسته پیدا نشد.' };
  }

  function buildReport(files, options) {
    const opts = options || {};
    const resultMode = opts.resultMode === 'self_reported' ? 'self_reported' : 'none';
    const entry = detectEntry(files);
    const checks = [];

    if (opts.zipError) {
      checks.push(check('zip_integrity', 'ساختار ZIP', 'failed', opts.zipError));
      return finishReport(checks, null, files, resultMode);
    }
    if (opts.kind === 'zip') {
      checks.push(check('zip_integrity', 'ساختار ZIP', 'passed', 'بسته ZIP سالم خوانده شد.'));
    }

    const unsafe = files.filter((file) => pathProblem(file.path));
    checks.push(
      unsafe.length
        ? check('unsafe_paths', 'مسیرهای امن', 'failed', 'مسیرهای غیرمجاز: ' + unsafe.slice(0, 4).map((file) => file.path).join('، '))
        : check('unsafe_paths', 'مسیرهای امن', 'passed', 'هیچ مسیر ناامن یا خارج از بسته پیدا نشد.')
    );

    const blocked = files.filter((file) => BLOCKED_EXT.indexOf(extOf(file.path)) >= 0);
    checks.push(
      blocked.length
        ? check('file_types', 'نوع فایل‌ها', 'failed', 'فایل‌های غیرمجاز: ' + blocked.slice(0, 4).map((file) => file.path).join('، '))
        : check('file_types', 'نوع فایل‌ها', 'passed', 'نوع همهٔ فایل‌ها پشتیبانی می‌شود.')
    );

    const total = files.reduce((sum, file) => sum + (file.size || 0), 0);
    checks.push(
      check(
        'file_limits',
        'محدودیت حجم و تعداد',
        'passed',
        files.length + ' فایل، مجموع ' + (total / 1024 / 1024).toFixed(1) + ' مگابایت (حد مجاز: ' + LIMITS.maxEntries + ' فایل).'
      )
    );

    if (entry.error) {
      checks.push(check('entry_html', 'نقطهٔ ورود بازی', 'failed', entry.error));
      checks.push(check('package_structure', 'ساختار بسته', 'failed', 'ساختار بسته قابل استفاده نیست.'));
      return finishReport(checks, null, files, resultMode);
    }
    checks.push(check('entry_html', 'نقطهٔ ورود بازی', 'passed', 'نقطهٔ ورود: ' + entry.entryPath));
    checks.push(check('package_structure', 'ساختار بسته', 'passed', 'بسته یک نقطهٔ ورود روشن دارد.'));

    const entryFile = files.find((file) => file.path === entry.entryPath);
    const entryHtml = entryFile && entryFile.data ? decodeText(entryFile.data) : '';
    const html = stripComments(entryHtml);

    const hasViewport = /<meta[^>]+name\s*=\s*["']viewport["']/i.test(html);
    checks.push(
      hasViewport
        ? check('responsive_viewport', 'تنظیم نمایش واکنش‌گرا', 'passed', 'تگ viewport تعریف شده است.')
        : check('responsive_viewport', 'تنظیم نمایش واکنش‌گرا', 'warning', 'تگ viewport پیدا نشد؛ ممکن است بازی در موبایل درست نمایش داده نشود.')
    );

    // Local asset references must exist inside the package.
    const known = new Set(files.map((file) => file.path.toLowerCase()));
    const missing = [];
    const external = [];
    const collect = (fromPath, text) => {
      attributeRefs(text).concat(cssRefs(text)).forEach((ref) => {
        if (!ref) return;
        if (isExternalRef(ref)) {
          if (/^https?:/i.test(ref)) external.push(ref);
          return;
        }
        if (!isLocalRef(ref)) return;
        const resolved = resolveRef(fromPath, ref);
        if (resolved && !known.has(resolved.toLowerCase()) && !known.has((entry.prefix + resolved).toLowerCase())) {
          missing.push(resolved);
        }
      });
    };
    collect(entry.entryPath, html);
    files.forEach((file) => {
      const ext = extOf(file.path);
      if ((ext === 'css' || ext === 'html' || ext === 'htm') && file.path !== entry.entryPath && file.data) {
        collect(file.path, decodeText(file.data));
      }
    });
    checks.push(
      missing.length
        ? check('local_assets', 'فایل‌های محلی', 'warning', 'این فایل‌ها ارجاع داده شده‌اند اما در بسته نیستند: ' + Array.from(new Set(missing)).slice(0, 6).join('، '))
        : check('local_assets', 'فایل‌های محلی', 'passed', 'ارجاع‌های محلی بررسی‌شده در بسته موجودند.')
    );
    checks.push(
      external.length
        ? check('external_resources', 'منابع بیرونی', 'warning', 'این بازی به منابع اینترنتی ارجاع می‌دهد: ' + Array.from(new Set(external)).slice(0, 5).join('، '))
        : check('external_resources', 'منابع بیرونی', 'passed', 'ارجاع بیرونی به اینترنت پیدا نشد.')
    );

    const allText = files
      .filter((file) => ['html', 'htm', 'js', 'mjs'].indexOf(extOf(file.path)) >= 0 && file.data)
      .map((file) => decodeText(file.data))
      .join('\n');
    const bridge = detectBridge(allText);
    if (bridge.present) {
      checks.push(check('bridge', 'پل ارتباطی ایکس درس', 'passed', 'ارسال پیام به ایکس درس در بازی دیده شد.'));
      checks.push(
        check(
          'bridge_events',
          'رویدادهای شروع و پایان',
          bridge.started && bridge.completed ? 'passed' : 'warning',
          bridge.started && bridge.completed
            ? 'رویدادهای شروع و پایان پشتیبانی می‌شوند.'
            : 'برخی رویدادهای پل (شروع/پایان) پیدا نشد؛ ممکن است گزارش پیشرفت کامل نباشد.'
        )
      );
      checks.push(
        bridge.score
          ? check('bridge_score', 'گزارش امتیاز', 'passed', 'بازی امتیاز خودگزارش‌شده را ارسال می‌کند.')
          : check('bridge_score', 'گزارش امتیاز', 'not_verifiable', 'ارسال امتیاز در بازی دیده نشد؛ اگر بازی امتیاز دارد، آن را از طریق پل بفرستید.')
      );
    } else if (resultMode === 'self_reported') {
      checks.push(check('bridge', 'پل ارتباطی ایکس درس', 'failed', 'برای بازی با امتیاز خودگزارش‌شده، استفاده از پل ایکس درس الزامی است.'));
      checks.push(check('bridge_events', 'رویدادهای شروع و پایان', 'failed', 'رویدادهای پل پیدا نشد.'));
    } else {
      checks.push(check('bridge', 'پل ارتباطی ایکس درس', 'warning', 'پل ایکس درس در بازی پیدا نشد؛ پایان بازی به‌صورت دستی ثبت می‌شود.'));
      checks.push(check('bridge_events', 'رویدادهای شروع و پایان', 'warning', 'پیشرفت و پایان بازی به‌طور خودکار گزارش نمی‌شود.'));
    }

    checks.push(checkSyntax(files));
    checks.push(check('runtime_preview', 'خطاهای زمان اجرا', 'not_verifiable', 'خطاهای زمان اجرا فقط با پیش‌نمایش در مرورگر قابل بررسی است.'));
    checks.push(check('mobile_rendering', 'نمایش موبایل و دسکتاپ', 'not_verifiable', 'کیفیت نمایش در اندازه‌های مختلف باید با پیش‌نمایش بررسی شود.'));

    return finishReport(checks, entry, files, resultMode);
  }

  function finishReport(checks, entry, files, resultMode) {
    const failed = checks.some((row) => row.status === 'failed');
    const warning = checks.some((row) => row.status === 'warning');
    const status = failed ? 'failed' : warning ? 'warning' : 'passed';
    return {
      ok: !failed,
      status: status,
      entryPath: entry ? entry.entryPath : null,
      rootPrefix: entry ? entry.prefix : '',
      resultMode: resultMode,
      checks: checks,
      summary: {
        passed: checks.filter((row) => row.status === 'passed').length,
        warning: checks.filter((row) => row.status === 'warning').length,
        failed: checks.filter((row) => row.status === 'failed').length,
        notVerifiable: checks.filter((row) => row.status === 'not_verifiable').length
      },
      files: files.map((file) => ({ path: file.path, size: file.size }))
    };
  }

  /**
   * Validates a standalone HTML file or a ZIP package.
   * options: { kind: 'zip'|'html', resultMode: 'self_reported'|'none' }
   */
  async function inspect(input, options) {
    const opts = options || {};
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || []);
    if (!bytes.length) {
      return buildReport([], { kind: opts.kind, resultMode: opts.resultMode, zipError: 'فایل انتخاب‌شده خالی است.' });
    }
    if (bytes.length > LIMITS.maxPackageBytes) {
      return buildReport([], {
        kind: opts.kind,
        resultMode: opts.resultMode,
        zipError: 'حجم بسته بیش از حد مجاز (' + Math.round(LIMITS.maxPackageBytes / 1048576) + ' مگابایت) است.'
      });
    }

    if (opts.kind !== 'zip') {
      return buildReport([{ path: 'index.html', size: bytes.length, data: bytes }], opts);
    }

    const parsed = await parseZip(bytes);
    if (parsed.error) {
      return buildReport([], { kind: 'zip', resultMode: opts.resultMode, zipError: parsed.error });
    }

    const seen = new Set();
    const files = [];
    let duplicates = 0;
    for (const entry of parsed.entries) {
      if (isDirectory(entry)) continue;
      const path = normalizePath(entry.name);
      const problem = pathProblem(path);
      // Unsafe entries are reported, never stored, and the check fails.
      if (problem) {
        files.push({ path: path, size: entry.size, data: null });
        continue;
      }
      if (isSymlink(entry)) {
        files.push({ path: path, size: entry.size, data: null });
        continue;
      }
      if (path.indexOf('__MACOSX/') === 0) continue;
      const key = path.toLowerCase();
      if (seen.has(key)) {
        duplicates += 1;
        files.push({ path: path, size: entry.size, data: null });
        continue;
      }
      seen.add(key);
      files.push(fileView(entry, path));
    }

    const symlinks = parsed.entries.filter(isSymlink);
    const report = buildReport(files, Object.assign({}, opts, { kind: 'zip' }));
    if (symlinks.length) {
      report.checks.unshift(check('unsafe_paths', 'مسیرهای امن', 'failed', 'پیوند نمادین (symlink) در بسته پذیرفته نمی‌شود.'));
      report.status = 'failed';
      report.ok = false;
    }
    // Two entries with the same name make the stored package ambiguous: which
    // one is served depends on insertion order, and the storage layer rejects
    // the duplicate. Refuse the package instead of dropping a file silently.
    if (duplicates) {
      report.checks.unshift(
        check(
          'duplicate_entries',
          'نام‌های تکراری',
          'failed',
          'این بسته ' + duplicates + ' فایل با نام تکراری دارد؛ محتوای آن مبهم است و منتشر نمی‌شود.'
        )
      );
      report.status = 'failed';
      report.ok = false;
    }
    return report;
  }

  /** Files that are safe to store, relative to the detected root prefix. */
  function extractable(report, files) {
    if (!report || !report.entryPath) return [];
    const prefix = report.rootPrefix || '';
    return files
      .filter((file) => file.data && !pathProblem(file.path) && file.path.indexOf(prefix) === 0)
      .map((file) => ({
        path: file.path.slice(prefix.length),
        // Callers may hand us a raw buffer (single HTML file) without a size.
        size: file.size != null ? file.size : (file.data ? file.data.length : 0),
        contentType: contentTypeFor(file.path),
        data: file.data
      }))
      .filter((file) => file.path && !pathProblem(file.path));
  }

  /** Reads all files of a ZIP for storage after validation. */
  async function readFiles(input) {
    const parsed = await parseZip(input);
    if (parsed.error) return { error: parsed.error, files: [] };
    const files = [];
    const seen = new Set();
    for (const entry of parsed.entries) {
      if (isDirectory(entry) || isSymlink(entry)) continue;
      const path = normalizePath(entry.name);
      if (pathProblem(path) || path.indexOf('__MACOSX/') === 0) continue;
      // A duplicate name is refused by `inspect`; this guard keeps a direct
      // caller from handing the storage layer two rows for one path.
      const key = path.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      files.push({ path: path, size: entry.size, data: entry.data });
    }
    return { error: null, files: files };
  }

  CM.html5Package = {
    LIMITS: LIMITS,
    CONTENT_TYPES: CONTENT_TYPES,
    BLOCKED_EXT: BLOCKED_EXT,
    contentTypeFor: contentTypeFor,
    pathProblem: pathProblem,
    normalizePath: normalizePath,
    parseZip: parseZip,
    inspect: inspect,
    extractable: extractable,
    readFiles: readFiles,
    // Shared with the local preview, so a package reference is resolved by the
    // same rule the validator used to decide it exists.
    resolveRef: resolveRef,
    extOf: extOf,
    decodeText: decodeText
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.html5Package;
})(typeof window !== 'undefined' ? window : globalThis);
