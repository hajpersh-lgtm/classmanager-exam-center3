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

  const VIEWS = [
    ['overview', 'نمای کلی', 'dashboard'],
    ['classes', 'کلاس‌ها', 'school'],
    ['students', 'دانش‌آموزان', 'users'],
    ['questions', 'بانک سؤال', 'bank'],
    ['import', 'ورود از CMQ', 'upload'],
    ['exams', 'آزمون‌ها', 'exam'],
    ['assignments', 'تخصیص‌ها', 'assignment'],
    ['grading', 'نتایج و تصحیح', 'reports'],
    ['settings', 'تنظیمات و پشتیبان', 'settings']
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

  function workspaceId() {
    return state().workspaceId;
  }

  function wsPath(suffix) {
    return '/workspaces/' + workspaceId() + (suffix || '');
  }

  function refresh(view) {
    return ctx().renderTeacher(view || state().view);
  }

  function typeLabel(type) {
    return (S.QUESTION_TYPES[type] && S.QUESTION_TYPES[type].label) || type;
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
    const body = h('div', { class: 'page' });
    const workspace = state().workspace || {};
    ctx().setView(host, [
      ctx().shellHeader('مرکز آزمون', workspace.name ? workspace.name + ' — ' + workspace.slug : ''),
      h('div', { class: 'app-shell' }, nav(), body)
    ]);
    body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری…' }));
    try {
      await renderBody(body, view);
    } catch (error) {
      ctx().setView(body, ctx().errorBox(error.message || 'بارگذاری این بخش ممکن نشد.'));
    }
  }

  function nav() {
    const bar = h('nav', { class: 'side-nav', 'aria-label': 'بخش‌های مدیریت' });
    VIEWS.forEach(([id, title, icon]) => {
      bar.appendChild(
        h(
          'button',
          {
            type: 'button',
            class: 'nav-item' + (state().view === id ? ' active' : ''),
            onclick: () => refresh(id)
          },
          D.icon(icon, 18),
          h('span', { text: title })
        )
      );
    });
    return bar;
  }

  async function renderBody(body, view) {
    if (view === 'classes') return renderClasses(body);
    if (view === 'students') return renderStudents(body);
    if (view === 'questions') return renderQuestions(body);
    if (view === 'import') return renderImport(body);
    if (view === 'exams') return renderExams(body);
    if (view === 'assignments') return renderAssignments(body);
    if (view === 'grading') return renderGrading(body);
    if (view === 'settings') return renderSettings(body);
    return renderOverview(body);
  }

  // --------------------------------------------------------------- overview

  async function renderOverview(body) {
    const [overview, exams] = await Promise.all([client().get(wsPath('/overview')), client().get(wsPath('/exams'))]);
    const stats = [
      ['کلاس‌ها', overview.classes, 'school', 'blue'],
      ['دانش‌آموزان', overview.students, 'users', 'green'],
      ['سؤال‌ها', overview.questions, 'bank', 'violet'],
      ['آزمون‌ها', overview.exams, 'exam', 'orange'],
      ['تخصیص‌ها', overview.assignments, 'assignment', 'blue'],
      ['شرکت در آزمون', overview.attempts, 'reports', 'green']
    ];
    ctx().setView(body, [
      ctx().pageHead('نمای کلی', 'وضعیت فضای کاری از پایگاه داده سرور', [
        D.button('آزمون جدید', { icon: 'plus', onclick: () => refresh('exams') }),
        D.button('تخصیص آزمون', { variant: 'secondary', icon: 'assignment', onclick: () => refresh('assignments') })
      ]),
      h('div', { class: 'stats-grid' }, stats.map(([title, value, icon, tone]) => D.statCard(title, U.faNum(value), '', icon, tone))),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'آزمون‌های اخیر' }), D.button('همه آزمون‌ها', { variant: 'ghost', small: true, onclick: () => refresh('exams') })),
        exams.length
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
                { title: 'شرکت‌کننده', render: (row) => U.faNum(row.attemptCount) },
                { title: 'مدت', render: (row) => U.faNum(row.durationMinutes) + ' دقیقه' }
              ],
              rows: exams.slice(0, 6)
            })
          : D.emptyState('هنوز آزمونی ساخته نشده است.', 'از بخش آزمون‌ها یک پیش‌نویس بسازید.')
      )
    ]);
  }

  // ---------------------------------------------------------------- classes

  function openClassForm(klass) {
    const name = D.input({ value: klass ? klass.name : '', placeholder: 'مثلاً ششم ب' });
    const grade = D.select(S.GRADES.map((value) => ({ value: value, label: value })), klass ? klass.grade : 'ششم');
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
    const [classes, students] = await Promise.all([client().get(wsPath('/classes')), client().get(wsPath('/students'))]);
    const countOf = (classId) => students.filter((student) => student.classId === classId && student.status !== 'inactive').length;
    ctx().setView(body, [
      ctx().pageHead('کلاس‌ها', 'کلاس‌های فضای کاری «' + ((state().workspace || {}).name || '—') + '» را مدیریت کنید.', [
        D.button('کلاس جدید', { icon: 'plus', onclick: () => openClassForm(null) }),
        D.button('مدیریت دانش‌آموزان', { variant: 'secondary', icon: 'users', onclick: () => refresh('students') })
      ]),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست کلاس‌ها' }), D.badge(U.faNum(classes.length) + ' کلاس', 'violet')),
        classes.length
          ? D.dataTable({
              columns: [
                { title: 'نام', render: (row) => row.name },
                { title: 'پایه', render: (row) => row.grade || '—' },
                { title: 'درس', render: (row) => row.subject || '—' },
                { title: 'دانش‌آموز', render: (row) => U.faNum(countOf(row.id)) },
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
                            refresh('classes');
                          })();
                        }
                      })
                    )
                }
              ],
              rows: classes
            })
          : D.emptyState('کلاسی ثبت نشده است.', 'با دکمه «کلاس جدید» شروع کنید.')
      )
    ]);
  }

  // --------------------------------------------------------------- students

  function openStudentForm(student, classes) {
    const name = D.input({ value: student ? student.fullName : '', placeholder: 'نام و نام خانوادگی' });
    const classSelect = D.select(
      [{ value: '', label: 'بدون کلاس' }].concat(classes.map((row) => ({ value: row.id, label: row.name }))),
      student ? student.classId || '' : ''
    );
    const m = D.modal({
      title: student ? 'ویرایش دانش‌آموز' : 'دانش‌آموز جدید',
      subtitle: 'کد دانش‌آموزی و رمز ورود توسط سرور صادر می‌شود.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button(student ? 'ذخیره تغییرات' : 'افزودن دانش‌آموز', {
          onclick: () => {
            if (!name.value.trim()) {
              D.toast('نام دانش‌آموز را وارد کنید.', 'error');
              return;
            }
            ctx().withBusy(null, async () => {
              const payload = { fullName: name.value.trim(), classId: classSelect.value || undefined };
              if (student) {
                await client().patch('/students/' + student.id, payload);
                D.toast('دانش‌آموز به‌روزرسانی شد.', 'success');
                m.close();
                refresh('students');
                return;
              }
              const created = await client().post(wsPath('/students'), payload);
              m.close();
              showCredentials(created);
              refresh('students');
            })();
          }
        })
      ]
    });
    D.append(m.body, [D.field('نام دانش‌آموز *', name), D.field('کلاس', classSelect)]);
  }

  function showCredentials(student) {
    const m = D.modal({
      title: 'ورود دانش‌آموز صادر شد',
      footer: [D.button('فهمیدم', { onclick: () => m.close() })]
    });
    D.append(m.body, [
      ctx().infoBox('کد دانش‌آموزی: ' + student.code + ' — رمز ورود: ' + student.pin),
      h('p', { class: 'muted', text: 'این رمز فقط همین یک بار نمایش داده می‌شود؛ در صورت فراموشی از دکمه بازنشانی رمز استفاده کنید.' })
    ]);
  }

  async function renderStudents(body) {
    const [classes, students] = await Promise.all([client().get(wsPath('/classes')), client().get(wsPath('/students'))]);
    const classMap = new Map(classes.map((row) => [row.id, row.name]));
    const filter = D.select([{ value: '', label: 'همه کلاس‌ها' }].concat(classes.map((row) => ({ value: row.id, label: row.name }))), '');
    const tableHost = h('div');

    function drawTable() {
      const rows = students.filter((student) => !filter.value || student.classId === filter.value);
      ctx().setView(
        tableHost,
        rows.length
          ? D.dataTable({
              columns: [
                { title: 'نام', render: (row) => row.fullName },
                { title: 'کد دانش‌آموزی', render: (row) => row.code },
                { title: 'کلاس', render: (row) => classMap.get(row.classId) || '—' },
                {
                  title: 'وضعیت',
                  render: (row) => D.badge(row.status === 'active' ? 'فعال' : 'غیرفعال', row.status === 'active' ? 'green' : 'gray')
                },
                {
                  title: 'عملیات',
                  render: (row) =>
                    h(
                      'div',
                      { class: 'inline' },
                      D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => openStudentForm(row, classes) }),
                      D.button('بازنشانی رمز', {
                        variant: 'ghost',
                        small: true,
                        onclick: () =>
                          ctx().withBusy(null, async () => {
                            const result = await client().post('/students/' + row.id + '/credentials/reset');
                            const m = D.modal({ title: 'رمز جدید', footer: [D.button('فهمیدم', { onclick: () => m.close() })] });
                            D.append(m.body, [ctx().infoBox('رمز جدید ' + row.fullName + ': ' + result.pin)]);
                          })()
                      }),
                      D.button('حذف', {
                        variant: 'ghost',
                        small: true,
                        onclick: async () => {
                          const ok = await D.confirmDialog({
                            title: 'غیرفعال‌سازی دانش‌آموز',
                            message: 'دانش‌آموز «' + row.fullName + '» غیرفعال شود؟ دیگر نمی‌تواند وارد شود.',
                            danger: true,
                            confirmText: 'غیرفعال کن'
                          });
                          if (!ok) return;
                          ctx().withBusy(null, async () => {
                            await client().del('/students/' + row.id);
                            D.toast('دانش‌آموز غیرفعال شد.', 'success');
                            refresh('students');
                          })();
                        }
                      })
                    )
                }
              ],
              rows: rows
            })
          : D.emptyState('دانش‌آموزی ثبت نشده است.', 'دانش‌آموز جدید را با کلاسش اضافه کنید.')
      );
    }

    filter.addEventListener('change', drawTable);
    ctx().setView(body, [
      ctx().pageHead('دانش‌آموزان', 'کد و رمز ورود هر دانش‌آموز فقط روی سرور نگهداری می‌شود.', [
        D.button('دانش‌آموز جدید', { icon: 'plus', onclick: () => openStudentForm(null, classes) }),
        D.button('مدیریت کلاس‌ها', { variant: 'secondary', icon: 'school', onclick: () => refresh('classes') })
      ]),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست دانش‌آموزان' }), D.badge(U.faNum(students.length) + ' نفر', 'violet'), filter),
        tableHost
      )
    ]);
    drawTable();
  }

  // -------------------------------------------------------------- questions

  function openQuestionForm(question) {
    const data = question || {};
    const typeSelect = D.select(TYPE_OPTIONS, data.type || 'mcq');
    const text = D.textarea({ rows: 3, value: data.text || '', placeholder: 'متن سؤال' });
    const subject = D.input({ value: data.subject || '', placeholder: 'درس' });
    const difficulty = D.select(S.DIFFICULTIES.map((value) => ({ value: value, label: value })), data.difficulty || 'آسان');
    const explanation = D.textarea({ rows: 2, value: data.explanation || '', placeholder: 'توضیح پاسخ (اختیاری)' });
    const dynamic = h('div', { class: 'form-grid' });
    const existingPairs = Array.isArray(data.pairs) ? data.pairs : [];
    let controls = {};

    function buildDynamic() {
      dynamic.textContent = '';
      controls = {};
      const type = typeSelect.value;
      if (type === 'mcq' || type === 'multi') {
        controls.options = D.textarea({ rows: 4, value: (data.options || []).join('\n'), placeholder: 'هر خط یک گزینه' });
        dynamic.appendChild(D.field('گزینه‌ها', controls.options));
        if (type === 'mcq') {
          controls.correct = D.input({ type: 'number', min: '0', value: String(data.correct == null ? 0 : data.correct) });
          dynamic.appendChild(D.field('شماره گزینه صحیح (از صفر)', controls.correct));
        } else {
          controls.correct = D.input({ value: (data.correctIndexes || []).join(', '), placeholder: 'مثلاً 0, 2' });
          dynamic.appendChild(D.field('شماره گزینه‌های صحیح (با کاما)', controls.correct));
        }
      } else if (type === 'tf') {
        controls.correct = D.select(
          [{ value: 'true', label: 'درست' }, { value: 'false', label: 'نادرست' }],
          data.correct === true ? 'true' : 'false'
        );
        dynamic.appendChild(D.field('پاسخ صحیح', controls.correct));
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
        dynamic.appendChild(D.field('جفت‌ها', controls.pairs));
      }
    }

    function values() {
      const type = typeSelect.value;
      const payload = {
        type: type,
        text: text.value.trim(),
        subject: subject.value.trim(),
        difficulty: difficulty.value,
        explanation: explanation.value.trim()
      };
      if (type === 'mcq' || type === 'multi') {
        payload.options = splitLines(controls.options.value);
        if (type === 'mcq') payload.correct = Number(controls.correct.value) || 0;
        else {
          payload.correctIndexes = String(controls.correct.value)
            .split(/[,،]/)
            .map((part) => Number(part.trim()))
            .filter((value) => Number.isInteger(value) && value >= 0);
        }
      } else if (type === 'tf') payload.correct = controls.correct.value === 'true';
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
            ctx().withBusy(null, async () => {
              if (question) await client().patch('/questions/' + question.id, payload);
              else await client().post(wsPath('/questions'), payload);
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
      D.field('متن سؤال *', text),
      h('div', { class: 'form-grid' }, D.field('درس', subject), D.field('سطح', difficulty)),
      dynamic,
      D.field('توضیح پاسخ', explanation)
    ]);
  }

  async function renderQuestions(body) {
    const questions = await client().get(wsPath('/questions'));
    const typeFilter = D.select([{ value: '', label: 'همه نوع‌ها' }].concat(TYPE_OPTIONS), '');
    const search = D.input({ placeholder: 'جست‌وجو در متن سؤال…' });
    const tableHost = h('div');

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
                { title: 'متن', render: (row) => String(row.text || '').slice(0, 90) },
                { title: 'نوع', render: (row) => typeLabel(row.type) },
                { title: 'درس', render: (row) => row.subject || '—' },
                { title: 'سطح', render: (row) => row.difficulty || '—' },
                {
                  title: 'عملیات',
                  render: (row) =>
                    h(
                      'div',
                      { class: 'inline' },
                      D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => openQuestionForm(row) }),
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
  // server question model keeps a single media URL, so package images are not
  // transferred; every other field mirrors the offline CMQ → bank mapping.
  function cmqPayload(draft, manifest) {
    const grade = manifest && manifest.source ? manifest.source.grade : '';
    return {
      text: draft.text,
      type: draft.type,
      subject: draft.subject || '',
      grade: S.GRADES.indexOf(grade) >= 0 ? grade : '',
      chapter: draft.chapter || '',
      topic: draft.topic || '',
      difficulty: draft.difficulty || 'آسان',
      explanation: draft.explanation || '',
      options: draft.options || [],
      correct: draft.correct,
      correctIndexes: draft.correctIndexes || [],
      pairs: draft.pairs || [],
      shuffleRight: draft.shuffleRight === true,
      numericAnswer: draft.numericAnswer,
      tolerance: draft.tolerance || 0,
      caseSensitive: draft.caseSensitive === true,
      acceptedAnswers: draft.acceptedAnswers || [],
      tags: ['CMQ']
    };
  }

  function copyText(text) {
    const done = () => D.toast('متن کپی شد.', 'success');
    if (root.navigator && root.navigator.clipboard && root.navigator.clipboard.writeText) {
      root.navigator.clipboard.writeText(text).then(done, () => D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب کنید.', 'error'));
    } else {
      D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب کنید.', 'error');
    }
  }

  async function renderImport(body) {
    const prompt = CM.CMQ_PROMPT;
    const fileInput = h('input', { type: 'file', accept: '.zip,application/zip', class: 'input' });
    const reportHost = h('div');
    let parsed = null;

    function messages(rows) {
      return (rows || [])
        .slice(0, 3)
        .map((row) => (typeof row === 'string' ? row : (row && row.message) || ''))
        .filter(Boolean)
        .join(' — ');
    }

    async function addToBank(button) {
      const drafts = (parsed.questions || []).filter((row) => row.status !== 'invalid');
      if (!drafts.length) {
        D.toast('سؤال قابل انتقالی در این بسته نیست.', 'error');
        return;
      }
      button.disabled = true;
      let created = 0;
      try {
        // The API accepts a bounded batch; large packages are split so one
        // oversized request cannot fail the whole import.
        for (let index = 0; index < drafts.length; index += 20) {
          const questions = drafts.slice(index, index + 20).map((draft) => cmqPayload(draft, parsed.manifest));
          const result = await client().post(wsPath('/questions/import'), { questions: questions });
          created += result.created || questions.length;
        }
        D.toast(U.faNum(created) + ' سؤال به بانک سؤال افزوده شد.', 'success');
        refresh('questions');
      } catch (error) {
        D.toast(error.message || 'ورود سؤال‌ها انجام نشد.', 'error');
      } finally {
        button.disabled = false;
      }
    }

    function drawReport() {
      reportHost.textContent = '';
      if (!parsed) return;
      const stats = parsed.stats || { questionCount: 0, byStatus: {} };
      if (parsed.errors && parsed.errors.length) {
        reportHost.appendChild(ctx().errorBox('بسته پذیرفته نشد (' + U.faNum(parsed.errors.length) + ' خطا): ' + messages(parsed.errors)));
      }
      if (parsed.warnings && parsed.warnings.length) {
        reportHost.appendChild(ctx().infoBox(U.faNum(parsed.warnings.length) + ' هشدار: ' + messages(parsed.warnings)));
      }
      if (!parsed.ok) return;
      const drafts = parsed.questions || [];
      const importable = drafts.filter((row) => row.status !== 'invalid');
      reportHost.appendChild(
        h('div', { class: 'chip-row', style: { marginTop: '10px' } },
          D.badge(U.faNum(stats.questionCount) + ' سؤال', 'violet'),
          D.badge(U.faNum(stats.byStatus.high || 0) + ' مطمئن', 'green'),
          D.badge(U.faNum(stats.byStatus.review || 0) + ' نیازمند بازبینی', 'orange'),
          D.badge(U.faNum(stats.byStatus.invalid || 0) + ' ناقص', 'red')
        )
      );
      if (drafts.length) {
        reportHost.appendChild(
          D.dataTable({
            columns: [
              { title: 'متن', render: (row) => String(row.text || '').slice(0, 80) },
              { title: 'نوع', render: (row) => typeLabel(row.type) },
              {
                title: 'وضعیت',
                render: (row) =>
                  D.badge(
                    row.status === 'high' ? 'مطمئن' : row.status === 'review' ? 'بازبینی' : 'ناقص',
                    row.status === 'high' ? 'green' : row.status === 'review' ? 'orange' : 'red'
                  )
              }
            ],
            rows: drafts.slice(0, 50)
          })
        );
      }
      reportHost.appendChild(
        h('div', { class: 'btn-row' },
          D.button('افزودن ' + U.faNum(importable.length) + ' سؤال به بانک', {
            disabled: !importable.length,
            onclick: (event) => addToBank(event.currentTarget)
          })
        )
      );
    }

    async function readFile() {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      reportHost.textContent = '';
      reportHost.appendChild(h('div', { class: 'loading', text: 'در حال بررسی بسته…' }));
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        parsed = await CM.CMQ.validatePackage(bytes, { thresholds: { high: CM.CMQ.THRESHOLDS.high, review: CM.CMQ.THRESHOLDS.review } });
      } catch (error) {
        parsed = { ok: false, errors: [{ message: error.message || 'خواندن بسته ممکن نشد.' }], warnings: [], questions: [] };
      }
      drawReport();
    }

    fileInput.addEventListener('change', readFile);

    ctx().setView(body, [
      ctx().pageHead('ورود از CMQ', 'بسته استاندارد سؤال را بررسی و سپس به بانک سؤال سرور اضافه کنید.'),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'بسته CMQ' }), D.badge('classmanager-cmq ' + CM.CMQ.SCHEMA_VERSION, 'violet')),
        h('p', { class: 'muted small', text: 'بسته باید شامل manifest.json و questions.json باشد. سؤال‌های ناقص منتقل نمی‌شوند. تصاویر داخل بسته در این نسخه به بانک سؤال سرور منتقل نمی‌شوند؛ برای تصویر از نشانی رسانه استفاده کنید.' }),
        D.field('فایل بسته (ZIP)', fileInput),
        reportHost
      ),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'پرامپت استاندارد استخراج' }),
          h('div', { class: 'inline' },
            D.button('کپی پرامپت', { variant: 'ghost', small: true, icon: 'copy', onclick: () => copyText(prompt.text) }),
            D.button('دانلود', { variant: 'ghost', small: true, icon: 'download', onclick: () => D.downloadFile('classmanager-cmq-prompt-v' + prompt.version + '.txt', prompt.text, 'text/plain') })
          )
        ),
        h('p', { class: 'muted', text: 'این پرامپت را همراه فایل PDF در هر دستیار هوش مصنوعی به کار ببرید؛ خروجی آن یک بسته CMQ قابل بارگذاری است.' }),
        h('details', { class: 'cmq-details' },
          h('summary', { text: 'مشاهده متن کامل پرامپت (نسخه ' + prompt.version + ')' }),
          h('pre', { class: 'cmq-prompt', text: prompt.text })
        )
      )
    ]);
  }

  // ------------------------------------------------------------------ exams

  function openExamForm(exam, questions) {
    const data = exam || {};
    const selected = new Map();
    (data.questions || []).forEach((row) => selected.set(row.questionId, Number(row.points) || 0));

    const title = D.input({ value: data.title || '', placeholder: 'عنوان آزمون' });
    const description = D.textarea({ rows: 2, value: data.description || '', placeholder: 'توضیح کوتاه (اختیاری)' });
    const duration = D.input({ type: 'number', min: '0', value: String(data.durationMinutes == null ? 30 : data.durationMinutes) });
    const typeSelect = D.select(
      [{ value: 'graded', label: 'نمره‌دار' }, { value: 'practice', label: 'تمرینی' }],
      data.type || 'graded'
    );
    const picker = h('div', { class: 'bank-pick-list' });
    questions.forEach((question) => {
      const points = D.input({
        type: 'number',
        min: '0',
        step: '0.25',
        value: selected.has(question.id) ? String(selected.get(question.id)) : '1',
        disabled: !selected.has(question.id)
      });
      const check = h('input', {
        type: 'checkbox',
        checked: selected.has(question.id),
        onchange: (event) => {
          points.disabled = !event.target.checked;
          if (event.target.checked) selected.set(question.id, Number(points.value) || 0);
          else selected.delete(question.id);
        }
      });
      points.addEventListener('change', () => {
        if (selected.has(question.id)) selected.set(question.id, Number(points.value) || 0);
      });
      picker.appendChild(
        h(
          'div',
          { class: 'inline', style: 'justify-content:space-between;gap:12px;width:100%' },
          h('label', { class: 'check' }, check, h('span', { text: String(question.text || '').slice(0, 80) + ' — ' + typeLabel(question.type) })),
          h('div', { class: 'inline' }, h('span', { class: 'muted small', text: 'بارم' }), points)
        )
      );
    });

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
            if (!selected.size) {
              D.toast('حداقل یک سؤال انتخاب کنید.', 'error');
              return;
            }
            ctx().withBusy(null, async () => {
              const payload = {
                title: title.value.trim(),
                description: description.value.trim(),
                durationMinutes: Number(duration.value) || 0,
                type: typeSelect.value,
                questions: Array.from(selected.entries()).map(([questionId, points]) => ({ questionId: questionId, points: points }))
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
      h('div', { class: 'form-grid' }, D.field('مدت (دقیقه)', duration), D.field('نوع آزمون', typeSelect)),
      D.field('توضیح', description),
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'سؤال‌ها و بارم' }), picker)
    ]);
  }

  async function previewExam(examId) {
    const preview = await client().get('/exams/' + examId + '/preview');
    const keys = new Map((preview.keys || []).map((row) => [row.id, row]));
    const m = D.modal({ title: 'پیش‌نمایش: ' + preview.exam.title, subtitle: 'نمای دانش‌آموز همراه با کلید پاسخ', wide: true, footer: [D.button('بستن', { onclick: () => m.close() })] });
    D.append(m.body, [
      h('p', { class: 'muted', text: 'مدت: ' + U.faNum(preview.exam.duration) + ' دقیقه — مجموع بارم: ' + U.faNum(preview.exam.totalScore) }),
      h(
        'div',
        { class: 'list' },
        (preview.exam.questions || []).map((question, index) => {
          const key = keys.get(question.id) || {};
          const options = question.options && question.options.length ? ' — گزینه‌ها: ' + question.options.join(' / ') : '';
          return h(
            'div',
            { class: 'list-item' },
            h(
              'div',
              { class: 'grow' },
              h('b', { text: 'سؤال ' + U.faNum(index + 1) + ' — ' + typeLabel(question.type) + ' (' + U.faNum(question.points) + ' نمره)' }),
              h('div', { text: question.text }),
              h('small', { class: 'muted', text: 'کلید: ' + answerKeyText(key) + options })
            )
          );
        })
      )
    ]);
  }

  function answerKeyText(key) {
    if (!key || !key.type) return '—';
    if (key.type === 'mcq' || key.type === 'tf') return key.options && typeof key.correct === 'number' ? key.options[key.correct] : String(key.correct);
    if (key.type === 'multi') return (key.correctIndexes || []).map((index) => (key.options || [])[index]).join(' / ') || '—';
    if (key.type === 'numeric') return U.faNum(key.numericAnswer) + (key.tolerance ? ' ± ' + U.faNum(key.tolerance) : '');
    if (key.type === 'short' || key.type === 'fill') return (key.acceptedAnswers || []).join(' / ') || '—';
    if (key.type === 'matching') return (key.pairs || []).map((pair) => pair.left + ' = ' + pair.right).join(' / ');
    return 'تصحیح دستی';
  }

  async function renderExams(body) {
    const [exams, questions] = await Promise.all([client().get(wsPath('/exams')), client().get(wsPath('/questions'))]);

    function actions(row) {
      const buttons = [];
      if (row.status === 'draft') {
        buttons.push(D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => openExamForm(row, questions) }));
        buttons.push(
          D.button('انتشار', {
            small: true,
            onclick: () =>
              ctx().withBusy(null, async () => {
                await client().post('/exams/' + row.id + '/publish');
                D.toast('آزمون منتشر شد.', 'success');
                refresh('exams');
              })()
          })
        );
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
                refresh('exams');
              })()
          })
        );
      }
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
              refresh('exams');
            })();
          }
        })
      );
      return h('div', { class: 'inline' }, buttons);
    }

    ctx().setView(body, [
      ctx().pageHead('آزمون‌ها', 'ساخت، ویرایش، انتشار، پیش‌نمایش و بایگانی آزمون‌ها', [
        D.button('آزمون جدید', { icon: 'plus', onclick: () => openExamForm(null, questions) })
      ]),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فهرست آزمون‌ها' }), D.badge(U.faNum(exams.length) + ' آزمون', 'violet')),
        exams.length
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
              rows: exams
            })
          : D.emptyState('آزمونی ساخته نشده است.', 'با «آزمون جدید» یک پیش‌نویس بسازید و سؤال‌ها را انتخاب کنید.')
      )
    ]);
  }

  // ------------------------------------------------------------ assignments

  function openAssignmentForm(exams, classes, students) {
    const published = exams.filter((exam) => exam.status === 'published');
    const examSelect = D.select(published.map((exam) => ({ value: exam.id, label: exam.title })), published[0] ? published[0].id : '');
    const target = D.select(
      [{ value: 'class', label: 'کلاس' }, { value: 'student', label: 'دانش‌آموز' }],
      'class'
    );
    const classSelect = D.select(classes.map((row) => ({ value: row.id, label: row.name })), classes[0] ? classes[0].id : '');
    const studentSelect = D.select(
      students.map((row) => ({ value: row.id, label: row.fullName + ' (' + row.code + ')' })),
      students[0] ? students[0].id : ''
    );
    const due = D.input({ type: 'datetime-local' });
    const classField = D.field('کلاس', classSelect);
    const studentField = D.field('دانش‌آموز', studentSelect);
    studentField.style.display = 'none';
    target.addEventListener('change', () => {
      const isClass = target.value === 'class';
      classField.style.display = isClass ? '' : 'none';
      studentField.style.display = isClass ? 'none' : '';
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
            ctx().withBusy(null, async () => {
              const payload = { examId: examSelect.value };
              if (target.value === 'class') payload.classId = classSelect.value;
              else payload.studentId = studentSelect.value;
              if (due.value) payload.dueAt = new Date(due.value).toISOString();
              await client().post(wsPath('/assignments'), payload);
              D.toast('آزمون تخصیص یافت.', 'success');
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
      D.field('مهلت شرکت (اختیاری)', due)
    ]);
  }

  function openAssignmentEdit(row) {
    const due = D.input({ type: 'datetime-local', value: row.dueAt ? new Date(row.dueAt).toISOString().slice(0, 16) : '' });
    const active = h('input', { type: 'checkbox', checked: row.active });
    const m = D.modal({
      title: 'ویرایش تخصیص',
      subtitle: row.examTitle,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('ذخیره', {
          onclick: () =>
            ctx().withBusy(null, async () => {
              await client().patch('/assignments/' + row.id, {
                dueAt: due.value ? new Date(due.value).toISOString() : null,
                active: active.checked
              });
              D.toast('تخصیص به‌روزرسانی شد.', 'success');
              m.close();
              refresh('assignments');
            })()
        })
      ]
    });
    D.append(m.body, [
      D.field('مهلت شرکت', due),
      h('label', { class: 'check' }, active, h('span', { text: 'تخصیص فعال باشد' }))
    ]);
  }

  async function renderAssignments(body) {
    const [exams, classes, students, assignments] = await Promise.all([
      client().get(wsPath('/exams')),
      client().get(wsPath('/classes')),
      client().get(wsPath('/students')),
      client().get(wsPath('/assignments'))
    ]);
    ctx().setView(body, [
      ctx().pageHead('تخصیص آزمون', 'آزمون منتشرشده را به کلاس یا دانش‌آموز تخصیص دهید.', [
        D.button('تخصیص جدید', { icon: 'plus', onclick: () => openAssignmentForm(exams, classes, students) })
      ]),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'تخصیص‌های فعلی' }), D.badge(U.faNum(assignments.length) + ' تخصیص', 'violet')),
        assignments.length
          ? D.dataTable({
              columns: [
                { title: 'آزمون', render: (row) => row.examTitle },
                { title: 'کلاس', render: (row) => row.className || '—' },
                { title: 'دانش‌آموز', render: (row) => row.studentName || '—' },
                { title: 'مهلت', render: (row) => (row.dueAt ? U.formatDateTime(row.dueAt) : 'بدون مهلت') },
                { title: 'شرکت', render: (row) => U.faNum(row.attemptCount) },
                { title: 'وضعیت', render: (row) => D.badge(row.active ? 'فعال' : 'غیرفعال', row.active ? 'green' : 'gray') },
                {
                  title: 'عملیات',
                  render: (row) =>
                    h(
                      'div',
                      { class: 'inline' },
                      D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => openAssignmentEdit(row) }),
                      D.button('حذف', {
                        variant: 'ghost',
                        small: true,
                        onclick: async () => {
                          const ok = await D.confirmDialog({
                            title: 'حذف تخصیص',
                            message: 'این تخصیص حذف شود؟ اگر شرکت‌کننده داشته باشد فقط غیرفعال می‌شود.',
                            danger: true,
                            confirmText: 'حذف'
                          });
                          if (!ok) return;
                          ctx().withBusy(null, async () => {
                            const result = await client().del('/assignments/' + row.id);
                            D.toast(result.deactivated ? 'تخصیص غیرفعال شد (شرکت‌کننده دارد).' : 'تخصیص حذف شد.', 'success');
                            refresh('assignments');
                          })();
                        }
                      })
                    )
                }
              ],
              rows: assignments
            })
          : D.emptyState('تخصیصی ثبت نشده است.', 'یک آزمون منتشرشده را به کلاس تخصیص دهید.')
      )
    ]);
  }

  // ---------------------------------------------------------------- results

  async function renderGrading(body) {
    const exams = await client().get(wsPath('/exams'));
    const candidates = exams.filter((exam) => exam.status !== 'draft' || exam.attemptCount > 0);
    const select = D.select(candidates.map((exam) => ({ value: exam.id, label: exam.title })), candidates[0] ? candidates[0].id : '');
    const tableHost = h('div');
    const reportHost = h('div');
    const toolbar = h('div', { class: 'inline' });
    let current = null;

    async function openSubmission(attemptId) {
      const submission = await client().get('/submissions/' + attemptId);
      const scoreInputs = [];
      const m = D.modal({ title: 'تصحیح ' + submission.studentName, subtitle: submission.examTitle, wide: true });
      (submission.questions || []).forEach((question, index) => {
        const answerText = typeof question.answer === 'string' ? question.answer : JSON.stringify(question.answer == null ? '' : question.answer);
        const score = question.requiresManual
          ? D.input({
              type: 'number',
              min: '0',
              max: String(question.points),
              step: '0.25',
              value: question.teacherScore == null ? '' : String(question.teacherScore)
            })
          : null;
        if (score) scoreInputs.push({ index: index, input: score });
        m.body.appendChild(
          h(
            'div',
            { class: 'card' },
            h(
              'div',
              { class: 'card-head' },
              h('h3', { text: 'سؤال ' + U.faNum(index + 1) + ' — ' + typeLabel(question.type) }),
              D.badge(U.faNum(question.points) + ' نمره', 'violet')
            ),
            h('p', { text: question.text }),
            h('p', { class: 'muted', text: 'پاسخ دانش‌آموز: ' + (answerText || '—') }),
            h('p', { class: 'muted', text: 'کلید: ' + (question.correctAnswer || '—') }),
            score ? D.field('نمره دستی (۰ تا ' + U.faNum(question.points) + ')', score) : h('p', { text: 'نمره خودکار: ' + U.faNum(question.earned) })
          )
        );
      });
      m.footer.appendChild(
        D.button('ذخیره نمره‌ها', {
          variant: 'secondary',
          onclick: () =>
            ctx().withBusy(null, async () => {
              const scores = {};
              scoreInputs.forEach((entry) => {
                scores[entry.index] = entry.input.value === '' ? null : Number(entry.input.value);
              });
              await client().patch('/submissions/' + attemptId + '/grade', { scores: scores });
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
    }

    function exportCsv() {
      if (!current) return;
      const rows = [['دانش‌آموز', 'کد', 'وضعیت', 'نمره', 'از', 'انتشار', 'تاریخ ارسال']];
      (current.rows || []).forEach((row) => {
        rows.push([
          row.studentName,
          row.studentCode,
          row.gradingStatus || row.status,
          row.score == null ? '' : row.score,
          row.total == null ? '' : row.total,
          row.released ? 'منتشرشده' : 'منتشرنشده',
          row.submittedAt ? new Date(row.submittedAt).toISOString() : ''
        ]);
      });
      D.downloadFile('report-' + (current.examId || 'exam') + '.csv', toCsv(rows), 'text/csv');
    }

    async function releaseAll() {
      const pending = (current.rows || []).filter((row) => !row.released && row.score != null);
      if (!pending.length) {
        D.toast('نتیجه منتشرنشده‌ای برای انتشار نیست.', 'info');
        return;
      }
      const ok = await D.confirmDialog({
        title: 'انتشار نتایج',
        message: 'نتیجه ' + U.faNum(pending.length) + ' دانش‌آموز منتشر شود؟ پس از انتشار، دانش‌آموز نمره و کلید را می‌بیند.',
        confirmText: 'انتشار همه'
      });
      if (!ok) return;
      ctx().withBusy(null, async () => {
        for (const row of pending) {
          await client().post('/submissions/' + row.attemptId + '/release');
        }
        D.toast('نتایج منتشر شد.', 'success');
        load();
      })();
    }

    async function load() {
      if (!select.value) {
        setEmpty();
        return;
      }
      const [rows, report] = await Promise.all([
        client().get('/exams/' + select.value + '/submissions'),
        client().get('/exams/' + select.value + '/report')
      ]);
      current = report;
      ctx().setView(tableHost, rows.length
        ? D.dataTable({
            columns: [
              { title: 'دانش‌آموز', render: (row) => row.studentName },
              { title: 'کد', render: (row) => row.studentCode || '—' },
              {
                title: 'وضعیت',
                render: (row) =>
                  D.badge(
                    row.gradingStatus === 'finalized' ? 'نهایی' : row.pendingManual ? 'در انتظار تصحیح' : row.status === 'in_progress' ? 'در حال اجرا' : row.gradingStatus || row.status,
                    row.gradingStatus === 'finalized' ? 'green' : row.pendingManual ? 'orange' : 'gray'
                  )
              },
              { title: 'نمره', render: (row) => (row.score == null ? '—' : U.faNum(row.score) + ' از ' + U.faNum(row.total)) },
              { title: 'انتشار', render: (row) => D.badge(row.released ? 'منتشرشده' : 'منتشرنشده', row.released ? 'green' : 'gray') },
              { title: 'عملیات', render: (row) => D.button('تصحیح', { small: true, variant: 'ghost', onclick: () => ctx().withBusy(null, () => openSubmission(row.attemptId))() }) }
            ],
            rows: rows
          })
        : D.emptyState('هنوز پاسخ‌برگی ثبت نشده است.', 'پس از شرکت دانش‌آموزان، پاسخ‌برگ‌ها اینجا نمایش داده می‌شوند.'));
      ctx().setView(reportHost, [
        h('div', { class: 'stats-grid' },
          D.statCard('شرکت‌کنندگان', U.faNum(report.attempts), '', 'users', 'blue'),
          D.statCard('تصحیح‌شده', U.faNum(report.graded), '', 'check', 'green'),
          D.statCard('در انتظار دستی', U.faNum(report.pendingManual), '', 'warning', 'orange'),
          D.statCard('میانگین', report.graded ? U.faNum(report.average) + ' از ' + U.faNum(report.maxScore) : '—', '', 'chart', 'violet')
        )
      ]);
    }

    function setEmpty() {
      ctx().setView(tableHost, D.emptyState('آزمونی برای گزارش نیست.', 'ابتدا آزمون منتشر و تخصیص دهید.'));
      ctx().setView(reportHost, []);
    }

    toolbar.appendChild(D.button('خروجی CSV', { variant: 'secondary', small: true, icon: 'download', onclick: exportCsv }));
    toolbar.appendChild(D.button('انتشار همه نتایج', { variant: 'ghost', small: true, onclick: releaseAll }));

    ctx().setView(body, [
      ctx().pageHead('نتایج و تصحیح', 'نمره‌دهی، نهایی‌سازی، انتشار نتیجه و خروجی گزارش'),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'انتخاب آزمون' }), select, toolbar)),
      reportHost,
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'پاسخ‌برگ‌ها' })), tableHost)
    ]);
    select.addEventListener('change', load);
    await load();
  }

  // --------------------------------------------------------------- settings

  async function renderSettings(body) {
    const [workspace, members] = await Promise.all([client().get('/workspaces/' + workspaceId()), client().get(wsPath('/members'))]);
    state().workspace = workspace;

    const name = D.input({ value: workspace.name || '', placeholder: 'نام فضای کاری' });
    const saveName = D.button('ذخیره نام', {
      onclick: () =>
        ctx().withBusy(null, async () => {
          const updated = await client().patch('/workspaces/' + workspaceId(), { name: name.value.trim() });
          state().workspace = updated;
          D.toast('نام فضای کاری ذخیره شد.', 'success');
          refresh('settings');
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

    const importInput = h('input', { type: 'file', accept: '.json,application/json', class: 'input' });
    const exportButton = D.button('دریافت پشتیبان JSON', {
      variant: 'secondary',
      icon: 'download',
      onclick: () =>
        ctx().withBusy(null, async () => {
          const backup = await client().get(wsPath('/export'));
          D.downloadFile('cmec-backup-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify(backup, null, 2), 'application/json');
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
      ctx().pageHead('تنظیمات و پشتیبان', 'نام فضای کاری، اعضا و پشتیبان‌گیری از داده‌های سرور'),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فضای کاری' })),
        h('div', { class: 'kv' },
          h('dt', { text: 'نشانی فضای کاری' }), h('dd', { text: workspace.slug || '—' }),
          h('dt', { text: 'نقش شما' }), h('dd', { text: workspace.role || '—' })
        ),
        h('div', { class: 'form-grid' }, D.field('نام فضای کاری', name), h('div', { class: 'btn-row' }, saveName))
      ),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'اعضای فضای کاری' }), D.badge(U.faNum(members.length) + ' عضو', 'violet')),
        members.length
          ? D.dataTable({
              columns: [
                { title: 'نام', render: (row) => row.name || '—' },
                { title: 'ایمیل', render: (row) => row.email || '—' },
                { title: 'نقش', render: (row) => row.role },
                { title: 'وضعیت', render: (row) => D.badge(row.status === 'active' ? 'فعال' : row.status, row.status === 'active' ? 'green' : 'gray') }
              ],
              rows: members
            })
          : D.emptyState('عضوی ثبت نشده است.', ''),
        h('div', { class: 'form-grid' },
          D.field('ایمیل عضو جدید', inviteEmail),
          D.field('نقش', inviteRole),
          h('div', { class: 'btn-row' }, inviteButton)
        )
      ),
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'پشتیبان‌گیری و بازیابی' })),
        h('p', { class: 'muted', text: 'پشتیبان شامل کلاس‌ها، دانش‌آموزان، سؤال‌ها، آزمون‌ها، تخصیص‌ها، پاسخ‌برگ‌ها و نمرات است. رمزها در پشتیبان نیستند.' }),
        h('div', { class: 'btn-row' }, exportButton),
        h('div', { class: 'form-grid' }, D.field('فایل پشتیبان', importInput), h('div', { class: 'btn-row' }, importButton))
      )
    ]);
  }

  CM.serverTeacher = { render: render, views: VIEWS };
})(typeof window !== 'undefined' ? window : globalThis);
