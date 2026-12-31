'use strict';
/*
 * A tiny DOM stand-in for the plain-script UI modules.
 *
 * The repository ships no DOM test dependency (see tests/local-preview-guard.js),
 * so the screens are exercised against a node factory that keeps only what the
 * modules actually use: text, attributes, classes, listeners, `value` and a
 * modal that can be opened and closed. It is deliberately not a browser: a test
 * that needs real layout or a real iframe belongs in the preview tools.
 */
function createFakeDom() {
  let counter = 0;

  function createNode(tag, props) {
    const attrs = {};
    const listeners = {};
    const node = {
      tagName: String(tag || 'div').toUpperCase(),
      key: 'node-' + (counter += 1),
      children: [],
      attrs: attrs,
      style: {},
      dataset: {},
      parentNode: null,
      className: (props && props.class) || '',
      disabled: false,
      value: props && props.value != null ? String(props.value) : '',
      _text: props && props.text != null ? String(props.text) : '',
      appendChild(child) {
        if (!child) return child;
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        this.children = this.children.filter((entry) => entry !== child);
        return child;
      },
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      },
      setAttribute(name, value) {
        attrs[name] = String(value);
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
      },
      removeAttribute(name) {
        delete attrs[name];
      },
      addEventListener(type, handler) {
        listeners[type] = (listeners[type] || []).concat(handler);
      },
      removeEventListener(type, handler) {
        listeners[type] = (listeners[type] || []).filter((entry) => entry !== handler);
      },
      dispatch(type, event) {
        (listeners[type] || []).slice().forEach((handler) => handler(Object.assign({ target: node, preventDefault() {}, stopPropagation() {} }, event || {})));
      },
      listenerCount(type) {
        return (listeners[type] || []).length;
      },
      focus() {},
      select() {},
      click() {
        this.dispatch('click');
      },
      querySelectorAll() {
        return [];
      },
      contains() {
        return false;
      },
      get textContent() {
        return this._text + this.children.map((child) => child.textContent).join('');
      },
      set textContent(value) {
        this.children = [];
        this._text = String(value);
      }
    };
    return node;
  }

  function append(el, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) {
      child.forEach((entry) => append(el, entry));
      return;
    }
    if (child && child.tagName) {
      el.appendChild(child);
      return;
    }
    el.appendChild(createNode('#text', { text: String(child) }));
  }

  function h(tag, props) {
    const el = createNode(tag, props || {});
    const attrs = props || {};
    Object.keys(attrs).forEach((key) => {
      const value = attrs[key];
      if (value == null || value === false) return;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
      else if (key.slice(0, 2) === 'on' && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else el.setAttribute(key, String(value));
    });
    for (let i = 2; i < arguments.length; i += 1) append(el, arguments[i]);
    return el;
  }

  const toasts = [];
  const modals = [];

  function button(label, options) {
    const opts = options || {};
    const el = h('button', {
      class: 'btn ' + (opts.variant ? 'btn-' + opts.variant : 'btn-primary') + (opts.small ? ' btn-sm' : ''),
      type: 'button',
      disabled: opts.disabled
    });
    if (opts.onclick) el.addEventListener('click', opts.onclick);
    if (label) el.appendChild(createNode('span', { text: label }));
    return el;
  }

  const dom = {
    h: h,
    append: append,
    create: createNode,
    button: button,
    icon: (name) => createNode('svg', { class: 'ico-' + (name || 'info') }),
    toast: (message, tone) => {
      toasts.push({ message: message, tone: tone });
    },
    toasts: toasts,
    modals: modals,
    modal(options) {
      const opts = options || {};
      const body = h('div', { class: 'modal-body' });
      const footer = h('div', { class: 'modal-foot' });
      const panel = h('div', { class: 'modal-panel' });
      const record = {
        title: opts.title || '',
        subtitle: opts.subtitle || '',
        body: body,
        footer: footer,
        panel: panel,
        closed: false,
        close() {
          if (record.closed) return;
          record.closed = true;
          if (opts.onClose) opts.onClose();
        }
      };
      if (opts.body) append(body, opts.body);
      if (opts.footer) append(footer, opts.footer);
      modals.push(record);
      return record;
    },
    confirmDialog: async () => true,
    hasOpenModal: () => modals.some((entry) => !entry.closed),
    field(label, control, hint) {
      return h('label', { class: 'field' }, h('span', { class: 'field-label', text: label }), control, hint ? h('span', { class: 'field-hint', text: hint }) : null);
    },
    infoTip: (text) => h('span', { class: 'info-tip', text: text }),
    input(props) {
      return h('input', Object.assign({ type: 'text', class: 'input' }, props || {}));
    },
    passwordToggle: (el) => el,
    textarea(props) {
      const attrs = Object.assign({ class: 'input', rows: 3 }, props || {});
      const value = attrs.value == null ? '' : String(attrs.value);
      delete attrs.value;
      const el = h('textarea', attrs);
      el.value = value;
      return el;
    },
    select(options, value, props) {
      const el = h('select', Object.assign({ class: 'input' }, props || {}));
      (options || []).forEach((opt) => {
        const option = createNode('option', { text: opt.label });
        option.value = String(opt.value);
        el.appendChild(option);
      });
      el.value = value == null ? '' : String(value);
      return el;
    },
    badge: (text, tone) => h('span', { class: 'badge' + (tone ? ' badge-' + tone : ''), text: text }),
    notice: (text, tone) => h('div', { class: 'notice' + (tone ? ' notice-' + tone : ''), text: text }),
    pageHead: (title) => h('div', { class: 'page-head', text: title }),
    statCard: () => h('div'),
    emptyState: (title) => h('div', { class: 'empty-state', text: title }),
    dataTable: () => h('div'),
    iconButton: (name, label, onclick) => {
      const el = h('button', { class: 'icon-btn', 'aria-label': label });
      if (onclick) el.addEventListener('click', onclick);
      return el;
    },
    pager: () => h('div'),
    setBusy(el, busy) {
      if (el) el.disabled = !!busy;
    },
    downloadFile() {},
    readFileText: async () => '',
    readFileBuffer: async (file) => (file && file.bytes) || new Uint8Array(0),
    assetGallery: () => null,
    logo: () => h('img'),
    mark: () => h('img'),
    formulas: () => null
  };

  /** Every descendant of `root` matching `predicate`, in document order. */
  function findAll(root, predicate) {
    const out = [];
    (function walk(node) {
      if (!node) return;
      if (predicate(node)) out.push(node);
      (node.children || []).forEach(walk);
    })(root);
    return out;
  }

  function byClass(root, className) {
    return findAll(root, (node) => String(node.className || '').split(/\s+/).indexOf(className) >= 0);
  }

  function byTag(root, tag) {
    return findAll(root, (node) => node.tagName === String(tag).toUpperCase());
  }

  function textOf(root) {
    return root ? root.textContent : '';
  }

  return {
    dom: dom,
    h: h,
    append: append,
    createNode: createNode,
    findAll: findAll,
    byClass: byClass,
    byTag: byTag,
    textOf: textOf,
    toasts: toasts,
    modals: modals
  };
}

module.exports = { createFakeDom };
