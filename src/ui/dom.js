/*
 * DOM helpers. Every piece of dynamic content is created with createElement /
 * textContent; the application never assigns user data to innerHTML.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  function h(tag, props) {
    const el = document.createElement(tag);
    const attrs = props || {};
    Object.keys(attrs).forEach((key) => {
      const value = attrs[key];
      if (value == null || value === false) return;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
      else if (key.slice(0, 2) === 'on' && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(value));
    });
    for (let i = 2; i < arguments.length; i += 1) append(el, arguments[i]);
    return el;
  }

  function append(el, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) {
      child.forEach((c) => append(el, c));
      return;
    }
    if (child instanceof Node) {
      el.appendChild(child);
      return;
    }
    el.appendChild(document.createTextNode(String(child)));
  }

  const ICONS = {
    dashboard: '<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/>',
    exam: '<path d="M6 3h9l3 3v15H6z"/><path d="M9 11h6M9 15h6M9 7h3"/>',
    builder: '<path d="M4 6h10M4 12h7M4 18h7"/><path d="M18 11v8M14 15h8"/>',
    bank: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/><path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/>',
    assignment: '<path d="M9 4h6v3H9z"/><path d="M7 6H5v15h14V6h-2"/><path d="m8 14 2 2 4-4"/>',
    users: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><circle cx="17" cy="9" r="2.5"/><path d="M15.5 14.2c2.6.4 4.5 2.6 4.5 5.8"/>',
    school: '<path d="m3 9 9-5 9 5-9 5z"/><path d="M7 12v5c0 1.7 2.2 3 5 3s5-1.3 5-3v-5"/>',
    reports: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/>',
    backup: '<path d="M12 3v11"/><path d="m7 9 5 5 5-5"/><path d="M4 17v3h16v-3"/>',
    games: '<rect x="3" y="7" width="18" height="11" rx="4"/><path d="M8 10v4M6 12h4"/><circle cx="16" cy="11" r="1"/><circle cx="18" cy="13" r="1"/>',
    student: '<path d="m3 9 9-5 9 5-9 5z"/><path d="M7 12v4c0 1.7 2.2 3 5 3s5-1.3 5-3v-4"/><path d="M21 9v5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    more: '<circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/>',
    panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
    edit: '<path d="M4 20h4L20 8l-4-4L4 16z"/><path d="m14 6 4 4"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/><path d="M10 11v5M14 11v5"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3"/>',
    eye: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="M3 3l18 18"/><path d="M10.6 6.2A9.9 9.9 0 0 1 12 6c6.5 0 10 6 10 6a17.7 17.7 0 0 1-3.1 3.7"/><path d="M6.3 8.1A17.4 17.4 0 0 0 2 12s3.5 6 10 6a9.7 9.7 0 0 0 4.2-.9"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.8 8.5 6 8.5-6"/>',
    publish: '<path d="M12 20V8"/><path d="m7 12 5-5 5 5"/><path d="M4 4h16"/>',
    archive: '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v12h14V8"/><path d="M10 12h4"/>',
    play: '<path d="m8 5 11 7-11 7z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/>',
    check: '<path d="m4 12 5 5L20 6"/>',
    x: '<path d="m5 5 14 14M19 5 5 19"/>',
    up: '<path d="m6 14 6-6 6 6"/>',
    down: '<path d="m6 10 6 6 6-6"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m16 16 5 5"/>',
    download: '<path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M4 20h16"/>',
    poster: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 15l4-4 3 3 3-4 5 6"/><circle cx="8.5" cy="8.5" r="1.5"/>',
    share: '<circle cx="18" cy="5" r="2.6"/><circle cx="6" cy="12" r="2.6"/><circle cx="18" cy="19" r="2.6"/><path d="m8.4 10.7 7.2-4.2M8.4 13.3l7.2 4.2"/>',
    upload: '<path d="M12 20V9"/><path d="m7 14 5-5 5 5"/><path d="M4 4h16"/>',
    logout: '<path d="M10 4H5v16h5"/><path d="M14 8l4 4-4 4"/><path d="M8 12h10"/>',
    lock: '<rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>',
    warning: '<path d="M12 3 2 20h20z"/><path d="M12 9v5M12 17h.01"/>',
    refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v5h-5"/>',
    star: '<path d="m12 3 2.7 5.5 6 .9-4.4 4.2 1 6-5.3-2.8-5.3 2.8 1-6L3.3 9.4l6-.9z"/>',
    filter: '<path d="M3 5h18l-7 8v6l-4 2v-8z"/>',
    chart: '<path d="M4 19V9M10 19V5M16 19v-6M22 19H2"/>',
    arrowRight: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
    arrowLeft: '<path d="M19 12H5"/><path d="m11 18-6-6 6-6"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    shield: '<path d="M12 3 5 6v6c0 4.4 3 7.6 7 9 4-1.4 7-4.6 7-9V6z"/><path d="m9 12 2 2 4-4"/>',
    bell: '<path d="M6 9a6 6 0 1 1 12 0c0 5 2 6 2 6H4s2-1 2-6z"/><path d="M10 19a2 2 0 0 0 4 0"/>',
    support: '<path d="M4 13a8 8 0 0 1 16 0"/><rect x="2" y="13" width="4" height="6" rx="2"/><rect x="18" y="13" width="4" height="6" rx="2"/><path d="M20 19a3 3 0 0 1-3 3h-3"/>'
  };

  function icon(name, size) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size || 18));
    svg.setAttribute('height', String(size || 18));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('ico-svg');
    const markup = ICONS[name] || ICONS.info;
    // Static, developer-authored SVG markup only — never user data.
    const template = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    const parser = new DOMParser();
    const parsed = parser.parseFromString('<svg xmlns="http://www.w3.org/2000/svg">' + markup + '</svg>', 'image/svg+xml');
    Array.from(parsed.documentElement.childNodes).forEach((node) => {
      template.appendChild(document.importNode(node, true));
    });
    svg.appendChild(template);
    return svg;
  }

  let toastHost = null;
  function toast(message, tone) {
    if (!toastHost) {
      toastHost = h('div', { class: 'toast-host', role: 'status', 'aria-live': 'polite' });
      document.body.appendChild(toastHost);
    }
    const item = h('div', { class: 'toast' + (tone ? ' toast-' + tone : '') }, icon(tone === 'error' ? 'warning' : 'check', 16), h('span', { text: message }));
    toastHost.appendChild(item);
    setTimeout(() => item.classList.add('toast-in'), 10);
    setTimeout(() => {
      item.classList.remove('toast-in');
      setTimeout(() => item.remove(), 250);
    }, 3600);
  }

  let modalCounter = 0;
  let openModals = 0;
  function modal(options) {
    const opts = options || {};
    const id = 'modal-' + (modalCounter += 1);
    const previousFocus = document.activeElement;
    const titleId = id + '-title';
    const body = h('div', { class: 'modal-body' });
    const footer = h('div', { class: 'modal-foot' });
    const closeBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'بستن' }, icon('x', 18));
    const panel = h('div', {
      class: 'modal-panel' + (opts.wide ? ' modal-wide' : '') + (opts.sheet ? ' modal-sheet' : ''),
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': titleId
    },
      h('div', { class: 'modal-head' },
        h('div', null, h('h2', { id: titleId, text: opts.title || '' }), opts.subtitle ? h('p', { class: 'modal-sub', text: opts.subtitle }) : null),
        closeBtn
      ),
      body,
      opts.footer === false ? null : footer
    );
    const overlay = h('div', { class: 'modal-overlay', id: id }, panel);
    openModals += 1;
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      openModals = Math.max(0, openModals - 1);
      document.removeEventListener('keydown', onKey);
      overlay.classList.remove('open');
      setTimeout(() => overlay.remove(), 180);
      if (previousFocus && previousFocus.focus) previousFocus.focus();
      if (opts.onClose) opts.onClose();
      document.dispatchEvent(new CustomEvent('cm:modal-closed'));
    }
    function onKey(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
      if (event.key === 'Tab') {
        const focusables = panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    }
    closeBtn.addEventListener('click', close);
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    requestAnimationFrame(() => {
      overlay.classList.add('open');
      const focusable = panel.querySelector('input:not([type=hidden]), select, textarea, button.btn, button');
      if (focusable) focusable.focus();
    });
    if (opts.body) append(body, opts.body);
    if (opts.footer) append(footer, opts.footer);
    return { overlay: overlay, body: body, footer: footer, close: close, panel: panel };
  }

  function confirmDialog(options) {
    const opts = options || {};
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const m = modal({
        title: opts.title || 'تأیید عملیات',
        subtitle: opts.subtitle || '',
        onClose: () => done(false),
        footer: [
          h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => { done(false); m.close(); } }, opts.cancelText || 'انصراف'),
          h('button', {
            class: 'btn ' + (opts.danger ? 'btn-danger' : 'btn-primary'),
            type: 'button',
            onclick: () => { done(true); m.close(); }
          }, opts.confirmText || 'تأیید')
        ]
      });
      append(m.body, [
        h('p', { class: 'modal-message', text: opts.message || '' }),
        opts.detail ? h('div', { class: 'notice notice-warn', text: opts.detail }) : null
      ]);
    });
  }

  function field(label, control, hint, tip) {
    const labelNode = tip
      ? h('span', { class: 'field-label-row' },
          h('span', { class: 'field-label', text: label }),
          infoTip(tip)
        )
      : h('span', { class: 'field-label', text: label });
    return h('label', { class: 'field' },
      labelNode,
      control,
      hint && !tip ? h('span', { class: 'field-hint', text: hint }) : null
    );
  }

  /**
   * A small help icon that keeps a long explanation off the page until it is
   * asked for. It opens on click/tap and closes on a second click, a click
   * outside it, or Escape — the same on a mouse and on a touch screen.
   */
  function infoTip(text, options) {
    const opts = options || {};
    const label = opts.label || 'راهنما';
    const pop = h('span', { class: 'info-tip-pop', role: 'tooltip', text: text });
    const btn = h('button', {
      type: 'button',
      class: 'info-tip-btn',
      'aria-label': label,
      'aria-expanded': 'false',
      title: label
    }, icon('info', 14));
    const wrap = h('span', { class: 'info-tip' }, btn, pop);
    const setOpen = (open) => {
      wrap.classList.toggle('is-open', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    btn.addEventListener('click', (event) => {
      // Inside a <label> a click would also toggle the control it belongs to.
      event.preventDefault();
      event.stopPropagation();
      setOpen(!wrap.classList.contains('is-open'));
    });
    pop.addEventListener('click', (event) => event.stopPropagation());
    wrap._closeInfoTip = () => setOpen(false);
    return wrap;
  }

  function closeInfoTips() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    document.querySelectorAll('.info-tip.is-open').forEach((node) => {
      if (node._closeInfoTip) node._closeInfoTip();
    });
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('click', closeInfoTips);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeInfoTips();
    });
  }

  function input(props) {
    return h('input', Object.assign({ type: 'text', class: 'input' }, props || {}));
  }

  /**
   * Wraps a password input with a press-and-hold reveal control. The value is
   * only visible while the button is held (pointer or Space/Enter), so a
   * password is never left on screen by accident.
   */
  function passwordToggle(inputEl) {
    const toggle = h('button', {
      type: 'button',
      class: 'pw-toggle',
      'aria-label': 'نمایش موقت رمز عبور',
      title: 'برای دیدن رمز، نگه دارید'
    }, h('span', { text: 'نمایش' }));
    const show = () => {
      inputEl.type = 'text';
      toggle.classList.add('active');
    };
    const hide = () => {
      inputEl.type = 'password';
      toggle.classList.remove('active');
    };
    toggle.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      show();
    });
    ['pointerup', 'pointerleave', 'pointercancel', 'blur'].forEach((name) => toggle.addEventListener(name, hide));
    toggle.addEventListener('keydown', (event) => {
      if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        show();
      }
    });
    toggle.addEventListener('keyup', hide);
    return h('div', { class: 'pw-wrap' }, inputEl, toggle);
  }

  function textarea(props) {
    const attrs = Object.assign({ class: 'input', rows: 3 }, props || {});
    const value = attrs.value == null ? '' : String(attrs.value);
    // A textarea ignores the `value` attribute; the property is what renders.
    delete attrs.value;
    const el = h('textarea', attrs);
    el.value = value;
    return el;
  }

  function select(options, value, props) {
    const el = h('select', Object.assign({ class: 'input' }, props || {}));
    (options || []).forEach((opt) => {
      const option = document.createElement('option');
      option.value = String(opt.value);
      option.textContent = opt.label;
      if (String(opt.value) === String(value)) option.selected = true;
      el.appendChild(option);
    });
    return el;
  }

  function badge(text, tone) {
    return h('span', { class: 'badge' + (tone ? ' badge-' + tone : ''), text: text });
  }

  function pageHead(title, subtitle, actions) {
    return h('div', { class: 'page-head' },
      h('div', null, h('h1', { text: title }), subtitle ? h('p', { text: subtitle }) : null),
      actions ? h('div', { class: 'page-actions' }, actions) : null
    );
  }

  function statCard(label, value, hint, iconName, tone) {
    return h('div', { class: 'stat-card' + (tone ? ' tone-' + tone : '') },
      h('div', { class: 'stat-icon' }, icon(iconName || 'chart', 20)),
      h('div', { class: 'stat-body' },
        h('span', { class: 'stat-label', text: label }),
        h('strong', { class: 'stat-value', text: value }),
        hint ? h('span', { class: 'stat-hint', text: hint }) : null
      )
    );
  }

  function emptyState(title, text, action) {
    return h('div', { class: 'empty-state' },
      h('div', { class: 'empty-icon' }, icon('info', 22)),
      h('strong', { text: title }),
      text ? h('p', { text: text }) : null,
      action || null
    );
  }

  function dataTable(headers, rows, options) {
    const opts = options || {};
    // Column form: dataTable({ columns: [{ title, render }], rows }). Used by the
    // server-backed screens, where each cell is rendered from the row object.
    if (headers && !Array.isArray(headers) && typeof headers === 'object' && Array.isArray(headers.columns)) {
      const spec = headers;
      const columns = spec.columns;
      const data = Array.isArray(spec.rows) ? spec.rows : [];
      return dataTable(
        columns.map((column) => ({ label: column.title })),
        data.map((row, index) =>
          columns.map((column) => (typeof column.render === 'function' ? column.render(row, index) : row[column.key]))
        ),
        spec
      );
    }
    const table = h('table', { class: 'data-table' + (opts.compact ? ' compact' : '') });
    const thead = h('thead');
    const tr = h('tr');
    headers.forEach((header) => {
      const th = document.createElement('th');
      if (header && typeof header === 'object') {
        th.textContent = header.label;
        if (header.align) th.style.textAlign = header.align;
      } else th.textContent = header;
      tr.appendChild(th);
    });
    thead.appendChild(tr);
    const tbody = h('tbody');
    if (!rows.length) {
      const row = h('tr');
      const td = h('td', { colspan: headers.length });
      append(td, opts.empty || emptyState('موردی برای نمایش نیست', ''));
      row.appendChild(td);
      tbody.appendChild(row);
    } else {
      rows.forEach((cells) => {
        const row = document.createElement('tr');
        cells.forEach((cell) => {
          const td = document.createElement('td');
          append(td, cell);
          row.appendChild(td);
        });
        tbody.appendChild(row);
      });
    }
    table.appendChild(thead);
    table.appendChild(tbody);
    return h('div', { class: 'table-wrap' }, table);
  }

  function button(label, options) {
    const opts = options || {};
    const el = h('button', {
      class: 'btn ' + (opts.variant ? 'btn-' + opts.variant : 'btn-primary') + (opts.small ? ' btn-sm' : ''),
      type: opts.type || 'button',
      onclick: opts.onclick,
      disabled: opts.disabled,
      title: opts.title
    }, opts.icon ? icon(opts.icon, opts.small ? 15 : 17) : null, label ? h('span', { text: label }) : null);
    return el;
  }

  /**
   * Page navigation for server-side pagination. Only the current page is in the
   * DOM, so the control reports the real page count instead of slicing rows.
   */
  /**
   * Page navigation for server-side pagination. Only the current page is in the
   * DOM, so the control reports the real page count instead of slicing rows.
   */
  function pager(options) {
    const opts = options || {};
    const page = Math.max(1, Number(opts.page) || 1);
    const totalPages = Math.max(1, Number(opts.totalPages) || 1);
    const faNum = CM.util && CM.util.faNum ? CM.util.faNum : (value) => String(value);
    const prev = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        disabled: page <= 1,
        onclick: () => opts.onChange && opts.onChange(page - 1)
      },
      icon('arrowRight', 15),
      h('span', { text: 'قبلی' })
    );
    const next = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        disabled: page >= totalPages,
        onclick: () => opts.onChange && opts.onChange(page + 1)
      },
      h('span', { text: 'بعدی' }),
      icon('arrowLeft', 15)
    );
    return h(
      'div',
      { class: 'pager' },
      prev,
      h('span', { class: 'pager-label', text: 'صفحه ' + faNum(page) + ' از ' + faNum(totalPages) }),
      next
    );
  }

  function iconButton(name, label, onclick, extraClass) {
    return h('button', {
      class: 'icon-btn ' + (extraClass || ''),
      type: 'button',
      'aria-label': label,
      title: label,
      onclick: onclick
    }, icon(name, 17));
  }

  function setBusy(el, busy) {
    if (!el) return;
    el.disabled = !!busy;
    el.classList.toggle('is-busy', !!busy);
    el.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: (mime || 'application/json') + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function readFileText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('خواندن فایل ممکن نشد.'));
      reader.readAsText(file);
    });
  }

  function readFileBuffer(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result || new ArrayBuffer(0)));
      reader.onerror = () => reject(new Error('خواندن فایل ممکن نشد.'));
      reader.readAsArrayBuffer(file);
    });
  }

  /**
   * Renders images that arrived inside a CMQ package. Only embedded data URLs
   * are shown; a package path is never fetched from the network.
   */
  function assetGallery(assets, options) {
    const opts = options || {};
    const list = (Array.isArray(assets) ? assets : []).filter((asset) => asset && asset.dataUrl);
    if (!list.length) return null;
    const wrap = h('div', { class: 'asset-gallery' });
    list.forEach((asset, index) => {
      wrap.appendChild(h('figure', { class: 'asset-figure' },
        h('img', {
          src: asset.dataUrl,
          // The teacher's own alternative text wins; a picture without one still
          // says which question it belongs to, so it is never unlabelled.
          alt: (asset.alt && String(asset.alt).trim()) || (opts.alt || 'تصویر سؤال') + ' ' + (index + 1),
          loading: 'lazy',
          referrerpolicy: 'no-referrer'
        }),
        asset.path ? h('figcaption', { text: String(asset.path).split('/').pop() }) : null
      ));
    });
    return wrap;
  }

  /** The official Xdars horizontal logo, scaled by height only (never stretched). */
  function logo(className, height) {
    const px = height || 36;
    return h('img', {
      class: className || 'brand-logo',
      src: (CM.brand && CM.brand.logo) || '',
      alt: 'Xdars',
      style: { height: px + 'px' },
      decoding: 'async'
    });
  }

  /** The official Xdars app icon, for compact icon-only placements. */
  function mark(className, size) {
    const px = size || 40;
    return h('img', {
      class: className || 'brand-icon',
      src: (CM.brand && CM.brand.icon) || '',
      alt: 'Xdars',
      width: px,
      height: px,
      decoding: 'async'
    });
  }

  function notice(text, tone) {
    return h('div', { class: 'notice' + (tone ? ' notice-' + tone : '') },
      icon(tone === 'warn' ? 'warning' : tone === 'error' ? 'x' : tone === 'ok' ? 'check' : 'info', 17),
      h('div', { text: text })
    );
  }

  /**
   * Typeset formula block for a question, or null when it has none — so a
   * question written before formulas existed renders exactly as it did.
   */
  function formulas(question) {
    if (!CM.math || typeof CM.math.appendFormulas !== 'function') return null;
    const host = h('div');
    return CM.math.appendFormulas(host, question && question.formulas) ? host : null;
  }

  /**
   * A piece of question text with every formula in it typeset where it stands.
   *
   * One helper for every surface — the bank, the exam preview, the student's
   * page, the review card — so the same sentence reads the same everywhere and
   * no screen has to know the delimiters. `props.tag` picks the element (`span`
   * inside an option button, `div` for a question), and the plain text is never
   * turned into markup.
   */
  function mathText(text, props) {
    const attrs = Object.assign({ class: 'math-text', dir: 'rtl' }, props || {});
    const tag = attrs.tag || 'div';
    delete attrs.tag;
    const node = h(tag, attrs);
    if (CM.mathText && typeof CM.mathText.renderInto === 'function') {
      CM.mathText.renderInto(node, text, { container: false });
    } else {
      node.textContent = String(text == null ? '' : text);
    }
    return node;
  }

  CM.dom = {
    h: h,
    append: append,
    icon: icon,
    toast: toast,
    modal: modal,
    confirmDialog: confirmDialog,
    hasOpenModal: function () {
      return openModals > 0;
    },
    field: field,
    infoTip: infoTip,
    input: input,
    passwordToggle: passwordToggle,
    textarea: textarea,
    select: select,
    badge: badge,
    pageHead: pageHead,
    statCard: statCard,
    emptyState: emptyState,
    dataTable: dataTable,
    button: button,
    iconButton: iconButton,
    pager: pager,
    setBusy: setBusy,
    downloadFile: downloadFile,
    readFileText: readFileText,
    readFileBuffer: readFileBuffer,
    assetGallery: assetGallery,
    logo: logo,
    mark: mark,
    notice: notice,
    formulas: formulas,
    mathText: mathText
  };
})(typeof window !== 'undefined' ? window : globalThis);
