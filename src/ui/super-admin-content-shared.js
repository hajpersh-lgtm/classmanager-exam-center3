/*
 * Server mode — shared helpers for the super-admin content screens.
 *
 * The shared-exam, game and question-bank modules each need the same three
 * things: a normalised environment for the DOM shim tests, a query-string
 * builder that never sends an empty filter, and one moderation dialog that
 * collects the written reason and the scoped re-authentication the API
 * requires. Keeping them here avoids three slightly different copies.
 *
 * Nothing in this module is access control: the server re-checks the role,
 * the permission, the re-authentication scope and the reason on every call.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const h = D.h;

  /** Normalises the environment so the module also runs under the test shim. */
  function normalizeEnv(options) {
    const opts = options || {};
    return {
      client: opts.client,
      state: opts.state || {},
      setView: opts.setView || function (host, children) {
        host.textContent = '';
        (Array.isArray(children) ? children : [children]).forEach((child) => child && host.appendChild(child));
      },
      pageHead: opts.pageHead || D.pageHead,
      errorBox: opts.errorBox || function (message) {
        return h('div', { class: 'notice notice-error', role: 'alert' }, h('span', { text: message }));
      },
      infoBox: opts.infoBox || function (message) {
        return h('div', { class: 'notice notice-info' }, h('span', { text: message }));
      },
      withBusy: opts.withBusy || function (button, fn) {
        return async (event) => {
          if (event && event.preventDefault) event.preventDefault();
          return fn();
        };
      }
    };
  }

  /** Skips empty filters so a cleared control never narrows the query. */
  function buildQuery(params) {
    const search = new URLSearchParams();
    Object.keys(params || {}).forEach((key) => {
      const value = params[key];
      if (value === undefined || value === null) return;
      const text = String(value).trim();
      if (!text) return;
      search.set(key, text);
    });
    const query = search.toString();
    return query ? '?' + query : '';
  }

  function fail(error) {
    if (D.toast) D.toast((error && error.message) || 'عملیات انجام نشد.', 'error');
  }

  function act(env, button, fn) {
    return env.withBusy(button, async () => {
      try {
        await fn();
      } catch (error) {
        fail(error);
      }
    });
  }

  /** The reason rule the API enforces for a destructive decision. */
  function reasonError(value, destructive) {
    if (!destructive) return null;
    const text = String(value == null ? '' : value).trim();
    return text.length < 3 ? 'ثبت دلیل این عملیات الزامی است.' : null;
  }

  /**
   * One dialog for a moderation decision: the written reason (destructive
   * actions only), the administrator password for the scoped confirmation, and
   * the API call itself. Resolves true once the server accepted the change.
   */
  function runModeration(env, options) {
    return new Promise((resolve) => {
      const destructive = options.destructive === true;
      const reason = destructive
        ? D.textarea({ rows: 3, placeholder: 'دلیل این تصمیم (حداقل ۳ نویسه)' })
        : null;
      const password = D.input({ type: 'password', autocomplete: 'current-password' });
      const errorHost = h('div');
      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }

      const confirm = D.button(options.confirmText || 'تأیید', {
        variant: options.danger ? 'danger' : 'secondary',
        onclick: async () => {
          errorHost.textContent = '';
          const note = reason ? String(reason.value || '').trim() : '';
          const problem = reasonError(note, destructive);
          if (problem) {
            errorHost.appendChild(env.errorBox(problem));
            return;
          }
          if (!password.value) {
            errorHost.appendChild(env.errorBox('گذرواژه مدیر کل را برای تأیید وارد کنید.'));
            return;
          }
          D.setBusy(confirm, true);
          try {
            const grant = await env.client.post('/admin/reauth', { password: password.value, scope: options.scope });
            await env.client.post(options.path, { action: options.action, reason: note }, {
              headers: { 'x-admin-reauth': grant && grant.token }
            });
            finish(true);
            m.close();
            if (D.toast) D.toast(options.successMessage || 'تصمیم مدیریتی ثبت شد.', 'success');
            if (options.onDone) await options.onDone();
          } catch (error) {
            errorHost.appendChild(env.errorBox((error && error.message) || 'عملیات انجام نشد.'));
            D.setBusy(confirm, false);
          }
        }
      });

      const m = D.modal({
        title: options.title || 'تأیید تصمیم مدیریتی',
        subtitle: options.subtitle || '',
        onClose: () => finish(false),
        footer: [
          D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
          confirm
        ]
      });
      D.append(m.body, [
        options.message
          ? h('div', { class: destructive ? 'notice notice-warn' : 'notice notice-info' }, h('span', { text: options.message }))
          : null,
        reason ? D.field('دلیل تصمیم (در گزارش مدیریتی ثبت می‌شود) *', reason) : null,
        D.field('گذرواژه فعلی مدیر کل', password),
        env.infoBox('تأیید فقط برای همین عملیات و چند دقیقه معتبر است و در گزارش مدیریتی ثبت می‌شود.'),
        errorHost
      ]);
    });
  }

  CM.superAdminContent = {
    normalizeEnv,
    buildQuery,
    reasonError,
    runModeration,
    act,
    fail
  };
})(typeof window !== 'undefined' ? window : globalThis);
