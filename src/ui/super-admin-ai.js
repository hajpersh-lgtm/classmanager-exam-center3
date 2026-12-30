/*
 * Server mode — super admin: central AI operations.
 *
 * Central AI operations: usage, teacher quotas, task routing, provider
 * credentials and per-task spend controls over the shared AI gateway.
 *
 * Every write asks for the current password and a written reason; the server
 * re-checks the permission, the scoped confirmation and the reason, and writes
 * an audit row. Cost is shown only when the ledger actually stored one.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.superAdminContent;
  const h = D.h;

  const REAUTH_SCOPE = 'ai.quota';
  const STATUS_LABELS = { succeeded: 'موفق', failed: 'ناموفق', rejected: 'ردشده' };
  const STATUS_TONES = { succeeded: 'green', failed: 'red', rejected: 'orange' };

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

  function costText(value, currency) {
    if (value == null) return '—';
    return Number(value).toFixed(6) + (currency ? ' ' + currency : '');
  }

  // ----------------------------------------------------------------- status

  const STATE_TONES = {
    not_configured: 'gray',
    disabled: 'orange',
    unverified: 'violet',
    healthy: 'green',
    failing: 'red',
    unknown: 'gray'
  };

  function timestamp(value) {
    return value ? U.formatDateTime(value) : '—';
  }

  /**
   * Read-only provider diagnostics. The panel only formats the API's safe
   * status: provider, model, timeout, the two server-side gates and aggregate
   * ledger timestamps. It never receives or shows a credential, a header or a
   * provider payload, and a refresh makes no provider call.
   */
  async function renderStatus(host, options) {
    const env = S.normalizeEnv(options);
    const refresh = D.button('به‌روزرسانی وضعیت', { variant: 'ghost', icon: 'refresh' });
    refresh.addEventListener('click', env.withBusy(refresh, async () => {
      await draw();
    }));

    async function draw() {
      env.setView(host, [h('div', { class: 'card' }, h('div', { class: 'loading', text: 'در حال خواندن وضعیت ارائه‌دهنده…' }))]);
      let data;
      try {
        data = await env.client.get('/admin/ai/status');
      } catch (error) {
        env.setView(host, [h('div', { class: 'card' }, env.errorBox((error && error.message) || 'خواندن وضعیت هوش مصنوعی ممکن نشد.'))]);
        return;
      }
      const tone = STATE_TONES[data.state] || 'gray';
      const enabled = data.enabled || {};
      env.setView(host, [
        h('div', { class: 'card' },
          h('div', { class: 'card-head' },
            h('h3', { text: 'وضعیت ارائه‌دهندهٔ هوش مصنوعی' }),
            D.badge(data.stateLabel || 'نامشخص', tone),
            refresh
          ),
          h('div', { class: 'stats-grid' },
            D.statCard('ارائه‌دهنده', data.provider || '—', data.configured ? 'پیکربندی‌شده' : 'پیکربندی نشده', 'settings', data.configured ? 'blue' : 'gray'),
            D.statCard('مدل', data.model || '—', 'مدل تنظیم‌شده', 'dashboard', 'gray'),
            D.statCard('مهلت پاسخ', U.faNum(data.timeoutMs) + ' میلی‌ثانیه', 'مهلت هر درخواست', 'clock', 'gray'),
            D.statCard('دسترسی سرور', enabled.effective ? 'فعال' : 'غیرفعال', enabled.platform ? 'تنظیم پلتفرم روشن' : 'تنظیم پلتفرم خاموش', 'check', enabled.effective ? 'green' : 'orange'),
            D.statCard('آخرین موفقیت', timestamp(data.lastSuccessAt), 'از دفتر مصرف', 'up', data.lastSuccessAt ? 'green' : 'gray'),
            D.statCard('آخرین خطا', timestamp(data.lastFailureAt), data.lastError ? data.lastError.label : 'خطای ثبت‌شده‌ای نیست', 'warning', data.lastFailureAt ? 'red' : 'gray')
          ),
          D.notice(data.stateDetail || '', tone === 'red' ? 'warn' : 'info'),
          h('p', { class: 'small muted', text: 'این وضعیت فقط از پیکربندی سرور و دفتر مصرف خوانده می‌شود؛ برای نمایش آن هیچ درخواستی به ارائه‌دهنده فرستاده نمی‌شود و هیچ کلید یا مقدار محرمانه‌ای نمایش داده نمی‌شود.' }),
          data.telemetry && data.telemetry.available === false
            ? h('p', { class: 'small muted', text: 'دفتر مصرف در دسترس نبود؛ وضعیت عملیاتی نامشخص است.' })
            : null
        )
      ]);
    }

    await draw();
  }

  /**
   * One dialog for a sensitive AI operation: a required reason, the current
   * password, and the request itself. Resolves with the API result, or null.
   */
  function secureAction(options) {
    return new Promise((resolve) => {
      const requireReason = options.requireReason !== false && options.scope !== 'ai.credentials';
      const reason = requireReason ? D.textarea({ placeholder: 'دلیل این تغییر (در گزارش حسابرسی ثبت می‌شود)' }) : null;
      const password = D.input({ type: 'password', autocomplete: 'current-password' });
      const errorHost = h('div');
      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }
      const confirm = D.button(options.confirmText || 'ثبت', {
        variant: options.variant || 'primary'
      });
      let confirmBusy = false;
      confirm.addEventListener('click', async (event) => {
        if (event) event.preventDefault();
        if (confirmBusy) return;
        confirmBusy = true;
        D.setBusy(confirm, true);
        try {
            errorHost.textContent = '';
            const note = reason ? reason.value.trim() : '';
            if (reason && note.length < 3) {
              errorHost.appendChild(ctx().errorBox('دلیل این عملیات را بنویسید (حداقل ۳ نویسه).'));
              return;
            }
            if (!password.value) {
              errorHost.appendChild(ctx().errorBox('گذرواژهٔ فعلی مدیر کل را وارد کنید.'));
              return;
            }
            try {
              const grant = await client().post('/admin/reauth', { password: password.value, scope: options.scope || REAUTH_SCOPE });
              const payload = typeof options.body === 'function' ? options.body() : options.body || {};
              const requestBody = reason ? { ...payload, reason: note } : payload;
              const requestOptions = { headers: { 'x-admin-reauth': grant && grant.token } };
              const method = options.method || 'post';
              const result = method === 'delete'
                ? await client().del(options.path, requestOptions, requestBody)
                : await client()[method](options.path, requestBody, requestOptions);
              const succeeded = typeof options.successWhen === 'function'
                ? options.successWhen(result)
                : true;
              finish(result);
              m.close();
              if (succeeded) {
                D.toast(options.successMessage || 'تغییر ثبت شد.', 'success');
              } else {
                const failureMessage = typeof options.failureMessage === 'function'
                  ? options.failureMessage(result)
                  : options.failureMessage;
                D.toast(failureMessage || 'عملیات در ارائه‌دهنده ناموفق بود.', 'error');
              }
            } catch (error) {
              errorHost.appendChild(ctx().errorBox((error && error.message) || 'عملیات انجام نشد.'));
            }
        } finally {
          confirmBusy = false;
          D.setBusy(confirm, false);
        }
      });
      const m = D.modal({
        title: options.title || 'تأیید عملیات حساس',
        subtitle: 'این تغییر در سرور اعمال و در گزارش حسابرسی ثبت می‌شود.',
        onClose: () => finish(null),
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), confirm]
      });
      D.append(m.body, [
        options.message ? h('div', { class: 'notice notice-warn' }, h('span', { text: options.message })) : null,
        options.controls || null,
        reason ? D.field('دلیل (الزامی)', reason) : null,
        D.field('گذرواژهٔ فعلی مدیر کل', password),
        errorHost
      ]);
    });
  }

  // ---------------------------------------------------------- task routing

  async function renderRouting(host) {
    host.textContent = '';
    host.appendChild(h('div', { class: 'loading', text: 'در حال خواندن سیاست‌های مسیریابی…' }));
    let data;
    try {
      data = await client().get('/admin/ai/routing');
    } catch (error) {
      host.textContent = '';
      host.appendChild(ctx().errorBox((error && error.message) || 'خواندن تنظیمات مسیریابی ممکن نشد.'));
      return;
    }

    const providerRows = data.providers || [];
    const providerLabel = (id) => {
      const row = providerRows.find((item) => item.provider === id);
      return row ? (row.displayName || id) + ' (' + id + ')' + (row.configured ? ' · فعال' : ' · بدون کلید فعال') : id;
    };
    const cards = (data.tasks || []).map((task) => {
      const policy = task.policy || {};
      const mode = D.select([
        { value: 'automatic', label: 'خودکار با اولویت‌های مدیر' },
        { value: 'manual', label: 'دستی؛ مقصد اول اصلی و بقیه جایگزین' }
      ], policy.mode || 'automatic');
      const targets = D.textarea({
        rows: 3,
        placeholder: 'groq:qwen/qwen3-27b\ngemini:gemini-2.5-flash',
        value: (policy.targets || []).map((item) => item.provider + (item.model ? ':' + item.model : '')).join('\n')
      });
      const timeout = D.input({ type: 'number', min: '1000', max: '120000', value: String(policy.timeoutMs || task.defaultTimeoutMs), dir: 'ltr' });
      const tokens = D.input({ type: 'number', min: '1', max: '8192', value: String(policy.maxOutputTokens || task.defaultMaxOutputTokens), dir: 'ltr' });
      const attempts = D.input({ type: 'number', min: '1', max: '5', value: String(policy.maxAttempts || 3), dir: 'ltr' });
      const fallback = D.select([{ value: 'true', label: 'فعال' }, { value: 'false', label: 'غیرفعال' }], policy.allowFallback !== false ? 'true' : 'false');
      const save = D.button('ذخیرهٔ سیاست', { variant: 'primary', icon: 'save' });
      save.addEventListener('click', ctx().withBusy(save, async () => {
          const parsed = targets.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
            const separator = line.indexOf(':');
            return separator < 0
              ? { provider: line.toLowerCase() }
              : { provider: line.slice(0, separator).trim().toLowerCase(), model: line.slice(separator + 1).trim() };
          });
          const result = await secureAction({
            requireReason: false,
            scope: 'ai.routing',
            title: 'تغییر مسیریابی «' + task.label + '»',
            message: 'این فهرست برای همین وظیفه، فهرست مجاز ارائه‌دهندگان/مدل‌هاست. در حالت خودکار، مسیریاب فقط از همین فهرست و بر پایهٔ سلامت و سرعت انتخاب می‌کند؛ در حالت دستی، ترتیب فهرست دقیقاً رعایت می‌شود. اگر فهرست خودکار خالی باشد، فقط ارائه‌دهندهٔ قدیمیِ تنظیم‌شده روی سرور قابل استفاده است.',
            path: '/admin/ai/routing/' + encodeURIComponent(task.key),
            method: 'put',
            body: {
              mode: mode.value,
              targets: parsed,
              timeoutMs: Number(timeout.value),
              maxOutputTokens: Number(tokens.value),
              maxAttempts: Number(attempts.value),
              allowFallback: fallback.value === 'true'
            },
            confirmText: 'ذخیرهٔ سیاست',
            successMessage: 'سیاست مسیریابی ذخیره شد.'
          });
          if (result) renderRouting(host);
        }));
      return h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: task.label }),
          D.badge(task.sensitivity === 'critical' ? 'بسیار حساس' : task.sensitivity === 'high' ? 'حساس' : 'معمولی', task.sensitivity === 'critical' ? 'red' : task.sensitivity === 'high' ? 'orange' : 'gray'),
          D.badge(task.configured ? 'سیاست اختصاصی' : 'پیش‌فرض امن', task.configured ? 'green' : 'gray')
        ),
        h('p', { class: 'small muted', text: task.description }),
        h('div', { class: 'grid-2' },
          D.field('روش انتخاب مدل', mode),
          D.field('مهلت پاسخ (میلی‌ثانیه)', timeout),
          D.field('حداکثر توکن خروجی', tokens),
          D.field('حداکثر تلاش', attempts)
        ),
        D.field('ترتیب مدل‌ها (هر خط: provider یا provider:model)', targets),
        h('p', { class: 'small muted', text: 'ارائه‌دهندگان فعال: ' + providerRows.map((item) => providerLabel(item.provider)).join('، ') }),
        D.field('Fallback', fallback),
        h('p', { class: 'small muted', text: (task.requiresJson ? 'خروجی JSON اجباری است. ' : '') + (task.requiresDataMinimization ? 'پیش از ارسال، داده‌ها باید بی‌نام‌سازی شوند. ' : '') + (task.requiresHumanApproval ? 'تأیید انسانی برای نتیجه الزامی است.' : '') }),
        save
      );
    });

    host.textContent = '';
    host.appendChild(h('div', { class: 'notice notice-info' },
      h('span', { text: 'در حالت خودکار، فقط گزینه‌هایی که مدیر برای همان وظیفه در فهرست مجاز گذاشته بررسی می‌شوند؛ سلامت و سرعت ثبت‌شده انتخاب را رتبه‌بندی می‌کند. خالی‌گذاشتن فهرست، دسترسی به کلیدهای تازه را باز نمی‌کند و فقط تنظیم قدیمی سرور را حفظ می‌کند. تا وقتی برای یک وظیفه سیاست ذخیره نشده، رفتار قبلی سامانه حفظ می‌شود.' })
    ));
    host.appendChild(h('div', { class: 'grid-2' }, ...providerRows.map((item) =>
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('strong', { text: item.displayName || item.provider }),
            h('span', { class: 'small muted', dir: 'ltr', text: item.provider }), D.badge(item.configured ? 'کلید فعال دارد' : 'کلید فعال ندارد', item.configured ? 'green' : 'gray')),
        h('p', { class: 'small muted', text: item.costLabel + (item.requiresOptIn && !item.optInEnabled ? '؛ نیازمند تأیید هزینه در پنل مدیر کل' : '') })
      )
    )));
    host.appendChild(h('div', { class: 'grid-2' }, ...cards));
  }

  // ----------------------------------------------------------- provider keys

  const PROVIDER_TEST_ERROR_LABELS = Object.freeze({
    AI_INVALID_CREDENTIALS: 'کلید API نامعتبر است؛ احراز هویت ارائه‌دهنده رد شد.',
    AI_PROVIDER_ACCESS_DENIED: 'ارائه‌دهنده دسترسی این درخواست را ممنوع کرده است؛ مجوز حساب یا سیاست دسترسی را بررسی کنید.',
    AI_PROVIDER_REGION_RESTRICTED: 'ارائه‌دهنده دسترسی از موقعیت جغرافیایی یا IP سرور را محدود کرده است؛ این خطا از کلید API نیست.',
    AI_PROVIDER_REJECTED: 'ارائه‌دهنده درخواست را رد کرد؛ شناسهٔ مدل یا پارامتر درخواست را بررسی کنید.',
    AI_RATE_LIMITED: 'محدودیت نرخ درخواست ارائه‌دهنده؛ کمی بعد دوباره آزمایش کنید.',
    AI_PROVIDER_QUOTA_EXHAUSTED: 'سهمیهٔ رایگان روزانهٔ Cloudflare تمام شده است؛ درخواست متوقف شد.',
    AI_PROVIDER_CAPACITY_EXCEEDED: 'ظرفیت Cloudflare موقتاً پر است؛ چند لحظه بعد دوباره تلاش کنید.',
    AI_PROVIDER_MODEL_NOT_FOUND: 'مدل Cloudflare پیدا نشد؛ مدل پیش‌فرض یا دسترسی حساب را بررسی کنید.',
    AI_PROVIDER_PAID_MODEL: 'این مدل در Cloudflare به پلن پولی نیاز دارد؛ مدل رایگان انتخاب کنید.',
    AI_TIMEOUT: 'پاسخ ارائه‌دهنده در مهلت مقرر دریافت نشد.',
    AI_UNAVAILABLE: 'سرویس ارائه‌دهنده در دسترس نبود.',
    AI_INVALID_RESPONSE: 'پاسخ ارائه‌دهنده خالی یا نامعتبر بود.',
    AI_CONTENT_BLOCKED: 'پاسخ آزمایشی به‌دلیل سیاست محتوایی مسدود شد.'
  });

  function credentialTestErrorLabel(errorCode) {
    const code = String(errorCode || '').trim().toUpperCase();
    if (!code) return 'آزمایش اتصال ناموفق بود؛ کد خطا ثبت نشده است.';
    const label = PROVIDER_TEST_ERROR_LABELS[code];
    return label ? label + ' (' + code + ')' : 'آزمایش اتصال ناموفق بود؛ کد خطا: ' + code;
  }

  async function renderProviders(host) {
    host.classList.add('ai-provider-workspace');
    host.textContent = '';
    host.appendChild(h('div', { class: 'loading', text: 'در حال خواندن ارائه‌دهندگان…' }));
    let data;
    try {
      data = await client().get('/admin/ai/providers/credentials');
    } catch (error) {
      host.textContent = '';
      host.appendChild(ctx().errorBox((error && error.message) || 'خواندن کلیدهای ارائه‌دهندگان ممکن نشد.'));
      return;
    }

    const providerOptions = (data.providers || []).map((item) => ({
      value: item.provider,
      label: (item.displayName || item.provider) + (item.custom ? ' · سفارشی' : '') + (item.requiresOptIn && !item.optInEnabled ? ' · نیازمند تأیید مدیر' : '')
    }));
    const standardProviderOptions = providerOptions.filter((item) => item.value !== 'cloudflare_workers_ai');
    const provider = D.select(standardProviderOptions, standardProviderOptions[0] && standardProviderOptions[0].value);
    const displayName = D.input({ placeholder: 'مثلاً Groq اصلی' });
    const model = D.input({ placeholder: 'شناسه دقیق مدل، مثل qwen/qwen3-27b', dir: 'ltr' });
    const selectedProvider = () => (data.providers || []).find((item) => item.provider === provider.value);
    const syncModelCatalog = () => {
      const item = selectedProvider();
      if (item && Array.isArray(item.models) && item.models.length) {
        model.placeholder = item.models.join('، ');
        if (!item.models.includes(model.value)) model.value = item.models[0];
      } else {
        model.placeholder = 'شناسه دقیق مدل ارائه‌دهنده';
      }
    };
    provider.addEventListener('change', syncModelCatalog);
    syncModelCatalog();
    const apiKey = D.input({ type: 'password', autocomplete: 'off', placeholder: 'کلید API؛ فقط همین‌جا وارد شود' });
    const save = D.button('ثبت کلید رمزنگاری‌شده', { variant: 'primary', icon: 'lock' });
    save.addEventListener('click', ctx().withBusy(save, async () => {
        const result = await secureAction({
          scope: 'ai.credentials',
          title: 'ثبت کلید ارائه‌دهنده',
          message: 'کلید در سرور رمزنگاری می‌شود و هرگز به مرورگر بازگردانده نمی‌شود. پس از ثبت باید اتصال آن را آزمایش و سپس فعال کنید.',
          path: '/admin/ai/providers/credentials',
          method: 'post',
          body: () => ({
            provider: provider.value,
            displayName: displayName.value.trim(),
            defaultModel: model.value.trim(),
            apiKey: apiKey.value
          }),
          confirmText: 'ثبت کلید',
          successMessage: 'کلید ذخیره شد؛ هنوز فعال نیست.'
        });
        if (result) {
          apiKey.value = '';
          renderProviders(host);
        }
      }));

    const rows = data.credentials || [];
    const credentialCards = rows.length ? rows.map((row) => {
      const status = row.isActive
        ? D.badge('فعال و آمادهٔ استفاده', 'green')
        : row.lastTestStatus === 'success'
          ? D.badge('آزمایش موفق · آمادهٔ فعال‌سازی', 'blue')
          : row.lastTestStatus === 'failed'
            ? D.badge('آزمایش ناموفق', 'red')
            : D.badge('نیازمند آزمایش', 'gray');
      return h('article', { class: 'ai-credential-card' },
        h('div', { class: 'ai-credential-main' },
          h('div', { class: 'ai-credential-avatar', 'aria-hidden': 'true', text: String(row.provider || 'AI').slice(0, 2).toUpperCase() }),
          h('div', { class: 'ai-credential-info' },
            h('div', { class: 'ai-credential-title' },
              h('strong', { text: row.displayName || row.provider }),
              D.badge(row.provider, 'violet')
            ),
            h('div', { class: 'small muted', dir: 'ltr', text: row.defaultModel || 'مدل پیش‌فرض ثبت نشده' }),
            h('div', { class: 'small muted', dir: 'ltr', text: row.secretHint || '••••••••' }),
            row.lastTestStatus === 'failed' && row.lastTestError
              ? h('div', { class: 'small muted', text: credentialTestErrorLabel(row.lastTestError) })
              : null
          )
        ),
        h('div', { class: 'ai-credential-side' },
          status,
          h('div', { class: 'ai-credential-actions' },
            D.button('آزمایش اتصال', { size: 'sm', variant: 'ghost', icon: 'activity', onclick: () => credentialAction(row, 'test', host) }),
            !row.isActive && row.lastTestStatus === 'success'
              ? D.button('فعال‌سازی', { size: 'sm', variant: 'primary', icon: 'check', onclick: () => credentialAction(row, 'activate', host) })
              : null,
            !row.isActive
              ? D.button('حذف', { size: 'sm', variant: 'ghost', color: 'danger', icon: 'trash-2', onclick: () => credentialAction(row, 'delete', host) })
              : null
          )
        )
      );
    }) : [D.emptyState('هنوز کلیدی ثبت نشده است.', 'برای شروع، کلید یک ارائه‌دهنده را در فرم بالا ثبت کنید. پس از آزمایش موفق می‌توانید آن را فعال کنید.')];

    host.textContent = '';
    host.appendChild(h('section', { class: 'ai-provider-intro' },
      h('div', null,
        h('span', { class: 'ai-admin-eyebrow', text: 'PROVIDER CONNECTIONS' }),
        h('h2', { text: 'اتصال سرویس‌های هوش مصنوعی' }),
        h('p', { class: 'small muted', text: 'کلیدها به‌صورت رمزنگاری‌شده در سرور نگهداری می‌شوند. ابتدا اتصال را آزمایش کنید و فقط پس از موفقیت، کلید را فعال کنید.' })
      ),
      D.badge(fa(rows.length) + ' کلید ثبت‌شده', rows.length ? 'violet' : 'gray')
    ));
    const cloudflare = (data.providers || []).find((item) => item.provider === 'cloudflare_workers_ai');
    const cloudflareAccountId = cloudflare && cloudflare.accountId ? cloudflare.accountId : '';
    const cloudflareAccountInput = D.input({
      placeholder: 'شناسهٔ حساب Cloudflare (فقط بار اول)',
      value: cloudflareAccountId,
      dir: 'ltr'
    });
    const cloudflareTokenInput = D.input({
      type: 'password',
      autocomplete: 'off',
      placeholder: 'توکن API با دسترسی Workers AI'
    });
    const cloudflareSetup = D.button('تست و راه‌اندازی Cloudflare', { variant: 'primary', icon: 'cloud' });
    cloudflareSetup.addEventListener('click', ctx().withBusy(cloudflareSetup, async () => {
      if (!cloudflareTokenInput.value.trim()) {
        D.toast('توکن Cloudflare را وارد کنید.', 'error');
        return;
      }
      if (!cloudflareAccountId && !/^[a-f0-9]{32}$/i.test(cloudflareAccountInput.value.trim())) {
        D.toast('شناسهٔ حساب Cloudflare باید ۳۲ نویسهٔ هگزادسیمال باشد.', 'error');
        return;
      }
      const result = await secureAction({
        requireReason: false,
        scope: 'ai.credentials',
        title: 'اتصال Cloudflare Workers AI',
        message: 'Xdars ابتدا با مدل GLM-4.7-Flash یک درخواست واقعی می‌فرستد. فقط در صورت موفقیت، توکن رمزنگاری و اتصال فعال می‌شود. سهمیهٔ رایگان محدود به ۱۰٬۰۰۰ Neurons در روز است؛ در حساب Paid ممکن است مصرف اضافه هزینه داشته باشد. با این راه‌اندازی، شرایط سهمیه و صورتحساب برای این ارائه‌دهنده تأیید می‌شود.',
        path: '/admin/ai/providers/cloudflare/setup',
        method: 'post',
        body: () => ({
          accountId: cloudflareAccountId || cloudflareAccountInput.value.trim(),
          apiKey: cloudflareTokenInput.value
        }),
        confirmText: 'تست و فعال‌سازی',
        successWhen: (value) => value && value.success === true,
        successMessage: 'Cloudflare با درخواست واقعی آزمایش و فعال شد.',
        failureMessage: (value) => value && value.errorMessage ? value.errorMessage : credentialTestErrorLabel(value && value.errorCode)
      });
      if (result && result.success === true) renderProviders(host);
      else if (result && result.success === false) cloudflareTokenInput.value = '';
    }));
    host.appendChild(h('div', { class: 'card ai-provider-form-card ai-cloudflare-quick-setup' },
      h('div', { class: 'card-head' },
        h('div', { class: 'ai-section-icon', text: '☁' }),
        h('div', null,
          h('h3', { text: 'راه‌اندازی سریع Cloudflare Workers AI' }),
          h('p', { class: 'small muted', text: 'مدل، نشانی API و تنظیمات اتصال خودکار تکمیل می‌شوند؛ نیازی به ساخت ارائه‌دهندهٔ سفارشی نیست.' })
        ),
        cloudflare && cloudflare.configured ? D.badge('اتصال فعال', 'green') : D.badge('راه‌اندازی آماده', 'violet')
      ),
      cloudflareAccountId
        ? h('p', { class: 'small muted', dir: 'ltr', text: 'Account ID ذخیره‌شده: ' + cloudflareAccountId })
        : D.field('شناسهٔ حساب Cloudflare (فقط بار اول)', cloudflareAccountInput),
      D.field('توکن API با دسترسی Workers AI', cloudflareTokenInput),
      h('p', { class: 'small muted', dir: 'ltr', text: 'Model: @cf/zai-org/glm-4.7-flash' }),
      h('div', { class: 'ai-form-footer' },
        h('span', { class: 'small muted', text: 'تست واقعی، ذخیرهٔ رمزنگاری‌شده و فعال‌سازی در یک مرحله.' }),
        cloudflareSetup
      )
    ));

    const costControls = h('section', { class: 'ai-cost-consent-grid' },
      ...providerOptions.map((option) => {
        const item = (data.providers || []).find((entry) => entry.provider === option.value);
        if (!item || !item.requiresOptIn) return null;
        const allowed = item.optInEnabled === true;
        const action = D.button(allowed ? 'لغو تأیید هزینه' : 'تأیید آگاهانهٔ هزینه', {
          size: 'sm',
          variant: allowed ? 'ghost' : 'primary',
          icon: allowed ? 'shield-off' : 'shield-check',
          onclick: () => {
            secureAction({
              scope: 'ai.credentials',
              title: allowed ? 'لغو تأیید هزینهٔ ارائه‌دهنده' : 'تأیید هزینهٔ ارائه‌دهنده',
              message: allowed
                ? 'با لغو تأیید، این ارائه‌دهنده دیگر برای مسیریابی هوش مصنوعی قابل استفاده نخواهد بود.'
                : 'با تأیید، مدیر کل می‌پذیرد که هزینه، سهمیه و شرایط صورتحساب این ارائه‌دهنده را بررسی کرده است. این کار به‌تنهایی کلید را فعال نمی‌کند.',
              path: '/admin/ai/providers/' + encodeURIComponent(item.provider) + '/cost-consent',
              method: 'put',
              body: { consented: !allowed },
              confirmText: allowed ? 'لغو تأیید' : 'تأیید هزینه',
              successMessage: allowed ? 'تأیید هزینه لغو شد.' : 'تأیید هزینه در سامانه ثبت شد.'
            }).then((result) => { if (result) renderProviders(host); });
          }
        });
        return h('article', { class: 'card ai-cost-consent-card' },
          h('div', { class: 'ai-cost-consent-head' },
            h('strong', { text: item.provider }),
            D.badge(allowed ? 'تأییدشده در سامانه' : 'نیازمند تأیید', allowed ? 'green' : 'orange')
          ),
          h('p', { class: 'small muted', text: item.costLabel + ' · وابسته به مدل، حساب و سهمیهٔ ارائه‌دهنده' }),
          item.custom ? h('p', { class: 'small muted', dir: 'ltr', text: (item.models || []).join(' · ') }) : null,
          item.custom ? h('p', { class: 'small muted', dir: 'ltr', text: (item.endpointHost || 'HTTPS endpoint') + ' · OpenAI-compatible API' }) : null,
          item.consentedAt ? h('p', { class: 'small muted', text: 'آخرین تأیید: ' + timestamp(item.consentedAt) }) : null,
          action
        );
      }).filter(Boolean)
    );
    host.appendChild(costControls);
    const customKey = D.input({ placeholder: 'شناسه یکتا مثل together یا mistral', dir: 'ltr' });
    const customName = D.input({ placeholder: 'نام نمایشی سرویس‌دهنده' });
    const customEndpoint = D.input({ placeholder: 'https://api.example.com/v1/chat/completions', dir: 'ltr' });
    const customModels = D.textarea({ rows: 4, placeholder: 'model-id-1\\nmodel-id-2', dir: 'ltr' });
    const customCost = D.select([
      { value: 'unknown', label: 'هزینه یا سهمیه نامشخص' },
      { value: 'paid', label: 'هزینه‌دار' }
    ], 'unknown');
    const customSave = D.button('ثبت / به‌روزرسانی سرویس‌دهنده', { variant: 'primary', icon: 'plus' });
    customSave.addEventListener('click', ctx().withBusy(customSave, async () => {
        const result = await secureAction({
          scope: 'ai.credentials',
          title: 'ثبت سرویس‌دهندهٔ OpenAI-compatible',
          message: 'فقط APIهای سازگار با Chat Completions پشتیبانی می‌شوند. نشانی HTTPS عمومی بررسی می‌شود؛ شبکه‌های داخلی، IPهای مستقیم و مسیرهای ناامن رد می‌شوند. اگر شناسهٔ موجود را به‌روزرسانی کنی، تأیید هزینه لغو و کلیدهای قبلی غیرفعال می‌شوند و باید دوباره آزمایش شوند.',
          path: '/admin/ai/providers',
          method: 'post',
          body: {
            provider: customKey.value.trim().toLowerCase(),
            displayName: customName.value.trim(),
            endpointUrl: customEndpoint.value.trim(),
            models: customModels.value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
            costStatus: customCost.value
          },
          confirmText: 'ثبت سرویس‌دهنده',
          successMessage: 'سرویس‌دهنده ثبت شد؛ حالا تأیید هزینه و کلید آن را جداگانه تنظیم کنید.'
        });
        if (result) renderProviders(host);
      }));
    host.appendChild(h('div', { class: 'card ai-provider-form-card ai-custom-provider-card' },
      h('div', { class: 'card-head' },
        h('div', { class: 'ai-section-icon', text: '＋' }),
        h('div', null,
          h('h3', { text: 'افزودن یا به‌روزرسانی سرویس‌دهنده' }),
          h('p', { class: 'small muted', text: 'برای APIهای سازگار با OpenAI؛ بدون افزودن متغیر محیطی یا انتشار کد برای هر سرویس‌دهنده.' })
        )
      ),
      h('div', { class: 'grid-2' },
        D.field('شناسهٔ داخلی', customKey),
        D.field('نام نمایشی', customName),
        D.field('نشانی کامل Chat Completions', customEndpoint),
        D.field('طبقه‌بندی هزینه', customCost)
      ),
      D.field('شناسهٔ مدل‌ها (هر مدل در یک خط)', customModels),
      h('div', { class: 'ai-form-footer' },
        h('span', { class: 'small muted', text: 'مدل‌ها بعداً در مسیریابی هر وظیفه قابل انتخاب‌اند.' }),
        customSave
      )
    ));
    host.appendChild(h('div', { class: 'card ai-provider-form-card' },
      h('div', { class: 'card-head' },
        h('div', { class: 'ai-section-icon', text: '+' }),
        h('div', null, h('h3', { text: 'افزودن اتصال جدید' }), h('p', { class: 'small muted', text: 'اطلاعات اتصال را یک‌بار وارد کنید؛ برای هر ارائه‌دهنده کلید مستقل داشته باشید.' }))
      ),
      h('div', { class: 'grid-2' },
        D.field('سرویس‌دهنده', provider),
        D.field('نام دلخواه برای شناسایی', displayName),
        D.field('شناسهٔ مدل پیش‌فرض', model),
        D.field('کلید API', apiKey)
      ),
      h('div', { class: 'ai-form-footer' },
        h('span', { class: 'small muted', text: 'کلید شما در رابط کاربری دوباره نمایش داده نمی‌شود.' }),
        save
      )
    ));
    host.appendChild(h('section', { class: 'ai-credentials-section' },
      h('div', { class: 'ai-section-heading' },
        h('div', null, h('h3', { text: 'اتصال‌های ذخیره‌شده' }), h('p', { class: 'small muted', text: 'وضعیت و دسترسی هر اتصال را مدیریت کنید.' }))
      ),
      h('div', { class: 'ai-credential-list' }, ...credentialCards)
    ));
  }

  function credentialAction(row, action, host) {
    const labels = {
      test: ['آزمایش اتصال کلید', 'آزمایش با مدل ذخیره‌شده؛ این کار یک درخواست کوتاه به ارائه‌دهنده می‌فرستد.', '/admin/ai/providers/credentials/' + encodeURIComponent(row.id) + '/test', 'post', 'ai.credentials', 'اتصال با موفقیت آزمایش شد.'],
      activate: ['فعال‌سازی کلید', 'کلید آزمایش‌نشده فعال نمی‌شود. فقط یک کلید برای هر ارائه‌دهنده فعال می‌ماند.', '/admin/ai/providers/credentials/' + encodeURIComponent(row.id) + '/activate', 'post', 'ai.credentials', 'کلید فعال شد.'],
      delete: ['حذف کلید غیرفعال', 'این کلید نرم‌حذف می‌شود؛ سابقهٔ استفاده و حسابرسی باقی می‌ماند.', '/admin/ai/providers/credentials/' + encodeURIComponent(row.id), 'delete', 'ai.credentials', 'کلید حذف شد.']
    }[action];
    if (!labels) return;
    secureAction({
      scope: labels[4],
      title: labels[0],
      message: labels[1],
      path: labels[2],
      method: labels[3],
      confirmText: labels[0],
      successMessage: labels[5],
      successWhen: action === 'test' ? (result) => result?.success === true : undefined,
      failureMessage: action === 'test'
        ? (result) => credentialTestErrorLabel(result?.errorCode)
        : undefined
    }).then((result) => {
      if (result) renderProviders(host);
    });
  }

  // ------------------------------------------------------------------- usage

  function barChart(byDay) {
    const max = byDay.reduce((peak, row) => Math.max(peak, Number(row.requests) || 0), 0) || 1;
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'روند روزانه' }), D.badge('UTC', 'gray')),
      h('div', { style: { padding: '0 16px 16px', display: 'grid', gap: '6px' } },
        byDay.length
          ? byDay.map((row) =>
              h('div', { style: { display: 'grid', gridTemplateColumns: '110px 1fr 64px', gap: '8px', alignItems: 'center' } },
                h('span', { class: 'small muted', text: U.formatDate(row.date) }),
                h('div', { style: { background: 'var(--surface-2, #eef2f7)', borderRadius: '6px', height: '10px', overflow: 'hidden' } },
                  h('div', {
                    style: {
                      width: Math.max(4, Math.round((Number(row.requests) / max) * 100)) + '%',
                      height: '100%',
                      background: 'var(--accent, #4f46e5)'
                    }
                  })
                ),
                h('span', { class: 'small', text: fa(row.requests) + ' درخواست' })
              )
            )
          : h('div', { class: 'muted small', text: 'در این بازه درخواستی ثبت نشده است.' })
      )
    );
  }

  function breakdownTable(title, rows, keyLabel, key) {
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: title })),
      D.dataTable({
        columns: [
          { title: keyLabel, render: (row) => h('span', { dir: 'ltr', text: row[key] || '—' }) },
          { title: 'درخواست', render: (row) => fa(row.requests) },
          { title: 'موفق', render: (row) => fa(row.succeeded) },
          { title: 'ناموفق', render: (row) => fa(row.failed) },
          { title: 'توکن', render: (row) => fa(row.tokens) },
          { title: 'هزینه', render: (row) => h('span', { dir: 'ltr', text: costText(row.cost, row.costCurrency) }) }
        ],
        rows
      })
    );
  }

  function renderUsage(host) {
    const feature = D.select([{ value: '', label: 'همهٔ قابلیت‌ها' }], '');
    const provider = D.select([{ value: '', label: 'همهٔ ارائه‌دهنده‌ها' }], '');
    const status = D.select(
      [{ value: '', label: 'همهٔ وضعیت‌ها' }].concat(Object.keys(STATUS_LABELS).map((key) => ({ value: key, label: STATUS_LABELS[key] }))),
      ''
    );
    const search = D.input({ placeholder: 'نام یا ایمیل معلم' });
    // Jalali pickers: the visible day is Persian, the value sent to the API
    // stays the same `YYYY-MM-DD` key the backend contract already expects.
    const from = CM.datepicker.create({ dateOnly: true, ariaLabel: 'از تاریخ', onChange: reload });
    const to = CM.datepicker.create({ dateOnly: true, ariaLabel: 'تا تاریخ', onChange: reload });
    const summaryHost = h('div');
    const tableHost = h('div');
    const countBadge = D.badge('—', 'violet');
    let page = 1;

    function query(pageNumber) {
      const params = new URLSearchParams();
      if (feature.value) params.set('feature', feature.value);
      if (provider.value) params.set('provider', provider.value);
      if (status.value) params.set('status', status.value);
      if (search.value.trim()) params.set('q', search.value.trim());
      if (from.getValue()) params.set('from', from.getValue());
      if (to.getValue()) params.set('to', to.getValue());
      params.set('page', String(pageNumber));
      params.set('pageSize', '25');
      return params.toString();
    }

    async function refund(row) {
      const result = await secureAction({
        title: 'بازپرداخت سهمیهٔ یک درخواست ناموفق',
        message: 'این درخواست ناموفق بازپرداخت می‌شود و یک واحد به سهمیهٔ همان روز افزوده می‌شود. بازپرداخت دوباره ممکن نیست.',
        path: '/admin/ai/usage/' + encodeURIComponent(row.id) + '/refund',
        confirmText: 'بازپرداخت',
        successMessage: 'سهمیه بازپرداخت شد.'
      });
      if (result) draw();
    }

    async function draw() {
      tableHost.textContent = '';
      tableHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری مصرف…' }));
      const result = await client().get('/admin/ai/usage?' + query(page));
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = fa(result.total) + ' درخواست';
      tableHost.textContent = '';
      if (!result.items.length) {
        tableHost.appendChild(D.emptyState('درخواستی با این فیلتر پیدا نشد.', 'بازه یا فیلترها را تغییر دهید.'));
        return;
      }
      tableHost.appendChild(
        D.dataTable({
          columns: [
            { title: 'زمان', render: (row) => (row.createdAt ? U.formatDateTime(row.createdAt) : '—') },
            {
              title: 'معلم',
              render: (row) =>
                h('div', null,
                  h('div', { text: row.teacherName || '—' }),
                  row.teacherEmail ? h('span', { class: 'small muted', dir: 'ltr', text: row.teacherEmail }) : null)
            },
            { title: 'قابلیت', render: (row) => h('span', { dir: 'ltr', text: row.feature }) },
            { title: 'ارائه‌دهنده', render: (row) => h('span', { dir: 'ltr', text: (row.provider || '') + (row.model ? ' · ' + row.model : '') }) },
            { title: 'وضعیت', render: (row) => D.badge(STATUS_LABELS[row.status] || row.status, STATUS_TONES[row.status] || 'gray') },
            { title: 'توکن', render: (row) => (row.totalTokens == null ? '—' : fa(row.totalTokens)) },
            { title: 'تأخیر', render: (row) => fa(row.latencyMs) + ' ms' },
            { title: 'هزینه', render: (row) => h('span', { dir: 'ltr', text: costText(row.cost, row.costCurrency) }) },
            {
              title: 'اقدام',
              render: (row) => {
                if (row.status !== 'failed' || row.refundedAt) return h('span', { class: 'muted small', text: row.refundedAt ? 'بازپرداخت‌شده' : '—' });
                return D.button('بازپرداخت', { variant: 'ghost', small: true, icon: 'refresh', onclick: () => refund(row) });
              }
            }
          ],
          rows: result.items
        })
      );
      if ((result.totalPages || 1) > 1) {
        tableHost.appendChild(
          D.pager({
            page: result.page || page,
            totalPages: result.totalPages || 1,
            onChange: (next) => {
              page = next;
              draw().catch((error) => D.toast((error && error.message) || 'بارگذاری مصرف ممکن نشد.', 'error'));
            }
          })
        );
      }
    }

    async function loadSummary() {
      summaryHost.textContent = '';
      summaryHost.appendChild(h('div', { class: 'loading', text: 'در حال محاسبهٔ خلاصه…' }));
      const summary = await client().get('/admin/ai/usage/summary?' + query(1));
      summaryHost.textContent = '';
      summaryHost.appendChild(
        h('div', { class: 'stat-grid' },
          D.statCard('درخواست‌ها', fa(summary.totals.requests), 'در بازهٔ انتخاب‌شده', 'chart', 'violet'),
          D.statCard('موفق', fa(summary.totals.succeeded), 'پاسخ قابل استفاده', 'check', 'green'),
          D.statCard('ناموفق', fa(summary.totals.failed), 'خطای ارائه‌دهنده', 'warning', summary.totals.failed ? 'red' : 'gray'),
          D.statCard('توکن', fa(summary.totals.tokens), 'مجموع توکن ثبت‌شده', 'dashboard', 'gray'),
          D.statCard(
            'هزینهٔ ثبت‌شده',
            summary.cost.available ? costText(summary.cost.total, summary.cost.currency) : 'نامشخص',
            summary.cost.available ? fa(summary.cost.events) + ' رویداد دارای قیمت' : 'قیمت ارائه‌دهنده ثبت نشده است',
            'star',
            summary.cost.available ? 'orange' : 'gray'
          )
        )
      );
      summaryHost.appendChild(
        h('div', { class: 'grid-2' }, barChart(summary.byDay), breakdownTable('بر اساس قابلیت', summary.byFeature, 'قابلیت', 'feature'))
      );
      summaryHost.appendChild(breakdownTable('بر اساس ارائه‌دهنده', summary.byProvider, 'ارائه‌دهنده', 'provider'));
    }

    function reload() {
      // A half-typed range is not a query: nothing is sent until both fields
      // hold a real Jalali day, so a stale range is never shown as the result.
      if (!from.isValid() || !to.isValid()) {
        D.toast('تاریخ واردشده معتبر نیست؛ قالب درست ۱۴۰۵/۰۹/۲۷ است.', 'error');
        return;
      }
      page = 1;
      draw().catch((error) => D.toast((error && error.message) || 'بارگذاری مصرف ممکن نشد.', 'error'));
      loadSummary().catch((error) => {
        summaryHost.textContent = '';
        summaryHost.appendChild(ctx().errorBox((error && error.message) || 'خلاصهٔ مصرف بارگذاری نشد.'));
      });
    }

    [feature, provider, status, search].forEach((control) => control.addEventListener('change', reload));

    client()
      .get('/admin/ai/usage/facets')
      .then((facets) => {
        (facets.features || []).forEach((item) => feature.appendChild(h('option', { value: item.value, text: item.value })));
        (facets.providers || []).forEach((item) => provider.appendChild(h('option', { value: item.value, text: item.value })));
      })
      .catch(() => {});

    ctx().setView(host, [
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'فیلترها' }),
          countBadge,
          h('div', { class: 'inline' }, feature, provider, status, search, from.el, to.el,
            D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => reload() }))
        )
      ),
      summaryHost,
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'درخواست‌ها' })), tableHost)
    ]);
    loadSummary().catch((error) => {
      summaryHost.textContent = '';
      summaryHost.appendChild(ctx().errorBox((error && error.message) || 'خلاصهٔ مصرف بارگذاری نشد.'));
    });
    draw().catch((error) => {
      tableHost.textContent = '';
      tableHost.appendChild(ctx().errorBox((error && error.message) || 'بارگذاری مصرف ممکن نشد.'));
    });
  }

  // ------------------------------------------------------------------ quotas

  function renderQuotas(host) {
    const search = D.input({ placeholder: 'نام یا ایمیل معلم' });
    const tableHost = h('div');
    const countBadge = D.badge('—', 'violet');
    let page = 1;

    function setLimit(row) {
      const input = D.input({ type: 'number', min: '0', max: '100000', dir: 'ltr', value: row.hasOverride ? String(row.limit) : '' });
      return secureAction({
        title: 'تنظیم سهمیهٔ روزانهٔ ' + (row.name || 'معلم'),
        message: 'خالی‌گذاشتن مقدار، سهمیهٔ پیش‌فرض سامانه را بازمی‌گرداند.',
        path: '/admin/ai/quotas/' + encodeURIComponent(row.userId) + '/limit',
        method: 'put',
        body: () => ({ dailyLimit: input.value.trim() === '' ? null : Number(input.value) }),
        confirmText: 'ذخیرهٔ سهمیه',
        successMessage: 'سهمیه به‌روزرسانی شد.',
        controls: D.field('سهمیهٔ روزانه (خالی = پیش‌فرض)', input)
      }).then((result) => {
        if (result) draw();
      });
    }

    function adjust(row) {
      const direction = D.select(
        [{ value: 'grant', label: 'اعطای سهمیه (کاهش مصرف امروز)' }, { value: 'charge', label: 'کسر سهمیه (افزایش مصرف امروز)' }],
        'grant'
      );
      const amount = D.input({ type: 'number', min: '1', max: '100000', dir: 'ltr', value: '1' });
      return secureAction({
        title: 'تغییر کنترل‌شدهٔ سهمیهٔ ' + (row.name || 'معلم'),
        message: 'این تغییر روی مصرف امروز اثر می‌گذارد و در دفتر تغییرات سهمیه ثبت می‌شود.',
        path: '/admin/ai/quotas/' + encodeURIComponent(row.userId) + '/adjust',
        confirmText: 'اعمال تغییر',
        successMessage: 'سهمیه تغییر کرد.',
        controls: h('div', { class: 'grid-2' }, D.field('نوع تغییر', direction), D.field('تعداد', amount)),
        body: () => {
          const size = Math.abs(Math.floor(Number(amount.value) || 0));
          return { delta: direction.value === 'charge' ? size : -size };
        }
      }).then((result) => {
        if (result) draw();
      });
    }

    async function draw() {
      tableHost.textContent = '';
      tableHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری سهمیه‌ها…' }));
      const params = new URLSearchParams();
      if (search.value.trim()) params.set('q', search.value.trim());
      params.set('page', String(page));
      params.set('pageSize', '25');
      const result = await client().get('/admin/ai/quotas?' + params.toString());
      if (page > (result.totalPages || 1)) {
        page = result.totalPages || 1;
        return draw();
      }
      countBadge.textContent = fa(result.total) + ' معلم';
      tableHost.textContent = '';
      if (!result.items.length) {
        tableHost.appendChild(D.emptyState('معلمی با این جست‌وجو پیدا نشد.', ''));
        return;
      }
      tableHost.appendChild(
        D.dataTable({
          columns: [
            {
              title: 'معلم',
              render: (row) =>
                h('div', null,
                  h('div', { text: row.name || '—' }),
                  h('span', { class: 'small muted', dir: 'ltr', text: row.email || '' }))
            },
            { title: 'سهمیهٔ روزانه', render: (row) => h('span', { class: 'inline' }, fa(row.limit), row.hasOverride ? D.badge('اختصاصی', 'violet') : D.badge('پیش‌فرض', 'gray')) },
            { title: 'مصرف امروز', render: (row) => fa(row.used) },
            { title: 'باقی‌مانده', render: (row) => D.badge(fa(row.remaining), row.remaining > 0 ? 'green' : 'red') },
            {
              title: 'اقدام',
              render: (row) =>
                h('div', { class: 'inline' },
                  D.button('تنظیم سهمیه', { variant: 'ghost', small: true, icon: 'settings', onclick: () => setLimit(row) }),
                  D.button('اعطا / کسر', { variant: 'ghost', small: true, icon: 'edit', onclick: () => adjust(row) }))
            }
          ],
          rows: result.items
        })
      );
      if ((result.totalPages || 1) > 1) {
        tableHost.appendChild(
          D.pager({
            page: result.page || page,
            totalPages: result.totalPages || 1,
            onChange: (next) => {
              page = next;
              draw().catch((error) => D.toast((error && error.message) || 'بارگذاری سهمیه‌ها ممکن نشد.', 'error'));
            }
          })
        );
      }
    }

    search.addEventListener('change', () => {
      page = 1;
      draw().catch((error) => D.toast((error && error.message) || 'بارگذاری سهمیه‌ها ممکن نشد.', 'error'));
    });

    ctx().setView(host, [
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'سهمیهٔ معلمان' }),
          countBadge,
          h('div', { class: 'inline' }, search, D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh', onclick: () => draw() }))
        ),
        h('div', { class: 'small muted', style: { padding: '0 16px 12px' }, text: 'هر تغییر سهمیه نیازمند گذرواژهٔ مدیر و دلیل است و در گزارش حسابرسی ثبت می‌شود.' }),
        tableHost
      )
    ]);
    draw().catch((error) => {
      tableHost.textContent = '';
      tableHost.appendChild(ctx().errorBox((error && error.message) || 'بارگذاری سهمیه‌ها ممکن نشد.'));
    });
  }


  // --------------------------------------------------------- cost controls

  async function renderCostControls(host) {
    host.textContent = '';
    host.appendChild(h('div', { class: 'loading', text: 'در حال خواندن تعرفه‌ها و بودجه‌های روزانه…' }));
    let data;
    try {
      data = await client().get('/admin/ai/cost-controls');
    } catch (error) {
      host.textContent = '';
      host.appendChild(ctx().errorBox((error && error.message) || 'خواندن تنظیمات هزینه ممکن نشد.'));
      return;
    }

    const prices = data.prices || [];
    const budgets = data.budgets || [];
    const daily = data.daily || [];
    const tasks = data.tasks || [];
    const priceProvider = D.input({ placeholder: 'شناسه ارائه‌دهنده، مثلاً groq', dir: 'ltr' });
    const priceModel = D.input({ placeholder: 'شناسه دقیق مدل', dir: 'ltr' });
    const inputRate = D.input({ type: 'number', min: '0', max: '1000000', step: '0.000001', value: '', dir: 'ltr' });
    const outputRate = D.input({ type: 'number', min: '0', max: '1000000', step: '0.000001', value: '', dir: 'ltr' });
    const verified = D.select([
      { value: 'false', label: 'هنوز تأیید نشده' },
      { value: 'true', label: 'قیمت بررسی و تأیید شده' }
    ], 'false');
    const priceError = h('div');
    const savePrice = D.button('ثبت / به‌روزرسانی تعرفه', { variant: 'primary', icon: 'save' });

    function fillPrice(row) {
      priceProvider.value = row.provider || '';
      priceModel.value = row.model || '';
      inputRate.value = String(row.inputUsdPerMillion == null ? 0 : row.inputUsdPerMillion);
      outputRate.value = String(row.outputUsdPerMillion == null ? 0 : row.outputUsdPerMillion);
      verified.value = row.verified ? 'true' : 'false';
      priceProvider.focus();
    }

    savePrice.addEventListener('click', ctx().withBusy(savePrice, async () => {
        priceError.textContent = '';
        const provider = priceProvider.value.trim().toLowerCase();
        const model = priceModel.value.trim();
        const inputRaw = inputRate.value.trim();
        const outputRaw = outputRate.value.trim();
        const input = Number(inputRaw);
        const output = Number(outputRaw);
        if (!provider || !model || inputRaw === '' || outputRaw === '' || !Number.isFinite(input) || !Number.isFinite(output) ||
            input < 0 || output < 0 || input > 1000000 || output > 1000000) {
          priceError.appendChild(ctx().errorBox('ارائه‌دهنده، مدل و هر دو تعرفه را با مقدار معتبر وارد کنید.'));
          return;
        }
        const result = await secureAction({
          scope: 'ai.routing',
          title: 'ثبت تعرفهٔ مدل',
          message: 'تعرفه‌ها بر حسب دلار به‌ازای یک میلیون توکن هستند. گزینهٔ تأیید را فقط پس از تطبیق با تعرفهٔ رسمی ارائه‌دهنده فعال کنید؛ این قیمت مبنای کنترل سقف هزینه خواهد بود.',
          path: '/admin/ai/cost-controls/prices',
          method: 'put',
          body: {
            provider: provider,
            model: model,
            inputUsdPerMillion: input,
            outputUsdPerMillion: output,
            verified: verified.value === 'true'
          },
          confirmText: 'ثبت تعرفه',
          successMessage: 'تعرفهٔ مدل ذخیره شد.'
        });
        if (result) renderCostControls(host);
      }));

    const priceTable = D.dataTable({
      columns: [
        { title: 'ارائه‌دهنده', render: (row) => h('span', { dir: 'ltr', text: row.provider }) },
        { title: 'مدل', render: (row) => h('span', { dir: 'ltr', text: row.model }) },
        { title: 'ورودی / ۱M توکن', render: (row) => h('span', { dir: 'ltr', text: costText(row.inputUsdPerMillion, 'USD') }) },
        { title: 'خروجی / ۱M توکن', render: (row) => h('span', { dir: 'ltr', text: costText(row.outputUsdPerMillion, 'USD') }) },
        { title: 'وضعیت', render: (row) => D.badge(row.verified ? 'تأییدشده' : 'تأییدنشده', row.verified ? 'green' : 'orange') },
        { title: 'نسخه', render: (row) => fa(row.version) },
        { title: 'عملیات', render: (row) => D.button('ویرایش', { size: 'sm', variant: 'ghost', icon: 'edit', onclick: () => fillPrice(row) }) }
      ],
      rows: prices
    });

    const budgetCards = tasks.map((task) => {
      const current = budgets.find((item) => item.taskKey === task.key);
      const usage = daily.find((item) => item.taskKey === task.key);
      const configured = Boolean(current);
      const amount = D.input({
        type: 'number',
        min: '0',
        max: '1000000',
        step: '0.01',
        value: configured ? String(current.dailyBudgetUsd) : '',
        placeholder: 'خالی = بدون محدودیت',
        dir: 'ltr'
      });
      const status = !configured
        ? D.badge('بدون سقف', 'gray')
        : Number(current.dailyBudgetUsd) === 0
          ? D.badge('مسدود؛ سقف صفر', 'red')
          : D.badge('سقف فعال', 'green');
      const save = D.button('ذخیرهٔ سقف روزانه', { variant: 'primary', icon: 'save' });
      save.addEventListener('click', ctx().withBusy(save, async () => {
          const raw = amount.value.trim();
          const parsed = raw === '' ? null : Number(raw);
          if (parsed !== null && (!Number.isFinite(parsed) || parsed < 0 || parsed > 1000000)) {
            D.toast('سقف باید عددی بین صفر تا یک میلیون دلار باشد؛ خالی‌گذاشتن یعنی بدون سقف.', 'error');
            return;
          }
          const result = await secureAction({
            scope: 'ai.routing',
            title: 'تنظیم بودجهٔ «' + (task.label || task.key) + '»',
            message: raw === ''
              ? 'با حذف سقف، این وظیفه محدودیت هزینهٔ روزانه نخواهد داشت.'
              : parsed === 0
                ? 'سقف صفر توقف کامل است و درخواست این وظیفه به هیچ ارائه‌دهنده‌ای ارسال نخواهد شد.'
                : 'سقف به دلار و بر مبنای روز UTC است. پیش از هر تلاش fallback هزینه به‌صورت برآوردی رزرو می‌شود؛ مصرف نهایی بر اساس گزارش ارائه‌دهنده تسویه خواهد شد. برای هر مدل قیمت تأییدشده لازم است.',
            path: '/admin/ai/cost-controls/budgets/' + encodeURIComponent(task.key),
            method: 'put',
            body: { dailyBudgetUsd: parsed },
            confirmText: 'ذخیرهٔ بودجه',
            successMessage: 'بودجهٔ روزانه ذخیره شد.'
          });
          if (result) renderCostControls(host);
        }));

      return h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: task.label || task.key }),
          status
        ),
        h('p', { class: 'small muted', text: task.description || task.key }),
        D.field('سقف هزینهٔ روزانه (USD)', amount),
        h('div', { class: 'small muted' },
          h('div', { text: 'مصرف امروز: ' + costText(usage && usage.spentUsd, 'USD') }),
          h('div', { text: 'رزروشده: ' + costText(usage && usage.reservedUsd, 'USD') })
        ),
        save
      );
    });

    host.textContent = '';
    host.appendChild(h('div', { class: 'notice notice-info' },
      h('span', { text: 'بودجه‌ها برای هر وظیفه و بر اساس روز UTC محاسبه می‌شوند. مقدار خالی یعنی بدون سقف؛ صفر یعنی توقف کامل؛ مقدار مثبت کنترل هزینه را با رزرو برآوردی پیش از ارسال فعال می‌کند. با سقف مثبت، مدل فقط وقتی مجاز است که تعرفهٔ دقیق آن ثبت و تأیید شده باشد. رزرو برآوردی پیش از ارسال مانع شروع درخواستی می‌شود که برآورد آن از ماندهٔ بودجه بیشتر باشد؛ مبلغ نهایی به گزارش مصرف ارائه‌دهنده وابسته است. ارقام این صفحه تعرفهٔ مدیریت‌شده توسط مدیر هستند و خودکار از شرکت‌های ارائه‌دهنده دریافت نمی‌شوند.' })
    ));
    host.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'تعرفهٔ مدل‌ها' })),
      h('p', { class: 'small muted', text: 'قیمت ورودی و خروجی هر مدل بر حسب USD به‌ازای یک میلیون توکن ذخیره می‌شود. تغییر هر تعرفه نسخهٔ جدید می‌سازد و رزروهای قبلی، نرخ زمان ثبت خود را حفظ می‌کنند.' }),
      h('div', { class: 'grid-2' },
        D.field('ارائه‌دهنده', priceProvider),
        D.field('شناسهٔ مدل', priceModel),
        D.field('هزینهٔ ورودی برای یک میلیون توکن (USD)', inputRate),
        D.field('هزینهٔ خروجی برای یک میلیون توکن (USD)', outputRate),
        D.field('اعتبار قیمت', verified)
      ),
      savePrice,
      priceError,
      h('div', { style: { marginTop: '14px' } }, priceTable)
    ));
    host.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'سقف هزینهٔ وظایف' })),
      h('p', { class: 'small muted', text: 'بودجهٔ هر وظیفه مستقل از سهمیهٔ تعداد درخواست معلمان است. یک رزرو سهمیهٔ معلم در کل زنجیرهٔ fallback حفظ می‌شود.' }),
      h('div', { class: 'grid-2' }, ...budgetCards)
    ));
  }

  // --------------------------------------------------------- observability

  async function renderObservability(host) {
    host.textContent = '';
    const refresh = D.button('به‌روزرسانی', { variant: 'ghost', icon: 'refresh' });
    const body = h('div');
    refresh.addEventListener('click', () => load().catch((error) => D.toast((error && error.message) || 'بارگذاری پایش ممکن نشد.', 'error')));
    host.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h3', { text: 'پایش عملیاتی مرکز هوش مصنوعی' }),
        D.badge('۲۴ ساعت اخیر', 'violet'),
        refresh
      ),
      h('p', { class: 'small muted', text: 'آمار تجمیعی درخواست‌ها، تأخیر، fallback و مدارشکن‌ها. این صفحه هیچ درخواست آزمایشی به ارائه‌دهندگان ارسال نمی‌کند و اطلاعات معلم، دانش‌آموز، متن ورودی یا کلیدها را نمایش نمی‌دهد.' })
    ));
    host.appendChild(body);

    async function load() {
      body.textContent = '';
      body.appendChild(h('div', { class: 'loading', text: 'در حال جمع‌آوری شاخص‌های عملیاتی…' }));
      const data = await client().get('/admin/ai/observability');
      body.textContent = '';
      const activity = data.activity || [];
      const circuits = data.circuits || [];
      const budgets = data.budgets || [];
      const total = activity.reduce((sum, row) => sum + Number(row.requests || 0), 0);
      const succeeded = activity.reduce((sum, row) => sum + Number(row.succeeded || 0), 0);
      const failed = activity.reduce((sum, row) => sum + Number(row.failed || 0), 0);
      const fallbacks = activity.reduce((sum, row) => sum + Number(row.fallbackRequests || 0), 0);
      const open = circuits.filter((row) => row.state === 'open' || row.state === 'half_open').length;
      body.appendChild(h('div', { class: 'stat-grid' },
        D.statCard('درخواست‌های وظیفه‌محور', fa(total), '۲۴ ساعت اخیر', 'chart', 'violet'),
        D.statCard('موفق', fa(succeeded), 'درخواست‌های ثبت‌شده', 'check', 'green'),
        D.statCard('ناموفق', fa(failed), 'نیازمند بررسی', 'warning', failed ? 'red' : 'gray'),
        D.statCard('درخواست‌های دارای fallback', fa(fallbacks), 'حداقل یک جایگزینی', 'git-branch', 'orange'),
        D.statCard('مدارشکن باز یا نیمه‌باز', fa(open), 'از مجموع ' + fa(circuits.length), 'shield-alert', open ? 'orange' : 'green')
      ));

      body.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'عملکرد به تفکیک وظیفه، ارائه‌دهنده و مدل' })),
        activity.length ? D.dataTable({
          columns: [
            { title: 'وظیفه', render: (row) => h('span', { dir: 'ltr', text: row.taskKey || '—' }) },
            { title: 'ارائه‌دهنده / مدل', render: (row) => h('div', null, h('div', { text: row.provider || '—' }), h('span', { class: 'small muted', dir: 'ltr', text: row.model || '—' })) },
            { title: 'درخواست', render: (row) => fa(row.requests) },
            { title: 'موفق / ناموفق', render: (row) => fa(row.succeeded) + ' / ' + fa(row.failed) },
            { title: 'Fallback', render: (row) => fa(row.fallbackRequests) },
            { title: 'میانگین / P95', render: (row) => fa(row.avgLatencyMs) + ' / ' + fa(row.p95LatencyMs) + ' ms' },
            { title: 'هزینه USD', render: (row) => costText(row.costUsd, 'USD') },
            { title: 'آخرین درخواست', render: (row) => timestamp(row.lastRequestAt) }
          ],
          rows: activity
        }) : D.emptyState('هنوز دادهٔ عملیاتی وظیفه‌محور ثبت نشده است.', 'پس از اجرای وظایف متصل به درگاه مشترک، شاخص‌ها اینجا ظاهر می‌شوند.')
      ));

      body.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'وضعیت مدارشکن‌ها' })),
        circuits.length ? D.dataTable({
          columns: [
            { title: 'وظیفه', render: (row) => h('span', { dir: 'ltr', text: row.taskKey }) },
            { title: 'ارائه‌دهنده / مدل', render: (row) => h('span', { dir: 'ltr', text: row.provider + ' · ' + row.model }) },
            { title: 'وضعیت', render: (row) => D.badge(row.state === 'closed' ? 'بسته' : row.state === 'open' ? 'باز' : 'نیمه‌باز', row.state === 'closed' ? 'green' : 'orange') },
            { title: 'خطاها', render: (row) => fa(row.failures) },
            { title: 'بازگشایی', render: (row) => fa(row.reopenCount) },
            { title: 'پایان توقف', render: (row) => timestamp(row.openedUntil) },
            { title: 'آخرین تغییر', render: (row) => timestamp(row.updatedAt) }
          ],
          rows: circuits
        }) : D.emptyState('هنوز رکوردی برای مدارشکن‌ها وجود ندارد.', 'مدارشکن فقط پس از مشاهدهٔ خطاهای موقت ایجاد می‌شود.')
      ));

      body.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'بودجهٔ روزانه و مصرف امروز' })),
        budgets.length ? D.dataTable({
          columns: [
            { title: 'وظیفه', render: (row) => h('span', { dir: 'ltr', text: row.taskKey }) },
            { title: 'سقف روزانه', render: (row) => costText(row.dailyBudgetUsd, 'USD') },
            { title: 'مصرف قطعی', render: (row) => costText(row.spentUsd, 'USD') },
            { title: 'رزروشده', render: (row) => costText(row.reservedUsd, 'USD') }
          ],
          rows: budgets
        }) : D.emptyState('برای هیچ وظیفه‌ای سقف هزینه تنظیم نشده است.', 'تنظیم بودجه از بخش «هزینه و بودجه» انجام می‌شود.')
      ));
      body.appendChild(h('p', { class: 'small muted', text: 'زمان تولید گزارش: ' + timestamp(data.generatedAt) + ' · آمار فعالیت بر اساس دفتر مصرف و به‌صورت تجمیعی است؛ داده‌های قدیمی‌تر از ۲۴ ساعت در جدول عملکرد نمایش داده نمی‌شوند.' }));
    }

    await load();
  }

  // ------------------------------------------------------------------- page

  async function render(body) {
    body.classList.add('ai-admin-page');
    const host = h('div', { class: 'ai-admin-content' });
    const statusHost = h('div', { class: 'ai-admin-status' });
    const usageButton = D.button('مصرف و هزینه', { variant: 'secondary', icon: 'chart', onclick: () => show('usage') });
    const quotaButton = D.button('سهمیه‌ها', { variant: 'ghost', icon: 'users', onclick: () => show('quotas') });
    const routingButton = D.button('مسیریابی وظایف', { variant: 'ghost', icon: 'git-branch', onclick: () => show('routing') });
    const providersButton = D.button('ارائه‌دهندگان و کلیدها', { variant: 'ghost', icon: 'key-round', onclick: () => show('providers') });
    const costButton = D.button('هزینه و بودجه', { variant: 'ghost', icon: 'wallet', onclick: () => show('costs') });
    const observabilityButton = D.button('پایش و سلامت', { variant: 'ghost', icon: 'activity', onclick: () => show('observability') });
    let view = 'usage';

    function show(next) {
      view = next;
      [usageButton, quotaButton, routingButton, providersButton, costButton, observabilityButton].forEach((button, index) => {
        const active = ['usage', 'quotas', 'routing', 'providers', 'costs', 'observability'][index] === view;
        button.className = 'btn ' + (active ? 'btn-secondary' : 'btn-ghost');
      });
      host.textContent = '';
      if (view === 'usage') renderUsage(host);
      else if (view === 'quotas') renderQuotas(host);
      else if (view === 'routing') renderRouting(host);
      else if (view === 'costs') renderCostControls(host);
      else if (view === 'observability') renderObservability(host);
      else renderProviders(host);
    }

    const nav = h('nav', { class: 'ai-admin-nav', 'aria-label': 'بخش‌های مرکز هوش مصنوعی' },
      usageButton, routingButton, providersButton, costButton, observabilityButton, quotaButton
    );
    ctx().setView(body, [
      h('section', { class: 'ai-admin-hero' },
        h('div', { class: 'ai-admin-hero-copy' },
          h('span', { class: 'ai-admin-eyebrow', text: 'XDARS · AI CONTROL CENTER' }),
          h('h1', { text: 'مرکز هوش مصنوعی' }),
          h('p', { text: 'همهٔ ارائه‌دهندگان، مدل‌ها، مسیریابی و هزینه‌ها در یک فضای مدیریتی.' })
        ),
        h('div', { class: 'ai-admin-hero-mark', 'aria-hidden': 'true' }, h('span', { text: 'AI' }))
      ),
      nav,
      statusHost,
      host
    ]);
    renderStatus(statusHost, { client: client(), state: state() }).catch(() => {});
    show('usage');
  }

  CM.superAdminAi = { render: render, renderStatus: renderStatus };
})(typeof window !== 'undefined' ? window : globalThis);
