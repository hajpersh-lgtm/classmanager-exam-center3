/*
 * Teacher workspace: classes and students.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const h = D.h;

  function subjectOptions() {
    const ws = CM.Service.getWorkspace();
    return [{ value: '', label: 'همه درس‌ها' }].concat(ws.subjects.map((s) => ({ value: s.name, label: s.name })));
  }

  function openClassForm(klass, onDone) {
    const workspace = CM.Service.getWorkspace();
    const name = D.input({ value: klass ? klass.name : '', placeholder: 'مثلاً ششم ب', required: true });
    const grade = D.select(S.GRADES.map((g) => ({ value: g, label: g })), klass ? klass.grade : 'ششم');
    const subject = D.select([{ value: '', label: 'بدون درس خاص' }].concat(workspace.subjects.map((s) => ({ value: s.name, label: s.name }))), klass ? klass.subject : '');
    const year = D.input({ value: klass ? klass.academicYear || '' : workspace.academicYear || '', placeholder: 'مثلاً ۱۴۰۵-۱۴۰۶' });
    const note = D.textarea({ value: klass ? klass.note || '' : '', rows: 2, placeholder: 'توضیح اختیاری' });
    const m = D.modal({
      title: klass ? 'ویرایش کلاس' : 'کلاس جدید',
      subtitle: 'کلاس، دانش‌آموزان و تخصیص‌ها را به هم متصل می‌کند.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button(klass ? 'ذخیره تغییرات' : 'ساخت کلاس', {
          onclick: async () => {
            try {
              if (!name.value.trim()) {
                D.toast('نام کلاس را وارد کنید.', 'error');
                name.focus();
                return;
              }
              D.setBusy(m.footer.querySelector('.btn-primary'), true);
              const payload = { name: name.value, grade: grade.value, subject: subject.value, academicYear: year.value, note: note.value };
              if (klass) CM.Service.updateClass(klass.id, payload);
              else CM.Service.createClass(payload);
              D.toast(klass ? 'کلاس به‌روزرسانی شد.' : 'کلاس ساخته شد.');
              m.close();
              if (onDone) onDone();
            } catch (err) {
              D.toast(err.message || 'ذخیره کلاس انجام نشد.', 'error');
              D.setBusy(m.footer.querySelector('.btn-primary'), false);
            }
          }
        })
      ]
    });
    D.append(m.body, [
      D.field('نام کلاس *', name),
      h('div', { class: 'form-grid' }, D.field('پایه تحصیلی', grade), D.field('درس اصلی', subject)),
      D.field('سال تحصیلی', year),
      D.field('یادداشت', note)
    ]);
  }

  CM.views.classes = {
    render(container) {
      const workspace = CM.Service.getWorkspace();
      container.appendChild(D.pageHead(
        'کلاس‌ها',
        'کلاس‌های فضای کاری «' + (workspace.name || '—') + '» را مدیریت کنید. هر تخصیص آزمون به یک کلاس متصل می‌شود.',
        [
          D.button('کلاس جدید', { icon: 'plus', onclick: () => openClassForm(null, () => CM.shell.refresh()) }),
          D.button('مدیریت دانش‌آموزان', { variant: 'secondary', icon: 'users', onclick: () => CM.shell.navigate('students') })
        ]
      ));

      const card = h('div', { class: 'card' });
      const head = h('div', { class: 'card-head' },
        h('h3', { text: 'فهرست کلاس‌ها' }),
        h('span', { class: 'muted small', id: 'class-count' })
      );
      const tableHost = h('div');
      card.appendChild(head);
      card.appendChild(tableHost);
      container.appendChild(card);

      function renderTable() {
        const classes = CM.Service.listClasses();
        document.getElementById('class-count').textContent = U.faNum(classes.length) + ' کلاس';
        tableHost.textContent = '';
        const rows = classes.map((klass) => {
          const nameCell = h('div', null,
            h('span', { class: 'row-title', text: klass.name }),
            klass.note ? h('span', { class: 'sub', text: klass.note }) : null
          );
          const actions = h('div', { class: 'btn-row' },
            D.button('دانش‌آموزان', { variant: 'ghost', small: true, onclick: () => CM.shell.navigate('students') }),
            D.iconButton('edit', 'ویرایش کلاس', () => openClassForm(klass, renderTable)),
            D.iconButton('trash', 'حذف کلاس', async () => {
              const ok = await D.confirmDialog({
                title: 'حذف کلاس',
                message: 'کلاس «' + klass.name + '» حذف شود؟',
                detail: 'اگر دانش‌آموز یا تخصیص فعال داشته باشد، حذف انجام نمی‌شود تا داده از بین نرود.',
                danger: true,
                confirmText: 'حذف کلاس'
              });
              if (!ok) return;
              try {
                CM.Service.deleteClass(klass.id);
                D.toast('کلاس حذف شد.');
                renderTable();
              } catch (err) {
                D.toast(err.message, 'error');
              }
            }, 'danger')
          );
          return [nameCell, klass.grade || '—', klass.subject || '—', U.faNum(klass.studentCount || 0), actions];
        });
        tableHost.appendChild(D.dataTable(['نام کلاس', 'پایه', 'درس', 'دانش‌آموز', 'عملیات'], rows, {
          empty: D.emptyState('هنوز کلاسی نساخته‌اید', 'برای شروع یک کلاس بسازید، سپس دانش‌آموزان را به آن اضافه کنید.', D.button('ساخت کلاس', { small: true, onclick: () => openClassForm(null, renderTable) }))
        }));
      }
      renderTable();
    }
  };

  function studentBadge(status) {
    return status === 'active' ? D.badge('فعال', 'green') : D.badge('غیرفعال', 'gray');
  }

  function openStudentForm(student, onDone) {
    const classes = CM.Service.listClasses();
    if (!classes.length) {
      D.toast('ابتدا یک کلاس بسازید.', 'error');
      CM.shell.navigate('classes');
      return;
    }
    const first = D.input({ value: student ? student.firstName : '', placeholder: 'نام', required: true });
    const last = D.input({ value: student ? student.lastName : '', placeholder: 'نام خانوادگی' });
    const code = D.input({ value: student ? student.studentCode : '', placeholder: 'خودکار: S-0001', dir: 'ltr' });
    const status = D.select([{ value: 'active', label: 'فعال' }, { value: 'inactive', label: 'غیرفعال' }], student ? student.status : 'active');
    const pin = D.input({ type: 'password', placeholder: student && student.pinHash ? 'برای تغییر رمز، مقدار جدید وارد کنید' : 'اختیاری — حداقل ۴ رقم', dir: 'ltr', autocomplete: 'new-password' });
    const classBoxes = classes.map((klass) => {
      const checked = student ? student.classIds.includes(klass.id) : classes.length === 1;
      return h('label', { class: 'check' },
        h('input', { type: 'checkbox', value: klass.id, checked: checked }),
        h('span', { text: klass.name + (klass.grade ? ' · ' + klass.grade : '') })
      );
    });
    const m = D.modal({
      title: student ? 'ویرایش دانش‌آموز' : 'دانش‌آموز جدید',
      subtitle: 'کد دانش‌آموزی، شناسه پایدار او برای ورود و پیگیری سابقه است.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button(student ? 'ذخیره تغییرات' : 'افزودن دانش‌آموز', {
          onclick: async () => {
            const classIds = Array.from(m.body.querySelectorAll('input[type=checkbox]:checked')).map((el) => el.value);
            if (!first.value.trim()) {
              D.toast('نام دانش‌آموز را وارد کنید.', 'error');
              first.focus();
              return;
            }
            if (!classIds.length) {
              D.toast('حداقل یک کلاس انتخاب کنید.', 'error');
              return;
            }
            const btn = m.footer.querySelector('.btn-primary');
            try {
              D.setBusy(btn, true);
              const payload = {
                firstName: first.value,
                lastName: last.value,
                studentCode: code.value,
                classIds: classIds,
                status: status.value
              };
              let saved;
              if (student) saved = CM.Service.updateStudent(student.id, payload);
              else saved = CM.Service.createStudent(payload);
              if (pin.value.trim()) {
                await CM.Service.applyStudentPin(saved.id, pin.value.trim());
              }
              D.toast(student ? 'اطلاعات دانش‌آموز ذخیره شد.' : 'دانش‌آموز اضافه شد.');
              m.close();
              if (onDone) onDone();
            } catch (err) {
              D.toast(err.message || 'ذخیره دانش‌آموز انجام نشد.', 'error');
              D.setBusy(btn, false);
            }
          }
        })
      ]
    });
    D.append(m.body, [
      h('div', { class: 'form-grid' }, D.field('نام *', first), D.field('نام خانوادگی', last)),
      h('div', { class: 'form-grid' }, D.field('کد دانش‌آموزی', code, 'اگر خالی بماند، کد یکتا به‌صورت خودکار ساخته می‌شود.'), D.field('وضعیت', status)),
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'کلاس‌ها *' }), h('div', null, classBoxes)),
      D.field('رمز ورود دانش‌آموز', pin, CM.auth.supportsPin() ? 'رمز به‌صورت هش PBKDF2 ذخیره می‌شود؛ متن ساده ذخیره نمی‌شود. ورود بدون رمز نیز ممکن است.' : 'در این مرورگر رمزگذاری امن در دسترس نیست؛ از ورود با کد دانش‌آموزی استفاده کنید.')
    ]);
  }

  function openHistory(student) {
    const report = CM.Service.buildReport({ studentId: student.id });
    const rows = report.rows.map((row) => [
      h('div', null, h('span', { class: 'row-title', text: row.examTitle }), h('span', { class: 'sub', text: row.className })),
      row.percentage == null ? '—' : U.faNum(row.percentage) + '٪',
      U.faNum(row.earned) + ' / ' + U.faNum(row.total),
      row.manualPending ? D.badge('در انتظار تصحیح', 'orange') : D.badge('تصحیح‌شده', 'green'),
      U.formatDateTime(row.submittedAt)
    ]);
    const m = D.modal({
      title: 'سابقه آزمون‌های ' + student.fullName,
      subtitle: 'کد دانش‌آموزی: ' + (student.studentCode || '—'),
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })]
    });
    D.append(m.body, [
      D.dataTable(['آزمون', 'درصد', 'نمره', 'وضعیت', 'تاریخ ارسال'], rows, {
        empty: D.emptyState('هنوز آزمونی ثبت نشده', 'پس از شرکت این دانش‌آموز در یک آزمون، سابقه اینجا نمایش داده می‌شود.')
      })
    ]);
  }

  function openImport(onDone) {
    const classes = CM.Service.listClasses();
    if (!classes.length) {
      D.toast('ابتدا یک کلاس بسازید.', 'error');
      return;
    }
    const classSelect = D.select(classes.map((c) => ({ value: c.id, label: c.name })), classes[0].id);
    const file = D.input({ type: 'file', accept: '.csv,text/csv' });
    const preview = h('div', { class: 'notice', text: 'فایل CSV با ستون‌های «کد دانش‌آموزی، نام و نام خانوادگی» (یا نام و نام خانوادگی در دو ستون جدا) را انتخاب کنید. ردیف عنوان اختیاری است.' });
    const resultHost = h('div');
    const importBtn = D.button('بررسی و افزودن', { variant: 'secondary', icon: 'upload', disabled: true });
    let parsedRows = [];
    file.addEventListener('change', async () => {
      preview.textContent = '';
      resultHost.textContent = '';
      parsedRows = [];
      importBtn.disabled = true;
      const f = file.files && file.files[0];
      if (!f) return;
      if (f.size > 2 * 1024 * 1024) {
        D.append(preview, D.notice('حجم فایل بیش از ۲ مگابایت است.', 'error'));
        return;
      }
      try {
        const text = await D.readFileText(f);
        parsedRows = CM.Service.parseStudentsCsv(text);
        if (!parsedRows.length) {
          D.append(preview, D.notice('هیچ ردیف معتبری در فایل پیدا نشد.', 'error'));
          return;
        }
        importBtn.disabled = false;
        const sample = parsedRows.slice(0, 4).map((r) => h('li', { text: (r.studentCode || '—') + ' · ' + (r.firstName || '') + ' ' + (r.lastName || '') }));
        D.append(preview, [
          D.notice(U.faNum(parsedRows.length) + ' ردیف خوانده شد. پیش از افزودن، نمونه را بررسی کنید.', 'ok'),
          h('ul', { class: 'small muted', style: { paddingRight: '18px' } }, sample)
        ]);
      } catch (err) {
        D.append(preview, D.notice('خواندن فایل ممکن نشد: ' + err.message, 'error'));
      }
    });
    importBtn.addEventListener('click', () => {
      try {
        const result = CM.Service.importStudents(parsedRows, { classId: classSelect.value });
        resultHost.textContent = '';
        resultHost.appendChild(D.notice(
          U.faNum(result.added) + ' دانش‌آموز اضافه شد' +
          (result.skipped ? ' · ' + U.faNum(result.skipped) + ' ردیف تکراری نادیده گرفته شد' : '') +
          (result.errors.length ? ' · ' + U.faNum(result.errors.length) + ' ردیف نامعتبر' : ''),
          result.added ? 'ok' : 'warn'
        ));
        if (result.errors.length) {
          resultHost.appendChild(h('div', { class: 'small muted', text: result.errors.slice(0, 5).map((e) => 'ردیف ' + U.faNum(e.row) + ': ' + e.message).join(' | ') }));
        }
        D.toast('ورود فهرست دانش‌آموزان انجام شد.');
        if (onDone) onDone();
      } catch (err) {
        D.toast(err.message, 'error');
      }
    });
    const m = D.modal({
      title: 'ورود فهرست دانش‌آموزان از CSV',
      subtitle: 'ردیف‌های تکراری (کد یا نام یکسان) اضافه نمی‌شوند.',
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() }), importBtn]
    });
    D.append(m.body, [D.field('کلاس مقصد', classSelect), D.field('فایل CSV', file), preview, resultHost]);
  }

  CM.views.students = {
    render(container) {
      const filters = { search: '', classId: '', status: '' };
      const classes = CM.Service.listClasses();
      container.appendChild(D.pageHead(
        'دانش‌آموزان',
        'دانش‌آموزان را ثبت، جست‌وجو و به کلاس‌ها متصل کنید. هر دانش‌آموز شناسه و کد پایدار دارد.',
        [
          D.button('دانش‌آموز جدید', { icon: 'plus', onclick: () => openStudentForm(null, () => CM.shell.refresh()) }),
          D.button('ورود از CSV', { variant: 'secondary', icon: 'upload', onclick: () => openImport(() => CM.shell.refresh()) }),
          D.button('خروجی CSV', { variant: 'ghost', icon: 'download', onclick: () => {
            D.downloadFile('xdars-students.csv', CM.Service.studentsCsv(filters), 'text/csv');
            D.toast('فهرست دانش‌آموزان آماده شد.');
          } }),
          D.button('خروجی JSON', { variant: 'ghost', icon: 'download', onclick: () => {
            D.downloadFile('xdars-students.json', JSON.stringify(CM.Service.studentsJson(filters), null, 2), 'application/json');
            D.toast('فهرست دانش‌آموزان به‌صورت JSON آماده شد.');
          } })
        ]
      ));

      const search = D.input({ placeholder: 'جست‌وجوی نام یا کد دانش‌آموزی…', 'aria-label': 'جست‌وجوی دانش‌آموز' });
      const classFilter = D.select([{ value: '', label: 'همه کلاس‌ها' }].concat(classes.map((c) => ({ value: c.id, label: c.name }))), '');
      const statusFilter = D.select([{ value: '', label: 'همه وضعیت‌ها' }, { value: 'active', label: 'فعال' }, { value: 'inactive', label: 'غیرفعال' }], '');
      const searchWrap = h('div', { class: 'search-wrap' }, D.icon('search', 16), search);
      const filterRow = h('div', { class: 'filters' }, searchWrap, classFilter, statusFilter);
      const tableHost = h('div');
      const countLabel = h('span', { class: 'muted small' });
      const card = h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'فهرست دانش‌آموزان' }), countLabel), tableHost);
      container.appendChild(filterRow);
      container.appendChild(card);

      function renderTable() {
        const students = CM.Service.listStudents(filters);
        countLabel.textContent = U.faNum(students.length) + ' دانش‌آموز';
        tableHost.textContent = '';
        const rows = students.map((student) => [
          h('span', { class: 'mono', text: student.studentCode || '—' }),
          h('div', null, h('span', { class: 'row-title', text: student.fullName }), student.pinHash ? h('span', { class: 'sub', text: 'ورود با رمز فعال' }) : null),
          h('span', { text: student.classNames.join('، ') || '—' }),
          studentBadge(student.status),
          h('div', { class: 'btn-row' },
            D.iconButton('eye', 'سابقه آزمون‌ها', () => openHistory(student)),
            D.iconButton('edit', 'ویرایش دانش‌آموز', () => openStudentForm(student, renderTable)),
            D.iconButton('trash', 'حذف دانش‌آموز', async () => {
              const ok = await D.confirmDialog({
                title: 'حذف دانش‌آموز',
                message: 'دانش‌آموز «' + student.fullName + '» حذف شود؟',
                detail: 'اگر سابقه آزمون داشته باشد حذف نمی‌شود؛ برای حفظ تاریخچه او را غیرفعال کنید.',
                danger: true,
                confirmText: 'حذف'
              });
              if (!ok) return;
              try {
                CM.Service.deleteStudent(student.id);
                D.toast('دانش‌آموز حذف شد.');
                renderTable();
              } catch (err) {
                D.toast(err.message, 'error');
              }
            }, 'danger')
          )
        ]);
        tableHost.appendChild(D.dataTable(['کد', 'نام و نام خانوادگی', 'کلاس‌ها', 'وضعیت', 'عملیات'], rows, {
          empty: D.emptyState('دانش‌آموزی با این فیلترها پیدا نشد', 'می‌توانید دانش‌آموز جدید اضافه کنید یا فیلترها را تغییر دهید.', D.button('دانش‌آموز جدید', { small: true, onclick: () => openStudentForm(null, renderTable) }))
        }));
      }

      const debounced = U.debounce(() => {
        filters.search = search.value;
        renderTable();
      }, 180);
      search.addEventListener('input', debounced);
      classFilter.addEventListener('change', () => {
        filters.classId = classFilter.value;
        renderTable();
      });
      statusFilter.addEventListener('change', () => {
        filters.status = statusFilter.value;
        renderTable();
      });
      renderTable();
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
