/*
 * Server mode — super admin (platform owner).
 *
 * This is intentionally a small, read-only landing surface, not the central
 * management panel. It proves the role and permissions the server grants,
 * shows a few platform counts, and lets the owner review existing question
 * reports. Every request is authorised again by the API.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  function ctx() {
    return CM.serverCtx;
  }

  function state() {
    return ctx().state;
  }

  function client() {
    return state().client;
  }

  function me() {
    return state().session || {};
  }

  function shell() {
    return ctx().shellHeader('مدیر کل سامانه', 'مدیریت مرکزی ایکس درس');
  }

  async function render() {
    const host = ctx().app();
    ctx().setView(host, [
      shell(),
      h('div', { class: 'page' }, h('div', { class: 'loading', text: 'در حال بارگذاری وضعیت سامانه…' }))
    ]);
    const page = host.querySelector('.page');
    try {
      const overview = await client().get('/admin/overview');
      renderOverview(page, overview);
    } catch (error) {
      ctx().setView(page, [
        ctx().errorBox(error.message || 'بارگذاری وضعیت مدیر کل ممکن نشد.'),
        h('div', { class: 'btn-row' }, D.button('بازگشت به ورود', { variant: 'secondary', onclick: () => ctx().logout() }))
      ]);
    }
  }

  function renderOverview(page, overview) {
    const user = overview.user || me().user || {};
    const stats = overview.stats || {};
    const moderationHost = h('div', { class: 'card' }, h('div', { class: 'loading', text: 'در حال بارگذاری گزارش‌ها…' }));

    ctx().setView(page, [
      ctx().pageHead(
        'وضعیت مدیر کل',
        'حساب شما مالک سطح مدیریتی کل سامانه ایکس درس است. این صفحه فقط وضعیت را نشان می‌دهد؛ پنل کامل مدیریت مرکزی در مرحله بعد ساخته می‌شود.'
      ),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'هویت و نقش' }), D.badge('مدیر کل سامانه', 'violet')),
        h(
          'div',
          { class: 'admin-identity' },
          h('div', null, h('strong', { text: user.name || 'مدیر کل' }), h('div', { class: 'muted small', text: user.email || '' })),
          h('div', { class: 'inline' },
            D.badge(user.status === 'active' ? 'حساب فعال' : user.status || '—', user.status === 'active' ? 'green' : 'red'),
            D.badge('مستقل از فضای کاری', 'orange')
          )
        ),
        h('p', { class: 'muted small', text: 'نقش مدیر کل از حساب ذخیره‌شده در سرور خوانده می‌شود و با عضویت در فضای کاری یا مقدارهای ارسالی مرورگر تغییر نمی‌کند.' })
      ),
      h('div', { class: 'stat-grid' },
        D.statCard('معلمان', U.faNum(stats.teachers == null ? 0 : stats.teachers), 'حساب‌های معلم', 'users'),
        D.statCard('دانش‌آموزان', U.faNum(stats.students == null ? 0 : stats.students), 'حساب‌های دانش‌آموز', 'student', 'green'),
        D.statCard('فضاهای کاری', U.faNum(stats.workspaces == null ? 0 : stats.workspaces), 'مدارس و فضای معلمان', 'school', 'violet'),
        D.statCard('سؤال اشتراکی', U.faNum(stats.sharedQuestions == null ? 0 : stats.sharedQuestions), 'منتشرشده در بانک مشترک', 'bank'),
        D.statCard('گزارش باز', U.faNum(stats.pendingReports == null ? 0 : stats.pendingReports), 'در انتظار بازبینی', 'warning', 'orange')
      ),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'مجوزهای مدیریتی' }), D.badge(U.faNum((overview.permissions || []).length) + ' مجوز', 'violet')),
        h('p', { class: 'muted small', text: 'این مجوزها در سرور تعیین می‌شوند. مخفی‌کردن دکمه در مرورگر جای کنترل دسترسی را نمی‌گیرد.' }),
        permissionList(overview)
      ),
      moderationHost
    ]);

    loadModeration(moderationHost);
  }

  function permissionList(overview) {
    const labels = overview.permissionLabels || CM.admin.PERMISSION_LABELS;
    const list = h('ul', { class: 'admin-permissions' });
    (overview.permissions || []).forEach((permission) => {
      list.appendChild(h('li', null, D.icon('check', 16), h('span', { text: labels[permission] || permission })));
    });
    return list;
  }

  async function loadModeration(host) {
    try {
      const reports = await client().get('/questions/reports');
      if (!reports.length) {
        ctx().setView(host, [
          h('div', { class: 'card-head' }, h('h3', { text: 'بازبینی محتوای اشتراکی' }), D.badge('مدیر کل', 'violet')),
          D.emptyState('گزارشی در انتظار بازبینی نیست.', 'گزارش‌های جدید معلمان اینجا نمایش داده می‌شوند.')
        ]);
        return;
      }
      const list = h('div', { class: 'admin-report-list' });
      reports.forEach((report) => list.appendChild(reportCard(report, host)));
      ctx().setView(host, [
        h('div', { class: 'card-head' }, h('h3', { text: 'بازبینی محتوای اشتراکی' }), D.badge(U.faNum(reports.length) + ' گزارش', 'orange')),
        list
      ]);
    } catch (error) {
      ctx().setView(host, [
        h('div', { class: 'card-head' }, h('h3', { text: 'بازبینی محتوای اشتراکی' })),
        ctx().errorBox(error.message || 'بارگذاری گزارش‌ها ممکن نشد.')
      ]);
    }
  }

  function reportCard(report, host) {
    const question = report.question || {};
    const text = String(question.text || 'سؤال حذف‌شده');
    return h(
      'article',
      { class: 'admin-report' },
      h(
        'div',
        { class: 'admin-report-head' },
        h('strong', { text: text.length > 160 ? text.slice(0, 159) + '…' : text }),
        report.publishStatus === 'rejected' ? D.badge('ردشده', 'red') : D.badge('منتشرشده', 'green')
      ),
      h('div', { class: 'chip-row' },
        D.badge('دلیل: ' + (report.reason || '—'), 'orange'),
        question.subject ? h('span', { class: 'chip', text: question.subject }) : null,
        question.grade ? h('span', { class: 'chip', text: 'پایه ' + question.grade }) : null
      ),
      report.note ? h('p', { class: 'muted small', text: report.note }) : null,
      h(
        'div',
        { class: 'btn-row' },
        D.button('رد سؤال', {
          variant: 'ghost',
          small: true,
          icon: 'x',
          onclick: ctx().withBusy(null, async () => {
            await client().post('/questions/' + report.questionId + '/moderate', {
              action: 'reject',
              note: report.note || 'ردشده پس از بازبینی'
            });
            D.toast('سؤال از بانک اشتراکی خارج شد.', 'success');
            await loadModeration(host);
          })
        }),
        D.button('بازگرداندن', {
          variant: 'secondary',
          small: true,
          icon: 'check',
          onclick: ctx().withBusy(null, async () => {
            await client().post('/questions/' + report.questionId + '/moderate', { action: 'restore' });
            D.toast('سؤال تأیید و منتشر شد.', 'success');
            await loadModeration(host);
          })
        })
      )
    );
  }

  /** Forced first sign-in: replace the bootstrap password before using the role. */
  function renderPasswordChange() {
    const current = D.input({ type: 'password', autocomplete: 'current-password' });
    const next = D.input({ type: 'password', autocomplete: 'new-password' });
    const confirm = D.input({ type: 'password', autocomplete: 'new-password' });
    const errorHost = h('div');
    const button = D.button('ثبت گذرواژه جدید', { type: 'submit' });

    const form = h(
      'form',
      {
        class: 'form-grid',
        onsubmit: async (event) => {
          event.preventDefault();
          errorHost.textContent = '';
          if (!current.value || !next.value) {
            errorHost.appendChild(ctx().errorBox('گذرواژه فعلی و گذرواژه جدید را وارد کنید.'));
            return;
          }
          if (next.value !== confirm.value) {
            errorHost.appendChild(ctx().errorBox('تکرار گذرواژه جدید مطابقت ندارد.'));
            return;
          }
          D.setBusy(button, true);
          try {
            await client().post('/auth/password', { currentPassword: current.value, newPassword: next.value });
            const fresh = await client().get('/auth/me');
            D.toast('گذرواژه مدیر کل تغییر کرد.', 'success');
            await ctx().enterSession(fresh);
          } catch (error) {
            errorHost.appendChild(ctx().errorBox(error.message || 'تغییر گذرواژه انجام نشد.'));
          } finally {
            D.setBusy(button, false);
          }
        }
      },
      ctx().infoBox('برای امنیت حساب، گذرواژه اولیه مدیر کل باید در نخستین ورود تغییر کند.'),
      D.field('گذرواژه فعلی', D.passwordToggle(current)),
      D.field('گذرواژه جدید', D.passwordToggle(next), 'حداقل ۱۲ نویسه'),
      D.field('تکرار گذرواژه جدید', D.passwordToggle(confirm)),
      errorHost,
      h('div', { class: 'btn-row' }, button, D.button('خروج', { variant: 'ghost', onclick: () => ctx().logout() }))
    );

    ctx().setView(
      ctx().app(),
      h(
        'div',
        { class: 'auth-screen' },
        h(
          'div',
          { class: 'card auth-card' },
          h('div', { class: 'card-head' },
            h('h1', { text: 'تعیین گذرواژه مدیر کل' }),
            h('p', { class: 'muted', text: 'حساب شما با گذرواژه اولیه ساخته شده است؛ پیش از ورود به مدیریت، آن را تغییر دهید.' })
          ),
          form
        )
      )
    );
  }

  CM.superAdmin = { render: render, renderPasswordChange: renderPasswordChange };
})(typeof window !== 'undefined' ? window : globalThis);
