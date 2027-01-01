/*
 * Local, offline preview of a teacher's own HTML5 game file.
 *
 * The file is untrusted code. It is never uploaded to preview it, never run in
 * the application origin and never given a path to the app's DOM, cookies or
 * storage:
 *
 *  - the document is assembled in memory and loaded into an iframe with
 *    `sandbox="allow-scripts …"` and **no** `allow-same-origin`, so the game
 *    runs on an opaque origin;
 *  - that document carries its own Content-Security-Policy
 *    (`default-src 'none'`, `connect-src 'none'`), which blocks the network
 *    sources the page itself asks for — images, styles, fonts, `fetch`, XHR,
 *    WebSocket, nested frames and form posts;
 *  - a navigation guard in that document drops `meta refresh`, blocks clicks on
 *    links and neutralises `window.open`;
 *  - package files are inlined into that document (styles, scripts and data
 *    URIs), because a sandboxed opaque origin cannot read the parent's blob:
 *    URLs; the only object URL is the document itself, revoked on close;
 *  - the parent accepts bridge messages only from that exact frame, and only
 *    when the message carries this preview's nonce *and* attempt id. Nothing is
 *    posted to the server: a preview result is shown as status, never stored as
 *    an attempt.
 *
 * What is *not* claimed: browsers give no page a way to guarantee that a frame
 * never navigates itself (CSP has no shipped `navigate-to`), so the sandbox, the
 * policy and the guard reduce that risk without making it impossible. The code
 * and the teacher-facing text say so instead of promising more.
 *
 * This is deliberately different from the official server preview
 * (CM.gameUpload.openPreview): that one streams a stored package from the API
 * with a capability token. This one never leaves the device.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  /** The preview attempt id a game's bridge may echo back; never a real one. */
  const PREVIEW_ATTEMPT_ID = 'local-preview';
  const MAX_INLINE_ASSET_BYTES = 4 * 1024 * 1024;
  const CHANNEL = 'xdars-game';
  const BRIDGE_VERSION = 1;
  const BRIDGE_TYPES = ['game_ready', 'game_started', 'game_progress', 'game_completed', 'game_score', 'game_error'];

  /**
   * True only for a non-empty string that is exactly the token this preview
   * issued. A missing, empty, non-string or foreign value is a forgery, never a
   * legacy message: the preview's own bridge always sends both tokens.
   */
  function isOwnToken(value, expected) {
    return typeof value === 'string' && value.length > 0 && value === expected;
  }

  const STATUS = {
    passed: { label: 'موفق', tone: 'green' },
    warning: { label: 'هشدار', tone: 'orange' },
    failed: { label: 'ناموفق', tone: 'red' },
    not_verifiable: { label: 'بررسی خودکار ممکن نیست', tone: 'gray' }
  };

  function formatBytes(bytes) {
    const size = Number(bytes) || 0;
    if (size <= 0) return '۰';
    if (size < 1024) return U.faNum(size) + ' بایت';
    if (size < 1024 * 1024) return U.faNum((size / 1024).toFixed(1)) + ' کیلوبایت';
    return U.faNum((size / 1024 / 1024).toFixed(1)) + ' مگابایت';
  }

  /**
   * The policy of the preview document itself. `script-src 'unsafe-inline'`
   * is required because the game's own script is inlined; every network source,
   * nested frame and form post is denied. It does not govern the frame
   * navigating itself — no shipped CSP directive does — so `navigationGuard()`
   * covers the click and `meta refresh` paths on top of it.
   */
  function previewCsp() {
    return [
      "default-src 'none'",
      "img-src data:",
      "media-src data:",
      "font-src data:",
      "style-src 'unsafe-inline'",
      "script-src 'unsafe-inline'",
      "connect-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      "frame-src 'none'",
      "object-src 'none'"
    ].join('; ');
  }

  /**
   * Blocks a click on a link or image-map area inside the preview document
   * before the browser can navigate the frame to it. In-page anchors (`#...`)
   * stay usable.
   *
   * Exported, and embedded into the preview document through `toString()`, so
   * the tests exercise exactly the code the frame runs.
   */
  function blockLinkClick(event) {
    if (!event || !event.target) return false;
    var node = event.target;
    var tagName = '';
    while (node) {
      tagName = String(node.tagName || '').toUpperCase();
      if (tagName === 'A' || tagName === 'AREA') break;
      node = node.parentNode;
    }
    if (!node) return false;
    var href = String((node.getAttribute && node.getAttribute('href')) || '');
    if (href.charAt(0) === '#') return false;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    return true;
  }

  /**
   * The guard that runs inside the preview document, before the game's own
   * scripts: a link click is stopped, `window.open` returns nothing, and the
   * document builder drops `meta refresh`. This is a mitigation, not a
   * guarantee — a script inside the frame can still attempt to set
   * `location` itself, and browsers expose no way to forbid that outright.
   */
  function navigationGuard() {
    return [
      '<script>',
      '(function () {',
      '  var blockLinkClick = ' + blockLinkClick.toString() + ';',
      "  document.addEventListener('click', function (event) { blockLinkClick(event); }, true);",
      '  try { window.open = function () { return null; }; } catch (error) {}',
      '})();',
      '<\/script>'
    ].join('\n');
  }

  /**
   * The real bridge, with the preview nonce and attempt id. A game that ships
   * the prompt's own bridge keeps working: that bridge reads both tokens from
   * the query string, and a blob document has none — so this shim keeps its
   * place (`window.Xdars` is an accessor that ignores a later assignment), and
   * the parent can require both tokens strictly instead of tolerating empty
   * ones.
   */
  function bridgeShim(nonce) {
    return [
      '<script>',
      '(function () {',
      '  var nonce = ' + JSON.stringify(String(nonce || '')) + ';',
      '  var attemptId = ' + JSON.stringify(PREVIEW_ATTEMPT_ID) + ';',
      '  function send(type, payload) {',
      '    try {',
      '      window.parent.postMessage({',
      "        channel: 'xdars-game',",
      '        version: 1,',
      '        type: type,',
      '        nonce: nonce,',
      '        attemptId: attemptId,',
      '        payload: payload || {}',
      "      }, '*');",
      '    } catch (error) {}',
      '  }',
      '  var api = {',
      "    ready: function () { send('game_ready', {}); },",
      "    started: function () { send('game_started', {}); },",
      '    progress: function (percent, message) {',
      "      send('game_progress', { percent: Number(percent) || 0, message: message || '' });",
      '    },',
      '    score: function (score, maxScore) {',
      "      send('game_score', { score: Number(score), maxScore: Number(maxScore) });",
      '    },',
      '    completed: function (result) {',
      '      var payload = result || {};',
      "      send('game_completed', {",
      '        score: payload.score == null ? null : Number(payload.score),',
      '        maxScore: payload.maxScore == null ? null : Number(payload.maxScore),',
      '        durationSeconds: payload.durationSeconds == null ? null : Number(payload.durationSeconds),',
      "        summary: String(payload.summary || '')",
      '      });',
      '    },',
      '    error: function (message) {',
      "      send('game_error', { message: String(message || 'خطای نامشخص') });",
      '    }',
      '  };',
      '  // The preview bridge stays authoritative. A game that ships the prompt',
      '  // bridge reads nonce and attemptId from the query string, and a blob',
      '  // document has none, so its messages would be dropped as forgeries.',
      '  try {',
      "    Object.defineProperty(window, 'Xdars', {",
      '      configurable: true,',
      '      enumerable: true,',
      '      get: function () { return api; },',
      '      set: function () {}',
      '    });',
      '  } catch (error) {',
      '    window.Xdars = api;',
      '  }',
      "  window.addEventListener('error', function (event) {",
      "    send('game_error', { message: String((event && event.message) || 'خطای زمان اجرا') });",
      '  });',
      "  send('game_ready', {});",
      '})();',
      '<\/script>'
    ].join('\n');
  }

  function randomNonce() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    return 'preview_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
  }

  function isExternalRef(ref) {
    return /^(https?:)?\/\//i.test(ref) || /^(data|blob|mailto|tel|javascript|about):/i.test(ref);
  }

  function attrValue(attrs, name) {
    const match = new RegExp('\\b' + name + '\\s*=\\s*["\']([^"\']*)["\']', 'i').exec(String(attrs || ''));
    return match ? match[1].trim() : '';
  }

  function toBase64(bytes) {
    if (!bytes || !bytes.length) return '';
    if (typeof root.btoa === 'function') {
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return root.btoa(binary);
    }
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    return '';
  }

  function dataUriFor(file) {
    if (!file || !file.data || !file.data.length) return '';
    if (file.data.length > MAX_INLINE_ASSET_BYTES) return '';
    const base64 = toBase64(file.data);
    if (!base64) return '';
    return 'data:' + CM.html5Package.contentTypeFor(file.path) + ';base64,' + base64;
  }

  /**
   * Builds the preview document from package files.
   *
   * Local stylesheets and scripts are inlined, local binary assets become data
   * URIs, and every reference that cannot be resolved is reported instead of
   * being silently fetched. `notes` is what the teacher is told; `unresolved`
   * lists references the preview cannot show.
   */
  function buildPreviewDocument(options) {
    const opts = options || {};
    const files = Array.isArray(opts.files) ? opts.files : [];
    const nonce = String(opts.nonce || '');
    const entryPath = String(opts.entryPath || 'index.html');
    const byPath = new Map();
    files.forEach((file) => {
      if (file && file.path && file.data) byPath.set(String(file.path).toLowerCase(), file);
    });

    const unresolved = [];
    const external = [];
    const notes = [];

    function lookup(fromPath, ref) {
      if (!ref) return null;
      const resolved = CM.html5Package.resolveRef(fromPath, ref);
      if (!resolved) return null;
      return byPath.get(resolved.toLowerCase()) || null;
    }

    function inlineCss(css, fromPath) {
      return String(css || '').replace(/url\(\s*["']?([^"')]+)["']?\s*\)/gi, (whole, ref) => {
        const clean = String(ref).trim();
        if (!clean || isExternalRef(clean)) {
          if (/^https?:/i.test(clean)) external.push(clean);
          return whole;
        }
        const file = lookup(fromPath, clean);
        const uri = dataUriFor(file);
        if (!uri) {
          unresolved.push(clean);
          return whole;
        }
        return 'url("' + uri + '")';
      });
    }

    const entry = byPath.get(entryPath.toLowerCase()) || files[0];
    if (!entry) {
      return {
        html: '',
        notes: ['نقطهٔ ورود بازی در بسته پیدا نشد؛ پیش‌نمایش ممکن نیست.'],
        unresolved: [],
        external: [],
        ok: false
      };
    }

    let html = CM.html5Package.decodeText(entry.data);

    // 0. A `meta refresh` would navigate the frame with no click at all, so the
    //    document drops it and the teacher is told why. Together with the click
    //    guard this covers the two ordinary navigation paths; neither is a
    //    guarantee against a script inside the frame setting `location` itself
    //    (see the note at the top of this module).
    const hadMetaRefresh = /<meta\b[^>]*http-equiv\s*=\s*["']?refresh/i.test(html);
    html = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '');

    // 1. Local stylesheets become inline styles (resolved from their own path).
    html = html.replace(/<link\b([^>]*?)\/?>/gi, (whole, attrs) => {
      if (!/rel\s*=\s*["']?stylesheet/i.test(attrs || '')) return whole;
      const href = attrValue(attrs, 'href');
      if (!href) return whole;
      if (isExternalRef(href)) {
        if (/^https?:/i.test(href)) external.push(href);
        return whole;
      }
      const file = lookup(entry.path, href);
      if (!file) {
        unresolved.push(href);
        return whole;
      }
      return '<style>' + inlineCss(CM.html5Package.decodeText(file.data), file.path) + '</style>';
    });

    // 2. Local scripts become inline scripts. A file that itself contains a
    //    closing script tag cannot be inlined safely, so it stays unresolved.
    html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (whole, attrs, body) => {
      const src = attrValue(attrs, 'src');
      if (!src) return whole;
      if (isExternalRef(src)) {
        if (/^https?:/i.test(src)) external.push(src);
        return whole;
      }
      const file = lookup(entry.path, src);
      if (!file) {
        unresolved.push(src);
        return whole;
      }
      const code = CM.html5Package.decodeText(file.data);
      if (/<\/script/i.test(code)) {
        unresolved.push(src);
        return whole;
      }
      const type = attrValue(attrs, 'type');
      return '<script' + (type ? ' type="' + type.replace(/["<>]/g, '') + '"' : '') + '>' + code + '<\/script>';
    });

    // 3. Every remaining local reference (image, audio, video, font, icon).
    html = html.replace(/(\s(?:src|href|poster)\s*=\s*)(["'])([^"']*)\2/gi, (whole, lead, quote, ref) => {
      const clean = String(ref).trim();
      if (!clean || clean.charAt(0) === '#' || isExternalRef(clean)) {
        if (/^https?:/i.test(clean)) external.push(clean);
        return whole;
      }
      const file = lookup(entry.path, clean);
      const uri = dataUriFor(file);
      if (!uri) {
        unresolved.push(clean);
        return whole;
      }
      return lead + quote + uri + quote;
    });

    // 4. url(...) left in inline style attributes of the entry document.
    html = html.replace(/style\s*=\s*(["'])([^"']*)\1/gi, (whole, quote, css) => {
      return 'style=' + quote + inlineCss(css, entry.path) + quote;
    });

    // 5. The preview document's own head: policy first, then the navigation
    //    guard, then the bridge, so the game's scripts always find
    //    window.Xdars and a link click is already intercepted.
    const head = [
      '<meta charset="utf-8">',
      '<meta http-equiv="Content-Security-Policy" content="' + previewCsp() + '">',
      navigationGuard(),
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<meta name="referrer" content="no-referrer">',
      bridgeShim(nonce)
    ].join('\n');

    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head([^>]*)>/i, (whole, attrs) => '<head' + attrs + '>\n' + head);
    } else {
      html = head + '\n' + html;
    }

    const scripts = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/gi) || [];
    const dynamicNetwork = scripts.some((block) =>
      /\b(fetch|XMLHttpRequest|WebSocket|EventSource|importScripts)\b/.test(block) || /\bimport\s*\(/.test(block)
    );

    if (external.length) {
      notes.push('این بازی به منابع اینترنتی ارجاع می‌دهد (' + Array.from(new Set(external)).slice(0, 3).join('، ') + ')؛ در پیش‌نمایش محلی مسدود می‌شوند و ممکن است بخشی از بازی نمایش داده نشود.');
    }
    if (unresolved.length) {
      notes.push('این ارجاع‌های محلی در پیش‌نمایش قابل نمایش نبودند: ' + Array.from(new Set(unresolved)).slice(0, 5).join('، '));
    }
    if (dynamicNetwork) {
      notes.push('کد بازی از درخواست شبکه استفاده می‌کند؛ پیش‌نمایش محلی آن را مسدود می‌کند و بخش‌های وابسته به سرور کار نمی‌کنند.');
    }
    if (opts.rootPrefix) {
      notes.push('بسته یک پوشهٔ بیرونی دارد؛ فایل‌ها از همان مسیر باز شدند.');
    }
    if (hadMetaRefresh) {
      notes.push('این بازی تلاش می‌کند با meta refresh خودکار به نشانی دیگری برود؛ این کار در پیش‌نمایش غیرفعال شد.');
    }

    return {
      html: html,
      notes: notes,
      unresolved: Array.from(new Set(unresolved)),
      external: Array.from(new Set(external)),
      ok: true
    };
  }

  /** Reads a chosen file and produces the authoritative local report. */
  async function inspectFile(file, resultMode) {
    const name = String((file && file.name) || '');
    const kind = /\.zip$/i.test(name) ? 'zip' : 'html';
    const bytes = await D.readFileBuffer(file);
    const report = await CM.html5Package.inspect(bytes, { kind: kind, resultMode: resultMode === 'none' ? 'none' : 'self_reported' });
    return { file: file, name: name, kind: kind, size: bytes.length, bytes: bytes, report: report };
  }

  /** The package files the preview needs; the entry file always comes first. */
  async function packageFiles(pkg) {
    if (!pkg) return [];
    if (pkg.kind !== 'zip') {
      return pkg.bytes ? [{ path: 'index.html', size: pkg.bytes.length, data: pkg.bytes }] : [];
    }
    const parsed = await CM.html5Package.readFiles(pkg.bytes);
    return Array.isArray(parsed.files) ? parsed.files : [];
  }

  /** The validation report, with the four states the API also uses. */
  function renderReport(report, host) {
    host.textContent = '';
    if (!report || !Array.isArray(report.checks)) {
      host.appendChild(D.notice('گزارش بررسی در دسترس نیست.', 'warn'));
      return;
    }
    const summary = report.summary || {};
    const overall = STATUS[report.status] || STATUS.warning;
    host.appendChild(
      h('div', { class: 'validation-summary' },
        D.badge('نتیجه: ' + overall.label, overall.tone),
        h('span', { class: 'muted small', text: 'موفق: ' + U.faNum(summary.passed || 0) + ' · هشدار: ' + U.faNum(summary.warning || 0) + ' · ناموفق: ' + U.faNum(summary.failed || 0) + ' · بررسی‌نشده: ' + U.faNum(summary.notVerifiable || 0) })
      )
    );
    const list = h('div', { class: 'validation-list' });
    (report.checks || []).forEach((check) => {
      const state = STATUS[check.status] || STATUS.not_verifiable;
      list.appendChild(
        h('div', { class: 'validation-row validation-' + check.status },
          h('div', { class: 'validation-row-head' }, h('strong', { text: check.label }), D.badge(state.label, state.tone)),
          check.message ? h('p', { class: 'muted small', text: check.message }) : null
        )
      );
    });
    host.appendChild(list);
    if (report.status === 'failed') {
      host.appendChild(D.notice('این بسته تا رفع موارد ناموفق قابل انتشار نیست. فایل اصلاح‌شده را دوباره انتخاب کنید.', 'error'));
    }
  }

  /**
   * Mounts the sandboxed local preview into `host`.
   * options: { host, pkg, onStatus?(state) }
   * Returns a handle: { element, cleanup, ready (Promise), state }
   */
  function mount(options) {
    const opts = options || {};
    const host = opts.host;
    const pkg = opts.pkg;
    const nonce = randomNonce();
    const state = { nonce: nonce, ready: false, started: false, completed: false, events: 0, score: null, notes: [], mounted: false };

    const statusBadge = D.badge('در انتظار شروع پیش‌نمایش', 'gray');
    const progressFill = h('div', { class: 'game-progress-fill' });
    const progressLabel = h('span', { class: 'muted small', text: 'پیش‌نمایش محلی آمادهٔ اجراست.' });
    const noticeHost = h('div');
    const frameHost = h('div', { class: 'game-local-preview-host' });

    const wrap = h('div', { class: 'game-local-preview' },
      h('div', { class: 'game-local-preview-head' },
        h('strong', { text: 'پیش‌نمایش محلی روی همین دستگاه' }),
        statusBadge
      ),
      h('p', { class: 'muted small', text: 'این پیش‌نمایش در iframe ایزوله و بدون دسترسی به مبدأ برنامه اجرا می‌شود؛ منابع اینترنتی و اتصال‌های شبکه محدود می‌شوند و نتیجه‌ای هم به سرور فرستاده نمی‌شود. با این حال، محدودیت‌های مرورگر اجازهٔ تضمین مطلق دربارهٔ همهٔ تلاش‌های هدایت خود این کادر را نمی‌دهد.' }),
      h('div', { class: 'game-progress' },
        h('div', { class: 'game-progress-head' }, progressLabel),
        h('div', { class: 'game-progress-track' }, progressFill)
      ),
      noticeHost,
      frameHost
    );

    let objectUrl = null;
    let frame = null;
    let cleaned = false;

    function setStatus(text, tone) {
      statusBadge.textContent = text;
      statusBadge.className = 'badge badge-' + tone;
    }

    function setProgress(percent, message) {
      const safe = Math.max(0, Math.min(100, Number(percent) || 0));
      progressFill.style.width = safe + '%';
      progressLabel.textContent = message ? String(message).slice(0, 200) : 'پیشرفت: ' + U.faNum(safe) + '٪';
    }

    function onMessage(event) {
      if (!frame || !event || event.source !== frame.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.channel !== CHANNEL || data.version !== BRIDGE_VERSION) return;
      // Both tokens are required and must be this preview's own: a message with
      // a missing, empty, wrong or previous-preview value never changes status.
      if (!isOwnToken(data.nonce, nonce)) return;
      if (!isOwnToken(data.attemptId, PREVIEW_ATTEMPT_ID)) return;
      const type = String(data.type || '');
      if (BRIDGE_TYPES.indexOf(type) < 0) return;
      const payload = data.payload && typeof data.payload === 'object' ? data.payload : {};
      state.events += 1;
      if (type === 'game_ready') {
        state.ready = true;
        setStatus('بازی آماده است', 'green');
        progressLabel.textContent = 'بازی در پیش‌نمایش محلی بارگذاری شد.';
      } else if (type === 'game_started') {
        state.started = true;
        setStatus('در حال اجرا', 'green');
      } else if (type === 'game_progress') {
        setProgress(payload.percent, payload.message);
      } else if (type === 'game_score') {
        state.score = payload;
        noticeHost.textContent = '';
        noticeHost.appendChild(D.notice('امتیاز گزارش‌شده توسط بازی: ' + U.faNum(Number(payload.score) || 0) + (payload.maxScore != null ? ' از ' + U.faNum(payload.maxScore) : '') + ' — این عدد فقط نمایشی است و ثبت نمی‌شود.', 'info'));
      } else if (type === 'game_completed') {
        state.completed = true;
        setProgress(100, 'بازی کامل شد');
        setStatus('بازی کامل شد', 'green');
        noticeHost.textContent = '';
        noticeHost.appendChild(D.notice(payload.score == null
          ? 'بازی پیام پایان فرستاد (بدون امتیاز). در پیش‌نمایش هیچ نتیجه‌ای ذخیره نمی‌شود.'
          : 'بازی پیام پایان فرستاد؛ امتیاز خودگزارش‌شده: ' + U.faNum(Number(payload.score) || 0) + (payload.maxScore != null ? ' از ' + U.faNum(payload.maxScore) : '') + '. این نتیجه فقط نمایشی است و ثبت نمی‌شود.', 'info'));
      } else if (type === 'game_error') {
        noticeHost.textContent = '';
        noticeHost.appendChild(D.notice('خطای بازی در پیش‌نمایش: ' + String(payload.message || 'نامشخص').slice(0, 300), 'error'));
      }
      if (opts.onStatus) opts.onStatus(state);
    }

    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('message', onMessage);
      if (frame && frame.setAttribute) frame.setAttribute('src', 'about:blank');
      if (objectUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = null;
      }
      if (frameHost) frameHost.textContent = '';
      state.mounted = false;
    }

    const ready = (async () => {
      if (!pkg || !pkg.report || pkg.report.status === 'failed') {
        noticeHost.textContent = '';
        noticeHost.appendChild(D.notice('پیش‌نمایش ممکن نیست: بسته از بررسی ساختاری عبور نکرده است.', 'error'));
        setStatus('پیش‌نمایش ممکن نیست', 'red');
        return state;
      }
      const files = await packageFiles(pkg);
      const doc = buildPreviewDocument({
        files: files,
        entryPath: pkg.report.entryPath || 'index.html',
        nonce: nonce,
        rootPrefix: pkg.report.rootPrefix
      });
      state.notes = doc.notes;
      if (!doc.ok || !doc.html) {
        noticeHost.textContent = '';
        (doc.notes.length ? doc.notes : ['پیش‌نمایش ممکن نیست.']).forEach((note) => noticeHost.appendChild(D.notice(note, 'error')));
        setStatus('پیش‌نمایش ممکن نیست', 'red');
        return state;
      }
      if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('message', onMessage);
      objectUrl = URL.createObjectURL(new Blob([doc.html], { type: 'text/html' }));
      frame = h('iframe', {
        class: 'game-html5-frame',
        sandbox: 'allow-scripts allow-forms allow-modals allow-pointer-lock',
        title: 'پیش‌نمایش محلی ' + (pkg.name || ''),
        referrerpolicy: 'no-referrer',
        src: objectUrl
      });
      frameHost.textContent = '';
      frameHost.appendChild(frame);
      state.mounted = true;
      setStatus('در حال بارگذاری…', 'orange');
      (doc.notes || []).forEach((note) => noticeHost.appendChild(D.notice(note, 'warn')));
      if (!doc.notes.length) {
        noticeHost.textContent = '';
        noticeHost.appendChild(D.notice('بازی از بستهٔ محلی ساخته شد؛ می‌توانید بازی کنید و سپس بارگذاری را تأیید کنید.', 'info'));
      }
      if (opts.onStatus) opts.onStatus(state);
      return state;
    })().catch((error) => {
      noticeHost.textContent = '';
      noticeHost.appendChild(D.notice((error && error.message) || 'ساخت پیش‌نمایش ممکن نشد.', 'error'));
      setStatus('پیش‌نمایش ممکن نیست', 'red');
      return state;
    });

    host.appendChild(wrap);
    return { element: wrap, cleanup: cleanup, ready: ready, state: state };
  }

  CM.gameLocalPreview = {
    PREVIEW_ATTEMPT_ID: PREVIEW_ATTEMPT_ID,
    MAX_INLINE_ASSET_BYTES: MAX_INLINE_ASSET_BYTES,
    STATUS: STATUS,
    previewCsp: previewCsp,
    navigationGuard: navigationGuard,
    blockLinkClick: blockLinkClick,
    isOwnToken: isOwnToken,
    bridgeShim: bridgeShim,
    buildPreviewDocument: buildPreviewDocument,
    formatBytes: formatBytes,
    inspectFile: inspectFile,
    packageFiles: packageFiles,
    renderReport: renderReport,
    mount: mount
  };
})(typeof window !== 'undefined' ? window : globalThis);
