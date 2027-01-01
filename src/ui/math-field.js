/*
 * Xdars — the shared math field.
 *
 * One widget, used by every place a teacher writes a question: a text area plus
 * the Persian math keyboard and a live preview of what the reader will see. A
 * key inserts its template where the caret is, keeps the caret inside the slot
 * the teacher has to fill, and wraps the result as `$…$` when it sits in a
 * sentence (or `$$…$$` for a block such as a matrix or a system of equations).
 * A selected piece of text becomes the template's first slot, which is how
 * `x+1` turns into a fraction, a power, a root or a subscript without retyping.
 *
 * The keyboard never takes the caret away: the field's last selection is kept
 * while the teacher presses buttons, so opening and closing the keyboard leaves
 * the active field and its caret exactly where they were.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  let panelSeq = 0;

  function button(label, options) {
    const opts = options || {};
    const el = document.createElement('button');
    el.type = 'button';
    el.className = opts.className || 'btn btn-ghost btn-sm';
    if (opts.title) el.title = opts.title;
    if (opts.label) el.setAttribute('aria-label', opts.label);
    if (opts.pressed != null) el.setAttribute('aria-pressed', opts.pressed ? 'true' : 'false');
    if (opts.role) el.setAttribute('role', opts.role);
    if (opts.selected != null) el.setAttribute('aria-selected', opts.selected ? 'true' : 'false');
    if (opts.controls) el.setAttribute('aria-controls', opts.controls);
    el.textContent = label;
    if (opts.onClick) el.addEventListener('click', opts.onClick);
    return el;
  }

  /**
   * Attaches the keyboard and the preview to one text area.
   *
   * `mode: 'latex'` is for a field that holds formula sources only (one per
   * line, no delimiters), so the keys insert raw LaTeX there.
   */
  function attach(textarea, options) {
    const opts = options || {};
    const mode = opts.mode === 'latex' ? 'latex' : 'text';
    const keys = CM.mathKeys;
    const text = CM.mathText;
    if (!textarea || !keys || !text) return null;

    panelSeq += 1;
    const panelId = 'cm-math-panel-' + panelSeq;
    let open = false;
    let display = opts.display === true;
    let category = (keys.categories[0] || {}).id;
    let lastSelection = { start: 0, end: 0 };
    let previewTimer = null;

    const wrapper = document.createElement('div');
    wrapper.className = 'math-field';

    const toggle = button('کیبورد ریاضی', {
      className: 'btn btn-secondary btn-sm math-field-toggle',
      title: 'باز و بستن کیبورد ریاضی فارسی',
      label: 'باز و بستن کیبورد ریاضی',
      controls: panelId,
      pressed: false,
      onClick: () => (open ? close() : show())
    });
    toggle.appendChild(document.createTextNode(' ⌨'));

    const hint = document.createElement('span');
    hint.className = 'math-field-hint tiny muted';
    hint.textContent = mode === 'latex'
      ? 'هر فرمول را در یک خط بنویسید؛ با کیبورد می‌توانید قالب‌ها را انتخاب کنید.'
      : 'فرمول را در هر جای متن، بین دو علامت $ بگذارید یا با کیبورد درج کنید.';

    const toolbar = document.createElement('div');
    toolbar.className = 'math-field-toolbar';
    toolbar.appendChild(toggle);
    toolbar.appendChild(hint);

    const panel = document.createElement('div');
    panel.className = 'math-keyboard';
    panel.id = panelId;
    panel.hidden = true;
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', 'کیبورد ریاضی');

    const tabs = document.createElement('div');
    tabs.className = 'math-keyboard-tabs';
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'دسته‌های نمادهای ریاضی');

    const grid = document.createElement('div');
    grid.className = 'math-keyboard-keys';
    grid.setAttribute('role', 'tabpanel');

    const footer = document.createElement('div');
    footer.className = 'math-keyboard-footer';

    const displayToggle = document.createElement('label');
    displayToggle.className = 'math-display-toggle';
    const displayBox = document.createElement('input');
    displayBox.type = 'checkbox';
    displayBox.checked = display;
    displayBox.addEventListener('change', () => {
      display = displayBox.checked;
    });
    displayToggle.appendChild(displayBox);
    displayToggle.appendChild(document.createTextNode(' فرمول مستقل (چندخطی) درج شود'));

    const closeBtn = button('بستن کیبورد', {
      className: 'btn btn-ghost btn-sm',
      label: 'بستن کیبورد ریاضی',
      onClick: () => close()
    });

    if (mode === 'latex') {
      displayToggle.hidden = true;
      displayBox.disabled = true;
    }
    footer.appendChild(displayToggle);
    footer.appendChild(closeBtn);
    panel.appendChild(tabs);
    panel.appendChild(grid);
    panel.appendChild(footer);

    const preview = document.createElement('div');
    preview.className = 'math-field-preview';
    preview.setAttribute('dir', 'rtl');
    preview.setAttribute('aria-live', 'polite');
    preview.setAttribute('aria-label', 'پیش‌نمایش فرمول');

    const previewLabel = document.createElement('span');
    previewLabel.className = 'math-field-preview-label tiny muted';
    previewLabel.textContent = 'پیش‌نمایش';
    // A row inside a list (a statement, a pair) keeps the keyboard but not its
    // own preview block, so the list stays readable.
    const withPreview = opts.preview !== false;

    wrapper.appendChild(toolbar);
    wrapper.appendChild(panel);
    if (withPreview) {
      wrapper.appendChild(previewLabel);
      wrapper.appendChild(preview);
    }

    function rememberSelection() {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      if (typeof start !== 'number' || typeof end !== 'number') return lastSelection;
      lastSelection = { start: start, end: end };
      return lastSelection;
    }

    function paintPreview() {
      if (!withPreview) return;
      preview.textContent = '';
      const value = textarea.value || '';
      if (!value.trim()) return;
      if (mode === 'latex') {
        const lines = value.split(/\r?\n/).filter((line) => line.trim());
        if (CM.math && typeof CM.math.appendFormulas === 'function') CM.math.appendFormulas(preview, lines);
        return;
      }
      text.renderInto(preview, value, { container: false });
    }

    function schedulePreview() {
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        previewTimer = null;
        paintPreview();
      }, 120);
    }

    function setValue(value, caret) {
      textarea.value = value;
      const position = Math.max(0, Math.min(value.length, Number(caret) || 0));
      lastSelection = { start: position, end: position };
      textarea.focus();
      try {
        textarea.setSelectionRange(position, position);
      } catch (error) {
        /* a field without a selection API keeps its value */
      }
      if (typeof Event === 'function') textarea.dispatchEvent(new Event('input', { bubbles: true }));
      schedulePreview();
    }

    function insertKey(entry) {
      const selection = textarea === root.document.activeElement ? rememberSelection() : lastSelection;
      const start = Math.max(0, Math.min(textarea.value.length, selection.start));
      const end = Math.max(start, Math.min(textarea.value.length, selection.end));
      const value = textarea.value || '';
      const context = mode === 'latex' ? 'latex' : text.contextAt(value, start);
      // A plain character (a digit, a comparison sign) stays a character when
      // the caret is in the prose; a template always becomes a formula.
      if (context === 'text' && entry.text) {
        setValue(value.slice(0, start) + entry.text + value.slice(end), start + entry.text.length);
        return;
      }
      const asBlock = context === 'text' && (display || entry.display === true);
      const result = text.insertFormula({
        text: value,
        start: start,
        end: end,
        template: entry.template,
        mode: context === 'latex' ? 'latex' : context === 'math' ? 'math' : 'text',
        display: asBlock
      });
      setValue(result.text, result.caret);
    }

    function paintKeys() {
      grid.textContent = '';
      const current = keys.find(category) || keys.categories[0];
      if (!current) return;
      current.keys.forEach((entry) => {
        const keyButton = button(entry.label, {
          className: 'math-key',
          title: entry.title,
          label: entry.title,
          onClick: () => insertKey(entry)
        });
        grid.appendChild(keyButton);
      });
      Array.prototype.forEach.call(tabs.children, (tab) => {
        const selected = tab.getAttribute('data-category') === current.id;
        tab.setAttribute('aria-selected', selected ? 'true' : 'false');
        tab.classList.toggle('is-active', selected);
      });
    }

    keys.categories.forEach((item) => {
      const tab = button(item.label, {
        className: 'math-keyboard-tab',
        role: 'tab',
        label: item.label,
        selected: item.id === category,
        onClick: () => {
          category = item.id;
          paintKeys();
        }
      });
      tab.setAttribute('data-category', item.id);
      tabs.appendChild(tab);
    });
    paintKeys();

    function show() {
      open = true;
      panel.hidden = false;
      toggle.setAttribute('aria-pressed', 'true');
      paintPreview();
      // The field keeps the caret it had before the keyboard was opened.
      textarea.focus();
      try {
        textarea.setSelectionRange(lastSelection.start, lastSelection.end);
      } catch (error) {
        /* ignore */
      }
    }

    function close() {
      open = false;
      panel.hidden = true;
      toggle.setAttribute('aria-pressed', 'false');
    }

    ['keyup', 'mouseup', 'select', 'input', 'focus'].forEach((name) => {
      textarea.addEventListener(name, rememberSelection);
    });
    textarea.addEventListener('blur', rememberSelection);
    textarea.addEventListener('input', schedulePreview);

    rememberSelection();
    paintPreview();

    return {
      el: wrapper,
      toggle: toggle,
      panel: panel,
      show: show,
      close: close,
      isOpen: () => open,
      insertKey: insertKey,
      preview: preview,
      refresh: paintPreview,
      setValue: setValue
    };
  }

  /**
   * The same widget for a field that holds one formula per line (the legacy
   * `formulas[]` field), so a teacher editing an older question gets the same
   * keyboard as everywhere else.
   */
  function attachLatex(textarea, options) {
    return attach(textarea, Object.assign({ mode: 'latex' }, options || {}));
  }

  CM.mathField = {
    attach: attach,
    attachLatex: attachLatex
  };
})(typeof window !== 'undefined' ? window : globalThis);
