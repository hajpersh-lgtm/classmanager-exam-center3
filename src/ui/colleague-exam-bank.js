/*
 * Server mode — the colleague exam bank.
 *
 * A teacher browses the exams other teachers published, reviews one before
 * taking it, imports an independent copy into their own workspace, and manages
 * the templates they published themselves. Every decision (publish, import,
 * offer a new version, withdraw, accept or decline an offered version) is
 * authorised again by the API from the stored account.
 *
 * Nothing here ever rewrites content a receiver owns: a new version is only
 * *offered*, and applying it is the receiver's own decision.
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

  function workspaceId() {
    return state().workspaceId;
  }

  function wsPath(suffix) {
    return '/workspaces/' + workspaceId() + (suffix || '');
  }

  function reload() {
    return ctx().renderTeacher('exam-bank');
  }

  function typeLabel(type) {
    const types = (CM.schema && CM.schema.QUESTION_TYPES) || {};
    return (types[type] && types[type].label) || type || '—';
  }

  function stat(value, label) {
    return h('div', { class: 'designer-stat' }, h('b', { text: U.faNum(value || 0) }), h('span', { text: label }));
  }

  function designerButton(userId) {
    if (!userId || !CM.colleagueProfile) return null;
    return D.button('پروفایل طراح', {
      variant: 'ghost',
      small: true,
      icon: 'users',
      onclick: () => CM.colleagueProfile.open(userId)
    });
  }

  // ------------------------------------------------------------------ import

  async function importTemplate(row) {
    const ok = await D.confirmDialog({
      title: 'دریافت آزمون در فضای کاری',
      message: 'آزمون «' + row.title + '» به‌صورت یک پیش‌نویس مستقل در فضای کاری شما ساخته شود؟',
      detail:
        'نسخه ' +
        U.faNum(row.currentVersion || 1) +
        ' با ' +
        U.faNum(row.questionCount) +
        ' سؤال دریافت می‌شود. ویرایش‌های بعدی شما روی نسخه طراح اثری ندارد.',
      confirmText: 'دریافت آزمون'
    });
    if (!ok) return;
    await ctx().withBusy(null, async () => {
      await client().post('/shared-exams/' + row.id + '/import', { workspaceId: workspaceId() });
      D.toast('آزمون به‌صورت پیش‌نویس در فضای کاری شما ساخته شد.', 'success');
      await reload();
    })();
  }

  // -------------------------------------------------------------- publishing

  /** Publishes one of the teacher's own exams as a bank template. */
  function openPublish(exam, onDone) {
    const title = D.input({ value: exam.title || '' });
    const description = D.textarea({ rows: 2, value: exam.description || '' });
    const grade = D.input({ value: exam.grade || '' });
    const subject = D.input({ value: exam.subject || '' });
    const duration = D.input({ type: 'number', min: '0', value: String(exam.durationMinutes == null ? 0 : exam.durationMinutes) });
    const note = D.textarea({ rows: 2, placeholder: 'یادداشت برای همکاران (اختیاری)' });

    const modal = D.modal({
      title: 'انتشار در بانک آزمون همکاران',
      subtitle: exam.title,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => modal.close() }),
        D.button('انتشار', {
          onclick: () =>
            ctx().withBusy(null, async () => {
              const result = await client().post(wsPath('/shared-exams'), {
                examId: exam.id,
                title: title.value.trim(),
                description: description.value,
                grade: grade.value.trim(),
                subject: subject.value.trim(),
                durationMinutes: Number(duration.value) || 0,
                note: note.value.trim()
              });
              if (result && result.duplicateOf) {
                D.toast('همین محتوا از قبل در بانک همکاران هست؛ نسخه شما در بانک عمومی نمایش داده نمی‌شود.', 'warn');
              } else {
                D.toast('آزمون در بانک همکاران منتشر شد.', 'success');
              }
              modal.close();
              if (onDone) await onDone();
            })()
        })
      ]
    });
    D.append(modal.body, [
      ctx().infoBox('یک نسخه ثابت از این آزمون در بانک همکاران منتشر می‌شود. ویرایش بعدی آزمون، نسخه منتشرشده را تغییر نمی‌دهد؛ برای به‌روزرسانی، نسخه جدید منتشر کنید.'),
      D.field('عنوان در بانک', title),
      D.field('توضیح', description),
      D.field('پایه', grade),
      D.field('درس', subject),
      D.field('مدت (دقیقه)', duration),
      D.field('یادداشت برای همکاران', note)
    ]);
  }

  /** Offers the next version of a template the teacher already published. */
  async function openVersion(row) {
    let exams = [];
    try {
      exams = await client().get(wsPath('/exams'));
    } catch (error) {
      D.toast((error && error.message) || 'فهرست آزمون‌ها بارگذاری نشد.', 'error');
      return;
    }
    if (!exams.length) {
      D.toast('برای انتشار نسخه جدید، نخست یک آزمون بسازید.', 'error');
      return;
    }
    const preferred = exams.some((item) => item.id === row.sourceExamId) ? row.sourceExamId : exams[0].id;
    const examSelect = D.select(exams.map((item) => ({ value: item.id, label: item.title })), preferred);
    const note = D.textarea({ rows: 2, placeholder: 'چه چیزی در این نسخه تغییر کرده است؟' });
    const modal = D.modal({
      title: 'انتشار نسخه جدید',
      subtitle: row.title,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => modal.close() }),
        D.button('انتشار نسخه', {
          onclick: () =>
            ctx().withBusy(null, async () => {
              const result = await client().post('/shared-exams/' + row.id + '/versions', {
                workspaceId: workspaceId(),
                examId: examSelect.value,
                note: note.value.trim()
              });
              D.toast(
                'نسخه ' + U.faNum((result && result.currentVersion) || '') + ' منتشر شد و به دریافت‌کنندگان پیشنهاد می‌شود.',
                'success'
              );
              modal.close();
              await reload();
            })()
        })
      ]
    });
    D.append(modal.body, [
      ctx().infoBox('نسخه جدید فقط پیشنهاد می‌شود؛ آزمونی که همکاران در فضای کاری خود دارند تغییر نمی‌کند و خودشان تصمیم می‌گیرند آن را اعمال کنند یا نگه دارند.'),
      D.field('آزمون مبدأ', examSelect),
      D.field('یادداشت نسخه', note)
    ]);
  }

  async function withdraw(row) {
    const ok = await D.confirmDialog({
      title: 'خروج از بانک همکاران',
      message: 'آزمون «' + row.title + '» از بانک عمومی خارج شود؟',
      detail: 'نسخه‌های دریافتی همکاران حذف نمی‌شود؛ فقط این آزمون دیگر در بانک نمایش داده نمی‌شود.',
      danger: true,
      confirmText: 'خروج از بانک'
    });
    if (!ok) return;
    await ctx().withBusy(null, async () => {
      await client().post('/shared-exams/' + row.id + '/withdraw');
      D.toast('آزمون از بانک همکاران خارج شد.', 'success');
      await reload();
    })();
  }

  // ---------------------------------------------------------------- versions

  async function acceptVersion(copy) {
    const ok = await D.confirmDialog({
      title: 'اعمال نسخه ' + U.faNum(copy.pendingVersion),
      message: 'نسخه جدید آزمون «' + (copy.title || '') + '» اعمال شود؟',
      detail:
        'اگر آزمون شما پیش‌نویس و بدون شرکت‌کننده باشد همان آزمون به‌روزرسانی می‌شود؛ در غیر این صورت نسخه تازه به‌صورت پیش‌نویس جداگانه ساخته می‌شود تا سابقه و نمره‌ها دست‌نخورده بماند.',
      confirmText: 'اعمال نسخه'
    });
    if (!ok) return;
    await ctx().withBusy(null, async () => {
      const result = await client().post('/shared-exam-copies/' + copy.id + '/accept');
      D.toast(
        result && result.replaced ? 'نسخه جدید جای پیش‌نویس شما را گرفت.' : 'نسخه جدید به‌صورت یک پیش‌نویس تازه ساخته شد.',
        'success'
      );
      await reload();
    })();
  }

  async function dismissVersion(copy) {
    await ctx().withBusy(null, async () => {
      await client().post('/shared-exam-copies/' + copy.id + '/dismiss');
      D.toast('نسخه پیشنهادی رد شد؛ نسخه فعلی شما حفظ می‌شود.', 'success');
      await reload();
    })();
  }

  // ------------------------------------------------------------------ detail

  function contentTable(content) {
    const questions = (content && content.questions) || [];
    return D.dataTable({
      columns: [
        { title: '#', render: (item) => U.faNum(item.position) },
        { title: 'متن سؤال', render: (item) => String((item.payload && item.payload.text) || '').slice(0, 90) },
        { title: 'نوع', render: (item) => typeLabel(item.type) },
        { title: 'بارم', render: (item) => U.faNum(item.points) }
      ],
      rows: questions.map((item, index) => Object.assign({}, item, { position: index + 1 }))
    });
  }

  function drawDetail(modal, detail) {
    const copy = detail.copy;
    const nodes = [
      h(
        'div',
        { class: 'chip-row' },
        D.badge(detail.status === 'published' ? 'در بانک منتشرشده' : 'خارج از بانک', detail.status === 'published' ? 'green' : 'gray'),
        D.badge(U.faNum(detail.currentVersion || 1) + ' نسخه', 'violet'),
        D.badge(U.faNum(detail.questionCount) + ' سؤال', 'gray'),
        D.badge(U.faNum(detail.totalScore) + ' بارم', 'gray'),
        detail.durationMinutes ? D.badge(U.faNum(detail.durationMinutes) + ' دقیقه', 'gray') : null,
        D.badge(U.faNum(detail.importCount) + ' دریافت', 'gray'),
        detail.isOwner ? D.badge('منتشرشده توسط شما', 'violet') : null
      ),
      detail.description ? h('p', { class: 'muted', text: detail.description }) : null,
      detail.isOwner ? null : h('div', { class: 'btn-row' }, designerButton(detail.designerId)),
      copy && copy.pendingVersion
        ? ctx().infoBox(
            'نسخه ' +
              U.faNum(copy.pendingVersion) +
              ' این آزمون به شما پیشنهاد شده است؛ در بخش «نسخه‌های پیشنهادی» می‌توانید آن را اعمال یا رد کنید.'
          )
        : null,
      detail.content ? contentTable(detail.content) : ctx().infoBox('محتوای این نسخه در دسترس نیست.'),
      detail.isOwner && detail.versions && detail.versions.length
        ? h(
            'div',
            { class: 'card' },
            h('div', { class: 'card-head' }, h('h3', { text: 'نسخه‌های منتشرشده' })),
            D.dataTable({
              columns: [
                { title: 'نسخه', render: (item) => U.faNum(item.version) },
                { title: 'سؤال', render: (item) => U.faNum(item.questionCount) },
                { title: 'یادداشت', render: (item) => String(item.note || '').slice(0, 70) || '—' },
                { title: 'تاریخ', render: (item) => (item.createdAt ? U.formatDateTime(item.createdAt) : '—') }
              ],
              rows: detail.versions
            })
          )
        : null
    ];
    modal.body.textContent = '';
    D.append(modal.body, nodes);
  }

  async function openDetail(row) {
    const modal = D.modal({
      title: row.title,
      subtitle: [row.grade, row.subject].filter(Boolean).join(' · ') || 'آزمون بانک همکاران',
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => modal.close() })]
    });
    D.append(modal.body, [h('div', { class: 'loading', text: 'در حال بارگذاری جزئیات…' })]);
    try {
      const detail = await client().get('/shared-exams/' + row.id + '?workspaceId=' + encodeURIComponent(workspaceId()));
      drawDetail(modal, detail);
    } catch (error) {
      modal.body.textContent = '';
      D.append(modal.body, [ctx().errorBox((error && error.message) || 'جزئیات این آزمون بارگذاری نشد.')]);
    }
  }

  // ------------------------------------------------------------------- views

  function fillOptions(select, label, values, selected) {
    select.textContent = '';
    const first = document.createElement('option');
    first.value = '';
    first.textContent = label;
    select.appendChild(first);
    values.forEach((value) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = value;
      if (value === selected) option.selected = true;
      select.appendChild(option);
    });
  }

  function drawOffers(host, copies) {
    host.textContent = '';
    const pending = (copies || []).filter((copy) => copy.pendingVersion);
    if (!pending.length) return;
    host.appendChild(
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'نسخه‌های پیشنهادی' }), D.badge(U.faNum(pending.length) + ' پیشنهاد', 'orange')),
        h(
          'div',
          { class: 'list' },
          pending.map((copy) =>
            h(
              'div',
              { class: 'card', style: 'margin:0 0 10px' },
              h(
                'div',
                { class: 'card-head' },
                h('h3', { text: copy.title || 'آزمون دریافتی' }),
                D.badge('نسخه ' + U.faNum(copy.pendingVersion) + ' پیشنهاد شده', 'orange')
              ),
              h('p', { class: 'muted small', text: 'نسخه فعلی شما ' + U.faNum(copy.version) + ' است.' }),
              h(
                'div',
                { class: 'btn-row' },
                D.button('اعمال نسخه جدید', { small: true, onclick: () => acceptVersion(copy) }),
                D.button('نگه‌داشتن نسخه فعلی', { variant: 'ghost', small: true, onclick: () => dismissVersion(copy) })
              )
            )
          )
        )
      )
    );
  }

  function card(row) {
    const actions = [D.button('جزئیات', { variant: 'ghost', small: true, icon: 'eye', onclick: () => openDetail(row) })];
    if (row.mine) {
      actions.push(D.button('نسخه جدید', { variant: 'secondary', small: true, icon: 'publish', onclick: () => openVersion(row) }));
    } else if (row.imported) {
      actions.push(D.badge('دریافت‌شده', 'green'));
    } else {
      actions.push(D.button('دریافت در فضای کاری', { small: true, icon: 'download', onclick: () => importTemplate(row) }));
    }
    return h(
      'div',
      { class: 'card' },
      h(
        'div',
        { class: 'card-head' },
        h('h3', { text: row.title }),
        h(
          'div',
          { class: 'inline' },
          row.mine ? D.badge('منتشرشده توسط شما', 'violet') : null,
          D.badge(row.type === 'practice' ? 'تمرینی' : 'نمره‌دار', row.type === 'practice' ? 'gray' : 'green')
        )
      ),
      h('p', { class: 'muted small', text: [row.grade, row.subject].filter(Boolean).join(' · ') || 'بدون پایه و درس' }),
      row.description ? h('p', { class: 'game-card-description', text: row.description }) : null,
      h(
        'div',
        { class: 'designer-stats' },
        stat(row.questionCount, 'سؤال'),
        stat(row.totalScore, 'بارم'),
        stat(row.durationMinutes, 'دقیقه'),
        stat(row.importCount, 'دریافت')
      ),
      h('div', { class: 'btn-row', style: 'margin-top:10px' }, actions)
    );
  }

  function drawList(host, rows) {
    host.textContent = '';
    if (!rows.length) {
      host.appendChild(D.emptyState('آزمونی با این فیلترها در بانک نیست.', 'فیلترها را تغییر دهید یا خودتان نخستین آزمون را منتشر کنید.'));
      return;
    }
    const grid = h('div', { class: 'game-bank-grid' });
    rows.forEach((row) => grid.appendChild(card(row)));
    host.appendChild(grid);
  }

  function drawMine(host, rows) {
    host.textContent = '';
    if (!rows.length) {
      host.appendChild(
        D.emptyState('هنوز آزمونی در بانک همکاران منتشر نکرده‌اید.', 'در فهرست آزمون‌ها، با دکمهٔ «بانک همکاران» یک آزمون را منتشر کنید.')
      );
      return;
    }
    host.appendChild(
      D.dataTable({
        columns: [
          {
            title: 'آزمون',
            render: (row) =>
              h(
                'div',
                null,
                h('span', { class: 'row-title', text: row.title }),
                h('span', { class: 'sub', text: [row.grade, row.subject].filter(Boolean).join(' · ') || 'بدون پایه و درس' })
              )
          },
          {
            title: 'وضعیت',
            render: (row) => (row.status === 'published' ? D.badge('در بانک', 'green') : D.badge('خارج از بانک', 'gray'))
          },
          { title: 'نسخه', render: (row) => U.faNum(row.currentVersion || 1) },
          { title: 'سؤال', render: (row) => U.faNum(row.questionCount) },
          { title: 'دریافت', render: (row) => U.faNum(row.copies || 0) },
          {
            title: 'عملیات',
            render: (row) =>
              h(
                'div',
                { class: 'inline' },
                D.button('جزئیات', { variant: 'ghost', small: true, onclick: () => openDetail(row) }),
                D.button('نسخه جدید', { variant: 'ghost', small: true, onclick: () => openVersion(row) }),
                row.status === 'published'
                  ? D.button('خروج از بانک', { variant: 'ghost', small: true, onclick: () => withdraw(row) })
                  : null
              )
          }
        ],
        rows
      })
    );
  }

  async function render(body) {
    const filters = { text: '', grade: '', subject: '', sort: 'newest' };
    const offersHost = h('div');
    const listHost = h('div');
    const mineHost = h('div');
    const countBadge = D.badge('—', 'violet');
    let optionsFilled = false;

    const search = D.input({ placeholder: 'جست‌وجوی عنوان یا توضیح…' });
    const gradeSelect = D.select([{ value: '', label: 'همهٔ پایه‌ها' }], '');
    const subjectSelect = D.select([{ value: '', label: 'همهٔ درس‌ها' }], '');
    const sortSelect = D.select(
      [
        { value: 'newest', label: 'تازه‌ترین' },
        { value: 'popular', label: 'بیشترین دریافت' },
        { value: 'updated', label: 'آخرین به‌روزرسانی' }
      ],
      'newest'
    );

    function rememberOptions(rows) {
      const grades = [];
      const subjects = [];
      rows.forEach((row) => {
        if (row.grade && grades.indexOf(row.grade) < 0) grades.push(row.grade);
        if (row.subject && subjects.indexOf(row.subject) < 0) subjects.push(row.subject);
      });
      fillOptions(gradeSelect, 'همهٔ پایه‌ها', grades.sort(), filters.grade);
      fillOptions(subjectSelect, 'همهٔ درس‌ها', subjects.sort(), filters.subject);
      optionsFilled = true;
    }

    async function draw() {
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری بانک آزمون همکاران…' }));
      try {
        const query = new URLSearchParams();
        query.set('workspaceId', workspaceId());
        if (filters.text) query.set('text', filters.text);
        if (filters.grade) query.set('grade', filters.grade);
        if (filters.subject) query.set('subject', filters.subject);
        query.set('sort', filters.sort);
        const [rows, mine, copies] = await Promise.all([
          client().get('/shared-exams?' + query.toString()),
          client().get(wsPath('/shared-exams')),
          client().get(wsPath('/shared-exam-copies'))
        ]);
        if (!optionsFilled) rememberOptions(rows.concat(mine));
        countBadge.textContent = U.faNum(rows.length) + ' آزمون';
        drawOffers(offersHost, copies);
        drawList(listHost, rows);
        drawMine(mineHost, mine);
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(ctx().errorBox((error && error.message) || 'بارگذاری بانک آزمون همکاران ممکن نشد.'));
      }
    }

    search.addEventListener(
      'input',
      U.debounce(() => {
        filters.text = search.value.trim();
        draw();
      }, 300)
    );
    gradeSelect.addEventListener('change', () => {
      filters.grade = gradeSelect.value;
      draw();
    });
    subjectSelect.addEventListener('change', () => {
      filters.subject = subjectSelect.value;
      draw();
    });
    sortSelect.addEventListener('change', () => {
      filters.sort = sortSelect.value;
      draw();
    });

    ctx().setView(body, [
      ctx().pageHead('بانک آزمون همکاران', 'آزمون‌های منتشرشده معلمان دیگر را ببینید، نسخه‌ای مستقل بردارید و انتشارهای خودتان را مدیریت کنید.', [
        D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw() })
      ]),
      offersHost,
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'بانک آزمون' }), countBadge),
        h(
          'div',
          { class: 'filter-grid' },
          D.field('جستجو', search),
          D.field('پایه', gradeSelect),
          D.field('درس', subjectSelect),
          D.field('ترتیب', sortSelect)
        )
      ),
      listHost,
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'آزمون‌های منتشرشده من' })), mineHost)
    ]);
    await draw();
  }

  CM.colleagueExamBank = { render: render, openPublish: openPublish };
})(typeof window !== 'undefined' ? window : globalThis);
