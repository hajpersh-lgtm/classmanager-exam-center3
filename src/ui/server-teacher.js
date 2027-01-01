/*
 * Server mode — teacher workspace.
 *
 * Same visual language and workflows as the offline workspace (dashboard,
 * classes, students, question bank, exam builder, assignments, results,
 * settings/backup), but every read and write goes through the authenticated
 * /api/v1 backend. No local state document is used here: the server is the
 * source of truth for records, grading and timing.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const h = D.h;

  const TYPE_OPTIONS = Object.keys(S.QUESTION_TYPES).map((value) => ({ value: value, label: S.QUESTION_TYPES[value].label }));

  // Same navigation structure as the offline workspace: grouped sidebar on
  // desktop, four primary destinations plus «بیشتر» (drawer) on phones.
  const NAV_GROUPS = [
    {
      name: 'فضای کاری',
      items: [
        ['overview', 'نمای کلی', 'dashboard'],
        ['classes', 'کلاس‌ها', 'school'],
        ['students', 'دانش‌آموزان', 'users']
      ]
    },
    {
      name: 'آزمون و بانک سؤال',
      items: [
        ['questions', 'بانک سؤال', 'bank'],
        ['exam-bank', 'بانک آزمون همکاران', 'copy'],
        ['import', 'ورود از CMQ', 'upload'],
        ['exams', 'آزمون‌ها', 'exam']
      ]
    },
    {
      name: 'اجرا و سنجش',
      items: [
        ['assignments', 'تخصیص‌ها', 'assignment'],
        ['grading', 'نتایج و تصحیح', 'reports'],
        ['analytics', 'تحلیل آزمون', 'chart'],
        ['ai-assistant', 'دستیار هوشمند', 'sparkles']
      ]
    },
    {
      name: 'بازی‌های آموزشی',
      items: [
        ['games', 'بانک بازی', 'games'],
        ['game-assignments', 'تخصیص بازی‌ها', 'assignment'],
        ['game-reports', 'گزارش بازی‌ها', 'reports']
      ]
    },
    {
      name: 'سیستم',
      items: [
        ['support', 'پشتیبانی', 'support'],
        ['settings', 'تنظیمات و پشتیبان', 'settings'],
        ['security', 'امنیت حساب', 'shield']
      ]
    }
  ];
  const VIEWS = NAV_GROUPS.reduce((all, group) => all.concat(group.items), []);
  const PRIMARY_MOBILE = ['overview', 'exams', 'assignments', 'grading'];
  const COLLAPSE_KEY = 'cmec_server_nav_collapsed';
  /**
   * The longest teacher note the API stores. The dialog refuses a longer note
   * with its own message instead of letting the server drop it, so nothing the
   * teacher wrote disappears without being said.
   */
  const FEEDBACK_MAX_LENGTH = 2000;
  const DRAWER_ID = 'server-nav-drawer';
  const shellState = { drawerTrigger: null };

  function viewRow(id) {
    return VIEWS.find((row) => row[0] === id) || VIEWS[0];
  }

  function roleLabel(role) {
    if (role === 'owner') return 'مالک';
    if (role === 'assistant') return 'دستیار';
    return 'معلم';
  }

  function ctx() {
    return CM.serverCtx;
  }

  function state() {
    return ctx().state;
  }

  function client() {
    return state().client;
  }

  function workspaceId() {
    return state().workspaceId;
  }

  function wsPath(suffix) {
    return '/workspaces/' + workspaceId() + (suffix || '');
  }

  /**
   * A screen that holds unsaved edits registers itself here, so leaving it — for
   * another panel, a reload or a closed tab — asks first instead of dropping the
   * work silently. `dirtyCount` is read at the moment of leaving, so the guard
   * can never go stale.
   */
  let leaveGuard = null;

  async function refresh(view) {
    const target = view || state().view;
    if (leaveGuard) {
      const count = leaveGuard.dirtyCount();
      if (count > 0) {
        const ok = await D.confirmDialog({
          title: 'تغییرات ذخیره‌نشده',
          message: U.faNum(count) + ' سؤال تغییر ذخیره‌نشده دارد.',
          detail: 'با خروج، این تغییرات از دست می‌رود. برای نگه‌داشتن آن‌ها ابتدا «ذخیره و بستن» را بزنید.',
          danger: true,
          confirmText: 'خروج بدون ذخیره'
        });
        if (!ok) return;
      }
      leaveGuard = null;
    }
    return ctx().renderTeacher(target);
  }

  // A reload or a closed tab is not a screen change the app can intercept, so
  // the browser itself asks while unsaved edits are open.
  if (root.addEventListener) {
    root.addEventListener('beforeunload', (event) => {
      if (!leaveGuard || leaveGuard.dirtyCount() === 0) return;
      event.preventDefault();
      // Some browsers need returnValue set to show their own prompt.
      event.returnValue = '';
      return '';
    });
  }

  /** Page size of every server-paged teacher list. */
  const LIST_PAGE_SIZE = 25;

  function queryString(params) {
    const search = new URLSearchParams();
    Object.keys(params || {}).forEach((key) => {
      const value = params[key];
      if (value === undefined || value === null || value === '') return;
      search.set(key, String(value));
    });
    return search.toString();
  }

  /** One server-paged teacher list; the contract lives in src/core/paged-list.js. */
  function pagedList(path) {
    return CM.pagedList.create({
      pageSize: LIST_PAGE_SIZE,
      fetch: (query) => client().get(path + '?' + queryString(query))
    });
  }

  /**
   * Every page of a list, for the dropdowns and exports that genuinely need all
   * rows (class filter, assignment form, student export, answer-sheet export,
   * release-all).
   *
   * It never returns a short list: the contract lives in
   * `src/core/paged-list.js` (`CM.pagedList.all`), which throws when the list
   * exceeds the page ceiling, changes while it is read, answers a different
   * window than it was asked for, or does not add up to the total the server
   * reported. Callers show that message as it is — it says
   * the operation did not complete and that nothing incomplete was exported or
   * published — so a partial export can never be presented as a success.
   */
  function allPages(path, params, cap) {
    const read = CM.pagedList.all({
      maxPages: Number(cap) || CM.pagedList.FULL_LIST_MAX_PAGES,
      fetch: (query) => client().get(path + '?' + queryString(Object.assign({}, params, query)))
    });
    return read();
  }

  function typeLabel(type) {
    return (S.QUESTION_TYPES[type] && S.QUESTION_TYPES[type].label) || type;
  }

  /**
   * A question's position in the published exam, for the teacher's own views.
   *
   * A shuffled attempt renumbers the display order for the student; the server
   * keeps the published position as `sourceOrder`, so the teacher still reads
   * the exam in the order it was written. A sheet graded before that field
   * existed falls back to its stored `order`, and null means "unknown".
   */
  function originalPosition(row) {
    const source = row && row.sourceOrder != null ? Number(row.sourceOrder) : NaN;
    if (Number.isFinite(source)) return source;
    const order = row && row.order != null ? Number(row.order) : NaN;
    return Number.isFinite(order) ? order : null;
  }

  /**
   * The grouped statements of a true/false question, exactly as stored. Their
   * text, answer and mark are owned by the CMQ review card, so the bank form
   * only shows them and passes the same rows back unchanged: a routine edit can
   * never drop them.
   */
  function groupedStatements(question) {
    const rows = question && Array.isArray(question.statements) ? question.statements : [];
    return rows.some((row) => row && row.id) ? rows : [];
  }

  function splitLines(value) {
    return String(value || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  function csvCell(value) {
    const text = value == null ? '' : String(value);
    // Formula-injection guard, same rule as the offline CSV export.
    return /^[=+\-@]/.test(text) ? "'" + text : text;
  }

  function toCsv(rows) {
    return '\uFEFF' + rows.map((row) => row.map((cell) => '"' + csvCell(cell).replace(/"/g, '""') + '"').join(',')).join('\r\n');
  }

  // ------------------------------------------------------------------ shell

  async function render(view) {
    state().view = view;
    const host = ctx().app();
    // The page content is the main landmark: the sidebar (complementary), the
    // topbar (banner) and the mobile bar (navigation) are the other landmarks,
    // and nothing outside them belongs to a landmark on its own.
    const body = h('main', { class: 'view' });
    // Every navigation rebuilds the whole shell, so the sidebar's own scroll
    // offset is carried across the rebuild: picking an item at the bottom of the
    // menu never throws the list back to its first row.
    const navScroll = (root.document.querySelector('.sidebar') || {}).scrollTop || 0;
    ctx().setView(host, [
      h('div', { class: 'app-shell' + (isCollapsed() ? ' nav-collapsed' : '') }, sidebar(), h('div', { class: 'main' }, topbar(view), body)),
      mobileNav(),
      drawer()
    ]);
    const freshNav = root.document.querySelector('.sidebar');
    if (freshNav && navScroll) freshNav.scrollTop = navScroll;
    root.document.body.classList.remove('nav-open');
    body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری…' }));
    try {
      await renderBody(body, view);
    } catch (error) {
      ctx().setView(body, ctx().errorBox(error.message || 'بارگذاری این بخش ممکن نشد.'));
    }
  }

  // ------------------------------------------------------------ navigation

  function isCollapsed() {
    try {
      return root.localStorage.getItem(COLLAPSE_KEY) === '1';
    } catch (err) {
      return false;
    }
  }

  function toggleSidebar() {
    const el = root.document.querySelector('.app-shell');
    if (!el) return;
    const next = !el.classList.contains('nav-collapsed');
    el.classList.toggle('nav-collapsed', next);
    try {
      root.localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0');
    } catch (err) {
      /* the preference is not critical */
    }
    const btn = root.document.querySelector('[data-nav-collapse]');
    if (btn) btn.setAttribute('aria-pressed', next ? 'true' : 'false');
  }

  function buildNav(options) {
    const opts = options || {};
    const nav = h('nav', { class: 'nav', 'aria-label': 'بخش‌های مدیریت' });
    NAV_GROUPS.forEach((group) => {
      nav.appendChild(h('div', { class: 'nav-label', text: group.name }));
      group.items.forEach(([id, title, icon]) => {
        const active = state().view === id;
        nav.appendChild(
          h(
            'button',
            {
              type: 'button',
              class: active ? 'active' : '',
              'aria-current': active ? 'page' : null,
              onclick: () => {
                refresh(id);
                if (opts.onSelect) opts.onSelect();
              }
            },
            D.icon(icon, 18),
            h('span', { text: title })
          )
        );
      });
    });
    return nav;
  }

  function sidebar() {
    const workspace = state().workspace || {};
    return h(
      'aside',
      { class: 'sidebar', 'aria-label': 'نوار کناری' },
      h(
        'div',
        { class: 'brand' },
        D.logo('brand-logo on-dark', 36),
        D.mark('brand-icon', 40)
      ),
      buildNav(),
      h(
        'div',
        { class: 'side-foot' },
        h('span', { class: 'mode-chip' }, D.icon('shield', 13), 'حالت سرور · پایگاه داده'),
        h('div', { text: workspace.name || 'فضای کاری من' }),
        h('div', { text: 'نقش: ' + roleLabel(workspace.role) })
      )
    );
  }

  function topbar(view) {
    const workspace = state().workspace || {};
    const session = state().session || {};
    const name = (session.user && session.user.name) || workspace.teacherName || 'معلم';
    return h(
      'header',
      { class: 'topbar' },
      h(
        'div',
        { class: 'topbar-title' },
        h(
          'button',
          {
            class: 'icon-btn menu-btn',
            type: 'button',
            'aria-label': 'باز کردن منوی برنامه',
            'aria-controls': DRAWER_ID,
            'aria-expanded': 'false',
            'data-drawer-trigger': 'topbar',
            onclick: function () {
              openDrawer(this);
            }
          },
          D.icon('menu', 20)
        ),
        h(
          'button',
          {
            class: 'icon-btn collapse-btn',
            type: 'button',
            'aria-label': 'جمع یا باز کردن نوار کناری',
            'aria-pressed': isCollapsed() ? 'true' : 'false',
            'data-nav-collapse': 'true',
            onclick: toggleSidebar
          },
          D.icon('panel', 19)
        ),
        h(
          'div',
          { class: 'topbar-heading' },
          h('span', { class: 'crumb', text: 'فضای کاری' }),
          h('b', { class: 'topbar-page', text: viewRow(view)[1] })
        )
      ),
      h(
        'div',
        { class: 'topbar-actions' },
        h('span', { class: 'workspace-chip' }, D.icon('school', 14), workspace.name || 'فضای کاری من'),
        CM.notificationCenter
          ? CM.notificationCenter.bell({
              scope: 'teacher',
              onOpen: (item) => {
                const target = CM.notificationCenter.target(item && item.link);
                if (target.scope === 'teacher' && target.ticketId) CM.supportCenter.open(target.ticketId);
                else refresh('support');
              }
            })
          : null,
        D.button('خروج', { variant: 'ghost', small: true, onclick: () => ctx().logout() }),
        h('div', { class: 'avatar', title: name, text: String(name).trim().charAt(0) || 'م' })
      )
    );
  }

  function mobileNav() {
    const nav = h('nav', { class: 'mobile-nav', 'aria-label': 'ناوبری سریع' });
    PRIMARY_MOBILE.forEach((id) => {
      const row = viewRow(id);
      const active = state().view === id;
      nav.appendChild(
        h(
          'button',
          { type: 'button', class: active ? 'active' : '', 'aria-current': active ? 'page' : null, onclick: () => refresh(id) },
          D.icon(row[2], 19),
          h('span', { text: row[1] })
        )
      );
    });
    const inPrimary = PRIMARY_MOBILE.indexOf(state().view) >= 0;
    nav.appendChild(
      h(
        'button',
        {
          type: 'button',
          class: 'more-btn' + (inPrimary ? '' : ' active'),
          // The accessible name must contain the visible label ("بیشتر"),
          // otherwise the two disagree for screen readers and voice control.
          'aria-label': 'بیشتر — همه بخش‌های برنامه',
          'aria-controls': DRAWER_ID,
          'aria-expanded': 'false',
          'aria-current': inPrimary ? null : 'page',
          'data-drawer-trigger': 'bottom',
          onclick: function () {
            openDrawer(this);
          }
        },
        D.icon('more', 19),
        h('span', { text: 'بیشتر' })
      )
    );
    return nav;
  }

  function drawer() {
    const overlay = h('div', {
      class: 'nav-drawer-overlay',
      id: DRAWER_ID,
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': 'همه بخش‌های برنامه',
      hidden: true
    });
    const panel = h('div', { class: 'nav-drawer' });
    panel.appendChild(
      h(
        'div',
        { class: 'drawer-head' },
        h(
          'div',
          { class: 'brand drawer-brand' },
          D.logo('brand-logo on-dark', 36)
        ),
        D.iconButton('x', 'بستن منو', closeDrawer, 'drawer-close')
      )
    );
    panel.appendChild(buildNav({ onSelect: closeDrawer }));
    panel.appendChild(
      h('div', { class: 'drawer-foot' }, h('span', { class: 'mode-chip' }, D.icon('shield', 13), 'حالت سرور · پایگاه داده'))
    );
    overlay.appendChild(panel);
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) closeDrawer();
    });
    overlay.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeDrawer();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = overlay.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && root.document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && root.document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
    return overlay;
  }

  function drawerTriggers() {
    return Array.prototype.slice.call(root.document.querySelectorAll('[data-drawer-trigger]'));
  }

  function openDrawer(trigger) {
    const overlay = root.document.getElementById(DRAWER_ID);
    if (!overlay) return;
    shellState.drawerTrigger = trigger || root.document.activeElement;
    overlay.hidden = false;
    root.document.body.classList.add('nav-open');
    drawerTriggers().forEach((el) => el.setAttribute('aria-expanded', 'true'));
    const close = overlay.querySelector('.drawer-close');
    if (close) close.focus();
  }

  function closeDrawer() {
    root.document.body.classList.remove('nav-open');
    const overlay = root.document.getElementById(DRAWER_ID);
    if (overlay) overlay.hidden = true;
    drawerTriggers().forEach((el) => el.setAttribute('aria-expanded', 'false'));
    if (shellState.drawerTrigger && root.document.contains(shellState.drawerTrigger)) {
      try {
        shellState.drawerTrigger.focus();
      } catch (err) {
        /* the trigger may be gone after a re-render */
      }
    }
    shellState.drawerTrigger = null;
  }

  async function renderBody(body, view) {
    if (view === 'classes') return renderClasses(body);
    if (view === 'students') return renderStudents(body);
    if (view === 'questions') return CM.teacherQuestionBank.render(body);
    if (view === 'import') return renderImport(body);
    if (view === 'exams') return renderExams(body);
    if (view === 'exam-bank') return CM.sharedExamBank.render(body);
    if (view === 'assignments') return renderAssignments(body);
    if (view === 'grading') return renderGrading(body);
    if (view === 'analytics') return CM.analyticsPage.render(body);
    if (view === 'ai-assistant') return CM.teacherAiAssistant.render(body);
    if (view === 'games') return CM.gameBank.render(body);
    if (view === 'game-assignments') return CM.gameAssignments.render(body);
    if (view === 'game-reports') return CM.gameAssignments.renderReports(body);
    if (view === 'support') return CM.supportCenter.render(body);
    if (view === 'settings') return renderSettings(body);
    if (view === 'security') {
      // The read-only history first, then the account's own controls, so the
      // password can be changed from the security page itself.
      const history = CM.accountSecurity.render({ host: body, client: client(), scope: 'teacher' });
      body.appendChild(accountSecurityCard());
      return history;
    }
    return renderOverview(body);
  }

  // --------------------------------------------------------------- overview

  async function renderOverview(body) {
    const workspace = state().workspace || {};
    const session = state().session || {};
    const teacherName = (session.user && session.user.name) || workspace.teacherName || '';
    const greeting = teacherName ? teacherName + ' عزیز، خوش آمدید' : 'به فضای کاری خود خوش آمدید';
    const primary = { label: 'آزمون جدید', icon: 'plus', onclick: () => openExamForm(null, []) };
    const secondary = { label: 'تخصیص آزمون', icon: 'assignment', onclick: () => refresh('assignments') };

    // Paint the real, personalized LCP heading before waiting for dashboard
    // metrics. The data-backed cards replace this temporary hero after the
    // dashboard endpoint responds; auth and workspace data are already known.
    ctx().setView(body, []);
    body.appendChild(CM.dashboardView.renderHero({
      eyebrow: 'نمای کلی فضای کاری',
      greeting: greeting,
      meta: workspace.name || 'در حال بارگذاری اطلاعات فضای کاری…',
      primary: primary,
      secondary: secondary
    }));

    const dashboard = await client().get(wsPath('/dashboard'));
    const counts = dashboard.counts;
    const countsLine = [
      U.faNum(counts.classes) + ' کلاس',
      U.faNum(counts.students) + ' دانش‌آموز',
      U.faNum(counts.exams) + ' آزمون',
      U.faNum(counts.attempts) + ' شرکت در آزمون'
    ].join(' · ');
    const model = {
      eyebrow: 'نمای کلی فضای کاری',
      greeting: greeting,
      meta: (workspace.name ? workspace.name + ' — ' : '') + countsLine,
      primary: primary,
      secondary: secondary,
      stats: [
        { label: 'کلاس‌ها', value: U.faNum(counts.classes), hint: '', icon: 'school', tone: 'blue' },
        { label: 'دانش‌آموزان', value: U.faNum(counts.students), hint: '', icon: 'users', tone: 'green' },
        { label: 'سؤال‌ها', value: U.faNum(counts.questions), hint: 'در بانک سؤال', icon: 'bank', tone: 'violet' },
        { label: 'در انتظار تصحیح', value: U.faNum(counts.pendingGrading), hint: U.faNum(counts.attempts) + ' پاسخ‌برگ ثبت‌شده', icon: 'reports', tone: 'orange' }
      ],
      recentExams: dashboard.recentExams.map((exam) => ({
        title: exam.title,
        meta: [
          [exam.grade, exam.subject].filter(Boolean).join(' · ') || 'بدون پایه/درس',
          U.faNum(exam.questionCount) + ' سؤال',
          U.formatDate(exam.updatedAt)
        ].join(' · '),
        status: exam.status,
        // The row is a button, so it must do what the exams page's preview does.
        onclick: () => ctx().withBusy(null, () => previewExam(exam.id))()
      })),
      examsAction: { label: 'همه آزمون‌ها', onclick: () => refresh('exams') },
      emptyExams: { title: 'هنوز آزمونی ساخته نشده است.', text: 'از بخش آزمون‌ها یک پیش‌نویس بسازید.' },
      recentSubmissions: dashboard.recentSubmissions.map((submission) => {
        const graded = !submission.pendingManual && typeof submission.score === 'number' && typeof submission.total === 'number';
        return {
          title: submission.studentName + ' — ' + submission.examTitle,
          meta: U.formatDateTime(submission.submittedAt) + (graded ? ' · نمره ' + U.faNum(submission.score) + ' از ' + U.faNum(submission.total) : ''),
          badge: { text: submission.pendingManual ? 'در انتظار تصحیح' : 'تصحیح‌شده', tone: submission.pendingManual ? 'orange' : 'green' }
        };
      }),
      submissionsAction: { label: 'همه نتایج', onclick: () => refresh('grading') },
      emptySubmissions: { title: 'هنوز پاسخ‌برگی ثبت نشده است', text: 'پس از تخصیص یک آزمون منتشرشده به کلاس، پاسخ دانش‌آموزان اینجا نمایش داده می‌شود.' },
      pending: counts.pendingGrading > 0
        ? {
            count: counts.pendingGrading,
            title: 'پاسخ‌برگ در انتظار تصحیح',
            text: 'پاسخ‌های تشریحی تا زمانی که تصحیح نشوند در نتیجه نهایی دانش‌آموز لحاظ نمی‌شوند.',
            action: { label: 'شروع تصحیح', onclick: () => refresh('grading') }
          }
        : null,
      quick: [
        { label: 'آزمون جدید', hint: 'ساخت و انتشار آزمون', icon: 'plus', onclick: () => openExamForm(null, []) },
        { label: 'تخصیص آزمون', hint: 'ارسال آزمون به کلاس', icon: 'assignment', onclick: () => refresh('assignments') },
        { label: 'بانک سؤال', hint: 'افزودن و دسته‌بندی سؤال', icon: 'bank', onclick: () => refresh('questions') },
        { label: 'نتایج و تصحیح', hint: 'بررسی پاسخ‌برگ‌ها', icon: 'reports', onclick: () => refresh('grading') }
      ],
      mode: {
        title: 'وضعیت فضای کاری',
        badge: { text: 'متصل به سرور', tone: 'green' },
        rows: [
          ['فضای کاری', workspace.name || '—'],
          ['نقش', roleLabel(workspace.role)],
          ['شرکت در آزمون', U.faNum(counts.attempts)]
        ],
        notice: null
      }
    };
    ctx().setView(body, []);
    CM.dashboardView.render(body, model);
  }

  // ---------------------------------------------------------------- classes

  function openClassForm(klass) {
    const name = D.input({ value: klass ? klass.name : '', placeholder: 'مثلاً ششم ب' });
    // A new class starts on the grade from the teacher's own profile.
    const profileGrade = CM.teacherDefaults.grade(state().session);
    const initialGrade = klass ? klass.grade : S.GRADES.indexOf(profileGrade) >= 0 ? profileGrade : 'ششم';
    const grade = D.select(S.GRADES.map((value) => ({ value: value, label: value })), initialGrade);
    const subject = D.input({ value: klass ? klass.subject || '' : '', placeholder: 'درس اصلی (اختیاری)' });
    const m = D.modal({
      title: klass ? 'ویرایش کلاس' : 'کلاس جدید',
      subtitle: 'کلاس، دانش‌آموزان و تخصیص‌ها را به هم متصل می‌کند.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button(klass ? 'ذخیره تغییرات' : 'ساخت کلاس', {
          onclick: () => {
            if (!name.value.trim()) {
              D.toast('نام کلاس را وارد کنید.', 'error');
              return;
            }
            ctx().withBusy(null, async () => {
              const payload = { name: name.value.trim(), grade: grade.value, subject: subject.value.trim() };
              if (klass) await client().patch('/classes/' + klass.id, payload);
              else await client().post(wsPath('/classes'), payload);
              D.toast(klass ? 'کلاس به‌روزرسانی شد.' : 'کلاس ساخته شد.', 'success');
              m.close();
              refresh('classes');
            })();
          }
        })
      ]
    });
    D.append(m.body, [D.field('نام کلاس *', name), h('div', { class: 'form-grid' }, D.field('پایه تحصیلی', grade), D.field('درس اصلی', subject))]);
  }

  async function renderClasses(body) {
    // The class list is paged by the server; the roster count of each row
    // travels with the row (`studentCount`), so the table never needs a second,
    // unpaginated student list.
    const list = pagedList(wsPath('/classes'));
    const tableHost = h('div');
    const countBadge = D.badge('…', 'violet');
    let drawing = 0;
    // The one-class policy is the server's rule; this read only lets the panel
    // say so before the teacher fills in a form that would be refused. A failed
    // read leaves the action visible and the server still refuses it.
    let allowance = null;
    try {
      allowance = await client().get(wsPath('/class-allowance'));
    } catch (error) {
      allowance = null;
    }
    const newClassBtn = D.button('کلاس جدید', {
      icon: 'plus',
      disabled: allowance ? allowance.canCreateClass !== true : false,
      title: allowance && allowance.canCreateClass !== true ? 'برای هر معلم یک کلاس فعال مجاز است.' : '',
      onclick: () => openClassForm(null)
    });

    async function draw() {
      const mine = ++drawing;
      ctx().setView(tableHost, h('div', { class: 'loading', text: 'در حال بارگذاری کلاس‌ها…' }));
      let result;
      try {
        result = await list.load();
      } catch (error) {
        if (mine === drawing) ctx().setView(tableHost, ctx().errorBox((error && error.message) || 'بارگذاری فهرست کلاس‌ها ممکن نشد.'));
        return;
      }
      if (!result || mine !== drawing) return;
      countBadge.textContent = U.faNum(result.total) + ' کلاس';
      ctx().setView(
        tableHost,
        result.items.length
          ? D.dataTable({
              columns: [
                { title: 'نام', render: (row) => row.name },
                { title: 'پایه', render: (row) => row.grade || '—' },
                { title: 'درس', render: (row) => row.subject || '—' },
                { title: 'دانش‌آموز', render: (row) => U.faNum(row.studentCount || 0) },
                {
                  title: 'وضعیت',
                  render: (row) => D.badge(row.status === 'active' ? 'فعال' : 'بایگانی', row.status === 'active' ? 'green' : 'gray')
                },
                {
                  title: 'عملیات',
                  render: (row) =>
                    h(
                      'div',
                      { class: 'inline' },
                      D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => openClassForm(row) }),
                      D.button('حذف', {
                        variant: 'ghost',
                        small: true,
                        onclick: async () => {
                          const ok = await D.confirmDialog({
                            title: 'حذف کلاس',
                            message: 'کلاس «' + row.name + '» حذف شود؟ دانش‌آموزان کلاس بدون کلاس می‌مانند.',
                            danger: true,
                            confirmText: 'حذف'
                          });
                          if (!ok) return;
                          ctx().withBusy(null, async () => {
                            await client().del('/classes/' + row.id);
                            D.toast('کلاس حذف شد.', 'success');
                            // Redraw the same page instead of resetting to the
                            // first one; a page that no longer exists is
                            // clamped by the pager itself.
                            draw();
                          })();
                        }
                      })
                    )
                }
              ],
              rows: result.items
            })
          : D.emptyState('کلاسی ثبت نشده است.', 'با دکمه «کلاس جدید» شروع کنید.')
      );
      if (result.totalPages > 1) {
        tableHost.appendChild(
          D.pager({
            page: result.page,
            totalPages: result.totalPages,
            onChange: (next) => {
              list.setPage(next);
              draw();
            }
          })
        );
      }
    }

    ctx().setView(body, [
      ctx().pageHead('کلاس‌ها', 'کلاس‌های فضای کاری «' + ((state().workspace || {}).name || '—') + '» را مدیریت کنید.', [
        newClassBtn,
        D.button('مدیریت دانش‌آموزان', { variant: 'secondary', icon: 'users', onclick: () => refresh('students') })
      ]),
      allowance && allowance.canCreateClass !== true
        ? D.notice(
            allowance.legacyMultiClass
              ? 'این حساب چند کلاس دارد و همهٔ آن‌ها مانند قبل قابل مدیریت‌اند؛ ایجاد کلاس تازه به اجازهٔ مدیر کل سامانه نیاز دارد.'
              : 'برای هر معلم یک کلاس فعال مجاز است. برای ساخت کلاس بیشتر، از مدیر کل سامانه درخواست مجوز کنید.',
            'info'
          )
        : null,
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'فهرست کلاس‌ها' }), countBadge), tableHost)
    ]);
    await draw();
  }

  // --------------------------------------------------------------- students

  const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,40}$/;
  const PASSWORD_MIN = 6;

  /** Mirrors the server contract, so a mistake is caught before the request. */
  function accountProblem(usernameValue, passwordValue, requirePassword) {
    const username = String(usernameValue || '').trim().toLowerCase();
    if (!username) return 'نام کاربری را وارد کنید.';
    if (!USERNAME_PATTERN.test(username)) {
      return 'نام کاربری باید ۳ تا ۴۰ نویسه و فقط شامل حروف انگلیسی، رقم، نقطه، خط تیره و زیرخط باشد.';
    }
    const password = String(passwordValue || '');
    if (requirePassword && !password) return 'رمز عبور اولیه را وارد کنید.';
    if (password && password.length < PASSWORD_MIN) return 'رمز عبور باید حداقل ۶ نویسه باشد.';
    return '';
  }

  /** Digits only, Persian/Arabic digits normalized — the same rule the server applies. */
  function normalizeNationalCode(value) {
    return String(value || '')
      .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
      .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
      .replace(/\D/g, '');
  }

  // ------------------------------------------------------- student photo

  function photoVersion(student) {
    const value = student && student.photoUpdatedAt ? new Date(student.photoUpdatedAt).getTime() : 0;
    return Number.isFinite(value) ? value : 0;
  }

  /**
   * The private read route of the API. It carries the session cookie like any
   * other request and has no shareable public address; the version parameter
   * only busts the cache after a replacement.
   */
  function studentPhotoUrl(student, variant) {
    return (
      CM.api.baseUrl() +
      '/students/' +
      encodeURIComponent(student.id) +
      '/photo?variant=' +
      (variant || 'standardized') +
      '&v=' +
      photoVersion(student)
    );
  }

  /** The list avatar: the photo when it exists, the first letter otherwise. */
  function studentAvatar(student) {
    const fallback = () =>
      h('span', {
        class: 'student-avatar student-avatar-fallback',
        'aria-hidden': 'true',
        text: String(student.fullName || 'د').trim().charAt(0) || 'د'
      });
    if (!student.hasPhoto) return fallback();
    const img = h('img', {
      class: 'student-avatar',
      src: studentPhotoUrl(student, 'standardized'),
      alt: '',
      loading: 'lazy',
      decoding: 'async'
    });
    // A removed or unreadable photo falls back to the letter, never to a
    // broken-image icon.
    img.addEventListener('error', () => {
      if (img.parentNode) img.parentNode.replaceChild(fallback(), img);
    });
    return img;
  }

  /**
   * Reads the chosen file and checks it before it leaves the page.
   *
   * The server owns the final image: it decodes the upload and stores a
   * compressed WebP square plus a bounded reference copy (see
   * backend/src/modules/workspaces/student-photo-codec.ts). The browser only
   * verifies that the file really decodes to an image of a sane size and keeps a
   * local preview address, so a wrong pick is reported before the request
   * instead of after it. Nothing is re-encoded here: a browser canvas would be a
   * second, unverifiable copy of the same picture.
   */
  function preparePhotoFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('خواندن فایل تصویر ممکن نشد.'));
      reader.onload = () => {
        const image = new Image();
        image.onerror = () => reject(new Error('این فایل یک تصویر معتبر نیست یا خراب است.'));
        image.onload = () => {
          // The server enforces the same limits from the file header; this only
          // reports an unusable pick before a 5 MB upload travels.
          if (!CM.studentPhoto.withinPixelLimit(image.naturalWidth, image.naturalHeight)) {
            reject(new Error('ابعاد تصویر بیش از حد مجاز است؛ تصویری با ابعاد کوچک‌تر انتخاب کنید.'));
            return;
          }
          const url =
            root.URL && typeof root.URL.createObjectURL === 'function'
              ? root.URL.createObjectURL(file)
              : String(reader.result);
          resolve({
            payload: { original: { data: String(reader.result) } },
            url: url,
            size: Number(file.size) || 0,
            width: image.naturalWidth,
            height: image.naturalHeight
          });
        };
        image.src = String(reader.result);
      };
      reader.readAsDataURL(file);
    });
  }

  function openStudentPhoto(student, options) {
    // An assistant may open the photo read-only; the server keeps writes with
    // the owner/teacher roles, so the controls match that rule.
    const readOnly = !!(options && options.readOnly);
    const rules = CM.studentPhoto;
    let prepared = null;
    let previewUrl = '';
    const preview = h(
      'div',
      { class: 'photo-preview' + (student.hasPhoto ? '' : ' is-empty') },
      student.hasPhoto
        ? h('img', { src: studentPhotoUrl(student, 'standardized'), alt: 'عکس ' + student.fullName })
        : h('span', { class: 'photo-preview-empty', text: 'بدون عکس' })
    );
    // What the user is looking at, and what the server will store. It is also
    // where a failure is reported, so the dialog never looks frozen.
    const photoState = h('p', {
      class: 'photo-state small muted',
      text: student.hasPhoto ? 'عکس فعلی دانش‌آموز؛ نسخهٔ فشردهٔ سرور.' : 'هنوز عکسی ثبت نشده است.'
    });
    const setPhotoState = (text, tone) => {
      photoState.textContent = text;
      photoState.className = 'photo-state small' + (tone ? ' photo-state-' + tone : ' muted');
    };
    const showPreview = (url) => {
      preview.textContent = '';
      preview.className = 'photo-preview';
      preview.appendChild(h('img', { src: url, alt: 'پیش‌نمایش عکس ' + student.fullName }));
    };
    const file = D.input({
      type: 'file',
      accept: rules.ACCEPTED_MIME.join(','),
      'aria-label': 'انتخاب تصویر دانش‌آموز'
    });
    // A checkbox is not a text field: it must not carry the `.input` class,
    // which stretches it to the whole row and squeezes the consent sentence
    // into a one-letter column that also overflows the dialog sideways.
    const consent = h('input', {
      type: 'checkbox',
      class: 'photo-consent-box',
      'aria-label': 'تأیید رضایت برای بارگذاری عکس'
    });
    const prompt = D.textarea({ rows: 4, readonly: 'readonly', dir: 'auto', value: rules.STANDARD_PROMPT });
    // ------------------------------------------------------ upload progress
    // The strip reports the bytes the browser really sent (see
    // src/core/photo-upload.js and the XHR path in src/core/api.js). It stays
    // hidden until a photo is chosen, so the dialog looks unchanged when idle.
    const progressFill = h('span', { class: 'photo-upload-fill' });
    const progressPercent = h('span', { class: 'photo-upload-percent' });
    const progressSizes = h('span', { class: 'photo-upload-sizes' });
    const progressStatus = h('p', { class: 'photo-upload-status', role: 'status', 'aria-live': 'polite' });
    const progressTrack = h(
      'div',
      {
        class: 'photo-upload-track',
        role: 'progressbar',
        'aria-label': 'پیشرفت بارگذاری عکس',
        'aria-valuemin': '0',
        'aria-valuemax': '100'
      },
      progressFill
    );
    const cancelButton = D.button('لغو بارگذاری', { variant: 'ghost', small: true, onclick: () => upload.cancel() });
    const progressBox = h(
      'div',
      { class: 'photo-upload', hidden: 'hidden' },
      h('div', { class: 'photo-upload-head' }, progressStatus, h('span', { class: 'photo-upload-meta' }, progressPercent, progressSizes)),
      progressTrack,
      h('div', { class: 'photo-upload-foot' }, cancelButton)
    );
    const renderProgress = (state) => {
      const view = CM.photoUpload.describe(state);
      const phase = (state && state.phase) || 'idle';
      progressBox.hidden = phase === 'idle';
      progressBox.className = 'photo-upload is-' + phase;
      progressFill.style.width = view.width + '%';
      progressPercent.textContent = view.percentText;
      progressSizes.textContent = view.sizeText;
      progressStatus.textContent = view.message;
      if (view.percentText) progressTrack.setAttribute('aria-valuenow', String(view.width));
      else progressTrack.removeAttribute('aria-valuenow');
      cancelButton.hidden = !(phase === 'uploading' || phase === 'sent');
    };
    // One upload at a time: the controller hands back the running promise, so a
    // repeated click can never start a second request.
    const upload = CM.photoUpload.create({
      onChange: renderProgress,
      send: (hooks) => client().putWithProgress('/students/' + student.id + '/photo', prepared.payload, hooks)
    });

    const saveLabel = student.hasPhoto ? 'جایگزینی عکس' : 'ذخیره عکس';
    const saveButton = readOnly ? null : D.button(saveLabel, { disabled: 'disabled', onclick: () => startUpload() });
    const setButtonLabel = (text) => {
      const span = saveButton && saveButton.querySelector ? saveButton.querySelector('span') : null;
      if (span) span.textContent = text;
      else if (saveButton) saveButton.textContent = text;
    };
    // The whole form is locked while the photo travels: a second upload or a
    // delete cannot start behind it, and the button says what is happening.
    const setFormBusy = (busy) => {
      if (saveButton) D.setBusy(saveButton, busy || !prepared);
      setButtonLabel(busy ? 'در حال بارگذاری...' : saveLabel);
      file.disabled = busy;
      consent.disabled = busy;
      if (deleteButton) deleteButton.disabled = busy;
    };

    function startUpload() {
      if (!prepared) {
        D.toast('ابتدا یک تصویر انتخاب کنید.', 'error');
        return;
      }
      if (!consent.checked) {
        D.toast('برای بارگذاری عکس، تأیید رضایت را علامت بزنید.', 'error');
        consent.focus();
        return;
      }
      if (upload.busy()) return;
      setFormBusy(true);
      upload
        .start({ size: prepared.size })
        .then(() => {
          D.toast(student.hasPhoto ? 'عکس دانش‌آموز جایگزین شد.' : 'عکس دانش‌آموز ذخیره شد.', 'success');
          if (previewUrl && root.URL && root.URL.revokeObjectURL) root.URL.revokeObjectURL(previewUrl);
          m.close();
          refresh('students');
        })
        .catch((error) => {
          // The dialog stays open with the chosen image, so the teacher can
          // retry or pick another file instead of starting over.
          setPhotoState((error && error.message) || 'ذخیرهٔ عکس ممکن نشد.', 'error');
          D.toast((error && error.message) || 'ذخیرهٔ عکس ممکن نشد.', 'error');
        })
        .finally(() => setFormBusy(false));
    }

    const deleteButton =
      !readOnly && student.hasPhoto
        ? D.button('حذف عکس', {
            variant: 'ghost',
            onclick: async () => {
              const ok = await D.confirmDialog({
                title: 'حذف عکس دانش‌آموز',
                message: 'عکس «' + student.fullName + '» حذف شود؟ هر دو نسخهٔ ذخیره‌شده (مربعی و مرجع) پاک می‌شوند.',
                confirmText: 'حذف عکس',
                danger: true
              });
              if (!ok) return;
              ctx().withBusy(null, async () => {
                await client().del('/students/' + student.id + '/photo');
                D.toast('عکس دانش‌آموز حذف شد.', 'success');
                m.close();
                refresh('students');
              })();
            }
          })
        : null;

    const m = D.modal({
      title: 'عکس دانش‌آموز — ' + student.fullName,
      subtitle: 'عکس خصوصی است و فقط برای معلمان همین فضای کاری نمایش داده می‌شود؛ نشانی عمومی ندارد.',
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() }), deleteButton, saveButton].filter(Boolean)
    });

    file.addEventListener('change', () => {
      const chosen = file.files && file.files[0];
      if (!chosen) return;
      const check = rules.validateFile(chosen);
      prepared = null;
      renderProgress({ phase: 'idle' });
      if (saveButton) saveButton.disabled = true;
      if (!check.ok) {
        setPhotoState(check.message, 'error');
        D.toast(check.message, 'error');
        return;
      }
      // Reading and decoding a 5 MB file is not instant: show that it is working
      // instead of leaving the previous state on screen.
      preview.className = 'photo-preview is-loading';
      setPhotoState('در حال خواندن تصویر…');
      D.setBusy(saveButton, true);
      preparePhotoFile(chosen)
        .then((result) => {
          if (previewUrl && root.URL && typeof root.URL.revokeObjectURL === 'function') {
            root.URL.revokeObjectURL(previewUrl);
          }
          previewUrl = result.url;
          prepared = result;
          showPreview(result.url);
          renderProgress({ phase: 'ready', size: result.size });
          setPhotoState(
            'آمادهٔ ذخیره: ' +
              rules.formatBytes(result.size) +
              ' — سرور نسخهٔ مربعی ۵۱۲ پیکسلی و یک نسخهٔ مرجع کوچک‌شده می‌سازد.',
            'ready'
          );
        })
        .catch((error) => {
          prepared = null;
          renderProgress({ phase: 'idle' });
          preview.className = 'photo-preview' + (student.hasPhoto ? '' : ' is-empty');
          setPhotoState((error && error.message) || 'خواندن تصویر ممکن نشد.', 'error');
          D.toast((error && error.message) || 'خواندن تصویر ممکن نشد.', 'error');
        })
        .finally(() => D.setBusy(saveButton, !prepared));
    });

    D.append(m.body, [
      h(
        'div',
        { class: 'photo-row' },
        h('div', { class: 'photo-figure' }, preview, photoState),
        h(
          'div',
          { class: 'photo-side' },
          readOnly
            ? h('p', { class: 'muted small', text: 'شما اجازهٔ مشاهده دارید؛ تغییر یا حذف عکس فقط توسط مالک یا معلم فضای کاری انجام می‌شود.' })
            : [
                D.field(
                  'انتخاب تصویر (JPEG، PNG یا WebP تا ۵ مگابایت)',
                  file,
                  'تصویر پیش از ذخیره در سرور فشرده می‌شود: نسخهٔ مربعی ۵۱۲ پیکسلی برای پروفایل و یک نسخهٔ مرجع کوچک‌شده؛ متادیتا و اطلاعات مکانی حذف می‌شوند.'
                ),
                h('label', { class: 'photo-consent' }, consent, h('span', { text: rules.CONSENT_TEXT }))
              ]
        )
      ),
      progressBox,
      h('div', { class: 'card-head' }, h('h3', { text: 'پرامپت استانداردسازی عکس' }),
        D.button('کپی پرامپت', {
          variant: 'ghost',
          small: true,
          icon: 'copy',
          onclick: () => {
            if (root.navigator && root.navigator.clipboard && root.navigator.clipboard.writeText) {
              root.navigator.clipboard.writeText(prompt.value)
                .then(() => D.toast('پرامپت کپی شد.', 'success'))
                .catch(() => D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب کنید.', 'warn'));
            } else {
              D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب کنید.', 'warn');
            }
          }
        })),
      D.notice('این پرامپت فقط متن راهنماست و در برنامه اجرا نمی‌شود؛ پردازش تصویر با هوش مصنوعی در این نسخه انجام نمی‌شود.', 'info'),
      prompt
    ]);
  }

  /**
   * The student profile: identity, photograph, class membership and the
   * academic summary the server keeps for this workspace. The photo bytes stay
   * behind the authenticated image route; this view reads the profile record,
   * so a teacher of another workspace is refused by the server.
   */
  function openStudentProfile(student, classes) {
    const manager = ['owner', 'teacher'].includes((state().workspace || {}).role);
    const bodyHost = h('div', { class: 'profile-loading' });
    const skeletonLine = (extra) => h('span', { class: 'skeleton skeleton-line' + (extra ? ' ' + extra : '') });
    const showLoading = () => {
      bodyHost.className = 'profile-loading';
      bodyHost.textContent = '';
      D.append(bodyHost, [
        h(
          'div',
          { class: 'photo-row' },
          h('div', { class: 'photo-preview is-loading' }),
          h('div', { class: 'photo-side' }, skeletonLine('skeleton-title'), skeletonLine(), skeletonLine('skeleton-short'))
        ),
        h('p', { class: 'small muted', role: 'status', text: 'در حال بارگذاری پروفایل…' })
      ]);
    };
    const showError = (error) => {
      bodyHost.className = '';
      bodyHost.textContent = '';
      D.append(bodyHost, [
        D.notice((error && error.message) || 'بارگذاری پروفایل ممکن نشد.', 'error'),
        h(
          'div',
          { class: 'btn-row' },
          D.button('تلاش دوباره', { variant: 'secondary', icon: 'refresh', onclick: () => load() })
        )
      ]);
    };
    const m = D.modal({
      title: 'پروفایل دانش‌آموز',
      subtitle: 'اطلاعات هویتی و تحصیلی دانش‌آموز در فضای کاری شما',
      wide: true,
      footer: [
        D.button('بستن', { variant: 'ghost', onclick: () => m.close() }),
        manager
          ? D.button('ویرایش', { variant: 'secondary', onclick: () => { m.close(); openStudentForm(student, classes); } })
          : null,
        manager
          ? D.button(student.hasPhoto ? 'مدیریت عکس' : 'افزودن عکس', { variant: 'secondary', icon: 'upload', onclick: () => { m.close(); openStudentPhoto(student); } })
          : null
      ].filter(Boolean)
    });
    m.body.appendChild(bodyHost);

    function load() {
      showLoading();
      ctx().withBusy(null, async () => {
      try {
        const profile = await client().get('/students/' + student.id + '/profile');
        const academic = profile.academic || {};
        const average = academic.averagePercent != null ? U.faNum(academic.averagePercent) + '٪' : '—';
        const stat = (label, value) =>
          h('div', { class: 'stat-card' },
            h('div', { class: 'stat-body' },
              h('span', { class: 'stat-label', text: label }),
              h('span', { class: 'stat-value', text: value })
            ));
        const details = h('dl', { class: 'kv' },
          h('dt', { text: 'کد ملی' }), h('dd', { class: 'mono', dir: 'ltr', text: profile.nationalCodeMasked || 'ثبت‌نشده' }),
          h('dt', { text: 'کد دانش‌آموزی' }), h('dd', { class: 'mono', dir: 'ltr', text: profile.code || '—' }),
          h('dt', { text: 'کلاس' }), h('dd', { text: profile.className || '—' }),
          h('dt', { text: 'وضعیت' }), h('dd', null, D.badge(profile.status === 'active' ? 'فعال' : 'غیرفعال', profile.status === 'active' ? 'green' : 'gray')),
          h('dt', { text: 'آخرین ورود' }), h('dd', { text: profile.lastLoginAt ? U.formatDateTime(profile.lastLoginAt) : '—' })
        );
        bodyHost.classList.remove('loading');
        bodyHost.textContent = '';
        D.append(bodyHost, [
          h('div', { class: 'photo-row' },
            h('div', { class: 'photo-figure' },
              h('div', { class: 'photo-preview' + (profile.hasPhoto ? '' : ' is-empty') },
                profile.hasPhoto
                  ? h('img', {
                      src: studentPhotoUrl(profile, 'standardized'),
                      alt: 'عکس ' + profile.fullName,
                      loading: 'lazy',
                      decoding: 'async'
                    })
                  : h('span', { class: 'photo-preview-empty', text: 'بدون عکس' })
              ),
              h('p', {
                class: 'photo-state small muted',
                text: profile.hasPhoto ? 'عکس خصوصی؛ فقط برای اعضای این فضای کاری.' : 'هنوز عکسی ثبت نشده است.'
              })
            ),
            h('div', { class: 'photo-side' },
              h('h3', { text: profile.fullName }),
              h('p', { class: 'muted small', text: 'فضای کاری: ' + (profile.workspaceName || '—') }),
              details,
              manager
                ? D.button(profile.hasPhoto ? 'مدیریت عکس' : 'افزودن عکس', { variant: 'secondary', small: true, icon: 'upload', onclick: () => { m.close(); openStudentPhoto(profile); } })
                : D.button('مشاهده عکس', { variant: 'secondary', small: true, icon: 'eye', onclick: () => { m.close(); openStudentPhoto(profile, { readOnly: true }); } })
            )
          ),
          h('div', { class: 'stat-grid' },
            stat('آزمون‌ها', U.faNum(academic.attempts || 0)),
            stat('ارسال‌شده', U.faNum(academic.submitted || 0)),
            stat('تصحیح‌شده', U.faNum(academic.graded || 0)),
            stat('میانگین', average)
          ),
          ctx().infoBox('عکس و اطلاعات هویتی فقط برای اعضای مجاز همین فضای کاری نمایش داده می‌شود؛ کد ملی کامل در فایل خروجی نوشته نمی‌شود.')
        ]);
        } catch (error) {
          showError(error);
        }
      })();
    }
    load();
  }

  function openStudentForm(student, classes) {
    // A student always belongs to a class, so the form cannot open before one
    // exists — the same rule the server enforces.
    if (!classes.length) {
      D.toast('ابتدا یک کلاس بسازید؛ ثبت دانش‌آموز بدون کلاس ممکن نیست.', 'error');
      return;
    }
    const name = D.input({ value: student ? student.fullName : '', placeholder: 'نام و نام خانوادگی' });
    // The teacher's own default class preselects a new student; an existing
    // student always opens on their real class.
    const defaultClassId = student ? student.classId || '' : CM.teacherDefaults.resolveClass(classes, state().session);
    // The API never returns the stored code, only its mask, so an existing
    // student's field starts empty: leaving it empty keeps the current code.
    const nationalCode = D.input({
      value: '',
      placeholder: student ? 'برای تغییر کد ملی، کد جدید را وارد کنید' : 'کد ملی ۱۰ رقمی',
      dir: 'ltr',
      inputmode: 'numeric',
      maxlength: '14',
      autocomplete: 'off',
      spellcheck: 'false'
    });
    const password = D.input({ type: 'password', placeholder: 'حداقل ۶ نویسه', dir: 'ltr', autocomplete: 'new-password' });
    // No «بدون کلاس» entry: the class is part of the account, not an optional
    // label, and the server refuses a student without one.
    const classSelect = D.select(
      classes.map((row) => ({ value: row.id, label: row.name })),
      defaultClassId || classes[0].id
    );
    const status = D.select([{ value: 'active', label: 'فعال' }, { value: 'inactive', label: 'غیرفعال' }], student ? student.status : 'active');
    const m = D.modal({
      title: student ? 'ویرایش دانش‌آموز' : 'دانش‌آموز جدید',
      subtitle: student
        ? 'کد ملی هویت سراسری دانش‌آموز است؛ تغییر آن شناسه داخلی و سوابق آزمون را تغییر نمی‌دهد. رمز قابل مشاهده نیست و فقط بازنشانی می‌شود.'
        : 'دانش‌آموز با کد ملی و رمز عبور وارد می‌شود؛ یک حساب سراسری برای همه معلمان.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        student ? D.button('بازنشانی رمز', { variant: 'ghost', onclick: () => { m.close(); openResetPassword(student); } }) : null,
        D.button(student ? 'ذخیره تغییرات' : 'ساخت حساب دانش‌آموز', {
          onclick: () => {
            if (!name.value.trim()) {
              D.toast('نام دانش‌آموز را وارد کنید.', 'error');
              name.focus();
              return;
            }
            const code = normalizeNationalCode(nationalCode.value);
            if (!code && !student) {
              D.toast('کد ملی را وارد کنید.', 'error');
              nationalCode.focus();
              return;
            }
            if (code && !CM.teacherDefaults.isValidNationalCode(code)) {
              D.toast('کد ملی وارد‌شده معتبر نیست؛ ۱۰ رقم با رقم کنترلی درست لازم است.', 'error');
              nationalCode.focus();
              return;
            }
            if (!student && String(password.value || '').length < PASSWORD_MIN) {
              D.toast('رمز عبور باید حداقل ۶ نویسه باشد.', 'error');
              password.focus();
              return;
            }
            if (!classSelect.value) {
              D.toast('انتخاب کلاس الزامی است.', 'error');
              classSelect.focus();
              return;
            }
            ctx().withBusy(null, async () => {
              // An empty field means "keep the current national code": the API
              // only re-keys the identity when the key is present.
              const payload = { fullName: name.value.trim(), classId: classSelect.value };
              if (code) payload.nationalCode = code;
              if (student) {
                payload.status = status.value;
                await client().patch('/students/' + student.id, payload);
                CM.teacherDefaults.persist(client(), payload.classId, state().session);
                D.toast('حساب دانش‌آموز به‌روزرسانی شد.', 'success');
                m.close();
                refresh('students');
                return;
              }
              payload.password = password.value;
              const created = await client().post(wsPath('/students'), payload);
              CM.teacherDefaults.persist(client(), payload.classId, state().session);
              m.close();
              const done = D.modal({ title: 'حساب دانش‌آموز ساخته شد', footer: [D.button('فهمیدم', { onclick: () => done.close() })] });
              D.append(done.body, [
                ctx().infoBox('کد ملی ثبت‌شده: ' + (created.nationalCodeMasked || '—') + ' — رمز عبور همان است که وارد کردید.'),
                h('p', {
                  class: 'muted',
                  text: 'کد ملی هویت سراسری دانش‌آموز است و رمز فقط به‌صورت هش ذخیره می‌شود؛ در صورت فراموشی از «بازنشانی رمز» استفاده کنید.'
                })
              ]);
              refresh('students');
            })();
          }
        })
      ].filter(Boolean)
    });
    D.append(m.body, [
      D.field('نام دانش‌آموز *', name),
      student
        ? h(
            'div',
            { class: 'form-grid' },
            D.field(
              'کد ملی',
              nationalCode,
              'کد ملی فعلی فقط به‌صورت ماسک‌شده (' + (student.nationalCodeMasked || 'ثبت‌نشده') + ') نمایش داده می‌شود. برای تغییر، کد جدید را وارد کنید؛ خالی گذاشتن این فیلد کد فعلی را حفظ می‌کند.'
            ),
            D.field('وضعیت حساب', status)
          )
        : h(
            'div',
            { class: 'form-grid' },
            D.field('کد ملی *', nationalCode, '۱۰ رقم؛ هویت سراسری دانش‌آموز و یکتا در کل سامانه.'),
            D.field('رمز عبور اولیه *', D.passwordToggle(password), 'حداقل ۶ نویسه؛ دکمه «نمایش» رمز را فقط هنگام نگه‌داشتن نشان می‌دهد.')
          ),
      D.field('کلاس *', classSelect, 'دانش‌آموز همیشه در یک کلاس ثبت می‌شود؛ آزمون و بازی کلاس‌محور از همین کلاس استفاده می‌کند.')
    ].filter(Boolean));
  }

  function openResetPassword(student) {
    const password = D.input({ type: 'password', placeholder: 'رمز عبور جدید', dir: 'ltr', autocomplete: 'new-password' });
    const m = D.modal({
      title: 'بازنشانی رمز عبور',
      subtitle: 'دانش‌آموز: ' + student.fullName + ' — کد ملی: ' + (student.nationalCode || student.nationalCodeMasked || 'ثبت‌نشده'),
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('ثبت رمز جدید', {
          onclick: () => {
            if (String(password.value || '').length < PASSWORD_MIN) {
              D.toast('رمز عبور باید حداقل ۶ نویسه باشد.', 'error');
              password.focus();
              return;
            }
            ctx().withBusy(null, async () => {
              await client().post('/students/' + student.id + '/credentials/reset', { password: password.value });
              m.close();
              D.toast('رمز عبور تغییر کرد؛ ورودهای قبلی دانش‌آموز بسته شد.', 'success');
              refresh('students');
            })();
          }
        })
      ]
    });
    D.append(m.body, [
      D.field('رمز عبور جدید *', D.passwordToggle(password), 'دانش‌آموز با همین رمز وارد می‌شود. رمز فعلی قابل بازیابی یا نمایش نیست.'),
      ctx().infoBox('با ثبت رمز جدید، همه نشست‌های باز دانش‌آموز بسته می‌شود و باید دوباره وارد شود.')
    ]);
  }

  async function toggleStudentStatus(student) {
    const next = student.status === 'active' ? 'inactive' : 'active';
    if (next === 'inactive') {
      const ok = await D.confirmDialog({
        title: 'غیرفعال کردن حساب',
        message: 'حساب «' + student.fullName + '» غیرفعال شود؟',
        detail: 'دانش‌آموز بلافاصله از حساب خارج می‌شود و تا فعال‌سازی دوباره نمی‌تواند وارد شود.',
        danger: true,
        confirmText: 'غیرفعال کن'
      });
      if (!ok) return;
    }
    ctx().withBusy(null, async () => {
      const payload = { fullName: student.fullName, status: next };
      // An account created before the class rule may still have no class; it is
      // left untouched here so a status change never demands a class silently.
      if (student.classId) payload.classId = student.classId;
      await client().patch('/students/' + student.id, payload);
      D.toast(next === 'active' ? 'حساب دانش‌آموز فعال شد.' : 'حساب غیرفعال شد و دسترسی او بسته شد.', 'success');
      refresh('students');
    })();
  }

  /**
   * Bulk student import from the same CSV the offline workspace reads. Every
   * row becomes a global student account identified by its national code; the
   * legacy teacher-chosen username path is never used for new students. A row
   * may carry its own password, otherwise the teacher-supplied default is used.
   * The server validates every row again, reports per-row errors and creates
   * the rest.
   */
  const IMPORT_CSV_COLUMNS = ['کد دانش‌آموزی', 'نام', 'نام خانوادگی', 'کد ملی', 'رمز عبور'];
  const IMPORT_CSV_SAMPLE = [
    ['ST100001', 'زهرا', 'محمدی', '0012345679', 'Student123'],
    ['ST100002', 'رضا', 'کریمی', '0071234561', '']
  ];

  /** The downloadable template: header plus two example rows. */
  function importCsvTemplate() {
    return toCsv([IMPORT_CSV_COLUMNS].concat(IMPORT_CSV_SAMPLE));
  }

  function openImportCsv(classes) {
    if (!classes.length) {
      D.toast('ابتدا یک کلاس بسازید.', 'error');
      return;
    }
    const classSelect = D.select(
      classes.map((row) => ({ value: row.id, label: row.name })),
      CM.teacherDefaults.resolveClass(classes, state().session) || classes[0].id
    );
    const file = D.input({ type: 'file', accept: '.csv,text/csv' });
    const defaultPassword = D.input({ type: 'password', placeholder: 'حداقل ۶ نویسه', dir: 'ltr', autocomplete: 'new-password' });
    const preview = h('div', { class: 'notice', text: 'ستون‌های لازم: «کد دانش‌آموزی، نام، نام خانوادگی، کد ملی»؛ «رمز عبور» اختیاری است و در نبود آن رمز پیش‌فرض اعمال می‌شود. ردیف عنوان اختیاری است.' });
    const resultHost = h('div');
    const importBtn = D.button('بررسی و افزودن', { variant: 'secondary', icon: 'upload', disabled: true });
    let parsedRows = [];

    function passwordFor(row) {
      return String(row.password || '') || defaultPassword.value;
    }

    function fullNameOf(row) {
      return (String(row.firstName || '') + ' ' + String(row.lastName || '')).trim();
    }

    function nationalCodeFor(row) {
      return CM.Service.normalizeNationalCode(row.nationalCode || '');
    }

    function issuesOf() {
      const issues = [];
      const seen = new Set();
      parsedRows.forEach((row, index) => {
        const nationalCode = nationalCodeFor(row);
        if (!fullNameOf(row)) issues.push({ row: index + 1, message: 'نام دانش‌آموز خالی است.' });
        else if (!nationalCode) issues.push({ row: index + 1, message: 'کد ملی ندارد؛ ستون «کد ملی» را پر کنید.' });
        else if (!CM.Service.isValidNationalCode(nationalCode)) issues.push({ row: index + 1, message: 'کد ملی معتبر نیست؛ ۱۰ رقم با رقم کنترلی درست لازم است.' });
        else if (seen.has(nationalCode)) issues.push({ row: index + 1, message: 'این کد ملی در همین فایل تکرار شده است.' });
        else if (!passwordFor(row)) issues.push({ row: index + 1, message: 'رمز عبور ندارد؛ ستون رمز یا رمز پیش‌فرض را وارد کنید.' });
        else if (passwordFor(row).length < PASSWORD_MIN) issues.push({ row: index + 1, message: 'رمز عبور باید حداقل ۶ نویسه باشد.' });
        seen.add(nationalCode);
      });
      return issues;
    }

    function refreshPreview() {
      resultHost.textContent = '';
      if (!parsedRows.length) {
        importBtn.disabled = true;
        return;
      }
      const issues = issuesOf();
      importBtn.disabled = false;
      const sample = parsedRows.slice(0, 4).map((row) => {
        const nationalCode = nationalCodeFor(row);
        return h('li', { text: (row.studentCode || '—') + ' · ' + (fullNameOf(row) || '—') + ' · ' + (nationalCode ? 'کد ملی ***' + nationalCode.slice(-4) : 'بدون کد ملی') });
      });
      D.append(preview, [
        D.notice(U.faNum(parsedRows.length) + ' ردیف خوانده شد' + (issues.length ? ' · ' + U.faNum(issues.length) + ' ردیف نیازمند اصلاح' : '') + '.', issues.length ? 'warn' : 'ok'),
        h('ul', { class: 'small muted', style: { paddingRight: '18px' } }, sample)
      ]);
      if (issues.length) {
        resultHost.appendChild(h('div', { class: 'small muted', text: issues.slice(0, 5).map((entry) => 'ردیف ' + U.faNum(entry.row) + ': ' + entry.message).join(' | ') }));
      }
    }

    file.addEventListener('change', async () => {
      preview.textContent = '';
      resultHost.textContent = '';
      parsedRows = [];
      importBtn.disabled = true;
      const chosen = file.files && file.files[0];
      if (!chosen) return;
      if (chosen.size > 2 * 1024 * 1024) {
        preview.appendChild(D.notice('حجم فایل بیش از ۲ مگابایت است.', 'error'));
        return;
      }
      try {
        parsedRows = CM.Service.parseStudentsCsv(await D.readFileText(chosen));
        if (!parsedRows.length) {
          preview.appendChild(D.notice('هیچ ردیف معتبری در فایل پیدا نشد.', 'error'));
          return;
        }
        refreshPreview();
      } catch (error) {
        preview.appendChild(D.notice('خواندن فایل ممکن نشد: ' + error.message, 'error'));
      }
    });
    defaultPassword.addEventListener('input', refreshPreview);

    importBtn.addEventListener('click', () => {
      if (!parsedRows.length) return;
      if (!defaultPassword.value && parsedRows.some((row) => !String(row.password || ''))) {
        D.toast('برای ردیف‌های بدون رمز، رمز پیش‌فرض را وارد کنید.', 'error');
        defaultPassword.focus();
        return;
      }
      const students = parsedRows.map((row) => ({
        fullName: fullNameOf(row),
        code: String(row.studentCode || '').trim(),
        nationalCode: nationalCodeFor(row),
        password: passwordFor(row),
        classId: classSelect.value
      }));
      ctx().withBusy(importBtn, async () => {
        resultHost.textContent = '';
        try {
          const result = await client().post(wsPath('/students/import'), { students: students });
          const issues = Array.isArray(result.errors) ? result.errors : [];
          resultHost.appendChild(D.notice(
            U.faNum(result.created) + ' دانش‌آموز افزوده شد' + (issues.length ? ' · ' + U.faNum(issues.length) + ' ردیف افزوده نشد' : '') + '.',
            result.created ? 'ok' : 'warn'
          ));
          if (issues.length) {
            resultHost.appendChild(h('div', { class: 'small muted', text: issues.slice(0, 5).map((entry) => 'ردیف ' + U.faNum(entry.row) + ': ' + entry.message).join(' | ') }));
          }
          D.toast(result.created ? 'ورود فهرست دانش‌آموزان انجام شد.' : 'هیچ ردیفی افزوده نشد.', result.created ? 'success' : 'error');
          if (result.created) refresh('students');
        } catch (error) {
          resultHost.appendChild(D.notice(error.message || 'ورود فهرست انجام نشد.', 'error'));
        }
      })();
    });

    const m = D.modal({
      title: 'ورود فهرست دانش‌آموزان از CSV',
      subtitle: 'هر ردیف یک حساب دانش‌آموز می‌سازد؛ ردیف‌های نامعتبر یا تکراری گزارش می‌شوند و بقیه افزوده می‌شوند.',
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() }), importBtn]
    });
    D.append(m.body, [
      D.field('کلاس مقصد', classSelect),
      D.field('فایل CSV', file),
      h('div', { class: 'btn-row' },
        D.button('دانلود قالب CSV', {
          variant: 'ghost',
          small: true,
          icon: 'download',
          onclick: () => D.downloadFile('xdars-students-template.csv', importCsvTemplate(), 'text/csv')
        })),
      D.field('رمز عبور پیش‌فرض', D.passwordToggle(defaultPassword), 'برای ردیف‌هایی که ستون رمز عبور ندارند؛ حداقل ۶ نویسه.'),
      preview,
      resultHost
    ]);
  }

  /**
   * Removes the student from THIS teacher's workspace only. The global account,
   * the other teachers' memberships and every exam/answer/grade record stay;
   * the teacher is told that before the destructive action is confirmed.
   */
  async function removeStudentFromWorkspace(student) {
    const ok = await D.confirmDialog({
      title: 'حذف دانش‌آموز از فضای کاری',
      message: 'دانش‌آموز «' + student.fullName + '» از فهرست و کلاس‌های شما حذف شود؟',
      detail:
        'حساب اصلی دانش‌آموز حذف نمی‌شود؛ ارتباط او با معلمان دیگر و آزمون‌ها و نمراتش دست‌نخورده می‌ماند. سوابق مربوط به شما بایگانی می‌شود.',
      danger: true,
      confirmText: 'حذف از فضای کاری'
    });
    if (!ok) return;
    ctx().withBusy(null, async () => {
      try {
        await client().del('/students/' + student.id);
        D.toast('دانش‌آموز از فضای کاری شما حذف شد؛ حساب اصلی و سوابق دیگر معلمان حفظ شد.', 'success');
        refresh('students');
      } catch (error) {
        D.toast((error && error.message) || 'حذف دانش‌آموز ممکن نشد.', 'error');
      }
    })();
  }

  async function renderStudents(body) {
    // Classes feed the filter and the forms, so they are read in full (paged in
    // the background); the roster itself is paged by the server.
    const classes = await allPages(wsPath('/classes'));
    const classMap = new Map(classes.map((row) => [row.id, row.name]));
    // Viewing a profile or a photo is a member action; changing identity,
    // credentials or membership stays with the owner/teacher roles.
    const manager = ['owner', 'teacher'].includes((state().workspace || {}).role);
    // The teacher's grade/class preference preselects the filter; choosing
    // another class is always allowed and becomes the new default.
    const defaultClassId = CM.teacherDefaults.resolveClass(classes, state().session);
    const filter = D.select(
      [{ value: '', label: 'همه کلاس‌ها' }].concat(classes.map((row) => ({ value: row.id, label: row.name }))),
      defaultClassId
    );
    const tableHost = h('div');
    const countBadge = D.badge('…', 'violet');
    // The roster is paged by the server: only the current page is in the DOM,
    // and a filter change restarts at page 1.
    const list = pagedList(wsPath('/students'));
    list.setParams({ classId: defaultClassId });
    let drawing = 0;

    async function drawTable() {
      const mine = ++drawing;
      ctx().setView(tableHost, h('div', { class: 'loading', text: 'در حال بارگذاری دانش‌آموزان…' }));
      let result;
      try {
        result = await list.load();
      } catch (error) {
        if (mine === drawing) ctx().setView(tableHost, ctx().errorBox((error && error.message) || 'بارگذاری فهرست دانش‌آموزان ممکن نشد.'));
        return;
      }
      // A newer page or filter request already replaced this answer.
      if (!result || mine !== drawing) return;
      countBadge.textContent = U.faNum(result.total) + ' نفر';
      const rows = result.items;
      ctx().setView(
        tableHost,
        rows.length
          ? D.dataTable({
              columns: [
                {
                  title: 'نام',
                  render: (row) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'student-cell student-cell-link',
                        title: 'نمایش پروفایل ' + row.fullName,
                        onclick: () => openStudentProfile(row, classes)
                      },
                      studentAvatar(row),
                      h('div', null, h('span', { class: 'row-title', text: row.fullName }), h('span', { class: 'sub', text: row.code }))
                    )
                },
                {
                  title: 'کد ملی',
                  // The full code is visible to the teacher who may manage this
                  // student; the API returns it only on an authorized workspace
                  // read, never on a public or student response.
                  render: (row) => h('span', { class: 'mono', dir: 'ltr', text: row.nationalCode || row.nationalCodeMasked || 'ثبت‌نشده' })
                },
                { title: 'کلاس', render: (row) => classMap.get(row.classId) || '—' },
                {
                  title: 'وضعیت',
                  render: (row) => D.badge(row.status === 'active' ? 'فعال' : 'غیرفعال', row.status === 'active' ? 'green' : 'gray')
                },
                { title: 'آخرین ورود', render: (row) => (row.lastLoginAt ? U.formatDateTime(row.lastLoginAt) : '—') },
                {
                  title: 'عملیات',
                  render: (row) =>
                    h(
                      'div',
                      { class: 'inline' },
                      D.button('پروفایل', { variant: 'ghost', small: true, icon: 'eye', onclick: () => openStudentProfile(row, classes) }),
                      manager ? D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => openStudentForm(row, classes) }) : null,
                      manager ? D.button('عکس', { variant: 'ghost', small: true, onclick: () => openStudentPhoto(row) }) : null,
                      manager ? D.button('بازنشانی رمز', { variant: 'ghost', small: true, onclick: () => openResetPassword(row) }) : null,
                      manager
                        ? D.button(row.status === 'active' ? 'غیرفعال' : 'فعال', {
                            variant: 'ghost',
                            small: true,
                            onclick: () => toggleStudentStatus(row)
                          })
                        : null,
                      manager
                        ? D.button('حذف از فضای کاری', {
                            variant: 'ghost',
                            small: true,
                            onclick: () => removeStudentFromWorkspace(row)
                          })
                        : null
                    )
                }
              ],
              rows: rows
            })
          : D.emptyState('دانش‌آموزی ثبت نشده است.', 'دانش‌آموز جدید را با کلاس و اطلاعات ورودش اضافه کنید.')
      );
      if (result.totalPages > 1) {
        tableHost.appendChild(
          D.pager({
            page: result.page,
            totalPages: result.totalPages,
            onChange: (next) => {
              list.setPage(next);
              drawTable();
            }
          })
        );
      }
    }

    filter.addEventListener('change', () => {
      CM.teacherDefaults.persist(client(), filter.value || null, state().session);
      // A filter change restarts at page 1: the teacher never lands on a page
      // the new filter does not have.
      list.setParams({ classId: filter.value });
      drawTable();
    });

    /**
     * Student export for the server workspace. Both formats carry the same
     * columns as the offline workspace and only the masked national code: the
     * full code stays in the authorized list view and never reaches a file, a
     * log or a URL.
     */
    function openStudentExport() {
      const scope = D.select(
        [{ value: '', label: 'همه کلاس‌ها' }].concat(classes.map((row) => ({ value: row.id, label: row.name }))),
        filter.value || ''
      );
      // The export covers the whole filtered roster, never just the page on
      // screen: it reads every page of the same server-side list.
      const rowsForExport = () => allPages(wsPath('/students'), scope.value ? { classId: scope.value } : undefined);
      const statusLabel = (row) => (row.status === 'active' ? 'فعال' : 'غیرفعال');
      const fileRows = (rows) =>
        [['کد دانش‌آموزی', 'نام و نام خانوادگی', 'کد ملی', 'کلاس', 'وضعیت', 'آخرین ورود']].concat(
          rows.map((row) => [
            row.code || '',
            row.fullName || '',
            row.nationalCodeMasked || '',
            classMap.get(row.classId) || '',
            statusLabel(row),
            row.lastLoginAt ? U.formatDateTime(row.lastLoginAt) : ''
          ])
        );
      const jsonRows = (rows) =>
        rows.map((row) => ({
          studentCode: row.code || '',
          fullName: row.fullName || '',
          nationalCodeMasked: row.nationalCodeMasked || '',
          className: classMap.get(row.classId) || '',
          status: statusLabel(row),
          lastLoginAt: row.lastLoginAt || null
        }));
      const fileName = (extension) => {
        const label = (scope.value && classMap.get(scope.value)) || 'all';
        const safe = String(label).replace(/[^\w\u0600-\u06FF-]+/g, '-');
        return 'xdars-students-' + safe + '-' + U.jalaliFileStamp() + '.' + extension;
      };
      const download = async (extension) => {
        let rows;
        try {
          rows = await rowsForExport();
        } catch (error) {
          D.toast((error && error.message) || 'خروجی گرفتن ممکن نشد.', 'error');
          return;
        }
        if (!rows.length) {
          D.toast('دانش‌آموزی برای خروجی وجود ندارد.', 'error');
          return;
        }
        if (extension === 'csv') {
          D.downloadFile(fileName('csv'), toCsv(fileRows(rows)), 'text/csv');
        } else {
          D.downloadFile(fileName('json'), JSON.stringify(jsonRows(rows), null, 2), 'application/json');
        }
        D.toast(U.faNum(rows.length) + ' دانش‌آموز در فایل ' + extension.toUpperCase() + ' ذخیره شد.', 'success');
      };
      const m = D.modal({
        title: 'خروجی فهرست دانش‌آموزان',
        subtitle: 'فایل CSV برای Excel و فایل JSON برای پشتیبان‌گیری؛ هر دو از همین فهرست ساخته می‌شوند.',
        footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })],
        wide: false
      });
      D.append(m.body, [
        D.field('دامنه خروجی', scope, 'خروجی کل دانش‌آموزان مجاز یا فقط یک کلاس.'),
        h(
          'div',
          { class: 'btn-row' },
          D.button('دانلود CSV', { icon: 'download', onclick: () => download('csv') }),
          D.button('دانلود JSON', { variant: 'secondary', icon: 'download', onclick: () => download('json') })
        ),
        ctx().infoBox('رمز عبور، توکن و کد ملی کامل هرگز در خروجی نوشته نمی‌شود؛ کد ملی فقط ماسک‌شده می‌آید.')
      ]);
    }
    const pendingHost = h('div', { class: 'card' }, h('div', { class: 'loading', text: 'در حال بارگذاری درخواست‌های عضویت…' }));
    const invitesHost = h('div', { class: 'card' }, h('div', { class: 'loading', text: 'در حال بارگذاری دعوت‌نامه‌ها…' }));
    ctx().setView(body, [
      ctx().pageHead('دانش‌آموزان', 'دانش‌آموز با کد ملی و رمز عبور وارد می‌شود؛ کد ملی دانش‌آموزان تحت دسترسی شما کامل نمایش داده می‌شود.', [
        manager ? D.button('دانش‌آموز جدید', { icon: 'plus', onclick: () => openStudentForm(null, classes) }) : null,
        manager ? D.button('کد دعوت', { variant: 'secondary', icon: 'plus', onclick: () => openInviteForm(classes, () => loadInvites(invitesHost, classes)) }) : null,
        manager ? D.button('ورود از CSV', { variant: 'secondary', icon: 'upload', onclick: () => openImportCsv(classes) }) : null,
        D.button('خروجی CSV / JSON', { variant: 'secondary', icon: 'download', onclick: () => openStudentExport() }),
        D.button('مدیریت کلاس‌ها', { variant: 'secondary', icon: 'school', onclick: () => refresh('classes') })
      ].filter(Boolean)),
      pendingHost,
      invitesHost,
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست دانش‌آموزان' }), countBadge, filter),
        tableHost
      )
    ]);
    drawTable();
    loadPending(pendingHost, classes).catch((error) => ctx().setView(pendingHost, [ctx().errorBox(error.message || 'بارگذاری درخواست‌ها ممکن نشد.')]));
    loadInvites(invitesHost, classes).catch((error) => ctx().setView(invitesHost, [ctx().errorBox(error.message || 'بارگذاری دعوت‌نامه‌ها ممکن نشد.')]));
  }

  /** Expiring, single-purpose invitation codes for this workspace. */
  async function loadInvites(host, classes) {
    const classMap = new Map(classes.map((row) => [row.id, row.name]));
    const rows = await client().get(wsPath('/invites'));
    const stateOf = (row) => {
      if (row.expired) return { label: 'منقضی', tone: 'gray' };
      if (row.usedCount >= row.maxUses) return { label: 'استفاده‌شده', tone: 'orange' };
      return { label: 'معتبر', tone: 'green' };
    };
    ctx().setView(host, [
      h('div', { class: 'card-head' },
        h('h3', { text: 'دعوت‌نامه‌های دانش‌آموز' }),
        D.badge(U.faNum(rows.length) + ' کد', 'violet'),
        D.button('کد دعوت جدید', { variant: 'secondary', small: true, icon: 'plus', onclick: () => openInviteForm(classes, () => loadInvites(host, classes)) })
      ),
      rows.length
        ? D.dataTable({
            columns: [
              { title: 'کد', render: (row) => h('span', { class: 'mono', text: row.code }) },
              { title: 'کلاس', render: (row) => (row.classId ? classMap.get(row.classId) || '—' : 'همه کلاس‌ها') },
              { title: 'انقضا', render: (row) => U.formatDateTime(row.expiresAt) },
              { title: 'استفاده', render: (row) => U.faNum(row.usedCount) + ' از ' + U.faNum(row.maxUses) },
              { title: 'وضعیت', render: (row) => { const meta = stateOf(row); return D.badge(meta.label, meta.tone); } },
              {
                title: 'عملیات',
                render: (row) => D.button('لغو', {
                  variant: 'ghost',
                  small: true,
                  onclick: ctx().withBusy(null, async () => {
                    try {
                      await client().post(wsPath('/invites/' + row.id + '/revoke'));
                      D.toast('کد دعوت لغو شد.', 'success');
                      await loadInvites(host, classes);
                    } catch (error) {
                      D.toast(error.message || 'لغو کد ممکن نشد.', 'error');
                    }
                  })
                })
              }
            ],
            rows
          })
        : D.emptyState('کد دعوتی ساخته نشده است.', 'با «کد دعوت جدید» یک کد زمان‌دار بسازید و به دانش‌آموز بدهید.')
    ]);
  }

  function openInviteForm(classes, done) {
    // An invite always targets a class: the approved membership needs one, and
    // the server refuses to create a class-less invite.
    if (!classes.length) {
      D.toast('ابتدا یک کلاس بسازید؛ دعوت دانش‌آموز بدون کلاس ممکن نیست.', 'error');
      return;
    }
    const classSelect = D.select(
      classes.map((row) => ({ value: row.id, label: row.name })),
      CM.teacherDefaults.resolveClass(classes, state().session) || classes[0].id
    );
    const hours = D.input({ type: 'number', min: '1', max: '720', value: '72', dir: 'ltr' });
    const maxUses = D.input({ type: 'number', min: '1', max: '500', value: '1', dir: 'ltr' });
    const m = D.modal({
      title: 'کد دعوت جدید',
      subtitle: 'کد زمان‌دار؛ دانش‌آموز آن را با حساب خودش وارد می‌کند و پس از تأیید شما عضو می‌شود.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('ساخت کد', {
          onclick: () => {
            if (!classSelect.value) {
              D.toast('انتخاب کلاس الزامی است.', 'error');
              classSelect.focus();
              return;
            }
            ctx().withBusy(null, async () => {
              try {
                const created = await client().post(wsPath('/invites'), {
                  classId: classSelect.value,
                  expiresInHours: Number(hours.value) || 72,
                  maxUses: Number(maxUses.value) || 1
                });
                m.close();
                const done2 = D.modal({ title: 'کد دعوت ساخته شد', footer: [D.button('فهمیدم', { onclick: () => done2.close() })] });
                D.append(done2.body, [
                  ctx().infoBox('کد دعوت: ' + created.code),
                  h('p', { class: 'muted small', text: 'این کد را به دانش‌آموز بدهید. او با حساب خودش وارد می‌شود و درخواست عضویتش برای تأیید شما نمایش داده می‌شود.' })
                ]);
                await done();
              } catch (error) {
                D.toast(error.message || 'ساخت کد دعوت ممکن نشد.', 'error');
              }
            })();
          }
        })
      ]
    });
    D.append(m.body, [
      D.field('کلاس *', classSelect),
      h('div', { class: 'form-grid' },
        D.field('اعتبار (ساعت)', hours, 'پیش‌فرض ۷۲ ساعت؛ حداکثر ۷۲۰ ساعت.'),
        D.field('حداکثر استفاده', maxUses, 'پیش‌فرض یک‌بار.')),
      ctx().infoBox('دانستن کد ملی به‌تنهایی هیچ حسابی را به فضای کاری شما وصل نمی‌کند.')
    ]);
  }

  /**
   * Approves a pending request. The membership needs a class; an old request
   * made before the class rule may carry none, so the teacher picks one when
   * the workspace has several. With exactly one class the server infers it.
   */
  function approveEnrollment(row, classes, reload) {
    const send = (classId) => {
      ctx().withBusy(null, async () => {
        try {
          await client().post(wsPath('/enrollments/' + row.id + '/approve'), classId ? { classId } : {});
          D.toast('عضویت دانش‌آموز تأیید شد.', 'success');
          await reload();
        } catch (error) {
          D.toast(error.message || 'تأیید ممکن نشد.', 'error');
        }
      })();
    };
    if (row.classId || classes.length === 1) return send(row.classId || classes[0].id);
    if (!classes.length) {
      D.toast('ابتدا یک کلاس بسازید؛ عضویت دانش‌آموز بدون کلاس ممکن نیست.', 'error');
      return;
    }
    const select = D.select(classes.map((item) => ({ value: item.id, label: item.name })), '');
    const picker = D.modal({
      title: 'انتخاب کلاس دانش‌آموز',
      subtitle: 'این درخواست کلاس ندارد؛ برای فعال‌سازی عضویت یک کلاس انتخاب کنید.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => picker.close() }),
        D.button('تأیید عضویت', {
          onclick: () => {
            if (!select.value) {
              D.toast('انتخاب کلاس الزامی است.', 'error');
              select.focus();
              return;
            }
            picker.close();
            send(select.value);
          }
        })
      ]
    });
    D.append(picker.body, [D.field('کلاس *', select)]);
  }

  /** Pending join requests created by a redeemed invitation. */
  async function loadPending(host, classes) {
    const rows = await client().get(wsPath('/enrollments') + '?status=pending');
    const reload = () => loadPending(host, classes);
    ctx().setView(host, [
      h('div', { class: 'card-head' },
        h('h3', { text: 'درخواست‌های عضویت' }),
        D.badge(U.faNum(rows.length) + ' درخواست', rows.length ? 'orange' : 'gray')
      ),
      rows.length
        ? D.dataTable({
            columns: [
              {
                title: 'دانش‌آموز',
                render: (row) => h('div', null,
                  h('span', { class: 'row-title', text: row.fullName || '—' }),
                  h('span', { class: 'sub', text: row.nationalCodeMasked || '' }))
              },
              { title: 'زمان درخواست', render: (row) => (row.requestedAt ? U.formatDateTime(row.requestedAt) : '—') },
              {
                title: 'عملیات',
                render: (row) => h('div', { class: 'inline' },
                  D.button('تأیید', {
                    variant: 'secondary',
                    small: true,
                    icon: 'check',
                    onclick: () => approveEnrollment(row, classes || [], reload)
                  }),
                  D.button('رد', {
                    variant: 'ghost',
                    small: true,
                    onclick: ctx().withBusy(null, async () => {
                      try {
                        await client().post(wsPath('/enrollments/' + row.id + '/reject'));
                        D.toast('درخواست عضویت رد شد؛ دانش‌آموز وضعیت «ردشده» را می‌بیند.', 'success');
                        await reload();
                      } catch (error) {
                        D.toast(error.message || 'رد درخواست ممکن نشد.', 'error');
                      }
                    })
                  }))
              }
            ],
            rows
          })
        : D.emptyState('درخواست عضویت در انتظاری وجود ندارد.', 'وقتی دانش‌آموزی کد دعوت شما را وارد کند، اینجا برای تأیید نمایش داده می‌شود.')
    ]);
  }

  // -------------------------------------------------------------- questions

  async function openQuestionForm(question) {
    const data = question || {};
    let catalog;
    try {
      catalog = await CM.taxonomyFields.load(client());
    } catch (error) {
      catalog = CM.taxonomy.catalog();
      D.toast('فهرست دسته‌بندی‌ها از سرور دریافت نشد؛ فهرست استاندارد نمایش داده می‌شود.', 'error');
    }
    const typeSelect = D.select(TYPE_OPTIONS, data.type || 'mcq');
    const text = D.textarea({ rows: 3, value: data.text || '', placeholder: 'متن سؤال' });
    // A formula belongs inside the sentence: the teacher writes the text and
    // presses the math keyboard where the formula goes, and the same keyboard
    // and preview serve every other text field of this form.
    const textMath = CM.mathField.attach(text, {});
    const textControl = h('div', { class: 'math-field-host' }, text, textMath ? textMath.el : null);
    // Formula sources (LaTeX), one per line. They are preserved on every save
    // and typeset by the bundled offline renderer.
    const formulas = D.textarea({
      rows: 2,
      value: Array.isArray(data.formulas) ? data.formulas.join('\n') : '',
      placeholder: 'هر فرمول LaTeX در یک خط (اختیاری)'
    });
    formulas.setAttribute('dir', 'ltr');
    const formulasMath = CM.mathField.attachLatex(formulas);
    const formulasControl = h('div', { class: 'math-field-host' }, formulas, formulasMath ? formulasMath.el : null);
    // A new question starts on the teacher's profile grade and last subject;
    // editing keeps the question's own classification.
    const seeds = question
      ? {
          grade: data.grade || '',
          branch: data.branch || '',
          field: data.field || '',
          subject: data.subject || '',
          chapter: data.chapter || '',
          topic: data.topic || ''
        }
      : CM.teacherDefaults.taxonomyDefaults(state().session);
    const taxonomy = CM.taxonomyFields.create({
      catalog: catalog,
      values: seeds,
      client: client(),
      requireGradeSubject: true
    });
    const difficulty = D.select(S.DIFFICULTIES.map((value) => ({ value: value, label: value })), data.difficulty || 'آسان');
    const explanation = D.textarea({ rows: 2, value: data.explanation || '', placeholder: 'توضیح پاسخ (اختیاری)' });
    const explanationMath = CM.mathField.attach(explanation, {});
    const explanationControl = h('div', { class: 'math-field-host' }, explanation, explanationMath ? explanationMath.el : null);
    const dynamic = h('div', { class: 'form-grid' });
    const existingPairs = Array.isArray(data.pairs) ? data.pairs : [];
    let controls = {};

    // The single-claim answer control applies only while the question carries no
    // statements; once it is a grouped question, the statements own the key.
    function syncTfMode() {
      if (!controls.correct) return;
      controls.correct.disabled = controls.statements ? !controls.statements.isEmpty() : false;
    }

    function buildDynamic() {
      dynamic.textContent = '';
      controls = {};
      const type = typeSelect.value;
      if (type === 'mcq' || type === 'multi') {
        controls.options = D.textarea({ rows: 4, value: (data.options || []).join('\n'), placeholder: 'هر خط یک گزینه' });
        const optionsMath = CM.mathField.attach(controls.options, { preview: false });
        dynamic.appendChild(
          D.field(
            'گزینه‌ها',
            optionsMath ? h('div', { class: 'math-field-host' }, controls.options, optionsMath.el) : controls.options,
            'در هر گزینه هم می‌توانید فرمول بگذارید؛ هر خط یک گزینه.'
          )
        );
        if (type === 'mcq') {
          // Options are numbered from ۱ for the teacher while the stored key
          // stays a zero-based index, so choosing «گزینه ۲» always records the
          // second line — the same rule the offline form and the grader use.
          // The select starts empty (its options are built from the textarea),
          // so the stored zero-based key is remembered here instead of read
          // back from an option-less select — otherwise editing any question
          // silently moved the correct answer to the first option.
          let correctIndex = Number.isInteger(data.correct) && data.correct >= 0 ? data.correct : 0;
          controls.correct = D.select([], '');
          const refreshCorrect = () => {
            const options = splitLines(controls.options.value);
            const previous = correctIndex;
            controls.correct.textContent = '';
            if (!options.length) {
              const empty = document.createElement('option');
              empty.value = '0';
              empty.textContent = 'ابتدا گزینه‌ها را وارد کنید';
              controls.correct.appendChild(empty);
              return;
            }
            options.forEach((option, index) => {
              const node = document.createElement('option');
              node.value = String(index);
              node.textContent = 'گزینه ' + U.faNum(index + 1) + (option ? ' — ' + option.slice(0, 40) : '');
              if (index === previous) node.selected = true;
              controls.correct.appendChild(node);
            });
            if (!Number.isInteger(previous) || previous < 0 || previous >= options.length) {
              controls.correct.value = '0';
              correctIndex = 0;
            } else {
              controls.correct.value = String(previous);
            }
          };
          controls.options.addEventListener('input', refreshCorrect);
          controls.correct.addEventListener('change', () => {
            correctIndex = Number(controls.correct.value) || 0;
          });
          refreshCorrect();
          dynamic.appendChild(D.field('گزینه صحیح', controls.correct, 'شماره گزینه‌ها از ۱ شروع می‌شود.'));
        } else {
          const chosen = (data.correctIndexes || []).map((index) => index + 1).join(', ');
          controls.correct = D.input({ value: chosen, placeholder: 'مثلاً 1, 3', dir: 'ltr' });
          dynamic.appendChild(D.field('شماره گزینه‌های صحیح (از ۱؛ با کاما)', controls.correct));
        }
      } else if (type === 'tf') {
        const statements = groupedStatements(data);
        // A grouped question is edited statement by statement right here: its
        // text, its own درست/نادرست answer and its own mark. The 3–6 count and
        // the mark rules are the shared ones the server validates on save.
        controls.statements = CM.statementEditor.create({
          statements: statements,
          points: Number(data.points) || 1,
          onChange: () => syncTfMode()
        });
        dynamic.appendChild(controls.statements.el);
        // A single-claim question keeps its one boolean answer until the teacher
        // turns it into a grouped one with «ساخت سؤال چندعبارتی».
        controls.correct = D.select(
          [{ value: 'true', label: 'درست' }, { value: 'false', label: 'نادرست' }],
          data.correct === true ? 'true' : 'false'
        );
        dynamic.appendChild(D.field('پاسخ صحیح (سؤال تک‌گزاره‌ای)', controls.correct));
        syncTfMode();
      } else if (type === 'short' || type === 'fill') {
        controls.accepted = D.textarea({ rows: 3, value: (data.acceptedAnswers || []).join('\n'), placeholder: 'هر خط یک پاسخ قابل قبول' });
        dynamic.appendChild(D.field('پاسخ‌های قابل قبول', controls.accepted));
      } else if (type === 'numeric') {
        controls.answer = D.input({ type: 'number', step: 'any', value: data.numericAnswer == null ? '' : String(data.numericAnswer) });
        controls.tolerance = D.input({ type: 'number', step: 'any', min: '0', value: String(data.tolerance || 0) });
        dynamic.appendChild(h('div', { class: 'form-grid' }, D.field('پاسخ عددی', controls.answer), D.field('تلورانس مجاز', controls.tolerance)));
      } else if (type === 'matching') {
        controls.pairs = D.textarea({
          rows: 4,
          value: existingPairs.map((pair) => pair.left + ' = ' + (pair.right || '')).join('\n'),
          placeholder: 'هر خط: چپ = راست'
        });
        const pairsMath = CM.mathField.attach(controls.pairs, { preview: false });
        dynamic.appendChild(
          D.field(
            'جفت‌ها',
            pairsMath ? h('div', { class: 'math-field-host' }, controls.pairs, pairsMath.el) : controls.pairs,
            'در هر دو طرف جفت می‌توانید فرمول بگذارید.'
          )
        );
      }
    }

    function values() {
      const type = typeSelect.value;
      const taxonomyValues = taxonomy.values();
      const payload = {
        type: type,
        text: text.value.trim(),
        grade: taxonomyValues.grade,
        branch: taxonomyValues.branch,
        field: taxonomyValues.field,
        subject: taxonomyValues.subject,
        chapter: taxonomyValues.chapter,
        topic: taxonomyValues.topic,
        difficulty: difficulty.value,
        explanation: explanation.value.trim(),
        formulas: splitLines(formulas.value)
      };
      // The question's images travel with it: the same `assets` array the CMQ
      // import already produces, so the bank, the snapshot and the student page
      // read one image format whichever way the picture arrived.
      if (images) payload.assets = images.assets();
      if (type === 'mcq' || type === 'multi') {
        payload.options = splitLines(controls.options.value);
        if (type === 'mcq') payload.correct = Number(controls.correct.value) || 0;
        else {
          // The teacher types ۱-based numbers; the stored key is zero-based.
          const seen = new Set();
          payload.correctIndexes = String(controls.correct.value)
            .split(/[,،\s]+/)
            .map((part) => Number(part.trim()))
            .filter((value) => Number.isInteger(value) && value >= 1 && value <= payload.options.length)
            .map((value) => value - 1)
            .filter((value) => {
              if (seen.has(value)) return false;
              seen.add(value);
              return true;
            });
        }
      } else if (type === 'tf') {
        // A grouped question saves the statements exactly as the teacher edited
        // them (each keeping its id); a plain one keeps its boolean answer.
        const statements = controls.statements ? controls.statements.values() : [];
        if (statements.length) payload.statements = statements;
        else payload.correct = controls.correct.value === 'true';
      }
      else if (type === 'short' || type === 'fill') payload.acceptedAnswers = splitLines(controls.accepted.value);
      else if (type === 'numeric') {
        payload.numericAnswer = controls.answer.value === '' ? null : Number(controls.answer.value);
        payload.tolerance = Number(controls.tolerance.value) || 0;
      } else if (type === 'matching') {
        payload.pairs = splitLines(controls.pairs.value)
          .map((line, index) => {
            const parts = line.split('=');
            const reuse = existingPairs[index] && existingPairs[index].id;
            return { id: reuse || 'p' + (index + 1), left: (parts[0] || '').trim(), right: (parts[1] || '').trim() };
          })
          .filter((pair) => pair.left && pair.right);
      }
      return payload;
    }

    typeSelect.addEventListener('change', buildDynamic);
    buildDynamic();

    // Images: pick from the device, drop, paste a screenshot, reorder, replace
    // or remove — and write the alternative text a screen reader reads.
    const images = CM.questionImageField
      ? CM.questionImageField.create({
          assets: Array.isArray(data.assets) ? data.assets : [],
          pasteTargets: [text]
        })
      : null;

    const m = D.modal({
      title: question ? 'ویرایش سؤال' : 'سؤال جدید',
      subtitle: 'سؤال در بانک فضای کاری ذخیره می‌شود و کلید پاسخ فقط سمت سرور می‌ماند.',
      wide: true,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button(question ? 'ذخیره تغییرات' : 'ذخیره در بانک سؤال', {
          onclick: () => {
            const payload = values();
            if (!payload.text) {
              D.toast('متن سؤال الزامی است.', 'error');
              return;
            }
            if (!payload.grade) {
              D.toast('پایه تحصیلی را انتخاب کنید.', 'error');
              return;
            }
            if (!payload.subject) {
              D.toast(payload.field ? 'درس را انتخاب کنید.' : 'شاخه و رشته را انتخاب کنید.', 'error');
              return;
            }
            ctx().withBusy(null, async () => {
              if (question) await client().patch('/questions/' + question.id, payload);
              else await client().post(wsPath('/questions'), payload);
              // The next new question starts on this grade/subject.
              CM.teacherDefaults.rememberTaxonomy(payload.grade, payload.subject);
              D.toast(question ? 'سؤال به‌روزرسانی شد.' : 'سؤال ذخیره شد.', 'success');
              m.close();
              refresh('questions');
            })();
          }
        })
      ]
    });
    D.append(m.body, [
      D.field('نوع سؤال', typeSelect),
      D.field('متن سؤال *', textControl, 'فرمول را با کیبورد ریاضی در هر جای متن درج کنید؛ هر فرمول بین دو علامت $ می‌نشیند.'),
      D.field('فرمول‌های مستقل (LaTeX)', formulasControl, 'برای فرمول چندخطی جدا از متن؛ هر فرمول در یک خط و متن اصلی دست‌نخورده می‌ماند.'),
      taxonomy.el,
      D.field('سطح', difficulty),
      dynamic,
      D.field('توضیح پاسخ', explanationControl),
      images ? images.el : null
    ]);
  }

  /**
   * The server's own verdict about one bank question, as a teacher reads it.
   *
   * Both the state and the reason come from the API (`cmqProvenance`), which
   * reads them from the CMQ registry and the workspace's source documents —
   * never from the row's own payload. A question whose marker was stripped still
   * shows as CMQ, and a question the server can not vouch for says why it can not
   * be used yet, in the same words the exam and bank gates refuse it with.
   */
  function cmqStatusView(row) {
    const status = (row && row.cmqProvenance && row.cmqProvenance.status) || 'unclassified';
    const reason = (row && row.cmqProvenance && row.cmqProvenance.reason) || '';
    const labels = {
      ordinary: { label: 'سؤال عادی', tone: 'gray' },
      approved: { label: 'تأییدشده', tone: 'green' },
      needs_approval: { label: 'در انتظار تأیید', tone: 'orange' },
      changed: { label: 'تغییرکرده پس از تأیید', tone: 'orange' },
      rejected: { label: 'ردشده', tone: 'red' },
      incomplete: { label: 'ناقص', tone: 'red' },
      unclassified: { label: 'طبقه‌بندی‌نشده', tone: 'violet' }
    };
    const view = labels[status] || labels.unclassified;
    return { status: status, label: view.label, tone: view.tone, reason: status === 'ordinary' ? '' : reason };
  }

  async function renderQuestions(body) {
    const questions = await client().get(wsPath('/questions'));
    const typeFilter = D.select([{ value: '', label: 'همه نوع‌ها' }].concat(TYPE_OPTIONS), '');
    const search = D.input({ placeholder: 'جست‌وجو در متن سؤال…' });
    const tableHost = h('div');

    /**
     * Records the teacher's own review decision on a CMQ question.
     *
     * No source document is uploaded, selected or compared: the teacher reads
     * the question on the row and decides. The server signs the approval over
     * this exact content, so any later edit voids it.
     */
    async function reviewBankQuestion(row, decision) {
      const approve = decision === 'approved';
      const ok = await D.confirmDialog({
        title: approve ? 'تأیید سؤال' : 'رد سؤال',
        message: approve
          ? 'این سؤال با محتوای فعلی و بر اساس بررسی خودتان تأیید شود؟'
          : 'این سؤال رد شود؟ تا بازبینی و تأیید دوباره در آزمون قرار نمی‌گیرد.',
        detail: approve
          ? 'تأیید برای همین متن، گزینه‌ها، پاسخ و بارم ثبت می‌شود؛ هر تغییر بعدی آن را باطل می‌کند.'
          : '',
        danger: !approve,
        confirmText: approve ? 'تأیید' : 'رد سؤال'
      });
      if (!ok) return;
      try {
        await client().post('/questions/' + row.id + '/review', { decision: decision });
        D.toast(approve ? 'سؤال تأیید شد.' : 'سؤال رد شد.', 'success');
        refresh('questions');
      } catch (error) {
        D.toast(error.message || 'ثبت بازبینی انجام نشد.', 'error');
      }
    }

    function drawTable() {
      const term = search.value.trim();
      const rows = questions.filter((row) => {
        if (typeFilter.value && row.type !== typeFilter.value) return false;
        if (term && String(row.text || '').indexOf(term) < 0) return false;
        return true;
      });
      ctx().setView(
        tableHost,
        rows.length
          ? D.dataTable({
              columns: [
                { title: 'متن', render: (row) => h('div', null, h('span', { text: String(row.text || '').slice(0, 90) }), D.formulas(row)) },
                { title: 'نوع', render: (row) => S.typeLabel(row) },
                { title: 'پایه / رشته', render: (row) => [row.grade, row.field].filter(Boolean).join(' / ') || '—' },
                { title: 'درس', render: (row) => row.subject || '—' },
                { title: 'سطح', render: (row) => row.difficulty || '—' },
                {
                  // The question's review state, decided by the server: whether
                  // a teacher approved this exact content, and when it is not
                  // usable, the reason it can not join a publishable exam.
                  title: 'وضعیت تأیید',
                  render: (row) => {
                    const view = cmqStatusView(row);
                    return h(
                      'div',
                      { class: 'cmq-status-cell' },
                      D.badge(view.label, view.tone),
                      view.reason ? h('span', { class: 'cmq-status-reason', text: view.reason }) : null
                    );
                  }
                },
                {
                  title: 'عملیات',
                  render: (row) =>
                    h(
                      'div',
                      { class: 'inline' },
                      row.cmqProvenance && row.cmqProvenance.status !== 'ordinary' && row.cmqProvenance.status !== 'unclassified'
                        ? D.button(row.cmqProvenance.status === 'approved' ? 'رد سؤال' : 'تأیید سؤال', {
                            variant: row.cmqProvenance.status === 'approved' ? 'ghost' : 'secondary',
                            small: true,
                            icon: row.cmqProvenance.status === 'approved' ? 'x' : 'check',
                            title: row.cmqProvenance.reason || '',
                            onclick: () => reviewBankQuestion(row, row.cmqProvenance.status === 'approved' ? 'rejected' : 'approved')
                          })
                        : null,
                      D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => openQuestionForm(row) }),
                      D.button('تکثیر', {
                        variant: 'ghost',
                        small: true,
                        icon: 'copy',
                        onclick: () =>
                          ctx().withBusy(null, async () => {
                            await client().post('/questions/' + row.id + '/duplicate');
                            D.toast('سؤال با همه گزینه‌ها و کلید پاسخ تکثیر شد.', 'success');
                            refresh('questions');
                          })()
                      }),
                      D.button('حذف', {
                        variant: 'ghost',
                        small: true,
                        onclick: async () => {
                          const ok = await D.confirmDialog({
                            title: 'بایگانی سؤال',
                            message: 'این سؤال از بانک سؤال بایگانی شود؟ آزمون‌های منتشرشده دست‌نخورده می‌مانند.',
                            danger: true,
                            confirmText: 'بایگانی'
                          });
                          if (!ok) return;
                          ctx().withBusy(null, async () => {
                            await client().del('/questions/' + row.id);
                            D.toast('سؤال بایگانی شد.', 'success');
                            refresh('questions');
                          })();
                        }
                      })
                    )
                }
              ],
              rows: rows
            })
          : D.emptyState('سؤالی پیدا نشد.', questions.length ? 'فیلترها را تغییر دهید.' : 'نخستین سؤال را به بانک اضافه کنید.')
      );
    }

    typeFilter.addEventListener('change', drawTable);
    search.addEventListener('input', drawTable);
    ctx().setView(body, [
      ctx().pageHead('بانک سؤال', 'همه هشت نوع سؤال پشتیبانی می‌شود؛ کلید پاسخ فقط سمت سرور می‌ماند.', [
        D.button('سؤال جدید', { icon: 'plus', onclick: () => openQuestionForm(null) })
      ]),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'سؤال‌های ذخیره‌شده' }), D.badge(U.faNum(questions.length) + ' سؤال', 'violet'), typeFilter, search),
        tableHost
      )
    ]);
    drawTable();
  }

  // ----------------------------------------------------------------- import

  // Maps a reviewed CMQ draft to the question payload the server stores. The
  // mapping itself lives in the shared core (`CM.CMQ.toServerPayload`) so the
  // offline tests can pin every field; this is only the call site.
  function cmqPayload(draft, report) {
    return CM.CMQ.toServerPayload(draft, report);
  }

  /**
   * The first few messages of a package, an approval or an import, in one line.
   *
   * It is shared by the import screen (a rejected package, the questions that
   * could not be converted) and the review screen (the package's own warnings,
   * the warnings of an approval, the images an import could not carry), so it
   * belongs to the module rather than to one of those screens.
   */
  function messages(rows) {
    return (rows || [])
      .slice(0, 3)
      .map((row) => (typeof row === 'string' ? row : (row && row.message) || ''))
      .filter(Boolean)
      .join(' — ');
  }

  function copyText(text) {
    const done = () => D.toast('متن کپی شد.', 'success');
    if (root.navigator && root.navigator.clipboard && root.navigator.clipboard.writeText) {
      root.navigator.clipboard.writeText(text).then(done, () => D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب کنید.', 'error'));
    } else {
      D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب کنید.', 'error');
    }
  }

  /**
   * The completeness report of a package.
   *
   * It counts how many questions are ready to approve and names the mandatory
   * fields the rest are missing. It never mentions a source document, a page or
   * a match verdict: the teacher reviews the questions, not a PDF.
   */
  function contentReportBox(drafts) {
    const rows = (Array.isArray(drafts) ? drafts : []).filter(Boolean);
    if (!rows.length) return null;
    const complete = rows.filter((draft) => CM.CMQ.isTeacherApprovable(draft)).length;
    const incomplete = rows.length - complete;
    const box = h('div', { class: 'cmq-content-report' });
    box.appendChild(h('div', { class: 'cmq-stat-row' },
      h('div', { class: 'cmq-stat' }, h('strong', { text: U.faNum(rows.length) }), h('span', { text: 'سؤال در بسته' })),
      h('div', { class: 'cmq-stat is-ok' }, h('strong', { text: U.faNum(complete) }), h('span', { text: 'کامل و آمادهٔ تأیید' })),
      h('div', { class: 'cmq-stat is-warn' }, h('strong', { text: U.faNum(incomplete) }), h('span', { text: 'نیازمند تکمیل' }))
    ));
    if (incomplete) {
      const list = h('ul', { class: 'cmq-issue-list is-warn' });
      rows.forEach((draft, index) => {
        const missing = CM.CMQ.missingMandatoryFields(draft);
        if (!missing.length) return;
        list.appendChild(h('li', {
          text: 'سؤال ' + U.faNum(index + 1) + ': ' + missing.map((row) => row.label).join('، ')
        }));
      });
      box.appendChild(h('details', { class: 'cmq-details', open: true },
        h('summary', { text: 'فیلدهای ناقص (' + U.faNum(incomplete) + ' سؤال)' }),
        list
      ));
    }
    return box;
  }

  /** A picked file as base64, without its data-URL prefix. */
  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('خواندن فایل ممکن نشد.'));
      reader.onload = () => {
        const result = String(reader.result || '');
        const comma = result.indexOf(',');
        resolve(comma >= 0 ? result.slice(comma + 1) : '');
      };
      reader.readAsDataURL(file);
    });
  }

  async function renderImport(body) {
    const prompt = CM.CMQ_PROMPT;
    const fileInput = h('input', { type: 'file', accept: '.zip,application/zip', class: 'input cmq-file-input' });
    const reportHost = h('div', { class: 'cmq-upload-report' });
    // The package information the teacher states before generating the file.
    // The prompt asks the assistant to use exactly these values, and the review
    // screen fills them into any question the file left blank. A mandatory field
    // is never guessed — it is asked for.
    // The grade starts from the class or workspace the teacher already works
    // in, so it is never re-picked by hand for the same class. It stays a
    // suggestion: the list is open and the choice here changes nothing else.
    let contextGrade = '';
    try {
      const classes = await allPages(wsPath('/classes'));
      contextGrade = CM.teacherDefaults.defaultGrade({
        classes: classes,
        // The class the teacher is working in decides the starting grade, the
        // same way every other form resolves it.
        activeClassId: CM.teacherDefaults.resolveClass(classes, state().session),
        workspace: state().workspace,
        session: state().session
      }) || '';
    } catch (error) {
      contextGrade = '';
    }
    const infoGrade = D.select(
      [{ value: '', label: '— انتخاب پایه —' }].concat((S.GRADES || []).map((name) => ({ value: name, label: name }))),
      contextGrade
    );
    // The subject is picked from the shared taxonomy of the chosen grade — never
    // typed, so one subject is never stored under two spellings.
    const infoSubject = D.select([{ value: '', label: '— انتخاب درس —' }], '');
    const infoChapter = D.input({ placeholder: 'فصل یا مبحث (مثلاً فصل ۲ — کسرها)' });
    const infoStatus = h('p', { class: 'tiny muted', text: 'پایه، درس و فصل یا مبحث پیش از ساخت پرامپت الزامی است؛ خروجی بدون این سه کامل نیست.' });
    /** Repaints the subject list of the chosen grade; a stale pick is dropped. */
    function syncInfoSubjects() {
      const previous = infoSubject.value;
      const names = CM.taxonomy.subjectsForGrade(infoGrade.value, null) || [];
      infoSubject.textContent = '';
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = names.length ? '— انتخاب درس —' : '— ابتدا پایه را انتخاب کنید —';
      infoSubject.appendChild(blank);
      names.forEach((name) => {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        if (name === previous) option.selected = true;
        infoSubject.appendChild(option);
      });
      infoSubject.value = names.indexOf(previous) >= 0 ? previous : '';
      infoSubject.disabled = !names.length;
    }
    syncInfoSubjects();
    const packageInfo = () => ({
      grade: infoGrade.value,
      subject: String(infoSubject.value || '').trim(),
      chapter: infoChapter.value.trim()
    });
    const packageInfoProblem = () => {
      const info = packageInfo();
      if (!info.grade) return 'پایه تحصیلی این بسته را انتخاب کنید؛ پایه یکی از فیلدهای اجباری CMQ است.';
      if (!info.subject) return 'درس این بسته را از فهرست انتخاب کنید؛ درس یکی از فیلدهای اجباری CMQ است.';
      if (!info.chapter) return 'فصل یا مبحث این بسته را وارد کنید؛ فصل یکی از فیلدهای اجباری CMQ است.';
      return null;
    };
    // This is the server-rendered CMQ screen used in Production. Its default is
    // the fully automatic mode: every question must be one of the six formats
    // Xdars grades by itself.
    const promptChoice = h('input', { type: 'checkbox', checked: true });
    const promptPreview = h('pre', { class: 'cmq-prompt' });
    const promptSummary = h('summary', { text: 'مشاهده متن کامل پرامپت (نسخه ' + prompt.version + ')' });
    const selectedPromptText = () => prompt.build({ autoGradeOnly: promptChoice.checked === true, packageInfo: packageInfo() });
    const refreshPromptPreview = () => {
      promptPreview.textContent = selectedPromptText();
      const problem = packageInfoProblem();
      infoStatus.textContent = problem || 'اطلاعات بسته کامل است؛ پرامپت با همین مقادیر ساخته می‌شود.';
      infoStatus.className = problem ? 'tiny' : 'tiny muted';
    };
    promptChoice.addEventListener('change', refreshPromptPreview);
    infoGrade.addEventListener('change', () => {
      syncInfoSubjects();
      refreshPromptPreview();
    });
    [infoGrade, infoSubject, infoChapter].forEach((field) => {
      field.addEventListener('input', refreshPromptPreview);
      field.addEventListener('change', refreshPromptPreview);
    });
    refreshPromptPreview();
    /** Copying or downloading the prompt needs the mandatory package fields. */
    const guardPrompt = (action) => {
      const problem = packageInfoProblem();
      if (problem) {
        D.toast(problem, 'error');
        return;
      }
      action();
    };

    async function handleFile(file) {
      const autoGradeOnly = promptChoice.checked === true;
      reportHost.textContent = '';
      if (!file) return;
      if (!/\.zip$/i.test(String(file.name || ''))) {
        D.toast('فقط بسته ZIP با پسوند ‎.zip‎ پذیرفته می‌شود.', 'error');
        return;
      }
      const busy = D.notice('در حال بررسی ساختار، امنیت و کامل‌بودن فیلدهای اجباری…', 'info');
      reportHost.appendChild(busy);
      try {
        const bytes = await D.readFileBuffer(file);
        const parsed = await CM.CMQ.validatePackage(bytes, { fileName: String(file.name || '') });
        // Oversized package images are re-encoded here when the browser can, so
        // they are not silently dropped from the reviewed question.
        if (parsed.ok && CM.CMQ.optimizeAssets) await CM.CMQ.optimizeAssets(parsed);
        reportHost.textContent = '';
        if (!parsed.ok) {
          // A structural or security failure still rejects the whole package.
          reportHost.appendChild(
            ctx().errorBox('بسته پذیرفته نشد (' + U.faNum((parsed.errors || []).length) + ' خطا): ' + messages(parsed.errors))
          );
          return;
        }
        reportHost.appendChild(contentReportBox(parsed.questions));
        if (packageInfoProblem()) {
          reportHost.appendChild(D.notice(
            'اطلاعات بسته کامل نیست؛ پایه و درس را پیش از بازبینی تکمیل کنید تا هیچ سؤالی بدون این فیلدهای اجباری وارد بانک نشود.',
            'warn'
          ));
        }
        if (autoGradeOnly) {
          // Conversion mode: the questions that could not be converted are named
          // and stay unapprovable; the rest of the package is reviewed normally.
          const conversionIssues = CM.CMQ.autoGradeConversionIssues(parsed.questions);
          if (conversionIssues.length) {
            reportHost.appendChild(ctx().infoBox('در حالت تبدیل خودکار، ' + U.faNum(conversionIssues.length) + ' سؤال قابل تأیید نیست: ' + messages(conversionIssues)));
          }
        }
        await openReview(body, parsed, String(file.name || ''), autoGradeOnly, packageInfo());
      } catch (error) {
        reportHost.textContent = '';
        reportHost.appendChild(ctx().errorBox(error.message || 'خواندن بسته ممکن نشد.'));
      }
    }

    fileInput.addEventListener('change', () => handleFile(fileInput.files && fileInput.files[0]));

    const drop = h('div', { class: 'cmq-drop' },
      h('div', { class: 'cmq-drop-icon' }, D.icon('upload', 26)),
      h('b', { text: 'بستهٔ CMQ Xdars را انتخاب کنید یا اینجا رها کنید' }),
      h('div', { class: 'inline', style: { justifyContent: 'center' } },
        D.button('انتخاب فایل ZIP', { icon: 'upload', onclick: () => fileInput.click() }),
        D.infoTip('فایل ZIP شامل manifest.json، questions.json و پوشهٔ assets است (حداکثر ۲۰ مگابایت). اعتبارسنجی ساختار و امنیت در همین مرورگر انجام می‌شود؛ نتیجه فقط «قابل بازبینی» است، نه تأیید آموزشی.')
      ),
      fileInput
    );
    ['dragenter', 'dragover'].forEach((type) => {
      drop.addEventListener(type, (event) => {
        event.preventDefault();
        drop.classList.add('is-over');
      });
    });
    ['dragleave', 'drop'].forEach((type) => {
      drop.addEventListener(type, (event) => {
        event.preventDefault();
        drop.classList.remove('is-over');
      });
    });
    drop.addEventListener('drop', (event) => {
      const file = event.dataTransfer && event.dataTransfer.files ? event.dataTransfer.files[0] : null;
      handleFile(file);
    });

    ctx().setView(body, [
      h('div', { class: 'cmq-hero' },
        h('div', { class: 'inline', style: { justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' } },
          h('div', null,
            h('h1', { text: 'ورود سؤال از CMQ Xdars' }),
            h('p', { text: 'فایل آموزشی خود را بارگذاری کنید، سؤال‌ها را سریع بررسی و تأیید کنید و از همان‌ها آزمون بسازید. هیچ سؤالی بدون تأیید صریح شما وارد بانک سؤال یا آزمون نمی‌شود.' })
          ),
          D.button('بانک سؤال', { variant: 'secondary', small: true, icon: 'bank', onclick: () => refresh('questions') })
        ),
        h('div', { class: 'cmq-steps' },
          h('div', { class: 'cmq-step' }, h('span', { class: 'cmq-step-num', text: '۱' }), h('b', { text: 'بارگذاری بسته' })),
          h('div', { class: 'cmq-step' }, h('span', { class: 'cmq-step-num', text: '۲' }), h('b', { text: 'بررسی فشردهٔ سؤال‌ها' })),
          h('div', { class: 'cmq-step' }, h('span', { class: 'cmq-step-num', text: '۳' }), h('b', { text: 'بانک سؤال یا آزمون مستقیم' }))
        )
      ),
      h('section', { class: 'cmq-panel' },
        h('div', { class: 'cmq-panel-head' },
          h('div', null,
            h('h3', { text: 'اطلاعات بسته' }),
            h('p', { text: 'این اطلاعات پیش از ساخت خروجی لازم است. هرچه اینجا مشخص کنید در پرامپت و در همهٔ سؤال‌ها ثبت می‌شود؛ هیچ سؤالی بدون این فیلدهای اجباری تأیید نمی‌شود.' })
          )
        ),
        h('div', { class: 'cmq-field-row' },
          D.field('پایه تحصیلی *', infoGrade),
          D.field('درس *', infoSubject)
        ),
        D.field('فصل یا مبحث (اختیاری)', infoChapter),
        infoStatus
      ),
      h('section', { class: 'cmq-panel' },
        h('div', { class: 'cmq-panel-head' },
          h('div', null,
            h('h3', { text: 'بستهٔ CMQ Xdars' }),
            h('p', { text: 'همهٔ سؤال‌ها از همین بسته خوانده می‌شوند و تأیید هر سؤال با تصمیم خود شما ثبت می‌شود.' })
          ),
          D.badge('CMQ Xdars · classmanager-cmq ' + CM.CMQ.SCHEMA_VERSION, 'violet')
        ),
        drop,
        reportHost
      ),
      h('section', { class: 'cmq-panel' },
        h('div', { class: 'cmq-panel-head' },
          h('div', null,
            h('h3', { text: 'پرامپت استاندارد استخراج CMQ Xdars' }),
            h('p', { text: 'این پرامپت را همراه فایل در هر دستیار هوش مصنوعی به کار ببرید؛ خروجی آن یک بستهٔ CMQ Xdars همراه گزارش اعتبارسنجی است.' })
          ),
          h('div', { class: 'inline' },
            D.button('کپی پرامپت', { variant: 'ghost', small: true, icon: 'copy', onclick: () => guardPrompt(() => copyText(selectedPromptText())) }),
            D.button('دانلود', { variant: 'ghost', small: true, icon: 'download', onclick: () => guardPrompt(() => D.downloadFile('xdars-cmq-prompt-v' + prompt.version + (promptChoice.checked ? '-auto-grade' : '-keep-types') + '.txt', selectedPromptText(), 'text/plain')) })
          )
        ),
        h('div', { class: 'cmq-option-row' },
          h('label', { class: 'check' }, promptChoice, h('span', { text: 'تبدیل همهٔ سؤال‌ها به قالب‌های کاملاً قابل تصحیح خودکار' })),
          h('p', { class: 'tiny muted', text: 'هوش مصنوعی نوع مناسب هر سؤال را از میان قالب‌های استاندارد Xdars انتخاب می‌کند و سؤال‌های تشریحی و پاسخ کوتاه را به قالب‌های عینی و خودکار تبدیل می‌کند. پاسخ کوتاه و تشریحی در این حالت مجاز نیستند.' }),
          D.infoTip('این گزینه به‌صورت پیش‌فرض فعال است. با برداشتن آن، نوع اصلی هر سؤال حفظ می‌شود و سؤال‌های تشریحی برای تصحیح دستی می‌مانند؛ تبدیل هم فقط با محتوای همان فایل مجاز است.')
        ),
        h('details', { class: 'cmq-details' },
          promptSummary,
          promptPreview
        )
      )
    ]);
  }

  /**
   * Opens the server-side review session for a validated package and renders the
   * per-question review screen.
   *
   * The session id comes from the server and every approval is recorded against
   * it, so an approval given here can never authorize an import from another
   * session, teacher or workspace.
   */
  async function openReview(body, parsed, fileName, autoGradeOnly, packageInfo) {
    let review;
    try {
      const created = await client().post(wsPath('/cmq-reviews'), {
        sourceFile: fileName,
        // The review is not grounded in a document: the teacher reviews the
        // questions themselves. The package's claimed hash is kept only as
        // historical metadata.
        sourceSha256: parsed && parsed.manifest && parsed.manifest.source ? parsed.manifest.source.sha256 : null,
        autoGradeOnly: autoGradeOnly === true
      });
      review = created.review;
    } catch (error) {
      D.toast(error.message || 'شروع جلسه بازبینی ممکن نشد.', 'error');
      return;
    }
    const session = CM.CMQReview.create(parsed, {
      reviewId: review.id,
      sourceFile: fileName,
      autoGradeOnly: autoGradeOnly === true,
      packageInfo: packageInfo || null
    });
    renderReviewScreen(body, session, review);
  }

  const REVIEW_FILTERS = [
    { value: 'all', label: 'همه سؤال‌ها' },
    { value: 'pending', label: 'در انتظار تأیید' },
    { value: 'incomplete', label: 'نیازمند تکمیل فیلدها' },
    { value: 'invalid', label: 'ناقص / نامعتبر' },
    { value: 'approved', label: 'تأییدشده' },
    { value: 'excluded', label: 'کنارگذاشته‌شده' }
  ];

  /**
   * The Server Mode review screen.
   *
   * Cards are built once and kept as DOM nodes: an action re-renders only the
   * card it happened on and reordering moves the existing nodes, so an unsaved
   * edit in another question is never thrown away by a click somewhere else.
   */
  function renderReviewScreen(body, session, review) {
    const dirty = new Set();
    const cardByKey = new Map();
    const filter = D.select(REVIEW_FILTERS, 'all');
    const summaryHost = h('div', { class: 'chip-row', style: { marginBottom: '10px' } });
    const progressHost = h('div', { class: 'muted small' });
    const contentHost = h('div', { style: { marginTop: '10px' } });
    const listHost = h('div', { class: 'cmq-review-list' });
    const importButton = D.button('انتقال سؤال‌های تأییدشده', {
      icon: 'download',
      onclick: (event) => finalImport(event.currentTarget)
    });
    const examButton = D.button('ساخت آزمون از تأییدشده‌ها', {
      variant: 'secondary',
      icon: 'exam',
      onclick: (event) => startDirectExam(event.currentTarget)
    });
    // Leaving the review goes through `refresh`, which asks about unsaved edits
    // itself; the button only names the destination.
    const backButton = D.button('بازگشت', {
      variant: 'ghost',
      icon: 'arrowRight',
      onclick: () => refresh('import')
    });

    // While this screen holds unsaved edits, any exit asks first. The guard is
    // dropped as soon as the screen is replaced, so it never blocks another
    // screen or another review session.
    leaveGuard = { dirtyCount: () => dirty.size };

    function itemByKey(key) {
      return session.items.find((row) => row.key === key);
    }

    function matchesFilter(item) {
      const value = filter.value;
      if (value === 'all') return true;
      if (value === 'pending') return !item.approved && !item.excluded && item.draft.status !== 'invalid';
      if (value === 'incomplete') return !CM.CMQ.isTeacherApprovable(item.draft);
      if (value === 'invalid') return item.draft.status === 'invalid';
      if (value === 'approved') return item.approved;
      if (value === 'excluded') return item.excluded;
      return true;
    }

    function updateSummary() {
      const counts = CM.CMQReview.summarize(session);
      summaryHost.textContent = '';
      D.append(summaryHost, [
        D.badge(U.faNum(counts.total) + ' سؤال', 'violet'),
        D.badge(U.faNum(counts.complete) + ' کامل', 'green'),
        D.badge(U.faNum(counts.incomplete) + ' نیازمند تکمیل', counts.incomplete ? 'orange' : 'gray'),
        D.badge(U.faNum(counts.approved) + ' تأییدشده', counts.approved ? 'green' : 'gray'),
        D.badge(U.faNum(counts.excluded) + ' کنارگذاشته', 'gray'),
        counts.imported ? D.badge(U.faNum(counts.imported) + ' منتقل‌شده', 'violet') : null,
        dirty.size ? D.badge(U.faNum(dirty.size) + ' ذخیره‌نشده', 'orange') : null
      ]);
      progressHost.textContent = counts.total
        ? 'پیشرفت بازبینی: ' + U.faNum(counts.approved + counts.excluded + counts.imported) + ' از ' + U.faNum(counts.total) +
          ' سؤال تعیین تکلیف شده — ' + U.faNum(counts.importable) + ' سؤال آمادهٔ انتقال یا ساخت آزمون است.'
        : '';
      importButton.textContent = '';
      importButton.appendChild(D.icon('download', 16));
      importButton.appendChild(document.createTextNode(' انتقال ' + U.faNum(counts.importable) + ' سؤال تأییدشده'));
      importButton.disabled = counts.importable === 0;
      examButton.disabled = counts.importable === 0;
      // The content report is recomputed from the current drafts, so fixing a
      // question updates what the source backs.
      contentHost.textContent = '';
      const box = contentReportBox(session.items.map((item) => item.draft));
      if (box) contentHost.appendChild(box);
      session.items.forEach((item) => {
        const node = cardByKey.get(item.key);
        if (node) node.style.display = matchesFilter(item) ? '' : 'none';
      });
    }

    function buildCard(item) {
      return CM.cmqReviewCard.render({
        draft: item.draft,
        index: session.items.indexOf(item),
        total: session.items.length,
        approved: item.approved,
        excluded: item.excluded,
        // The mode the review was opened in, so the card disables approval for
        // a type this batch may not carry — the server refuses it as well.
        autoGradeOnly: session.autoGradeOnly === true,
        // A key the teacher rewrote is confirmed through its own action, and the
        // card shows whether that confirmation is already on record.
        answerConfirmed: item.draft && item.draft.answerConfirmed === true,
        // A card with an edit that is not saved yet says so, so a draft is never
        // mistaken for the question the server holds.
        unsaved: dirty.has(item.key),
        gradeOptions: S.GRADES,
        onDirty: () => markDirty(item),
        onSave: (patch) => saveItem(item, patch),
        onConfirmAnswer: () => confirmAnswerItem(item),
        onApprove: (approved) => (approved ? approveItem(item) : revokeItem(item)),
        onExclude: (excluded) => excludeItem(item, excluded),
        onMove: (delta) => moveItem(item, delta)
      });
    }

    /**
     * Marks one card as holding unsaved edits.
     *
     * The badge is added to the card already on screen instead of rebuilding it,
     * so the field the teacher is typing in keeps its focus; a rebuilt card
     * carries the same badge through its `unsaved` option.
     */
    function markDirty(item) {
      if (dirty.has(item.key)) return;
      dirty.add(item.key);
      const node = cardByKey.get(item.key);
      const chips = node && node.querySelector('.cmq-compact-chips');
      if (chips && !chips.querySelector('.cmq-unsaved')) {
        const badge = D.badge('ذخیره‌نشده', 'orange');
        badge.classList.add('cmq-unsaved');
        chips.appendChild(badge);
      }
      updateSummary();
    }

    function refreshCard(item) {
      const next = buildCard(item);
      const current = cardByKey.get(item.key);
      if (current && current.parentNode) current.parentNode.replaceChild(next, current);
      cardByKey.set(item.key, next);
      next.style.display = matchesFilter(item) ? '' : 'none';
      updateSummary();
    }

    function syncOrder() {
      session.items.forEach((item) => {
        const node = cardByKey.get(item.key);
        if (node) listHost.appendChild(node);
      });
      session.items.forEach((item) => {
        const node = cardByKey.get(item.key);
        if (!node) return;
        const index = node.querySelector('.cmq-q-index');
        if (index) index.textContent = U.faNum(session.items.indexOf(item) + 1);
      });
      updateSummary();
    }

    async function approveItem(item) {
      try {
        const result = await client().post(wsPath('/cmq-reviews/' + review.id + '/approvals'), {
          draftKey: item.key,
          question: CM.CMQ.toServerPayload(item.draft, session.report),
          position: session.items.indexOf(item)
        });
        const applied = CM.CMQReview.approve(session, item.key, result && result.approval ? result.approval.contentHash : null);
        if (!applied.approved) {
          D.toast('این سؤال قابل تأیید نیست؛ ابتدا خطاهای آن را برطرف کنید.', 'error');
          return;
        }
        dirty.delete(item.key);
        const warnings = (result && result.warnings) || [];
        if (warnings.length) {
          D.toast('سؤال تأیید شد، با ' + U.faNum(warnings.length) + ' هشدار: ' + messages(warnings), 'error');
        } else {
          D.toast('سؤال تأیید شد.', 'success');
        }
        refreshCard(item);
        focusNextPending(item);
      } catch (error) {
        D.toast(error.message || 'تأیید سؤال انجام نشد.', 'error');
      }
    }

    /**
     * Records the teacher's explicit confirmation that this question's answer
     * key is correct.
     *
     * It is deliberately a separate action from approving the content: the
     * automatic mode needs the answer's origin to be traceable, and a key the
     * teacher rewrote is only traceable once they say the key itself is right.
     * The server signs that statement over this review session, this draft and
     * this exact answer, so an edit afterwards makes it stale and the question
     * must be confirmed again.
     */
    async function confirmAnswerItem(item) {
      try {
        await client().post(
          wsPath('/cmq-reviews/' + review.id + '/answers/' + encodeURIComponent(item.key) + '/confirm'),
          { question: CM.CMQ.toServerPayload(item.draft, session.report) }
        );
        CM.CMQReview.confirmAnswer(session, item.key);
        D.toast('درستی پاسخ تأیید شد.', 'success');
        refreshCard(item);
      } catch (error) {
        D.toast(error.message || 'تأیید درستی پاسخ انجام نشد.', 'error');
      }
    }

    /** After an approval, bring the next undecided question into view. */
    function focusNextPending(item) {
      const index = session.items.indexOf(item);
      const next = session.items
        .slice(index + 1)
        .concat(session.items.slice(0, index))
        .find((row) => !row.approved && !row.excluded && row.draft.status !== 'invalid' &&
          CM.CMQ.isTeacherApprovable(row.draft) &&
          (!(session.autoGradeOnly === true) || CM.CMQ.isAutoGradableDraft(row.draft)));
      const node = next && cardByKey.get(next.key);
      if (node && node.scrollIntoView) node.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }

    /**
     * Re-reads this session's approvals from the server and reconciles the
     * session with them.
     *
     * After a save or a withdrawal the screen must not trust its own memory:
     * the approval list and the content hash the import will check are the
     * server's facts, so they are read back and the cards that changed are
     * repainted.
     */
    async function refreshServerApprovals() {
      const state = await client().get(wsPath('/cmq-reviews/' + review.id));
      const result = CM.CMQReview.reconcile(session, state.approvals || []);
      result.changed.forEach((key) => {
        const item = itemByKey(key);
        if (item) refreshCard(item);
      });
      return result;
    }

    async function revokeItem(item) {
      try {
        await client().del(wsPath('/cmq-reviews/' + review.id + '/approvals/' + encodeURIComponent(item.key)));
      } catch (error) {
        D.toast(error.message || 'لغو تأیید انجام نشد.', 'error');
        return;
      }
      CM.CMQReview.revoke(session, item.key);
      // The approval is the server's record; it is read back, not assumed.
      try {
        await refreshServerApprovals();
      } catch (error) {
        D.toast('وضعیت تأیید از سرور خوانده نشد: ' + (error.message || ''), 'error');
      }
      D.toast('تأیید سؤال لغو شد.', 'success');
      refreshCard(item);
    }

    async function saveItem(item, patch) {
      const wasApproved = item.approved;
      CM.CMQReview.update(session, item.key, patch);
      dirty.delete(item.key);
      // The server-side approval was given for the previous content, so it is
      // withdrawn here as well: the import route would refuse the new content
      // anyway, and the teacher should see that the question needs a new review.
      if (wasApproved) {
        try {
          await client().del(wsPath('/cmq-reviews/' + review.id + '/approvals/' + encodeURIComponent(item.key)));
        } catch (error) {
          D.toast('تأیید قبلی لغو نشد: ' + (error.message || ''), 'error');
        }
      }
      // The approval state and the content hash the import will check are the
      // server's facts; the screen reads them back after the save.
      try {
        await refreshServerApprovals();
      } catch (error) {
        D.toast('وضعیت تأیید از سرور خوانده نشد: ' + (error.message || ''), 'error');
      }
      D.toast(
        wasApproved ? 'تغییرات ذخیره شد؛ این سؤال برای انتقال باید دوباره تأیید شود.' : 'تغییرات سؤال ذخیره شد.',
        'success'
      );
      refreshCard(item);
    }

    async function excludeItem(item, excluded) {
      if (excluded && item.approved) {
        try {
          await client().del(wsPath('/cmq-reviews/' + review.id + '/approvals/' + encodeURIComponent(item.key)));
        } catch (error) {
          D.toast(error.message || 'کنارگذاشتن سؤال انجام نشد.', 'error');
          return;
        }
      }
      CM.CMQReview.exclude(session, item.key, excluded);
      D.toast(excluded ? 'سؤال از ورود کنار گذاشته شد.' : 'سؤال به فهرست بازبینی بازگشت.', 'success');
      refreshCard(item);
    }

    function moveItem(item, delta) {
      if (dirty.has(item.key)) {
        D.toast('ابتدا تغییرات این سؤال را ذخیره کنید.', 'error');
        return;
      }
      const result = CM.CMQReview.move(session, item.key, delta);
      if (!result.moved) return;
      syncOrder();
    }

    /**
     * Transfers the approved questions to the bank and returns the stored rows,
     * in the same order as `CM.CMQReview.payloads(session)` — the exam flow
     * pairs each stored question with the reviewed draft by that order.
     */
    async function importApproved() {
      // The API accepts a bounded batch; large or image-heavy packages are
      // split by both count and payload size so one oversized request cannot
      // fail the whole import. Every chunk still carries the session id, so
      // each question is checked against its own approval.
      const chunks = [];
      let current = [];
      let bytes = 0;
      CM.CMQReview.payloads(session).forEach((payload) => {
        const size = JSON.stringify(payload).length;
        if (current.length && (current.length >= 20 || bytes + size > 3 * 1024 * 1024)) {
          chunks.push(current);
          current = [];
          bytes = 0;
        }
        current.push(payload);
        bytes += size;
      });
      if (current.length) chunks.push(current);
      const stored = [];
      const warnings = [];
      for (const questions of chunks) {
        const result = await client().post(wsPath('/questions/import'), { reviewId: session.reviewId, questions: questions });
        (result.questions || []).forEach((row) => stored.push(row));
        (result.warnings || []).forEach((row) => warnings.push(row));
        CM.CMQReview.markImported(session, questions.map((row) => row.draftKey));
      }
      return { stored: stored, warnings: warnings };
    }

    async function finalImport(button) {
      const items = CM.CMQReview.importable(session);
      if (!items.length) {
        D.toast('هیچ سؤال تأییدشده‌ای برای انتقال وجود ندارد.', 'error');
        return;
      }
      const ok = await D.confirmDialog({
        title: 'انتقال به بانک سؤال',
        message: U.faNum(items.length) + ' سؤال تأییدشده به بانک سؤال اضافه می‌شود.',
        detail: 'فقط سؤال‌هایی منتقل می‌شوند که خودتان تأیید کرده‌اید. سؤال‌های تأییدنشده، ناقص، ردشده و کنارگذاشته‌شده منتقل نمی‌شوند و آزمون‌های منتشرشده تغییری نمی‌کنند.',
        confirmText: 'انتقال'
      });
      if (!ok) return;
      button.disabled = true;
      try {
        const result = await importApproved();
        D.toast(U.faNum(result.stored.length) + ' سؤال به بانک سؤال افزوده شد.', 'success');
        if (result.warnings.length) {
          D.toast(
            U.faNum(result.warnings.length) + ' تصویر منتقل نشد (' + messages(result.warnings) + ')؛ آن را کوچک‌تر یا دستی پیوست کنید.',
            'error'
          );
        }
        refresh('questions');
      } catch (error) {
        D.toast(error.message || 'ورود سؤال‌ها انجام نشد.', 'error');
        button.disabled = false;
        // Whatever was imported before the failure is already in the bank; the
        // screen reflects it instead of implying a clean slate.
        session.items.forEach((item) => refreshCard(item));
      }
    }

    /**
     * The second path after review: the approved questions become a new exam
     * directly, without a detour through the question-bank screen. The questions
     * are stored through the same import route as before (so the bank and the
     * exam both have them), and the exam itself is created, previewed and
     * published through the normal exam routes.
     */
    async function startDirectExam(button) {
      const items = CM.CMQReview.importable(session);
      if (!items.length) {
        D.toast('هیچ سؤال تأییدشده‌ای برای ساخت آزمون وجود ندارد.', 'error');
        return;
      }
      const ok = await D.confirmDialog({
        title: 'ساخت آزمون از سؤال‌های تأییدشده',
        message: U.faNum(items.length) + ' سؤال تأییدشده وارد بانک سؤال می‌شود و مستقیماً در یک آزمون جدید قرار می‌گیرد.',
        detail: 'سؤال‌های تأییدنشده، ردشده و کنارگذاشته‌شده وارد آزمون نمی‌شوند. تنظیمات آزمون را کامل می‌کنید و با «ذخیره آزمون» پیش‌نویس ذخیره می‌شود؛ پیش‌نمایش اختیاری است و انتشار از فهرست آزمون‌ها انجام می‌شود.',
        confirmText: 'ساخت آزمون'
      });
      if (!ok) return;
      button.disabled = true;
      try {
        const result = await importApproved();
        const plan = CM.CMQReview.examPlan(session, result.stored, items);
        if (!plan.count) throw new Error('هیچ سؤالی برای ساخت آزمون آماده نشد.');
        session.items.forEach((item) => refreshCard(item));
        openDirectExam(plan);
      } catch (error) {
        D.toast(error.message || 'ساخت آزمون انجام نشد.', 'error');
      } finally {
        button.disabled = false;
      }
    }

    /** Exam settings → preview → publish, all in one place. */
    function openDirectExam(plan) {
      const title = D.input({ value: plan.title, placeholder: 'عنوان آزمون' });
      const grade = D.select(
        [{ value: '', label: '— انتخاب نشده —' }].concat((S.GRADES || []).map((name) => ({ value: name, label: name }))),
        plan.grade || ''
      );
      const subject = D.input({ value: plan.subject || '', placeholder: 'درس' });
      const duration = D.input({ type: 'number', min: '0', step: '1', value: '30' });
      const typeSelect = D.select([{ value: 'graded', label: 'نمره‌دار' }, { value: 'practice', label: 'تمرینی' }], 'graded');
      const description = D.textarea({ rows: 2, placeholder: 'توضیح کوتاه (اختیاری)' });
      const previewHost = h('div', { class: 'cmq-exam-preview' });
      let examId = null;

      // Two independent actions: the draft is saved without ever asking for a
      // preview, and the preview is a real read of the saved draft. Publishing
      // stays on the exams page, where the score table and its 20-point rule are
      // handled, so this dialog never becomes a second publishing path.
      const saveBtn = D.button('ذخیره آزمون', { icon: 'check' });
      const previewBtn = D.button('پیش‌نمایش', { variant: 'secondary', icon: 'eye' });

      function examPayload() {
        return {
          title: title.value.trim(),
          description: description.value.trim(),
          grade: grade.value,
          subject: subject.value.trim(),
          durationMinutes: Number(duration.value) || 0,
          type: typeSelect.value,
          questions: plan.questions.map((row) => ({ questionId: row.questionId, points: Number(row.points) || 0 }))
        };
      }

      function answerText(question) {
        if (!question) return '';
        if (question.type === 'mcq' && Array.isArray(question.options)) {
          return String(question.options[Number(question.correct)] || '');
        }
        if (question.type === 'multi' && Array.isArray(question.correctIndexes)) {
          return question.correctIndexes.map((i) => String((question.options || [])[i] || '')).join('، ');
        }
        if (question.type === 'tf') return CM.schema.tfAnswerSummary(question);
        if (question.type === 'numeric') return question.numericAnswer == null ? '' : String(question.numericAnswer);
        if (Array.isArray(question.acceptedAnswers)) return question.acceptedAnswers.join('، ');
        if (Array.isArray(question.pairs)) return question.pairs.map((pair) => pair.left + ' → ' + pair.right).join('، ');
        return '';
      }

      function renderPreview(preview) {
        const exam = preview.exam || {};
        const keys = new Map((preview.keys || []).map((row) => [row.id, row]));
        previewHost.textContent = '';
        previewHost.appendChild(h('div', { class: 'cmq-exam-summary' },
          D.badge(U.faNum(plan.count) + ' سؤال', 'violet'),
          D.badge('بارم کل ' + U.faNum(plan.total), 'green'),
          D.badge(exam.title || title.value, 'gray'),
          preview.draft ? D.badge('پیش‌نویس (منتشر نشده)', 'orange') : D.badge('منتشرشده', 'green')
        ));
        (exam.questions || []).forEach((question, index) => {
          const key = answerText(keys.get(question.id));
          previewHost.appendChild(h('div', { class: 'cmq-exam-q' },
            h('span', { class: 'num', text: U.faNum(index + 1) }),
            h('div', null,
              D.mathText(question.text || '', { class: 'math-text' }),
              key ? h('div', { class: 'key', text: 'پاسخ: ' + key }) : null
            ),
            h('span', { class: 'pts', text: 'بارم ' + U.faNum(question.points) })
          ));
        });
      }

      /**
       * Creates the draft on the first save and updates it afterwards, so both
       * buttons always act on exactly what the teacher has on screen.
       */
      async function persistDraft() {
        if (!title.value.trim()) {
          D.toast('عنوان آزمون الزامی است.', 'error');
          return false;
        }
        if (!plan.questions.length) {
          D.toast('سؤالی برای این آزمون وجود ندارد.', 'error');
          return false;
        }
        if (!examId) {
          const exam = await client().post(wsPath('/exams'), examPayload());
          examId = exam.id;
        } else {
          await client().patch('/exams/' + examId, examPayload());
        }
        return true;
      }

      /** «ذخیره آزمون»: the draft is stored, with no preview required. */
      async function saveExam() {
        saveBtn.disabled = true;
        try {
          if (!(await persistDraft())) return;
          D.toast('آزمون ذخیره شد؛ از فهرست آزمون‌ها می‌توانید آن را پیش‌نمایش و منتشر کنید.', 'success');
          m.close();
          refresh('exams');
        } catch (error) {
          D.toast(error.message || 'ذخیره آزمون انجام نشد.', 'error');
        } finally {
          saveBtn.disabled = false;
        }
      }

      /** «پیش‌نمایش»: saves the draft, then shows what the student will read. */
      async function previewExam() {
        previewBtn.disabled = true;
        try {
          if (!(await persistDraft())) return;
          const preview = await client().get('/exams/' + examId + '/preview');
          renderPreview(preview);
          D.toast('پیش‌نمایش آماده است؛ برای ذخیره، «ذخیره آزمون» را بزنید.', 'success');
        } catch (error) {
          D.toast(error.message || 'پیش‌نمایش آزمون ممکن نشد.', 'error');
        } finally {
          previewBtn.disabled = false;
        }
      }

      previewBtn.addEventListener('click', previewExam);
      saveBtn.addEventListener('click', saveExam);

      const m = D.modal({
        title: 'آزمون جدید از سؤال‌های تأییدشده',
        subtitle: 'تنظیمات آزمون را کامل کنید و آن را ذخیره کنید؛ پیش‌نمایش اختیاری است و انتشار از فهرست آزمون‌ها انجام می‌شود.',
        wide: true,
        footer: [
          D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
          previewBtn,
          saveBtn
        ]
      });
      D.append(m.body, [
        h('div', { class: 'cmq-exam-summary' },
          D.badge(U.faNum(plan.count) + ' سؤال تأییدشده', 'violet'),
          D.badge('بارم کل ' + U.faNum(plan.total), 'green')
        ),
        h('div', { class: 'cmq-exam-grid' },
          D.field('عنوان آزمون *', title),
          h('div', { class: 'form-grid' }, D.field('پایه تحصیلی', grade), D.field('درس', subject)),
          h('div', { class: 'form-grid' },
            D.field('مدت (دقیقه)', duration, null, 'مدت زمان آزمون برای دانش‌آموز؛ صفر یعنی بدون محدودیت.'),
            D.field('نوع آزمون', typeSelect)
          ),
          D.field('توضیح', description)
        ),
        h('div', { class: 'cmq-panel-head', style: { marginTop: '10px' } }, h('h3', { text: 'پیش‌نمایش آزمون' })),
        previewHost
      ]);
    }

    filter.addEventListener('change', updateSummary);

    ctx().setView(body, [
      ctx().pageHead(
        'بازبینی بستهٔ CMQ Xdars',
        'کارت‌ها فشرده‌اند؛ برای دیدن جزئیات فقط همان سؤال را باز کنید، تأیید کنید و به سؤال بعدی بروید. فقط سؤال‌های تأییدشده وارد بانک سؤال یا آزمون می‌شوند.',
        [backButton]
      ),
      h('div', { class: 'cmq-panel' },
        h('div', { class: 'cmq-panel-head' },
          h('div', { class: 'inline' },
            h('h3', { text: 'خلاصهٔ بسته' }),
            D.infoTip('تعداد سؤال‌ها بر اساس کامل‌بودن فیلدهای اجباری دسته‌بندی شده است: «کامل» یعنی همهٔ فیلدهای اجباری پر است و آمادهٔ تأیید شماست، «نیازمند تکمیل» یعنی باید فیلدهای نام‌برده را کامل کنید. تأیید هر سؤال با تصمیم خود شما ثبت می‌شود.'),
            D.badge('جلسه بازبینی ' + String(review.id).slice(0, 8), 'gray')
          ),
          filter
        ),
        summaryHost,
        progressHost,
        contentHost,
        (session.report.warnings || []).length
          ? ctx().infoBox(U.faNum(session.report.warnings.length) + ' هشدار بسته: ' + messages(session.report.warnings))
          : null,
        h('div', { class: 'btn-row', style: { marginTop: '12px' } }, importButton, examButton)
      ),
      listHost
    ]);

    session.items.forEach((item) => {
      const node = buildCard(item);
      cardByKey.set(item.key, node);
      listHost.appendChild(node);
    });
    updateSummary();
  }

  // ------------------------------------------------------------------ exams

  function openExamForm(exam, questions) {
    CM.taxonomyFields
      .load(client())
      .then((catalog) => buildExamForm(exam, questions, catalog))
      .catch(() => buildExamForm(exam, questions, CM.taxonomy.catalog()));
  }

  function buildExamForm(exam, questions, catalog) {
    const data = exam || {};
    // The chosen questions keep an explicit order; it is sent as the array
    // order, which the server stores as each question's position.
    // Every score belongs to the teacher: nothing here is locked to the package
    // or to any document, so a split or a rebalance may change all of them.
    let chosen = (data.questions || []).map((row) => ({ questionId: row.questionId, points: Number(row.points) || 0 }));
    const bankById = new Map(questions.map((row) => [row.id, row]));

    const title = D.input({ value: data.title || '', placeholder: 'عنوان آزمون' });
    const description = D.textarea({ rows: 2, value: data.description || '', placeholder: 'توضیح کوتاه (اختیاری)' });
    const duration = D.input({ type: 'number', min: '0', value: String(data.durationMinutes == null ? 30 : data.durationMinutes) });
    const typeSelect = D.select(
      [{ value: 'graded', label: 'نمره‌دار' }, { value: 'practice', label: 'تمرینی' }],
      data.type || 'graded'
    );

    // Exam controls. Each switch defaults to the behaviour every exam had before
    // the controls existed, so an old exam opens with «going back allowed» and
    // nothing else ticked. The server re-normalises these three keys on save and
    // freezes them into the published snapshot, so a switch can never drift while
    // a student is sitting the exam.
    const examSettings = data.settings || {};
    const shuffleBox = h('input', { type: 'checkbox', checked: examSettings.shuffleQuestions === true });
    const previousBox = h('input', { type: 'checkbox', checked: examSettings.allowPreviousQuestion !== false });
    const proctoringBox = h('input', { type: 'checkbox', checked: examSettings.proctoring === true });

    // The exam's own grade/subject pre-fill the question picker and narrow the
    // initial list to the right part of the bank.
    const gradeNames = (catalog.grades || []).filter((row) => row.active !== false).map((row) => row.name);
    // The exam starts on the teacher's own grade when the catalog knows it.
    const teacherGrade = CM.teacherDefaults.grade(state().session);
    const initialGrade = data.grade || (gradeNames.indexOf(teacherGrade) >= 0 ? teacherGrade : gradeNames[0]) || 'ششم';
    const gradeSelect = D.select(gradeNames.map((name) => ({ value: name, label: name })), initialGrade);
    // دهم تا دوازدهم split into شاخه/رشته before the subject list.
    const branchSelect = D.select([], '');
    const fieldSelect = D.select([], '');
    // The exam's subject narrows the question picker; fillSubjects() below owns
    // its options and is called once the taxonomy has been resolved.
    const subjectSelect = D.select([], '');
    const branchField = D.field('شاخه تحصیلی', branchSelect);
    const fieldField = D.field('رشته تحصیلی', fieldSelect);
    function fillSelectNames(select, names, selected, placeholder) {
      select.textContent = '';
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = placeholder || '— همه —';
      select.appendChild(empty);
      names.forEach((name) => {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        if (name === selected) option.selected = true;
        select.appendChild(option);
      });
    }
    function fillFields(preferredBranch, preferredField) {
      const branches = CM.taxonomyFields.branchNames(catalog, gradeSelect.value);
      branchField.style.display = branches.length ? '' : 'none';
      fieldField.style.display = branches.length ? '' : 'none';
      fillSelectNames(branchSelect, branches, preferredBranch || '', '— انتخاب شاخه —');
      const fields = CM.taxonomyFields.fieldNames(catalog, gradeSelect.value, branchSelect.value);
      fillSelectNames(
        fieldSelect,
        fields,
        preferredField || '',
        branchSelect.value ? '— انتخاب رشته —' : '— ابتدا شاخه —'
      );
      fieldSelect.disabled = !branchSelect.value;
    }
    function fillSubjects(preferred) {
      const names = CM.taxonomyFields.subjectNames(catalog, gradeSelect.value, fieldSelect.value);
      const list = names.length ? names : (catalog.subjects || []).map((row) => row.name);
      const current = preferred != null ? preferred : subjectSelect.value || '';
      subjectSelect.textContent = '';
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = '— انتخاب درس —';
      subjectSelect.appendChild(empty);
      list.forEach((name) => {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        if (name === current) option.selected = true;
        subjectSelect.appendChild(option);
      });
      if (current && list.indexOf(current) < 0) {
        const legacy = document.createElement('option');
        legacy.value = current;
        legacy.textContent = current + ' (قدیمی)';
        legacy.selected = true;
        subjectSelect.appendChild(legacy);
      }
      if (!subjectSelect.value && list.length) subjectSelect.value = list[0];
    }
    fillFields(data.branch || '', data.field || '');
    fillSubjects(data.subject || '');
    gradeSelect.addEventListener('change', () => {
      fillFields('', '');
      fillSubjects('');
    });
    branchSelect.addEventListener('change', () => {
      fillFields(branchSelect.value, '');
      fillSubjects('');
    });
    fieldSelect.addEventListener('change', () => fillSubjects(''));

    const chosenHost = h('div', { class: 'list' });
    const addFromBankButton = D.button('افزودن از بانک سؤال', {
      variant: 'secondary',
      icon: 'bank',
      onclick: () =>
        CM.teacherQuestionBank.openPicker({
          exam: {
            grade: gradeSelect.value,
            branch: branchSelect.value,
            field: fieldSelect.value,
            subject: subjectSelect.value
          },
          selectedIds: chosen.map((row) => row.questionId),
          onAddMany: (rows) => {
            let added = 0;
            let skipped = 0;
            rows.forEach((question) => {
              bankById.set(question.id, question);
              if (chosen.some((row) => row.questionId === question.id)) {
                skipped += 1;
                return;
              }
              chosen.push({
                questionId: question.id,
                points: Number(question.points) || 1
              });
              added += 1;
            });
            drawChosen();
            if (added) {
              D.toast(U.faNum(added) + ' سؤال به آزمون اضافه شد' + (skipped ? ' · ' + U.faNum(skipped) + ' تکراری رد شد' : '') + '.', 'success');
            } else {
              D.toast('همه سؤال‌های انتخاب‌شده از قبل در آزمون هستند.', 'error');
            }
          }
        })
    });

    function moveChosen(index, delta) {
      const target = index + delta;
      if (target < 0 || target >= chosen.length) return;
      const next = chosen.slice();
      const row = next.splice(index, 1)[0];
      next.splice(target, 0, row);
      chosen = next;
      drawChosen();
    }

    // ------------------------------------------------------- scoring (بارم‌بندی)
    // The exam total is the sum of the per-question points and is shown live.
    // Every score is the teacher's to change: the even split and the
    // proportional rebalancing may touch any of them. Both run only from a
    // teacher action, and the score table is confirmed once more before
    // publishing.
    const DEFAULT_TOTAL = CM.scoring.DEFAULT_TOTAL;
    const scoreTotal = h('span', { class: 'badge badge-violet', text: '' });
    const scoreDiff = h('span', { class: 'badge', text: '' });
    const targetInput = D.input({ type: 'number', min: '1', max: '100', step: '0.25', value: String(DEFAULT_TOTAL) });
    const scoreHint = h('div', { class: 'muted small' });

    function targetTotal() {
      const target = Number(targetInput.value) || 0;
      return target > 0 ? target : 0;
    }

    function chosenTotal() {
      return CM.scoring.totalOf(chosen);
    }

    function updateScoreSummary() {
      const total = chosenTotal();
      const target = targetTotal();
      scoreTotal.textContent = 'مجموع بارم: ' + U.faNum(total);
      if (!chosen.length) {
        scoreDiff.textContent = '';
        scoreDiff.className = 'badge';
        scoreHint.textContent = '';
        return;
      }
      const diff = U.roundTo(total - target, 2);
      if (Math.abs(diff) < 0.001) {
        scoreDiff.textContent = 'برابر بارم کل هدف';
        scoreDiff.className = 'badge badge-green';
      } else if (diff > 0) {
        scoreDiff.textContent = 'بیشتر از هدف: ' + U.faNum(diff);
        scoreDiff.className = 'badge badge-orange';
      } else {
        scoreDiff.textContent = 'کمتر از هدف: ' + U.faNum(-diff);
        scoreDiff.className = 'badge badge-orange';
      }
      scoreHint.textContent =
        'بارم کل آزمون همان مجموع بارم سؤال‌هاست و پیش از انتشار، جدول بارم‌ها را تأیید می‌کنید.';
    }

    function guidance(reason) {
      switch (reason) {
        case 'TARGET_TOO_LOW':
          return 'با حداقل ۰٫۲۵ برای هر سؤال، رسیدن به این مجموع ممکن نیست؛ بارم کل هدف یا بارم سؤال‌ها را اصلاح کنید.';
        case 'TARGET_TOO_HIGH':
          return 'با سقف ۱۰۰ برای هر سؤال، رسیدن به این مجموع ممکن نیست؛ بارم کل هدف را کم کنید.';
        case 'TARGET_INVALID':
          return 'بارم کل هدف معتبر نیست؛ یک عدد مثبت وارد کنید.';
        case 'TARGET_NOT_QUARTER':
          return 'برای تقسیم مساوی، بارم کل هدف را مضربی از ۰٫۲۵ وارد کنید.';
        case 'NO_ADJUSTABLE':
          return 'سؤالی برای تقسیم خودکار در دسترس نیست؛ بارم‌ها را دستی تعیین کنید.';
        default:
          return 'بارم کل هدف یا بارم سؤال‌ها را اصلاح کنید.';
      }
    }

    // Proportional rebalancing after the teacher edits one score: the other
    // adjustable questions move so the total lands on the target. When the
    // bounds make the target unreachable nothing changes and the teacher is
    // told why instead of seeing a silent adjustment.
    function rebalanceAfterEdit(index) {
      const target = targetTotal();
      if (!(target > 0)) {
        D.toast('بارم کل هدف را وارد کنید.', 'error');
        return;
      }
      const result = CM.scoring.rebalance(chosen, index, target);
      if (result.ok) {
        chosen = result.rows;
        D.toast('بارم سایر سؤال‌ها متناسب با بارم کل هدف (' + U.faNum(target) + ') بازتنظیم شد.', 'success');
        return;
      }
      if (result.reason !== 'NO_ADJUSTABLE') D.toast(guidance(result.reason), 'error');
    }

    // Suggests an even split of the target total in 0.25 steps. It runs only on
    // the teacher's click and may change every score in the table.
    function suggestPoints() {
      if (!chosen.length) {
        D.toast('ابتدا سؤال اضافه کنید.', 'error');
        return;
      }
      const target = targetTotal();
      if (!(target > 0)) {
        D.toast('بارم کل هدف را وارد کنید.', 'error');
        return;
      }
      const result = CM.scoring.evenSplit(target, chosen.length);
      if (!result.ok) {
        D.toast(guidance(result.reason), 'error');
        return;
      }
      let cursor = 0;
      chosen.forEach((row) => {
        row.points = result.points[cursor];
        cursor += 1;
      });
      drawChosen();
      D.toast('بارم‌ها به‌صورت پیشنهادی تقسیم شد؛ هر مقدار را می‌توانید ویرایش کنید.', 'success');
    }

    targetInput.addEventListener('change', updateScoreSummary);

    function drawChosen() {
      chosenHost.textContent = '';
      if (!chosen.length) {
        chosenHost.appendChild(h('p', { class: 'muted small', text: 'هنوز سؤالی انتخاب نشده است؛ از فهرست پایین اضافه کنید.' }));
        updateScoreSummary();
        return;
      }
      chosen.forEach((entry, index) => {
        const question = bankById.get(entry.questionId) || { text: 'سؤال نامشخص', type: '' };
        const points = D.input({ type: 'number', min: '0.25', max: '100', step: 'any', value: String(entry.points) });
        points.addEventListener('change', () => {
          const scored = CM.scoring.readScore(points.value);
          if (scored.state !== 'ok') {
            // The invalid value stays visible; the save guard blocks it and the
            // summary keeps telling the teacher what is wrong.
            entry.points = 0;
            updateScoreSummary();
            D.toast('بارم هر سؤال باید بیشتر از صفر و حداکثر ۱۰۰ باشد.', 'error');
            return;
          }
          entry.points = scored.value;
          updateScoreSummary();
          rebalanceAfterEdit(index);
          drawChosen();
        });
        chosenHost.appendChild(
          h(
            'div',
            { class: 'list-item' },
            h(
              'div',
              { class: 'grow' },
              h('b', { text: U.faNum(index + 1) + '. ' + String(question.text || '').slice(0, 70) }),
              h('small', { class: 'muted', text: typeLabel(question.type) })
            ),
            h(
              'div',
              { class: 'inline' },
              h('span', { class: 'muted small', text: 'بارم' }),
              points,
              D.iconButton('up', 'انتقال به بالا', () => moveChosen(index, -1)),
              D.iconButton('down', 'انتقال به پایین', () => moveChosen(index, 1)),
              D.iconButton(
                'trash',
                'حذف از آزمون',
                () => {
                  chosen = chosen.filter((row) => row !== entry);
                  drawChosen();
                },
                'danger'
              )
            )
          )
        );
      });
      updateScoreSummary();
    }

    drawChosen();

    // Fill in the text of already-chosen questions without loading the bank.
    async function hydrateChosen() {
      const missing = chosen.map((row) => row.questionId).filter((id) => id && !bankById.has(id));
      if (!missing.length) return;
      try {
        const rows = await client().post(wsPath('/questions/lookup'), { ids: missing });
        rows.forEach((row) => bankById.set(row.id, row));
        drawChosen();
      } catch (error) {
        /* a missing detail never blocks editing the exam */
      }
    }
    hydrateChosen();

    const m = D.modal({
      title: exam ? 'ویرایش آزمون' : 'آزمون جدید',
      subtitle: 'سؤال‌ها هنگام انتشار به نسخهٔ ثابت تبدیل می‌شوند.',
      wide: true,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button(exam ? 'ذخیره تغییرات' : 'ساخت پیش‌نویس آزمون', {
          onclick: () => {
            if (!title.value.trim()) {
              D.toast('عنوان آزمون الزامی است.', 'error');
              return;
            }
            if (!chosen.length) {
              D.toast('حداقل یک سؤال انتخاب کنید.', 'error');
              return;
            }
            if (chosen.some((row) => !(Number(row.points) > 0))) {
              D.toast('بارم هر سؤال باید بیشتر از صفر باشد.', 'error');
              return;
            }
            ctx().withBusy(null, async () => {
              const payload = {
                title: title.value.trim(),
                description: description.value.trim(),
                grade: gradeSelect.value,
                subject: subjectSelect.value,
                durationMinutes: Number(duration.value) || 0,
                type: typeSelect.value,
                // The three controls travel with every save. Keys this form does
                // not edit are preserved as they were.
                settings: Object.assign({}, examSettings, {
                  shuffleQuestions: shuffleBox.checked,
                  allowPreviousQuestion: previousBox.checked,
                  proctoring: proctoringBox.checked
                }),
                questions: chosen.map((row) => ({ questionId: row.questionId, points: Number(row.points) || 0 }))
              };
              if (exam) await client().patch('/exams/' + exam.id, payload);
              else await client().post(wsPath('/exams'), payload);
              D.toast(exam ? 'آزمون به‌روزرسانی شد.' : 'پیش‌نویس آزمون ساخته شد.', 'success');
              m.close();
              refresh('exams');
            })();
          }
        })
      ]
    });
    D.append(m.body, [
      D.field('عنوان آزمون *', title),
      h('div', { class: 'form-grid' }, D.field('پایه تحصیلی', gradeSelect), D.field('درس', subjectSelect)),
      h('div', { class: 'form-grid' }, branchField, fieldField),
      h('div', { class: 'form-grid' }, D.field('مدت (دقیقه)', duration), D.field('نوع آزمون', typeSelect)),
      D.field('توضیح', description),
      h(
        'div',
        { class: 'card', style: { marginTop: '12px' } },
        h('div', { class: 'card-head' }, h('h3', { text: 'کنترل آزمون' })),
        h('label', { class: 'check' }, shuffleBox, h('span', { text: 'ترتیب سؤال‌ها برای هر دانش‌آموز تصادفی شود' })),
        h(
          'label',
          { class: 'check' },
          previousBox,
          h('span', { text: 'دانش‌آموز می‌تواند به سؤال‌های قبلی برگردد' })
        ),
        h(
          'label',
          { class: 'check' },
          proctoringBox,
          h('span', { text: 'ثبت رویدادهای نظارتی (خروج از پنجره، کپی)' })
        ),
        h('p', {
          class: 'muted small',
          text: 'این تنظیمات هنگام انتشار در نسخهٔ ثابت آزمون قفل می‌شوند و برای همهٔ شرکت‌کننده‌ها یکسان‌اند.'
        })
      ),
      h(
        'div',
        { class: 'field' },
        h('div', { class: 'inline bank-add-row' }, h('span', { class: 'field-label', text: 'سؤال‌ها و بارم' }), addFromBankButton),
        chosenHost
      ),
      h(
        'div',
        { class: 'card', style: { marginTop: '12px' } },
        h('div', { class: 'card-head' }, h('h3', { text: 'بارم‌بندی' }), scoreTotal, scoreDiff),
        h(
          'div',
          { class: 'inline', style: { flexWrap: 'wrap', alignItems: 'flex-end', gap: '10px' } },
          D.field('بارم کل هدف', targetInput),
          D.button('پیشنهاد تقسیم بارم', { variant: 'secondary', small: true, onclick: suggestPoints })
        ),
        scoreHint
      )
    ]);
  }

  async function previewExam(examId) {
    const preview = await client().get('/exams/' + examId + '/preview');
    const keys = new Map((preview.keys || []).map((row) => [row.id, row]));
    const m = D.modal({
      title: 'پیش‌نمایش: ' + preview.exam.title,
      subtitle: preview.draft ? 'پیش‌نمایش پیش‌نویس (منتشر نشده) — نمای دانش‌آموز همراه با کلید پاسخ' : 'نمای دانش‌آموز همراه با کلید پاسخ',
      wide: true,
      footer: [D.button('بستن', { onclick: () => m.close() })]
    });
    D.append(m.body, [
      h('p', { class: 'muted', text: 'مدت: ' + U.faNum(preview.exam.duration) + ' دقیقه — مجموع بارم: ' + U.faNum(preview.exam.totalScore) }),
      h(
        'div',
        { class: 'list' },
        (preview.exam.questions || []).map((question, index) => {
          const key = keys.get(question.id) || {};
          const options = question.options && question.options.length ? ' — گزینه‌ها: ' + question.options.join(' / ') : '';
          // The snapshot keeps both the external image URL and the inline CMQ
          // images; the preview must show exactly what the student receives.
          const media = question.mediaUrl
            ? h('img', {
                src: question.mediaUrl,
                alt: 'تصویر سؤال ' + U.faNum(index + 1),
                referrerpolicy: 'no-referrer',
                loading: 'lazy',
                style: { maxWidth: '100%', borderRadius: '10px', marginTop: '8px' }
              })
            : null;
          const gallery = D.assetGallery(question.assets, { alt: 'تصویر سؤال ' + U.faNum(index + 1) });
          return h(
            'div',
            { class: 'list-item' },
            h(
              'div',
              { class: 'grow' },
              h('b', { text: 'سؤال ' + U.faNum(index + 1) + ' — ' + typeLabel(question.type) + ' (' + U.faNum(question.points) + ' نمره)' }),
              D.mathText(question.text, { class: 'math-text' }),
              D.formulas(question),
              media,
              gallery,
              h('small', { class: 'muted', text: 'کلید: ' + answerKeyText(key) + options })
            )
          );
        })
      )
    ]);
  }

  function answerKeyText(key) {
    if (!key || !key.type) return '—';
    if (key.type === 'tf') return CM.schema.tfAnswerSummary(key) || '—';
    if (key.type === 'mcq') return key.options && typeof key.correct === 'number' ? key.options[key.correct] : String(key.correct);
    if (key.type === 'multi') return (key.correctIndexes || []).map((index) => (key.options || [])[index]).join(' / ') || '—';
    if (key.type === 'numeric') return U.faNum(key.numericAnswer) + (key.tolerance ? ' ± ' + U.faNum(key.tolerance) : '');
    if (key.type === 'short' || key.type === 'fill') return (key.acceptedAnswers || []).join(' / ') || '—';
    if (key.type === 'matching') return (key.pairs || []).map((pair) => pair.left + ' = ' + pair.right).join(' / ');
    return 'تصحیح دستی';
  }

  const EXAM_DEFAULT_TOTAL = 20;

  /**
   * Publishing finalizes the score table. The teacher sees every question with
   * its points and the total before confirming — the total can never change
   * behind their back, and a mismatch with the default total of 20 is stated.
   */
  async function confirmPublish(row) {
    const links = row.questions || [];
    if (!links.length) {
      D.toast('آزمون بدون سؤال قابل انتشار نیست.', 'error');
      return;
    }
    let bank = [];
    try {
      bank = await client().post(wsPath('/questions/lookup'), { ids: links.map((link) => link.questionId) });
    } catch (error) {
      bank = [];
    }
    const byId = new Map((bank || []).map((question) => [question.id, question]));
    const total = U.roundTo(links.reduce((sum, link) => sum + (Number(link.points) || 0), 0), 2);
    const diff = U.roundTo(total - EXAM_DEFAULT_TOTAL, 2);
    const balanced = Math.abs(diff) < 0.001;
    const planHost = h('div');
    const publishBtn = D.button('تأیید بارم‌ها و انتشار', {
      onclick: () =>
        ctx().withBusy(null, async () => {
          await client().post('/exams/' + row.id + '/publish');
          D.toast('آزمون منتشر شد.', 'success');
          m.close();
          refresh('exams');
        })()
    });
    const m = D.modal({
      title: 'تأیید جدول بارم‌ها',
      subtitle: 'آزمون پس از انتشار قابل ویرایش نیست؛ مجموع بارم‌ها را بررسی و تأیید کنید.',
      wide: true,
      footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), publishBtn]
    });
    D.append(m.body, [
      h(
        'div',
        { class: 'inline', style: { gap: '8px', flexWrap: 'wrap' } },
        D.badge('مجموع بارم: ' + U.faNum(total), 'violet'),
        Math.abs(diff) < 0.001
          ? D.badge('برابر بارم کل هدف (' + U.faNum(EXAM_DEFAULT_TOTAL) + ')', 'green')
          : D.badge(
              diff > 0
                ? 'بیشتر از ' + U.faNum(EXAM_DEFAULT_TOTAL) + ': ' + U.faNum(diff)
                : 'کمتر از ' + U.faNum(EXAM_DEFAULT_TOTAL) + ': ' + U.faNum(-diff),
              'orange'
            ),
        D.badge(U.faNum(links.length) + ' سؤال', 'gray')
      ),
      D.dataTable({
        columns: [
          { title: 'سؤال', render: (item) => h('div', null, D.mathText(item.text, { tag: 'span', class: 'math-text' }), D.formulas(item)) },
          { title: 'نوع', render: (item) => typeLabel(item.type) },
          { title: 'بارم', render: (item) => U.faNum(item.points) }
        ],
        rows: links.map((link, index) => {
          const question = byId.get(link.questionId) || {};
          return {
            text: U.faNum(index + 1) + '. ' + String(question.text || 'سؤال نامشخص').slice(0, 90),
            type: question.type || '',
            points: Number(link.points) || 0,
            formulas: Array.isArray(question.formulas) ? question.formulas : []
          };
        })
      }),
      balanced
        ? null
        : h('p', { class: 'muted small', text: 'مجموع بارم با بارم کل پیش‌فرض (۲۰) برابر نیست؛ آزمون تا رسیدن به ۲۰ نمره منتشر نمی‌شود.' }),
      planHost
    ]);
    if (!balanced) {
      // One action only: while a proposal exists the ordinary publish button
      // would be refused by the server, so it is replaced by the proposal's own
      // «اعمال پیشنهاد و انتشار» in the footer.
      publishBtn.style.display = 'none';
      await showScorePlan(row, links, planHost, m, publishBtn);
    }
  }

  /**
   * A table of the marks a balanced table would carry: the question, its mark
   * now and the mark proposed, so the teacher reads the change per question
   * instead of one long sentence.
   */
  function scorePlanTable(proposal, positionOf) {
    const rows = proposal.changes
      .map((change) => ({
        position: positionOf(change.questionId),
        from: Number(change.from) || 0,
        to: Number(change.to) || 0
      }))
      .sort((a, b) => a.position - b.position);
    return D.dataTable({
      columns: [
        { title: 'سؤال', render: (item) => U.faNum(item.position) },
        { title: 'بارم فعلی', render: (item) => U.faNum(item.from) },
        { title: 'بارم پیشنهادی', render: (item) => D.badge(U.faNum(item.to), 'violet') }
      ],
      rows: rows
    });
  }

  /**
   * The proposal the server makes for a table that is not exactly 20 points.
   * Applying it is the teacher's decision: the marks are written first and the
   * exam published only after the server accepted them.
   */
  async function showScorePlan(row, links, host, modal, publishBtn) {
    const positionOf = (questionId) => links.findIndex((link) => link.questionId === questionId) + 1;
    ctx().setView(host, h('div', { class: 'loading', text: 'در حال محاسبهٔ پیشنهاد بارم…' }));
    let proposal = null;
    try {
      proposal = await client().post('/exams/' + row.id + '/score-plan', {});
    } catch (error) {
      proposal = null;
    }
    if (!proposal || !proposal.ok || !proposal.changes.length) {
      ctx().setView(
        host,
        D.notice(
          (proposal && proposal.message) || 'توزیع خودکار بارم برای این آزمون ممکن نیست؛ بارم سؤال‌ها را دستی ویرایش کنید.',
          'error'
        )
      );
      // Nothing to apply: the exam stays a draft until the teacher fixes the
      // marks, so publishing from here is not offered at all.
      return;
    }
    if (publishBtn) publishBtn.style.display = 'none';
    const applyBtn = D.button('اعمال پیشنهاد و انتشار', {
      icon: 'check',
      onclick: () =>
        ctx().withBusy(null, async () => {
          applyBtn.disabled = true;
          try {
            await client().patch('/exams/' + row.id, {
              questions: proposal.items.map((item) => ({ questionId: item.questionId, points: item.points }))
            });
            await client().post('/exams/' + row.id + '/publish');
            D.toast('بارم‌ها به ۲۰ تنظیم و آزمون منتشر شد.', 'success');
            modal.close();
            refresh('exams');
          } catch (error) {
            D.toast(error.message || 'اعمال پیشنهاد بارم انجام نشد.', 'error');
            applyBtn.disabled = false;
          }
        })()
    });
    ctx().setView(
      host,
      h(
        'div',
        { class: 'score-plan' },
        h(
          'div',
          { class: 'card-head' },
          h('h4', { text: 'پیشنهاد توزیع بارم' }),
          D.badge('مجموع فعلی ' + U.faNum(proposal.total) + ' → هدف ' + U.faNum(proposal.target), 'gray')
        ),
        h('p', {
          class: 'muted small',
          text: 'برای رسیدن به ' + U.faNum(proposal.target) + ' نمره، بارم این سؤال‌ها به‌صورت متناسب تغییر می‌کند:'
        }),
        scorePlanTable(proposal, positionOf)
      )
    );
    // The primary action belongs in the footer, where every modal keeps it, and
    // it comes first: in this RTL layout that is the reading edge, ahead of
    // «انصراف». On a phone it takes the whole row, so it can never be squeezed
    // beside the cancel button or pushed out of the panel.
    applyBtn.classList.add('score-plan-apply');
    modal.footer.insertBefore(applyBtn, modal.footer.firstChild);
  }

  async function renderExams(body) {
    // The exam list never pulls the whole question bank: chosen question texts
    // are loaded in one small batch when the form opens. The list itself is
    // paged by the server, so a teacher with more exams than one response can
    // hold still sees all of them.
    const list = pagedList(wsPath('/exams'));
    const tableHost = h('div');
    const countBadge = D.badge('…', 'violet');
    let drawing = 0;

    function actions(row) {
      const buttons = [];
      if (row.status === 'draft') {
        buttons.push(D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => openExamForm(row, []) }));
        buttons.push(D.button('پیش‌نمایش', { variant: 'ghost', small: true, onclick: () => ctx().withBusy(null, () => previewExam(row.id))() }));
        buttons.push(D.button('انتشار', { small: true, onclick: () => confirmPublish(row) }));
      } else {
        buttons.push(D.button('پیش‌نمایش', { variant: 'ghost', small: true, onclick: () => ctx().withBusy(null, () => previewExam(row.id))() }));
      }
      if (row.status === 'published') {
        buttons.push(
          D.button('بایگانی', {
            variant: 'ghost',
            small: true,
            onclick: () =>
              ctx().withBusy(null, async () => {
                await client().post('/exams/' + row.id + '/archive');
                D.toast('آزمون بایگانی شد.', 'success');
                draw();
              })()
          })
        );
      }
      buttons.push(
        D.button('انتشار در بانک', {
          variant: 'ghost',
          small: true,
          icon: 'upload',
          onclick: () => CM.sharedExamBank.openPublish(row, () => refresh('exam-bank'))
        })
      );
      buttons.push(
        D.button('تکثیر', {
          variant: 'ghost',
          small: true,
          icon: 'copy',
          onclick: () =>
            ctx().withBusy(null, async () => {
              await client().post('/exams/' + row.id + '/duplicate');
              D.toast('آزمون به‌صورت پیش‌نویس تکثیر شد.', 'success');
              draw();
            })()
        })
      );
      buttons.push(
        D.button('حذف', {
          variant: 'ghost',
          small: true,
          onclick: async () => {
            const ok = await D.confirmDialog({
              title: 'حذف آزمون',
              message: 'آزمون «' + row.title + '» حذف شود؟ آزمون دارای شرکت‌کننده قابل حذف نیست.',
              danger: true,
              confirmText: 'حذف'
            });
            if (!ok) return;
            ctx().withBusy(null, async () => {
              await client().del('/exams/' + row.id);
              D.toast('آزمون حذف شد.', 'success');
              draw();
            })();
          }
        })
      );
      return h('div', { class: 'inline' }, buttons);
    }

    async function draw() {
      const mine = ++drawing;
      ctx().setView(tableHost, h('div', { class: 'loading', text: 'در حال بارگذاری آزمون‌ها…' }));
      let result;
      try {
        result = await list.load();
      } catch (error) {
        if (mine === drawing) ctx().setView(tableHost, ctx().errorBox((error && error.message) || 'بارگذاری فهرست آزمون‌ها ممکن نشد.'));
        return;
      }
      if (!result || mine !== drawing) return;
      countBadge.textContent = U.faNum(result.total) + ' آزمون';
      ctx().setView(
        tableHost,
        result.items.length
          ? D.dataTable({
              columns: [
                { title: 'عنوان', render: (row) => row.title },
                {
                  title: 'وضعیت',
                  render: (row) =>
                    D.badge(
                      row.status === 'published' ? 'منتشرشده' : row.status === 'draft' ? 'پیش‌نویس' : 'بایگانی',
                      row.status === 'published' ? 'green' : 'gray'
                    )
                },
                { title: 'سؤال', render: (row) => U.faNum(row.questions.length) },
                { title: 'بارم کل', render: (row) => U.faNum(row.questions.reduce((sum, item) => sum + (Number(item.points) || 0), 0)) },
                { title: 'مدت', render: (row) => U.faNum(row.durationMinutes) + ' دقیقه' },
                { title: 'شرکت‌کننده', render: (row) => U.faNum(row.attemptCount) },
                { title: 'عملیات', render: (row) => actions(row) }
              ],
              rows: result.items
            })
          : D.emptyState('آزمونی ساخته نشده است.', 'با «آزمون جدید» یک پیش‌نویس بسازید و سؤال‌ها را انتخاب کنید.')
      );
      if (result.totalPages > 1) {
        tableHost.appendChild(
          D.pager({
            page: result.page,
            totalPages: result.totalPages,
            onChange: (next) => {
              list.setPage(next);
              draw();
            }
          })
        );
      }
    }

    ctx().setView(body, [
      ctx().pageHead('آزمون‌ها', 'ساخت، ویرایش، انتشار، پیش‌نمایش و بایگانی آزمون‌ها', [
        D.button('آزمون جدید', { icon: 'plus', onclick: () => openExamForm(null, []) })
      ]),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'فهرست آزمون‌ها' }), countBadge), tableHost)
    ]);
    await draw();
  }

  // ------------------------------------------------------------ assignments

  function openAssignmentForm(exams, classes, students) {
    const published = exams.filter((exam) => exam.status === 'published');
    const examSelect = D.select(published.map((exam) => ({ value: exam.id, label: exam.title })), published[0] ? published[0].id : '');
    const target = D.select(
      [
        { value: 'class', label: 'کلاس' },
        { value: 'student', label: 'دانش‌آموز' },
        { value: 'students', label: 'چند دانش‌آموز' }
      ],
      'class'
    );
    const classSelect = D.select(
      classes.map((row) => ({ value: row.id, label: row.name })),
      CM.teacherDefaults.resolveClass(classes, state().session) || (classes[0] ? classes[0].id : '')
    );
    const studentSelect = D.select(
      students.map((row) => ({ value: row.id, label: row.fullName + ' (' + row.code + ')' })),
      students[0] ? students[0].id : ''
    );
    // «چند دانش‌آموز»: one assignment per ticked student, created by the server
    // in a single transaction. The ticks are the payload — nothing is inferred
    // from the current class filter — and the server refuses a student this
    // workspace does not hold.
    const picked = new Set();
    const pickList = h('div', { class: 'student-pick-list', role: 'group', 'aria-label': 'دانش‌آموزان تخصیص' });
    const pickCount = h('span', { class: 'muted small', role: 'status' });
    function drawPick() {
      pickList.textContent = '';
      if (!students.length) {
        pickList.appendChild(D.emptyState('دانش‌آموزی ثبت نشده است.', 'ابتدا دانش‌آموز اضافه کنید.'));
      }
      students.forEach((row) => {
        const box = h('input', {
          type: 'checkbox',
          checked: picked.has(row.id),
          onchange: (event) => {
            if (event.target.checked) picked.add(row.id);
            else picked.delete(row.id);
            drawPickCount();
          }
        });
        pickList.appendChild(h('label', { class: 'check' }, box, h('span', { text: row.fullName + ' (' + row.code + ')' })));
      });
      drawPickCount();
    }
    function drawPickCount() {
      pickCount.textContent = picked.size ? U.faNum(picked.size) + ' دانش‌آموز انتخاب شده' : 'دانش‌آموزی انتخاب نشده است.';
    }
    drawPick();
    const pickField = D.field(
      'دانش‌آموزان',
      h('div', null, pickList, h('div', { class: 'inline' }, pickCount)),
      'برای هر دانش‌آموز یک تخصیص ساخته می‌شود؛ دانش‌آموزی که همین آزمون را از قبل دارد دوباره تخصیص نمی‌گیرد.'
    );
    pickField.style.display = 'none';
    // Jalali pickers with an hour/minute pair; they hand the API the same ISO
    // instant the previous native input produced, in the device's local time.
    // The start is the assignment's own opening time, the deadline its end.
    const start = CM.datepicker.create({ withTime: true, ariaLabel: 'شروع تخصیص' });
    const due = CM.datepicker.create({ withTime: true, ariaLabel: 'مهلت شرکت' });
    // The duration starts from the chosen exam's own duration and stays editable
    // for this assignment; the two navigation rules are this assignment's own.
    const duration = D.input({ type: 'number', min: '0', step: '1', value: '' });
    const shuffle = h('input', { type: 'checkbox' });
    const lockBack = h('input', { type: 'checkbox' });
    // The answer key of each question, shown right after the student answers it.
    // Off unless the teacher turns it on: the key never reaches a question the
    // student has not answered.
    const reveal = h('input', { type: 'checkbox' });
    // The settings this assignment will carry, stated in one line before it is
    // saved — the same summary the list shows afterwards.
    const summaryHost = h('div', { class: 'assignment-summary-line', role: 'status' });
    function updateSummary() {
      const from = start.getValue();
      const to = due.getValue();
      const minutes = Math.max(0, Number(duration.value) || 0);
      summaryHost.textContent = 'خلاصه: ' + [
        from ? 'شروع ' + U.formatDateTime(from) : 'شروع بی‌درنگ',
        to ? 'پایان ' + U.formatDateTime(to) : 'بدون مهلت',
        minutes ? U.faNum(minutes) + ' دقیقه' : 'بدون محدودیت زمانی',
        shuffle.checked ? 'ترتیب تصادفی' : 'ترتیب اصلی سؤال‌ها',
        lockBack.checked ? 'بازگشت به سؤال قبلی بسته' : 'بازگشت به سؤال قبلی مجاز',
        reveal.checked ? 'نمایش پاسخ صحیح پس از هر پاسخ' : 'پاسخ صحیح نمایش داده نمی‌شود'
      ].join(' · ');
    }
    function applyExamDefaults() {
      const exam = published.find((row) => row.id === examSelect.value) || null;
      duration.value = String(exam && exam.durationMinutes != null ? exam.durationMinutes : 0);
      const settings = (exam && exam.settings) || {};
      shuffle.checked = settings.shuffleQuestions === true;
      lockBack.checked = settings.allowPreviousQuestion === false;
      reveal.checked = settings.showAnswerAfterEachQuestion === true;
      updateSummary();
    }
    [start.el, due.el, duration, shuffle, lockBack, reveal].forEach((el) => {
      el.addEventListener('input', updateSummary);
      el.addEventListener('change', updateSummary);
    });
    examSelect.addEventListener('change', applyExamDefaults);
    applyExamDefaults();
    const classField = D.field('کلاس', classSelect);
    const studentField = D.field('دانش‌آموز', studentSelect);
    studentField.style.display = 'none';
    target.addEventListener('change', () => {
      const mode = target.value;
      classField.style.display = mode === 'class' ? '' : 'none';
      studentField.style.display = mode === 'student' ? '' : 'none';
      pickField.style.display = mode === 'students' ? '' : 'none';
      updateSummary();
    });

    const m = D.modal({
      title: 'تخصیص آزمون',
      subtitle: 'فقط آزمون منتشرشده قابل تخصیص است.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('تخصیص', {
          onclick: () => {
            if (!published.length) {
              D.toast('ابتدا یک آزمون را منتشر کنید.', 'error');
              return;
            }
            // A typed value that does not parse leaves the picker holding the
            // previous valid instant, so the form must ask the control itself
            // before reading it: otherwise an invalid edit would silently save
            // the old time in its place.
            if (!start.isValid()) {
              D.toast('تاریخ و ساعت شروع معتبر نیست؛ ابتدا آن را اصلاح کنید.', 'error');
              return;
            }
            if (!due.isValid()) {
              D.toast('تاریخ و ساعت مهلت شرکت معتبر نیست؛ ابتدا آن را اصلاح کنید.', 'error');
              return;
            }
            const startIso = start.getValue();
            const dueIso = due.getValue();
            if (startIso && dueIso && new Date(startIso).getTime() >= new Date(dueIso).getTime()) {
              D.toast('زمان شروع باید پیش از زمان پایان باشد.', 'error');
              return;
            }
            const chosenStudents = Array.from(picked);
            if (target.value === 'students' && !chosenStudents.length) {
              D.toast('دست‌کم یک دانش‌آموز را انتخاب کنید.', 'error');
              return;
            }
            ctx().withBusy(null, async () => {
              const payload = { examId: examSelect.value };
              if (target.value === 'class') payload.classId = classSelect.value;
              else if (target.value === 'students') payload.studentIds = chosenStudents;
              else payload.studentId = studentSelect.value;
              if (startIso) payload.startsAt = startIso;
              if (dueIso) payload.dueAt = dueIso;
              payload.durationMinutes = Math.max(0, Number(duration.value) || 0);
              payload.settings = {
                shuffleQuestions: shuffle.checked,
                allowPreviousQuestion: !lockBack.checked,
                showAnswerAfterEachQuestion: reveal.checked
              };
              const saved = await client().post(wsPath('/assignments'), payload);
              const skipped = (saved && saved.skipped) || [];
              const created = (saved && saved.created) || [];
              if (target.value === 'students') {
                if (created.length) D.toast(U.faNum(created.length) + ' تخصیص ساخته شد.', 'success');
                if (skipped.length) {
                  D.toast(U.faNum(skipped.length) + ' دانش‌آموز از قبل همین آزمون را داشت.', 'error');
                }
              } else {
                D.toast('آزمون تخصیص یافت.', 'success');
              }
              m.close();
              refresh('assignments');
            })();
          }
        })
      ]
    });
    D.append(m.body, [
      published.length ? null : ctx().infoBox('هیچ آزمون منتشرشده‌ای وجود ندارد؛ ابتدا یک آزمون را منتشر کنید.'),
      D.field('آزمون', examSelect),
      D.field('مقصد', target),
      classField,
      studentField,
      pickField,
      h('div', { class: 'form-section-head' }, h('h4', { text: 'زمان‌بندی' })),
      h('div', { class: 'form-grid-3' },
        D.field('شروع تخصیص (اختیاری)', start.el, 'تا این زمان آزمون باز نمی‌شود.'),
        D.field('مهلت شرکت (اختیاری)', due.el, 'پایان پنجرهٔ تخصیص؛ ساعت به وقت محلی.'),
        D.field('مدت آزمون (دقیقه)', duration, 'پیش‌فرض از مدت آزمون اصلی؛ قابل ویرایش.')
      ),
      h(
        'div',
        { class: 'assignment-rules' },
        h(
          'div',
          { class: 'form-section-head' },
          h('h4', { text: 'تنظیمات اجرا' }),
          D.badge('پیش‌فرض: خاموش', 'gray')
        ),
        h('div', { class: 'check-grid' },
          h('label', { class: 'check' }, shuffle, h('span', { text: 'ترتیب تصادفی سؤال‌ها' })),
          h('label', { class: 'check' }, lockBack, h('span', { text: 'جلوگیری از بازگشت به سؤال قبلی' })),
          h('label', { class: 'check' }, reveal, h('span', { text: 'نمایش پاسخ صحیح پس از پاسخ به هر سؤال' }))
        )
      ),
      summaryHost
    ]);
  }

  function openAssignmentEdit(row) {
    // The pickers read and write the device's local clock, so an untouched
    // window round-trips to exactly the same instant: no UTC shift on save.
    const start = CM.datepicker.create({ withTime: true, value: row.startsAt || null, ariaLabel: 'شروع تخصیص' });
    const due = CM.datepicker.create({ withTime: true, value: row.dueAt || null, ariaLabel: 'مهلت شرکت' });
    const duration = D.input({
      type: 'number',
      min: '0',
      step: '1',
      value: String(row.durationMinutesOverride != null ? row.durationMinutesOverride : (row.durationMinutes || 0))
    });
    const settings = row.settings || {};
    const shuffle = h('input', { type: 'checkbox', checked: settings.shuffleQuestions === true });
    const lockBack = h('input', { type: 'checkbox', checked: settings.allowPreviousQuestion === false });
    const reveal = h('input', { type: 'checkbox', checked: settings.showAnswerAfterEachQuestion === true });
    const active = h('input', { type: 'checkbox', checked: row.active });
    const m = D.modal({
      title: 'ویرایش تخصیص',
      subtitle: row.examTitle,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('ذخیره', {
          onclick: () => {
            // Same rule as the create form: an unparsable typed time stops the
            // save instead of quietly reusing the previously valid instant.
            if (!start.isValid()) {
              D.toast('تاریخ و ساعت شروع معتبر نیست؛ ابتدا آن را اصلاح کنید.', 'error');
              return;
            }
            if (!due.isValid()) {
              D.toast('تاریخ و ساعت مهلت شرکت معتبر نیست؛ ابتدا آن را اصلاح کنید.', 'error');
              return;
            }
            return ctx().withBusy(null, async () => {
              await client().patch('/assignments/' + row.id, {
                startsAt: start.getValue(),
                dueAt: due.getValue(),
                durationMinutes: Math.max(0, Number(duration.value) || 0),
                settings: {
                  shuffleQuestions: shuffle.checked,
                  allowPreviousQuestion: !lockBack.checked,
                  showAnswerAfterEachQuestion: reveal.checked
                },
                active: active.checked
              });
              D.toast('تخصیص به‌روزرسانی شد.', 'success');
              m.close();
              refresh('assignments');
            })();
          }
        })
      ]
    });
    D.append(m.body, [
      h('div', { class: 'form-section-head' }, h('h4', { text: 'زمان‌بندی' })),
      h('div', { class: 'form-grid-3' },
        D.field('شروع تخصیص', start.el, 'خالی یعنی آزمون بی‌درنگ باز است.'),
        D.field('مهلت شرکت', due.el, 'پایان پنجرهٔ تخصیص؛ ساعت به وقت محلی.'),
        D.field('مدت آزمون (دقیقه)', duration, 'پیش‌فرض از مدت آزمون اصلی؛ قابل ویرایش.')
      ),
      h(
        'div',
        { class: 'assignment-rules' },
        h('div', { class: 'form-section-head' }, h('h4', { text: 'تنظیمات اجرا' })),
        h('div', { class: 'check-grid' },
          h('label', { class: 'check' }, shuffle, h('span', { text: 'ترتیب تصادفی سؤال‌ها' })),
          h('label', { class: 'check' }, lockBack, h('span', { text: 'جلوگیری از بازگشت به سؤال قبلی' })),
          h('label', { class: 'check' }, reveal, h('span', { text: 'نمایش پاسخ صحیح پس از پاسخ به هر سؤال' })),
          h('label', { class: 'check' }, active, h('span', { text: 'تخصیص فعال باشد' }))
        )
      )
    ]);
  }

  /**
   * The class exam poster: one PNG of every current exam of the chosen class.
   *
   * The server decides which exams are current (published, assigned to this
   * class, not expired) and never sends a student row, so the picture can only
   * show what the teacher already sees. Generating it writes nothing.
   */
  function openExamPoster(classes) {
    const list = (classes || []).filter((row) => row && row.id);
    if (!list.length) {
      D.toast('ابتدا یک کلاس بسازید؛ پوستر برای آزمون‌های یک کلاس ساخته می‌شود.', 'error');
      return;
    }
    const initial = CM.teacherDefaults.resolveClass(list, state().session) || list[0].id;
    // One class means no choice: the poster is built for it straight away, so a
    // single-class teacher gets the image with one click.
    const select = list.length > 1
      ? D.select(list.map((row) => ({ value: row.id, label: row.name })), initial)
      : null;
    const preview = h('div', { class: 'poster-preview' });
    const message = h('div');
    let blob = null;
    let posterName = '';
    let posterModel = null;

    const downloadBtn = D.button('دانلود PNG', {
      variant: 'secondary',
      icon: 'download',
      disabled: true,
      onclick: () => {
        if (blob) CM.examPoster.download(blob, posterName);
      }
    });
    const shareBtn = D.button('اشتراک‌گذاری', {
      variant: 'secondary',
      icon: 'share',
      disabled: true,
      onclick: () => {
        if (!blob) return;
        CM.examPoster.share(blob, posterName).catch((error) => {
          // A dismissed share sheet is not a failure; a real one still leaves
          // the download button next to it.
          if (error && error.name === 'AbortError') return;
          D.toast((error && error.message) || 'اشتراک‌گذاری انجام نشد؛ از دانلود استفاده کنید.', 'error');
        });
      }
    });
    const buildBtn = D.button('دریافت پوستر', { icon: 'poster' });

    function reset() {
      blob = null;
      posterName = '';
      posterModel = null;
      preview.textContent = '';
      message.textContent = '';
      downloadBtn.disabled = true;
      shareBtn.disabled = true;
    }

    async function generate() {
      const classId = select ? select.value : list[0].id;
      reset();
      D.setBusy(buildBtn, true);
      try {
        const payload = await client().get(wsPath('/exam-poster?classId=' + encodeURIComponent(classId)));
        const model = CM.examPoster.model(payload);
        if (!model.exams.length) {
          message.appendChild(
            D.notice('برای این کلاس آزمون جاری و معتبری وجود ندارد؛ پوستر خالی ساخته نمی‌شود.', 'warn')
          );
          return;
        }
        const canvas = await CM.examPoster.render(payload);
        blob = await CM.examPoster.toBlob(canvas);
        posterName = CM.examPoster.fileName(model);
        posterModel = model;
        preview.appendChild(
          h('img', {
            src: canvas.toDataURL('image/png'),
            alt: 'پوستر برنامهٔ آزمون‌های کلاس ' + (model.className || '')
          })
        );
        downloadBtn.disabled = false;
        if (CM.examPoster.canShare(blob)) {
          shareBtn.disabled = false;
          message.appendChild(D.notice('پوستر آماده است؛ می‌توانید آن را به اشتراک بگذارید یا دانلود کنید.', 'ok'));
        } else {
          // No native share in this browser: the download is the delivery.
          CM.examPoster.download(blob, posterName);
          message.appendChild(D.notice('پوستر آماده و دانلود شد.', 'ok'));
        }
      } catch (error) {
        message.appendChild(D.notice((error && error.message) || 'ساخت پوستر ممکن نشد.', 'error'));
      } finally {
        D.setBusy(buildBtn, false);
        buildBtn.disabled = false;
      }
    }

    buildBtn.addEventListener('click', generate);
    if (select) select.addEventListener('change', reset);

    const m = D.modal({
      title: 'پوستر برنامهٔ آزمون‌ها',
      subtitle: 'یک تصویر از آزمون‌های جاری یک کلاس، آمادهٔ انتشار در گروه دانش‌آموزان.',
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() }), shareBtn, downloadBtn, buildBtn]
    });
    D.append(m.body, [
      D.notice(
        'فقط آزمون‌های جاری و معتبر همین کلاس در پوستر می‌آیند؛ آزمون لغوشده، منقضی و پیش‌نویس حذف می‌شوند و اطلاعات دانش‌آموزان در تصویر نیست.',
        'info'
      ),
      select
        ? D.field('کلاس', select, 'پوستر فقط برای یک کلاس ساخته می‌شود.')
        : h('p', { class: 'small muted', text: 'پوستر برای کلاس «' + list[0].name + '» ساخته می‌شود.' }),
      message,
      preview
    ]);
    if (!select) generate();
  }

  async function renderAssignments(body) {
    // The form's dropdowns need every published exam, class and student, so
    // those three lists are read in full (paged in the background); the
    // assignment table itself is paged by the server.
    const [exams, classes, students] = await Promise.all([
      allPages(wsPath('/exams')),
      allPages(wsPath('/classes')),
      allPages(wsPath('/students'))
    ]);
    const list = pagedList(wsPath('/assignments'));
    const tableHost = h('div');
    const countBadge = D.badge('…', 'violet');
    let drawing = 0;

    async function draw() {
      const mine = ++drawing;
      ctx().setView(tableHost, h('div', { class: 'loading', text: 'در حال بارگذاری تخصیص‌ها…' }));
      let result;
      try {
        result = await list.load();
      } catch (error) {
        if (mine === drawing) ctx().setView(tableHost, ctx().errorBox((error && error.message) || 'بارگذاری فهرست تخصیص‌ها ممکن نشد.'));
        return;
      }
      if (!result || mine !== drawing) return;
      countBadge.textContent = U.faNum(result.total) + ' تخصیص';
      ctx().setView(
        tableHost,
        result.items.length
          ? D.dataTable({
              columns: [
                {
                  // The exam and the rules this assignment runs under, so the
                  // per-assignment settings are readable after they are saved.
                  title: 'آزمون',
                  render: (row) =>
                    h(
                      'div',
                      null,
                      h('div', { class: 'row-title', text: row.examTitle }),
                      h(
                        'div',
                        { class: 'assignment-summary' },
                        D.badge(U.faNum(row.durationMinutes || 0) + ' دقیقه', 'gray'),
                        row.settings && row.settings.shuffleQuestions ? D.badge('ترتیب تصادفی', 'violet') : null,
                        row.settings && row.settings.allowPreviousQuestion === false
                          ? D.badge('بدون بازگشت', 'orange')
                          : null,
                        row.settings && row.settings.showAnswerAfterEachQuestion
                          ? D.badge('نمایش پاسخ صحیح', 'violet')
                          : null
                      )
                    )
                },
                { title: 'کلاس', render: (row) => row.className || '—' },
                { title: 'دانش‌آموز', render: (row) => row.studentName || '—' },
                {
                  title: 'زمان‌بندی',
                  render: (row) =>
                    h(
                      'div',
                      null,
                      h('span', { class: 'sub', text: 'شروع: ' + (row.startsAt ? U.formatDateTime(row.startsAt) : 'بی‌درنگ') }),
                      h('span', { class: 'sub', text: 'پایان: ' + (row.dueAt ? U.formatDateTime(row.dueAt) : 'بدون مهلت') })
                    )
                },
                { title: 'شرکت', render: (row) => U.faNum(row.attemptCount) },
                { title: 'وضعیت', render: (row) => D.badge(row.active ? 'فعال' : 'غیرفعال', row.active ? 'green' : 'gray') },
                {
                  title: 'عملیات',
                  render: (row) =>
                    h(
                      'div',
                      { class: 'inline' },
                      D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => openAssignmentEdit(row) }),
                      // Fail-closed: the server must explicitly allow the purge.
                      // false, null, undefined or a missing field all keep the
                      // destructive action hidden.
                      row.canPurge === true
                        ? D.button('حذف دائمی', {
                            variant: 'danger',
                            small: true,
                            title: 'حذف آزمون و تمام نتایج این تخصیص',
                            onclick: () => {
                              const target = row.className || row.studentName || '';
                              CM.assignmentPurge
                                .confirm({
                                  subtitle: row.examTitle + (target ? ' — ' + target : ''),
                                  purge: () => client().del('/assignments/' + row.id + '/permanent')
                                })
                                .then((outcome) => {
                                  if (outcome.confirmed) draw();
                                });
                            }
                          })
                        : null
                    )
                }
              ],
              rows: result.items
            })
          : D.emptyState('تخصیصی ثبت نشده است.', 'یک آزمون منتشرشده را به کلاس تخصیص دهید.')
      );
      if (result.totalPages > 1) {
        tableHost.appendChild(
          D.pager({
            page: result.page,
            totalPages: result.totalPages,
            onChange: (next) => {
              list.setPage(next);
              draw();
            }
          })
        );
      }
    }

    ctx().setView(body, [
      ctx().pageHead('تخصیص آزمون', 'آزمون منتشرشده را به کلاس یا دانش‌آموز تخصیص دهید.', [
        D.button('دریافت پوستر برنامهٔ آزمون‌ها', {
          variant: 'secondary',
          icon: 'poster',
          onclick: () => openExamPoster(classes)
        }),
        D.button('تخصیص جدید', { icon: 'plus', onclick: () => openAssignmentForm(exams, classes, students) })
      ]),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'تخصیص‌های فعلی' }), countBadge), tableHost)
    ]);
    await draw();
  }

  // ---------------------------------------------------------------- results

  /**
   * A sheet card the teacher still has to decide: a near answer the grader
   * flagged for review, or a manual answer with no mark yet.
   */
  function needsTeacherLook(row) {
    return row.needsReview === true || (row.requiresManual === true && row.teacherScore == null);
  }

  /**
   * The badge each answer state shows on a grading card. The tones follow the
   * app's badge palette: green for a full mark, amber for a partial one, red
   * for a wrong one, gray when the student answered nothing at all, and violet
   * for a mark the teacher set by hand. A manual answer the teacher has not
   * marked yet keeps its own waiting state instead of being called wrong.
   */
  const ANSWER_STATE_VIEWS = {
    full: { label: 'پاسخ کامل', tone: 'green' },
    partial: { label: 'ناقص', tone: 'orange' },
    wrong: { label: 'پاسخ نادرست', tone: 'red' },
    unanswered: { label: 'بی‌پاسخ', tone: 'gray' },
    awaiting: { label: 'در انتظار نمرهٔ دستی', tone: 'orange' },
    manual: { label: 'نمرهٔ دستی', tone: 'violet' }
  };

  /**
   * Whether the student wrote anything for a question. Grouped true/false and
   * matching answers are objects of sub-answers, so one answered statement is
   * enough; an empty map is no answer.
   */
  function hasStudentAnswer(answer) {
    if (answer == null || answer === '') return false;
    if (Array.isArray(answer)) return answer.some(hasStudentAnswer);
    if (typeof answer === 'object') {
      const values = Object.values(answer);
      return values.length > 0 && values.some(hasStudentAnswer);
    }
    return true;
  }

  /**
   * The state of one answer. The mark decides between full and partial, so the
   * badge is recomputed whenever the score box changes.
   */
  function answerStateOf(question, total) {
    if (!question) return 'unanswered';
    // Saving a sheet records the teacher's mark on every question, so a set
    // mark alone does not make an answer manual: only an answer that cannot be
    // graded automatically has those two states.
    if (question.requiresManual === true) return question.teacherScore != null ? 'manual' : 'awaiting';
    if (!hasStudentAnswer(question.answer)) return 'unanswered';
    const points = Number(question.points) || 0;
    const mark = Number(total) || 0;
    if (points > 0 && mark >= points) return 'full';
    if (mark > 0) return 'partial';
    return 'wrong';
  }

  /**
   * What a score box starts with: the teacher's own mark, else the partial mark
   * suggested for a near answer, else the automatic mark. The box stays
   * editable and the value it holds when the sheet is saved is the final mark.
   */
  function prefillScore(row) {
    if (!row) return '';
    if (row.teacherScore != null) return String(row.teacherScore);
    if (row.suggestedScore != null) return String(row.suggestedScore);
    const auto = row.autoEarned != null ? row.autoEarned : row.earned;
    // A legacy mark that is not a whole quarter cannot be saved as it stands, so
    // it stays out of the box instead of blocking the teacher's save.
    return auto == null || !CM.scoring.isQuarter(auto) ? '' : String(auto);
  }

  async function renderGrading(body) {
    // The exam picker needs every exam (paged in the background); the answer
    // sheets below it are paged by the server.
    const exams = await allPages(wsPath('/exams'));
    const candidates = exams.filter((exam) => exam.status !== 'draft' || exam.attemptCount > 0);
    // The teacher's grade comes first, so the report opens on their own exams;
    // every other exam stays selectable.
    const teacherGrade = CM.teacherDefaults.grade(state().session);
    const ordered = teacherGrade
      ? candidates.slice().sort((a, b) => (b.grade === teacherGrade ? 1 : 0) - (a.grade === teacherGrade ? 1 : 0))
      : candidates;
    const select = D.select(ordered.map((exam) => ({ value: exam.id, label: exam.title })), ordered[0] ? ordered[0].id : '');
    const tableHost = h('div');
    const reportHost = h('div');
    const batchHost = h('div');
    let activeBatch = null;
    let batchPollTimer = null;
    // The error slot for a failed exam switch, kept apart from the sheets and
    // the stats so a stale selection never survives under a new exam.
    const errorHost = h('div');
    const toolbar = h('div', { class: 'inline' });
    let current = null;
    // One page of answer sheets for the selected exam; the page number is reset
    // whenever the exam changes.
    const sheets = CM.pagedList.create({
      pageSize: LIST_PAGE_SIZE,
      fetch: (query) => client().get('/exams/' + select.value + '/submissions?' + queryString(query))
    });

    async function openSubmission(attemptId, aiSuggestions) {
      const submission = await client().get('/submissions/' + attemptId);
      // Every question is adjustable — an automatically graded one included —
      // and a grouped true/false question is adjusted statement by statement.
      const scoreInputs = [];
      const statementInputs = [];
      // The teacher's own note travels with the released result, so it is
      // written once for the whole sheet, never per question.
      const feedback = D.textarea({
        rows: 3,
        value: (submission.questions || []).map((row) => row.feedback).find((value) => value) || '',
        placeholder: 'بازخورد برای دانش‌آموز (اختیاری)…'
      });
      const m = D.modal({ title: 'تصحیح ' + submission.studentName, subtitle: submission.examTitle, wide: true });
      // The sheet is reviewed in the original exam order, never the order this
      // student's attempt was shuffled into. `index` stays the row's position in
      // the sheet the API returned, because that is the key the grade route uses.
      const sheetQuestions = (submission.questions || [])
        .map((question, index) => ({ question: question, index: index, position: originalPosition(question) }))
        .sort((a, b) => {
          if (a.position == null && b.position == null) return a.index - b.index;
          if (a.position == null) return 1;
          if (b.position == null) return -1;
          return a.position === b.position ? a.index - b.index : a.position - b.position;
        });
      sheetQuestions.forEach((entry, position) => {
        const question = entry.question;
        const index = entry.index;
        // The server sends the wording the student saw (option text, درست/نادرست,
        // pair matches); the raw stored value stays only as a last resort.
        const answerText =
          question.answerText != null
            ? question.answerText
            : typeof question.answer === 'string'
              ? question.answer
              : JSON.stringify(question.answer == null ? '' : question.answer);
        const statements = Array.isArray(question.statements) ? question.statements : [];
        const autoMark = question.autoEarned != null ? question.autoEarned : question.earned;
        const aiSuggestion = (Array.isArray(aiSuggestions) ? aiSuggestions : []).find((item) => item.questionId === question.questionId) || null;
        // The three marks stay apart: the question's own mark, the machine's
        // mark and the mark this answer will actually carry.
        const finalBadge = D.badge('نمرهٔ نهایی: —', 'green');
        // The state of this answer as one badge the teacher reads first; it
        // follows the score box while the mark is edited.
        const stateBadge = D.badge('', 'gray');
        const paintState = (total) => {
          const view = ANSWER_STATE_VIEWS[answerStateOf(question, total)];
          stateBadge.textContent = view.label;
          stateBadge.className = 'badge badge-' + view.tone;
        };
        const markInputs = [];
        // A manual answer nobody has marked yet has no final mark to show: the
        // box is prefilled with the automatic zero, and printing it as «نمرهٔ
        // نهایی: ۰» would claim a zero the teacher never gave.
        const awaitingManual = question.requiresManual === true && question.teacherScore == null;
        const updateMarks = (edited) => {
          if (awaitingManual && edited !== true) {
            finalBadge.textContent = 'نمرهٔ نهایی: —';
            paintState(null);
            return;
          }
          const total = U.sum(markInputs, (entry) => {
            const raw = entry.input.value.trim();
            return raw === '' ? Number(entry.auto) || 0 : Number(raw) || 0;
          });
          finalBadge.textContent = 'نمرهٔ نهایی: ' + U.faNum(U.roundTo(total, 2));
          paintState(total);
        };
        let score = null;
        if (!statements.length) {
          score = D.input({
            type: 'number',
            min: '0',
            max: String(question.points),
            step: '0.25',
            value: prefillScore(question),
            placeholder: U.faNum(autoMark)
          });
          score.addEventListener('input', () => updateMarks(true));
          markInputs.push({ input: score, auto: autoMark });
          scoreInputs.push({ index: index, input: score });
        }
        const statementRows = statements.map((statement) => {
          const statementAuto = statement.autoEarned != null ? statement.autoEarned : statement.earned;
          const input = D.input({
            type: 'number',
            min: '0',
            max: String(statement.points),
            step: '0.25',
            value: prefillScore(statement),
            placeholder: U.faNum(statementAuto)
          });
          input.addEventListener('input', () => updateMarks(true));
          markInputs.push({ input: input, auto: statementAuto });
          statementInputs.push({ index: index, id: statement.id, input: input });
          const given = statement.answer === true ? 'درست' : statement.answer === false ? 'نادرست' : '—';
          return h('div', { class: 'field-row' },
            h('span', { text: statement.text }),
            h('span', { class: 'inline' },
              D.badge('پاسخ: ' + given, statement.isCorrect ? 'green' : 'red'),
              D.badge(U.faNum(statement.points) + ' نمره', 'violet')),
            input
          );
        });
        if (aiSuggestion) {
          const confidenceLabel = aiSuggestion.confidence === 'high' ? 'اطمینان بالا' : aiSuggestion.confidence === 'medium' ? 'اطمینان متوسط' : 'اطمینان پایین';
          const suggestionActions = [];
          if (score) {
            suggestionActions.push(D.button('قرار دادن پیشنهاد در کادر نمره', {
              variant: 'secondary',
              small: true,
              onclick: () => {
                score.value = String(aiSuggestion.suggestedScore);
                score.dispatchEvent(new Event('input', { bubbles: true }));
              }
            }));
          }
          m.body.appendChild(h('div', { class: 'card' },
            h('div', { class: 'card-head' },
              h('strong', { text: 'پیشنهاد هوش مصنوعی' }),
              D.badge(confidenceLabel, aiSuggestion.confidence === 'high' ? 'green' : 'orange')
            ),
            h('p', { text: 'نمرهٔ پیشنهادی: ' + U.faNum(aiSuggestion.suggestedScore) + ' از ' + U.faNum(aiSuggestion.maxScore) }),
            aiSuggestion.rationale ? h('p', { class: 'small muted', text: 'دلیل: ' + aiSuggestion.rationale }) : null,
            aiSuggestion.feedback ? h('p', { class: 'small muted', text: 'بازخورد پیشنهادی: ' + aiSuggestion.feedback }) : null,
            suggestionActions
          ));
        }
        m.body.appendChild(
          h(
            'div',
            { class: 'card' + (needsTeacherLook(question) ? ' is-review' : '') },
            h(
              'div',
              { class: 'card-head' },
              h('h3', { text: 'سؤال ' + U.faNum(position + 1) + ' — ' + typeLabel(question.type) }),
              h('div', { class: 'inline' },
                stateBadge,
                D.badge('بارم سؤال: ' + U.faNum(question.points), 'violet'),
                D.badge('نمرهٔ خودکار: ' + U.faNum(autoMark), 'gray'),
                finalBadge)
            ),
            D.mathText(question.text, { class: 'math-text' }),
            D.formulas(question),
            h('p', { class: 'muted', text: 'پاسخ دانش‌آموز: ' + (answerText || '—') }),
            h('p', { class: 'muted', text: 'کلید: ' + (question.correctAnswer || '—') }),
            question.needsReview === true
              ? h('p', { class: 'muted', text: question.reviewReason || 'پاسخ نزدیک به پاسخ صحیح' })
              : null,
            statements.length
              ? h('div', {},
                  h('p', { class: 'muted', text: 'این سؤال گزاره‌به‌گزاره تصحیح می‌شود؛ نمرهٔ خودکار: ' + U.faNum(autoMark) }),
                  statementRows)
              // The marks above already state the question's own mark and the
              // automatic one; the box only needs its own range and step.
              : D.field('نمرهٔ نهایی', score,
                  'بین ۰ و ' + U.faNum(question.points) + ' نمره، مضربی از ۰٫۲۵.')
          )
        );
        updateMarks();
      });
      // The note is saved with the marks and reaches the student only with the
      // released result, never before the teacher publishes it.
      m.body.appendChild(
        D.field(
          'بازخورد برای دانش‌آموز',
          feedback,
          'این متن همراه نتیجه، پس از انتشار، به دانش‌آموز نشان داده می‌شود؛ حداکثر ' +
            U.faNum(FEEDBACK_MAX_LENGTH) +
            ' نویسه.'
        )
      );
      // What the student's own browser reported while the exam ran. Rendered
      // only when something was reported, so an ordinary sheet is unchanged.
      const proctoringEvents = Array.isArray(submission.proctoring) ? submission.proctoring : [];
      if (proctoringEvents.length) {
        const eventLabels = { focus_lost: 'خروج از پنجرهٔ آزمون', clipboard: 'کپی از متن' };
        m.body.appendChild(
          h(
            'div',
            { class: 'card' },
            h(
              'div',
              { class: 'card-head' },
              h('h3', { text: 'رویدادهای نظارتی' }),
              D.badge(U.faNum(proctoringEvents.length) + ' رویداد', 'orange')
            ),
            D.dataTable({
              columns: [
                { title: 'رویداد', render: (row) => eventLabels[row.type] || row.type },
                { title: 'سؤال', render: (row) => (row.question ? U.faNum(row.question) : '—') },
                { title: 'زمان', render: (row) => (row.occurredAt ? U.formatDateTime(row.occurredAt) : '—') }
              ],
              rows: proctoringEvents
            })
          )
        );
      }
      m.footer.appendChild(
        D.button('ذخیره نمره‌ها', {
          variant: 'secondary',
          onclick: () =>
            ctx().withBusy(null, async () => {
              const scores = {};
              scoreInputs.forEach((entry) => {
                scores[entry.index] = entry.input.value === '' ? null : Number(entry.input.value);
              });
              // A grouped true/false question is saved as one statement map, so
              // the server recomputes its mark from the statements themselves.
              statementInputs.forEach((entry) => {
                const bucket = scores[entry.index] && typeof scores[entry.index] === 'object'
                  ? scores[entry.index]
                  : { statements: {} };
                bucket.statements[entry.id] = entry.input.value === '' ? '' : Number(entry.input.value);
                scores[entry.index] = bucket;
              });
              // The note is refused here as well as by the API: a value the
              // server would reject is reported in Persian, never cut short.
              if (feedback.value.length > FEEDBACK_MAX_LENGTH) {
                D.toast(
                  'بازخورد حداکثر ' + U.faNum(FEEDBACK_MAX_LENGTH) + ' نویسه می‌تواند باشد؛ متن بلندتر پذیرفته نمی‌شود.',
                  'error'
                );
                return;
              }
              await client().patch('/submissions/' + attemptId + '/grade', { scores: scores, feedback: feedback.value });
              D.toast('نمره‌ها ذخیره شد.', 'success');
              m.close();
              load();
            })()
        })
      );
      m.footer.appendChild(
        D.button('نهایی‌سازی', {
          variant: 'ghost',
          onclick: () =>
            ctx().withBusy(null, async () => {
              await client().post('/submissions/' + attemptId + '/finalize');
              D.toast('پاسخ‌برگ نهایی شد.', 'success');
              m.close();
              load();
            })()
        })
      );
      m.footer.appendChild(
        D.button('انتشار نتیجه', {
          onclick: () =>
            ctx().withBusy(null, async () => {
              await client().post('/submissions/' + attemptId + '/release');
              D.toast('نتیجه برای دانش‌آموز منتشر شد.', 'success');
              m.close();
              load();
            })()
        })
      );
      // A finalized sheet is locked on the server. The teacher can reopen it
      // for editing, exactly like the offline workspace; a released result is
      // withdrawn until the sheet is finalized and released again.
      if (submission.gradingStatus === 'finalized') {
        m.footer.appendChild(
          D.button('بازگشایی برای ویرایش', {
            variant: 'ghost',
            onclick: () =>
              ctx().withBusy(null, async () => {
                const ok = await D.confirmDialog({
                  title: 'بازگشایی پاسخ‌برگ',
                  message: 'این پاسخ‌برگ برای ویرایش بازگشایی شود؟',
                  detail: submission.released
                    ? 'نتیجه منتشرشده موقتاً از دید دانش‌آموز برداشته می‌شود تا پس از ویرایش دوباره نهایی و منتشر شود.'
                    : 'تا نهایی‌سازی دوباره، پاسخ‌برگ در وضعیت در انتظار تصحیح می‌ماند.',
                  confirmText: 'بازگشایی کن'
                });
                if (!ok) return;
                await client().post('/submissions/' + attemptId + '/reopen');
                D.toast('پاسخ‌برگ برای ویرایش بازگشایی شد.', 'success');
                m.close();
                load();
              })()
          })
        );
      }
    }

    function questionAnalyticsCard(report) {
      const questions = report.questions || [];
      if (!questions.length) return null;
      // One row per statement of every grouped true/false question: the API
      // already aggregates them, and the teacher's report names the statement
      // the class got wrong instead of one number for the whole question.
      const statementRows = [];
      questions.forEach((question) => {
        (Array.isArray(question.statements) ? question.statements : []).forEach((statement, index) => {
          statementRows.push({
            questionText: question.text || '',
            order: index + 1,
            text: statement.text || '',
            answered: statement.answered,
            accuracy: statement.accuracy,
            earnedTotal: statement.earnedTotal,
            points: statement.points
          });
        });
      });
      // Two metrics that never replace one another: how many answers of this
      // question went the stated way (out of the answers given), and the share
      // they are. The header always names the count it shows.
      const table = (items, countTitle, count, tone) =>
        D.dataTable({
          columns: [
            { title: 'سؤال', render: (row) => D.mathText(row.text || '—', { class: 'report-q math-text' }) },
            {
              title: countTitle,
              render: (row) => U.faNum(count(row)) + ' از ' + U.faNum(row.answered)
            },
            {
              title: 'دقت',
              render: (row) => D.badge(row.accuracy == null ? '—' : U.faNum(row.accuracy) + '٪', tone)
            }
          ],
          rows: items
        });
      return h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'تحلیل سؤال‌ها بر اساس پاسخ‌برگ‌های ثبت‌شده' })),
        h(
          'div',
          // Two equal cards that may each shrink below their table's min-width:
          // the table then scrolls inside its own .table-wrap instead of the
          // left card running off the page on desktop.
          { class: 'report-pair' },
          h(
            'div',
            null,
            h('h4', { text: 'بیشترین خطا' }),
            (report.mostMissed || []).length
              ? table(report.mostMissed, 'غلط', (row) => (row.wrong != null ? row.wrong : row.answered - row.correct), 'red')
              : D.emptyState('هنوز پاسخ خودکار تصحیح‌شده‌ای ثبت نشده است.')
          ),
          h(
            'div',
            null,
            h('h4', { text: 'بیشترین پاسخ درست' }),
            (report.mostCorrect || []).length
              ? table(report.mostCorrect, 'درست', (row) => row.correct, 'green')
              : D.emptyState('هنوز پاسخ خودکار تصحیح‌شده‌ای ثبت نشده است.')
          )
        ),
        statementRows.length
          ? h(
            'div',
            { style: { marginTop: '14px' } },
            h('h4', { text: 'گزاره‌های پرسش‌های چندعبارتی' }),
            D.dataTable({
              columns: [
                { title: 'سؤال', render: (row) => row.questionText || '—' },
                { title: 'گزاره', render: (row) => U.faNum(row.order) + '. ' + (row.text || '—') },
                { title: 'پاسخ‌داده', render: (row) => U.faNum(row.answered) },
                {
                  title: 'دقت',
                  render: (row) =>
                    D.badge(
                      row.accuracy == null ? 'بدون پاسخ' : U.faNum(row.accuracy) + '٪ دقت',
                      row.accuracy == null ? 'gray' : row.accuracy >= 60 ? 'green' : 'red'
                    )
                },
                { title: 'جمع نمره', render: (row) => U.faNum(row.earnedTotal) + ' از ' + U.faNum(row.points) }
              ],
              rows: statementRows
            })
          )
          : null
      );
    }

    async function exportCsv() {
      if (!current) return;
      // The export covers every answer sheet of the exam, not the page on
      // screen: it reads all pages of the same server-side list.
      let sheetsRows;
      try {
        sheetsRows = await allPages('/exams/' + select.value + '/submissions', undefined, 60);
      } catch (error) {
        D.toast((error && error.message) || 'خروجی گرفتن ممکن نشد.', 'error');
        return;
      }
      const rows = [['دانش‌آموز', 'کد', 'وضعیت', 'نمره', 'از', 'انتشار', 'تاریخ ارسال']];
      sheetsRows.forEach((row) => {
        rows.push([
          row.studentName,
          row.studentCode,
          row.gradingStatus || row.status,
          row.score == null ? '' : row.score,
          row.total == null ? '' : row.total,
          row.released ? 'منتشرشده' : 'منتشرنشده',
          row.submittedAt ? U.formatDateTime(row.submittedAt) : ''
        ]);
      });
      D.downloadFile('report-' + (current.examId || 'exam') + '.csv', toCsv(rows), 'text/csv');
      // The count is the receipt: the file carries every answer sheet of the
      // exam, and the teacher can see how many rows that was.
      D.toast(U.faNum(sheetsRows.length) + ' پاسخ‌برگ در فایل CSV ذخیره شد.', 'success');
    }

    async function releaseAll() {
      // A switch clears `current` while the new exam loads (and on failure), so
      // the toolbar button must do nothing instead of reading a null report.
      if (!current) return;
      // "Release all" means all of the exam, never only the visible page.
      let all;
      try {
        all = await allPages('/exams/' + select.value + '/submissions', undefined, 60);
      } catch (error) {
        D.toast((error && error.message) || 'خواندن پاسخ‌برگ‌ها ممکن نشد.', 'error');
        return;
      }
      const pending = all.filter((row) => !row.released && row.score != null);
      if (!pending.length) {
        D.toast('نتیجه منتشرنشده‌ای برای انتشار نیست.', 'info');
        return;
      }
      const ok = await D.confirmDialog({
        title: 'انتشار نتایج',
        // Both numbers are stated before anything is released: how many answer
        // sheets the exam has, and how many of them are eligible now.
        message:
          'نتیجه ' + U.faNum(pending.length) + ' دانش‌آموز از ' + U.faNum(all.length) +
          ' پاسخ‌برگ این آزمون منتشر شود؟ پس از انتشار، دانش‌آموز نمره و کلید را می‌بیند.',
        confirmText: 'انتشار همه'
      });
      if (!ok) return;
      ctx().withBusy(null, async () => {
        let released = 0;
        let failure = null;
        for (const row of pending) {
          try {
            await client().post('/submissions/' + row.attemptId + '/release');
            released += 1;
          } catch (error) {
            failure = failure || error;
          }
        }
        // A partial release is reported as one: it is never announced as the
        // successful publication of every eligible answer sheet.
        if (failure) {
          D.toast(
            'انتشار کامل نشد: ' + U.faNum(released) + ' از ' + U.faNum(pending.length) + ' نتیجه منتشر شد. ' +
              ((failure && failure.message) || ''),
            'error'
          );
        } else {
          D.toast('نتیجه ' + U.faNum(released) + ' دانش‌آموز منتشر شد.', 'success');
        }
        load();
      })();
    }

    function batchStatusLabel(status) {
      return ({
        queued: 'در صف پردازش',
        processing: 'در حال تصحیح',
        completed: 'آماده بازبینی معلم',
        completed_with_issues: 'پایان با موارد ناموفق',
        ready_for_review: 'پیشنهاد مطمئن',
        needs_teacher_review: 'نیازمند بررسی معلم',
        approved: 'تأییدشده توسط معلم',
        failed: 'ناموفق',
        skipped: 'نیازی به تصحیح هوشمند ندارد'
      })[status] || status || '—';
    }

    function renderBatch(batch) {
      activeBatch = batch || null;
      batchHost.textContent = '';
      const exam = ordered.find((item) => item.id === select.value);
      const start = D.button(batch && ['queued', 'processing'].includes(batch.status)
        ? 'دسته در حال اجراست' : 'شروع تصحیح هوشمند گروهی', {
        variant: 'primary',
        small: true,
        disabled: !exam || exam.status !== 'published' || !!(batch && ['queued', 'processing'].includes(batch.status)),
        onclick: () => startBatch()
      });
      const intro = h('p', { class: 'muted small', text: 'فقط پاسخ‌های متنیِ حل‌نشده (جای خالی، پاسخ کوتاه و تشریحی) بررسی می‌شوند؛ سؤال‌های عینی همچنان با تصحیح خودکار سامانه نمره می‌گیرند.' });
      if (!batch) {
        batchHost.appendChild(h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'تصحیح هوشمند گروهی' }), start),
          intro,
          h('p', { class: 'small muted', text: 'برای آزمون انتخاب‌شده هنوز دسته‌ای ساخته نشده است.' })
        ));
        return;
      }

      const percent = batch.total ? Math.min(100, Math.round((batch.processed / batch.total) * 100)) : 100;
      const ready = (batch.items || []).filter((item) => item.status === 'ready_for_review');
      const needsReview = (batch.items || []).filter((item) => item.status === 'needs_teacher_review');
      const failed = (batch.items || []).filter((item) => item.status === 'failed');
      const approved = (batch.items || []).filter((item) => item.status === 'approved');
      const actions = h('div', { class: 'btn-row' }, start);
      if (ready.length) {
        actions.appendChild(D.button('تأیید همه پیشنهادهای مطمئن (' + U.faNum(ready.length) + ')', {
          variant: 'success',
          small: true,
          onclick: () => approveReadyBatch(batch)
        }));
      }
      if (failed.length && !['queued', 'processing'].includes(batch.status)) {
        actions.appendChild(D.button('تلاش دوباره برای موارد ناموفق', {
          variant: 'secondary',
          small: true,
          onclick: () => retryBatch(batch)
        }));
      }
      const itemLine = (item, index) => h('div', { class: 'list-row' },
        h('div', null,
          h('strong', { text: item.studentName || ('پاسخ‌برگ ' + U.faNum(index + 1)) }),
          h('div', { class: 'small muted', text: U.faNum((item.suggestions || []).length) + ' پیشنهاد · ' + (item.model || item.provider || 'مدل ثبت نشده') })
        ),
        D.badge(batchStatusLabel(item.status), item.status === 'approved' ? 'green' : item.status === 'ready_for_review' ? 'green' : item.status === 'needs_teacher_review' || item.status === 'failed' ? 'orange' : 'gray'),
        D.button('مشاهده پاسخ‌برگ', { variant: 'ghost', small: true, onclick: () => ctx().withBusy(null, () => openSubmission(item.attemptId, item.suggestions))() })
      );
      const rows = [];
      (batch.items || []).forEach((item, index) => {
        if (item.status === 'ready_for_review' || item.status === 'needs_teacher_review' || item.status === 'failed') rows.push(itemLine(item, index));
      });
      batchHost.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'تصحیح هوشمند گروهی' }),
          D.badge(batchStatusLabel(batch.status), batch.status === 'completed' ? 'green' : batch.status === 'completed_with_issues' ? 'orange' : 'violet')
        ),
        intro,
        h('div', { class: 'stats-grid' },
          D.statCard('پاسخ‌برگ‌های واجد شرایط', U.faNum(batch.total), '', 'reports', 'blue'),
          D.statCard('پردازش‌شده', U.faNum(batch.processed), '', 'check', 'green'),
          D.statCard('نیازمند بررسی', U.faNum(batch.reviewRequired), '', 'warning', 'orange'),
          D.statCard('ناموفق', U.faNum(batch.failed), '', 'warning', 'red')
        ),
        h('div', { class: 'progress' }, h('span', { style: { width: percent + '%' } })),
        h('p', { class: 'small muted', text: U.faNum(percent) + '٪ تکمیل · ' + U.faNum(ready.length) + ' پیشنهاد مطمئن · ' + U.faNum(approved.length) + ' پاسخ‌برگ تأییدشده توسط معلم' }),
        actions,
        needsReview.length ? h('p', { class: 'small muted', text: 'موارد نیازمند بررسی جدا نگه داشته شده‌اند و در تأیید گروهی اعمال نمی‌شوند.' }) : null,
        rows.length ? h('div', { class: 'stack-list' }, rows.slice(0, 30)) : h('p', { class: 'small muted', text: 'موردی برای بازبینی یا اقدام باقی نمانده است.' }),
        (batch.items || []).length > 30 ? h('p', { class: 'small muted', text: 'برای جلوگیری از شلوغی، فقط ۳۰ مورد نخست نمایش داده شده‌اند.' }) : null
      ));
    }

    async function loadBatch(examId) {
      if (batchPollTimer) clearTimeout(batchPollTimer);
      batchPollTimer = null;
      try {
        const batch = await client().get('/exams/' + examId + '/ai-grading-batches/latest');
        if (select.value !== examId) return;
        renderBatch(batch);
        if (batch && ['queued', 'processing'].includes(batch.status) && state().view === 'grading') {
          batchPollTimer = setTimeout(() => { void loadBatch(examId); }, 5000);
        }
      } catch (error) {
        if (select.value === examId) ctx().setView(batchHost, ctx().errorBox(error.message || 'وضعیت تصحیح هوشمند بارگذاری نشد.'));
      }
    }

    async function startBatch() {
      const examId = select.value;
      if (!examId) return;
      await ctx().withBusy(null, async () => {
        const batch = await client().post('/exams/' + examId + '/ai-grading-batches');
        renderBatch(batch);
        D.toast('دستهٔ تصحیح هوشمند ثبت شد.', 'success');
        if (['queued', 'processing'].includes(batch.status)) {
          if (batchPollTimer) clearTimeout(batchPollTimer);
          batchPollTimer = setTimeout(() => { void loadBatch(examId); }, 1500);
        }
      })();
    }

    async function approveReadyBatch(batch) {
      const count = (batch.items || []).filter((item) => item.status === 'ready_for_review').length;
      if (!count) return;
      const ok = await D.confirmDialog({
        title: 'تأیید پیشنهادهای مطمئن هوش مصنوعی',
        message: 'پیشنهادهای با اطمینان بالا برای ' + U.faNum(count) + ' پاسخ‌برگ در نمرهٔ معلم ثبت شوند؟',
        detail: 'فقط پیشنهادهای کامل و با اطمینان بالا اعمال می‌شوند. موارد نیازمند بررسی جدا می‌مانند. هیچ پاسخ‌برگی نهایی یا نتیجه‌ای منتشر نمی‌شود.',
        confirmText: 'تأیید و ثبت نمره‌ها'
      });
      if (!ok) return;
      await ctx().withBusy(null, async () => {
        const result = await client().post('/ai-grading-batches/' + batch.batchId + '/approve-ready');
        renderBatch(result);
        D.toast('پیشنهادهای مطمئن ثبت شدند: ' + U.faNum(result.approval && result.approval.approved || 0) + ' پاسخ‌برگ.', 'success');
        await load();
      })();
    }

    async function retryBatch(batch) {
      const ok = await D.confirmDialog({
        title: 'تلاش دوباره',
        message: 'پردازش پاسخ‌برگ‌های ناموفق دوباره انجام شود؟',
        detail: 'پیشنهادهای قبلی و نمره‌های ثبت‌شدهٔ معلم تغییر نمی‌کنند.',
        confirmText: 'شروع دوباره'
      });
      if (!ok) return;
      await ctx().withBusy(null, async () => {
        const result = await client().post('/ai-grading-batches/' + batch.batchId + '/retry-failed');
        renderBatch(result);
        D.toast('موارد ناموفق دوباره در صف قرار گرفتند.', 'success');
        if (['queued', 'processing'].includes(result.status)) {
          if (batchPollTimer) clearTimeout(batchPollTimer);
          batchPollTimer = setTimeout(() => { void loadBatch(select.value); }, 1500);
        }
      })();
    }

    async function load() {
      ctx().setView(errorHost, []);
      if (!select.value) {
        current = null;
        setEmpty();
        renderBatch(null);
        return;
      }
      // The selection changed, so nothing from the previously selected exam may
      // stay on screen — not even while the new one loads.
      current = null;
      if (batchPollTimer) clearTimeout(batchPollTimer);
      batchPollTimer = null;
      const examId = select.value;
      ctx().setView(reportHost, h('div', { class: 'loading', text: 'در حال بارگذاری…' }));
      ctx().setView(tableHost, h('div', { class: 'loading', text: 'در حال بارگذاری…' }));
      let result;
      let report;
      try {
        [result, report] = await Promise.all([sheets.load(), client().get('/exams/' + examId + '/report')]);
      } catch (error) {
        // A failed switch must not leave the previous exam's sheets and stats
        // under the newly selected exam; only the server's message stays.
        if (select.value !== examId) return;
        ctx().setView(reportHost, []);
        ctx().setView(tableHost, []);
        ctx().setView(errorHost, ctx().errorBox(error.message || 'بارگذاری نتایج این آزمون ممکن نشد.'));
        return;
      }
      // A newer exam selection (or a newer page of this one) owns the screen.
      if (!result || select.value !== examId) return;
      current = report;
      ctx().setView(tableHost, result.items.length
        ? D.dataTable({
            columns: [
              { title: 'دانش‌آموز', render: (row) => row.studentName },
              { title: 'کد', render: (row) => row.studentCode || '—' },
              {
                title: 'وضعیت',
                render: (row) =>
                  D.badge(
                    row.gradingStatus === 'finalized'
                      ? 'نهایی'
                      : row.pendingManual
                        ? 'در انتظار تصحیح'
                        : row.gradingStatus === 'graded'
                          ? 'تصحیح‌شده'
                          : row.status === 'in_progress'
                            ? 'در حال اجرا'
                            : row.gradingStatus || row.status,
                    row.gradingStatus === 'finalized' ? 'green' : row.pendingManual ? 'orange' : row.gradingStatus === 'graded' ? 'violet' : 'gray'
                  )
              },
              { title: 'نمره', render: (row) => (row.score == null ? '—' : U.faNum(row.score) + ' از ' + U.faNum(row.total)) },
              { title: 'انتشار', render: (row) => D.badge(row.released ? 'منتشرشده' : 'منتشرنشده', row.released ? 'green' : 'gray') },
              // How many supervision events the attempt carries. A dash means
              // none were reported, which is also what an exam sat without
              // proctoring shows.
              {
                title: 'نظارت',
                render: (row) =>
                  row.proctoringEvents
                    ? D.badge(U.faNum(row.proctoringEvents) + ' رویداد', 'orange')
                    : h('span', { class: 'muted', text: '—' })
              },
              { title: 'عملیات', render: (row) => D.button('تصحیح', { small: true, variant: 'ghost', onclick: () => ctx().withBusy(null, () => openSubmission(row.attemptId))() }) }
            ],
            rows: result.items
          })
        : D.emptyState('هنوز پاسخ‌برگی ثبت نشده است.', 'پس از شرکت دانش‌آموزان، پاسخ‌برگ‌ها اینجا نمایش داده می‌شوند.'));
      if (result.totalPages > 1) {
        tableHost.appendChild(
          D.pager({
            page: result.page,
            totalPages: result.totalPages,
            onChange: (next) => {
              sheets.setPage(next);
              load();
            }
          })
        );
      }
      await loadBatch(examId);
      ctx().setView(reportHost, [
        h('div', { class: 'stats-grid' },
          D.statCard('شرکت‌کنندگان', U.faNum(report.attempts), '', 'users', 'blue'),
          D.statCard('تصحیح‌شده', U.faNum(report.graded), '', 'check', 'green'),
          D.statCard('در انتظار دستی', U.faNum(report.pendingManual), '', 'warning', 'orange'),
          D.statCard('میانگین', report.graded ? U.faNum(report.average) + ' از ' + U.faNum(report.maxScore) : '—', '', 'chart', 'violet')
        ),
        questionAnalyticsCard(report)
      ]);
    }

    function setEmpty() {
      ctx().setView(tableHost, D.emptyState('آزمونی برای گزارش نیست.', 'ابتدا آزمون منتشر و تخصیص دهید.'));
      ctx().setView(reportHost, []);
      renderBatch(null);
    }

    toolbar.appendChild(D.button('خروجی CSV', { variant: 'secondary', small: true, icon: 'download', onclick: exportCsv }));
    toolbar.appendChild(D.button('انتشار همه نتایج', { variant: 'ghost', small: true, onclick: releaseAll }));

    ctx().setView(body, [
      ctx().pageHead('نتایج و تصحیح', 'نمره‌دهی، نهایی‌سازی، انتشار نتیجه و خروجی گزارش'),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'انتخاب آزمون' }), select, toolbar)),
      errorHost,
      batchHost,
      reportHost,
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'پاسخ‌برگ‌ها' })), tableHost)
    ]);
    select.addEventListener('change', () => {
      // A different exam starts at its first page and drops the previous exam's
      // in-flight page request.
      sheets.reset();
      load();
    });
    await load();
  }

  // --------------------------------------------------------------- settings

  /**
   * The teacher's own account controls — change the password and end every
   * session. Both endpoints are session-scoped: the identity is never sent, so
   * this card cannot address another account, and the server keeps its own
   * validation (the current password and the eight-character floor).
   *
   * The same card is drawn on «تنظیمات» and on «امنیت حساب».
   */
  function accountSecurityCard() {
    const currentPassword = D.input({ type: 'password', autocomplete: 'current-password', dir: 'ltr', placeholder: 'رمز عبور فعلی' });
    const newPassword = D.input({ type: 'password', autocomplete: 'new-password', dir: 'ltr', placeholder: 'رمز عبور جدید' });
    const confirmPassword = D.input({ type: 'password', autocomplete: 'new-password', dir: 'ltr', placeholder: 'تکرار رمز عبور جدید' });
    const errorHost = h('div');
    const changeButton = D.button('تغییر رمز عبور', {
      icon: 'shield',
      onclick: async () => {
        errorHost.textContent = '';
        if (!currentPassword.value || !newPassword.value || !confirmPassword.value) {
          errorHost.appendChild(D.notice('رمز عبور فعلی، رمز عبور جدید و تکرار آن را وارد کنید.', 'error'));
          return;
        }
        if (newPassword.value.length < 8) {
          errorHost.appendChild(D.notice('رمز عبور جدید باید حداقل ۸ نویسه باشد.', 'error'));
          return;
        }
        if (newPassword.value !== confirmPassword.value) {
          errorHost.appendChild(D.notice('تکرار رمز عبور جدید با رمز عبور جدید مطابقت ندارد.', 'error'));
          return;
        }
        D.setBusy(changeButton, true);
        try {
          // The server checks the current password and revokes the other
          // sessions; the one that made the change stays usable.
          await client().post('/auth/password', { currentPassword: currentPassword.value, newPassword: newPassword.value });
          currentPassword.value = '';
          newPassword.value = '';
          confirmPassword.value = '';
          D.toast('رمز عبور با موفقیت تغییر کرد.', 'success');
        } catch (error) {
          errorHost.appendChild(D.notice((error && error.message) || 'تغییر رمز عبور ممکن نشد.', 'error'));
        } finally {
          D.setBusy(changeButton, false);
        }
      }
    });
    const logoutAllButton = D.button('خروج از همه دستگاه‌ها', {
      variant: 'ghost',
      icon: 'logout',
      onclick: async () => {
        const ok = await D.confirmDialog({
          title: 'خروج از همه دستگاه‌ها',
          message: 'همه نشست‌های این حساب، از جمله همین دستگاه، بسته می‌شوند.',
          detail: 'برای ورود دوباره باید در همه دستگاه‌ها رمز عبور را وارد کنید.',
          danger: true,
          confirmText: 'خروج از همه'
        });
        if (!ok) return;
        D.setBusy(logoutAllButton, true);
        try {
          await client().post('/auth/logout-all');
          D.toast('همه نشست‌ها بسته شد.', 'success');
          await ctx().logout();
        } catch (error) {
          errorHost.appendChild(D.notice((error && error.message) || 'خروج از همه دستگاه‌ها ممکن نشد.', 'error'));
          D.setBusy(logoutAllButton, false);
        }
      }
    });
    return h(
      'div',
      { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'تغییر رمز عبور' })),
      h('p', { class: 'muted small', text: 'رمز عبور خود را تغییر دهید یا همه نشست‌ها را ببندید. با تغییر رمز عبور، نشست‌های دیگر بسته می‌شوند و همین دستگاه باز می‌ماند. دکمه «نمایش» رمز را فقط هنگام نگه‌داشتن نشان می‌دهد.' }),
      h('div', { class: 'form-grid' },
        D.field('رمز عبور فعلی', D.passwordToggle(currentPassword)),
        D.field('رمز عبور جدید', D.passwordToggle(newPassword), 'حداقل ۸ نویسه.'),
        D.field('تکرار رمز عبور جدید', D.passwordToggle(confirmPassword))
      ),
      errorHost,
      h('div', { class: 'btn-row' }, changeButton, logoutAllButton)
    );
  }

  async function renderSettings(body) {
    const workspace = await client().get('/workspaces/' + workspaceId());
    state().workspace = workspace;
    // The member list is paged by the server like every other teacher list, so
    // a workspace with more members than one response holds still shows all.
    const memberList = pagedList(wsPath('/members'));
    const membersHost = h('div');
    const memberBadge = D.badge('…', 'violet');
    let drawingMembers = 0;
    // The teacher's own profile stays editable after the first completion.
    const profileHost = h('div', { class: 'card' });
    // The public creator page and the teacher's published content.
    const publicHost = h('div', { class: 'card' });

    const settings = workspace.settings || {};
    const grading = Object.assign({}, S.defaultGradingSettings(), settings.grading || {});

    // profile --------------------------------------------------------------
    const name = D.input({ value: workspace.name || '', placeholder: 'نام فضای کاری' });
    const schoolName = D.input({ value: settings.schoolName || '', placeholder: 'نام مدرسه' });
    const teacherName = D.input({ value: settings.teacherName || '', placeholder: 'نام معلم' });
    const academicYear = D.input({ value: settings.academicYear || '', placeholder: 'مثلاً ۱۴۰۵-۱۴۰۶' });
    const saveProfile = D.button('ذخیره مشخصات', {
      onclick: () =>
        ctx().withBusy(null, async () => {
          const updated = await client().patch('/workspaces/' + workspaceId(), {
            name: name.value.trim(),
            schoolName: schoolName.value,
            teacherName: teacherName.value,
            academicYear: academicYear.value
          });
          state().workspace = updated;
          D.toast('مشخصات فضای کاری ذخیره شد.', 'success');
          refresh('settings');
        })()
    });

    // subjects -------------------------------------------------------------
    // One source: the shared taxonomy catalog the question bank reads too.
    // Teachers pick a grade (and, for دهم تا دوازدهم, شاخه و رشته) and see the
    // official subjects; the catalog itself is edited by the platform admin.
    let subjectCatalog = null;
    try {
      subjectCatalog = await CM.taxonomyFields.load(client());
    } catch (error) {
      subjectCatalog = CM.taxonomy.catalog();
    }
    const subjectGrade = D.select(
      CM.taxonomyFields.gradeNames(subjectCatalog).map((name) => ({ value: name, label: name })),
      CM.teacherDefaults.grade(state().session) || 'ششم'
    );
    const subjectBranch = D.select([], '');
    const subjectField = D.select([], '');
    const subjectHost = h('div', { class: 'chip-row', style: { marginBottom: '10px' } });
    const subjectCount = D.badge('', 'gray');
    const branchField = D.field('شاخه تحصیلی', subjectBranch);
    const fieldField = D.field('رشته تحصیلی', subjectField);

    function fillSelect(select, names, selected, placeholder) {
      select.textContent = '';
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = placeholder || '— همه —';
      select.appendChild(empty);
      names.forEach((name) => {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        if (name === selected) option.selected = true;
        select.appendChild(option);
      });
    }

    function drawSubjects() {
      const grade = subjectGrade.value;
      const branches = CM.taxonomyFields.branchNames(subjectCatalog, grade);
      branchField.style.display = branches.length ? '' : 'none';
      fieldField.style.display = branches.length ? '' : 'none';
      if (branches.length) {
        fillSelect(subjectBranch, branches, subjectBranch.value, '— انتخاب شاخه —');
        const fields = CM.taxonomyFields.fieldNames(subjectCatalog, grade, subjectBranch.value);
        fillSelect(subjectField, fields, subjectField.value, subjectBranch.value ? '— انتخاب رشته —' : '— ابتدا شاخه —');
        subjectField.disabled = !subjectBranch.value;
      }
      const names = CM.taxonomyFields.subjectNames(subjectCatalog, grade, subjectField.value);
      subjectHost.textContent = '';
      if (!names.length) {
        subjectHost.appendChild(
          h('span', {
            class: 'muted small',
            text: branches.length ? 'رشته را انتخاب کنید تا درس‌های رسمی آن نمایش داده شود.' : 'درسی ثبت نشده است.'
          })
        );
      }
      names.forEach((name) => {
        subjectHost.appendChild(h('span', { class: 'chip' }, h('span', { text: name })));
      });
      subjectCount.textContent = U.faNum(names.length) + ' درس';
    }
    subjectGrade.addEventListener('change', () => {
      subjectBranch.value = '';
      subjectField.value = '';
      drawSubjects();
    });
    subjectBranch.addEventListener('change', () => {
      subjectField.value = '';
      drawSubjects();
    });
    subjectField.addEventListener('change', drawSubjects);
    drawSubjects();

    // auto-grading rules ---------------------------------------------------
    const gradingBoxes = {};
    const gradingLabels = [
      ['whitespace', 'یکسان‌سازی فاصله‌های اضافی و حذف فاصله ابتدا/انتها'],
      ['persian', 'یکسان‌سازی حروف فارسی/عربی (ی/ي، ک/ك، ه/ة) و اعداد فارسی/عربی'],
      ['digits', 'تبدیل ارقام فارسی و عربی به ارقام لاتین'],
      ['punctuation', 'نادیده گرفتن نقطه‌گذاری‌های پایانی (نقطه، ویرگول، علامت سؤال)'],
      ['diacritics', 'نادیده گرفتن اعراب و کشیده']
    ];
    const gradingHost = h('div');
    gradingLabels.forEach(([key, text]) => {
      gradingBoxes[key] = h('input', { type: 'checkbox', checked: grading[key] === true });
      gradingHost.appendChild(h('label', { class: 'check' }, gradingBoxes[key], h('span', { text: text })));
    });
    const saveGrading = D.button('ذخیره قواعد تصحیح', {
      variant: 'secondary',
      onclick: () =>
        ctx().withBusy(null, async () => {
          const patch = {};
          gradingLabels.forEach(([key]) => {
            patch[key] = gradingBoxes[key].checked;
          });
          // Latin case stays ignored in every comparison (the option meant
          // nothing for Persian answers, so it is no longer shown); the stored
          // value is preserved instead of being dropped by this save.
          patch.caseInsensitive = grading.caseInsensitive !== false;
          const updated = await client().patch('/workspaces/' + workspaceId(), { grading: patch });
          state().workspace = updated;
          D.toast('قواعد تصحیح ذخیره شد.', 'success');
        })()
    });

    const inviteEmail = D.input({ type: 'email', placeholder: 'email@example.com' });
    const inviteRole = D.select(
      [{ value: 'teacher', label: 'معلم' }, { value: 'assistant', label: 'دستیار' }],
      'teacher'
    );
    const inviteButton = D.button('افزودن عضو', {
      variant: 'secondary',
      onclick: () =>
        ctx().withBusy(null, async () => {
          if (!inviteEmail.value.trim()) throw new Error('ایمیل عضو را وارد کنید.');
          await client().post(wsPath('/members'), { email: inviteEmail.value.trim(), role: inviteRole.value });
          D.toast('عضو به فضای کاری اضافه شد.', 'success');
          refresh('settings');
        })()
    });
    const canManageMembers = ['owner', 'teacher'].includes(workspace.role);
    function removeMember(member) {
      return ctx().withBusy(null, async () => {
        const ok = await D.confirmDialog({
          title: 'حذف عضو',
          message: (member.name || member.email || 'این عضو') + ' از فضای کاری حذف شود؟',
          detail: 'دسترسی این عضو بلافاصله قطع می‌شود؛ داده‌های فضای کاری دست‌نخورده می‌ماند.',
          danger: true,
          confirmText: 'حذف'
        });
        if (!ok) return;
        await client().del(wsPath('/members/' + member.id));
        D.toast('عضو از فضای کاری حذف شد.', 'success');
        refresh('settings');
      })();
    }

    async function drawMembers() {
      const mine = ++drawingMembers;
      ctx().setView(membersHost, h('div', { class: 'loading', text: 'در حال بارگذاری اعضا…' }));
      let result;
      try {
        result = await memberList.load();
      } catch (error) {
        if (mine === drawingMembers) ctx().setView(membersHost, ctx().errorBox((error && error.message) || 'بارگذاری اعضا ممکن نشد.'));
        return;
      }
      if (!result || mine !== drawingMembers) return;
      memberBadge.textContent = U.faNum(result.total) + ' عضو';
      ctx().setView(
        membersHost,
        result.items.length
          ? D.dataTable({
              columns: [
                { title: 'نام', render: (row) => row.name || '—' },
                { title: 'ایمیل', render: (row) => row.email || '—' },
                { title: 'نقش', render: (row) => row.role },
                { title: 'وضعیت', render: (row) => D.badge(row.status === 'active' ? 'فعال' : row.status, row.status === 'active' ? 'green' : 'gray') },
                {
                  title: '',
                  render: (row) =>
                    canManageMembers && row.role !== 'owner'
                      ? D.iconButton('x', 'حذف عضو', () => removeMember(row))
                      : ''
                }
              ],
              rows: result.items
            })
          : D.emptyState('عضوی ثبت نشده است.', '')
      );
      if (result.totalPages > 1) {
        membersHost.appendChild(
          D.pager({
            page: result.page,
            totalPages: result.totalPages,
            onChange: (next) => {
              memberList.setPage(next);
              drawMembers();
            }
          })
        );
      }
    }

    const importInput = h('input', { type: 'file', accept: '.json,application/json', class: 'input' });
    const exportButton = D.button('دریافت پشتیبان JSON', {
      variant: 'secondary',
      icon: 'download',
      onclick: () =>
        ctx().withBusy(null, async () => {
          const backup = await client().get(wsPath('/export'));
          // Only the file name carries a Jalali stamp; the payload keeps every
          // stored ISO timestamp exactly as the server returned it.
          D.downloadFile('xdars-backup-' + U.jalaliFileStamp() + '.json', JSON.stringify(backup, null, 2), 'application/json');
          D.toast('پشتیبان دریافت شد.', 'success');
        })()
    });
    const importButton = D.button('بازیابی از فایل', {
      onclick: () =>
        ctx().withBusy(null, async () => {
          const file = importInput.files && importInput.files[0];
          if (!file) throw new Error('فایل پشتیبان را انتخاب کنید.');
          const text = await D.readFileText(file);
          let backup;
          try {
            backup = JSON.parse(text);
          } catch (error) {
            throw new Error('فایل JSON معتبر نیست.');
          }
          const ok = await D.confirmDialog({
            title: 'بازیابی پشتیبان',
            message: 'داده‌های این فایل در فضای کاری وارد شوند؟ رکوردهای موجود با شناسه یکسان بازنویسی نمی‌شوند.',
            confirmText: 'بازیابی'
          });
          if (!ok) return;
          const result = await client().post(wsPath('/import'), { confirm: true, backup: backup });
          D.toast('بازیابی انجام شد: ' + JSON.stringify(result.summary || {}), 'success');
          refresh('settings');
        })()
    });

    ctx().setView(body, [
      ctx().pageHead('تنظیمات و پشتیبان', 'پروفایل من، مشخصات فضای کاری، درس‌ها، قواعد تصحیح خودکار، اعضا و پشتیبان‌گیری'),
      profileHost,
      publicHost,
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'مشخصات فضای کاری' })),
        h('div', { class: 'kv' },
          h('dt', { text: 'نشانی فضای کاری' }), h('dd', { text: workspace.slug || '—' }),
          h('dt', { text: 'نقش شما' }), h('dd', { text: roleLabel(workspace.role) })
        ),
        h('div', { class: 'form-grid' }, D.field('نام فضای کاری', name), D.field('نام مدرسه', schoolName)),
        h('div', { class: 'form-grid' }, D.field('نام معلم', teacherName), D.field('سال تحصیلی', academicYear)),
        h('div', { class: 'btn-row' }, saveProfile)
      ),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'درس‌ها' }), subjectCount),
        h('p', { class: 'muted small', text: 'همین فهرست مشترک در تنظیمات و بانک سؤال استفاده می‌شود. برای پایه‌های دهم تا دوازدهم نخست شاخه و رشته را انتخاب کنید. افزودن یا ویرایش درس‌ها از «مدیریت دسته‌بندی‌ها» توسط مدیر سامانه انجام می‌شود.' }),
        h('div', { class: 'form-grid' }, D.field('پایه تحصیلی', subjectGrade), branchField, fieldField),
        subjectHost
      ),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'قواعد تصحیح خودکار پاسخ کوتاه و جای خالی' })),
        h('p', { class: 'muted small', text: 'این قواعد فقط برای سؤال‌هایی اعمال می‌شود که پاسخ پذیرفته‌شده دارند و هنگام انتشار آزمون در نسخه ثابت آن ذخیره می‌شوند.' }),
        gradingHost,
        h('div', { class: 'btn-row' }, saveGrading)
      ),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'اعضای فضای کاری' }), memberBadge),
        membersHost,
        h('div', { class: 'form-grid' },
          D.field('ایمیل عضو جدید', inviteEmail),
          D.field('نقش', inviteRole),
          h('div', { class: 'btn-row' }, inviteButton)
        )
      ),
      accountSecurityCard(),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'پشتیبان‌گیری و بازیابی' })),
        h('p', { class: 'muted', text: 'پشتیبان شامل کلاس‌ها، دانش‌آموزان، سؤال‌ها، آزمون‌ها، تخصیص‌ها، پاسخ‌برگ‌ها و نمرات است. رمزها در پشتیبان نیستند.' }),
        h('div', { class: 'btn-row' }, exportButton),
        h('div', { class: 'form-grid' }, D.field('فایل پشتیبان', importInput), h('div', { class: 'btn-row' }, importButton))
      )
    ]);
    drawMembers();
    CM.teacherProfile.renderCard(profileHost, state().session, () => refresh('settings'));
    if (CM.teacherPublicProfile) {
      CM.teacherPublicProfile.render(publicHost, state().session, () => refresh('settings'));
    }
  }

  CM.serverTeacher = { render: render, views: VIEWS };
})(typeof window !== 'undefined' ? window : globalThis);
