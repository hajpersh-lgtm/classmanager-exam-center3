/*
 * Teacher game assignments and analytics.
 *
 * The list shows active/scheduled/completed/archived assignments; the report
 * shows participation and score metrics computed by the server from persisted
 * attempts only, and opens any student's full result.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const listFilter = { status: '' };
  const reportFilter = { status: '', sort: 'name', search: '' };

  function client() {
    return CM.serverCtx.state.client;
  }

  function workspaceId() {
    return CM.serverCtx.state.workspaceId;
  }

  function statusBadge(status) {
    if (status === 'active') return D.badge('فعال', 'green');
    if (status === 'scheduled') return D.badge('زمان‌بندی‌شده', 'violet');
    if (status === 'completed') return D.badge('پایان‌یافته', 'gray');
    if (status === 'archived') return D.badge('بایگانی', 'gray');
    return D.badge(status || '—', 'gray');
  }

  function percent(value) {
    return value == null ? '—' : U.faNum(value) + '٪';
  }

  function score(value, max) {
    if (value == null) return '—';
    return U.faNum(value) + (max != null ? ' / ' + U.faNum(max) : '');
  }

  // ------------------------------------------------------------- edit dialog

  function openEdit(assignment, onSaved) {
    // The Jalali picker reads and writes the device's local clock. Formatting a
    // stored instant through toISOString() would show UTC (3:30 behind Iran)
    // and shift the assignment's window on save, so the raw value is handed
    // over and the picker reads it in local time.
    const startInput = CM.datepicker.create({ withTime: true, value: assignment.startAt || null, ariaLabel: 'شروع تخصیص' });
    const endInput = CM.datepicker.create({ withTime: true, value: assignment.endAt || null, ariaLabel: 'پایان تخصیص' });
    const attemptsInput = D.input({ type: 'number', min: '1', max: '10', value: String(assignment.maxAttempts || 1) });
    const replayInput = h('input', { type: 'checkbox', checked: assignment.allowReplay === true });
    const limitInput = D.input({ type: 'number', min: '0', max: '7200', value: String(assignment.timeLimitSeconds || 0) });
    const instructionsInput = D.textarea({ rows: 3, value: assignment.instructions || '' });
    const statusSelect = D.select([
      { value: 'scheduled', label: 'زمان‌بندی‌شده' },
      { value: 'active', label: 'فعال' },
      { value: 'completed', label: 'پایان‌یافته' }
    ], assignment.status === 'scheduled' ? 'scheduled' : assignment.status === 'completed' ? 'completed' : 'active');
    const errorHost = h('div');
    const modal = D.modal({
      title: 'ویرایش تخصیص: ' + assignment.title,
      wide: true,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => modal.close() }),
        D.button('ذخیره', { icon: 'check', onclick: () => save() })
      ]
    });
    async function save() {
      errorHost.textContent = '';
      // Same rule as every other dated form: an unparsable typed time stops the
      // save instead of quietly reusing the previously valid instant.
      if (!startInput.isValid()) {
        errorHost.appendChild(D.notice('تاریخ و ساعت شروع معتبر نیست؛ ابتدا آن را اصلاح کنید.', 'error'));
        return;
      }
      if (!endInput.isValid()) {
        errorHost.appendChild(D.notice('تاریخ و ساعت پایان معتبر نیست؛ ابتدا آن را اصلاح کنید.', 'error'));
        return;
      }
      try {
        await client().patch('/game-assignments/' + assignment.id, {
          startAt: startInput.getValue(),
          endAt: endInput.getValue(),
          maxAttempts: Number(attemptsInput.value) || 1,
          allowReplay: replayInput.checked,
          timeLimitSeconds: Number(limitInput.value) > 0 ? Number(limitInput.value) : null,
          instructions: instructionsInput.value.trim(),
          status: statusSelect.value
        });
        D.toast('تخصیص به‌روزرسانی شد.', 'success');
        modal.close();
        if (onSaved) onSaved();
      } catch (error) {
        errorHost.appendChild(D.notice(error.message || 'ذخیره انجام نشد.', 'error'));
      }
    }
    D.append(modal.body, [
      errorHost,
      h('div', { class: 'form-grid' },
        D.field('شروع', startInput.el, 'تاریخ شمسی؛ ساعت به وقت محلی دستگاه است.'),
        D.field('پایان', endInput.el, 'تاریخ شمسی؛ ساعت به وقت محلی دستگاه است.'),
        D.field('حداکثر تلاش', attemptsInput),
        D.field('محدودیت زمانی (ثانیه)', limitInput),
        D.field('وضعیت', statusSelect)
      ),
      h('label', { class: 'check' }, replayInput, h('span', { text: 'اجازهٔ بازی دوباره' })),
      D.field('دستور تخصیص', instructionsInput)
    ]);
  }

  // ---------------------------------------------------------------- list view

  async function render(body) {
    CM.serverCtx.setView(body, [h('div', { class: 'loading', text: 'در حال بارگذاری تخصیص‌های بازی…' })]);
    let rows;
    try {
      rows = await client().get('/workspaces/' + workspaceId() + '/game-assignments' + (listFilter.status ? '?status=' + listFilter.status : ''));
    } catch (error) {
      CM.serverCtx.setView(body, [CM.serverCtx.errorBox(error.message)]);
      return;
    }

    const statusSelect = D.select([
      { value: '', label: 'همهٔ تخصیص‌های فعال' },
      { value: 'active', label: 'فعال' },
      { value: 'scheduled', label: 'زمان‌بندی‌شده' },
      { value: 'completed', label: 'پایان‌یافته' },
      { value: 'archived', label: 'بایگانی' }
    ], listFilter.status);
    statusSelect.addEventListener('change', () => {
      listFilter.status = statusSelect.value;
      render(body);
    });

    const children = [
      CM.serverCtx.pageHead('تخصیص بازی‌ها', 'بازی‌های منتشرشده برای کلاس‌ها و دانش‌آموزان، با وضعیت مشارکت', [
        D.button('بانک بازی', { variant: 'secondary', icon: 'games', onclick: () => CM.serverCtx.renderTeacher('games') })
      ]),
      h('div', { class: 'card' }, h('div', { class: 'filter-grid' }, D.field('وضعیت', statusSelect)))
    ];

    if (!rows.length) {
      children.push(D.emptyState('تخصیصی در این وضعیت نیست.', 'از بانک بازی، یک بازی منتشرشده را به کلاس تخصیص دهید.'));
      CM.serverCtx.setView(body, children);
      return;
    }

    const table = D.dataTable({
      columns: [
        {
          title: 'بازی',
          render: (row) => h('div', null,
            h('strong', { text: row.title }),
            h('div', { class: 'muted tiny', text: [row.typeLabel, row.subject, row.grade].filter(Boolean).join(' · ') })
          )
        },
        { title: 'وضعیت', render: (row) => statusBadge(row.status) },
        { title: 'دانش‌آموز', render: (row) => U.faNum(row.assignedCount) },
        { title: 'شروع‌کرده', render: (row) => U.faNum(row.startedCount) },
        { title: 'تمام‌کرده', render: (row) => U.faNum(row.completedCount) },
        { title: 'پایان', render: (row) => (row.endAt ? U.formatDateTime(row.endAt) : '—') },
        {
          title: '',
          render: (row) => h('div', { class: 'inline' },
            D.button('گزارش', { variant: 'secondary', small: true, icon: 'chart', onclick: () => showReport(body, row) }),
            D.button('ویرایش', { variant: 'ghost', small: true, icon: 'edit', onclick: () => openEdit(row, () => render(body)) }),
            D.button('بایگانی', { variant: 'ghost', small: true, icon: 'archive', onclick: () => archive(row, () => render(body)) })
          )
        }
      ],
      rows: rows
    });
    children.push(table);
    CM.serverCtx.setView(body, children);
  }

  async function archive(row, done) {
    const ok = await D.confirmDialog({
      title: 'بایگانی تخصیص',
      message: 'تخصیص «' + row.title + '» بایگانی شود؟ نتایج ثبت‌شده حذف نمی‌شوند.',
      confirmText: 'بایگانی',
      danger: true
    });
    if (!ok) return;
    try {
      await client().del('/game-assignments/' + row.id);
      D.toast('تخصیص بایگانی شد.', 'success');
      done();
    } catch (error) {
      D.toast(error.message, 'error');
    }
  }

  // -------------------------------------------------------------- report view

  async function showReport(body, assignment) {
    CM.serverCtx.setView(body, [h('div', { class: 'loading', text: 'در حال محاسبهٔ گزارش…' })]);
    const params = [];
    if (reportFilter.status) params.push('status=' + encodeURIComponent(reportFilter.status));
    if (reportFilter.sort) params.push('sort=' + encodeURIComponent(reportFilter.sort));
    if (reportFilter.search) params.push('search=' + encodeURIComponent(reportFilter.search));
    let report;
    try {
      report = await client().get('/game-assignments/' + assignment.id + '/report' + (params.length ? '?' + params.join('&') : ''));
    } catch (error) {
      CM.serverCtx.setView(body, [CM.serverCtx.errorBox(error.message)]);
      return;
    }
    const summary = report.summary || {};

    const back = D.button('بازگشت به تخصیص‌ها', { variant: 'ghost', icon: 'arrowRight', onclick: () => render(body) });
    const exportButton = D.button('خروجی CSV', { variant: 'secondary', icon: 'download', onclick: () => {
      const rows = [['دانش‌آموز', 'کد', 'کلاس', 'وضعیت', 'تلاش‌ها', 'آخرین امتیاز', 'بهترین امتیاز', 'حداکثر', 'زمان (ثانیه)']];
      (report.students || []).forEach((row) => {
        rows.push([row.studentName, row.studentCode, row.className, row.status, row.attempts, row.latestScore == null ? '' : row.latestScore, row.bestScore == null ? '' : row.bestScore, row.maxScore, row.durationSeconds == null ? '' : row.durationSeconds]);
      });
      D.downloadFile('game-report-' + assignment.id.slice(0, 8) + '.csv', U.toCsv(rows), 'text/csv');
    } });

    const statusFilter = D.select([
      { value: '', label: 'همهٔ دانش‌آموزان' },
      { value: 'completed', label: 'تمام‌کرده' },
      { value: 'in_progress', label: 'در حال بازی' },
      { value: 'not_started', label: 'شرکت‌نکرده' }
    ], reportFilter.status);
    statusFilter.addEventListener('change', () => { reportFilter.status = statusFilter.value; showReport(body, assignment); });
    const sortFilter = D.select([
      { value: 'name', label: 'ترتیب نام' },
      { value: 'score_desc', label: 'بیشترین امتیاز' },
      { value: 'score_asc', label: 'کمترین امتیاز' },
      { value: 'duration_desc', label: 'بیشترین زمان' }
    ], reportFilter.sort);
    sortFilter.addEventListener('change', () => { reportFilter.sort = sortFilter.value; showReport(body, assignment); });
    const searchInput = D.input({ value: reportFilter.search, placeholder: 'جستجوی دانش‌آموز…' });
    let searchTimer = null;
    searchInput.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { reportFilter.search = searchInput.value.trim(); showReport(body, assignment); }, 350);
    });

    const stats = h('div', { class: 'stat-grid' },
      D.statCard('تخصیص‌یافته', U.faNum(summary.assigned || 0), 'دانش‌آموز کلاس‌های انتخابی', 'users', 'violet'),
      D.statCard('شروع‌کرده', U.faNum(summary.started || 0), percent(summary.participationRate) + ' مشارکت', 'play', 'orange'),
      D.statCard('تمام‌کرده', U.faNum(summary.completed || 0), percent(summary.completionRate) + ' تکمیل', 'check', 'green'),
      D.statCard('شرکت‌نکرده', U.faNum(summary.notParticipated || 0), 'بدون تلاش ثبت‌شده', 'users', 'gray'),
      report.scoreless
        ? D.statCard('امتیاز', 'بدون امتیاز', 'این بازی امتیاز ندارد', 'chart', 'gray')
        : D.statCard('میانگین امتیاز', summary.averageScore == null ? '—' : U.faNum(summary.averageScore), summary.averagePercent == null ? '' : percent(summary.averagePercent) + ' از حداکثر', 'chart', 'violet'),
      report.scoreless
        ? null
        : D.statCard('بیشترین', summary.highestScore == null ? '—' : U.faNum(summary.highestScore), 'کمترین: ' + (summary.lowestScore == null ? '—' : U.faNum(summary.lowestScore)), 'star', 'green'),
      D.statCard('میانگین زمان', summary.averageDurationSeconds == null ? '—' : U.formatClock(summary.averageDurationSeconds), 'دقیقه:ثانیه', 'clock', 'orange')
    );

    const stageTable = D.dataTable({
      columns: [
        { title: 'مرحله', render: (row) => row.prompt || row.stageId },
        { title: 'تلاش‌ها', render: (row) => U.faNum(row.attempts) },
        { title: 'پاسخ‌داده', render: (row) => U.faNum(row.answered) },
        { title: 'درست', render: (row) => U.faNum(row.correct) },
        { title: 'درصد درست', render: (row) => percent(row.rate) }
      ],
      rows: report.stagePerformance || [],
      empty: D.emptyState('هنوز نتیجه‌ای برای تحلیل مرحله‌ها ثبت نشده است.', '')
    });

    const studentsTable = D.dataTable({
      columns: [
        { title: 'دانش‌آموز', render: (row) => h('div', null, h('strong', { text: row.studentName }), h('div', { class: 'muted tiny', text: row.studentCode || '' })) },
        { title: 'کلاس', render: (row) => row.className || '—' },
        {
          title: 'وضعیت',
          render: (row) => (row.status === 'completed' ? D.badge('تمام‌کرده', 'green') : row.status === 'in_progress' ? D.badge('در حال بازی', 'orange') : D.badge('شرکت‌نکرده', 'gray'))
        },
        { title: 'تلاش‌ها', render: (row) => U.faNum(row.attempts) },
        { title: 'آخرین امتیاز', render: (row) => score(row.latestScore, row.maxScore) },
        { title: 'بهترین', render: (row) => (row.bestScore == null ? '—' : U.faNum(row.bestScore)) },
        { title: 'زمان', render: (row) => (row.durationSeconds == null ? '—' : U.formatClock(row.durationSeconds)) },
        { title: 'پایان', render: (row) => (row.completedAt ? U.formatDateTime(row.completedAt) : '—') },
        {
          title: '',
          render: (row) => (row.attemptId ? D.button('جزئیات', { variant: 'ghost', small: true, icon: 'eye', onclick: () => openResult(row.attemptId) }) : '')
        }
      ],
      rows: report.students || [],
      empty: D.emptyState('دانش‌آموزی با این فیلتر پیدا نشد.', '')
    });

    CM.serverCtx.setView(body, [
      h('div', { class: 'page-head' },
        h('div', null,
          h('h2', { text: 'گزارش بازی: ' + report.assignment.title }),
          h('p', { class: 'muted', text: [report.assignment.typeLabel, report.assignment.subject, report.assignment.grade, report.resultModeLabel].filter(Boolean).join(' · ') })
        ),
        h('div', { class: 'inline' }, back, exportButton)
      ),
      report.scoreless ? D.notice('این بازی امتیاز ندارد؛ گزارش فقط مشارکت، شروع، تکمیل و زمان را نشان می‌دهد.', 'info') : null,
      stats,
      report.scoreless || !(report.stagePerformance || []).length
        ? null
        : h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'عملکرد مرحله‌ها' })), stageTable),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'نتیجهٔ دانش‌آموزان' })),
        h('div', { class: 'filter-grid' }, D.field('وضعیت', statusFilter), D.field('مرتب‌سازی', sortFilter), D.field('جستجو', searchInput)),
        studentsTable
      )
    ]);
  }

  async function openResult(attemptId) {
    let result;
    try {
      result = await client().get('/game-attempts/' + attemptId + '/result');
    } catch (error) {
      D.toast(error.message, 'error');
      return;
    }
    const modal = D.modal({ title: 'نتیجهٔ ' + result.studentName, wide: true, footer: [D.button('بستن', { variant: 'ghost', onclick: () => modal.close() })] });
    const isHtml5 = result.format === 'html5';
    D.append(modal.body, [
      h('div', { class: 'result-summary' },
        h('div', { class: 'result-score' },
          h('strong', { text: result.score == null ? '—' : U.faNum(result.score) }),
          h('span', { class: 'muted', text: ' از ' + U.faNum(result.maxScore) })
        ),
        h('div', { class: 'result-meta' },
          D.badge(result.status === 'expired' ? 'منقضی' : 'ارسال‌شده', result.status === 'expired' ? 'orange' : 'green'),
          isHtml5 ? D.badge(result.resultModeLabel || '', result.resultMode === 'self_reported' ? 'orange' : 'gray') : null,
          h('span', { class: 'muted small', text: 'تلاش ' + U.faNum(result.attemptNumber) }),
          result.durationSeconds != null ? h('span', { class: 'muted small', text: 'زمان: ' + U.formatClock(result.durationSeconds) }) : null,
          isHtml5
            ? null
            : h('span', { class: 'muted small', text: 'درست: ' + U.faNum(result.correctCount || 0) + ' · نادرست: ' + U.faNum(result.incorrectCount || 0) + ' · بی‌پاسخ: ' + U.faNum(result.unansweredCount || 0) })
        )
      ),
      isHtml5 && result.resultMode === 'self_reported'
        ? D.notice('این امتیاز توسط خود بازی گزارش شده و توسط سرور تأیید نشده است.', 'warn')
        : null,
      isHtml5 && result.summary ? h('p', { class: 'muted', text: result.summary }) : null,
      (result.stages || []).length
        ? D.dataTable({
            columns: [
              { title: 'مرحله', render: (row) => row.prompt || '—' },
              { title: 'پاسخ دانش‌آموز', render: (row) => row.answer || '—' },
              { title: 'پاسخ درست', render: (row) => row.correctAnswer || '—' },
              { title: 'امتیاز', render: (row) => U.faNum(row.earned) + ' / ' + U.faNum(row.points) },
              { title: 'وضعیت', render: (row) => (row.correct ? D.badge('درست', 'green') : row.answered ? D.badge('نادرست', 'red') : D.badge('بی‌پاسخ', 'gray')) }
            ],
            rows: result.stages || []
          })
        : null
    ]);
  }

  // -------------------------------------------------------------- reports tab

  async function renderReports(body) {
    CM.serverCtx.setView(body, [h('div', { class: 'loading', text: 'در حال بارگذاری گزارش‌ها…' })]);
    let overview;
    let assignments;
    try {
      [overview, assignments] = await Promise.all([
        client().get('/workspaces/' + workspaceId() + '/game-reports'),
        client().get('/workspaces/' + workspaceId() + '/game-assignments')
      ]);
    } catch (error) {
      CM.serverCtx.setView(body, [CM.serverCtx.errorBox(error.message)]);
      return;
    }

    const stats = h('div', { class: 'stat-grid' },
      D.statCard('بازی‌های فضای کاری', U.faNum(overview.games.total), U.faNum(overview.games.published) + ' منتشرشده', 'games', 'violet'),
      D.statCard('تخصیص فعال', U.faNum(overview.assignments.active), U.faNum(overview.assignments.total) + ' تخصیص در کل', 'assignment', 'orange'),
      D.statCard('تلاش‌های ثبت‌شده', U.faNum(overview.attempts.total), U.faNum(overview.attempts.completed) + ' تکمیل‌شده', 'play', 'green'),
      D.statCard('نرخ مشارکت', percent(overview.participation.rate), U.faNum(overview.participation.started) + ' از ' + U.faNum(overview.participation.assigned), 'chart', 'violet'),
      D.statCard('میانگین امتیاز', overview.averageScore == null ? '—' : U.faNum(overview.averageScore), 'از تلاش‌های تکمیل‌شده', 'star', 'green')
    );

    const table = D.dataTable({
      columns: [
        { title: 'بازی', render: (row) => row.title },
        { title: 'وضعیت', render: (row) => statusBadge(row.status) },
        { title: 'دانش‌آموز', render: (row) => U.faNum(row.assignedCount) },
        { title: 'شروع‌کرده', render: (row) => U.faNum(row.startedCount) },
        { title: 'تمام‌کرده', render: (row) => U.faNum(row.completedCount) },
        { title: '', render: (row) => D.button('گزارش کامل', { variant: 'secondary', small: true, icon: 'chart', onclick: () => showReport(body, row) }) }
      ],
      rows: assignments,
      empty: D.emptyState('هنوز تخصیصی برای گزارش وجود ندارد.', '')
    });

    CM.serverCtx.setView(body, [
      CM.serverCtx.pageHead('گزارش بازی‌ها', 'مشارکت، امتیاز و عملکرد مرحله‌ها بر پایهٔ نتایج واقعی ثبت‌شده'),
      stats,
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'تخصیص‌ها' })), table)
    ]);
  }

  CM.gameAssignments = { render, renderReports, showReport, openResult };
})(typeof window !== 'undefined' ? window : globalThis);
