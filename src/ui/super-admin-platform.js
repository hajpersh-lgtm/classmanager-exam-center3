/*
 * Server mode — super admin: feature flags and platform settings.
 *
 * The panel only edits values. The backend owns the defaults, validates every
 * write against its registry and enforces each flag/setting where the protected
 * operation lives — a browser toggle that never reached the server changes
 * nothing.
 *
 * A sensitive change (registration policy, maintenance mode, AI availability,
 * every flag) asks for the current password and a reason. The server re-checks
 * both and writes an audit row.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const REAUTH_SCOPE = 'platform.settings';
  const VALUE_LABELS = {
    approval: 'در انتظار تأیید مدیر',
    open: 'فعال‌سازی خودکار',
    closed: 'بسته'
  };

  function ctx() {
    return CM.serverCtx;
  }

  function state() {
    return ctx().state;
  }

  function client() {
    return state().client;
  }

  function fa(value) {
    return U.faNum(Number(value) || 0);
  }

  function secureAction(options) {
    return new Promise((resolve) => {
      const reason = D.textarea({ placeholder: 'دلیل این تغییر (در گزارش حسابرسی ثبت می‌شود)' });
      const password = D.input({ type: 'password', autocomplete: 'current-password' });
      const errorHost = h('div');
      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }
      const confirm = D.button(options.confirmText || 'ثبت', {
        variant: options.variant || 'primary'
      });
      confirm.addEventListener('click', ctx().withBusy(confirm, async () => {
            errorHost.textContent = '';
            const note = reason.value.trim();
            if (note.length < 3) {
              errorHost.appendChild(ctx().errorBox('دلیل این عملیات را بنویسید (حداقل ۳ نویسه).'));
              return;
            }
            if (!password.value) {
              errorHost.appendChild(ctx().errorBox('گذرواژهٔ فعلی مدیر کل را وارد کنید.'));
              return;
            }
            try {
              const grant = await client().post('/admin/reauth', { password: password.value, scope: REAUTH_SCOPE });
              const payload = typeof options.body === 'function' ? options.body() : options.body || {};
              const result = await client().put(options.path, { ...payload, reason: note }, {
                headers: { 'x-admin-reauth': grant && grant.token }
              });
              finish(result);
              m.close();
              D.toast(options.successMessage || 'تغییر ثبت شد.', 'success');
            } catch (error) {
              errorHost.appendChild(ctx().errorBox((error && error.message) || 'عملیات انجام نشد.'));
            }
          }));
      const m = D.modal({
        title: options.title || 'تأیید تغییر حساس',
        subtitle: 'این تغییر در سرور اعمال و در گزارش حسابرسی ثبت می‌شود.',
        onClose: () => finish(null),
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), confirm]
      });
      D.append(m.body, [
        options.message ? h('div', { class: 'notice notice-warn' }, h('span', { text: options.message })) : null,
        D.field('دلیل (الزامی)', reason),
        D.field('گذرواژهٔ فعلی مدیر کل', password),
        errorHost
      ]);
    });
  }

  // ------------------------------------------------------------------- flags

  function renderFlags(host) {
    const listHost = h('div');

    async function draw() {
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری قابلیت‌ها…' }));
      const result = await client().get('/admin/feature-flags');
      listHost.textContent = '';
      (result.items || []).forEach((flag) => {
        listHost.appendChild(
          h('div', { class: 'card' },
            h('div', { class: 'card-head' },
              h('div', null,
                h('h3', { text: flag.label }),
                h('span', { class: 'small muted', dir: 'ltr', text: flag.key })),
              D.badge(flag.enabled ? 'فعال' : 'غیرفعال', flag.enabled ? 'green' : 'red'),
              D.button(flag.enabled ? 'غیرفعال‌سازی' : 'فعال‌سازی', {
                variant: flag.enabled ? 'danger' : 'primary',
                small: true,
                icon: flag.enabled ? 'x' : 'check',
                onclick: () => toggle(flag)
              })
            ),
            h('p', { class: 'muted', style: { padding: '0 16px 8px' }, text: flag.description }),
            h('div', { class: 'small muted', style: { padding: '0 16px 16px' } },
              h('span', { text: flag.source === 'override' ? 'مقدار سفارشی ثبت‌شده' : 'مقدار پیش‌فرض کد' }),
              flag.updatedAt ? h('span', { text: ' · آخرین تغییر: ' + U.formatDateTime(flag.updatedAt) }) : null)
          )
        );
      });
    }

    async function toggle(flag) {
      const result = await secureAction({
        title: (flag.enabled ? 'غیرفعال‌سازی ' : 'فعال‌سازی ') + flag.label,
        message: flag.enabled
          ? 'با غیرفعال‌شدن، عملیات محافظت‌شده در سرور رد می‌شود؛ حتی اگر رابط کاربری دکمه را نشان دهد.'
          : 'این قابلیت بلافاصله برای همهٔ درخواست‌های بعدی فعال می‌شود.',
        path: '/admin/feature-flags/' + encodeURIComponent(flag.key),
        body: { enabled: !flag.enabled },
        confirmText: flag.enabled ? 'غیرفعال کن' : 'فعال کن',
        variant: flag.enabled ? 'danger' : 'primary',
        successMessage: 'وضعیت قابلیت به‌روزرسانی شد.'
      });
      if (result) draw();
    }

    ctx().setView(host, [
      h('div', { class: 'notice' },
        h('span', { text: 'پرچم‌ها در سرور اعمال می‌شوند: خاموش‌بودن یک قابلیت، درخواست محافظت‌شده را واقعاً رد می‌کند.' })),
      listHost
    ]);
    draw().catch((error) => {
      listHost.textContent = '';
      listHost.appendChild(ctx().errorBox((error && error.message) || 'بارگذاری قابلیت‌ها ممکن نشد.'));
    });
  }

  // ---------------------------------------------------------------- settings

  function controlFor(item) {
    if (item.type === 'boolean') {
      return D.select(
        [{ value: 'true', label: 'فعال' }, { value: 'false', label: 'غیرفعال' }],
        item.value === true ? 'true' : 'false'
      );
    }
    if (item.type === 'enum') {
      return D.select(
        (item.values || []).map((value) => ({ value, label: VALUE_LABELS[value] || value })),
        String(item.value)
      );
    }
    return D.input({ type: 'number', dir: 'ltr', value: String(item.value), min: item.min, max: item.max });
  }

  function valueOf(item, control) {
    if (item.type === 'boolean') return control.value === 'true';
    if (item.type === 'int') return Number(control.value);
    return control.value;
  }

  function renderSettings(host) {
    const listHost = h('div');

    async function draw() {
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری تنظیمات…' }));
      const result = await client().get('/admin/platform-settings');
      listHost.textContent = '';
      (result.items || []).forEach((item) => {
        const control = controlFor(item);
        const save = D.button('ذخیره', {
          variant: 'secondary',
          small: true,
          icon: 'check',
          onclick: () => saveItem(item, control)
        });
        const hintParts = [];
        if (item.type === 'int') {
          hintParts.push('بازهٔ مجاز: ' + fa(item.min) + ' تا ' + fa(item.max));
          if (item.unit === 'byte') hintParts.push('(' + (Number(item.value) / 1048576).toFixed(1) + ' مگابایت)');
        }
        if (item.sensitive) hintParts.push('تغییر حساس؛ نیازمند گذرواژه و دلیل');
        listHost.appendChild(
          h('div', { class: 'card' },
            h('div', { class: 'card-head' },
              h('div', null,
                h('h3', { text: item.label }),
                h('span', { class: 'small muted', dir: 'ltr', text: item.key })),
              D.badge(item.source === 'override' ? 'سفارشی' : 'پیش‌فرض', item.source === 'override' ? 'violet' : 'gray')
            ),
            h('p', { class: 'muted', style: { padding: '0 16px 8px' }, text: item.description }),
            h('div', { style: { padding: '0 16px 16px', display: 'grid', gap: '10px' } },
              h('div', { class: 'inline', style: { maxWidth: '320px' } }, control),
              hintParts.length ? h('span', { class: 'small muted', text: hintParts.join(' · ') }) : null,
              h('div', { class: 'inline' }, save,
                item.updatedAt ? h('span', { class: 'small muted', text: 'آخرین تغییر: ' + U.formatDateTime(item.updatedAt) }) : null))
          )
        );
      });
    }

    async function saveItem(item, control) {
      const value = valueOf(item, control);
      if (item.type === 'int' && (!Number.isInteger(value) || value < item.min || value > item.max)) {
        D.toast('مقدار باید یک عدد صحیح در بازهٔ مجاز باشد.', 'error');
        return;
      }
      if (item.sensitive) {
        const result = await secureAction({
          title: 'تغییر ' + item.label,
          message: 'این تنظیم بر رفتار سراسری سامانه اثر می‌گذارد و نیازمند تأیید دوبارهٔ هویت است.',
          path: '/admin/platform-settings/' + encodeURIComponent(item.key),
          body: { value },
          successMessage: 'تنظیم به‌روزرسانی شد.'
        });
        if (result) draw();
        return;
      }
      try {
        await client().put('/admin/platform-settings/' + encodeURIComponent(item.key), { value });
        D.toast('تنظیم به‌روزرسانی شد.', 'success');
        draw();
      } catch (error) {
        D.toast((error && error.message) || 'ذخیرهٔ تنظیم انجام نشد.', 'error');
      }
    }

    ctx().setView(host, [
      h('div', { class: 'notice' },
        h('span', { text: 'تنظیمات در سرور اعمال می‌شوند. تغییرات حساس با تأیید گذرواژه و ثبت در گزارش حسابرسی انجام می‌شود.' })),
      listHost
    ]);
    draw().catch((error) => {
      listHost.textContent = '';
      listHost.appendChild(ctx().errorBox((error && error.message) || 'بارگذاری تنظیمات ممکن نشد.'));
    });
  }

  // ------------------------------------------------------------------- page

  async function render(body, options) {
    const host = h('div');
    const flagsButton = D.button('پرچم‌های قابلیت', { variant: 'secondary', icon: 'shield', onclick: () => show('flags') });
    const settingsButton = D.button('تنظیمات سامانه', { variant: 'ghost', icon: 'settings', onclick: () => show('settings') });
    let view = (options && options.view) || 'flags';

    function show(next) {
      view = next;
      flagsButton.className = 'btn ' + (view === 'flags' ? 'btn-secondary' : 'btn-ghost');
      settingsButton.className = 'btn ' + (view === 'settings' ? 'btn-secondary' : 'btn-ghost');
      host.textContent = '';
      if (view === 'flags') renderFlags(host);
      else renderSettings(host);
    }

    ctx().setView(body, [
      ctx().pageHead('قابلیت‌ها و تنظیمات سامانه', 'کلیدهای سراسری با اعمال واقعی در بک‌اند، مقادیر پیش‌فرض امن و بازگشت اضطراری.', [
        flagsButton,
        settingsButton
      ]),
      host
    ]);
    show(view);
  }

  CM.superAdminPlatform = { render: render };
})(typeof window !== 'undefined' ? window : globalThis);
