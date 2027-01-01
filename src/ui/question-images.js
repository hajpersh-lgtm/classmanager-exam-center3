/*
 * Xdars — the question's image field.
 *
 * The gallery that already existed could only *show* the images a CMQ package
 * brought. This is the same gallery with the controls a teacher needs: pick from
 * the device, drop a file on it, paste a screenshot, see the picture before it is
 * saved, write its alternative text, reorder it, replace it or remove it. It
 * hands back the exact `assets` array the question already stores, so the bank,
 * the exam snapshot and the student page keep one image format.
 *
 * Every file goes through `CM.questionImages` first: the real type is read from
 * its own bytes and the server's budget is checked before anything is added, so
 * a refused file says why instead of disappearing.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  /**
   * A small element builder. Every argument after `props` is a child, so a
   * caller can pass the row's parts in order instead of packing an array; a
   * falsy child is skipped and a nested array is flattened one level.
   */
  function h(tag, props) {
    const el = document.createElement(tag);
    const attrs = props || {};
    Object.keys(attrs).forEach((key) => {
      const value = attrs[key];
      if (value == null || value === false) return;
      if (key === 'text') {
        el.textContent = value;
        return;
      }
      if (key === 'class') {
        el.className = value;
        return;
      }
      if (key === 'onclick' || key === 'onchange' || key === 'oninput' || key === 'onkeydown') {
        el.addEventListener(key.slice(2), value);
        return;
      }
      if (key === 'style' && typeof value === 'object') {
        Object.keys(value).forEach((name) => {
          el.style[name] = value[name];
        });
        return;
      }
      el.setAttribute(key, value === true ? '' : value);
    });
    const children = Array.prototype.slice.call(arguments, 2);
    [].concat.apply([], children).forEach((child) => {
      if (!child) return;
      el.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return el;
  }

  function iconButton(label, text, onClick, extraClass) {
    return h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm ' + (extraClass || ''),
      'aria-label': label,
      title: label,
      onclick: onClick,
      text: text
    });
  }

  /**
   * Creates the field. `assets` is the question's current list (it is copied,
   * never mutated), and `onChange(list)` receives the new list after every
   * change so the form's own save path reads one source of truth.
   */
  function create(options) {
    const opts = options || {};
    const api = CM.questionImages;
    let assets = (Array.isArray(opts.assets) ? opts.assets : []).slice();
    const pasteTargets = (Array.isArray(opts.pasteTargets) ? opts.pasteTargets : []).filter(Boolean);
    let pendingReplace = -1;
    let busy = false;

    const list = h('ul', { class: 'qimg-list' });
    const summary = h('span', { class: 'qimg-summary tiny muted' });
    const status = h('p', { class: 'qimg-status tiny', role: 'status', 'aria-live': 'polite' });

    const fileInput = h('input', {
      type: 'file',
      accept: 'image/png,image/jpeg,image/webp,image/gif',
      multiple: true,
      class: 'qimg-file',
      'aria-label': 'انتخاب تصویر از دستگاه'
    });
    fileInput.style.display = 'none';
    fileInput.addEventListener('change', () => {
      const files = Array.prototype.slice.call(fileInput.files || []);
      fileInput.value = '';
      if (files.length) addFiles(files);
    });

    const replaceInput = h('input', {
      type: 'file',
      accept: 'image/png,image/jpeg,image/webp,image/gif',
      class: 'qimg-file',
      'aria-label': 'انتخاب تصویر جایگزین'
    });
    replaceInput.style.display = 'none';
    replaceInput.addEventListener('change', () => {
      const files = Array.prototype.slice.call(replaceInput.files || []);
      replaceInput.value = '';
      if (files.length && pendingReplace >= 0) replaceAt(pendingReplace, files[0]);
      pendingReplace = -1;
    });

    const addButton = h('button', {
      type: 'button',
      class: 'btn btn-secondary btn-sm',
      onclick: () => fileInput.click(),
      text: 'افزودن تصویر از دستگاه'
    });

    const drop = h('div', {
      class: 'qimg-drop',
      tabindex: '0',
      role: 'button',
      'aria-label': 'افزودن تصویر: فایل را اینجا رها کنید یا تصویر را بچسبانید'
    }, h('span', { class: 'qimg-drop-title', text: 'تصویر را اینجا رها کنید' }), h('span', { class: 'qimg-drop-hint tiny muted', text: 'یا از کلیپ‌بورد بچسبانید (Ctrl+V)؛ اسکرین‌شات هم پذیرفته می‌شود.' }));

    drop.addEventListener('click', (event) => {
      if (event.target === drop || event.target.className === 'qimg-drop-title') fileInput.click();
    });
    ['dragenter', 'dragover'].forEach((name) => {
      drop.addEventListener(name, (event) => {
        event.preventDefault();
        drop.classList.add('is-over');
      });
    });
    ['dragleave', 'dragend'].forEach((name) => {
      drop.addEventListener(name, () => drop.classList.remove('is-over'));
    });
    drop.addEventListener('drop', (event) => {
      event.preventDefault();
      drop.classList.remove('is-over');
      const files = event.dataTransfer && event.dataTransfer.files ? Array.prototype.slice.call(event.dataTransfer.files) : [];
      if (files.length) addFiles(files);
    });

    function imageFilesFrom(event) {
      const data = event && event.clipboardData;
      if (!data) return [];
      const items = data.items ? Array.prototype.slice.call(data.items) : [];
      const fromItems = items
        .filter((item) => item && item.kind === 'file' && String(item.type || '').indexOf('image/') === 0)
        .map((item) => item.getAsFile())
        .filter(Boolean);
      if (fromItems.length) return fromItems;
      return data.files ? Array.prototype.slice.call(data.files) : [];
    }

    function onPaste(event) {
      const files = imageFilesFrom(event);
      if (!files.length) return;
      // A pasted screenshot belongs to the question, not to the text field it
      // was pasted into.
      event.preventDefault();
      addFiles(files);
    }

    drop.addEventListener('paste', onPaste);
    pasteTargets.forEach((target) => target.addEventListener('paste', onPaste));

    function emit() {
      const view = api.summary(assets);
      summary.textContent = view.countText + ' · ' + view.sizeText;
      if (typeof opts.onChange === 'function') opts.onChange(assets.slice());
    }

    function say(message, tone) {
      status.textContent = message || '';
      status.className = 'qimg-status tiny' + (tone ? ' is-' + tone : '');
    }

    async function addFiles(files) {
      if (busy) return;
      busy = true;
      const errors = [];
      for (let i = 0; i < files.length; i += 1) {
        if (assets.length >= api.LIMITS.maxCount) {
          errors.push(api.MESSAGES.count);
          break;
        }
        try {
          const asset = await api.assetFromFile(files[i], assets);
          assets = assets.concat([asset]);
          render();
        } catch (error) {
          errors.push((error && error.message) || api.MESSAGES.unreadable);
        }
      }
      busy = false;
      if (errors.length) say(errors[0], 'error');
      else say('');
      emit();
    }

    async function replaceAt(index, file) {
      if (busy) return;
      busy = true;
      try {
        const without = assets.filter((item, i) => i !== index);
        const asset = await api.assetFromFile(file, without);
        assets = api.replace(assets, index, asset);
        render();
        say('');
        emit();
      } catch (error) {
        say((error && error.message) || api.MESSAGES.unreadable, 'error');
      } finally {
        busy = false;
      }
    }

    function render() {
      list.textContent = '';
      assets.forEach((asset, index) => {
        const altInput = h('input', {
          type: 'text',
          class: 'input qimg-alt',
          value: api.sanitizeAlt(asset.alt || ''),
          placeholder: 'توضیح تصویر برای دانش‌آموز و صفحه‌خوان',
          'aria-label': 'توضیح تصویر ' + (index + 1)
        });
        altInput.addEventListener('input', () => {
          assets = assets.map((item, i) => (i === index ? Object.assign({}, item, { alt: api.sanitizeAlt(altInput.value) }) : item));
          emit();
        });
        const thumb = h('img', {
          src: asset.dataUrl,
          alt: api.sanitizeAlt(asset.alt || 'تصویر سؤال'),
          class: 'qimg-thumb',
          loading: 'lazy',
          referrerpolicy: 'no-referrer'
        });
        const row = h('li', { class: 'qimg-item' },
          h('div', { class: 'qimg-figure' },
            thumb,
            h('span', { class: 'qimg-index tiny', text: String(index + 1) })
          ),
          h('div', { class: 'qimg-body' },
            altInput,
            h('span', { class: 'qimg-meta tiny muted', text: (asset.path || '') + ' · ' + api.formatBytes(api.bytesOfDataUrl(asset.dataUrl)) }),
            h('div', { class: 'qimg-actions' },
              iconButton('انتقال تصویر ' + (index + 1) + ' به بالا', '↑', () => {
                assets = api.move(assets, index, index - 1);
                render();
                emit();
              }, index === 0 ? 'is-disabled' : ''),
              iconButton('انتقال تصویر ' + (index + 1) + ' به پایین', '↓', () => {
                assets = api.move(assets, index, index + 1);
                render();
                emit();
              }, index === assets.length - 1 ? 'is-disabled' : ''),
              iconButton('جایگزینی تصویر ' + (index + 1), 'جایگزینی', () => {
                pendingReplace = index;
                replaceInput.click();
              }),
              iconButton('حذف تصویر ' + (index + 1), 'حذف', () => {
                assets = api.remove(assets, index);
                render();
                emit();
              }, 'qimg-remove')
            )
          )
        );
        list.appendChild(row);
      });
      const view = api.summary(assets);
      summary.textContent = view.countText + ' · ' + view.sizeText;
      addButton.disabled = view.full;
    }

    const el = h('div', { class: 'qimg' },
      h('div', { class: 'qimg-head' },
        h('span', { class: 'qimg-title', text: 'تصویرهای سؤال' }),
        summary,
        addButton
      ),
      fileInput,
      replaceInput,
      drop,
      list,
      h('p', { class: 'tiny muted qimg-limits', text: api.limitsText() }),
      status
    );

    render();
    emit();

    return {
      el: el,
      assets: () => assets.slice(),
      addFiles: addFiles,
      setAssets: (next) => {
        assets = (Array.isArray(next) ? next : []).slice();
        render();
        emit();
      },
      destroy: () => {
        drop.removeEventListener('paste', onPaste);
        pasteTargets.forEach((target) => target.removeEventListener('paste', onPaste));
      }
    };
  }

  CM.questionImageField = {
    create: create
  };
})(typeof window !== 'undefined' ? window : globalThis);
