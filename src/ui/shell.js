/*
 * Application shell: sidebar, topbar, hash router and view rendering.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const h = D.h;

  const ROUTES = [
    { id: 'dashboard', path: 'dashboard', title: 'داشبورد', icon: 'dashboard', group: 'فضای کاری', nav: true, mobile: true },
    { id: 'classes', path: 'classes', title: 'کلاس‌ها', icon: 'school', group: 'فضای کاری', nav: true },
    { id: 'students', path: 'students', title: 'دانش‌آموزان', icon: 'users', group: 'فضای کاری', nav: true },
    { id: 'exams', path: 'exams', title: 'آزمون‌ها', icon: 'exam', group: 'آزمون و بانک سؤال', nav: true, mobile: true },
    { id: 'builder', path: 'builder', title: 'آزمون‌ساز', icon: 'builder', group: 'آزمون و بانک سؤال', nav: true },
    { id: 'bank', path: 'bank', title: 'بانک سؤال', icon: 'bank', group: 'آزمون و بانک سؤال', nav: true },
    { id: 'import', path: 'import', title: 'ورود از CMQ', icon: 'upload', group: 'آزمون و بانک سؤال', nav: true },
    { id: 'assignments', path: 'assignments', title: 'تخصیص آزمون', icon: 'assignment', group: 'اجرا و سنجش', nav: true, mobile: true },
    { id: 'reports', path: 'reports', title: 'نتایج و تصحیح', icon: 'reports', group: 'اجرا و سنجش', nav: true, mobile: true },
    { id: 'games', path: 'games', title: 'بازی‌های آموزشی', icon: 'games', group: 'سیستم', nav: true },
    { id: 'settings', path: 'settings', title: 'تنظیمات و پشتیبان', icon: 'settings', group: 'سیستم', nav: true }
  ];

  // Most-used destinations in the compact bottom bar. Everything else stays
  // reachable through «بیشتر» (drawer) — never removed on small screens.
  const PRIMARY_MOBILE = ['dashboard', 'exams', 'assignments', 'reports'];
  const COLLAPSE_KEY = 'cmec_nav_collapsed';

  const shellState = {
    view: null,
    topbar: null,
    nav: null,
    mobileNav: null,
    notices: [],
    current: null,
    params: null,
    drawer: null,
    drawerTrigger: null,
    unsavedDraft: false,
    pendingExternalChange: false
  };

  function routeById(id) {
    return ROUTES.find((r) => r.id === id) || ROUTES[0];
  }

  function parseHash() {
    const raw = String((root.location && root.location.hash) || '').replace(/^#\/?/, '');
    const parts = raw.split('/').filter(Boolean);
    if (!parts.length) return { id: 'dashboard', params: {} };
    if (parts[0] === 'student') {
      if (parts[1] === 'run' && parts[2]) return { id: 'student-run', params: { attemptId: decodeURIComponent(parts[2]) } };
      return { id: 'student', params: {} };
    }
    const route = ROUTES.find((r) => r.path === parts[0]);
    if (!route) return { id: 'dashboard', params: {} };
    return { id: route.id, params: parts[1] ? { id: decodeURIComponent(parts[1]) } : {} };
  }

  function navigate(path) {
    const next = path.charAt(0) === '#' ? path : '#/' + path.replace(/^\/+/, '');
    if (root.location.hash === next) {
      render();
      return;
    }
    root.location.hash = next;
  }

  function setNotices(list) {
    shellState.notices = (list || []).slice();
    renderNotices();
  }

  function addNotice(text, tone) {
    shellState.notices.push({ text: text, tone: tone || 'info' });
    renderNotices();
  }

  function renderNotices() {
    if (typeof document === 'undefined') return;
    const host = document.getElementById('app-notices');
    if (!host) return;
    host.textContent = '';
    shellState.notices.forEach((notice, index) => {
      const el = D.notice(notice.text, notice.tone);
      const close = D.iconButton('x', 'بستن پیام', () => {
        shellState.notices.splice(index, 1);
        renderNotices();
      });
      el.appendChild(close);
      el.style.alignItems = 'center';
      host.appendChild(el);
    });
  }

  // -------------------------------------------------- unsaved draft protection
  // A storage event from another tab must never wipe what the teacher is
  // typing. Editable fields and open dialogs mark the view as "drafting"; the
  // external document is adopted only once that work is finished.
  function isEditableTarget(target) {
    if (!target || !target.tagName) return false;
    const tag = String(target.tagName).toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
  }

  function markUnsavedDraft() {
    shellState.unsavedDraft = true;
  }

  function clearUnsavedDraft() {
    shellState.unsavedDraft = false;
  }

  function hasUnsavedDraft() {
    if (shellState.unsavedDraft) return true;
    return !!(D.hasOpenModal && D.hasOpenModal());
  }

  function applyExternalChange() {
    if (!CM.store || !CM.store.reload()) return 'ignored';
    refreshChrome();
    addNotice('داده‌ها در زبانه دیگری تغییر کرد؛ نمای فعلی با آخرین نسخه به‌روز شد.', 'info');
    return 'reloaded';
  }

  /** Called on a storage event from another tab. */
  function handleExternalChange() {
    if (hasUnsavedDraft()) {
      shellState.pendingExternalChange = true;
      addNotice('داده‌ها در زبانه یا پنجره دیگری تغییر کرد. برای جلوگیری از از دست رفتن تغییرات ذخیره‌نشده، به‌روزرسانی خودکار تا پایان ویرایش فعلی به تعویق افتاد.', 'warn');
      return 'deferred';
    }
    return applyExternalChange();
  }

  /** Adopts a deferred external change once the draft is gone. */
  function flushExternalChange() {
    if (!shellState.pendingExternalChange || hasUnsavedDraft()) return 'waiting';
    shellState.pendingExternalChange = false;
    return applyExternalChange();
  }

  function navGroups() {
    const groups = [];
    ROUTES.filter((r) => r.nav).forEach((route) => {
      let group = groups.find((g) => g.name === route.group);
      if (!group) {
        group = { name: route.group, routes: [] };
        groups.push(group);
      }
      group.routes.push(route);
    });
    return groups;
  }

  function buildNav(options) {
    const opts = options || {};
    const nav = h('nav', { class: 'nav', 'aria-label': opts.label || 'منوی اصلی' });
    navGroups().forEach((group) => {
      nav.appendChild(h('div', { class: 'nav-label', text: group.name }));
      group.routes.forEach((route) => {
        nav.appendChild(h('button', {
          type: 'button',
          dataset: { route: route.id },
          onclick: () => {
            navigate(route.path);
            if (opts.onSelect) opts.onSelect();
          }
        }, D.icon(route.icon, 18), h('span', { text: route.title })));
      });
    });
    return nav;
  }

  function buildDrawer() {
    const overlay = h('div', {
      class: 'nav-drawer-overlay',
      id: 'nav-drawer',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': 'همه بخش‌های برنامه',
      hidden: true
    });
    const panel = h('div', { class: 'nav-drawer' });
    panel.appendChild(h('div', { class: 'drawer-head' },
      h('div', { class: 'brand drawer-brand' },
        D.logo('brand-logo on-dark', 36)
      ),
      D.iconButton('x', 'بستن منو', closeDrawer, 'drawer-close')
    ));
    panel.appendChild(buildNav({ label: 'همه بخش‌های برنامه', onSelect: closeDrawer }));
    panel.appendChild(h('div', { class: 'drawer-foot' },
      h('button', {
        type: 'button',
        class: 'drawer-student',
        onclick: () => {
          navigate('student');
          closeDrawer();
        }
      }, D.icon('student', 18), h('span', { text: 'پنل دانش‌آموز' })),
      h('span', { class: 'mode-chip' }, D.icon('shield', 13), 'حالت مستقل · ذخیره محلی')
    ));
    overlay.appendChild(panel);
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) closeDrawer();
    });
    return overlay;
  }

  function drawerTriggers() {
    return Array.prototype.slice.call(document.querySelectorAll('[data-drawer-trigger]'));
  }

  function isDrawerOpen() {
    const overlay = document.getElementById('nav-drawer');
    return !!overlay && !overlay.hidden;
  }

  function openDrawer(trigger) {
    const overlay = document.getElementById('nav-drawer');
    if (!overlay) return;
    shellState.drawerTrigger = trigger || document.activeElement;
    overlay.hidden = false;
    document.body.classList.add('nav-open');
    drawerTriggers().forEach((el) => el.setAttribute('aria-expanded', 'true'));
    const close = overlay.querySelector('.drawer-close');
    if (close) close.focus();
  }

  function closeDrawer() {
    document.body.classList.remove('nav-open');
    const overlay = document.getElementById('nav-drawer');
    if (overlay) overlay.hidden = true;
    drawerTriggers().forEach((el) => el.setAttribute('aria-expanded', 'false'));
    if (shellState.drawerTrigger && document.contains(shellState.drawerTrigger)) {
      try {
        shellState.drawerTrigger.focus();
      } catch (err) {
        /* focus target may be gone after a re-render */
      }
    }
    shellState.drawerTrigger = null;
  }

  function onKeydown(event) {
    if (!isDrawerOpen()) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDrawer();
      return;
    }
    if (event.key !== 'Tab') return;
    const overlay = document.getElementById('nav-drawer');
    const items = overlay.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function isCollapsed() {
    try {
      return root.localStorage.getItem(COLLAPSE_KEY) === '1';
    } catch (err) {
      return false;
    }
  }

  function toggleSidebar() {
    const shell = document.querySelector('.app-shell');
    if (!shell) return;
    const next = !shell.classList.contains('nav-collapsed');
    shell.classList.toggle('nav-collapsed', next);
    try {
      root.localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0');
    } catch (err) {
      /* preference is not critical */
    }
    const btn = document.querySelector('[data-nav-collapse]');
    if (btn) btn.setAttribute('aria-pressed', next ? 'true' : 'false');
  }

  function buildSidebar() {
    const workspace = CM.Service.getWorkspace();
    const pending = CM.Service.dashboardStats().pendingGrading;
    return h('aside', { class: 'sidebar', 'aria-label': 'نوار کناری' },
      h('div', { class: 'brand' },
        D.logo('brand-logo on-dark', 36),
        D.mark('brand-icon', 40)
      ),
      buildNav(),
      h('div', { class: 'side-foot' },
        h('span', { class: 'mode-chip' }, D.icon('shield', 13), 'حالت مستقل · ذخیره محلی'),
        h('div', { text: workspace.name || 'فضای کاری من' }),
        pending ? h('div', { text: CM.util.faNum(pending) + ' پاسخ‌برگ در انتظار تصحیح' }) : null
      )
    );
  }

  function buildTopbar(route) {
    const workspace = CM.Service.getWorkspace();
    const title = route.id === 'student-run' ? 'اجرای آزمون' : route.title;
    return h('header', { class: 'topbar' },
      h('div', { class: 'topbar-title' },
        h('button', {
          class: 'icon-btn menu-btn',
          type: 'button',
          'aria-label': 'باز کردن منوی برنامه',
          'aria-controls': 'nav-drawer',
          'aria-expanded': 'false',
          'data-drawer-trigger': 'topbar',
          onclick: function () {
            openDrawer(this);
          }
        }, D.icon('menu', 20)),
        h('button', {
          class: 'icon-btn collapse-btn',
          type: 'button',
          'aria-label': 'جمع یا باز کردن نوار کناری',
          'aria-pressed': isCollapsed() ? 'true' : 'false',
          'data-nav-collapse': 'true',
          onclick: toggleSidebar
        }, D.icon('panel', 19)),
        h('div', { class: 'topbar-heading' },
          h('span', { class: 'crumb', text: 'فضای کاری' }),
          h('b', { class: 'topbar-page', text: title })
        )
      ),
      h('div', { class: 'topbar-actions' },
        h('span', { class: 'workspace-chip' }, D.icon('school', 14), workspace.name || 'فضای کاری من'),
        D.badge('حالت آفلاین', 'gray'),
        D.button('پنل دانش‌آموز', { variant: 'secondary', small: true, icon: 'student', onclick: () => navigate('student') }),
        h('div', { class: 'avatar', title: workspace.teacherName || 'معلم', text: (workspace.teacherName || 'م').trim().charAt(0) })
      )
    );
  }

  function buildMobileNav() {
    const nav = h('nav', { class: 'mobile-nav', 'aria-label': 'ناوبری سریع' });
    PRIMARY_MOBILE.forEach((id) => {
      const route = routeById(id);
      nav.appendChild(h('button', { type: 'button', dataset: { route: route.id }, onclick: () => navigate(route.path) },
        D.icon(route.icon, 19), h('span', { text: route.title })
      ));
    });
    nav.appendChild(h('button', {
      type: 'button',
      class: 'more-btn',
      'aria-label': 'همه بخش‌های برنامه',
      'aria-controls': 'nav-drawer',
      'aria-expanded': 'false',
      'data-drawer-trigger': 'bottom',
      onclick: function () {
        openDrawer(this);
      }
    }, D.icon('more', 19), h('span', { text: 'بیشتر' })));
    return nav;
  }

  function highlightNav(routeId) {
    document.querySelectorAll('[data-route]').forEach((el) => {
      el.classList.toggle('active', el.getAttribute('data-route') === routeId);
      if (el.getAttribute('data-route') === routeId) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    });
    // A route that only lives in the drawer keeps «بیشتر» marked as current.
    const more = document.querySelector('.mobile-nav .more-btn');
    if (more) {
      const inPrimary = PRIMARY_MOBILE.indexOf(routeId) >= 0;
      more.classList.toggle('active', !inPrimary);
      if (inPrimary) more.removeAttribute('aria-current');
      else more.setAttribute('aria-current', 'page');
    }
  }

  function renderTeacher(route, params) {
    const app = document.getElementById('app');
    app.textContent = '';
    const view = h('div', { class: 'view', id: 'view' });
    const notices = h('div', { id: 'app-notices' });
    view.appendChild(notices);
    const content = h('div', { id: 'view-content' });
    view.appendChild(content);
    const main = h('div', { class: 'main' }, buildTopbar(route), view);
    app.appendChild(h('div', { class: 'app-shell' + (isCollapsed() ? ' nav-collapsed' : '') }, buildSidebar(), main));
    app.appendChild(buildMobileNav());
    app.appendChild(buildDrawer());
    document.body.classList.remove('nav-open');
    shellState.view = content;
    renderView(content, route, params);
    renderNotices();
    highlightNav(route.id);
  }

  function renderView(container, route, params) {
    // A re-render rebuilds every control from stored data, so any draft that
    // lived in the old DOM is gone.
    clearUnsavedDraft();
    const view = CM.views[route.id];
    container.textContent = '';
    if (!view) {
      container.appendChild(D.emptyState('این بخش در دسترس نیست', 'صفحه موردنظر پیدا نشد.'));
      return;
    }
    try {
      view.render(container, params || {});
    } catch (err) {
      const message = err && err.message ? err.message : 'خطای نامشخص';
      container.appendChild(D.notice('نمایش این صفحه ممکن نشد: ' + message, 'error'));
      if (root.console && root.console.error) root.console.error(err);
    }
  }

  /**
   * The local workspace paints the teacher and student screens from the
   * browser-local store, with no session behind them. It exists only in the
   * standalone offline build, so on a served page this renderer refuses to run
   * — a direct call to `CM.shell.init()`/`render()` cannot open the internal
   * environment without authentication.
   */
  function requireLocalBuild() {
    if (CM.runtime && !CM.runtime.localModeAllowed()) {
      throw new Error('فضای کاری محلی در این نسخه غیرفعال است؛ برای ادامه وارد حساب خود شوید.');
    }
  }

  function render() {
    requireLocalBuild();
    if (CM.uiState && typeof CM.uiState.runnerCleanup === 'function') {
      const cleanup = CM.uiState.runnerCleanup;
      CM.uiState.runnerCleanup = null;
      try {
        cleanup();
      } catch (err) {
        /* ignore */
      }
    }
    const parsed = parseHash();
    shellState.current = parsed.id;
    shellState.params = parsed.params;
    document.querySelectorAll('.modal-overlay').forEach((el) => el.remove());
    if (parsed.id === 'student' || parsed.id === 'student-run') {
      const app = document.getElementById('app');
      app.textContent = '';
      shellState.view = app;
      const studentViews = CM.views.student;
      if (!studentViews) {
        app.appendChild(D.emptyState('پنل دانش‌آموز در دسترس نیست', ''));
        return;
      }
      try {
        if (parsed.id === 'student-run') studentViews.renderRun(app, parsed.params);
        else studentViews.renderPortal(app);
      } catch (err) {
        app.appendChild(D.notice('نمایش پنل دانش‌آموز ممکن نشد: ' + (err.message || ''), 'error'));
        if (root.console) root.console.error(err);
      }
      flushExternalChange();
      return;
    }
    const route = routeById(parsed.id);
    document.title = route.title + ' | Xdars';
    renderTeacher(route, parsed.params);
    flushExternalChange();
  }

  function refresh() {
    const parsed = parseHash();
    if (parsed.id === 'student' || parsed.id === 'student-run') {
      render();
      return;
    }
    if (!shellState.view) {
      render();
      return;
    }
    renderView(shellState.view, routeById(parsed.id), parsed.params);
    highlightNav(parsed.id);
    renderNotices();
    flushExternalChange();
  }

  function refreshChrome() {
    // Sidebar badges / workspace name can change after settings edits.
    if (typeof document === 'undefined') return;
    const parsed = parseHash();
    if (parsed.id === 'student' || parsed.id === 'student-run') return;
    render();
  }

  function init() {
    requireLocalBuild();
    root.addEventListener('hashchange', render);
    document.addEventListener('keydown', onKeydown);
    // Track typed-but-unsaved edits so a storage event from another tab waits.
    document.addEventListener('input', (event) => {
      if (isEditableTarget(event.target)) markUnsavedDraft();
    }, true);
    document.addEventListener('change', (event) => {
      if (isEditableTarget(event.target)) markUnsavedDraft();
    }, true);
    document.addEventListener('cm:modal-closed', flushExternalChange);
    render();
  }

  CM.shell = {
    ROUTES,
    PRIMARY_MOBILE,
    init,
    render,
    refresh,
    refreshChrome,
    navigate,
    addNotice,
    setNotices,
    parseHash,
    openDrawer,
    closeDrawer,
    markUnsavedDraft,
    clearUnsavedDraft,
    hasUnsavedDraft,
    handleExternalChange,
    flushExternalChange
  };
  CM.views = CM.views || {};
  CM.uiState = CM.uiState || {};
})(typeof window !== 'undefined' ? window : globalThis);
