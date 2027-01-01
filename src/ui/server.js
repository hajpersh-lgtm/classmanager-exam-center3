/*
 * Server mode: real authentication and server-backed exam workflows.
 *
 * This screen is deliberately separate from the local demonstration workspace.
 * It never falls back to local auth silently: if the API is unreachable the
 * user sees an explicit connection message, and the local demo is an opt-in
 * button that says it is a demonstration. The served sign-in form itself offers
 * no demonstration entry; only the offline screen (no server answering) does.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const state = {
    client: null,
    health: null,
    mode: 'checking',
    session: null,
    lastKind: null,
    workspace: null,
    workspaceId: null,
    view: 'overview',
    data: {},
    busy: false,
    attempt: null,
    studentTab: 'exams',
    studentSeq: 0,
    studentWorkspaceId: '',
    timer: null,
    // Removes the proctoring listeners of the open sheet, so a second attempt
    // never reports through the previous one's listeners.
    proctoringDetach: null
  };

  function app() {
    return root.document.getElementById('app');
  }

  /**
   * The local demonstration workspace owns its own entry points and wording
   * (src/ui/local-preview.js, which index.html marks `data-local-preview`). This
   * module only asks that handle for a control: the published bundle carries no
   * local-preview module, so every call below returns null and the served page
   * renders no demo control at all. It is never a fallback for a failed sign-in.
   */
  function localDemo(part) {
    const demo = CM.localDemo;
    if (!demo || typeof demo[part] !== 'function') return null;
    return demo[part]() || null;
  }

  /**
   * Right-column order for a matching question on the student sheet.
   *
   * The frozen exam snapshot always ships the right column sorted by pair id,
   * so a question that asked for a shuffled right column is shuffled here, at
   * render time — the snapshot itself is never rewritten. The shuffle is
   * seeded from the attempt and question ids, so every re-render of the same
   * view (and a resumed attempt) shows exactly the same order; the answer map
   * is keyed by pair id, never by position, so a stable order is all the
   * selection state needs.
   */
  function matchingRightOptions(attemptId, question) {
    const list = (question && question.rightOptions ? question.rightOptions : []).slice();
    if (!question || question.shuffleRight !== true || list.length < 2) return list;
    let seed = 0;
    const key = String(attemptId || '') + '|' + String(question.id || '');
    for (let i = 0; i < key.length; i += 1) seed = (seed * 31 + key.charCodeAt(i)) >>> 0;
    for (let i = list.length - 1; i > 0; i -= 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const swap = seed % (i + 1);
      const tmp = list[i];
      list[i] = list[swap];
      list[swap] = tmp;
    }
    return list;
  }

  function setView(host, children) {
    host.textContent = '';
    (Array.isArray(children) ? children : [children]).forEach((child) => child && host.appendChild(child));
  }

  function errorBox(message) {
    return h('div', { class: 'notice notice-error', role: 'alert' }, h('span', { text: message }));
  }

  function infoBox(message) {
    return h('div', { class: 'notice notice-info' }, h('span', { text: message }));
  }

  function label(text, control) {
    return h('label', { class: 'field' }, h('span', { class: 'field-label', text: text }), control);
  }

  function withBusy(button, fn) {
    return async (event) => {
      if (event) event.preventDefault();
      if (state.busy) return;
      state.busy = true;
      D.setBusy(button, true);
      try {
        await fn();
      } catch (error) {
        D.toast(error.message || 'درخواست انجام نشد.', 'error');
      } finally {
        state.busy = false;
        D.setBusy(button, false);
      }
    };
  }

  /** Ends the server session and returns to the sign-in screen for that role. */
  async function logout() {
    const wasStudent = state.lastKind === 'student';
    try {
      await state.client.post('/auth/logout');
    } catch (error) {
      /* the local session is cleared even when the server call fails */
    }
    state.session = null;
    state.lastKind = null;
    state.workspace = null;
    state.workspaceId = null;
    state.studentWorkspaceId = '';
    state.data = {};
    renderAuth(wasStudent ? 'student-login' : 'teacher-login');
  }

  function shellHeader(title, subtitle, options) {
    const opts = options || {};
    return h(
      'header',
      { class: 'topbar' },
      h(
        'div',
        { class: 'brand' },
        D.logo('brand-logo', 32),
        h('div', null, h('strong', { text: title }), subtitle ? h('div', { class: 'muted small' }, subtitle) : null)
      ),
      h(
        'div',
        { class: 'inline' },
        h('span', { class: 'badge badge-green', text: 'متصل به سرور' }),
        // The student shell has no inbox: /notifications refuses student
        // accounts, so a bell there would only ever show an error.
        opts.bell !== false && CM.notificationCenter
          ? CM.notificationCenter.bell({
              scope: 'admin',
              onOpen: (item) => {
                const target = CM.notificationCenter.target(item && item.link);
                if (target.scope === 'admin' && target.ticketId && CM.superAdminSupport) {
                  CM.superAdminSupport.open(target.ticketId);
                  CM.superAdmin.render('support');
                }
              }
            })
          : null,
        D.button('خروج', { variant: 'ghost', small: true, onclick: withBusy(null, () => logout()) })
      )
    );
  }

  // ------------------------------------------------------------------ boot

  /**
   * A boot probe can never hold the page on the connection screen forever: a
   * request that neither answers nor fails (a stalled connection, a proxy that
   * never times out) settles to its fallback after this window. Both probes run
   * together, so the window covers the slower of the two, not each in turn.
   */
  const BOOT_PROBE_TIMEOUT_MS = 10000;

  function bootProbe(promise, fallback, timeoutMs) {
    let timer = null;
    const settled = Promise.resolve(promise).then(
      (value) => value,
      () => fallback
    );
    const expired = new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), timeoutMs);
    });
    return Promise.race([settled, expired]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async function start(options) {
    const opts = options || {};
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : BOOT_PROBE_TIMEOUT_MS;
    state.client = CM.api.createClient();
    state.client.on((event) => {
      if (event.type === 'unauthorized' && state.session) {
        const wasStudent = state.lastKind === 'student';
        state.session = null;
        state.lastKind = null;
        D.toast('نشست شما منقضی شد. دوباره وارد شوید.', 'error');
        renderAuth(wasStudent ? 'student-login' : 'teacher-login');
      }
      // The API refused a workspace route because the profile is incomplete:
      // answer with the completion form instead of a bare permission error.
      if (event.type === 'profile-incomplete' && state.session && state.session.kind === 'user') {
        showProfileGate();
      }
    });
    renderChecking();
    /*
     * The readiness probe and the session probe are independent requests, and
     * the probe only decides whether an unreachable API is reported as such
     * (the sign-in screen is the answer when the API answered at all). Waiting
     * for it before asking who is signed in added a full round trip to every
     * boot, in front of the shell and the dashboard's LCP heading.
     */
    const healthPromise = bootProbe(state.client.health(), false, timeoutMs).then((healthy) => {
      state.health = healthy === true;
      return healthy === true;
    });
    const session = await bootProbe(
      state.client.get('/auth/me').then((me) => ({ me: me })),
      { me: null },
      timeoutMs
    );
    /*
     * A session the API still recognises wins over a failed readiness probe:
     * `/auth/me` is the stronger signal that the API answered, and a transient
     * `/health/db` failure must not throw a signed-in user back to the offline
     * screen. It also opens the panel as soon as it answers, while the
     * readiness probe finishes in the background and records its result. Only
     * when nobody is signed in does the probe decide between the sign-in form
     * and the offline message.
     */
    if (session && session.me) return enterSession(session.me);
    const healthy = await healthPromise;
    if (healthy !== true) return renderOffline();
    return renderAuth();
  }

  function renderChecking() {
    setView(app(), CM.authScreen.boot('در حال اتصال به سرور ایکس درس…'));
  }

  function renderOffline() {
    state.mode = 'offline';
    const A = CM.authScreen;
    setView(
      app(),
      A.shell({
        content: [
          A.head(
            'سرور در دسترس نیست',
            'اتصال به API برقرار نشد. آدرس سرور را در تنظیمات (CMEC_API_BASE) بررسی کنید و مطمئن شوید سرویس API و پایگاه داده اجرا شده‌اند.',
            'وضعیت اتصال'
          ),
          infoBox('این پیام یعنی برنامه در حالت سرور اجرا نشده است؛ ورود امن بدون سرور ممکن نیست.'),
          h(
            'div',
            { class: 'auth-actions' },
            D.button('تلاش دوباره', {
              onclick: withBusy(null, async () => {
                state.busy = true;
                try {
                  const healthy = await state.client.health();
                  state.health = healthy;
                  if (healthy) {
                    try {
                      enterSession(await state.client.get('/auth/me'));
                    } catch (error) {
                      renderAuth();
                    }
                  } else renderOffline();
                } finally {
                  state.busy = false;
                }
              })
            }),
            localDemo('offlineButton')
          ),
          localDemo('offlineNote') ||
            h('p', { class: 'auth-form-foot', text: 'تا زمانی که سرور در دسترس نباشد، ورود و کار با فضای کاری ممکن نیست.' })
        ]
      })
    );
  }

  // ------------------------------------------------------------------ auth

  /**
   * The outcome of a successful teacher registration. The API creates the
   * account as `pending` and issues no session, so there is nothing to enter
   * yet: reading /auth/me here would answer 401 and read as a failed sign-up.
   */
  function renderPending(result, email) {
    state.mode = 'auth';
    state.session = null;
    setView(
      app(),
      CM.authScreen.pending({
        email: (result && result.user && result.user.email) || email || '',
        message: (result && result.message) || '',
        onBack: () => renderAuth('teacher-login')
      })
    );
  }

  /**
   * One sign-in screen for both roles. The role switch at the top of the form
   * only re-renders this function: teacher sign-in, teacher registration and
   * student sign-in keep the exact same requests, payloads, digit normalisation
   * and enterSession hand-off as before — only their presentation changed.
   */
  function renderAuth(tab) {
    state.mode = 'auth';
    state.session = null;
    const A = CM.authScreen;
    const active = tab === 'student-login' || tab === 'teacher-register' ? tab : 'teacher-login';
    const isStudent = active === 'student-login';
    const isRegister = active === 'teacher-register';
    const errorHost = A.errorSlot();
    const fields = [];

    function go(next) {
      renderAuth(next);
    }

    function clearState() {
      errorHost.clear();
      fields.forEach((field) => field.removeAttribute('aria-invalid'));
    }

    /** Shows the server's own message and marks the fields it refers to. */
    function fail(message, invalid) {
      errorHost.show(message);
      (invalid || fields).forEach((field) => field.setAttribute('aria-invalid', 'true'));
    }

    function guarded(button, fn) {
      return withBusy(button, async () => {
        clearState();
        try {
          await fn();
        } catch (error) {
          // A 403 on teacher sign-in is the server refusing a `pending`
          // account: the message already says approval is needed, and the
          // note names the state so the person knows it is not a bad password.
          const pending = !isStudent && error && error.status === 403;
          errorHost.show(
            (error && error.message) || 'درخواست انجام نشد. دوباره تلاش کنید.',
            pending ? 'وضعیت حساب شما «در انتظار تأیید» است؛ پس از تأیید مدیر سامانه می‌توانید وارد شوید.' : null
          );
          (fields || []).forEach((field) => field.setAttribute('aria-invalid', 'true'));
        }
      });
    }

    /**
     * The form's own checks, in Persian. The API re-validates everything; these
     * only stop an obviously incomplete form from being sent, so the person
     * reads a Persian message instead of the validator's English text.
     */
    const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    function teacherForm() {
      const name = D.input({ placeholder: 'نام و نام خانوادگی', autocomplete: 'name' });
      const email = D.input({ type: 'email', placeholder: 'you@example.com', autocomplete: 'username', dir: 'ltr', spellcheck: 'false' });
      const password = D.input({ type: 'password', placeholder: 'حداقل ۸ نویسه', autocomplete: isRegister ? 'new-password' : 'current-password', dir: 'ltr' });
      const workspaceName = D.input({ placeholder: 'نام آموزشگاه یا فضای کاری' });
      const button = A.submitButton(isRegister ? 'ساخت حساب معلم' : 'ورود معلم');
      fields.push.apply(fields, isRegister ? [name, email, password, workspaceName] : [email, password]);
      return h(
        'form',
        {
          class: 'auth-form',
          onsubmit: guarded(button, async () => {
            const emailValue = email.value.trim();
            const passwordValue = password.value;
            if (isRegister && name.value.trim().length < 2) return fail('نام معلم را کامل وارد کنید.', [name]);
            if (!EMAIL.test(emailValue)) return fail('ایمیل معتبر وارد کنید.', [email]);
            if (isRegister && passwordValue.length < 8) return fail('گذرواژه باید حداقل ۸ نویسه باشد.', [password]);
            if (!passwordValue) return fail('گذرواژه را وارد کنید.', [password]);
            const result = isRegister
              ? await state.client.post('/auth/teacher/register', {
                  name: name.value.trim(),
                  email: emailValue,
                  password: passwordValue,
                  workspaceName: workspaceName.value.trim() || name.value.trim()
                })
              : await state.client.post('/auth/teacher/login', { email: emailValue, password: passwordValue });
            // Registration creates a pending account and no session: /auth/me
            // would answer 401 and turn a successful sign-up into an error.
            if (isRegister && result && result.pending) return renderPending(result, emailValue);
            state.workspace = result.workspace || null;
            state.workspaceId = result.workspace ? result.workspace.id : null;
            enterSession(await state.client.get('/auth/me'));
          })
        },
        isRegister ? A.field('نام معلم', name, { icon: 'users' }) : null,
        A.field('ایمیل', email, { icon: 'mail' }),
        A.field('رمز عبور', A.passwordReveal(password), {
          icon: 'lock',
          hint: isRegister ? 'حداقل ۸ نویسه؛ ترکیبی از حرف و رقم.' : null
        }),
        isRegister ? A.field('نام فضای کاری', workspaceName, { icon: 'school', hint: 'اگر خالی بماند، نام شما ثبت می‌شود.' }) : null,
        errorHost,
        button
      );
    }

    function studentForm() {
      const nationalCode = D.input({
        placeholder: 'کد ملی ۱۰ رقمی',
        inputmode: 'numeric',
        autocomplete: 'username',
        autocapitalize: 'none',
        spellcheck: 'false',
        maxlength: '14',
        dir: 'ltr'
      });
      const password = D.input({ type: 'password', placeholder: 'رمز عبور', autocomplete: 'current-password', dir: 'ltr' });
      const button = A.submitButton('ورود دانش‌آموز');
      fields.push(nationalCode, password);
      return h(
        'form',
        {
          class: 'auth-form',
          onsubmit: withBusy(button, async () => {
            clearState();
            const code = String(nationalCode.value || '').replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/\D/g, '');
            if (code.length !== 10 || !password.value) {
              fail('کد ملی ۱۰ رقمی و رمز عبور را وارد کنید.', [nationalCode].concat(password.value ? [] : [password]));
              return;
            }
            try {
              await state.client.post('/auth/student/login', { nationalCode: code, password: password.value });
              await enterSession(await state.client.get('/auth/me'));
            } catch (error) {
              fail((error && error.message) || 'ورود انجام نشد. دوباره تلاش کنید.');
            }
          })
        },
        A.field('کد ملی', nationalCode, { icon: 'users', hint: '۱۰ رقم، بدون خط تیره.' }),
        A.field('رمز عبور', A.passwordReveal(password), { icon: 'lock' }),
        errorHost,
        button
      );
    }

    const roleSwitch = A.segmented(
      [
        { id: 'teacher-login', label: 'معلم', icon: 'school' },
        { id: 'student-login', label: 'دانش‌آموز', icon: 'student' }
      ],
      isStudent ? 'student-login' : 'teacher-login',
      go,
      'auth-role-switch',
      'نقش کاربر'
    );

    // The teacher access request is a sentence with one button in it: the
    // account it creates is still `pending` until the platform administrator
    // approves it, so the wording promises a request, never instant access.
    const modeSwitch = isStudent
      ? null
      : isRegister
        ? A.switchLink('حساب معلم دارید؟', 'ورود', () => go('teacher-login'))
        : A.switchLink(
            'برای دریافت دسترسی معلم،',
            'درخواست خود را ثبت کنید',
            () => go('teacher-register'),
            'پس از تأیید مدیر سامانه، حساب شما فعال می‌شود.'
          );

    const foot = isStudent
      ? h(
          'div',
          { class: 'auth-form-foot' },
          h('p', { text: 'رمز عبور را از معلم خود بگیرید.' }),
          h('p', { text: 'اگر کد ملی روی حساب شما ثبت نشده، از معلم بخواهید آن را ثبت کند.' })
        )
      : h(
          'div',
          { class: 'auth-form-foot' },
          modeSwitch,
          h(
            'p',
            { class: 'auth-foot-secure' },
            D.icon('lock', 13),
            h('span', { text: 'رمزها هش‌شده روی سرور نگهداری می‌شوند.' })
          )
        );

    setView(
      app(),
      A.shell({
        role: isStudent ? 'student' : 'teacher',
        content: [
          A.head(
            isStudent ? 'ورود دانش‌آموز' : isRegister ? 'درخواست دسترسی معلم' : 'ورود به حساب',
            isStudent
              ? 'کد ملی و رمز عبور خود را وارد کنید.'
              : isRegister
                ? 'پس از تأیید مدیر سامانه، حساب شما فعال می‌شود.'
                : 'با ایمیل و رمز عبور خود وارد شوید.',
            isStudent ? 'پنل دانش‌آموز' : 'پنل معلم'
          ),
          roleSwitch,
          isStudent ? studentForm() : teacherForm(),
          foot
        ]
      })
    );
  }

  async function enterSession(me) {
    state.session = me;
    const isAdmin = !!(CM.admin && CM.admin.isSuperAdmin(me));
    state.lastKind = me && me.kind === 'student' ? 'student' : isAdmin ? 'admin' : 'teacher';
    if (me && me.csrfToken && state.client.setCsrf) state.client.setCsrf(me.csrfToken);
    if (me.kind === 'student') {
      state.mode = 'student';
      return renderStudent();
    }
    // A super admin owns the whole installation and does not need a workspace.
    // The role comes from the server; a browser flag can never reach this path.
    if (isAdmin) {
      state.mode = 'admin';
      state.workspace = null;
      state.workspaceId = null;
      if (CM.admin.mustChangePassword(me)) return CM.superAdmin.renderPasswordChange();
      return CM.superAdmin.render();
    }
    state.mode = 'teacher';
    // A teacher whose own profile is incomplete sees only the completion form;
    // the API enforces the same rule on every workspace route.
    if (me.profile && me.profile.complete === false) {
      showProfileGate();
      return;
    }
    // The session payload already carries the teacher's workspace list; the
    // separate request is only for an older API that does not send the field.
    // An empty array is a real answer and never triggers the fallback.
    const workspaces = Array.isArray(me.workspaces) ? me.workspaces : await state.client.get('/workspaces');
    state.workspace = workspaces[0] || null;
    state.workspaceId = state.workspace ? state.workspace.id : null;
    if (!state.workspaceId) {
      setView(app(), h('div', { class: 'auth-screen' }, h('div', { class: 'card' }, h('p', { text: 'هیچ فضای کاری برای این حساب پیدا نشد.' }))));
      return;
    }
    return renderTeacher('overview');
  }

  /**
   * The blocking profile screen. Saving it re-reads the session and enters the
   * panel; a failure keeps the person on the form with the server's message.
   */
  function showProfileGate() {
    const me = state.session;
    if (!me || me.kind !== 'user') return;
    CM.teacherProfile.renderGate(me, async () => {
      try {
        enterSession(await state.client.get('/auth/me'));
      } catch (error) {
        D.toast((error && error.message) || 'بارگذاری پنل ممکن نشد.', 'error');
      }
    });
  }

  // --------------------------------------------------------------- teacher

  function pageHead(title, description, actions) {
    return h('div', { class: 'page-head' }, h('div', null, h('h2', { text: title }), description ? h('p', { class: 'muted', text: description }) : null), actions ? h('div', { class: 'inline' }, actions) : null);
  }

  // The teacher workspace lives in server-teacher.js (one module per surface).
  function renderTeacher(view) {
    return CM.serverTeacher.render(view);
  }

  // --------------------------------------------------------------- student

  function studentEnrollments(me) {
    return me && Array.isArray(me.enrollments) ? me.enrollments : [];
  }

  /**
   * The student's participation title and delivered-exam count. Both are
   * computed by the server for the signed-in account and are read-only; this
   * client never counts an exam or sends a count of its own.
   */
  async function loadParticipationTitle() {
    try {
      return await state.client.get('/student/titles');
    } catch (error) {
      return null;
    }
  }

  /** The student's name with their current title right beside it. */
  function studentIdentity(me, titles) {
    return h('span', { class: 'student-identity' },
      h('span', { text: 'دانش‌آموز: ' + me.student.fullName }),
      CM.studentTitle ? CM.studentTitle.badge(titles) : null
    );
  }

  /**
   * The workspaces this student may act in. One global account can belong to
   * several teachers; choosing a workspace narrows the two student tabs to it
   * without creating a second account or a third tab.
   */
  const ENROLLMENT_STATUS = {
    active: { label: 'پذیرفته‌شده', tone: 'green' },
    pending: { label: 'در انتظار تأیید', tone: 'orange' },
    rejected: { label: 'ردشده', tone: 'red' }
  };

  function studentWorkspaceBar(me) {
    const enrollments = studentEnrollments(me);
    // Only an accepted membership grants access; pending and rejected requests
    // are listed with their real state so the student never wonders.
    const active = enrollments.filter((row) => !row.status || row.status === 'active');
    const waiting = enrollments.filter((row) => row.status === 'pending' || row.status === 'rejected');
    const bar = h('div', { class: 'card student-workspaces' },
      h('div', { class: 'card-head' },
        h('h3', { text: 'فضای کاری معلمان' }),
        D.button('افزودن با کد دعوت', { variant: 'secondary', small: true, icon: 'plus', onclick: () => openRedeemInvite() })
      )
    );
    if (!enrollments.length) {
      bar.appendChild(h('p', {
        class: 'muted small',
        text: 'هنوز به فضای کاری هیچ معلمی وصل نیستید. با کد دعوتی که معلم به شما می‌دهد، درخواست عضویت بفرستید.'
      }));
      return bar;
    }
    if (active.length) {
      const chips = h('div', { class: 'chip-row' });
      chips.appendChild(h('button', {
        type: 'button',
        class: 'chip chip-btn' + (state.studentWorkspaceId ? '' : ' active'),
        onclick: () => {
          state.studentWorkspaceId = '';
          renderStudent();
        }
      }, h('span', { text: 'همه فضاها' })));
      active.forEach((enrollment) => {
        chips.appendChild(h('button', {
          type: 'button',
          class: 'chip chip-btn' + (state.studentWorkspaceId === enrollment.workspaceId ? ' active' : ''),
          onclick: () => {
            state.studentWorkspaceId = enrollment.workspaceId;
            renderStudent();
          }
        }, h('span', { text: (enrollment.workspaceName || 'فضای کاری') + (enrollment.className ? ' · ' + enrollment.className : '') })));
      });
      bar.appendChild(chips);
      bar.appendChild(h('p', { class: 'muted small', text: 'برای دیدن آزمون‌ها و بازی‌های یک معلم، فضای کاری او را انتخاب کنید.' }));
    } else {
      bar.appendChild(h('p', { class: 'muted small', text: 'هنوز عضویت فعالی ندارید؛ تا تأیید معلم، آزمون و بازی این فضاها نمایش داده نمی‌شود.' }));
    }
    if (waiting.length) {
      const list = h('div', { class: 'chip-row' });
      waiting.forEach((enrollment) => {
        const meta = ENROLLMENT_STATUS[enrollment.status] || { label: enrollment.status, tone: 'gray' };
        list.appendChild(h('span', { class: 'chip' },
          h('span', { text: enrollment.workspaceName || 'فضای کاری' }),
          D.badge(meta.label, meta.tone)));
      });
      bar.appendChild(h('p', { class: 'muted small', text: 'وضعیت درخواست‌های عضویت شما:' }));
      bar.appendChild(list);
      if (waiting.some((row) => row.status === 'pending')) {
        bar.appendChild(h('p', { class: 'muted small', text: 'درخواست در انتظار تأیید معلم است؛ ارسال درخواست تکراری برای همان فضای کاری ثبت نمی‌شود.' }));
      }
    }
    return bar;
  }

  /** Redeems a one-time invitation code with the student's own account. */
  function openRedeemInvite() {
    const code = D.input({ placeholder: 'XD-XXXX', dir: 'ltr', autocapitalize: 'characters', spellcheck: 'false' });
    const errorHost = h('div');
    const m = D.modal({
      title: 'افزودن فضای کاری با کد دعوت',
      subtitle: 'کد دعوت را معلم به شما داده است.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('ثبت درخواست', {
          onclick: withBusy(null, async () => {
            errorHost.textContent = '';
            const value = String(code.value || '').trim().toUpperCase();
            if (!value) {
              errorHost.appendChild(errorBox('کد دعوت را وارد کنید.'));
              return;
            }
            try {
              const result = await state.client.post('/student/enrollments/redeem', { code: value });
              m.close();
              D.toast((result && result.message) || 'درخواست عضویت ثبت شد.', 'success');
              await enterSession(await state.client.get('/auth/me'));
            } catch (error) {
              errorHost.appendChild(errorBox((error && error.message) || 'کد دعوت پذیرفته نشد.'));
            }
          })
        })
      ]
    });
    D.append(m.body, [
      infoBox('کد منقضی، استفاده‌شده یا تکمیل‌شده پذیرفته نمی‌شود. پس از ثبت، عضویت شما تا تأیید معلم در حالت «در انتظار» می‌ماند.'),
      label('کد دعوت', code),
      errorHost
    ]);
  }

  async function renderStudent(tab) {
    const me = state.session;
    state.studentTab = tab || state.studentTab || 'exams';
    const host = app();
    // A fast tab switch must not let a slower earlier render paint over the
    // tab the student is looking at now.
    const seq = ++state.studentSeq;
    // The title and its counter are the server's own numbers, read for the
    // signed-in account; a failed read leaves the title out rather than guess.
    const titles = await loadParticipationTitle();
    if (seq !== state.studentSeq) return;
    setView(host, [
      shellHeader('ایکس درس', studentIdentity(me, titles), { bell: false }),
      h('div', { class: 'page' }, h('div', { class: 'loading', text: 'در حال بارگذاری…' }))
    ]);
    const body = host.querySelector('.page');
    body.textContent = '';
    const titleCard = CM.studentTitle ? CM.studentTitle.card(titles) : null;
    if (titleCard) body.appendChild(titleCard);
    const tabs = h('div', { class: 'tabs student-tabs', role: 'tablist' },
      h('button', {
        type: 'button',
        class: 'tab' + (state.studentTab === 'exams' ? ' active' : ''),
        role: 'tab',
        'aria-selected': state.studentTab === 'exams' ? 'true' : 'false',
        onclick: () => renderStudent('exams')
      }, h('span', { text: 'آزمون‌های من' })),
      h('button', {
        type: 'button',
        class: 'tab' + (state.studentTab === 'performance' ? ' active' : ''),
        role: 'tab',
        'aria-selected': state.studentTab === 'performance' ? 'true' : 'false',
        onclick: () => renderStudent('performance')
      }, h('span', { text: 'عملکرد من' })),
      h('button', {
        type: 'button',
        class: 'tab' + (state.studentTab === 'games' ? ' active' : ''),
        role: 'tab',
        'aria-selected': state.studentTab === 'games' ? 'true' : 'false',
        onclick: () => renderStudent('games')
      }, h('span', { text: 'بازی‌های من' })),
      h('button', {
        type: 'button',
        class: 'tab' + (state.studentTab === 'security' ? ' active' : ''),
        role: 'tab',
        'aria-selected': state.studentTab === 'security' ? 'true' : 'false',
        onclick: () => renderStudent('security')
      }, h('span', { text: 'امنیت حساب' }))
    );
    body.appendChild(tabs);
    // The workspace switcher belongs to exams and games; the security history
    // is the student's own account, not a teacher's workspace.
    if (state.studentTab !== 'security') body.appendChild(studentWorkspaceBar(me));
    const pane = h('div', { class: 'student-pane' });
    body.appendChild(pane);
    if (state.studentTab === 'security') {
      CM.accountSecurity.render({ host: pane, client: state.client, scope: 'student' })
        .catch((error) => setView(pane, errorBox((error && error.message) || 'دریافت تاریخچهٔ امنیتی ممکن نشد.')));
      return;
    }
    if (state.studentTab === 'performance') {
      // Every figure comes from the server's own released results; the module
      // only draws them and opens the existing result sheet.
      CM.studentPerformance.render({
        host: pane,
        client: state.client,
        workspaceId: state.studentWorkspaceId,
        onOpenResult: showResult
      });
      return;
    }
    if (state.studentTab === 'games') {
      CM.gamePlayer.renderStudentGames({
        host: pane,
        client: state.client,
        workspaceId: state.studentWorkspaceId,
        onPlay: openGameAttempt,
        onResult: showGameResult
      });
      return;
    }
    try {
      const all = await state.client.get('/student/assignments');
      if (seq !== state.studentSeq) return;
      const assignments = all.filter((row) => !state.studentWorkspaceId || row.workspaceId === state.studentWorkspaceId);
      setView(pane, [
        pageHead('آزمون‌های من', 'آزمون‌های تخصیص‌یافته به کلاس شما'),
        assignments.length ? h('div', { class: 'assignment-grid' }, assignments.map((row) => h('div', { class: 'card' },
          h('div', { class: 'card-head' },
            h('h3', { text: row.examTitle }),
            h('div', { class: 'inline' },
              D.badge(row.attemptStatus === 'in_progress' ? 'در حال اجرا' : row.attemptStatus === 'graded' ? 'تصحیح‌شده' : row.attemptStatus === 'submitted' ? 'ارسال‌شده' : row.attemptStatus === 'expired' ? 'منقضی' : row.closed ? 'پایان مهلت' : 'آماده', row.attemptStatus === 'graded' ? 'green' : row.attemptStatus || row.closed ? 'orange' : 'violet'),
              row.released ? D.badge('نتیجه منتشرشده', 'green') : null
            )
          ),
          h('p', { class: 'muted', text: 'مدت: ' + U.faNum(row.duration) + ' دقیقه' + (row.dueAt ? ' — مهلت: ' + U.formatDateTime(row.dueAt) : '') }),
          h('div', { class: 'btn-row' },
            row.canStart ? D.button('شروع آزمون', { onclick: withBusy(null, async () => {
              const result = await state.client.post('/student/assignments/' + row.assignmentId + '/start');
              if (result.expired) return D.toast('زمان این آزمون به پایان رسیده است.', 'error');
              openAttempt(result.attempt.id);
            }) }) : null,
            row.canResume ? D.button('ادامه آزمون', { variant: 'secondary', onclick: () => openAttempt(row.attemptId) }) : null,
            row.attemptId ? D.button('نتیجه', { variant: 'ghost', small: true, onclick: () => showResult(row.attemptId) }) : null
          )
        ))) : D.emptyState('هنوز آزمونی برای شما تخصیص نیافته است.')
      ]);
    } catch (error) {
      setView(pane, errorBox(error.message));
    }
  }

  // ---------------------------------------------------------- student games

  async function openGameAttempt(attemptId) {
    try {
      const attempt = await state.client.get('/student/game-attempts/' + attemptId);
      if (attempt.expired) {
        D.toast('زمان این بازی به پایان رسیده است.', 'error');
        return showGameResult(attemptId);
      }
      CM.gamePlayer.mount({
        host: app(),
        attempt: attempt,
        client: state.client,
        onExit: () => renderStudent('games'),
        onFinished: () => renderStudent('games')
      });
    } catch (error) {
      D.toast(error.message, 'error');
    }
  }

  function showGameResult(attemptId) {
    CM.gamePlayer.showStudentResult(state.client, attemptId).catch((error) => D.toast(error.message, 'error'));
  }

  async function showResult(attemptId) {
    let result;
    try {
      result = await state.client.get('/student/attempts/' + attemptId + '/result');
    } catch (error) {
      D.toast((error && error.message) || 'دریافت نتیجه ممکن نشد.', 'error');
      return;
    }
    const modal = D.modal({ title: 'نتیجه آزمون', size: 'lg' });
    if (!result.released) {
      modal.body.appendChild(infoBox(result.message || 'نتیجه هنوز منتشر نشده است.'));
      modal.body.appendChild(h('p', { class: 'muted', text: 'وضعیت: ' + (result.status || '—') }));
      return;
    }
    modal.body.appendChild(h('div', { class: 'stat-grid' },
      D.statCard('نمره', U.faNum(result.result.score) + ' از ' + U.faNum(result.result.total)),
      D.statCard('درصد', U.faNum(result.result.percentage) + '٪')
    ));
    const answers = result.result.answers || [];
    // A note written for the whole sheet (the teacher's feedback box) is the
    // same on every answer, so it is shown once above the questions; a note
    // that belongs to one answer stays beside that answer.
    const notes = answers.map((answer) => String(answer.feedback || ''));
    const sheetNote = notes.length && notes.every((note) => note && note === notes[0]) ? notes[0] : '';
    if (sheetNote) modal.body.appendChild(h('p', { class: 'muted', text: 'نظر معلم: ' + sheetNote }));
    // A grouped true/false question is shown statement by statement: what the
    // student said about each statement, whether it was right, and the mark it
    // earned on its own, so the question's total is readable from its parts.
    const statementBlock = (answer) => {
      const statements = Array.isArray(answer.statements) ? answer.statements : [];
      if (!statements.length) return null;
      const box = h('div', { class: 'result-statements' });
      statements.forEach((statement, sIndex) => {
        const given = statement.answer === true ? 'درست' : statement.answer === false ? 'نادرست' : 'بدون پاسخ';
        // A blank statement has no verdict: «نادرست» would read as a wrong
        // answer when the student simply left it empty.
        const verdict = statement.answer == null ? 'بدون داوری' : statement.isCorrect === true ? 'درست' : 'نادرست';
        box.appendChild(h('div', { class: 'result-statement' },
          D.mathText(U.faNum(sIndex + 1) + '. ' + (statement.text || ''), { tag: 'p', class: 'math-text' }),
          h('div', { class: 'inline' },
            D.badge('پاسخ شما: ' + given, statement.answer == null ? 'gray' : 'violet'),
            D.badge('وضعیت: ' + verdict, statement.answer == null ? 'gray' : statement.isCorrect ? 'green' : 'red'),
            D.badge(
              'نمره: ' + U.faNum(statement.earned) + ' از ' + U.faNum(statement.points),
              Number(statement.earned) > 0 ? 'green' : 'red'
            )
          )
        ));
      });
      return box;
    };
    answers.forEach((answer, index) => {
      modal.body.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'سؤال ' + U.faNum(index + 1) }), D.badge(U.faNum(answer.earned) + ' از ' + U.faNum(answer.points), answer.earned > 0 ? 'green' : 'red')),
        // The question's own formulas are typeset here as well: the student
        // reads the sheet, not the `$…$` source the extractor stored.
        D.mathText(answer.text, { tag: 'p', class: 'question-text math-text' }),
        D.formulas(answer),
        sheetLine('پاسخ شما: ',
          answer.answerText != null && answer.answerText !== ''
            ? answer.answerText
            : typeof answer.answer === 'string'
              ? answer.answer
              : JSON.stringify(answer.answer == null ? '' : answer.answer)),
        statementBlock(answer),
        answer.correctAnswer ? sheetLine('پاسخ صحیح: ', answer.correctAnswer) : null,
        // A note that belongs to this answer alone (an adjusted question) stays
        // with it; the note written for the whole sheet was already shown above.
        answer.feedback && answer.feedback !== sheetNote ? h('p', { class: 'muted', text: 'نظر معلم: ' + answer.feedback }) : null,
        studentExplanation(answer) ? sheetLine('توضیح: ', studentExplanation(answer)) : null
      ));
    });
  }

  function openAttempt(attemptId) {
    if (state.timer) clearInterval(state.timer);
    if (state.proctoringDetach) {
      state.proctoringDetach();
      state.proctoringDetach = null;
    }
    loadAttempt(attemptId);
  }

  async function loadAttempt(attemptId) {
    const host = app();
    setView(host, h('div', { class: 'boot-screen' }, h('p', { text: 'در حال بارگذاری آزمون…' })));
    try {
      const attempt = await state.client.get('/student/attempts/' + attemptId);
      if (attempt.expired) {
        setView(host, h('div', { class: 'auth-screen' }, h('div', { class: 'card' }, h('h2', { text: 'زمان آزمون به پایان رسیده است' }), h('p', { class: 'muted', text: 'پاسخ‌های ثبت‌شده تا پایان زمان، توسط سرور تصحیح شده‌اند.' }), D.button('بازگشت', { onclick: () => renderStudent() }))));
        return;
      }
      state.attempt = attempt;
      renderAttempt(attempt);
    } catch (error) {
      setView(host, h('div', { class: 'auth-screen' }, h('div', { class: 'card' }, errorBox(error.message), D.button('بازگشت', { onclick: () => renderStudent() }))));
    }
  }

  /**
   * Whether the sheet may open a question of a «no going back» exam.
   *
   * The rule is the server's own (`saveAnswer` in attempts.service.ts): a write
   * before the furthest question reached is refused only when that question
   * already carries a saved answer. A question the student left blank therefore
   * stays open for good — opening a later one can never lock it permanently
   * (docs/EXAM-CONTROLS.md, «قفل بازگشت») — while an answer the student already
   * gave cannot be rewritten. The window is one step ahead of the furthest
   * question: a question beyond it has not been reached yet.
   */
  function questionIsOpen(allowPreviousQuestion, furthest, answeredAtIndex, index) {
    // Only an explicit `false` locks: a snapshot saved before the control
    // existed carries no key, and the API reports the permissive default for it.
    if (allowPreviousQuestion !== false) return true;
    if (index < furthest) return answeredAtIndex !== true;
    return index >= furthest && index <= furthest + 1;
  }

  /**
   * The question a sheet opens on. A reload must not drop the student onto a
   * question the server would refuse to save, so a «no going back» attempt
   * resumes on the furthest question it reports.
   */
  function initialQuestionIndex(allowPreviousQuestion, furthest, total) {
    if (allowPreviousQuestion !== false) return 0;
    return Math.max(0, Math.min(furthest, Math.max(0, total - 1)));
  }

  /**
   * What a forward move does when the question on screen may still be saving.
   *
   * `unsaved` is true when the server holds no answer for the question, and
   * `savePending` when a save for it is still in flight — the state a click on
   * «بعدی» leaves behind, because the click blurs the field and that blur starts
   * the save. One click must save and advance, so a pending save is waited for;
   * only a question that really has no answer asks the student to confirm.
   */
  function forwardMoveDecision(unsaved, savePending) {
    if (!unsaved) return 'advance';
    return savePending ? 'wait' : 'confirm';
  }

  /**
   * The explanation a student's result may show.
   *
   * An extractor's own note about how it built the question (a conversion, where
   * the answer was taken from) is review material, never feedback. The API
   * already withholds it; this is the same rule at the surface, and it fails
   * closed when the shared CMQ module is not loaded.
   */
  function studentExplanation(answer) {
    if (!answer || !answer.explanation) return '';
    return CM.CMQ && typeof CM.CMQ.releaseableExplanation === 'function'
      ? CM.CMQ.releaseableExplanation(answer)
      : '';
  }

  /**
   * One line of the answer sheet the student reads.
   *
   * The sheet carries formulas like every other surface — a calculation, a
   * fraction, an answer written in LaTeX — so its text goes through the same
   * renderer the question does, instead of reaching the student with its `$`
   * delimiters and an order the bidi algorithm chose.
   */
  function sheetLine(label, value) {
    return D.mathText(label + String(value == null ? '' : value), { class: 'muted math-text' });
  }

  function renderAttempt(attempt) {
    const host = app();
    const timerLabel = h('span', { class: 'badge badge-orange', text: '—' });
    const questionHost = h('div');
    const answers = Object.assign({}, attempt.answers || {});
    const flags = new Set(attempt.flags || []);
    let remaining = attempt.remainingSeconds;
    // The controls this attempt was sat under, read from its own frozen
    // snapshot, and how far the student has already moved. The sheet renders
    // from them, so it never offers a question the server would refuse.
    const controls = attempt.controls || { allowPreviousQuestion: true, proctoring: false };
    let furthest = Number(attempt.furthestIndex) || 0;
    // The questions the server confirmed it holds a real answer for. A local
    // edit enters this set only after its save succeeded, so an optimistic value
    // — or one the server refused — never counts as a finished question.
    const answered = new Set(attempt.answeredIds || []);
    // The answer keys this attempt may show: the assignment's own option, on,
    // and only for questions the server already holds a real answer for. It is
    // built from the server's response and never from a local guess, so a
    // question the student has not answered has no key on screen.
    const revealed = new Map(
      Object.keys(attempt.revealedAnswers || {}).map((id) => [id, attempt.revealedAnswers[id]])
    );
    // Resuming a «no going back» exam opens the question the student last
    // reached; behind it the server would refuse the write anyway.
    let active = initialQuestionIndex(
      controls.allowPreviousQuestion,
      furthest,
      (attempt.exam.questions || []).length
    );
    // Which questions the sheet may open. The decision is the server's own rule,
    // kept in one testable place.
    function isAnswered(index) {
      const question = attempt.exam.questions[index];
      return Boolean(question) && answered.has(question.id);
    }
    function canOpen(index) {
      return questionIsOpen(controls.allowPreviousQuestion, furthest, isAnswered(index), index);
    }
    // The footer of the question on screen, rendered on its own so a save can
    // refresh the «بعدی» button without re-rendering the answer being read.
    const footerHost = h('div');
    // Where the answer key of the question on screen is shown. It is its own
    // host for the same reason: a save reveals the key without rebuilding the
    // field the student just used.
    let keyHost = null;
    function renderKey() {
      if (!keyHost) return;
      const question = attempt.exam.questions[active];
      const entry = question ? revealed.get(question.id) : null;
      keyHost.textContent = '';
      if (!entry) return;
      keyHost.appendChild(
        h(
          'div',
          { class: 'notice notice-info', role: 'status' },
          h('span', { text: 'پاسخ صحیح: ' + entry.text })
        )
      );
    }
    // A move the student asked for while the question on screen has no saved
    // answer. It waits for an explicit confirmation: opening a question, or an
    // optimistic local edit, is never treated as answering it.
    let pendingSkip = null;
    // A forward move that is waiting for the save its own click started.
    let moving = false;

    /** The question on screen has no answer the server stored. */
    function currentUnsaved() {
      return !isAnswered(active);
    }

    function goTo(index) {
      pendingSkip = null;
      active = index;
      renderQuestion();
      renderNav();
    }

    /**
     * A chip, «قبلی» or «بعدی». Moving forward past a question the server holds
     * no answer for asks first, so a blank question is left on purpose and never
     * by a stray click — and because the server keeps a blank question writable,
     * the student can still come back and answer it.
     *
     * A click on «بعدی» blurs the answer field first, and that blur starts the
     * save of what the student just typed. The move waits for that very save
     * instead of reading it as a blank question, so one click saves and
     * advances; a save the server refused keeps the student where they are.
     */
    function moveTo(index) {
      if (index === active || index < 0 || index >= attempt.exam.questions.length) return;
      if (index > active) {
        const questionId = attempt.exam.questions[active].id;
        const decision = forwardMoveDecision(currentUnsaved(), savePromises.has(questionId));
        if (decision === 'wait') {
          // One move at a time: a second click while this save is still in
          // flight must not queue a second navigation.
          if (moving) return;
          moving = true;
          savePromises
            .get(questionId)
            .then(() => {
              // A refused save stays put: the error is shown and the typed
              // answer is still in the field.
              if (saveFailed.has(questionId)) return;
              if (currentUnsaved()) {
                pendingSkip = index;
                renderFooter();
                return;
              }
              goTo(index);
            })
            .finally(() => {
              moving = false;
            });
          return;
        }
        if (decision === 'confirm') {
          pendingSkip = index;
          renderFooter();
          return;
        }
      }
      goTo(index);
    }
    // Countdown anchored to the server's own clock: a wrong device clock or a
    // throttled background tab cannot stretch the exam past its expiry.
    const serverOffset = attempt.serverNow ? Date.parse(attempt.serverNow) - Date.now() : 0;
    const deadline = attempt.expiresAt ? Date.parse(attempt.expiresAt) : null;

    function tick() {
      if (remaining == null || !deadline) {
        timerLabel.textContent = 'بدون محدودیت زمانی';
        return;
      }
      remaining = Math.max(0, Math.round((deadline - (Date.now() + serverOffset)) / 1000));
      const safe = remaining;
      const minutes = Math.floor(safe / 60);
      const seconds = safe % 60;
      timerLabel.textContent = 'زمان باقی‌مانده: ' + U.faNum(minutes) + ':' + U.faNum(String(seconds).padStart(2, '0'));
      if (safe <= 0) {
        clearInterval(state.timer);
        timerLabel.textContent = 'زمان به پایان رسید — در حال ارسال خودکار';
        submit(true);
      }
    }

    const navHost = h('div', { class: 'chip-row' });
    // Why a chip is locked: an answer the student already gave and left behind
    // cannot be rewritten, and a question beyond the next one has not been
    // reached yet. A question left blank is never locked.
    function lockReason(index) {
      return index < furthest
        ? 'پاسخ این سؤال ثبت شده و در این آزمون قابل تغییر نیست.'
        : 'پس از پاسخ دادن به سؤال فعلی باز می‌شود.';
    }
    function renderNav() {
      navHost.textContent = '';
      attempt.exam.questions.forEach((question, index) => {
        // The answered mark follows the answers the server confirmed, never the
        // value an unsaved local edit put in `answers`.
        const saved = answered.has(question.id);
        // A question the sheet may not open is disabled, not hidden: the student
        // still sees how far the exam goes. A real `disabled` button takes no
        // click and no tab stop, so a locked chip can never send the write the
        // server would answer with 409.
        const open = canOpen(index);
        navHost.appendChild(h('button', {
          type: 'button',
          disabled: !open,
          title: open ? null : lockReason(index),
          'aria-label': open ? null : 'سؤال ' + U.faNum(index + 1) + ' — قفل شده',
          class: 'chip chip-btn' + (index === active ? ' active' : '') + (saved ? ' answered' : '') + (flags.has(question.id) ? ' flagged' : ''),
          onclick: () => moveTo(index)
        }, h('span', { text: U.faNum(index + 1) })));
      });
    }

    // Saves still in flight. Submitting waits for them, so the last typed
    // answer cannot be graded as blank.
    const inflight = new Set();
    // The same saves by question. «بعدی» waits for the save its own click
    // started (the click blurs the field, which fires `change`), so one click
    // saves and advances instead of asking the student to confirm a skip.
    const savePromises = new Map();
    // Questions whose last save the server refused: the student stays on the
    // question, with the typed answer still in the field.
    const saveFailed = new Set();
    async function save(questionId, value) {
      // The local answer is updated first: a second gesture (the next checkbox
      // or the next matching row) must build on what the student just chose,
      // not on the state captured when the question was rendered. It stays local
      // until the server confirms it — the answered mark and the next question
      // follow the confirmation, never this value.
      answers[questionId] = value;
      renderNav();
      saveFailed.delete(questionId);
      const request = state.client
        .put('/student/attempts/' + attempt.id + '/answers/' + questionId, { answer: value })
        .then((result) => {
          // The server owns both the stored answer and the progress counter, so
          // the sheet takes from its response what it kept (`value`), whether
          // that counts as an answer (`answered`) and how far the student moved.
          if (result && Object.prototype.hasOwnProperty.call(result, 'value')) {
            if (result.value === null || result.value === undefined) delete answers[questionId];
            else answers[questionId] = result.value;
          }
          if (result && result.answered === true) answered.add(questionId);
          else answered.delete(questionId);
          // The key of this one question arrives only when the teacher turned
          // the option on and the server stored an answer; an empty save, a
          // refused write or an assignment without the option clears it.
          if (result && result.correctAnswer) revealed.set(questionId, result.correctAnswer);
          else if (result && result.answered !== true) revealed.delete(questionId);
          const reported = Number(result && result.furthestIndex);
          if (Number.isFinite(reported) && reported > furthest) furthest = reported;
          renderNav();
          // The question on screen is untouched, only its footer follows the
          // progress the server just reported and the key it may now show.
          renderFooter();
          renderKey();
        })
        .catch((error) => {
          // The answer is not stored: the move waits for nothing and the sheet
          // keeps the student on this question with what they typed.
          saveFailed.add(questionId);
          if (error && error.status === 409) {
            // The sheet was working from a stale picture (another tab moved past
            // this question, or the answer was already stored). The value is not
            // dropped silently: the student is told and the sheet re-reads what
            // the server actually holds.
            resync(error);
            return;
          }
          D.toast(error.message, 'error');
        })
        .finally(() => {
          inflight.delete(request);
          if (savePromises.get(questionId) === request) savePromises.delete(questionId);
        });
      inflight.add(request);
      savePromises.set(questionId, request);
      return request;
    }

    // One reload at a time: a burst of refused saves must not queue several
    // copies of the same sheet.
    let resyncing = null;
    function resync(error) {
      if (!resyncing) {
        resyncing = state.client
          .get('/student/attempts/' + attempt.id)
          .then((fresh) => {
            if (!fresh || fresh.expired) {
              D.toast('زمان آزمون به پایان رسیده است.', 'error');
              renderStudent();
              return;
            }
            Object.keys(answers).forEach((key) => delete answers[key]);
            Object.assign(answers, fresh.answers || {});
            answered.clear();
            (fresh.answeredIds || []).forEach((id) => answered.add(id));
            revealed.clear();
            Object.keys(fresh.revealedAnswers || {}).forEach((id) => revealed.set(id, fresh.revealedAnswers[id]));
            flags.clear();
            (fresh.flags || []).forEach((id) => flags.add(id));
            furthest = Number(fresh.furthestIndex) || 0;
            pendingSkip = null;
            renderNav();
            renderQuestion();
          })
          .catch(() => {})
          .finally(() => {
            resyncing = null;
          });
      }
      return resyncing.then(() => {
        D.toast(error.message + ' وضعیت آزمون از سرور به‌روزرسانی شد.', 'error');
      });
    }

    function renderQuestion() {
      const question = attempt.exam.questions[active];
      // An exam published without questions must not crash the sheet; the
      // student can still deliver it (the server grades it as it is).
      if (!question) {
        setView(questionHost, h('div', { class: 'card' }, D.emptyState('این آزمون سؤالی ندارد؛ می‌توانید پاسخ‌ها را ارسال کنید.')));
        return;
      }
      const current = answers[question.id];
      const body = h('div', { class: 'card' });
      body.appendChild(h('div', { class: 'card-head' },
        h('h3', { text: 'سؤال ' + U.faNum(active + 1) + ' از ' + U.faNum(attempt.exam.questions.length) }),
        h('div', { class: 'inline' }, D.badge(U.faNum(question.points) + ' نمره', 'violet'),
          D.button(flags.has(question.id) ? 'حذف علامت' : 'علامت‌گذاری', {
            variant: 'ghost',
            small: true,
            onclick: withBusy(null, async () => {
              const next = !flags.has(question.id);
              await state.client.post('/student/attempts/' + attempt.id + '/flag', { questionId: question.id, flagged: next });
              if (next) flags.add(question.id); else flags.delete(question.id);
              renderQuestion();
              renderNav();
            })
          }))
      ));
      // A question whose answer the server already holds, and that is behind the
      // furthest one, can no longer be rewritten: saying so on the card beats a
      // refusal the student only discovers when the next edit is refused.
      if (!canOpen(active)) {
        body.appendChild(h('div', { class: 'notice notice-warn', role: 'alert' }, h('span', { text: lockReason(active) })));
      }
      body.appendChild(D.mathText(question.text, { class: 'question-text math-text' }));
      // `formulas()` answers null when the question has none, so append through
      // the null-safe helper: a plain appendChild(null) failed the whole sheet.
      D.append(body, D.formulas(question));
      const questionAssets = D.assetGallery(question.assets, { alt: 'تصویر سؤال' });
      if (questionAssets) body.appendChild(questionAssets);

      // A grouped true/false question is answered statement by statement: each
      // statement keeps its own درست/نادرست choice, and the saved answer maps
      // every statement id to the boolean the student chose.
      const statements = question.type === 'tf' && Array.isArray(question.statements) ? question.statements : [];
      if (statements.length) {
        const saved = answers[question.id];
        const savedMap = saved && typeof saved === 'object' && !Array.isArray(saved)
          ? (saved.statements && typeof saved.statements === 'object' && !Array.isArray(saved.statements) ? saved.statements : saved)
          : {};
        statements.forEach((statement) => {
          const row = h('div', { class: 'field-row' },
            h('span', { text: statement.text }),
            h('div', { class: 'inline' }, [true, false].map((value) => {
              const input = h('input', {
                type: 'radio',
                name: 'q-' + question.id + '-' + statement.id,
                checked: savedMap[statement.id] === value,
                onchange: () => {
                  const live = answers[question.id];
                  const currentMap = live && typeof live === 'object' && !Array.isArray(live)
                    ? (live.statements && typeof live.statements === 'object' && !Array.isArray(live.statements) ? live.statements : live)
                    : {};
                  const next = Object.assign({}, currentMap);
                  next[statement.id] = value;
                  save(question.id, { statements: next });
                }
              });
              return h('label', { class: 'check' }, input, h('span', { text: value ? 'درست' : 'نادرست' }));
            }))
          );
          body.appendChild(row);
        });
      } else if (question.type === 'mcq' || question.type === 'tf') {
        const options = question.type === 'tf' ? ['درست', 'نادرست'] : question.options;
        options.forEach((option, index) => {
          const value = question.type === 'tf' ? index === 0 : index;
          const input = h('input', { type: 'radio', name: 'q-' + question.id, checked: current === value, onchange: () => save(question.id, value) });
          // Numbers start at ۱ for the student too, so the question text's
          // «گزینه ۲» always means the second option on screen.
          const label = question.type === 'tf' ? option : U.faNum(index + 1) + '. ' + option;
          body.appendChild(h('label', { class: 'check' }, input, h('span', { text: label })));
        });
      } else if (question.type === 'multi') {
        const selected = Array.isArray(current) ? current.slice() : [];
        (question.options || []).forEach((option, index) => {
          const input = h('input', {
            type: 'checkbox',
            checked: selected.indexOf(index) >= 0,
            onchange: (event) => {
              // Read the live selection: toggling two boxes in a row must keep
              // both choices, never drop the first one.
              const live = Array.isArray(answers[question.id]) ? answers[question.id].slice() : [];
              const next = live.filter((value) => value !== index);
              if (event.target.checked) next.push(index);
              save(question.id, next.sort((a, b) => a - b));
            }
          });
          body.appendChild(
            h('label', { class: 'check' }, input, h('span', { text: U.faNum(index + 1) + '. ' + option }))
          );
        });
      } else if (question.type === 'matching') {
        // q.shuffleRight is honoured at render time; the snapshot stays frozen.
        const rightOptions = matchingRightOptions(attempt.id, question);
        (question.pairs || []).forEach((pair) => {
          const selected = answers[question.id] && typeof answers[question.id] === 'object' ? answers[question.id][pair.id] || '' : '';
          const options = [{ value: '', label: '— انتخاب کنید —' }].concat(
            rightOptions.map((option) => ({ value: option.id, label: option.text }))
          );
          // D.select takes the selected value as its second argument; the
          // saved answer must stay selected after the question re-renders.
          const select = D.select(options, selected);
          select.addEventListener('change', () => {
            const live = answers[question.id] && typeof answers[question.id] === 'object' ? Object.assign({}, answers[question.id]) : {};
            if (select.value) live[pair.id] = select.value;
            else delete live[pair.id];
            save(question.id, live);
          });
          body.appendChild(h('div', { class: 'field-row' }, h('span', { text: pair.left }), select));
        });
      } else if (question.type === 'essay') {
        const textarea = D.textarea({ rows: 6, placeholder: 'پاسخ تشریحی…' });
        textarea.value = typeof current === 'string' ? current : '';
        textarea.addEventListener('change', () => save(question.id, textarea.value));
        body.appendChild(textarea);
      } else {
        const input = D.input({ placeholder: 'پاسخ…', value: typeof current === 'string' ? current : '' });
        input.addEventListener('change', () => save(question.id, input.value));
        body.appendChild(input);
      }

      // The key of this question, when the assignment allows it and the server
      // already holds the student's answer. A blank question shows nothing.
      keyHost = h('div');
      body.appendChild(keyHost);
      renderKey();

      setView(questionHost, [body, footerHost]);
      renderFooter();
    }

    /**
     * The confirmation a forward move needs while the question on screen has no
     * saved answer. It is inline rather than a browser dialog: the student sees
     * which question they are about to leave blank, and because the server keeps
     * a blank question writable, they can still come back and answer it.
     */
    function skipNotice() {
      const target = pendingSkip;
      return h('div', { class: 'notice notice-warn', role: 'alert' },
        h('span', { text: 'پاسخ سؤال ' + U.faNum(active + 1) + ' هنوز ثبت نشده است؛ می‌توانید بعداً به آن بازگردید و پاسخ دهید.' }),
        h('div', { class: 'inline' },
          D.button('بمانم و پاسخ دهم', {
            variant: 'ghost',
            small: true,
            onclick: () => { pendingSkip = null; renderFooter(); }
          }),
          D.button('رد کردن و رفتن به سؤال ' + U.faNum(target + 1), {
            variant: 'secondary',
            small: true,
            onclick: () => goTo(target)
          })
        )
      );
    }

    /** «قبلی», «بعدی» and the skip confirmation of the question on screen. */
    function renderFooter() {
      const total = attempt.exam.questions.length;
      if (!total) {
        footerHost.textContent = '';
        return;
      }
      // Answering the question the notice is about removes its reason to exist.
      if (pendingSkip != null && isAnswered(active)) pendingSkip = null;
      // «قبلی» is absent, not merely disabled, when the exam forbids going back:
      // there is no gesture left that would reach an earlier question.
      const next = D.button('بعدی', {
        variant: 'secondary',
        disabled: active >= total - 1 || !canOpen(active + 1),
        title: currentUnsaved() ? 'پاسخ این سؤال هنوز ثبت نشده است.' : null,
        onclick: () => moveTo(active + 1)
      });
      setView(footerHost, [
        pendingSkip == null ? null : skipNotice(),
        h('div', { class: 'btn-row' },
          controls.allowPreviousQuestion
            ? D.button('قبلی', { variant: 'ghost', disabled: active === 0, onclick: () => moveTo(active - 1) })
            : null,
          next
        )
      ]);
    }

    let submitting = false;
    async function submit(auto) {
      // One submission per sheet: a double click or the timer firing during a
      // manual submit must not send the sheet twice.
      if (submitting) return;
      if (!auto && !root.confirm('پاسخ‌های خود را نهایی می‌کنید؟ پس از ارسال امکان ویرایش نیست.')) return;
      submitting = true;
      try {
        // Pressing the button blurs the last field, which starts its save.
        // Wait for every pending save before finalizing the sheet.
        await Promise.all(Array.from(inflight));
        const result = await state.client.post('/student/attempts/' + attempt.id + '/submit');
        if (state.timer) clearInterval(state.timer);
        // The sheet is over: nothing it reported from now on belongs to it.
        if (state.proctoringDetach) {
          state.proctoringDetach();
          state.proctoringDetach = null;
        }
        D.toast(result.expired ? 'زمان آزمون پایان یافت و پاسخ‌ها ارسال شد.' : 'پاسخ‌های شما ثبت شد.', 'success');
        renderStudent();
      } catch (error) {
        submitting = false;
        D.toast(error.message, 'error');
      }
    }

    setView(host, [
      // The runner's own header: on a phone the wordmark and the long title are
      // dropped in favour of the title alone, so the timer and the submit action
      // never overlap it (`.exam-topbar` in app.css).
      h('header', { class: 'topbar exam-topbar' },
        h('div', { class: 'brand' }, D.logo('brand-logo', 40), h('div', null, h('strong', { text: attempt.exam.title }), h('div', { class: 'muted small', text: 'زمان سرور ملاک است' }))),
        h('div', { class: 'inline' }, timerLabel, D.button('ارسال نهایی', { onclick: () => submit(false) }))
      ),
      h(
        'div',
        { class: 'page' },
        // The rule is stated before the student starts answering, not discovered
        // when the «قبلی» button is missing.
        controls.allowPreviousQuestion
          ? null
          : infoBox('در این آزمون بازگشت به سؤال‌های قبلی مجاز نیست؛ هر سؤال را پیش از رفتن به سؤال بعد پاسخ دهید.'),
        navHost,
        questionHost
      )
    ]);
    renderNav();
    renderQuestion();
    tick();
    state.timer = setInterval(tick, 1000);

    // Proctoring: the browser reports what happened on the page and the server
    // decides whether it is recorded. Only a proctored attempt listens, and the
    // listeners are removed when the sheet closes or is submitted.
    if (controls.proctoring) {
      const lastReport = {};
      const report = (type) => {
        // A quick alt-tab produces a burst of blur/focus pairs, and holding copy
        // can fire more than once; one event every few seconds is enough to tell
        // the teacher what happened.
        const now = Date.now();
        if (lastReport[type] && now - lastReport[type] < 3000) return;
        lastReport[type] = now;
        state.client.post('/student/attempts/' + attempt.id + '/proctoring', { type }).catch(() => {});
      };
      const onBlur = () => report('focus_lost');
      const onCopy = () => report('clipboard');
      root.addEventListener('blur', onBlur);
      root.document.addEventListener('copy', onCopy);
      state.proctoringDetach = () => {
        root.removeEventListener('blur', onBlur);
        root.document.removeEventListener('copy', onCopy);
      };
    }
  }

  // Shared context for the teacher module: one client, one workspace, one
  // set of render helpers. The server module owns the state; the view modules
  // never create their own client or workspace selection.
  CM.serverCtx = {
    state: state,
    app: app,
    setView: setView,
    errorBox: errorBox,
    infoBox: infoBox,
    label: label,
    withBusy: withBusy,
    shellHeader: shellHeader,
    pageHead: pageHead,
    logout: logout,
    renderTeacher: renderTeacher,
    enterSession: enterSession,
    renderAuth: renderAuth
  };
  CM.server = {
    start: start,
    state: state,
    matchingRightOptions: matchingRightOptions,
    // The «no going back» sheet rules, exported so the unit tests pin them to
    // the server's own contract instead of reading the source.
    questionIsOpen: questionIsOpen,
    initialQuestionIndex: initialQuestionIndex,
    // The one-click «بعدی» rule, exported for the same reason.
    forwardMoveDecision: forwardMoveDecision
  };
})(typeof window !== 'undefined' ? window : globalThis);
