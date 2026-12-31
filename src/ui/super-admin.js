/*
 * Server mode — super admin (platform owner) panel.
 *
 * Tabs: platform overview, teacher accounts (registration requests, approval,
 * suspension, reactivation, safe delete), shared-exam and game moderation, the
 * official question bank with owner information, and the student/class
 * directories. The content tabs live in their own modules; this file only
 * supplies the shell, the tab state and the API client.
 *
 * This module only decides what the interface shows. Every operation is
 * authorised again by the API from the stored account, so tampering with a
 * browser flag changes nothing server-side.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const TABS = [
    { id: 'overview', label: 'نمای کلی' },
    { id: 'reports', label: 'گزارش‌ها و تخلفات' },
    { id: 'support', label: 'پشتیبانی' },
    { id: 'announcements', label: 'اطلاعیه‌ها' },
    { id: 'teachers', label: 'معلمان' },
    { id: 'sharedExams', label: 'آزمون‌های اشتراکی' },
    { id: 'games', label: 'بازی‌ها' },
    { id: 'questions', label: 'بانک سؤال رسمی' },
    { id: 'students', label: 'دانش‌آموزان' },
    { id: 'classes', label: 'کلاس‌ها' },
    { id: 'authEvents', label: 'رویدادهای امنیتی' },
    { id: 'audit', label: 'گزارش حسابرسی' },
    { id: 'sessions', label: 'نشست‌های فعال' },
    { id: 'ai', label: 'عملیات هوش مصنوعی' },
    { id: 'health', label: 'مرکز سلامت' },
    { id: 'backups', label: 'پشتیبان‌گیری و بازیابی' },
    { id: 'features', label: 'قابلیت‌ها' },
    { id: 'settings', label: 'تنظیمات سامانه' },
    { id: 'taxonomy', label: 'برنامهٔ درسی' },
    { id: 'contentStudio', label: 'استودیوی محتوای هوشمند' }
  ];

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

  function fail(error) {
    D.toast((error && error.message) || 'عملیات انجام نشد.', 'error');
  }

  function act(button, fn) {
    return ctx().withBusy(button, async () => {
      try {
        await fn();
      } catch (error) {
        fail(error);
      }
    });
  }

  function snippet(text, length) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    const limit = length || 90;
    return value.length > limit ? value.slice(0, limit - 1) + '…' : value || '—';
  }

  // ------------------------------------------------------------------ shell

  async function render(tab) {
    state().adminTab = tab || state().adminTab || 'overview';
    const host = ctx().app();
    // The tab strip is rebuilt on every tab change, so its horizontal offset is
    // carried across the rebuild: a tab chosen at the far end of the strip stays
    // where the administrator left it instead of snapping back to the start.
    const tabsScroll = (host.querySelector('.page .tabs') || {}).scrollLeft || 0;
    ctx().setView(host, [shell(), h('div', { class: 'page' }, h('div', { class: 'loading', text: 'در حال بارگذاری وضعیت سامانه…' }))]);
    const page = host.querySelector('.page');
    page.textContent = '';
    const tabsEl = h('div', { class: 'tabs', role: 'tablist' }, TABS.map((item) =>
      h('button', {
        type: 'button',
        class: 'tab' + (state().adminTab === item.id ? ' active' : ''),
        role: 'tab',
        'aria-selected': state().adminTab === item.id ? 'true' : 'false',
        onclick: () => render(item.id)
      }, h('span', { text: item.label }))
    ));
    page.appendChild(tabsEl);
    if (tabsScroll) tabsEl.scrollLeft = tabsScroll;
    const body = h('div');
    page.appendChild(body);
    try {
      if (state().adminTab === 'reports') return await CM.superAdminReports.render(body, adminEnv());
      // Phase I-1: the teacher support inbox and the platform announcement
      // publisher live in their own module; the tab only routes to them.
      if (state().adminTab === 'support') return await CM.superAdminSupport.render(body, adminEnv());
      if (state().adminTab === 'announcements') return await CM.superAdminSupport.renderAnnouncements(body, adminEnv());
      if (state().adminTab === 'teachers') return await renderTeachers(body);
      if (state().adminTab === 'sharedExams') return await renderSharedExams(body);
      if (state().adminTab === 'games') return await renderGames(body);
      if (state().adminTab === 'questions') return await renderQuestions(body);
      if (state().adminTab === 'students') return await renderStudents(body);
      if (state().adminTab === 'classes') return await renderClasses(body);
      // The authentication log lives in its own module; the tab only routes.
      if (state().adminTab === 'authEvents') return await CM.superAdminAuthEvents.render(body);
      // The platform-wide audit explorer and session manager live in their own
      // modules; the tab only routes.
      if (state().adminTab === 'audit') return await CM.superAdminAudit.render(body);
      if (state().adminTab === 'sessions') return await CM.superAdminSessions.render(body);
      // Phase H: AI operations, flags, platform settings and curriculum taxonomy
      // live in their own modules; the tab only routes to them.
      if (state().adminTab === 'ai') return await CM.superAdminAi.render(body);
      // Phase I-2: the operational health centre lives in its own module.
      if (state().adminTab === 'health') return await CM.superAdminHealth.render(body, adminEnv());
      // Phase I-3: encrypted backups, integrity verification and safe restore.
      if (state().adminTab === 'backups') return await CM.superAdminBackup.render(body, adminEnv());
      if (state().adminTab === 'features') return await CM.superAdminPlatform.render(body, { view: 'flags' });
      if (state().adminTab === 'settings') return await CM.superAdminPlatform.render(body, { view: 'settings' });
      if (state().adminTab === 'taxonomy') return await CM.superAdminTaxonomy.render(body);
      if (state().adminTab === 'contentStudio') return await CM.superAdminContentStudio.render(body, adminEnv());
      return await renderOverview(body);
    } catch (error) {
      ctx().setView(body, [ctx().errorBox((error && error.message) || 'بارگذاری این بخش ممکن نشد.')]);
    }
  }

  // --------------------------------------------------------------- overview

  /**
   * The operational dashboard lives in its own module; this tab only supplies
   * the navigation callback so a stat card or alert can open the matching tab.
   */
  async function renderOverview(page) {
    await CM.superAdminDashboard.render(page, {
      openTab: (tab, filter) => {
        if (tab === 'teachers' && filter) state().adminTeacherFilter = filter;
        return render(tab);
      }
    });
  }

  /** Downloads a CSV the API generated and triggers the browser save dialog. */
  async function downloadCsv(path, filename) {
    const result = await client().download(path);
    const url = root.URL.createObjectURL(result.blob);
    const link = h('a', { href: url, download: result.filename || filename || 'export.csv', style: { display: 'none' } });
    root.document.body.appendChild(link);
    link.click();
    root.document.body.removeChild(link);
    setTimeout(() => root.URL.revokeObjectURL(url), 1000);
  }

  // --------------------------------------------------------------- teachers

  /**
   * The teacher directory, profile, restricted edit and administrative history
   * live in their own module (super-admin-teachers.js). This tab only supplies
   * the environment: the API client, the shared tab state and shell helpers.
   */
  async function renderTeachers(body) {
    return CM.superAdminTeachers.render(body, {
      client: client(),
      state: state(),
      setView: ctx().setView,
      pageHead: ctx().pageHead,
      errorBox: ctx().errorBox,
      infoBox: ctx().infoBox,
      withBusy: ctx().withBusy
    });
  }

  // -------------------------------------------------------------- questions

  /**
   * The official question-bank administration lives in its own module
   * (super-admin-question-bank.js). This tab only supplies the environment.
   */
  async function renderQuestions(body) {
    return CM.superAdminQuestionBank.render(body, adminEnv());
  }

  /** The environment every content-admin module receives. */
  function adminEnv() {
    return {
      client: client(),
      state: state(),
      setView: ctx().setView,
      pageHead: ctx().pageHead,
      errorBox: ctx().errorBox,
      infoBox: ctx().infoBox,
      withBusy: ctx().withBusy
    };
  }

  // ---------------------------------------------------------- shared content

  /** The shared-exam administration lives in super-admin-shared-exams.js. */
  async function renderSharedExams(body) {
    return CM.superAdminSharedExams.render(body, adminEnv());
  }

  /** The game administration lives in super-admin-games.js. */
  async function renderGames(body) {
    return CM.superAdminGames.render(body, adminEnv());
  }

  // --------------------------------------------------------------- students

  /**
   * The global student directory, profile and relationship management live in
   * their own module (super-admin-students.js). This tab only supplies the
   * environment: the API client, the shared tab state and shell helpers.
   */
  async function renderStudents(body) {
    return CM.superAdminStudents.render(body, {
      client: client(),
      state: state(),
      setView: ctx().setView,
      pageHead: ctx().pageHead,
      errorBox: ctx().errorBox,
      infoBox: ctx().infoBox,
      withBusy: ctx().withBusy
    });
  }

  // ---------------------------------------------------------------- classes

  /** The class directory and roster live in super-admin-classes.js. */
  async function renderClasses(body) {
    return CM.superAdminClasses.render(body, {
      client: client(),
      state: state(),
      setView: ctx().setView,
      pageHead: ctx().pageHead,
      errorBox: ctx().errorBox,
      infoBox: ctx().infoBox,
      withBusy: ctx().withBusy
    });
  }

  // ------------------------------------------------------- forced password

  /** Forced first sign-in: replace the bootstrap password before using the role. */
  function renderPasswordChange() {
    const current = D.input({ type: 'password', autocomplete: 'current-password' });
    const next = D.input({ type: 'password', autocomplete: 'new-password' });
    const confirm = D.input({ type: 'password', autocomplete: 'new-password' });
    const errorHost = h('div');
    const button = D.button('ثبت گذرواژه جدید', { type: 'submit' });

    const form = h('form', {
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
          errorHost.appendChild(ctx().errorBox((error && error.message) || 'تغییر گذرواژه انجام نشد.'));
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

    ctx().setView(ctx().app(), h('div', { class: 'auth-screen' },
      h('div', { class: 'card auth-card' },
        h('div', { class: 'card-head' },
          h('h1', { text: 'تعیین گذرواژه مدیر کل' }),
          h('p', { class: 'muted', text: 'حساب شما با گذرواژه اولیه ساخته شده است؛ پیش از ورود به مدیریت، آن را تغییر دهید.' })
        ),
        form
      )
    ));
  }

  CM.superAdmin = { render: render, renderPasswordChange: renderPasswordChange };
})(typeof window !== 'undefined' ? window : globalThis);
