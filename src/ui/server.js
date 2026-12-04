/*
 * Server mode: real authentication and server-backed exam workflows.
 *
 * This screen is deliberately separate from the local demonstration workspace.
 * It never falls back to local auth silently: if the API is unreachable the
 * user sees an explicit connection message, and the local demo is an opt-in
 * button that says it is a demonstration.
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
    workspace: null,
    workspaceId: null,
    view: 'overview',
    data: {},
    busy: false,
    attempt: null,
    timer: null,
    onDemo: null
  };

  function app() {
    return root.document.getElementById('app');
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

  function shellHeader(title, subtitle) {
    return h(
      'header',
      { class: 'topbar' },
      h(
        'div',
        { class: 'brand' },
        h('div', { class: 'brand-mark', text: 'آ' }),
        h('div', null, h('strong', { text: title }), subtitle ? h('div', { class: 'muted small', text: subtitle }) : null)
      ),
      h(
        'div',
        { class: 'inline' },
        h('span', { class: 'badge badge-green', text: 'متصل به سرور' }),
        D.button('خروج', {
          variant: 'ghost',
          small: true,
          onclick: withBusy(null, async () => {
            await state.client.post('/auth/logout');
            state.session = null;
            state.workspace = null;
            state.workspaceId = null;
            state.data = {};
            renderAuth();
          })
        })
      )
    );
  }

  // ------------------------------------------------------------------ boot

  async function start(options) {
    state.onDemo = options && options.onDemo;
    state.client = CM.api.createClient();
    state.client.on((event) => {
      if (event.type === 'unauthorized' && state.session) {
        state.session = null;
        D.toast('نشست شما منقضی شد. دوباره وارد شوید.', 'error');
        renderAuth();
      }
    });
    renderChecking();
    const healthy = await state.client.health();
    state.health = healthy;
    if (!healthy) return renderOffline();
    try {
      const me = await state.client.get('/auth/me');
      return enterSession(me);
    } catch (error) {
      return renderAuth();
    }
  }

  function renderChecking() {
    setView(
      app(),
      h(
        'div',
        { class: 'boot-screen', role: 'status' },
        h('div', { class: 'brand-mark', text: 'آ' }),
        h('p', { text: 'در حال اتصال به سرور مرکز آزمون…' })
      )
    );
  }

  function renderOffline() {
    state.mode = 'offline';
    setView(
      app(),
      h(
        'div',
        { class: 'auth-screen' },
        h(
          'div',
          { class: 'card auth-card' },
          h('div', { class: 'card-head' }, h('h2', { text: 'سرور در دسترس نیست' })),
          h(
            'p',
            { class: 'muted' },
            h('span', {
              text:
                'اتصال به API برقرار نشد. آدرس سرور را در تنظیمات (CMEC_API_BASE) بررسی کنید و مطمئن شوید سرویس API و پایگاه داده اجرا شده‌اند.'
            })
          ),
          infoBox('این پیام یعنی برنامه در حالت سرور اجرا نشده است؛ ورود امن بدون سرور ممکن نیست.'),
          h(
            'div',
            { class: 'btn-row' },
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
            D.button('ورود به نسخه نمایشی محلی', {
              variant: 'ghost',
              onclick: () => confirmDemo()
            })
          ),
          h('p', { class: 'muted small', text: 'نسخه نمایشی محلی داده‌ها را فقط در همین مرورگر ذخیره می‌کند و احراز هویت واقعی ندارد.' })
        )
      )
    );
  }

  function confirmDemo() {
    const modal = D.modal({ title: 'حالت نمایشی محلی', size: 'sm' });
    modal.body.appendChild(
      h('p', {
        text:
          'در حالت نمایشی، داده‌ها فقط در همین مرورگر می‌مانند و هیچ رمز یا نشست واقعی وجود ندارد. برای استفاده چندکاربره و امن، سرور را متصل کنید.'
      })
    );
    modal.footer.appendChild(
      D.button('فهمیدم؛ ورود نمایشی', {
        variant: 'secondary',
        onclick: () => {
          modal.close();
          if (state.onDemo) state.onDemo();
        }
      })
    );
  }

  // ------------------------------------------------------------------ auth

  function renderAuth(tab) {
    state.mode = 'auth';
    state.session = null;
    const active = tab || 'teacher-login';
    const errorHost = h('div');
    const panel = h('div');

    function show(name) {
      renderAuth(name);
    }

    function submit(button, fn) {
      return withBusy(button, async () => {
        errorHost.textContent = '';
        try {
          await fn();
        } catch (error) {
          errorHost.appendChild(errorBox(error.message));
          throw error;
        }
      });
    }

    if (active === 'teacher-login' || active === 'teacher-register') {
      const isRegister = active === 'teacher-register';
      const name = D.input({ placeholder: 'نام و نام خانوادگی' });
      const email = D.input({ type: 'email', placeholder: 'you@example.com', autocomplete: 'username' });
      const password = D.input({ type: 'password', placeholder: 'حداقل ۸ نویسه', autocomplete: isRegister ? 'new-password' : 'current-password' });
      const workspaceName = D.input({ placeholder: 'نام آموزشگاه یا فضای کاری' });
      const button = D.button(isRegister ? 'ساخت حساب معلم' : 'ورود معلم', { type: 'submit' });
      const form = h(
        'form',
        {
          class: 'form-grid',
          onsubmit: submit(button, async () => {
            const result = isRegister
              ? await state.client.post('/auth/teacher/register', {
                  name: name.value.trim(),
                  email: email.value.trim(),
                  password: password.value,
                  workspaceName: workspaceName.value.trim() || name.value.trim()
                })
              : await state.client.post('/auth/teacher/login', { email: email.value.trim(), password: password.value });
            state.workspace = result.workspace || null;
            state.workspaceId = result.workspace ? result.workspace.id : null;
            enterSession(await state.client.get('/auth/me'));
          })
        },
        isRegister ? label('نام معلم', name) : null,
        label('ایمیل', email),
        label('گذرواژه', password),
        isRegister ? label('نام فضای کاری', workspaceName) : null,
        errorHost,
        h('div', { class: 'btn-row' }, button)
      );
      panel.appendChild(form);
    } else {
      const workspace = D.input({ placeholder: 'نشانی فضای کاری (مثلاً my-school)', autocomplete: 'username' });
      const code = D.input({ placeholder: 'کد دانش‌آموزی', autocomplete: 'username' });
      const pin = D.input({ type: 'password', placeholder: 'رمز ورود صادرشده توسط معلم', autocomplete: 'current-password' });
      const button = D.button('ورود دانش‌آموز', { type: 'submit' });
      panel.appendChild(
        h(
          'form',
          {
            class: 'form-grid',
            onsubmit: submit(button, async () => {
              await state.client.post('/auth/student/login', {
                workspace: workspace.value.trim(),
                code: code.value.trim(),
                pin: pin.value
              });
              enterSession(await state.client.get('/auth/me'));
            })
          },
          label('فضای کاری', workspace),
          label('کد دانش‌آموزی', code),
          label('رمز ورود', pin),
          errorHost,
          h('div', { class: 'btn-row' }, button)
        )
      );
    }

    setView(
      app(),
      h(
        'div',
        { class: 'auth-screen' },
        h(
          'div',
          { class: 'card auth-card' },
          h(
            'div',
            { class: 'card-head' },
            h('h1', { text: 'مرکز آزمون ClassManager' }),
            h('p', { class: 'muted', text: 'نسخه ۱.۵.۰ — ورود امن با سرور' })
          ),
          h(
            'div',
            { class: 'tabs', role: 'tablist' },
            h('button', { class: 'tab' + (active === 'teacher-login' ? ' active' : ''), type: 'button', onclick: () => show('teacher-login') }, h('span', { text: 'ورود معلم' })),
            h('button', { class: 'tab' + (active === 'teacher-register' ? ' active' : ''), type: 'button', onclick: () => show('teacher-register') }, h('span', { text: 'ثبت‌نام معلم' })),
            h('button', { class: 'tab' + (active === 'student-login' ? ' active' : ''), type: 'button', onclick: () => show('student-login') }, h('span', { text: 'ورود دانش‌آموز' }))
          ),
          panel,
          h(
            'p',
            { class: 'muted small' },
            'رمزها فقط روی سرور و به‌صورت هش‌شده نگهداری می‌شوند. ',
            h('a', { href: '#', text: 'نسخه نمایشی محلی', onclick: (event) => { event.preventDefault(); confirmDemo(); } })
          )
        )
      )
    );
  }

  async function enterSession(me) {
    state.session = me;
    if (me && me.csrfToken && state.client.setCsrf) state.client.setCsrf(me.csrfToken);
    if (me.kind === 'student') {
      state.mode = 'student';
      return renderStudent();
    }
    state.mode = 'teacher';
    const workspaces = await state.client.get('/workspaces');
    state.workspace = workspaces[0] || null;
    state.workspaceId = state.workspace ? state.workspace.id : null;
    if (!state.workspaceId) {
      setView(app(), h('div', { class: 'auth-screen' }, h('div', { class: 'card' }, h('p', { text: 'هیچ فضای کاری برای این حساب پیدا نشد.' }))));
      return;
    }
    return renderTeacher('overview');
  }

  // --------------------------------------------------------------- teacher

  const TEACHER_VIEWS = [
    ['overview', 'نمای کلی'],
    ['classes', 'کلاس‌ها'],
    ['students', 'دانش‌آموزان'],
    ['questions', 'بانک سؤال'],
    ['exams', 'آزمون‌ها'],
    ['assignments', 'تخصیص‌ها'],
    ['grading', 'تصحیح و نتایج']
  ];

  async function renderTeacher(view) {
    state.view = view;
    const host = app();
    const body = h('div', { class: 'page' });
    setView(host, [shellHeader('مرکز آزمون', state.workspace.name + ' — ' + state.workspace.slug), h('div', { class: 'app-shell' }, nav(), body)]);
    body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری…' }));
    try {
      await renderTeacherBody(body, view);
    } catch (error) {
      setView(body, errorBox(error.message));
    }
  }

  function nav() {
    const bar = h('nav', { class: 'side-nav', 'aria-label': 'بخش‌های مدیریت' });
    TEACHER_VIEWS.forEach(([id, title]) => {
      bar.appendChild(
        h('button', {
          type: 'button',
          class: 'nav-item' + (state.view === id ? ' active' : ''),
          onclick: () => renderTeacher(id)
        }, h('span', { text: title }))
      );
    });
    return bar;
  }

  async function renderTeacherBody(body, view) {
    if (view === 'overview') return renderOverview(body);
    if (view === 'classes') return renderClasses(body);
    if (view === 'students') return renderStudents(body);
    if (view === 'questions') return renderQuestions(body);
    if (view === 'exams') return renderExams(body);
    if (view === 'assignments') return renderAssignments(body);
    if (view === 'grading') return renderGrading(body);
  }

  function pageHead(title, description, actions) {
    return h('div', { class: 'page-head' }, h('div', null, h('h2', { text: title }), description ? h('p', { class: 'muted', text: description }) : null), actions ? h('div', { class: 'inline' }, actions) : null);
  }

  async function renderOverview(body) {
    const [overview, exams] = await Promise.all([
      state.client.get('/workspaces/' + state.workspaceId + '/overview'),
      state.client.get('/workspaces/' + state.workspaceId + '/exams')
    ]);
    const stats = [
      ['کلاس‌ها', overview.classes],
      ['دانش‌آموزان', overview.students],
      ['سؤال‌ها', overview.questions],
      ['آزمون‌ها', overview.exams],
      ['تخصیص‌ها', overview.assignments],
      ['شرکت‌ها', overview.attempts]
    ];
    setView(body, [
      pageHead('نمای کلی', 'وضعیت فضای کاری از پایگاه داده سرور'),
      h('div', { class: 'stat-grid' }, stats.map(([title, value]) => D.statCard(title, U.faNum(value)))),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'آزمون‌های اخیر' })),
        exams.length
          ? D.dataTable({
              columns: [
                { title: 'عنوان', render: (row) => row.title },
                { title: 'وضعیت', render: (row) => D.badge(row.status === 'published' ? 'منتشرشده' : row.status === 'draft' ? 'پیش‌نویس' : 'بایگانی', row.status === 'published' ? 'green' : 'gray') },
                { title: 'شرکت‌کننده', render: (row) => U.faNum(row.attemptCount) },
                { title: 'مدت', render: (row) => U.faNum(row.durationMinutes) + ' دقیقه' }
              ],
              rows: exams.slice(0, 5)
            })
          : D.emptyState('هنوز آزمونی ساخته نشده است.')
      )
    ]);
  }

  async function renderClasses(body) {
    const classes = await state.client.get('/workspaces/' + state.workspaceId + '/classes');
    const name = D.input({ placeholder: 'نام کلاس' });
    const subject = D.input({ placeholder: 'درس (اختیاری)' });
    const button = D.button('افزودن کلاس', { type: 'submit' });
    setView(body, [
      pageHead('کلاس‌ها', 'کلاس‌ها بخشی از همین فضای کاری هستند'),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'کلاس جدید' })),
        h('form', { class: 'form-grid', onsubmit: withBusy(button, async () => {
          if (!name.value.trim()) throw new Error('نام کلاس را وارد کنید.');
          await state.client.post('/workspaces/' + state.workspaceId + '/classes', { name: name.value.trim(), subject: subject.value.trim() });
          D.toast('کلاس ساخته شد.', 'success');
          renderTeacher('classes');
        }) }, label('نام کلاس', name), label('درس', subject), h('div', { class: 'btn-row' }, button))
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست کلاس‌ها' })),
        classes.length ? D.dataTable({
          columns: [
            { title: 'نام', render: (row) => row.name },
            { title: 'درس', render: (row) => row.subject || '—' },
            { title: 'وضعیت', render: (row) => D.badge(row.status === 'active' ? 'فعال' : 'بایگانی', row.status === 'active' ? 'green' : 'gray') }
          ],
          rows: classes
        }) : D.emptyState('کلاسی ثبت نشده است.')
      )
    ]);
  }

  async function renderStudents(body) {
    const [classes, students] = await Promise.all([
      state.client.get('/workspaces/' + state.workspaceId + '/classes'),
      state.client.get('/workspaces/' + state.workspaceId + '/students')
    ]);
    const name = D.input({ placeholder: 'نام دانش‌آموز' });
    const classSelect = D.select(classes.map((row) => ({ value: row.id, label: row.name })), {});
    const button = D.button('افزودن دانش‌آموز', { type: 'submit' });
    const pinHost = h('div');
    setView(body, [
      pageHead('دانش‌آموزان', 'کد دانش‌آموزی و رمز ورود توسط سرور صادر می‌شود'),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'دانش‌آموز جدید' })),
        h('form', { class: 'form-grid', onsubmit: withBusy(button, async () => {
          if (!name.value.trim()) throw new Error('نام دانش‌آموز را وارد کنید.');
          const created = await state.client.post('/workspaces/' + state.workspaceId + '/students', { fullName: name.value.trim(), classId: classSelect.value || undefined });
          const modal = D.modal({ title: 'ورود دانش‌آموز ساخته شد', size: 'sm' });
          modal.body.appendChild(infoBox('کد دانش‌آموزی: ' + created.code + ' — رمز ورود: ' + created.pin));
          modal.body.appendChild(h('p', { class: 'muted', text: 'این رمز فقط همین یک بار نمایش داده می‌شود؛ در صورت فراموشی از دکمه بازنشانی رمز استفاده کنید.' }));
          name.value = '';
          renderTeacher('students');
        }) }, label('نام دانش‌آموز', name), label('کلاس', classSelect), h('div', { class: 'btn-row' }, button))
      ),
      pinHost,
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست دانش‌آموزان' })),
        students.length ? D.dataTable({
          columns: [
            { title: 'نام', render: (row) => row.fullName },
            { title: 'کد', render: (row) => row.code },
            { title: 'کلاس', render: (row) => (classes.find((c) => c.id === row.classId) || {}).name || '—' },
            { title: 'وضعیت', render: (row) => D.badge(row.status === 'active' ? 'فعال' : 'غیرفعال', row.status === 'active' ? 'green' : 'gray') },
            {
              title: 'رمز',
              render: (row) => D.button('بازنشانی رمز', {
                variant: 'ghost',
                small: true,
                onclick: withBusy(null, async () => {
                  const result = await state.client.post('/students/' + row.id + '/credentials/reset');
                  const modal = D.modal({ title: 'رمز جدید', size: 'sm' });
                  modal.body.appendChild(infoBox('رمز جدید ' + row.fullName + ': ' + result.pin));
                })
              })
            }
          ],
          rows: students
        }) : D.emptyState('دانش‌آموزی ثبت نشده است.')
      )
    ]);
  }

  async function renderQuestions(body) {
    const questions = await state.client.get('/workspaces/' + state.workspaceId + '/questions');
    const type = D.select(
      [
        ['mcq', 'تک‌گزینه‌ای'],
        ['multi', 'چندگزینه‌ای'],
        ['tf', 'درست/نادرست'],
        ['short', 'پاسخ کوتاه'],
        ['fill', 'جای خالی'],
        ['numeric', 'عددی'],
        ['essay', 'تشریحی'],
        ['matching', 'تطبیق']
      ].map(([value, text]) => ({ value, label: text })),
      {}
    );
    const text = D.textarea({ placeholder: 'متن سؤال' });
    const options = D.textarea({ placeholder: 'گزینه‌ها (هر خط یک گزینه)' });
    const correct = D.input({ placeholder: 'شماره گزینه صحیح (از صفر) یا پاسخ‌ها با کاما' });
    const points = D.input({ type: 'number', value: '1', min: '0', step: '0.25' });
    const button = D.button('ذخیره در بانک سؤال', { type: 'submit' });

    setView(body, [
      pageHead('بانک سؤال', 'سؤال‌ها در پایگاه داده ذخیره می‌شوند و کلید پاسخ فقط سمت سرور می‌ماند'),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'سؤال جدید' })),
        h('form', { class: 'form-grid', onsubmit: withBusy(button, async () => {
          const payload = buildQuestionPayload(type.value, text.value, options.value, correct.value);
          if (!payload.text) throw new Error('متن سؤال الزامی است.');
          await state.client.post('/workspaces/' + state.workspaceId + '/questions', payload);
          D.toast('سؤال ذخیره شد.', 'success');
          renderTeacher('questions');
        }) },
          label('نوع سؤال', type),
          label('متن سؤال', text),
          label('گزینه‌ها / جفت‌ها', options),
          label('پاسخ صحیح', correct),
          label('بارم پیشنهادی', points),
          h('div', { class: 'btn-row' }, button),
          infoBox('برای تطبیق، هر خط را به شکل «چپ = راست» بنویسید. برای چندگزینه‌ای، شماره‌ها را با کاما جدا کنید.')
        )
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'سؤال‌های ذخیره‌شده' }), D.badge(U.faNum(questions.length) + ' سؤال', 'violet')),
        questions.length ? D.dataTable({
          columns: [
            { title: 'متن', render: (row) => String(row.text || '').slice(0, 80) },
            { title: 'نوع', render: (row) => questionTypeLabel(row.type) },
            { title: 'موضوع', render: (row) => row.subject || '—' }
          ],
          rows: questions
        }) : D.emptyState('بانک سؤال خالی است.')
      )
    ]);
  }

  function questionTypeLabel(type) {
    return { mcq: 'تک‌گزینه‌ای', multi: 'چندگزینه‌ای', tf: 'درست/نادرست', essay: 'تشریحی', fill: 'جای خالی', matching: 'تطبیق', numeric: 'عددی', short: 'کوتاه' }[type] || type;
  }

  function buildQuestionPayload(type, text, optionsText, correctText) {
    const payload = { type: type, text: String(text || '').trim() };
    const lines = String(optionsText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (type === 'mcq' || type === 'multi') {
      payload.options = lines;
      if (type === 'mcq') payload.correct = Number(correctText) || 0;
      else payload.correctIndexes = String(correctText || '').split(/[,،]/).map((part) => Number(part.trim())).filter((n) => Number.isInteger(n) && n >= 0);
    } else if (type === 'tf') {
      payload.correct = String(correctText).trim() === 'درست' || String(correctText).trim().toLowerCase() === 'true';
    } else if (type === 'short' || type === 'fill') {
      payload.acceptedAnswers = String(correctText || '').split(/[,،|]/).map((part) => part.trim()).filter(Boolean);
    } else if (type === 'numeric') {
      payload.numericAnswer = Number(correctText);
      payload.tolerance = 0;
    } else if (type === 'matching') {
      payload.pairs = lines.map((line, index) => {
        const parts = line.split('=');
        return { id: 'p' + (index + 1), left: (parts[0] || '').trim(), right: (parts[1] || '').trim() };
      }).filter((pair) => pair.left && pair.right);
    }
    return payload;
  }

  async function renderExams(body) {
    const [exams, questions] = await Promise.all([
      state.client.get('/workspaces/' + state.workspaceId + '/exams'),
      state.client.get('/workspaces/' + state.workspaceId + '/questions')
    ]);
    const title = D.input({ placeholder: 'عنوان آزمون' });
    const duration = D.input({ type: 'number', value: '30', min: '0' });
    const picks = new Set();
    const pickList = h('div', { class: 'bank-pick-list' }, questions.map((question) => h('label', { class: 'check' },
      h('input', { type: 'checkbox', onchange: (event) => { if (event.target.checked) picks.add(question.id); else picks.delete(question.id); } }),
      h('span', { text: String(question.text || '').slice(0, 70) + ' — ' + questionTypeLabel(question.type) })
    )));
    const button = D.button('ساخت پیش‌نویس آزمون', { type: 'submit' });

    setView(body, [
      pageHead('آزمون‌ها', 'ساخت، انتشار و مشاهده آزمون‌ها'),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'آزمون جدید' })),
        h('form', { class: 'form-grid', onsubmit: withBusy(button, async () => {
          if (!title.value.trim()) throw new Error('عنوان آزمون الزامی است.');
          if (!picks.size) throw new Error('حداقل یک سؤال انتخاب کنید.');
          await state.client.post('/workspaces/' + state.workspaceId + '/exams', {
            title: title.value.trim(),
            durationMinutes: Number(duration.value) || 0,
            questions: Array.from(picks).map((questionId) => ({ questionId: questionId, points: 1 }))
          });
          D.toast('پیش‌نویس آزمون ساخته شد.', 'success');
          renderTeacher('exams');
        }) }, label('عنوان آزمون', title), label('مدت (دقیقه)', duration), pickList, h('div', { class: 'btn-row' }, button))
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست آزمون‌ها' })),
        exams.length ? D.dataTable({
          columns: [
            { title: 'عنوان', render: (row) => row.title },
            { title: 'وضعیت', render: (row) => D.badge(row.status === 'published' ? 'منتشرشده' : row.status === 'draft' ? 'پیش‌نویس' : 'بایگانی', row.status === 'published' ? 'green' : 'gray') },
            { title: 'سؤال', render: (row) => U.faNum(row.questions.length) },
            { title: 'مدت', render: (row) => U.faNum(row.durationMinutes) + ' دقیقه' },
            {
              title: 'عملیات',
              render: (row) => row.status === 'draft'
                ? D.button('انتشار', {
                    small: true,
                    onclick: withBusy(null, async () => {
                      await state.client.post('/exams/' + row.id + '/publish');
                      D.toast('آزمون منتشر شد.', 'success');
                      renderTeacher('exams');
                    })
                  })
                : D.badge('ثبت‌شده', 'gray')
            }
          ],
          rows: exams
        }) : D.emptyState('آزمونی ساخته نشده است.')
      )
    ]);
  }

  async function renderAssignments(body) {
    const [exams, classes, assignments] = await Promise.all([
      state.client.get('/workspaces/' + state.workspaceId + '/exams'),
      state.client.get('/workspaces/' + state.workspaceId + '/classes'),
      state.client.get('/workspaces/' + state.workspaceId + '/assignments')
    ]);
    const published = exams.filter((exam) => exam.status === 'published');
    const examSelect = D.select(published.map((exam) => ({ value: exam.id, label: exam.title })), {});
    const classSelect = D.select(classes.map((row) => ({ value: row.id, label: row.name })), {});
    const due = D.input({ type: 'datetime-local' });
    const button = D.button('تخصیص آزمون', { type: 'submit' });

    setView(body, [
      pageHead('تخصیص آزمون', 'فقط آزمون منتشرشده قابل تخصیص است'),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'تخصیص جدید' })),
        published.length ? h('form', { class: 'form-grid', onsubmit: withBusy(button, async () => {
          await state.client.post('/workspaces/' + state.workspaceId + '/assignments', {
            examId: examSelect.value,
            classId: classSelect.value,
            dueAt: due.value ? new Date(due.value).toISOString() : null
          });
          D.toast('آزمون تخصیص یافت.', 'success');
          renderTeacher('assignments');
        }) }, label('آزمون', examSelect), label('کلاس', classSelect), label('مهلت شرکت (اختیاری)', due), h('div', { class: 'btn-row' }, button))
          : infoBox('برای تخصیص، ابتدا یک آزمون را منتشر کنید.')
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'تخصیص‌های فعلی' })),
        assignments.length ? D.dataTable({
          columns: [
            { title: 'آزمون', render: (row) => row.examTitle },
            { title: 'کلاس', render: (row) => row.className || '—' },
            { title: 'دانش‌آموز', render: (row) => row.studentName || '—' },
            { title: 'مهلت', render: (row) => (row.dueAt ? U.formatDateTime(row.dueAt) : 'بدون مهلت') },
            { title: 'شرکت', render: (row) => U.faNum(row.attemptCount) },
            { title: 'فعال', render: (row) => D.badge(row.active ? 'فعال' : 'غیرفعال', row.active ? 'green' : 'gray') }
          ],
          rows: assignments
        }) : D.emptyState('تخصیصی ثبت نشده است.')
      )
    ]);
  }

  async function renderGrading(body) {
    const exams = await state.client.get('/workspaces/' + state.workspaceId + '/exams');
    const published = exams.filter((exam) => exam.status === 'published');
    const select = D.select(published.map((exam) => ({ value: exam.id, label: exam.title })), {});
    const tableHost = h('div');
    const reportHost = h('div');

    async function load() {
      if (!select.value) {
        setView(tableHost, D.emptyState('آزمون منتشرشده‌ای وجود ندارد.'));
        return;
      }
      const [rows, report] = await Promise.all([
        state.client.get('/exams/' + select.value + '/submissions'),
        state.client.get('/exams/' + select.value + '/report')
      ]);
      setView(tableHost, rows.length ? D.dataTable({
        columns: [
          { title: 'دانش‌آموز', render: (row) => row.studentName },
          { title: 'وضعیت', render: (row) => D.badge(row.gradingStatus === 'finalized' ? 'نهایی' : row.pendingManual ? 'در انتظار تصحیح' : row.gradingStatus || '—', row.gradingStatus === 'finalized' ? 'green' : row.pendingManual ? 'orange' : 'gray') },
          { title: 'نمره', render: (row) => (row.score == null ? '—' : U.faNum(row.score) + ' از ' + U.faNum(row.total)) },
          { title: 'انتشار', render: (row) => D.badge(row.released ? 'منتشرشده' : 'منتشرنشده', row.released ? 'green' : 'gray') },
          {
            title: 'عملیات',
            render: (row) => h('div', { class: 'inline' },
              D.button('تصحیح', {
                small: true,
                variant: 'ghost',
                onclick: () => openSubmission(row.attemptId)
              })
            )
          }
        ],
        rows: rows
      }) : D.emptyState('هنوز پاسخ‌برگی ثبت نشده است.'));
      setView(reportHost, h('div', { class: 'stat-grid' },
        D.statCard('شرکت‌کنندگان', U.faNum(report.attempts)),
        D.statCard('تصحیح‌شده', U.faNum(report.graded)),
        D.statCard('در انتظار دستی', U.faNum(report.pendingManual)),
        D.statCard('میانگین', U.faNum(report.average))
      ));
    }

    async function openSubmission(attemptId) {
      const submission = await state.client.get('/submissions/' + attemptId);
      const modal = D.modal({ title: 'تصحیح ' + submission.studentName, size: 'lg' });
      const scoreInputs = [];
      submission.questions.forEach((question, index) => {
        const answerText = typeof question.answer === 'string' ? question.answer : JSON.stringify(question.answer);
        const score = question.requiresManual
          ? D.input({ type: 'number', min: '0', max: String(question.points), step: '0.25', value: question.teacherScore == null ? '' : String(question.teacherScore) })
          : null;
        if (score) scoreInputs.push({ index: index, input: score, question: question });
        modal.body.appendChild(h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'سؤال ' + U.faNum(index + 1) + ' — ' + questionTypeLabel(question.type) }), D.badge(U.faNum(question.points) + ' نمره', 'violet')),
          h('p', { text: question.text }),
          h('p', { class: 'muted', text: 'پاسخ دانش‌آموز: ' + (answerText || '—') }),
          h('p', { class: 'muted', text: 'پاسخ صحیح: ' + (question.correctAnswer || '—') }),
          score ? label('نمره دستی (۰ تا ' + U.faNum(question.points) + ')', score) : h('p', { text: 'نمره خودکار: ' + U.faNum(question.earned) })
        ));
      });
      modal.footer.appendChild(D.button('ذخیره نمره‌ها', {
        variant: 'secondary',
        onclick: withBusy(null, async () => {
          const scores = {};
          scoreInputs.forEach((entry) => { scores[entry.index] = entry.input.value === '' ? null : Number(entry.input.value); });
          await state.client.patch('/submissions/' + attemptId + '/grade', { scores: scores });
          D.toast('نمره‌ها ذخیره شد.', 'success');
          modal.close();
          await load();
        })
      }));
      modal.footer.appendChild(D.button('نهایی‌سازی', {
        variant: 'ghost',
        onclick: withBusy(null, async () => {
          await state.client.post('/submissions/' + attemptId + '/finalize');
          D.toast('پاسخ‌برگ نهایی شد.', 'success');
          modal.close();
          await load();
        })
      }));
      modal.footer.appendChild(D.button('انتشار نتیجه', {
        onclick: withBusy(null, async () => {
          await state.client.post('/submissions/' + attemptId + '/release');
          D.toast('نتیجه برای دانش‌آموز منتشر شد.', 'success');
          modal.close();
          await load();
        })
      }));
    }

    setView(body, [
      pageHead('تصحیح و نتایج', 'نمره‌دهی، نهایی‌سازی و انتشار نتیجه'),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'انتخاب آزمون' }), select)),
      reportHost,
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'پاسخ‌برگ‌ها' })), tableHost)
    ]);
    select.addEventListener('change', () => { load(); });
    await load();
  }

  // --------------------------------------------------------------- student

  async function renderStudent() {
    const me = state.session;
    const host = app();
    setView(host, [
      shellHeader('مرکز آزمون', 'دانش‌آموز: ' + me.student.fullName),
      h('div', { class: 'page' }, h('div', { class: 'loading', text: 'در حال بارگذاری آزمون‌ها…' }))
    ]);
    const body = host.querySelector('.page');
    try {
      const assignments = await state.client.get('/student/assignments');
      setView(body, [
        pageHead('آزمون‌های من', 'آزمون‌های تخصیص‌یافته به کلاس شما'),
        assignments.length ? h('div', { class: 'assignment-grid' }, assignments.map((row) => h('div', { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: row.examTitle }), D.badge(row.attemptStatus === 'in_progress' ? 'در حال اجرا' : row.attemptStatus === 'graded' ? 'تصحیح‌شده' : row.attemptStatus === 'submitted' ? 'ارسال‌شده' : row.attemptStatus === 'expired' ? 'منقضی' : 'آماده', row.attemptStatus === 'graded' ? 'green' : row.attemptStatus ? 'orange' : 'violet')),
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
      setView(body, errorBox(error.message));
    }
  }

  async function showResult(attemptId) {
    const result = await state.client.get('/student/attempts/' + attemptId + '/result');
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
    result.result.answers.forEach((answer, index) => {
      modal.body.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'سؤال ' + U.faNum(index + 1) }), D.badge(U.faNum(answer.earned) + ' از ' + U.faNum(answer.points), answer.earned > 0 ? 'green' : 'red')),
        h('p', { text: answer.text }),
        h('p', { class: 'muted', text: 'پاسخ شما: ' + (typeof answer.answer === 'string' ? answer.answer : JSON.stringify(answer.answer)) }),
        answer.correctAnswer ? h('p', { class: 'muted', text: 'پاسخ صحیح: ' + answer.correctAnswer }) : null,
        answer.explanation ? h('p', { class: 'muted', text: 'توضیح: ' + answer.explanation }) : null
      ));
    });
  }

  function openAttempt(attemptId) {
    if (state.timer) clearInterval(state.timer);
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

  function renderAttempt(attempt) {
    const host = app();
    const timerLabel = h('span', { class: 'badge badge-orange', text: '—' });
    const questionHost = h('div');
    const answers = Object.assign({}, attempt.answers || {});
    const flags = new Set(attempt.flags || []);
    let active = 0;
    let remaining = attempt.remainingSeconds;

    function tick() {
      if (remaining == null) {
        timerLabel.textContent = 'بدون محدودیت زمانی';
        return;
      }
      const safe = Math.max(0, remaining);
      const minutes = Math.floor(safe / 60);
      const seconds = safe % 60;
      timerLabel.textContent = 'زمان باقی‌مانده: ' + U.faNum(minutes) + ':' + U.faNum(String(seconds).padStart(2, '0'));
      if (safe <= 0) {
        clearInterval(state.timer);
        timerLabel.textContent = 'زمان به پایان رسید — در حال ارسال خودکار';
        submit(true);
      }
      remaining -= 1;
    }

    const navHost = h('div', { class: 'chip-row' });
    function renderNav() {
      navHost.textContent = '';
      attempt.exam.questions.forEach((question, index) => {
        const answered = answers[question.id] !== undefined && answers[question.id] !== '' && answers[question.id] !== null;
        navHost.appendChild(h('button', {
          type: 'button',
          class: 'chip chip-btn' + (index === active ? ' active' : '') + (answered ? ' answered' : '') + (flags.has(question.id) ? ' flagged' : ''),
          onclick: () => { active = index; renderQuestion(); renderNav(); }
        }, h('span', { text: U.faNum(index + 1) })));
      });
    }

    async function save(questionId, value) {
      try {
        await state.client.put('/student/attempts/' + attempt.id + '/answers/' + questionId, { answer: value });
        answers[questionId] = value;
        renderNav();
      } catch (error) {
        D.toast(error.message, 'error');
      }
    }

    function renderQuestion() {
      const question = attempt.exam.questions[active];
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
      body.appendChild(h('p', { class: 'question-text', text: question.text }));

      if (question.type === 'mcq' || question.type === 'tf') {
        const options = question.type === 'tf' ? ['درست', 'نادرست'] : question.options;
        options.forEach((option, index) => {
          const value = question.type === 'tf' ? index === 0 : index;
          const input = h('input', { type: 'radio', name: 'q-' + question.id, checked: current === value, onchange: () => save(question.id, value) });
          body.appendChild(h('label', { class: 'check' }, input, h('span', { text: option })));
        });
      } else if (question.type === 'multi') {
        const selected = Array.isArray(current) ? current.slice() : [];
        (question.options || []).forEach((option, index) => {
          const input = h('input', {
            type: 'checkbox',
            checked: selected.indexOf(index) >= 0,
            onchange: (event) => {
              const next = selected.filter((value) => value !== index);
              if (event.target.checked) next.push(index);
              save(question.id, next.sort((a, b) => a - b));
            }
          });
          body.appendChild(h('label', { class: 'check' }, input, h('span', { text: option })));
        });
      } else if (question.type === 'matching') {
        (question.pairs || []).forEach((pair) => {
          const select = D.select((question.rightOptions || []).map((option) => ({ value: option.id, label: option.text })), { value: (current && current[pair.id]) || '' });
          select.addEventListener('change', () => {
            const next = Object.assign({}, current || {});
            if (select.value) next[pair.id] = select.value;
            else delete next[pair.id];
            save(question.id, next);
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

      const footer = h('div', { class: 'btn-row' },
        D.button('قبلی', { variant: 'ghost', disabled: active === 0, onclick: () => { active -= 1; renderQuestion(); renderNav(); } }),
        D.button('بعدی', { variant: 'secondary', disabled: active >= attempt.exam.questions.length - 1, onclick: () => { active += 1; renderQuestion(); renderNav(); } })
      );
      setView(questionHost, body);
      questionHost.appendChild(footer);
    }

    async function submit(auto) {
      if (!auto && !root.confirm('پاسخ‌های خود را نهایی می‌کنید؟ پس از ارسال امکان ویرایش نیست.')) return;
      try {
        const result = await state.client.post('/student/attempts/' + attempt.id + '/submit');
        if (state.timer) clearInterval(state.timer);
        D.toast(result.expired ? 'زمان آزمون پایان یافت و پاسخ‌ها ارسال شد.' : 'پاسخ‌های شما ثبت شد.', 'success');
        renderStudent();
      } catch (error) {
        D.toast(error.message, 'error');
      }
    }

    setView(host, [
      h('header', { class: 'topbar' },
        h('div', { class: 'brand' }, h('div', { class: 'brand-mark', text: 'آ' }), h('div', null, h('strong', { text: attempt.exam.title }), h('div', { class: 'muted small', text: 'زمان سرور ملاک است' }))),
        h('div', { class: 'inline' }, timerLabel, D.button('ارسال نهایی', { onclick: () => submit(false) }))
      ),
      h('div', { class: 'page' }, navHost, questionHost)
    ]);
    renderNav();
    renderQuestion();
    tick();
    state.timer = setInterval(tick, 1000);
  }

  CM.server = { start: start, state: state };
})(typeof window !== 'undefined' ? window : globalThis);
