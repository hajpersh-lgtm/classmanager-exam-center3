/*
 * Teacher workspace: examination assignments to classes.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const h = D.h;

  function activeBadge(assignment) {
    return assignment.active ? D.badge('فعال', 'green') : D.badge('غیرفعال', 'gray');
  }

  function windowText(assignment) {
    const start = U.formatDateTime(assignment.startsAt);
    const due = assignment.dueAt ? U.formatDateTime(assignment.dueAt) : 'بدون مهلت';
    return h('div', null,
      h('span', { class: 'small', text: 'شروع: ' + start }),
      h('span', { class: 'sub', text: 'پایان: ' + due })
    );
  }

  function openAssignmentForm(assignment, onDone) {
    const exams = CM.Service.listExams({ status: 'published' }).filter((e) => (e.questions || []).length > 0);
    const classes = CM.Service.listClasses();
    if (!exams.length) {
      D.toast('آزمون منتشرشده‌ای با سؤال وجود ندارد. ابتدا یک آزمون را منتشر کنید.', 'error');
      CM.shell.navigate('exams');
      return;
    }
    if (!classes.length) {
      D.toast('ابتدا یک کلاس بسازید.', 'error');
      CM.shell.navigate('classes');
      return;
    }
    const examSelect = D.select(exams.map((e) => ({ value: e.id, label: e.title + ' · ' + U.faNum(e.questions.length) + ' سؤال · ' + U.faNum(e.totalScore) + ' نمره' })), assignment ? assignment.examId : exams[0].id);
    const classSelect = D.select(classes.map((c) => ({ value: c.id, label: c.name })), assignment ? assignment.classId : classes[0].id);
    const type = D.select(Object.keys(S.ASSIGNMENT_TYPES).map((k) => ({ value: k, label: S.ASSIGNMENT_TYPES[k] })), assignment ? assignment.type : 'graded');
    const startsAt = CM.datepicker.create({
      value: assignment ? assignment.startsAt : new Date().toISOString(),
      withTime: true,
      ariaLabel: 'شروع دسترسی'
    });
    const dueAt = CM.datepicker.create({
      value: assignment ? assignment.dueAt : null,
      withTime: true,
      ariaLabel: 'مهلت پایان'
    });
    const policy = D.select(Object.keys(S.DEADLINE_POLICIES).map((k) => ({ value: k, label: S.DEADLINE_POLICIES[k] })), assignment ? assignment.deadlinePolicy : 'auto_submit');
    const instructions = D.textarea({ value: assignment ? assignment.instructions || '' : '', rows: 3, placeholder: 'راهنمای شرکت در آزمون (اختیاری)' });
    const active = h('input', { type: 'checkbox', checked: assignment ? assignment.active : true });
    const m = D.modal({
      title: assignment ? 'ویرایش تخصیص' : 'تخصیص آزمون به کلاس',
      subtitle: 'فقط آزمون منتشرشده و دارای سؤال قابل تخصیص است. هر تخصیص به یک کلاس متصل می‌شود.',
      wide: true,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button(assignment ? 'ذخیره تغییرات' : 'ثبت تخصیص', {
          onclick: () => {
            // The picker keeps its last valid instant when the typed text stops
            // parsing, so validity is asked of the control itself: an invalid
            // edit must stop the save, never fall back to the old time.
            if (!startsAt.isValid()) {
              D.toast('تاریخ و ساعت شروع معتبر نیست؛ ابتدا آن را اصلاح کنید.', 'error');
              return;
            }
            if (!dueAt.isValid()) {
              D.toast('تاریخ و ساعت مهلت پایان معتبر نیست؛ ابتدا آن را اصلاح کنید.', 'error');
              return;
            }
            const startIso = startsAt.getValue();
            const dueIso = dueAt.getValue();
            if (!startIso) {
              D.toast('زمان شروع معتبر نیست.', 'error');
              return;
            }
            try {
              const payload = {
                examId: examSelect.value,
                classId: classSelect.value,
                type: type.value,
                startsAt: startIso,
                dueAt: dueIso,
                instructions: instructions.value,
                deadlinePolicy: policy.value,
                active: active.checked
              };
              if (assignment) CM.Service.updateAssignment(assignment.id, payload);
              else CM.Service.createAssignment(payload);
              D.toast(assignment ? 'تخصیص به‌روزرسانی شد.' : 'تخصیص ثبت شد.');
              m.close();
              if (onDone) onDone();
            } catch (err) {
              D.toast(err.message || 'ثبت تخصیص انجام نشد.', 'error');
            }
          }
        })
      ]
    });
    D.append(m.body, [
      D.field('آزمون *', examSelect),
      h('div', { class: 'form-grid' }, D.field('کلاس *', classSelect), D.field('نوع تخصیص', type)),
      h('div', { class: 'form-grid' },
        D.field('شروع دسترسی *', startsAt.el, 'تاریخ شمسی؛ ساعت به وقت محلی دستگاه ثبت می‌شود.'),
        D.field('مهلت پایان', dueAt.el, 'خالی یعنی بدون مهلت. زمان پایان باید بعد از شروع باشد.')
      ),
      D.field('سیاست پایان مهلت', policy, 'در حالت ارسال خودکار، پاسخ‌های دانش‌آموز در پایان زمان ثبت می‌شود.'),
      D.field('راهنمای دانش‌آموز', instructions),
      h('label', { class: 'check' }, active, h('span', { text: 'تخصیص فعال باشد (در پنل دانش‌آموز نمایش داده شود)' }))
    ]);
  }

  CM.views.assignments = {
    render(container) {
      const filters = { examId: '', classId: '', active: '' };
      const exams = CM.Service.listExams({});
      const classes = CM.Service.listClasses();
      container.appendChild(D.pageHead(
        'تخصیص آزمون',
        'آزمون منتشرشده را به کلاس متصل کنید. دانش‌آموز فقط تخصیص‌های فعال کلاس خود را می‌بیند.',
        [
          D.button('تخصیص جدید', { icon: 'plus', onclick: () => openAssignmentForm(null, () => CM.shell.refresh()) }),
          D.button('نتایج و تصحیح', { variant: 'secondary', icon: 'reports', onclick: () => CM.shell.navigate('reports') })
        ]
      ));

      const examFilter = D.select([{ value: '', label: 'همه آزمون‌ها' }].concat(exams.map((e) => ({ value: e.id, label: e.title }))), '');
      const classFilter = D.select([{ value: '', label: 'همه کلاس‌ها' }].concat(classes.map((c) => ({ value: c.id, label: c.name }))), '');
      const activeFilter = D.select([{ value: '', label: 'همه وضعیت‌ها' }, { value: 'true', label: 'فعال' }, { value: 'false', label: 'غیرفعال' }], '');
      const filterRow = h('div', { class: 'filters' }, examFilter, classFilter, activeFilter);
      const tableHost = h('div');
      const countLabel = h('span', { class: 'muted small' });
      container.appendChild(filterRow);
      container.appendChild(h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'تخصیص‌های ثبت‌شده' }), countLabel), tableHost));

      function renderTable() {
        const list = CM.Service.listAssignments({
          examId: filters.examId || undefined,
          classId: filters.classId || undefined,
          active: filters.active === '' ? undefined : filters.active === 'true'
        });
        countLabel.textContent = U.faNum(list.length) + ' تخصیص';
        tableHost.textContent = '';
        const rows = list.map((assignment) => {
          const stats = assignment.stats;
          const progress = h('div', null,
            h('div', { class: 'progress-row', style: { margin: 0 } },
              h('div', { class: 'progress-label' }, h('span', { text: U.faNum(stats.submitted) + ' از ' + U.faNum(stats.studentCount) + ' دانش‌آموز' }), h('span', { text: U.faNum(stats.completion) + '٪' })),
              h('div', { class: 'progress' }, h('span', { style: { width: Math.min(100, stats.completion) + '%' } }))
            ),
            h('span', { class: 'sub', text: stats.pending ? U.faNum(stats.pending) + ' در انتظار تصحیح' : 'بدون تصحیح معلق' })
          );
          const actions = h('div', { class: 'btn-row' },
            D.button('نتایج', { variant: 'ghost', small: true, onclick: () => {
              CM.uiState.reports = { examId: assignment.examId, classId: assignment.classId };
              CM.shell.navigate('reports');
            } }),
            D.iconButton('edit', 'ویرایش تخصیص', () => openAssignmentForm(assignment, renderTable)),
            assignment.active
              ? D.iconButton('x', 'غیرفعال کردن', async () => {
                  const ok = await D.confirmDialog({
                    title: 'غیرفعال کردن تخصیص',
                    message: 'این تخصیص از پنل دانش‌آموزان خارج شود؟',
                    detail: 'پاسخ‌برگ‌های ثبت‌شده و آزمون‌های در حال اجرا حفظ می‌شوند.',
                    confirmText: 'غیرفعال کن'
                  });
                  if (!ok) return;
                  try {
                    CM.Service.setAssignmentActive(assignment.id, false);
                    D.toast('تخصیص غیرفعال شد.');
                    renderTable();
                  } catch (err) {
                    D.toast(err.message, 'error');
                  }
                })
              : D.iconButton('check', 'فعال کردن', () => {
                  try {
                    CM.Service.setAssignmentActive(assignment.id, true);
                    D.toast('تخصیص فعال شد.');
                    renderTable();
                  } catch (err) {
                    D.toast(err.message, 'error');
                  }
                }),
            D.iconButton('trash', 'حذف تخصیص', async () => {
              const ok = await D.confirmDialog({
                title: 'حذف تخصیص',
                message: 'تخصیص آزمون «' + assignment.examTitle + '» برای کلاس «' + assignment.className + '» حذف شود؟',
                detail: 'این عملیات نرم است: تخصیص از فهرست حذف می‌شود اما پاسخ‌برگ‌ها و تاریخچه حفظ می‌شوند.',
                danger: true,
                confirmText: 'حذف تخصیص'
              });
              if (!ok) return;
              try {
                CM.Service.deleteAssignment(assignment.id);
                D.toast('تخصیص حذف شد.');
                renderTable();
              } catch (err) {
                D.toast(err.message, 'error');
              }
            }, 'danger')
          );
          return [
            h('div', null,
              h('span', { class: 'row-title', text: assignment.examTitle }),
              h('span', { class: 'sub', text: (S.ASSIGNMENT_TYPES[assignment.type] || assignment.type) + (assignment.examStatus === 'published' ? '' : ' · آزمون منتشر نشده') })
            ),
            h('span', { text: assignment.className }),
            windowText(assignment),
            h('div', { class: 'inline' }, activeBadge(assignment), D.badge(S.DEADLINE_POLICIES[assignment.deadlinePolicy] ? (assignment.deadlinePolicy === 'auto_submit' ? 'ارسال خودکار' : 'بستن در مهلت') : '—', 'gray')),
            progress,
            actions
          ];
        });
        tableHost.appendChild(D.dataTable(['آزمون / نوع', 'کلاس', 'بازه دسترسی', 'وضعیت', 'پیشرفت', 'عملیات'], rows, {
          empty: D.emptyState('هنوز تخصیصی ثبت نشده است', 'یک آزمون منتشرشده را به کلاس متصل کنید تا دانش‌آموزان آن را ببینند.', D.button('تخصیص جدید', { small: true, onclick: () => openAssignmentForm(null, renderTable) }))
        }));
      }

      examFilter.addEventListener('change', () => {
        filters.examId = examFilter.value;
        renderTable();
      });
      classFilter.addEventListener('change', () => {
        filters.classId = classFilter.value;
        renderTable();
      });
      activeFilter.addEventListener('change', () => {
        filters.active = activeFilter.value;
        renderTable();
      });
      renderTable();
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
