/*
 * Server mode — super admin: Xdars AI Content Studio.
 *
 * Nine sections over the `/admin/content-studio/*` API: dashboard, source
 * library (private PDF upload, extraction review, versions), curriculum tree,
 * question generation, human review queue, central question bank, AI usage and
 * quota, provider settings and the activity log. The server re-checks the
 * super-admin role on every request; this module only draws the interface.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const TABS = [
    { id: 'dashboard', label: 'داشبورد' },
    { id: 'sources', label: 'کتابخانه منابع' },
    { id: 'curriculum', label: 'ساختار برنامه درسی' },
    { id: 'generate', label: 'تولید سؤال' },
    { id: 'review', label: 'صف بررسی سؤال‌ها' },
    { id: 'bank', label: 'بانک سؤال' },
    { id: 'usage', label: 'مصرف و سهمیه AI' },
    { id: 'provider', label: 'تنظیمات Provider' },
    { id: 'activity', label: 'گزارش فعالیت‌ها' }
  ];

  const LICENSE_LABELS = {
    internal_only: 'فقط استفاده داخلی',
    derivative_allowed: 'تولید محتوای مشتق‌شده',
    public_allowed: 'انتشار عمومی (نیازمند تعیین مجوزهای مستقل)',
    public_distribution_allowed: 'توزیع عمومی (نیازمند تعیین مجوزهای مستقل)',
    needs_review: 'نیازمند بررسی حقوقی',
    prohibited: 'غیرمجاز برای استفاده'
  };
  const LICENSE_TONES = {
    public_allowed: 'orange',
    public_distribution_allowed: 'orange',
    derivative_allowed: 'orange',
    internal_only: 'orange',
    needs_review: 'orange',
    prohibited: 'red'
  };
  const LICENSE_RIGHTS = [
    { key: 'allowInternalUse', label: 'استفادهٔ داخلی' },
    { key: 'allowDerivativeCreation', label: 'تولید محتوای مشتق‌شده' },
    { key: 'allowExternalAiProcessing', label: 'ارسال به ارائه‌دهندهٔ خارجی' },
    { key: 'allowPublicDistribution', label: 'انتشار / توزیع عمومی' }
  ];
  function defaultRights(status) {
    // No legacy license status grants any right implicitly; every right must
    // be checked explicitly by the super admin.
    void status;
    return {
      allowInternalUse: false,
      allowDerivativeCreation: false,
      allowExternalAiProcessing: false,
      allowPublicDistribution: false
    };
  }
  function rightsSummary(item) {
    const labels = LICENSE_RIGHTS.filter((right) => item && item[right.key] === true).map((right) => right.label);
    return labels.length ? labels.join(' · ') : 'هیچ مجوزی فعال نیست';
  }
  const PROVIDER_COST_LABELS = {
    confirmed_free: 'رایگان تأییدشده',
    paid: 'هزینه‌دار',
    unknown: 'هزینه نامشخص / مشروط'
  };
  const PROVIDER_COST_TONES = {
    confirmed_free: 'green',
    paid: 'red',
    unknown: 'orange'
  };
  const SOURCE_STATUS = {
    uploaded: { label: 'بارگذاری‌شده', tone: 'gray' },
    processing: { label: 'در حال پردازش', tone: 'violet' },
    ready: { label: 'آماده', tone: 'green' },
    needs_ocr: { label: 'نیازمند OCR', tone: 'orange' },
    needs_review: { label: 'نیازمند بررسی انسانی', tone: 'orange' },
    failed: { label: 'پردازش ناموفق', tone: 'red' },
    archived: { label: 'آرشیوشده', tone: 'gray' }
  };
  const QUESTION_STATUS = {
    generated: { label: 'تولیدشده', tone: 'gray' },
    pending_validation: { label: 'در انتظار اعتبارسنجی', tone: 'violet' },
    needs_revision: { label: 'نیازمند اصلاح', tone: 'red' },
    pending_approval: { label: 'در انتظار تأیید مدیر', tone: 'orange' },
    approved: { label: 'تأییدشده', tone: 'green' },
    rejected: { label: 'ردشده', tone: 'red' },
    transferred: { label: 'منتقل‌شده به بانک', tone: 'green' },
    archived: { label: 'آرشیوشده', tone: 'gray' }
  };
  const TYPE_LABELS = {
    mcq: 'چهارگزینه‌ای',
    tf: 'صحیح و غلط',
    fill: 'جای خالی',
    short: 'پاسخ کوتاه',
    essay: 'تشریحی',
    numeric: 'مسئله‌ای / عددی',
    conceptual: 'مفهومی',
    combined: 'ترکیبی',
    multi: 'چندگزینه‌ای',
    matching: 'تطبیق'
  };
  const COMPLIANCE = [
    { value: 'exact', label: 'کاملاً مطابق متن و تمرین‌های کتاب' },
    { value: 'conceptual', label: 'مفهومی و استنباطی از مطالب کتاب' },
    { value: 'combined', label: 'ترکیبی از چند مبحث کتاب' },
    { value: 'challenging', label: 'دشوار و چالشی در محدودهٔ کتاب' },
    { value: 'beyond', label: 'تکمیلی و فراتر از کتاب' }
  ];
  const COMPLIANCE_LABELS = {};
  COMPLIANCE.forEach((item) => (COMPLIANCE_LABELS[item.value] = item.label));
  const DIFFICULTIES = ['آسان', 'متوسط', 'دشوار', 'چالشی'];
  const NODE_TYPES = [
    { value: 'grade', label: 'پایه تحصیلی' },
    { value: 'subject', label: 'درس' },
    { value: 'book', label: 'کتاب' },
    { value: 'chapter', label: 'فصل' },
    { value: 'lesson', label: 'درس / بخش' },
    { value: 'section', label: 'بخش' },
    { value: 'topic', label: 'مبحث' },
    { value: 'subtopic', label: 'زیرمبحث' },
    { value: 'learning_objective', label: 'هدف یادگیری' }
  ];
  const NODE_LABELS = {};
  NODE_TYPES.forEach((item) => (NODE_LABELS[item.value] = item.label));

  function fa(value) {
    return U.faNum(Number(value) || 0);
  }

  function snippet(text, length) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    const limit = length || 100;
    return value.length > limit ? value.slice(0, limit - 1) + '…' : value || '—';
  }

  // -------------------------------------------------- audit event rendering
  // Audit rows are shown as a Persian title plus labelled fields. A known
  // action names itself; anything else is summarised field by field instead of
  // dumping raw JSON, and a field that could carry key material is never
  // rendered at all. This is presentation only: the stored audit row is
  // unchanged and remains the record of what happened.
  const AUDIT_ACTION_LABELS = {
    'content_studio.credential.created': 'ایجاد API',
    'content_studio.credential.tested': 'تست اتصال API',
    'content_studio.credential.updated': 'ویرایش نام API',
    'content_studio.credential.secret_replaced': 'جایگزینی کلید API',
    'content_studio.credential.activated': 'فعال‌سازی API',
    'content_studio.credential.deleted': 'حذف API',
    'content_studio.provider.updated': 'ویرایش تنظیمات Provider',
    'content_studio.source.uploaded': 'بارگذاری منبع',
    'content_studio.source.updated': 'ویرایش منبع',
    'content_studio.source.archived': 'بایگانی منبع',
    'content_studio.source.reprocessed': 'پردازش دوبارهٔ منبع',
    'content_studio.source.version_replaced': 'جایگزینی نسخهٔ منبع',
    'content_studio.source_page.updated': 'ویرایش صفحهٔ منبع',
    'content_studio.source_send_lease.expired': 'پایان مهلت ارسال منبع',
    'content_studio.source_send_lease.released': 'آزادسازی ارسال منبع',
    'content_studio.curriculum.created': 'افزودن سرفصل',
    'content_studio.curriculum.updated': 'ویرایش سرفصل',
    'content_studio.curriculum.deactivated': 'غیرفعال‌سازی سرفصل',
    'content_studio.generation.completed': 'تکمیل تولید سؤال',
    'content_studio.generation.failed': 'خطای تولید سؤال',
    'content_studio.request.stale_run_recovered': 'بازیابی درخواست نیمه‌کاره',
    'content_studio.questions.batch_approved': 'تأیید گروهی سؤال‌ها',
    'content_studio.question.approved': 'تأیید سؤال',
    'content_studio.question.rejected': 'رد سؤال',
    'content_studio.question.edited': 'ویرایش سؤال',
    'content_studio.question.transferred': 'انتقال سؤال به بانک',
    'content_studio.settings.updated': 'به‌روزرسانی تنظیمات',
    'content_studio.quota.reservation_released': 'آزادسازی سهمیه',
    'content_studio.quota.reservation_extended': 'تمدید سهمیه'
  };
  const AUDIT_FIELD_LABELS = {
    displayName: 'نام API',
    previousDisplayName: 'نام قبلی',
    providerKey: 'ارائه‌دهنده',
    provider: 'ارائه‌دهنده',
    isActive: 'فعال',
    activateRequested: 'درخواست فعال‌سازی',
    wasActive: 'قبلاً فعال بود',
    previousActiveIds: 'APIهای غیرفعال‌شده',
    mode: 'حالت',
    success: 'نتیجه',
    errorCode: 'کد خطا',
    latencyMs: 'زمان پاسخ',
    status: 'وضعیت',
    model: 'مدل',
    enabled: 'فعال',
    title: 'عنوان',
    fileName: 'نام فایل',
    size: 'حجم',
    licenseStatus: 'وضعیت مجوز',
    permissionChanged: 'تغییر دسترسی',
    permissionRevision: 'نسخهٔ دسترسی',
    contentChanged: 'تغییر محتوا',
    contentRevision: 'نسخهٔ محتوا',
    previousVersionId: 'نسخهٔ قبلی',
    sourceId: 'شناسهٔ منبع',
    reason: 'دلیل',
    count: 'تعداد',
    questionId: 'شناسهٔ سؤال',
    requestId: 'شناسهٔ درخواست',
    expiredLeases: 'ارسال‌های منقضی',
    leaseIds: 'شناسهٔ ارسال‌ها',
    requestIds: 'شناسهٔ درخواست‌ها'
  };
  const AUDIT_ENTITY_LABELS = {
    ai_content_provider_credential: 'API ذخیره‌شده',
    ai_content_providers: 'تنظیمات Provider',
    ai_content_request: 'درخواست تولید',
    ai_content_question: 'سؤال تولیدشده',
    ai_content_settings: 'تنظیمات استودیو',
    ai_content_usage: 'مصرف AI',
    educational_source: 'منبع آموزشی',
    curriculum_node: 'سرفصل'
  };
  const AUDIT_VALUE_LABELS = {
    draft: 'کلید تازه (پیش از ذخیره)',
    stored: 'کلید ذخیره‌شده',
    success: 'موفق',
    failed: 'ناموفق',
    expired: 'منقضی'
  };
  // A defensive denylist: the server never stores key material in metadata, and
  // the log must not become a place where one could be shown if it did.
  const AUDIT_SECRET_FIELD = /(api_?key|secret|cipher|encrypted|token|password|authorization|hint)/i;

  function auditValueText(field, value) {
    if (value === null || value === undefined || value === '') return '';
    if (typeof value === 'boolean') return value ? 'بله' : 'خیر';
    if (Array.isArray(value)) return value.length ? fa(value.length) + ' مورد' : 'ندارد';
    if (typeof value === 'object') return '';
    const text = String(value);
    if (AUDIT_VALUE_LABELS[text]) return AUDIT_VALUE_LABELS[text];
    if (field === 'latencyMs') return fa(Number(value)) + ' میلی‌ثانیه';
    if (field === 'size') return fa(Number(value)) + ' بایت';
    return snippet(text, 60);
  }

  function auditEventView(event) {
    const action = String((event && event.action) || '');
    const metadata = (event && event.metadata) || {};
    const lines = [];
    if (!AUDIT_ACTION_LABELS[action] && action) lines.push('شناسهٔ رویداد: ' + action);
    Object.keys(metadata).forEach((field) => {
      if (AUDIT_SECRET_FIELD.test(field)) return;
      const text = auditValueText(field, metadata[field]);
      if (!text) return;
      lines.push((AUDIT_FIELD_LABELS[field] || field) + ': ' + text);
    });
    return {
      title: AUDIT_ACTION_LABELS[action] || 'رویداد استودیو',
      lines: lines.slice(0, 8)
    };
  }

  function auditDetailsText(view) {
    return view.lines.length ? view.lines.join(' · ') : 'جزئیاتی ثبت نشده است.';
  }

  function badge(text, tone) {
    return D.badge(text, tone || 'gray');
  }

  function card(title, children, actions) {
    return h(
      'div',
      { class: 'card' },
      title ? h('div', { class: 'card-head' }, h('h3', { text: title }), actions ? h('div', { class: 'inline' }, actions) : null) : null,
      children
    );
  }

  function stat(label, value, hint, tone) {
    return h(
      'div',
      { class: 'stat-card tone-' + (tone || 'violet') },
      h('div', { class: 'stat-body' },
        h('span', { class: 'stat-label', text: label }),
        h('strong', { class: 'stat-value', text: value }),
        hint ? h('span', { class: 'stat-hint', text: hint }) : null
      )
    );
  }

  function table(headers, rows) {
    if (!rows.length) return h('div', { class: 'muted small', style: { padding: '12px' }, text: 'موردی برای نمایش وجود ندارد.' });
    return h(
      'div',
      { style: { overflowX: 'auto' } },
      h('table', { class: 'table' },
        h('thead', null, h('tr', null, headers.map((title) => h('th', { text: title })))),
        h('tbody', null, rows.map((cells) => h('tr', null, cells.map((cell) => h('td', null, cell)))))
      )
    );
  }

  function pager(page, totalPages, onPage) {
    if (!totalPages || totalPages <= 1) return h('div');
    return h('div', { class: 'inline', style: { marginTop: '10px', justifyContent: 'center' } },
      D.button('قبلی', { variant: 'ghost', small: true, onclick: () => onPage(Math.max(1, page - 1)) }),
      h('span', { class: 'muted small', text: 'صفحهٔ ' + fa(page) + ' از ' + fa(totalPages) }),
      D.button('بعدی', { variant: 'ghost', small: true, onclick: () => onPage(Math.min(totalPages, page + 1)) })
    );
  }

  function selectOptions(list, placeholder) {
    const out = placeholder ? [{ value: '', label: placeholder }] : [];
    return out.concat(list);
  }

  // --------------------------------------------------------------- render

  function render(host, env) {
    const state = env.state;
    const body = h('div');

    function currentTab() {
      return state.adminStudioTab || 'dashboard';
    }

    function paint() {
      const active = currentTab();
      env.setView(host, [
        env.pageHead(
          'استودیوی هوشمند محتوای Xdars',
          'تولید سؤال استاندارد و منطبق با کتاب‌های درسی رسمی ایران؛ این بخش فقط در اختیار مدیر کل سامانه است.'
        ),
        h('div', { class: 'tabs', role: 'tablist' }, TABS.map((tab) =>
          h('button', {
            type: 'button',
            class: 'tab' + (active === tab.id ? ' active' : ''),
            role: 'tab',
            'aria-selected': active === tab.id ? 'true' : 'false',
            onclick: () => {
              state.adminStudioTab = tab.id;
              paint();
              reload();
            }
          }, h('span', { text: tab.label }))
        )),
        body
      ]);
    }

    let renderToken = 0;

    function show(fn) {
      // Each load renders into its own container and only the newest one is
      // attached: a slow section can never paint over the tab opened after it.
      const token = (renderToken += 1);
      const target = h('div');
      body.textContent = '';
      body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری…' }));
      Promise.resolve()
        .then(() => fn(Object.assign({}, ctx, { body: target })))
        .then(() => {
          if (token !== renderToken) return;
          body.textContent = '';
          body.appendChild(target);
        })
        .catch((error) => {
          if (token !== renderToken) return;
          body.textContent = '';
          body.appendChild(env.errorBox((error && error.message) || 'بارگذاری این بخش ممکن نشد.'));
        });
    }

    function reload() {
      show(SECTIONS[currentTab()] || SECTIONS.dashboard);
    }

    const ctx = { env: env, body: body, show: show, reload: reload };
    paint();
    reload();
    return host;
  }

  // ------------------------------------------------------------ dashboard

  async function renderDashboard(ctx) {
    const data = await ctx.env.client.get('/admin/content-studio/dashboard');
    const s = data.sources || {};
    const q = data.questions || {};
    const p = data.pages || {};
    const usage = data.usage || {};
    const daily = usage.dailyRequests || {};
    const monthly = usage.monthlyQuestions || {};
    const provider = data.provider || {};
    ctx.body.textContent = '';
    D.append(ctx.body, [
      h('div', { class: 'stats-grid' },
        stat('منابع ثبت‌شده', fa(s.total), fa(s.active) + ' فعال', 'violet'),
        stat('کتاب‌های پردازش‌شده', fa(s.ready), fa(s.processing) + ' در پردازش', 'green'),
        stat('صفحات استخراج‌شده', fa(p.extracted), fa(p.scanned) + ' صفحهٔ اسکن‌شده', 'violet'),
        stat('سؤال‌های تولیدشده', fa(q.total), fa(q.pendingApproval) + ' در انتظار تأیید', 'pink'),
        stat('تأییدشده', fa(q.approved), fa(q.needsRevision) + ' نیازمند اصلاح', 'green'),
        stat('ردشده', fa(q.rejected), '', 'orange'),
        stat('منتقل‌شده به بانک', fa(q.transferred), '', 'green'),
        stat('مشکوک به تکرار', fa(q.duplicateSuspected), '', 'orange'),
        stat('مصرف درخواست روز', fa(daily.used) + ' / ' + fa(daily.limit), 'سهمیهٔ مستقل از ابزار معلمان', 'violet'),
        stat('سؤال ماهانه', fa(monthly.used) + ' / ' + fa(monthly.limit), '', 'pink'),
        stat(
          'وضعیت Provider',
          provider.configured ? (provider.enabled ? 'آماده' : 'غیرفعال') : 'پیکربندی نشده',
          (provider.provider || '—') + ' · ' + (provider.model || '—') + ' · ' + (provider.costLabel || PROVIDER_COST_LABELS[provider.costStatus] || 'وضعیت هزینه نامشخص'),
          provider.configured && provider.enabled ? 'green' : 'orange'
        ),
        stat('پردازش فایل‌ها', fa(s.processing) + ' در جریان', fa(s.needsOcr) + ' نیازمند OCR · ' + fa(s.failed) + ' ناموفق', 'violet')
      ),
      h('div', { class: 'grid-2' },
        card('درخواست‌های اخیر', table(
          ['وضعیت', 'تعداد', 'نوع', 'Provider', 'زمان'],
          ((data.requests && data.requests.recent) || []).map((item) => [
            badge((item.status === 'completed' ? 'کامل' : item.status === 'partial' ? 'ناقص' : item.status === 'failed' ? 'ناموفق' : 'در حال اجرا'), item.status === 'completed' ? 'green' : item.status === 'failed' ? 'red' : 'orange'),
            fa(item.generatedCount) + ' / ' + fa(item.requestedCount),
            TYPE_LABELS[item.questionType] || item.questionType,
            (item.provider || '—') + ' · ' + (item.model || '—'),
            item.createdAt ? U.formatDateTime(item.createdAt) : '—'
          ])
        )),
        card('خطاهای اخیر', ((data.requests && data.requests.recentErrors) || []).length
          ? h('ul', { class: 'activity-feed' }, data.requests.recentErrors.map((item) =>
              h('li', { class: 'activity-item' },
                h('div', { class: 'activity-body' },
                  h('strong', { text: item.errorCode || 'خطا' }),
                  h('span', { class: 'activity-meta', text: snippet(item.errorMessage, 120) })
                ),
                h('time', { class: 'activity-time', text: item.createdAt ? U.formatDateTime(item.createdAt) : '—' })
              )
            ))
          : h('div', { class: 'muted small', text: 'خطای ثبت‌شده‌ای وجود ندارد.' }))
      )
    ]);
  }

  // -------------------------------------------------------------- sources

  async function renderSources(ctx) {
    const client = ctx.env.client;
    const state = ctx.env.state;
    const filter = state.adminStudioSourceFilter || {};
    const listHost = h('div');
    const pagesHost = h('div');
    ctx.body.textContent = '';

    const title = D.input({ placeholder: 'عنوان کتاب (مثلاً ریاضی پایه هفتم)', value: '' });
    const grade = D.select(selectOptions(((CM.schema && CM.schema.GRADES) || []).map((g) => ({ value: g, label: g })), 'انتخاب پایه'), '');
    const subject = D.input({ placeholder: 'درس (مثلاً ریاضی)' });
    const schoolYear = D.input({ placeholder: 'سال تحصیلی (۱۴۰۴–۱۴۰۵)' });
    const bookVersion = D.input({ placeholder: 'نسخهٔ کتاب (مثلاً چاپ ۱۴۰۴)' });
    const publisher = D.input({ placeholder: 'ناشر یا مرجع انتشار' });
    const license = D.select(Object.keys(LICENSE_LABELS).map((key) => ({ value: key, label: LICENSE_LABELS[key] })), 'needs_review');
    const rightInputs = {};
    LICENSE_RIGHTS.forEach((right) => {
      rightInputs[right.key] = h('input', { type: 'checkbox' });
    });
    function applyLicenseDefaults(status) {
      const defaults = defaultRights(status);
      LICENSE_RIGHTS.forEach((right) => {
        rightInputs[right.key].checked = defaults[right.key] === true;
      });
    }
    license.addEventListener('change', () => applyLicenseDefaults(license.value));
    applyLicenseDefaults(license.value);
    const rightsHost = h('div', { class: 'grid-2' },
      LICENSE_RIGHTS.map((right) => D.field(right.label, h('label', { class: 'inline' }, rightInputs[right.key])))
    );
    const description = D.textarea({ rows: 2, placeholder: 'توضیحات منبع' });
    const tags = D.input({ placeholder: 'برچسب‌ها با کاما جدا شوند' });
    const fileInput = D.input({ type: 'file', accept: 'application/pdf,.pdf' });
    const uploadBtn = D.button('بارگذاری و پردازش PDF', {});
    const uploadError = h('div');

    uploadBtn.addEventListener('click', ctx.env.withBusy(uploadBtn, async () => {
      uploadError.textContent = '';
      const file = fileInput.files && fileInput.files[0];
      if (!file) {
        uploadError.appendChild(ctx.env.errorBox('یک فایل PDF انتخاب کنید.'));
        return;
      }
      const fileBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('خواندن فایل ممکن نشد.'));
        reader.readAsDataURL(file);
      });
      try {
        await client.post('/admin/content-studio/sources', {
          title: title.value.trim(),
          grade: grade.value,
          subject: subject.value.trim(),
          schoolYear: schoolYear.value.trim(),
          bookVersion: bookVersion.value.trim(),
          publisher: publisher.value.trim(),
          licenseStatus: license.value,
          allowInternalUse: rightInputs.allowInternalUse.checked === true,
          allowDerivativeCreation: rightInputs.allowDerivativeCreation.checked === true,
          allowExternalAiProcessing: rightInputs.allowExternalAiProcessing.checked === true,
          allowPublicDistribution: rightInputs.allowPublicDistribution.checked === true,
          description: description.value.trim(),
          tags: tags.value.split(/[,،]/).map((t) => t.trim()).filter(Boolean),
          fileName: file.name,
          fileBase64: fileBase64
        });
        D.toast('منبع بارگذاری شد و پردازش متن آغاز شد.', 'success');
        title.value = '';
        description.value = '';
        tags.value = '';
        fileInput.value = '';
        license.value = 'needs_review';
        applyLicenseDefaults('needs_review');
        await loadList();
      } catch (error) {
        uploadError.appendChild(ctx.env.errorBox((error && error.message) || 'بارگذاری منبع انجام نشد.'));
      }
    }));

    const search = D.input({ placeholder: 'جست‌وجو در عنوان/ناشر/توضیحات', value: filter.q || '' });
    const statusFilter = D.select(selectOptions(Object.keys(SOURCE_STATUS).map((key) => ({ value: key, label: SOURCE_STATUS[key].label })), 'همه وضعیت‌ها'), filter.status || '');
    const licenseFilter = D.select(selectOptions(Object.keys(LICENSE_LABELS).map((key) => ({ value: key, label: LICENSE_LABELS[key] })), 'همه مجوزها'), filter.licenseStatus || '');
    const activeFilter = D.select([{ value: '', label: 'همه' }, { value: 'true', label: 'فعال' }, { value: 'false', label: 'غیرفعال' }], filter.active || '');
    const filterBtn = D.button('اعمال فیلتر', { variant: 'ghost', small: true, onclick: () => loadList(1) });
    const refreshBtn = D.button('به‌روزرسانی', { variant: 'ghost', small: true, onclick: () => loadList() });

    async function loadList(page) {
      const current = page || filter.page || 1;
      Object.assign(filter, {
        q: search.value.trim(),
        status: statusFilter.value,
        licenseStatus: licenseFilter.value,
        active: activeFilter.value,
        page: current
      });
      state.adminStudioSourceFilter = filter;
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری منابع…' }));
      try {
        const query = '?page=' + current + '&pageSize=10' +
          (filter.q ? '&q=' + encodeURIComponent(filter.q) : '') +
          (filter.status ? '&status=' + encodeURIComponent(filter.status) : '') +
          (filter.licenseStatus ? '&licenseStatus=' + encodeURIComponent(filter.licenseStatus) : '') +
          (filter.active ? '&active=' + encodeURIComponent(filter.active) : '');
        const data = await client.get('/admin/content-studio/sources' + query);
        listHost.textContent = '';
        const rows = (data.items || []).map((item) => {
          const statusMeta = SOURCE_STATUS[item.status] || { label: item.status, tone: 'gray' };
          const actions = h('div', { class: 'inline' },
            D.button('صفحات', { variant: 'ghost', small: true, onclick: () => openPages(item, 1) }),
            D.button('مجوزها', { variant: 'ghost', small: true, onclick: () => openLicenseModal(item) }),
            item.status === 'failed' || item.status === 'needs_ocr' || item.status === 'needs_review'
              ? D.button('پردازش مجدد', { variant: 'ghost', small: true, onclick: () => ctx.env.withBusy(null, async () => {
                  await client.post('/admin/content-studio/sources/' + item.id + '/reprocess', {});
                  D.toast('پردازش مجدد آغاز شد.', 'success');
                  await loadList(current);
                })() })
              : null,
            item.status !== 'archived'
              ? D.button('آرشیو', { variant: 'ghost', small: true, onclick: () => ctx.env.withBusy(null, async () => {
                  await client.post('/admin/content-studio/sources/' + item.id + '/archive', {});
                  D.toast('منبع آرشیو شد.', 'success');
                  await loadList(current);
                })() })
              : null
          );
          return [
            h('div', null,
              h('strong', { text: item.title }),
              h('div', { class: 'muted small', text: [item.grade, item.subject, item.schoolYear, item.bookVersion, item.publisher].filter(Boolean).join(' · ') }),
              h('div', { class: 'muted small', text: item.fileName + ' · ' + Math.round((item.fileSize || 0) / 1024) + ' KB' })
            ),
            h('div', null,
              badge(LICENSE_LABELS[item.licenseStatus] || item.licenseStatus, LICENSE_TONES[item.licenseStatus] || 'gray'),
              h('div', { class: 'muted small', text: rightsSummary(item) }),
              item.licenseNeedsReview ? h('div', null, badge('نیازمند بازبینی حقوقی', 'orange')) : null
            ),
            badge(statusMeta.label, statusMeta.tone),
            fa(item.extractedPages) + ' / ' + fa(item.pageCount),
            item.active ? badge('فعال', 'green') : badge('غیرفعال', 'gray'),
            actions
          ];
        });
        listHost.appendChild(table(['کتاب', 'وضعیت مجوز', 'وضعیت پردازش', 'صفحات', 'فعال', 'عملیات'], rows));
        listHost.appendChild(pager(data.page, data.totalPages, (next) => loadList(next)));
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(ctx.env.errorBox((error && error.message) || 'بارگذاری منابع ممکن نشد.'));
      }
    }

    function openLicenseModal(source) {
      const licenseSelect = D.select(
        Object.keys(LICENSE_LABELS).map((key) => ({ value: key, label: LICENSE_LABELS[key] })),
        source.licenseStatus
      );
      const modalRights = {};
      LICENSE_RIGHTS.forEach((right) => {
        modalRights[right.key] = h('input', { type: 'checkbox', checked: source[right.key] === true });
      });
      const applyModalDefaults = (status) => {
        const defaults = defaultRights(status);
        LICENSE_RIGHTS.forEach((right) => {
          modalRights[right.key].checked = defaults[right.key] === true;
        });
      };
      licenseSelect.addEventListener('change', () => applyModalDefaults(licenseSelect.value));
      const modalError = h('div');
      const modal = D.modal({
        title: 'مجوزهای منبع: ' + source.title,
        subtitle: 'هر حق مستقل است و هیچ حقی حق دیگری را فعال نمی‌کند. وضعیت‌های انتشار/توزیع عمومی به‌صورت پیش‌فرض بسته‌اند.',
        footer: [
          D.button('انصراف', { variant: 'ghost', onclick: () => modal.close() }),
          D.button('ذخیره مجوزها', {
            onclick: () => ctx.env.withBusy(null, async () => {
              modalError.textContent = '';
              try {
                await client.patch('/admin/content-studio/sources/' + source.id, {
                  licenseStatus: licenseSelect.value,
                  allowInternalUse: modalRights.allowInternalUse.checked === true,
                  allowDerivativeCreation: modalRights.allowDerivativeCreation.checked === true,
                  allowExternalAiProcessing: modalRights.allowExternalAiProcessing.checked === true,
                  allowPublicDistribution: modalRights.allowPublicDistribution.checked === true
                });
                modal.close();
                D.toast('مجوزهای منبع ذخیره شد.', 'success');
                await loadList(filter.page || 1);
              } catch (error) {
                modalError.appendChild(ctx.env.errorBox((error && error.message) || 'ذخیرهٔ مجوزها ممکن نشد.'));
              }
            })()
          })
        ],
        body: [
          D.field('وضعیت مجوز', licenseSelect),
          h('div', { class: 'grid-2' },
            LICENSE_RIGHTS.map((right) => D.field(right.label, h('label', { class: 'inline' }, modalRights[right.key])))
          ),
          modalError
        ]
      });
    }

    async function openPages(source, page) {
      pagesHost.textContent = '';
      pagesHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری صفحات…' }));
      try {
        const data = await client.get('/admin/content-studio/sources/' + source.id + '/pages?page=' + page + '&pageSize=5');
        pagesHost.textContent = '';
        const items = (data.items || []).map((row) => {
          const text = D.textarea({ rows: 4, value: row.text || '', dir: 'rtl' });
          const chapter = D.input({ value: row.chapterTitle || '', placeholder: 'عنوان فصل' });
          const section = D.input({ value: row.sectionTitle || '', placeholder: 'عنوان بخش' });
          const save = D.button('ذخیرهٔ اصلاحات صفحه', { variant: 'ghost', small: true });
          save.addEventListener('click', ctx.env.withBusy(save, async () => {
            await client.patch('/admin/content-studio/sources/' + source.id + '/pages/' + row.id, {
              text: text.value,
              chapterTitle: chapter.value,
              sectionTitle: section.value
            });
            D.toast('صفحه ذخیره شد.', 'success');
          }));
          return h('div', { class: 'card' },
            h('div', { class: 'card-head' },
              h('strong', { text: 'صفحهٔ ' + fa(row.pageNumber) }),
              h('div', { class: 'inline' }, row.isScanned ? badge('اسکن‌شده / نیازمند OCR', 'orange') : badge('متن استخراج‌شده', 'green'), save)
            ),
            h('div', { class: 'grid-2' }, D.field('عنوان فصل', chapter), D.field('عنوان بخش', section)),
            D.field('متن استخراج‌شده (قابل بازبینی و اصلاح)', text)
          );
        });
        pagesHost.appendChild(card('صفحات کتاب: ' + source.title, h('div', null, items.length ? items : h('div', { class: 'muted small', text: 'صفحه‌ای ثبت نشده است.' }), pager(data.page, data.totalPages, (next) => openPages(source, next)))));
        if (pagesHost.scrollIntoView) pagesHost.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (error) {
        pagesHost.textContent = '';
        pagesHost.appendChild(ctx.env.errorBox((error && error.message) || 'بارگذاری صفحات ممکن نشد.'));
      }
    }

    D.append(ctx.body, [
      card('بارگذاری کتاب درسی جدید', h('div', null,
        h('div', { class: 'notice notice-info' }, h('span', { text: 'فایل PDF در فضای ذخیره‌سازی خصوصی نگهداری می‌شود و نشانی عمومی ندارد. بارگذاری فایل به‌تنهایی به معنای مجوز انتشار عمومی نیست؛ وضعیت مجوز را دقیق ثبت کنید.' })),
        h('div', { class: 'grid-2' },
          D.field('عنوان کتاب *', title),
          D.field('پایه تحصیلی', grade)
        ),
        h('div', { class: 'grid-2' },
          D.field('درس', subject),
          D.field('ناشر / مرجع انتشار', publisher)
        ),
        h('div', { class: 'grid-2' },
          D.field('سال تحصیلی', schoolYear),
          D.field('نسخهٔ کتاب', bookVersion)
        ),
        h('div', { class: 'grid-2' },
          D.field('وضعیت مجوز استفاده و انتشار', license),
          D.field('برچسب‌ها', tags)
        ),
        h('div', { class: 'notice notice-warn' }, h('span', { text: 'چهار مجوز زیر مستقل‌اند: استفادهٔ داخلی، تولید محتوای مشتق‌شده، ارسال به ارائه‌دهندهٔ خارجی و انتشار/توزیع عمومی. هیچ مجوزی به‌صورت ضمنی مجوز دیگری را فعال نمی‌کند.' })),
        rightsHost,
        D.field('توضیحات', description),
        D.field('فایل PDF کتاب (حداکثر ۲۰ مگابایت)', fileInput),
        uploadError,
        uploadBtn
      )),
      card('فهرست منابع آموزشی', h('div', null,
        h('div', { class: 'grid-3' },
          D.field('جست‌وجو', search),
          D.field('وضعیت پردازش', statusFilter),
          D.field('وضعیت مجوز', licenseFilter)
        ),
        h('div', { class: 'inline', style: { marginBottom: '10px' } }, D.field('فعال بودن', activeFilter), filterBtn, refreshBtn),
        listHost
      )),
      pagesHost
    ]);
    await loadList(1);
  }

  // ------------------------------------------------------------ curriculum

  async function renderCurriculum(ctx) {
    const client = ctx.env.client;
    const listHost = h('div');
    const nodeType = D.select(NODE_TYPES.map((item) => ({ value: item.value, label: item.label })), 'grade');
    const title = D.input({ placeholder: 'عنوان سطح' });
    const parent = D.select([{ value: '', label: 'بدون والد (فقط پایه)' }], '');
    const grade = D.input({ placeholder: 'پایه (اختیاری؛ از والد ارث می‌برد)' });
    const subject = D.input({ placeholder: 'درس (اختیاری)' });
    const position = D.input({ type: 'number', value: '0' });
    const createBtn = D.button('افزودن سطح', {});
    let nodes = [];

    async function load() {
      const data = await client.get('/admin/content-studio/curriculum');
      nodes = data.items || [];
      parent.textContent = '';
      [{ value: '', label: 'بدون والد (فقط پایه)' }].concat(nodes.filter((node) => node.active).map((node) => ({
        value: node.id,
        label: (NODE_LABELS[node.nodeType] || node.nodeType) + ': ' + node.title
      }))).forEach((opt) => {
        const option = root.document.createElement('option');
        option.value = opt.value;
        option.textContent = opt.label;
        parent.appendChild(option);
      });
      listHost.textContent = '';
      listHost.appendChild(table(
        ['نوع', 'عنوان', 'پایه', 'درس', 'وضعیت', 'عملیات'],
        nodes.map((node) => [
          badge(NODE_LABELS[node.nodeType] || node.nodeType, 'violet'),
          node.title,
          node.grade || '—',
          node.subject || '—',
          node.active ? badge('فعال', 'green') : badge('غیرفعال', 'gray'),
          (() => {
            const btn = D.button(node.active ? 'غیرفعال‌سازی' : 'فعال‌سازی', { variant: 'ghost', small: true });
            btn.addEventListener('click', ctx.env.withBusy(btn, async () => {
              await client.patch('/admin/content-studio/curriculum/' + node.id, { active: !node.active });
              await load();
            }));
            return btn;
          })()
        ])
      ));
    }

    createBtn.addEventListener('click', ctx.env.withBusy(createBtn, async () => {
      await client.post('/admin/content-studio/curriculum', {
        nodeType: nodeType.value,
        title: title.value.trim(),
        parentId: parent.value || null,
        grade: grade.value.trim(),
        subject: subject.value.trim(),
        position: Number(position.value) || 0
      });
      title.value = '';
      D.toast('سطح برنامهٔ درسی اضافه شد.', 'success');
      await load();
    }));

    ctx.body.textContent = '';
    D.append(ctx.body, [
      card('افزودن سطح به ساختار برنامهٔ درسی', h('div', null,
        h('div', { class: 'grid-2' },
          D.field('نوع سطح', nodeType),
          D.field('عنوان *', title)
        ),
        D.field('سطح والد', parent, 'ترتیب سلسله‌مراتب: پایه ← درس ← کتاب ← فصل ← درس/بخش ← بخش ← مبحث ← زیرمبحث ← هدف یادگیری'),
        h('div', { class: 'grid-3' },
          D.field('پایه تحصیلی', grade),
          D.field('درس', subject),
          D.field('ترتیب نمایش', position)
        ),
        createBtn
      )),
      card('سطح‌های ثبت‌شده', listHost)
    ]);
    await load();
  }

  // ------------------------------------------------------------ generation

  async function renderGenerate(ctx) {
    const client = ctx.env.client;
    const resultHost = h('div');
    const requestsHost = h('div');
    const sourcesData = await client.get('/admin/content-studio/sources?pageSize=100&active=true');
    const sources = (sourcesData.items || []).filter((item) => ['ready', 'needs_review'].includes(item.status));
    const source = D.select(sources.map((item) => ({
      value: item.id,
      label: item.title + ' · ' + [item.grade, item.subject, item.bookVersion].filter(Boolean).join(' / ')
    })), sources[0] ? sources[0].id : '');
    const grade = D.input({ placeholder: 'پایه تحصیلی' });
    const subject = D.input({ placeholder: 'درس' });
    const chapter = D.input({ placeholder: 'فصل' });
    const topic = D.input({ placeholder: 'مبحث' });
    const subtopic = D.input({ placeholder: 'زیرمبحث (اختیاری)' });
    const learningObjective = D.input({ placeholder: 'هدف یادگیری' });
    const count = D.input({ type: 'number', min: '1', max: '10', value: '3' });
    const questionType = D.select(Object.keys(TYPE_LABELS).filter((key) => ['mcq', 'tf', 'fill', 'short', 'essay', 'numeric', 'conceptual', 'combined'].includes(key)).map((key) => ({ value: key, label: TYPE_LABELS[key] })), 'mcq');
    const difficulty = D.select(DIFFICULTIES.map((item) => ({ value: item, label: item })), 'متوسط');
    const compliance = D.select(COMPLIANCE, 'exact');
    const pageFrom = D.input({ type: 'number', min: '1', placeholder: 'از صفحه' });
    const pageTo = D.input({ type: 'number', min: '1', placeholder: 'تا صفحه' });
    const extra = D.textarea({ rows: 2, placeholder: 'توضیحات تکمیلی برای تولید' });
    const generateBtn = D.button('تولید سؤال با هوش مصنوعی', {});
    const errorHost = h('div');

    function applySourceDefaults() {
      const chosen = sources.find((item) => item.id === source.value);
      if (!chosen) return;
      grade.value = chosen.grade || '';
      subject.value = chosen.subject || '';
    }
    source.addEventListener('change', applySourceDefaults);
    applySourceDefaults();

    generateBtn.addEventListener('click', ctx.env.withBusy(generateBtn, async () => {
      errorHost.textContent = '';
      resultHost.textContent = '';
      try {
        const result = await client.post('/admin/content-studio/generate', {
          sourceId: source.value,
          grade: grade.value.trim(),
          subject: subject.value.trim(),
          chapter: chapter.value.trim(),
          topic: topic.value.trim(),
          subtopic: subtopic.value.trim(),
          learningObjective: learningObjective.value.trim(),
          count: Number(count.value),
          questionType: questionType.value,
          difficulty: difficulty.value,
          complianceMode: compliance.value,
          pageFrom: pageFrom.value ? Number(pageFrom.value) : null,
          pageTo: pageTo.value ? Number(pageTo.value) : null,
          extraInstructions: extra.value.trim()
        });
        const req = result.request || {};
        resultHost.appendChild(card('نتیجهٔ تولید', h('div', null,
          h('div', { class: 'notice ' + (req.status === 'completed' ? 'notice-info' : 'notice-warn') },
            h('span', { text: 'وضعیت درخواست: ' + (req.status === 'completed' ? 'کامل' : req.status === 'partial' ? 'ناقص' : req.status) + ' · تولیدشده ' + fa(req.generatedCount) + ' از ' + fa(req.requestedCount) })),
          req.status === 'partial'
            ? (() => {
                const btn = D.button('تولید سؤال‌های باقی‌مانده', { variant: 'ghost', small: true });
                btn.addEventListener('click', ctx.env.withBusy(btn, async () => {
                  await client.post('/admin/content-studio/requests/' + req.id + '/continue', {});
                  D.toast('تولید ادامه یافت.', 'success');
                  await loadRequests();
                }));
                return btn;
              })()
            : null,
          h('div', { class: 'muted small', style: { marginTop: '8px' }, text: 'سؤال‌های تولیدشده در صف بررسی قرار گرفتند و تا تأیید مدیر کل وارد بانک عمومی نمی‌شوند.' })
        )));
        D.toast('تولید انجام شد؛ نتیجه را در صف بررسی کنید.', 'success');
        await loadRequests();
      } catch (error) {
        errorHost.appendChild(ctx.env.errorBox((error && error.message) || 'تولید سؤال انجام نشد.'));
      }
    }));

    async function loadRequests() {
      const data = await client.get('/admin/content-studio/requests?pageSize=10');
      requestsHost.textContent = '';
      requestsHost.appendChild(table(
        ['زمان', 'وضعیت', 'تعداد', 'نوع', 'سطح', 'انطباق', 'Provider', 'عملیات'],
        (data.items || []).map((item) => {
          const actions = h('div', { class: 'inline' });
          if (['partial', 'failed'].includes(item.status) && item.remainingCount > 0) {
            const btn = D.button('ادامه', { variant: 'ghost', small: true });
            btn.addEventListener('click', ctx.env.withBusy(btn, async () => {
              await client.post('/admin/content-studio/requests/' + item.id + '/continue', {});
              D.toast('تولید سؤال‌های باقی‌مانده انجام شد.', 'success');
              await loadRequests();
            }));
            actions.appendChild(btn);
          }
          actions.appendChild(D.button('بررسی سؤال‌ها', {
            variant: 'ghost',
            small: true,
            onclick: () => {
              ctx.env.state.adminStudioReviewRequest = item.id;
              ctx.env.state.adminStudioTab = 'review';
              if (CM.superAdmin && typeof CM.superAdmin.render === 'function') CM.superAdmin.render('contentStudio');
            }
          }));
          return [
            item.createdAt ? U.formatDateTime(item.createdAt) : '—',
            badge(item.status === 'completed' ? 'کامل' : item.status === 'partial' ? 'ناقص' : item.status === 'failed' ? 'ناموفق' : 'در حال اجرا', item.status === 'completed' ? 'green' : item.status === 'failed' ? 'red' : 'orange'),
            fa(item.generatedCount) + ' / ' + fa(item.requestedCount),
            TYPE_LABELS[item.questionType] || item.questionType,
            item.difficulty,
            COMPLIANCE_LABELS[item.complianceMode] || item.complianceMode,
            (item.provider || '—') + (item.model ? ' · ' + item.model : ''),
            actions
          ];
        })
      ));
    }

    ctx.body.textContent = '';
    D.append(ctx.body, [
      card('تولید سؤال بر اساس کتاب درسی', h('div', null,
        h('div', { class: 'notice notice-info' }, h('span', { text: 'منبع اصلی تولید، کتاب‌های درسی رسمی است. متن کتاب فقط دادهٔ آموزشی است و دستورهای داخل آن هرگز اجرا نمی‌شوند.' })),
        sources.length ? null : h('div', { class: 'notice notice-warn' }, h('span', { text: 'هیچ منبع آماده‌ای وجود ندارد؛ ابتدا در کتابخانه منابع یک PDF بارگذاری و پردازش کنید.' })),
        D.field('کتاب و نسخه', source),
        h('div', { class: 'grid-2' },
          D.field('پایه تحصیلی', grade),
          D.field('درس', subject)
        ),
        h('div', { class: 'grid-3' },
          D.field('فصل', chapter),
          D.field('مبحث', topic),
          D.field('زیرمبحث (اختیاری)', subtopic)
        ),
        D.field('هدف یادگیری', learningObjective),
        h('div', { class: 'grid-3' },
          D.field('تعداد سؤال', count),
          D.field('نوع سؤال', questionType),
          D.field('سطح دشواری', difficulty)
        ),
        D.field('حالت انطباق با کتاب', compliance),
        h('div', { class: 'grid-2' },
          D.field('از صفحهٔ منبع', pageFrom),
          D.field('تا صفحهٔ منبع', pageTo)
        ),
        D.field('توضیحات تکمیلی', extra),
        errorHost,
        generateBtn
      )),
      resultHost,
      card('درخواست‌های تولید', requestsHost)
    ]);
    await loadRequests();
  }

  // --------------------------------------------------------------- review

  async function renderReview(ctx) {
    const client = ctx.env.client;
    const state = ctx.env.state;
    const listHost = h('div');
    const selected = new Set();
    const statusFilter = D.select(selectOptions(Object.keys(QUESTION_STATUS).map((key) => ({ value: key, label: QUESTION_STATUS[key].label })), 'همه وضعیت‌ها'), state.adminStudioReviewStatus || '');
    const search = D.input({ placeholder: 'جست‌وجو در متن سؤال', value: state.adminStudioReviewSearch || '' });
    const filterBtn = D.button('اعمال فیلتر', { variant: 'ghost', small: true, onclick: () => load(1) });
    const batchBtn = D.button('تأیید گروهی انتخاب‌شده‌ها', { variant: 'ghost', small: true });
    const batchHost = h('div');

    batchBtn.addEventListener('click', ctx.env.withBusy(batchBtn, async () => {
      batchHost.textContent = '';
      if (!selected.size) {
        batchHost.appendChild(ctx.env.errorBox('حداقل یک سؤال را انتخاب کنید.'));
        return;
      }
      const result = await client.post('/admin/content-studio/questions/batch-approve', { ids: Array.from(selected) });
      selected.clear();
      batchHost.appendChild(card('نتیجهٔ تأیید گروهی', h('div', null,
        h('div', { class: 'notice notice-info' }, h('span', { text: fa((result.approved || []).length) + ' سؤال تأیید شد؛ ' + fa((result.skipped || []).length) + ' سؤال به‌صورت خودکار تأیید نشد.' })),
        (result.skipped || []).length
          ? h('ul', { class: 'activity-feed' }, result.skipped.map((item) =>
              h('li', { class: 'activity-item' }, h('div', { class: 'activity-body' },
                h('strong', { text: item.code }),
                h('span', { class: 'activity-meta', text: item.message })
              ))
            ))
          : null
      )));
      await load(1);
    }));

    function issueList(row) {
      const issues = row.validationIssues || [];
      if (!issues.length) return h('span', { class: 'muted small', text: 'بدون ایراد' });
      return h('div', { class: 'chip-row' }, issues.map((issue) =>
        badge(issue.message || issue.code, issue.severity === 'error' ? 'red' : issue.severity === 'warning' ? 'orange' : 'violet')
      ));
    }

    function editModal(row) {
      const p = row.payload || {};
      const text = D.textarea({ rows: 3, value: p.text || '' });
      const explanation = D.textarea({ rows: 3, value: p.explanation || '' });
      const options = D.textarea({ rows: 3, value: (p.options || []).join('\n'), placeholder: 'هر گزینه در یک خط' });
      const correct = D.input({ type: 'number', value: p.correct == null ? '' : String(p.correct) });
      const accepted = D.input({ value: (p.acceptedAnswers || []).join('، '), placeholder: 'پاسخ‌های پذیرفته‌شده با کاما' });
      const numeric = D.input({ value: p.numericAnswer == null ? '' : String(p.numericAnswer) });
      const difficulty = D.select(DIFFICULTIES.map((item) => ({ value: item, label: item })), row.difficulty || 'متوسط');
      const sourcePage = D.input({ type: 'number', value: row.sourcePage == null ? '' : String(row.sourcePage) });
      const gradingGuide = D.textarea({ rows: 2, value: p.gradingGuide || '', placeholder: 'معیار تصحیح (برای تشریحی)' });
      const errorHost = h('div');
      const save = D.button('ذخیره و اعتبارسنجی مجدد', {});
      save.addEventListener('click', ctx.env.withBusy(save, async () => {
        errorHost.textContent = '';
        const patch = {
          text: text.value,
          explanation: explanation.value,
          difficulty: difficulty.value,
          sourcePage: sourcePage.value ? Number(sourcePage.value) : null,
          gradingGuide: gradingGuide.value
        };
        if (['mcq', 'multi'].includes(p.type)) {
          patch.options = options.value.split('\n').map((line) => line.trim()).filter(Boolean);
          if (p.type === 'mcq') patch.correct = Number(correct.value);
        }
        if (['short', 'fill'].includes(p.type)) {
          patch.acceptedAnswers = accepted.value.split(/[,،]/).map((item) => item.trim()).filter(Boolean);
        }
        if (p.type === 'numeric') patch.numericAnswer = Number(numeric.value);
        try {
          await client.patch('/admin/content-studio/questions/' + row.id, patch);
          D.toast('سؤال ویرایش و دوباره اعتبارسنجی شد.', 'success');
          modal.close();
          await load();
        } catch (error) {
          errorHost.appendChild(ctx.env.errorBox((error && error.message) || 'ذخیره انجام نشد.'));
        }
      }));
      const modal = D.modal({
        title: 'ویرایش سؤال',
        subtitle: 'نسخهٔ اولیهٔ تولیدشده در سوابق باقی می‌ماند و تغییرات انسانی قابل ردیابی است.',
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => modal.close() }), save]
      });
      D.append(modal.body, [
        row.beyondTextbook ? h('div', { class: 'notice notice-warn' }, h('span', { text: 'این سؤال در حالت «فراتر از کتاب» تولید شده است.' })) : null,
        row.duplicateFlag ? h('div', { class: 'notice notice-warn' }, h('span', { text: 'این سؤال مشکوک به تکرار است؛ تأیید آن مسئولیت مدیر کل است.' })) : null,
        D.field('متن سؤال', text),
        D.field('پاسخ تشریحی', explanation),
        ['mcq', 'multi'].includes(p.type) ? D.field('گزینه‌ها', options) : null,
        p.type === 'mcq' ? D.field('شمارهٔ گزینهٔ صحیح (از صفر)', correct) : null,
        ['short', 'fill'].includes(p.type) ? D.field('پاسخ‌های پذیرفته‌شده', accepted) : null,
        p.type === 'numeric' ? D.field('پاسخ عددی', numeric) : null,
        D.field('معیار تصحیح', gradingGuide),
        h('div', { class: 'grid-2' }, D.field('سطح دشواری', difficulty), D.field('شمارهٔ صفحهٔ منبع', sourcePage)),
        errorHost
      ]);
    }

    function rejectModal(row) {
      const reason = D.textarea({ rows: 2, placeholder: 'دلیل رد سؤال' });
      const errorHost = h('div');
      const submit = D.button('رد سؤال', { variant: 'danger' });
      submit.addEventListener('click', ctx.env.withBusy(submit, async () => {
        errorHost.textContent = '';
        try {
          await client.post('/admin/content-studio/questions/' + row.id + '/reject', { reason: reason.value });
          D.toast('سؤال رد شد.', 'success');
          modal.close();
          await load();
        } catch (error) {
          errorHost.appendChild(ctx.env.errorBox((error && error.message) || 'رد سؤال انجام نشد.'));
        }
      }));
      const modal = D.modal({
        title: 'رد سؤال',
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => modal.close() }), submit]
      });
      D.append(modal.body, [D.field('دلیل (الزامی)', reason), errorHost]);
    }

    async function load(page) {
      const current = page || 1;
      state.adminStudioReviewStatus = statusFilter.value;
      state.adminStudioReviewSearch = search.value.trim();
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری صف بررسی…' }));
      try {
        const query = '?page=' + current + '&pageSize=10' +
          (statusFilter.value ? '&status=' + encodeURIComponent(statusFilter.value) : '') +
          (search.value.trim() ? '&q=' + encodeURIComponent(search.value.trim()) : '') +
          (state.adminStudioReviewRequest ? '&requestId=' + encodeURIComponent(state.adminStudioReviewRequest) : '');
        const data = await client.get('/admin/content-studio/questions' + query);
        listHost.textContent = '';
        const rows = (data.items || []).map((row) => {
          const meta = QUESTION_STATUS[row.status] || { label: row.status, tone: 'gray' };
          const checkbox = D.input({ type: 'checkbox' });
          checkbox.checked = selected.has(row.id);
          checkbox.addEventListener('change', () => {
            if (checkbox.checked) selected.add(row.id);
            else selected.delete(row.id);
          });
          const actions = h('div', { class: 'inline' },
            D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => editModal(row) }),
            row.status === 'pending_approval' || row.status === 'needs_revision'
              ? D.button('تأیید', { variant: 'ghost', small: true, onclick: () => ctx.env.withBusy(null, async () => {
                  await client.post('/admin/content-studio/questions/' + row.id + '/approve', {});
                  D.toast('سؤال تأیید شد.', 'success');
                  await load(current);
                })() })
              : null,
            !['transferred', 'archived'].includes(row.status)
              ? D.button('رد', { variant: 'ghost', small: true, onclick: () => rejectModal(row) })
              : null,
            row.status === 'approved'
              ? D.button('انتقال به بانک سؤال', { variant: 'ghost', small: true, onclick: () => ctx.env.withBusy(null, async () => {
                  try {
                    await client.post('/admin/content-studio/questions/' + row.id + '/transfer', {});
                    D.toast('سؤال به بانک سؤال مرکزی منتقل شد.', 'success');
                  } catch (error) {
                    D.toast((error && error.message) || 'انتقال انجام نشد.', 'error');
                  }
                  await load(current);
                })() })
              : null
          );
          return [
            checkbox,
            h('div', null,
              h('strong', { text: snippet((row.payload || {}).text, 120) }),
              h('div', { class: 'muted small', text: 'صفحهٔ ' + (row.sourcePage == null ? '—' : fa(row.sourcePage)) + ' · ' + (row.sourceTitle || '') }),
              issueList(row),
              h('div', { class: 'chip-row', style: { marginTop: '4px' } },
                row.sourceVerified ? badge('استناد کتاب تأیید شد', 'green') : badge('استناد کتاب تأیید نشد', 'orange'),
                row.duplicateFlag ? badge('مشکوک به تکرار ' + Math.round((row.duplicateScore || 0) * 100) + '٪', 'orange') : null,
                row.beyondTextbook ? badge('فراتر از کتاب', 'violet') : null
              )
            ),
            badge(TYPE_LABELS[row.questionType] || row.questionType, 'violet'),
            badge(meta.label, meta.tone),
            actions
          ];
        });
        listHost.appendChild(table(['', 'سؤال', 'نوع', 'وضعیت', 'عملیات'], rows));
        listHost.appendChild(pager(data.page, data.totalPages, (next) => load(next)));
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(ctx.env.errorBox((error && error.message) || 'بارگذاری صف بررسی ممکن نشد.'));
      }
    }

    ctx.body.textContent = '';
    D.append(ctx.body, [
      card('صف بررسی سؤال‌ها', h('div', null,
        h('div', { class: 'notice notice-info' }, h('span', { text: 'هیچ سؤال تولیدشده‌ای مستقیماً وارد بانک عمومی نمی‌شود. سؤال‌های دارای خطای اعتبارسنجی، مجوز نامناسب یا مشکوک به تکرار در تأیید گروهی به‌صورت خودکار تأیید نمی‌شوند.' })),
        h('div', { class: 'grid-2' },
          D.field('وضعیت', statusFilter),
          D.field('جست‌وجو', search)
        ),
        h('div', { class: 'inline', style: { marginBottom: '10px' } }, filterBtn, batchBtn,
          state.adminStudioReviewRequest
            ? D.button('حذف فیلتر درخواست', { variant: 'ghost', small: true, onclick: () => { state.adminStudioReviewRequest = ''; load(1); } })
            : null
        ),
        batchHost,
        listHost
      ))
    ]);
    await load(1);
  }

  // ----------------------------------------------------------------- bank

  async function renderBank(ctx) {
    const data = await ctx.env.client.get('/admin/content-studio/bank?pageSize=20');
    ctx.body.textContent = '';
    ctx.body.appendChild(card('سؤال‌های منتقل‌شده به بانک سؤال مرکزی', table(
      ['متن سؤال', 'منبع', 'صفحه', 'نوع', 'وضعیت بانک', 'شناسهٔ سؤال بانک'],
      (data.items || []).map((row) => [
        snippet((row.payload || {}).text, 120),
        row.sourceTitle || '—',
        row.sourcePage == null ? '—' : fa(row.sourcePage),
        TYPE_LABELS[row.questionType] || row.questionType,
        badge((row.visibility === 'shared' && row.publishStatus === 'published') ? 'منتشرشده در بانک' : 'ثبت‌شده', 'green'),
        h('code', { dir: 'ltr', text: row.bankQuestionId || '—' })
      ])
    )));
  }

  // ---------------------------------------------------------------- usage

  async function renderUsage(ctx) {
    const client = ctx.env.client;
    const usage = await client.get('/admin/content-studio/usage');
    const settings = await client.get('/admin/content-studio/settings');
    const dailyLimit = D.input({ type: 'number', min: '0', value: String(settings.dailyRequestLimit) });
    const monthlyLimit = D.input({ type: 'number', min: '0', value: String(settings.monthlyQuestionLimit) });
    const maxPerRequest = D.input({ type: 'number', min: '1', max: '100', value: String(settings.maxQuestionsPerRequest) });
    const maxConcurrent = D.input({ type: 'number', min: '1', max: '20', value: String(settings.maxConcurrentRequests) });
    const saveBtn = D.button('ذخیرهٔ محدودیت‌ها', {});
    const msgHost = h('div');
    saveBtn.addEventListener('click', ctx.env.withBusy(saveBtn, async () => {
      msgHost.textContent = '';
      try {
        await client.put('/admin/content-studio/settings', {
          dailyRequestLimit: Number(dailyLimit.value),
          monthlyQuestionLimit: Number(monthlyLimit.value),
          maxQuestionsPerRequest: Number(maxPerRequest.value),
          maxConcurrentRequests: Number(maxConcurrent.value)
        });
        D.toast('محدودیت‌های سهمیه ذخیره شد.', 'success');
        await renderUsage(ctx);
      } catch (error) {
        msgHost.appendChild(ctx.env.errorBox((error && error.message) || 'ذخیره انجام نشد.'));
      }
    }));
    const totals = usage.totals || {};
    ctx.body.textContent = '';
    D.append(ctx.body, [
      h('div', { class: 'stats-grid' },
        stat('درخواست امروز', fa((usage.dailyRequests || {}).used) + ' / ' + fa((usage.dailyRequests || {}).limit), '', 'violet'),
        stat('سؤال ماه', fa((usage.monthlyQuestions || {}).used) + ' / ' + fa((usage.monthlyQuestions || {}).limit), '', 'pink'),
        stat('درخواست هم‌زمان', fa((usage.concurrent || {}).active) + ' / ' + fa((usage.concurrent || {}).limit), '', 'orange'),
        stat('کل سؤال‌های تولیدشده', fa(totals.questions), fa(totals.requests) + ' درخواست', 'green')
      ),
      card('محدودیت‌های سهمیهٔ مستقل استودیو', h('div', null,
        h('div', { class: 'notice notice-info' }, h('span', { text: 'سهمیهٔ این بخش از سهمیهٔ ابزار هوش مصنوعی معلمان جداست و تغییر آن هیچ تأثیری بر ابزار معلمان ندارد.' })),
        h('div', { class: 'grid-2' },
          D.field('حداکثر درخواست روزانه', dailyLimit),
          D.field('حداکثر سؤال ماهانه', monthlyLimit)
        ),
        h('div', { class: 'grid-2' },
          D.field('حداکثر سؤال در هر درخواست', maxPerRequest),
          D.field('حداکثر درخواست هم‌زمان', maxConcurrent)
        ),
        msgHost,
        saveBtn
      )),
      card('مصرف اخیر', table(
        ['زمان', 'وضعیت', 'Provider', 'مدل', 'سؤال', 'توکن ورودی', 'توکن خروجی', 'خطا'],
        (usage.recent || []).map((row) => [
          row.created_at ? U.formatDateTime(row.created_at) : '—',
          badge(row.status === 'succeeded' ? 'موفق' : row.status === 'failed' ? 'ناموفق' : row.status === 'rejected' ? 'ردشده' : 'در حال اجرا', row.status === 'succeeded' ? 'green' : row.status === 'failed' ? 'red' : 'orange'),
          row.provider,
          row.model || '—',
          fa(row.question_count),
          row.prompt_tokens == null ? '—' : fa(row.prompt_tokens),
          row.completion_tokens == null ? '—' : fa(row.completion_tokens),
          row.error_code || '—'
        ])
      ))
    ]);
  }

  // ------------------------------------------------------------- provider

  const CREDENTIAL_STATUS = {
    unverified: { label: 'تست‌نشده', tone: 'gray' },
    ready: { label: 'آماده', tone: 'green' },
    needs_review: { label: 'نیازمند بررسی', tone: 'orange' },
    quota_exhausted: { label: 'سهمیه تمام‌شده', tone: 'red' },
    rate_limited: { label: 'محدودیت نرخ', tone: 'orange' }
  };
  const CREDENTIAL_QUOTA = {
    unknown: { label: 'نامشخص', tone: 'gray' },
    exhausted: { label: 'تمام‌شده', tone: 'red' },
    rate_limited: { label: 'محدودیت نرخ', tone: 'orange' }
  };

  function credentialTestText(item) {
    if (!item.lastTestedAt && !item.lastTestStatus) return 'تست نشده';
    if (item.lastTestStatus === 'success') return 'موفق';
    if (item.lastTestStatus === 'failed') {
      return 'ناموفق' + (item.lastTestError ? ' (' + item.lastTestError + ')' : '');
    }
    return 'نامشخص';
  }

  function credentialQuotaLabel(status) {
    return (CREDENTIAL_QUOTA[status] && CREDENTIAL_QUOTA[status].label) || 'نامشخص';
  }

  function renderCredentialManagement(ctx, credsData) {
    const client = ctx.env.client;
    const providers = (credsData && credsData.providers) || [];
    const items = (credsData && credsData.items) || [];
    const reload = () => ctx.reload();

    const nameInput = D.input({ placeholder: 'مثلاً کلید اصلی سرویس', maxlength: 120 });
    const providerSelect = D.select(
      providers.map((provider) => ({
        value: provider.provider,
        label:
          provider.provider +
          ' — ' +
          (provider.costLabel || 'وضعیت هزینه نامشخص') +
          (provider.allowed ? '' : ' (نیازمند تأیید صریح سرور)')
      })),
      providers.length ? providers[0].provider : '',
      { disabled: !providers.length }
    );
    const keyInput = D.input({
      type: 'password',
      placeholder: 'API Key',
      autocomplete: 'off',
      spellcheck: 'false'
    });
    const activateCheck = D.input({ type: 'checkbox' });
    const draftResult = h('div', { class: 'muted small' });
    const formError = h('div');
    const testDraftBtn = D.button('تست اتصال', { variant: 'ghost', small: true });
    const saveBtn = D.button('ذخیره', { small: true });

    testDraftBtn.addEventListener('click', ctx.env.withBusy(testDraftBtn, async () => {
      formError.textContent = '';
      draftResult.textContent = 'در حال تست اتصال…';
      try {
        const result = await client.post('/admin/content-studio/providers/credentials/test', {
          providerKey: providerSelect.value,
          apiKey: keyInput.value.trim()
        });
        draftResult.textContent = result && result.ok
          ? 'اتصال موفق بود.'
          : 'اتصال ناموفق بود' + (result && result.errorCode ? ' (' + result.errorCode + ')' : '');
      } catch (error) {
        draftResult.textContent = '';
        formError.appendChild(ctx.env.errorBox((error && error.message) || 'تست اتصال انجام نشد.'));
      }
    }));

    saveBtn.addEventListener('click', ctx.env.withBusy(saveBtn, async () => {
      formError.textContent = '';
      try {
        await client.post('/admin/content-studio/providers/credentials', {
          displayName: nameInput.value.trim(),
          providerKey: providerSelect.value,
          apiKey: keyInput.value.trim(),
          activate: activateCheck.checked
        });
        D.toast('API ذخیره شد.', 'success');
        await reload();
      } catch (error) {
        formError.appendChild(ctx.env.errorBox((error && error.message) || 'ذخیرهٔ API انجام نشد.'));
      }
    }));

    const addForm = h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('strong', { text: 'افزودن API جدید' })),
      D.field('نام نمایشی (اجباری)', nameInput),
      D.field('ارائه‌دهنده', providerSelect),
      D.field('API Key', keyInput, 'کلید فقط به‌صورت رمزنگاری‌شده روی سرور نگهداری می‌شود و هرگز بازگردانده نمی‌شود.'),
      h('label', { class: 'inline' }, activateCheck, h('span', { class: 'small', text: 'فعال‌سازی کلید برای همین ارائه‌دهنده' })),
      h('div', { class: 'inline' }, testDraftBtn, saveBtn),
      draftResult,
      formError
    );

    const listHost = h('div');
    if (!items.length) {
      listHost.appendChild(D.emptyState(
        'هنوز API ثبت نشده است',
        'اولین API Key را در فرم بالا با نام نمایشی و ارائه‌دهندهٔ پشتیبانی‌شده ثبت کنید؛ تا پیش از ثبت API فعال، تنظیمات محیطی سرور استفاده می‌شود.'
      ));
    }

    items.forEach((item) => {
      const active = item.isActive === true;
      const statusInfo = CREDENTIAL_STATUS[item.status] || { label: item.status || 'نامشخص', tone: 'gray' };
      const quotaInfo = CREDENTIAL_QUOTA[item.quotaStatus] || CREDENTIAL_QUOTA.unknown;

      const testBtn = D.button('تست اتصال', { variant: 'ghost', small: true });
      const activateBtn = active ? null : D.button('فعال‌سازی', { variant: 'primary', small: true });
      const editNameBtn = D.button('ویرایش نام', { variant: 'ghost', small: true });
      const replaceKeyBtn = D.button('جایگزینی کلید', { variant: 'ghost', small: true });
      const historyBtn = D.button('تاریخچه', { variant: 'ghost', small: true });
      const deleteBtn = D.button('حذف', {
        variant: 'ghost',
        small: true,
        disabled: active,
        title: active ? 'کلید فعال این ارائه‌دهنده تا فعال‌سازی کلید جایگزین قابل حذف نیست.' : ''
      });
      deleteBtn.classList.add('btn-danger');

      testBtn.addEventListener('click', ctx.env.withBusy(testBtn, async () => {
        try {
          const result = await client.post('/admin/content-studio/providers/credentials/' + item.id + '/test', {});
          D.toast(
            result && result.ok
              ? 'اتصال موفق بود.'
              : 'اتصال ناموفق بود' + (result && result.errorCode ? ' (' + result.errorCode + ')' : ''),
            result && result.ok ? 'success' : 'error'
          );
          await reload();
        } catch (error) {
          D.toast((error && error.message) || 'تست اتصال انجام نشد.', 'error');
        }
      }));

      if (activateBtn) {
        activateBtn.addEventListener('click', ctx.env.withBusy(activateBtn, async () => {
          const confirmed = await D.confirmDialog({
            title: 'فعال‌سازی API',
            message: 'کلید «' + item.displayName + '» برای ارائه‌دهندهٔ «' + item.providerKey + '» فعال شود؟ کلیدهای فعال سایر ارائه‌دهنده‌ها حفظ می‌شوند.',
            confirmText: 'فعال‌سازی'
          });
          if (!confirmed) return;
          try {
            await client.post('/admin/content-studio/providers/credentials/' + item.id + '/activate', {});
            D.toast('API فعال شد.', 'success');
            await reload();
          } catch (error) {
            D.toast((error && error.message) || 'فعال‌سازی انجام نشد.', 'error');
          }
        }));
      }

      const nameHost = h('div', { class: 'inline', hidden: true });
      const nameEditInput = D.input({ value: item.displayName || '', maxlength: 120 });
      const nameSaveBtn = D.button('ذخیرهٔ نام', { variant: 'primary', small: true });
      nameSaveBtn.addEventListener('click', ctx.env.withBusy(nameSaveBtn, async () => {
        try {
          await client.patch('/admin/content-studio/providers/credentials/' + item.id, {
            displayName: nameEditInput.value.trim()
          });
          D.toast('نام API ویرایش شد.', 'success');
          await reload();
        } catch (error) {
          D.toast((error && error.message) || 'ویرایش نام انجام نشد.', 'error');
        }
      }));
      D.append(nameHost, [nameEditInput, nameSaveBtn]);
      editNameBtn.addEventListener('click', () => {
        nameHost.hidden = !nameHost.hidden;
      });

      const keyHost = h('div', { class: 'inline', hidden: true });
      const replaceInput = D.input({
        type: 'password',
        placeholder: 'کلید API جدید',
        autocomplete: 'off',
        spellcheck: 'false'
      });
      const replaceSaveBtn = D.button('ذخیرهٔ کلید جدید', { variant: 'primary', small: true });
      replaceSaveBtn.addEventListener('click', ctx.env.withBusy(replaceSaveBtn, async () => {
        try {
          await client.patch('/admin/content-studio/providers/credentials/' + item.id, {
            apiKey: replaceInput.value.trim()
          });
          replaceInput.value = '';
          D.toast('کلید API جایگزین شد.', 'success');
          await reload();
        } catch (error) {
          D.toast((error && error.message) || 'جایگزینی کلید انجام نشد.', 'error');
        }
      }));
      D.append(keyHost, [replaceInput, replaceSaveBtn]);
      replaceKeyBtn.addEventListener('click', () => {
        keyHost.hidden = !keyHost.hidden;
      });

      const historyHost = h('div', { hidden: true });
      let historyLoaded = false;
      historyBtn.addEventListener('click', ctx.env.withBusy(historyBtn, async () => {
        if (!historyHost.hidden && historyLoaded) {
          historyHost.hidden = true;
          return;
        }
        historyHost.hidden = false;
        try {
          const data = await client.get('/admin/content-studio/providers/credentials/' + item.id + '/history');
          historyHost.textContent = '';
          const events = data.events || [];
          const usage = data.usage || [];
          historyHost.appendChild(h('div', { class: 'field-label', text: 'رویدادهای ممیزی' }));
          historyHost.appendChild(events.length
            ? table(
                ['زمان', 'عملیات', 'جزئیات'],
                events.map((event) => {
                  const view = auditEventView(event);
                  return [
                    event.createdAt ? U.formatDateTime(event.createdAt) : '—',
                    view.title,
                    auditDetailsText(view)
                  ];
                })
              )
            : h('div', { class: 'muted small', text: 'رویدادی ثبت نشده است.' }));
          historyHost.appendChild(h('div', { class: 'field-label', text: 'مصرف این API' }));
          historyHost.appendChild(usage.length
            ? table(
                ['زمان', 'وضعیت', 'سؤال', 'توکن', 'خطا'],
                usage.map((row) => [
                  row.createdAt ? U.formatDateTime(row.createdAt) : '—',
                  row.status,
                  fa(row.questionCount),
                  fa(row.totalTokens || 0),
                  row.errorCode || '—'
                ])
              )
            : h('div', { class: 'muted small', text: 'مصرفی ثبت نشده است.' }));
          historyLoaded = true;
        } catch (error) {
          historyHost.textContent = '';
          historyHost.appendChild(ctx.env.errorBox((error && error.message) || 'تاریخچه بارگذاری نشد.'));
        }
      }));

      deleteBtn.addEventListener('click', ctx.env.withBusy(deleteBtn, async () => {
        if (active) {
          D.toast('کلید فعال این ارائه‌دهنده قابل حذف نیست؛ ابتدا کلید جایگزین همین ارائه‌دهنده را فعال کنید.', 'error');
          return;
        }
        const confirmed = await D.confirmDialog({
          title: 'حذف API',
          message: 'API «' + item.displayName + '» برای همیشه حذف شود؟ کلید رمزنگاری‌شده پاک می‌شود و این عملیات بازگشت‌پذیر نیست.',
          confirmText: 'حذف',
          danger: true
        });
        if (!confirmed) return;
        try {
          await client.del('/admin/content-studio/providers/credentials/' + item.id);
          D.toast('API حذف شد.', 'success');
          await reload();
        } catch (error) {
          D.toast((error && error.message) || 'حذف انجام نشد.', 'error');
        }
      }));

      listHost.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('div', null,
            h('strong', { text: item.displayName }),
            h('div', { class: 'muted small', text: item.providerKey + ' · کلید: ' + (item.secretHint || '••••') })
          ),
          h('div', { class: 'inline' },
            active ? badge('کلید فعال ارائه‌دهنده', 'violet') : badge('غیرفعال', 'gray'),
            badge(statusInfo.label, statusInfo.tone),
            item.providerAllowed === false ? badge('نیازمند تأیید صریح سرور', 'orange') : null
          )
        ),
        h('div', { class: 'grid-2' },
          h('div', null,
            h('div', { class: 'muted small', text: 'وضعیت آخرین تست: ' + credentialTestText(item) }),
            h('div', { class: 'muted small', text: 'وضعیت سهمیه: ' + credentialQuotaLabel(item.quotaStatus) }),
            item.lastErrorCode ? h('div', { class: 'muted small', text: 'آخرین خطای Provider: ' + item.lastErrorCode }) : null
          ),
          h('div', null,
            h('div', { class: 'muted small', text: 'آخرین استفاده: ' + (item.lastUsedAt ? U.formatDateTime(item.lastUsedAt) : '—') }),
            h('div', { class: 'muted small', text: 'ثبت: ' + (item.createdAt ? U.formatDateTime(item.createdAt) : '—') }),
            h('div', { class: 'muted small', text: 'آخرین تغییر: ' + (item.updatedAt ? U.formatDateTime(item.updatedAt) : '—') })
          )
        ),
        active ? h('div', { class: 'muted small', text: 'برای حذف این کلید، ابتدا کلید جایگزین همین ارائه‌دهنده را فعال کنید.' }) : null,
        h('div', { class: 'inline' }, testBtn, activateBtn, editNameBtn, replaceKeyBtn, historyBtn, deleteBtn),
        nameHost,
        keyHost,
        historyHost
      ));
    });

    return card('مدیریت APIها', h('div', null,
      h('div', { class: 'notice' }, h('span', { text: 'می‌توانید از چند ارائه‌دهنده هم‌زمان استفاده کنید؛ برای هر ارائه‌دهنده یک کلید فعال مستقل وجود دارد. کلیدها فقط به‌صورت ماسک‌شده نمایش داده می‌شوند.' })),
      addForm,
      listHost
    ));
  }

  async function renderProvider(ctx) {
    const client = ctx.env.client;
    const [data, credsData] = await Promise.all([
      client.get('/admin/content-studio/providers'),
      client.get('/admin/content-studio/providers/credentials')
    ]);
    const host = h('div');
    ctx.body.textContent = '';
    D.append(ctx.body, [
      card('تنظیمات Provider هوش مصنوعی', h('div', null,
        h('div', { class: 'notice notice-info' }, h('span', { text: 'مدیر کل می‌تواند چند API Key را از همین پنل ثبت و مدیریت کند. Secretها فقط به‌صورت رمزنگاری‌شده روی سرور ذخیره می‌شوند و در فهرست تنها ماسک‌شده نمایش داده می‌شوند. برای هر ارائه‌دهنده یک کلید فعال مستقل نگهداری می‌شود و چند ارائه‌دهنده می‌توانند هم‌زمان فعال باشند. تنظیمات قدیمی محیط سرور (AI_API_KEY) فقط در حالت fallback تعریف‌شده استفاده می‌شود. Providerهای هزینه‌دار یا با هزینهٔ نامشخص بدون تأیید صریح مالک محصول روی سرور (AI_CONTENT_ALLOW_PAID_PROVIDER=yes) فعال یا قابل استفاده نیستند.' })),
        host
      )),
      renderCredentialManagement(ctx, credsData || { items: [], providers: [] })
    ]);
    const items = data.items || [];
    if (!items.length) {
      host.appendChild(h('div', { class: 'muted small', text: 'ارائه‌دهنده‌ای ثبت نشده است.' }));
      return;
    }
    items.forEach((item) => {
      const model = D.input({ value: item.model || '', placeholder: 'نام مدل روی سرور' });
      const notes = D.textarea({ rows: 2, value: item.notes || '' });
      const enabled = D.input({ type: 'checkbox' });
      enabled.checked = item.enabled === true;
      const save = D.button('ذخیرهٔ تنظیمات', { variant: 'ghost', small: true });
      const errorHost = h('div');
      save.addEventListener('click', ctx.env.withBusy(save, async () => {
        errorHost.textContent = '';
        try {
          await client.patch('/admin/content-studio/providers/' + encodeURIComponent(item.provider), {
            model: model.value.trim(),
            enabled: enabled.checked,
            notes: notes.value.trim()
          });
          D.toast('تنظیمات Provider ذخیره شد.', 'success');
          await renderProvider(ctx);
        } catch (error) {
          errorHost.appendChild(ctx.env.errorBox((error && error.message) || 'ذخیره انجام نشد.'));
        }
      }));
      host.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('div', null,
            h('strong', { text: item.provider }),
            h('div', { class: 'muted small', text: 'کلید API روی سرور نگهداری می‌شود؛ وضعیت پیکربندی: ' + (item.configured ? 'کامل' : 'ناقص') })
          ),
          h('div', { class: 'inline' },
            item.active ? badge('Provider فعال سیستم', 'violet') : null,
            badge(item.costLabel || PROVIDER_COST_LABELS[item.costStatus] || 'هزینه نامشخص / مشروط', PROVIDER_COST_TONES[item.costStatus] || 'orange'),
            item.requiresOptIn && !item.allowed ? badge('نیازمند تأیید صریح سرور', 'orange') : null,
            item.allowed ? badge('مجاز', 'green') : badge('مسدود', 'red'),
            item.enabled ? badge('فعال', 'green') : badge('غیرفعال', 'gray')
          )
        ),
        h('div', { class: 'grid-2' },
          D.field('مدل', model),
          h('label', { class: 'field' }, h('span', { class: 'field-label', text: 'فعال‌سازی' }), h('div', { class: 'inline' }, enabled, h('span', { class: 'small', text: 'در دسترس استودیو باشد' })))
        ),
        D.field('یادداشت', notes),
        errorHost,
        save
      ));
    });
  }

  // ------------------------------------------------------------- activity

  async function renderActivity(ctx) {
    const data = await ctx.env.client.get('/admin/content-studio/activity?pageSize=50');
    ctx.body.textContent = '';
    const items = data.items || [];
    ctx.body.appendChild(card('گزارش فعالیت‌های استودیوی محتوا', items.length
      ? h('ul', { class: 'activity-feed' }, items.map((item) => {
          const view = auditEventView(item);
          const actor = item.actorName || item.actorEmail || 'کاربر نامشخص';
          const entityName = item.entity ? AUDIT_ENTITY_LABELS[item.entity] || item.entity : '';
          const entity = entityName + (item.entityId ? (entityName ? ' · ' : '') + snippet(item.entityId, 12) : '');
          return h('li', { class: 'activity-item' },
            h('span', { class: 'activity-dot' }),
            h('div', { class: 'activity-body' },
              h('strong', { text: view.title }),
              h('span', { class: 'activity-meta', text: actor + (entity ? ' · ' + entity : '') }),
              h('span', { class: 'activity-meta', text: auditDetailsText(view) })
            ),
            h('time', { class: 'activity-time', text: item.createdAt ? U.formatDateTime(item.createdAt) : '—' })
          );
        }))
      : h('div', { class: 'muted small', text: 'رویدادی ثبت نشده است.' })));
  }

  const SECTIONS = {
    dashboard: renderDashboard,
    sources: renderSources,
    curriculum: renderCurriculum,
    generate: renderGenerate,
    review: renderReview,
    bank: renderBank,
    usage: renderUsage,
    provider: renderProvider,
    activity: renderActivity
  };

  CM.superAdminContentStudio = { render: render, TABS: TABS };
})(typeof window !== 'undefined' ? window : globalThis);
