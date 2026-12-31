/*
 * Teacher flow for uploaded HTML5 games:
 *   upload (ZIP or standalone HTML) -> validation report -> save/publish ->
 *   preview in the sandboxed player -> AI prompt generator.
 *
 * The package bytes are posted as the raw request body, so the server never
 * trusts a multipart filename or MIME type; it reads the magic bytes itself.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const G = CM.gameEngine;
  const h = D.h;

  const STATUS = {
    passed: { label: 'موفق', tone: 'green' },
    warning: { label: 'هشدار', tone: 'orange' },
    failed: { label: 'ناموفق', tone: 'red' },
    not_verifiable: { label: 'بررسی خودکار ممکن نیست', tone: 'gray' }
  };

  const RESULT_MODES = [
    { value: 'self_reported', label: 'امتیاز خودگزارش‌شده (از طریق پل بازی)' },
    { value: 'none', label: 'بدون امتیاز (فقط شرکت و تکمیل ثبت می‌شود)' }
  ];

  function client() {
    return CM.serverCtx.state.client;
  }

  function workspaceId() {
    return CM.serverCtx.state.workspaceId;
  }

  function apiBase() {
    return CM.api.baseUrl();
  }

  function csrfToken() {
    try {
      const match = String(document.cookie || '').match(/(?:^|; )cmec_csrf=([^;]*)/);
      return match ? decodeURIComponent(match[1]) : '';
    } catch (error) {
      return '';
    }
  }

  function renderReport(report, host) {
    host.textContent = '';
    if (!report || !Array.isArray(report.checks)) {
      host.appendChild(D.notice('گزارش اعتبارسنجی در دسترس نیست.', 'warn'));
      return;
    }
    const summary = report.summary || {};
    const overall = STATUS[report.status] || STATUS.warning;
    host.appendChild(
      h('div', { class: 'validation-summary' },
        D.badge('نتیجه: ' + overall.label, overall.tone),
        h('span', { class: 'muted small', text: 'موفق: ' + U.faNum(summary.passed || 0) + ' · هشدار: ' + U.faNum(summary.warning || 0) + ' · ناموفق: ' + U.faNum(summary.failed || 0) + ' · بررسی‌نشده: ' + U.faNum(summary.notVerifiable || 0) })
      )
    );
    const list = h('div', { class: 'validation-list' });
    report.checks.forEach((check) => {
      const status = STATUS[check.status] || STATUS.not_verifiable;
      list.appendChild(
        h('div', { class: 'validation-row validation-' + check.status },
          h('div', { class: 'validation-row-head' }, h('strong', { text: check.label }), D.badge(status.label, status.tone)),
          check.message ? h('p', { class: 'muted small', text: check.message }) : null
        )
      );
    });
    host.appendChild(list);
    if (report.status === 'failed') {
      host.appendChild(D.notice('این بسته تا رفع موارد ناموفق قابل انتشار نیست. فایل اصلاح‌شده را دوباره بارگذاری کنید.', 'error'));
    } else if (report.status === 'warning') {
      host.appendChild(D.notice('هشدارها مانع انتشار نیستند، اما تضمین امنیتی هم نیستند؛ پیش از تخصیص، بازی را پیش‌نمایش کنید.', 'warn'));
    }
  }

  async function uploadPackage(file, resultMode) {
    const isZip = /\.zip$/i.test(file.name);
    const headers = {
      'Content-Type': isZip ? 'application/zip' : 'text/html; charset=utf-8',
      'X-File-Name': encodeURIComponent(file.name)
    };
    const csrf = csrfToken();
    if (csrf) headers['X-CSRF-Token'] = csrf;
    let response;
    try {
      response = await fetch(apiBase() + '/workspaces/' + workspaceId() + '/game-packages?resultMode=' + encodeURIComponent(resultMode), {
        method: 'POST',
        credentials: 'include',
        headers: headers,
        body: file
      });
    } catch (error) {
      throw new Error('ارسال بسته ممکن نشد؛ اتصال را بررسی کنید.');
    }
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch (error) {
      payload = null;
    }
    if (!response.ok) {
      const message = (payload && payload.error && payload.error.message) || 'بستهٔ بازی پذیرفته نشد.';
      const failure = new Error(message);
      failure.report = payload && payload.error && payload.error.details ? payload.error.details.report : null;
      throw failure;
    }
    return payload;
  }

  // ------------------------------------------------------------- upload form

  function formFields(game) {
    const source = game || {};
    const fields = {};
    fields.title = D.input({ value: source.title || '', placeholder: 'نام بازی', maxlength: '200' });
    fields.description = D.textarea({ rows: 2, value: source.description || '', placeholder: 'توضیح کوتاه بازی' });
    fields.subject = D.input({ value: source.subject || '', placeholder: 'درس' });
    fields.grade = D.input({ value: source.grade || '', placeholder: 'پایهٔ تحصیلی' });
    fields.topic = D.input({ value: source.topic || '', placeholder: 'مبحث آموزشی' });
    fields.difficulty = D.select(G.DIFFICULTIES.map((name) => ({ value: name, label: name })), source.difficulty || 'متوسط');
    fields.estimatedMinutes = D.input({ type: 'number', min: '0', max: '600', value: String(source.estimatedMinutes || 0) });
    fields.instructions = D.textarea({ rows: 2, value: source.instructions || '', placeholder: 'راهنمای دانش‌آموز (اختیاری)' });
    fields.coverImage = D.input({ value: source.coverImage || '', placeholder: 'نشانی تصویر جلد (اختیاری)', dir: 'ltr' });
    fields.resultMode = D.select(RESULT_MODES, source.resultMode === 'none' ? 'none' : 'self_reported');
    return fields;
  }

  function collect(fields) {
    return {
      title: fields.title.value.trim(),
      description: fields.description.value.trim(),
      subject: fields.subject.value.trim(),
      grade: fields.grade.value.trim(),
      topic: fields.topic.value.trim(),
      difficulty: fields.difficulty.value,
      estimatedMinutes: Number(fields.estimatedMinutes.value) || 0,
      instructions: fields.instructions.value.trim(),
      coverImage: fields.coverImage.value.trim(),
      resultMode: fields.resultMode.value
    };
  }

  /**
   * Opens the upload/replace dialog.
   * options: { game?, file?, report?, onSaved }
   *
   * `file` and `report` are how the game preparation studio hands over a file it
   * already read and checked locally (path 3): the teacher has seen the local
   * report and the sandboxed preview, and only this dialog sends the bytes.
   */
  function open(options) {
    const opts = options || {};
    const game = opts.game || null;
    const presetFile = opts.file || null;
    const fields = formFields(game);
    const fileInput = h('input', { type: 'file', accept: '.zip,.html,.htm,application/zip,text/html', class: 'input-file' });
    const reportHost = h('div', { class: 'validation-host' });
    const errorHost = h('div');
    const saveButton = D.button(game ? 'ذخیره تغییرات' : 'بارگذاری و ذخیره', { icon: 'upload', onclick: () => submit() });
    const modal = D.modal({
      title: game ? 'ویرایش بازی HTML5' : 'بارگذاری بازی HTML5',
      subtitle: 'فایل ZIP یا یک فایل HTML مستقل؛ بازی در محیط ایزوله اجرا می‌شود.',
      wide: true,
      footer: [D.button('انصراف', { variant: 'ghost', onclick: () => modal.close() }), saveButton]
    });

    function setError(message) {
      errorHost.textContent = '';
      if (message) errorHost.appendChild(D.notice(message, 'error'));
    }

    async function submit() {
      setError('');
      const meta = collect(fields);
      if (!meta.title) return setError('نام بازی الزامی است.');
      const file = presetFile || (fileInput.files && fileInput.files[0]);
      if (!game && !file) return setError('فایل بازی (ZIP یا HTML) را انتخاب کنید.');
      if (file && !/\.(zip|html?)$/i.test(file.name)) return setError('فقط فایل ZIP یا HTML پذیرفته می‌شود.');
      if (file && file.size > CM.html5Package.LIMITS.maxPackageBytes) {
        return setError('حجم فایل بیش از حد مجاز (' + Math.round(CM.html5Package.LIMITS.maxPackageBytes / 1048576) + ' مگابایت) است.');
      }
      D.setBusy(saveButton, true);
      try {
        let packageId = game ? game.packageId : null;
        if (file) {
          const pkg = await uploadPackage(file, meta.resultMode);
          packageId = pkg.id;
          renderReport(pkg.validation, reportHost);
          if (!pkg.validation || pkg.validation.status === 'failed') {
            setError('بسته از اعتبارسنجی عبور نکرد؛ گزارش زیر را بررسی کنید.');
            D.setBusy(saveButton, false);
            return;
          }
        }
        if (game) {
          await client().patch('/games/' + game.id, Object.assign({}, meta, file ? { packageId: packageId } : {}));
          D.toast('بازی به‌روزرسانی شد.', 'success');
        } else {
          await client().post('/workspaces/' + workspaceId() + '/games', Object.assign({}, meta, { type: 'html5', packageId: packageId }));
          D.toast('بازی HTML5 ذخیره شد.', 'success');
        }
        modal.close();
        if (opts.onSaved) opts.onSaved();
      } catch (error) {
        if (error && error.report) renderReport(error.report, reportHost);
        setError(error && error.message ? error.message : 'بارگذاری انجام نشد.');
      } finally {
        D.setBusy(saveButton, false);
      }
    }

    D.append(modal.body, [
      errorHost,
      h('div', { class: 'form-grid' },
        D.field('نام بازی *', fields.title),
        D.field('درس', fields.subject),
        D.field('پایه', fields.grade),
        D.field('مبحث', fields.topic),
        D.field('سطح دشواری', fields.difficulty),
        D.field('مدت تقریبی (دقیقه)', fields.estimatedMinutes),
        D.field('نشانی تصویر جلد', fields.coverImage)
      ),
      D.field('توضیح', fields.description),
      D.field('راهنمای دانش‌آموز', fields.instructions),
      D.field('مدل نتیجه', fields.resultMode, 'بازی‌های بارگذاری‌شده هرگز «تأییدشده توسط سرور» نیستند؛ امتیاز بازی خودگزارش‌شده است یا بازی بدون امتیاز.'),
      presetFile
        ? D.field('فایل انتخاب‌شده', h('div', { class: 'studio-file-info' },
            h('span', { class: 'badge badge-violet', text: /\.zip$/i.test(presetFile.name) ? 'ZIP' : 'HTML' }),
            h('strong', { text: presetFile.name }),
            h('span', { class: 'muted small', text: Math.max(1, Math.round(presetFile.size / 1024)) + ' کیلوبایت' })
          ), 'همین فایل پس از تأیید شما به سرور فرستاده می‌شود.')
        : D.field(game ? 'جایگزینی بسته (اختیاری)' : 'فایل بازی *', fileInput, 'ZIP با index.html در ریشه، یا یک فایل HTML مستقل. حداکثر ۲۵ مگابایت.'),
      reportHost
    ]);
    if (opts.report) {
      renderReport(opts.report, reportHost);
    } else if (game && game.packageId) {
      client().get('/game-packages/' + game.packageId).then((pkg) => {
        renderReport(pkg.validation, reportHost);
      }).catch(() => {});
    }
  }

  // ------------------------------------------------------------ AI prompt UI

  function openPrompt() {
    const fields = {
      subject: D.input({ placeholder: 'مثلاً ریاضی' }),
      grade: D.input({ placeholder: 'مثلاً پایهٔ هفتم' }),
      topic: D.input({ placeholder: 'مثلاً جمع و تفریق اعداد صحیح' }),
      objective: D.input({ placeholder: 'دانش‌آموز چه چیزی را یاد بگیرد؟' }),
      idea: D.textarea({ rows: 2, placeholder: 'ایدهٔ بازی (اختیاری)' }),
      difficulty: D.select(G.DIFFICULTIES.map((name) => ({ value: name, label: name })), 'متوسط'),
      language: D.input({ value: 'فارسی' }),
      durationMinutes: D.input({ type: 'number', min: '1', max: '60', value: '5' }),
      scoring: D.select(RESULT_MODES, 'self_reported')
    };
    const output = D.textarea({ rows: 14, readonly: true, dir: 'ltr', class: 'prompt-output' });
    const modal = D.modal({
      title: 'راهنمای ساخت بازی سازگار با ایکس درس با هوش مصنوعی',
      subtitle: 'این متن را در ابزار هوش مصنوعی دلخواه خود بچسبانید و بستهٔ ZIP ساخته‌شده را در همین صفحه بارگذاری کنید.',
      wide: true,
      footer: [
        D.button('بستن', { variant: 'ghost', onclick: () => modal.close() }),
        D.button('تولید متن راهنما', { variant: 'secondary', icon: 'refresh', onclick: () => generate() }),
        D.button('کپی متن', { icon: 'copy', onclick: () => copy() })
      ]
    });

    function generate() {
      output.value = CM.html5Prompt.buildPrompt({
        subject: fields.subject.value.trim(),
        grade: fields.grade.value.trim(),
        topic: fields.topic.value.trim(),
        objective: fields.objective.value.trim(),
        idea: fields.idea.value.trim(),
        difficulty: fields.difficulty.value,
        language: fields.language.value.trim() || 'فارسی',
        durationMinutes: Number(fields.durationMinutes.value) || 5,
        scoring: fields.scoring.value
      });
    }

    async function copy() {
      if (!output.value) generate();
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(output.value);
        } else {
          output.select();
          document.execCommand('copy');
        }
        D.toast('متن راهنما کپی شد.', 'success');
      } catch (error) {
        D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب و کپی کنید.', 'warn');
      }
    }

    D.append(modal.body, [
      D.notice('بازی ساخته‌شده باید پیام‌های پل ایکس درس (شروع، پیشرفت و پایان) را بفرستد. متن راهنما همین قرارداد واقعی را به هوش مصنوعی می‌آموزد.', 'info'),
      h('div', { class: 'form-grid' },
        D.field('درس', fields.subject),
        D.field('پایه', fields.grade),
        D.field('مبحث', fields.topic),
        D.field('هدف یادگیری', fields.objective),
        D.field('سطح دشواری', fields.difficulty),
        D.field('زبان بازی', fields.language),
        D.field('مدت بازی (دقیقه)', fields.durationMinutes),
        D.field('مدل نتیجه', fields.scoring)
      ),
      D.field('ایدهٔ بازی', fields.idea),
      D.field('متن راهنما', output)
    ]);
    generate();
  }

  // ---------------------------------------------------------------- preview

  function openPreview(game) {
    client().post('/games/' + game.id + '/preview-token', {}).then((session) => {
      // Every id-shaped query parameter is validated as a uuid, so the preview
      // correlation id has to look like a real attempt id.
      const previewAttemptId = root.crypto && root.crypto.randomUUID
        ? root.crypto.randomUUID()
        : '00000000-0000-0000-0000-000000000000';
      const modal = D.modal({
        title: 'پیش‌نمایش: ' + game.title,
        subtitle: 'بازی در محیط ایزوله اجرا می‌شود و به داده‌های اپلیکیشن دسترسی ندارد.',
        wide: true,
        footer: [D.button('بستن پیش‌نمایش', { variant: 'ghost', onclick: () => close() })]
      });
      const frame = h('iframe', {
        class: 'game-html5-frame',
        sandbox: 'allow-scripts allow-forms allow-modals allow-pointer-lock allow-downloads',
        title: 'پیش‌نمایش بازی ' + game.title,
        src: session.contentUrl + '?nonce=' + encodeURIComponent(session.nonce) + '&attemptId=' + encodeURIComponent(previewAttemptId)
      });
      const status = h('div', { class: 'muted small', text: 'در انتظار پیام آماده‌شدن بازی…' });
      function onMessage(event) {
        if (event.source !== frame.contentWindow) return;
        const data = event.data;
        if (!data || typeof data !== 'object' || data.channel !== 'xdars-game' || data.version !== 1) return;
        if (data.nonce !== session.nonce || data.attemptId !== previewAttemptId) return;
        if (data.type === 'game_ready') status.textContent = 'بازی آماده است.';
        if (data.type === 'game_progress') status.textContent = 'پیشرفت: ' + U.faNum(Number((data.payload || {}).percent) || 0) + '٪';
        if (data.type === 'game_completed' || data.type === 'game_score') {
          const payload = data.payload || {};
          status.textContent = payload.score == null
            ? 'بازی پیام پایان فرستاد (بدون امتیاز).'
            : 'بازی پیام پایان فرستاد؛ امتیاز خودگزارش‌شده: ' + U.faNum(payload.score) + (payload.maxScore != null ? ' از ' + U.faNum(payload.maxScore) : '');
        }
        if (data.type === 'game_error') status.textContent = 'خطای بازی: ' + String((data.payload || {}).message || 'نامشخص');
      }
      function close() {
        window.removeEventListener('message', onMessage);
        frame.setAttribute('src', 'about:blank');
        modal.close();
      }
      window.addEventListener('message', onMessage);
      D.append(modal.body, [frame, status]);
    }).catch((error) => D.toast(error.message, 'error'));
  }

  CM.gameUpload = { open, openPrompt, openPreview, renderReport };
})(typeof window !== 'undefined' ? window : globalThis);
