/*
 * Server mode — super admin: active sessions.
 *
 * Lists the live rows of `refresh_sessions` and revokes them. A revocation is
 * a server-side fact (the guard re-reads the row on every request), so the
 * device is signed out immediately — nothing here merely hides a row.
 *
 * The API never returns an access or refresh hash, and neither does this view.
 * Every destructive action asks for a written reason and a fresh password
 * confirmation; the server re-checks both.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const REAUTH_SCOPE = 'session.revoke';

  function ctx() {
    return CM.serverCtx;
  }

  function state() {
    return ctx().state;
  }

  function client() {
    return state().client;
  }

  function snippet(text, length) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    const limit = length || 90;
    return value.length > limit ? value.slice(0, limit - 1) + '…' : value || '—';
  }

  function roleBadge(account) {
    if (account.role === 'super_admin') return D.badge('مدیر کل', 'violet');
    if (account.role === 'student') return D.badge('دانش‌آموز', 'gray');
    return D.badge('معلم', 'green');
  }

  /**
   * One confirmation dialog for both revocations: a required reason plus the
   * current super-admin password, exchanged for a short-lived scoped token.
   */
  function confirmRevoke(options) {
    return new Promise((resolve) => {
      const reason = D.textarea({ placeholder: 'مثلاً: گزارش دسترسی مشکوک یا دستگاه گم‌شده' });
      const password = D.input({ type: 'password', autocomplete: 'current-password' });
      const errorHost = h('div');
      let settled = false;
      function finish(ok) {
        if (settled) return;
        settled = true;
        resolve(!!ok);
      }
      const confirm = D.button(options.confirmText || 'ابطال', {
        variant: 'danger'
      });
      confirm.addEventListener('click', ctx().withBusy(confirm, async () => {
            errorHost.textContent = '';
            const note = reason.value.trim();
            if (note.length < 3) {
              errorHost.appendChild(ctx().errorBox('دلیل ابطال را بنویسید (حداقل ۳ نویسه).'));
              return;
            }
            if (!password.value) {
              errorHost.appendChild(ctx().errorBox('گذرواژهٔ فعلی مدیر کل را وارد کنید.'));
              return;
            }
            try {
              const grant = await client().post('/admin/reauth', { password: password.value, scope: REAUTH_SCOPE });
              await client().post(options.path, { reason: note }, { headers: { 'x-admin-reauth': grant && grant.token } });
              finish(true);
              m.close();
              D.toast(options.successMessage || 'نشست باطل شد.', 'success');
            } catch (error) {
              errorHost.appendChild(ctx().errorBox((error && error.message) || 'ابطال نشست انجام نشد.'));
            }
          }));
      const m = D.modal({
        title: options.title || 'ابطال نشست',
        subtitle: 'این عملیات حساس است و تأیید دوبارهٔ گذرواژه می‌خواهد.',
        onClose: () => finish(false),
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), confirm]
      });
      D.append(m.body, [
        h('div', { class: 'notice notice-warn' }, h('span', { text: options.message })),
        D.field('دلیل ابطال (در گزارش حسابرسی ثبت می‌شود) *', reason),
        D.field('گذرواژهٔ فعلی مدیر کل', password),
        ctx().infoBox('تأیید فقط برای همین عملیات و چند دقیقه معتبر است. ابطال بلافاصله روی سرور اعمال می‌شود.'),
        errorHost
      ]);
    });
  }

  // ------------------------------------------------------------------ page

  async function render(body) {
    const search = D.input({ class: 'input search-input', placeholder: 'جست‌وجوی نام یا ایمیل حساب' });
    const kind = D.select(
      [{ value: '', label: 'همهٔ حساب‌ها' }, { value: 'user', label: 'معلمان و مدیران' }, { value: 'student', label: 'دانش‌آموزان' }],
      ''
    );
    const totalCard = h('div', { class: 'stat-grid' });
    const countBadge = D.badge('—', 'violet');
    const host = h('div');
    let page = 1;

    async function revokeOne(row) {
      const done = await confirmRevoke({
        title: 'ابطال یک نشست',
        message: 'این نشست باطل می‌شود و دستگاه مربوطه در درخواست بعدی از حساب خارج خواهد شد.',
        path: '/admin/sessions/' + encodeURIComponent(row.id) + '/revoke',
        confirmText: 'ابطال این نشست',
        successMessage: 'نشست انتخاب‌شده باطل شد.'
      });
      if (done) reload();
    }

    async function revokeAll(row) {
      const done = await confirmRevoke({
        title: 'ابطال همهٔ نشست‌های حساب',
        message:
          'همهٔ نشست‌های فعال «' +
          (row.account.name || row.account.email || 'این حساب') +
          '» باطل می‌شوند و کاربر باید دوباره وارد شود. اگر این حساب خودتان است، از پنل خارج می‌شوید.',
        path: '/admin/accounts/' + row.account.kind + '/' + encodeURIComponent(row.account.id) + '/sessions/revoke-all',
        confirmText: 'ابطال همهٔ نشست‌ها',
        successMessage: 'همهٔ نشست‌های حساب باطل شد.'
      });
      if (done) reload();
    }

    async function draw() {
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری نشست‌های فعال…' }));
      const params = new URLSearchParams();
      if (search.value.trim()) params.set('q', search.value.trim());
      if (kind.value) params.set('kind', kind.value);
      params.set('page', String(page));
      params.set('pageSize', '25');
      const result = await client().get('/admin/sessions?' + params.toString());
      const rows = (result && result.items) || [];
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = U.faNum(result.total || 0) + ' نشست';
      totalCard.textContent = '';
      totalCard.appendChild(
        D.statCard('نشست‌های فعال', U.faNum(result.total || 0), 'در همهٔ حساب‌های سامانه', 'lock', 'violet')
      );
      host.textContent = '';
      if (!rows.length) {
        host.appendChild(D.emptyState('نشست فعالی پیدا نشد.', 'با پاک کردن فیلترها همهٔ نشست‌ها را ببینید.'));
        return;
      }
      host.appendChild(D.dataTable({
        columns: [
          {
            title: 'حساب',
            render: (row) => h('div', null,
              h('div', { class: 'inline' }, h('strong', { text: row.account.name || '—' }), roleBadge(row.account)),
              row.account.email ? h('span', { class: 'small muted', dir: 'ltr', text: row.account.email }) : null)
          },
          {
            title: 'دستگاه',
            render: (row) => h('div', null,
              h('div', { text: row.device.label }),
              h('span', { class: 'small muted', dir: 'ltr', text: snippet(row.userAgent, 42) }))
          },
          { title: 'نشانی IP', render: (row) => h('span', { class: 'mono small', dir: 'ltr', text: row.ip || '—' }) },
          { title: 'شروع', render: (row) => (row.createdAt ? U.formatDateTime(row.createdAt) : '—') },
          { title: 'آخرین فعالیت', render: (row) => (row.lastUsedAt ? U.formatDateTime(row.lastUsedAt) : '—') },
          {
            title: 'وضعیت',
            render: (row) => (row.current ? D.badge('نشست فعلی شما', 'violet') : D.badge('فعال', 'green'))
          },
          {
            title: 'اقدام',
            render: (row) => {
              const options = {
                variant: 'ghost',
                small: true,
                icon: 'lock',
                onclick: () => revokeOne(row)
              };
              if (row.current) {
                options.disabled = true;
                options.title = 'نشست فعلی خود را نمی‌توانید از اینجا ببندید.';
              }
              return h('div', { class: 'inline' },
                D.button('ابطال', options),
                D.button('ابطال همهٔ حساب', { variant: 'ghost', small: true, onclick: () => revokeAll(row) }));
            }
          }
        ],
        rows
      }));
      if ((result.totalPages || 1) > 1) {
        host.appendChild(D.pager({
          page: result.page || page,
          totalPages: result.totalPages || 1,
          onChange: (next) => {
            page = next;
            draw().catch((error) => D.toast((error && error.message) || 'بارگذاری نشست‌ها ممکن نشد.', 'error'));
          }
        }));
      }
    }

    function reload() {
      page = 1;
      draw().catch((error) => D.toast((error && error.message) || 'بارگذاری نشست‌ها ممکن نشد.', 'error'));
    }

    search.addEventListener('change', reload);
    kind.addEventListener('change', reload);

    ctx().setView(body, [
      ctx().pageHead(
        'نشست‌های فعال',
        'دستگاه‌هایی که به حساب‌ها وارد شده‌اند؛ ابطال بلافاصله روی سرور اعمال می‌شود.',
        [D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => reload() })]
      ),
      totalCard,
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست نشست‌ها' }), countBadge),
        h('div', { class: 'filters' }, search, kind),
        host)
    ]);

    await draw();
  }

  CM.superAdminSessions = { render: render };
})(typeof window !== 'undefined' ? window : globalThis);
