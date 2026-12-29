/*
 * Server mode — super admin: curriculum taxonomy.
 *
 * One editor for پایه‌ها، دروس، فصل‌ها، مباحث و رشته‌ها. Every write goes to
 * `/admin/taxonomy/*`, which records it in the audit trail and rewrites the
 * matching question references on a rename. Nothing is hard-deleted: an entry
 * is deactivated, so existing question-bank and exam references keep resolving.
 *
 * Deactivation is sensitive (it removes the entry from every teacher form) and
 * asks for the current password plus a reason; the server re-checks both.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const REAUTH_SCOPE = 'taxonomy.manage';
  const TABS = [
    { id: 'grades', label: 'پایه‌ها' },
    { id: 'subjects', label: 'دروس' },
    { id: 'chapters', label: 'فصل‌ها' },
    { id: 'topics', label: 'مباحث' },
    { id: 'fields', label: 'رشته‌ها' }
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

  function fa(value) {
    return U.faNum(Number(value) || 0);
  }

  function secureDeactivate(options) {
    return new Promise((resolve) => {
      const reason = D.textarea({ placeholder: 'دلیل غیرفعال‌سازی (در گزارش حسابرسی ثبت می‌شود)' });
      const password = D.input({ type: 'password', autocomplete: 'current-password' });
      const errorHost = h('div');
      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }
      const confirm = D.button('غیرفعال کن', {
        variant: 'danger'
      });
      confirm.addEventListener('click', ctx().withBusy(confirm, async () => {
            errorHost.textContent = '';
            const note = reason.value.trim();
            if (note.length < 3) {
              errorHost.appendChild(ctx().errorBox('دلیل غیرفعال‌سازی را بنویسید (حداقل ۳ نویسه).'));
              return;
            }
            if (!password.value) {
              errorHost.appendChild(ctx().errorBox('گذرواژهٔ فعلی مدیر کل را وارد کنید.'));
              return;
            }
            try {
              const grant = await client().post('/admin/reauth', { password: password.value, scope: REAUTH_SCOPE });
              const result = await client().patch(options.path, { active: false, reason: note }, {
                headers: { 'x-admin-reauth': grant && grant.token }
              });
              finish(result);
              m.close();
              D.toast('مورد انتخاب‌شده غیرفعال شد.', 'success');
            } catch (error) {
              errorHost.appendChild(ctx().errorBox((error && error.message) || 'غیرفعال‌سازی انجام نشد.'));
            }
          }));
      const m = D.modal({
        title: 'غیرفعال‌سازی ' + options.name,
        subtitle: 'این مورد از فرم‌های معلمان خارج می‌شود؛ سؤال‌ها و آزمون‌های موجود دست‌نخورده می‌مانند.',
        onClose: () => finish(null),
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), confirm]
      });
      D.append(m.body, [
        h('div', { class: 'notice notice-warn' }, h('span', { text: options.message })),
        D.field('دلیل (الزامی)', reason),
        D.field('گذرواژهٔ فعلی مدیر کل', password),
        errorHost
      ]);
    });
  }

  /** One generic form dialog; `fields` describes the controls. */
  function openForm(options) {
    const controls = {};
    const errorHost = h('div');
    const rows = options.fields.map((field) => {
      let control;
      if (field.type === 'select') {
        control = D.select(field.options || [], field.value == null ? '' : String(field.value));
      } else if (field.type === 'checkboxes') {
        control = h('div', { class: 'chip-row' },
          (field.options || []).map((option) => {
            const input = D.input({ type: 'checkbox', value: option.value });
            input.checked = Array.isArray(field.value) && field.value.indexOf(option.value) >= 0;
            input.dataset.value = option.value;
            return h('label', { class: 'chip', style: { cursor: 'pointer' } }, input, h('span', { text: ' ' + option.label }));
          })
        );
      } else {
        control = D.input({
          type: field.type === 'number' ? 'number' : 'text',
          value: field.value == null ? '' : String(field.value),
          dir: field.dir,
          min: field.min,
          max: field.max
        });
      }
      controls[field.key] = control;
      return D.field(field.label + (field.required ? ' *' : ''), control, field.hint);
    });

    const submit = D.button(options.submitLabel || 'ذخیره', {});
    submit.addEventListener('click', ctx().withBusy(submit, async () => {
          errorHost.textContent = '';
          const payload = {};
          options.fields.forEach((field) => {
            const control = controls[field.key];
            if (field.type === 'checkboxes') {
              payload[field.key] = Array.from(control.querySelectorAll('input[type="checkbox"]'))
                .filter((input) => input.checked)
                .map((input) => input.value);
              return;
            }
            const raw = control.value;
            if (field.type === 'number') {
              if (raw !== '') payload[field.key] = Number(raw);
              return;
            }
            if (field.nullable && raw === '') payload[field.key] = null;
            else payload[field.key] = raw;
          });
          try {
            await options.onSubmit(payload);
            m.close();
          } catch (error) {
            errorHost.appendChild(ctx().errorBox((error && error.message) || 'ذخیره انجام نشد.'));
          }
        }));
    const m = D.modal({
      title: options.title,
      footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), submit]
    });
    D.append(m.body, rows.concat([errorHost]));
  }

  function activeBadge(row) {
    return D.badge(row.active === false ? 'غیرفعال' : 'فعال', row.active === false ? 'gray' : 'green');
  }

  // ------------------------------------------------------------------- page

  async function render(body) {
    const host = h('div');
    const tabButtons = TABS.map((tab) =>
      D.button(tab.label, { variant: 'ghost', small: true, onclick: () => show(tab.id) })
    );
    let catalog = null;
    let active = 'grades';

    function paintTabs() {
      TABS.forEach((tab, index) => {
        tabButtons[index].className = 'btn btn-sm ' + (active === tab.id ? 'btn-secondary' : 'btn-ghost');
      });
    }

    async function reload() {
      const result = await client().get('/admin/taxonomy');
      catalog = result.catalog;
    }

    function show(tab) {
      active = tab;
      paintTabs();
      host.textContent = '';
      if (!catalog) return;
      if (tab === 'grades') renderGrades(host, catalog, reload, () => show('grades'));
      else if (tab === 'subjects') renderSubjects(host, catalog, reload, () => show('subjects'));
      else if (tab === 'chapters') renderChapters(host, catalog, reload, () => show('chapters'));
      else if (tab === 'topics') renderTopics(host, catalog, reload, () => show('topics'));
      else renderFields(host, catalog, reload, () => show('fields'));
    }

    ctx().setView(body, [
      ctx().pageHead('مدیریت برنامهٔ درسی', 'پایه‌ها، دروس، فصل‌ها، مباحث و رشته‌ها؛ هر تغییر در گزارش حسابرسی ثبت می‌شود.', [
        h('div', { class: 'inline' }, tabButtons)
      ]),
      h('div', { class: 'notice' },
        h('span', { text: 'حذف قطعی وجود ندارد؛ غیرفعال‌سازی یک مورد، ارجاع سؤال‌ها و آزمون‌های موجود را حفظ می‌کند.' })),
      host
    ]);

    try {
      await reload();
      show(active);
    } catch (error) {
      host.textContent = '';
      host.appendChild(ctx().errorBox((error && error.message) || 'بارگذاری برنامهٔ درسی ممکن نشد.'));
    }
  }

  async function save(path, method, payload, message, reload, redraw) {
    try {
      await client()[method](path, payload);
      D.toast(message, 'success');
      await reload();
      redraw();
    } catch (error) {
      D.toast((error && error.message) || 'ذخیره انجام نشد.', 'error');
    }
  }

  async function toggleActive(path, row, reload, redraw) {
    if (row.active === false) {
      await save(path, 'patch', { active: true }, 'مورد فعال شد.', reload, redraw);
      return;
    }
    const result = await secureDeactivate({
      name: row.name,
      message: 'این مورد از فهرست انتخاب معلمان خارج می‌شود.',
      path
    });
    if (result) {
      await reload();
      redraw();
    }
  }

  function actionCell(row, path, reload, redraw, onEdit) {
    return h('div', { class: 'inline' },
      D.button('ویرایش', { variant: 'ghost', small: true, icon: 'edit', onclick: onEdit }),
      D.button(row.active === false ? 'فعال‌سازی' : 'غیرفعال', {
        variant: 'ghost',
        small: true,
        icon: row.active === false ? 'check' : 'x',
        onclick: () => toggleActive(path, row, reload, redraw)
      }));
  }

  // ----------------------------------------------------------------- grades

  function renderGrades(host, catalog, reload, redraw) {
    const add = D.button('افزودن پایه', {
      variant: 'primary',
      small: true,
      icon: 'plus',
      onclick: () =>
        openForm({
          title: 'افزودن پایه',
          fields: [
            { key: 'name', label: 'نام پایه', required: true },
            { key: 'level', label: 'مقطع', value: 'عمومی' },
            { key: 'position', label: 'ترتیب', type: 'number', value: 500 }
          ],
          onSubmit: (payload) => save('/admin/taxonomy/grades', 'post', payload, 'پایه افزوده شد.', reload, redraw)
        })
    });
    host.appendChild(
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'پایه‌های تحصیلی' }), add),
        D.dataTable({
          columns: [
            { title: 'نام', render: (row) => row.name },
            { title: 'مقطع', render: (row) => row.level || '—' },
            { title: 'ترتیب', render: (row) => fa(row.position) },
            { title: 'وضعیت', render: (row) => activeBadge(row) },
            {
              title: 'اقدام',
              render: (row) =>
                actionCell(row, '/admin/taxonomy/grades/' + encodeURIComponent(row.id), reload, redraw, () =>
                  openForm({
                    title: 'ویرایش پایه',
                    fields: [
                      { key: 'name', label: 'نام پایه', required: true, value: row.name },
                      { key: 'level', label: 'مقطع', value: row.level },
                      { key: 'position', label: 'ترتیب', type: 'number', value: row.position }
                    ],
                    onSubmit: (payload) =>
                      save('/admin/taxonomy/grades/' + encodeURIComponent(row.id), 'patch', payload, 'پایه ویرایش شد.', reload, redraw)
                  })
                )
            }
          ],
          rows: catalog.grades || []
        })
      )
    );
  }

  // --------------------------------------------------------------- subjects

  function renderSubjects(host, catalog, reload, redraw) {
    const gradeOptions = (catalog.grades || []).map((grade) => ({ value: grade.id, label: grade.name }));
    const add = D.button('افزودن درس', {
      variant: 'primary',
      small: true,
      icon: 'plus',
      onclick: () =>
        openForm({
          title: 'افزودن درس',
          fields: [
            { key: 'name', label: 'نام درس', required: true },
            { key: 'position', label: 'ترتیب', type: 'number', value: 500 },
            { key: 'gradeIds', label: 'پایه‌های مرتبط', type: 'checkboxes', options: gradeOptions }
          ],
          onSubmit: (payload) => save('/admin/taxonomy/subjects', 'post', payload, 'درس افزوده شد.', reload, redraw)
        })
    });
    host.appendChild(
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'دروس' }), add),
        D.dataTable({
          columns: [
            { title: 'نام', render: (row) => row.name },
            { title: 'ترتیب', render: (row) => fa(row.position) },
            { title: 'وضعیت', render: (row) => activeBadge(row) },
            {
              title: 'اقدام',
              render: (row) =>
                actionCell(row, '/admin/taxonomy/subjects/' + encodeURIComponent(row.id), reload, redraw, () =>
                  openForm({
                    title: 'ویرایش درس',
                    fields: [
                      { key: 'name', label: 'نام درس', required: true, value: row.name },
                      { key: 'position', label: 'ترتیب', type: 'number', value: row.position }
                    ],
                    onSubmit: (payload) =>
                      save('/admin/taxonomy/subjects/' + encodeURIComponent(row.id), 'patch', payload, 'درس ویرایش شد.', reload, redraw)
                  })
                )
            }
          ],
          rows: catalog.subjects || []
        })
      )
    );
  }

  // --------------------------------------------------------------- chapters

  function renderChapters(host, catalog, reload, redraw) {
    const subjectOptions = (catalog.subjects || []).map((subject) => ({ value: subject.id, label: subject.name }));
    const gradeOptions = [{ value: '', label: 'بدون پایه' }].concat(
      (catalog.grades || []).map((grade) => ({ value: grade.id, label: grade.name }))
    );
    const add = D.button('افزودن فصل', {
      variant: 'primary',
      small: true,
      icon: 'plus',
      onclick: () =>
        openForm({
          title: 'افزودن فصل',
          fields: [
            { key: 'subjectId', label: 'درس', type: 'select', required: true, options: subjectOptions },
            { key: 'gradeId', label: 'پایه', type: 'select', nullable: true, options: gradeOptions },
            { key: 'name', label: 'نام فصل', required: true },
            { key: 'position', label: 'ترتیب', type: 'number', value: 500 }
          ],
          onSubmit: (payload) => save('/admin/taxonomy/chapters', 'post', payload, 'فصل افزوده شد.', reload, redraw)
        })
    });
    host.appendChild(
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'فصل‌ها' }), add),
        D.dataTable({
          columns: [
            { title: 'درس', render: (row) => row.subject || '—' },
            { title: 'پایه', render: (row) => row.grade || '—' },
            { title: 'نام', render: (row) => row.name },
            { title: 'ترتیب', render: (row) => fa(row.position) },
            { title: 'وضعیت', render: (row) => activeBadge(row) },
            {
              title: 'اقدام',
              render: (row) =>
                actionCell(row, '/admin/taxonomy/chapters/' + encodeURIComponent(row.id), reload, redraw, () =>
                  openForm({
                    title: 'ویرایش فصل',
                    fields: [
                      { key: 'name', label: 'نام فصل', required: true, value: row.name },
                      { key: 'position', label: 'ترتیب', type: 'number', value: row.position }
                    ],
                    onSubmit: (payload) =>
                      save('/admin/taxonomy/chapters/' + encodeURIComponent(row.id), 'patch', payload, 'فصل ویرایش شد.', reload, redraw)
                  })
                )
            }
          ],
          rows: catalog.chapters || []
        })
      )
    );
  }

  // ----------------------------------------------------------------- topics

  function renderTopics(host, catalog, reload, redraw) {
    const subjectOptions = [{ value: '', label: 'بدون درس' }].concat(
      (catalog.subjects || []).map((subject) => ({ value: subject.id, label: subject.name }))
    );
    const add = D.button('افزودن مبحث', {
      variant: 'primary',
      small: true,
      icon: 'plus',
      onclick: () =>
        openForm({
          title: 'افزودن مبحث',
          fields: [
            { key: 'subjectId', label: 'درس', type: 'select', nullable: true, options: subjectOptions },
            { key: 'name', label: 'نام مبحث', required: true }
          ],
          onSubmit: (payload) => save('/admin/taxonomy/topics', 'post', payload, 'مبحث افزوده شد.', reload, redraw)
        })
    });
    host.appendChild(
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'مباحث' }), add),
        D.dataTable({
          columns: [
            { title: 'درس', render: (row) => row.subject || 'عمومی' },
            { title: 'نام', render: (row) => row.name },
            { title: 'وضعیت', render: (row) => activeBadge(row) },
            {
              title: 'اقدام',
              render: (row) =>
                actionCell(row, '/admin/taxonomy/topics/' + encodeURIComponent(row.id), reload, redraw, () =>
                  openForm({
                    title: 'ویرایش مبحث',
                    fields: [{ key: 'name', label: 'نام مبحث', required: true, value: row.name }],
                    onSubmit: (payload) =>
                      save('/admin/taxonomy/topics/' + encodeURIComponent(row.id), 'patch', payload, 'مبحث ویرایش شد.', reload, redraw)
                  })
                )
            }
          ],
          rows: catalog.topics || []
        })
      )
    );
  }

  // ----------------------------------------------------------------- fields

  function renderFields(host, catalog, reload, redraw) {
    const add = D.button('افزودن رشته', {
      variant: 'primary',
      small: true,
      icon: 'plus',
      onclick: () =>
        openForm({
          title: 'افزودن رشته',
          fields: [
            { key: 'name', label: 'نام رشته', required: true },
            { key: 'branch', label: 'شاخه', value: 'نظری' },
            { key: 'position', label: 'ترتیب', type: 'number', value: 900 }
          ],
          onSubmit: (payload) => save('/admin/taxonomy/fields', 'post', payload, 'رشته افزوده شد.', reload, redraw)
        })
    });
    host.appendChild(
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'رشته‌ها' }), add),
        D.dataTable({
          columns: [
            { title: 'نام', render: (row) => row.name },
            { title: 'شاخه', render: (row) => row.branch || '—' },
            { title: 'ترتیب', render: (row) => fa(row.position) },
            { title: 'وضعیت', render: (row) => activeBadge(row) },
            {
              title: 'اقدام',
              render: (row) =>
                actionCell(row, '/admin/taxonomy/fields/' + encodeURIComponent(row.id), reload, redraw, () =>
                  openForm({
                    title: 'ویرایش رشته',
                    fields: [
                      { key: 'name', label: 'نام رشته', required: true, value: row.name },
                      { key: 'branch', label: 'شاخه', value: row.branch },
                      { key: 'position', label: 'ترتیب', type: 'number', value: row.position }
                    ],
                    onSubmit: (payload) =>
                      save('/admin/taxonomy/fields/' + encodeURIComponent(row.id), 'patch', payload, 'رشته ویرایش شد.', reload, redraw)
                  })
                )
            }
          ],
          rows: catalog.fields || []
        })
      )
    );
  }

  CM.superAdminTaxonomy = { render: render };
})(typeof window !== 'undefined' ? window : globalThis);
