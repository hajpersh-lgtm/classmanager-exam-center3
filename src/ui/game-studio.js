/*
 * Game preparation studio — the three independent paths of the game bank.
 *
 *   1. «بازی آماده دارم»            an existing game is repaired, not replaced:
 *                                   the file is checked locally and the
 *                                   conversion prompt is generated.
 *   2. «می‌خواهم بازی جدید بسازم»     the teacher's educational fields become
 *                                   the XML creation specification.
 *   3. «بازی ساخته‌شده را بارگذاری کن» the file is validated locally, played in
 *                                   the isolated local preview, and only then
 *                                   handed to the existing upload flow.
 *
 * Nothing here talks to an AI provider: the studio produces prompts and runs a
 * local preview. Uploading, server validation and publishing stay exactly where
 * they were (src/ui/game-upload.js and the games API), and the native Xdars game
 * builder keeps its own entry beside the studio.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  const RESULT_MODES = [
    { value: 'self_reported', label: 'امتیاز خودگزارش‌شده (از طریق پل بازی)' },
    { value: 'none', label: 'بدون امتیاز (فقط شرکت و تکمیل ثبت می‌شود)' }
  ];

  const SCREENS = [
    { value: 'yes', label: 'بله — شروع، توقف، ادامه، پایان و شروع مجدد' },
    { value: 'no', label: 'فقط شروع، بازی و پایان' }
  ];

  const REPLAY = [
    { value: 'yes', label: 'بله، بازی قابل تکرار باشد' },
    { value: 'no', label: 'خیر، یک دور کامل کافی است' }
  ];

  const HINTS = [
    { value: 'yes', label: 'بله، راهنمای کوتاه مرحله نمایش داده شود' },
    { value: 'no', label: 'خیر، بدون راهنمای مرحله' }
  ];

  function promptLib() {
    return CM.html5Prompt;
  }

  function previewLib() {
    return CM.gameLocalPreview;
  }

  // ------------------------------------------------------------- copy helper

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const helper = D.textarea({ rows: 2, value: text });
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.appendChild(helper);
        helper.select();
        document.execCommand('copy');
        helper.remove();
      }
      D.toast('متن کپی شد.', 'success');
      return true;
    } catch (error) {
      D.toast('کپی خودکار ممکن نشد؛ متن را دستی انتخاب و کپی کنید.', 'warn');
      return false;
    }
  }

  // ---------------------------------------------------------------- wizard

  /**
   * A short, mobile-first wizard. Each step builds its own content and may
   * block «مرحله بعد» until its own requirement is met.
   * steps: [{ label, build(api) }]
   */
  function wizard(options) {
    const opts = options || {};
    const steps = opts.steps || [];
    const indicators = h('div', { class: 'studio-steps', role: 'list' });
    const panel = h('div', { class: 'studio-panel' });
    const errorHost = h('div', { class: 'studio-error' });
    let index = 0;
    let blocked = false;

    const backButton = D.button('مرحله قبل', { variant: 'ghost', onclick: () => go(index - 1) });
    // The label changes per step («ادامه به پیش‌نمایش»، «ادامه به بارگذاری»), so
    // this button carries text only and no icon to lose on the first change.
    const nextButton = D.button('مرحله بعد', { onclick: () => go(index + 1) });

    const modal = D.modal({
      title: opts.title,
      subtitle: opts.subtitle,
      wide: true,
      onClose: () => {
        if (opts.onClose) opts.onClose();
      },
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => modal.close() }), backButton, nextButton]
    });

    const api = {
      modal: modal,
      state: opts.state || {},
      next: () => go(index + 1),
      back: () => go(index - 1),
      go: (target) => go(target),
      close: () => modal.close(),
      setError: (message) => {
        errorHost.textContent = '';
        if (message) errorHost.appendChild(D.notice(message, 'error'));
      },
      setNext: (config) => {
        const next = config || {};
        if (next.blocked != null) blocked = !!next.blocked;
        if (next.label) nextButton.textContent = next.label;
        if (next.hidden != null) nextButton.style.display = next.hidden ? 'none' : '';
        nextButton.disabled = blocked;
      },
      step: () => index
    };

    function drawIndicators() {
      indicators.textContent = '';
      steps.forEach((step, i) => {
        indicators.appendChild(h('span', {
          class: 'studio-step' + (i === index ? ' active' : '') + (i < index ? ' done' : ''),
          role: 'listitem',
          'aria-current': i === index ? 'step' : null,
          text: U.faNum(i + 1) + '. ' + step.label
        }));
      });
    }

    function go(target) {
      if (target < 0 || target >= steps.length) return;
      index = target;
      blocked = false;
      errorHost.textContent = '';
      panel.textContent = '';
      drawIndicators();
      backButton.disabled = index === 0;
      nextButton.textContent = 'مرحله بعد';
      nextButton.style.display = index >= steps.length - 1 ? 'none' : '';
      nextButton.disabled = false;
      const built = steps[index].build(api);
      if (built) D.append(panel, [built]);
    }

    D.append(modal.body, [indicators, panel, errorHost]);
    go(0);
    return api;
  }

  // ------------------------------------------------------------- path cards

  function studioCard(options) {
    return h('article', { class: 'studio-card', 'data-path': options.path },
      h('div', { class: 'studio-card-icon' }, D.icon(options.icon, 22)),
      h('h4', { class: 'studio-card-title', text: options.title }),
      h('p', { class: 'studio-card-text', text: options.text }),
      h('ol', { class: 'studio-card-steps' }, (options.steps || []).map((step) => h('li', { text: step }))),
      D.button(options.action, { icon: options.buttonIcon, onclick: options.onclick })
    );
  }

  /**
   * The studio section of the game bank page.
   * options: { catalog, classes, onUpload }
   */
  function section(options) {
    const opts = options || {};
    return h('section', { class: 'card game-studio' },
      h('div', { class: 'game-studio-head' },
        h('h3', { text: 'استودیوی آماده‌سازی بازی' }),
        h('p', { class: 'muted small', text: 'سه مسیر مستقل برای آماده‌سازی بازی آموزشی؛ همه در پایان به همین بانک بازی می‌رسند.' })
      ),
      h('div', { class: 'studio-grid' },
        studioCard({
          path: 'conversion',
          icon: 'refresh',
          title: 'بازی آماده دارم',
          text: 'فایل بازی‌ات را انتخاب کن و پرامپت تخصصی سازگارکردن آن با ایکس‌درس را بگیر.',
          steps: ['انتخاب فایل HTML یا ZIP', 'بررسی ساختار', 'دریافت پرامپت تبدیل'],
          action: 'شروع تبدیل بازی',
          buttonIcon: 'arrowLeft',
          onclick: () => openConversion(opts)
        }),
        studioCard({
          path: 'creation',
          icon: 'star',
          title: 'می‌خواهم بازی جدید بسازم',
          text: 'مشخصات بازی را وارد کن تا یک پرامپت حرفه‌ای برای ساخت بازی آموزشی تولید شود.',
          steps: ['مشخصات آموزشی', 'ایده و سبک بازی', 'تجربه و ظاهر', 'دریافت پرامپت ساخت'],
          action: 'شروع ساخت بازی',
          buttonIcon: 'arrowLeft',
          onclick: () => openCreation(opts)
        }),
        studioCard({
          path: 'upload',
          icon: 'upload',
          title: 'بازی ساخته‌شده را بارگذاری کن',
          text: 'فایل HTML یا ZIP را آزمایش کن، پیش‌نمایش بگیر و وارد بانک بازی کن.',
          steps: ['انتخاب و بررسی فایل', 'پیش‌نمایش محلی', 'بارگذاری در بانک بازی'],
          action: 'شروع بارگذاری',
          buttonIcon: 'arrowLeft',
          onclick: () => openUpload(opts)
        })
      ),
      h('p', { class: 'muted tiny studio-foot', text: 'برای ساخت بازی بومی ایکس‌درس (بدون فایل HTML5) از دکمهٔ «ساخت بازی بومی ایکس‌درس» بالای همین صفحه استفاده کنید.' })
    );
  }

  // --------------------------------------------------- shared field helpers

  function choiceField(names, placeholder) {
    const list = (names || []).filter(Boolean);
    if (!list.length) return D.input({ placeholder: placeholder || '' });
    return D.select([{ value: '', label: placeholder || '— انتخاب کنید —' }].concat(list.map((name) => ({ value: name, label: name }))), '');
  }

  function collectValue(field) {
    return String(field && field.value != null ? field.value : '').trim();
  }

  function fileInfoLine(pkg) {
    const lib = previewLib();
    return h('div', { class: 'studio-file-info' },
      h('span', { class: 'badge badge-violet', text: pkg.kind === 'zip' ? 'ZIP' : 'HTML' }),
      h('strong', { text: pkg.name }),
      h('span', { class: 'muted small', text: lib.formatBytes(pkg.size) })
    );
  }

  /**
   * Reads and checks the chosen file, then shows the report. The check is the
   * structural one from src/core/html5-package.js, run with the scoreless mode
   * so a missing bridge is a warning here and not a failure: the authoritative
   * verdict, including the teacher's result mode, comes from the server upload.
   */
  function attachFilePicker(options) {
    const opts = options || {};
    const input = h('input', { type: 'file', accept: '.zip,.html,.htm,application/zip,text/html', class: 'input-file' });
    const infoHost = h('div');
    const reportHost = h('div', { class: 'validation-host' });

    input.addEventListener('change', async () => {
      infoHost.textContent = '';
      reportHost.textContent = '';
      const file = input.files && input.files[0];
      if (!file) {
        if (opts.onPackage) opts.onPackage(null);
        return;
      }
      if (!/\.(zip|html?)$/i.test(file.name)) {
        infoHost.appendChild(D.notice('فقط فایل ZIP یا HTML پذیرفته می‌شود.', 'error'));
        if (opts.onPackage) opts.onPackage(null);
        return;
      }
      if (file.size > CM.html5Package.LIMITS.maxPackageBytes) {
        infoHost.appendChild(D.notice('حجم فایل بیش از حد مجاز (' + Math.round(CM.html5Package.LIMITS.maxPackageBytes / 1048576) + ' مگابایت) است.', 'error'));
        if (opts.onPackage) opts.onPackage(null);
        return;
      }
      infoHost.appendChild(D.notice('در حال خواندن و بررسی محلی فایل…', 'info'));
      try {
        const pkg = await previewLib().inspectFile(file, 'none');
        infoHost.textContent = '';
        infoHost.appendChild(fileInfoLine(pkg));
        previewLib().renderReport(pkg.report, reportHost);
        if (opts.onPackage) opts.onPackage(pkg);
      } catch (error) {
        infoHost.textContent = '';
        infoHost.appendChild(D.notice((error && error.message) || 'خواندن فایل ممکن نشد.', 'error'));
        if (opts.onPackage) opts.onPackage(null);
      }
    });

    return h('div', { class: 'studio-file' },
      D.field('فایل بازی', input, 'ZIP با index.html در ریشه، یا یک فایل HTML مستقل. حداکثر ۲۵ مگابایت.'),
      infoHost,
      reportHost
    );
  }

  function promptOutput(text) {
    const box = D.textarea({ rows: 20, readonly: true, dir: 'rtl', class: 'prompt-output', value: text });
    return h('div', { class: 'studio-output' },
      D.button('کپی کامل متن', { icon: 'copy', onclick: () => copyText(box.value) }),
      box
    );
  }

  // ------------------------------------------------------- path 1: convert

  function openConversion(options) {
    const opts = options || {};
    const state = { pkg: null, prompt: '' };
    const fields = {
      title: D.input({ placeholder: 'نام بازی (اختیاری)' }),
      subject: choiceField([], 'درس (اختیاری)'),
      grade: choiceField(CM.taxonomyFields.gradeNames(opts.catalog), 'پایه (اختیاری)'),
      topic: D.input({ placeholder: 'مبحث (اختیاری)' }),
      objective: D.input({ placeholder: 'هدف یادگیری (اختیاری)' }),
      scoring: D.select(RESULT_MODES, 'self_reported')
    };
    const outputHost = h('div');

    wizard({
      title: 'تبدیل بازی آماده',
      subtitle: 'همان بازی شما برای ایکس‌درس سازگار می‌شود؛ Xdars فقط فایل را محلی بررسی می‌کند و پرامپت را می‌سازد.',
      state: state,
      steps: [
        {
          label: 'انتخاب فایل و بررسی',
          build: (api) => {
            api.setNext({ blocked: true, label: 'ادامه' });
            return attachFilePicker({
              onPackage: (pkg) => {
                state.pkg = pkg;
                api.setNext({ blocked: !pkg });
              }
            });
          }
        },
        {
          label: 'مشخصات آموزشی',
          build: () => h('div', null,
            D.notice('این اطلاعات اختیاری است و فقط برای دقیق‌ترشدن متن بازی در پرامپت استفاده می‌شود.', 'info'),
            h('div', { class: 'form-grid' },
              D.field('نام بازی', fields.title),
              D.field('درس', fields.subject),
              D.field('پایه', fields.grade),
              D.field('مبحث', fields.topic)
            ),
            D.field('هدف یادگیری', fields.objective),
            D.field('مدل نتیجه', fields.scoring, 'امتیاز بازی خودگزارش‌شده است یا بازی بدون امتیاز؛ امتیاز تأییدشدهٔ سرور برای بازی HTML5 وجود ندارد.')
          )
        },
        {
          label: 'پرامپت تبدیل',
          build: (api) => {
            const lib = promptLib();
            const pkg = state.pkg || { name: '', size: 0, kind: 'zip', report: null };
            state.prompt = lib.buildConversionPrompt({
              fileName: pkg.name,
              fileSize: pkg.size,
              kind: pkg.kind,
              entryPath: pkg.report && pkg.report.entryPath,
              fileCount: pkg.report && pkg.report.files ? pkg.report.files.length : 0,
              title: collectValue(fields.title),
              subject: collectValue(fields.subject),
              grade: collectValue(fields.grade),
              topic: collectValue(fields.topic),
              objective: collectValue(fields.objective),
              scoring: fields.scoring.value,
              report: pkg.report
            });
            outputHost.textContent = '';
            outputHost.appendChild(D.notice('این متن را در ابزار هوش مصنوعی دلخواه خود بچسبانید و فایل اصلی بازی را هم همراه آن پیوست کنید؛ بدون فایل، هوش مصنوعی نمی‌تواند همان بازی را اصلاح کند.', 'warn'));
            outputHost.appendChild(D.notice('فایل شما در این مرحله به هیچ سرویس هوش مصنوعی یا سروری فرستاده نشده است؛ بررسی فقط روی همین دستگاه انجام شد.', 'info'));
            outputHost.appendChild(promptOutput(state.prompt));
            api.setNext({ hidden: true });
            return outputHost;
          }
        }
      ]
    });
  }

  // ------------------------------------------------------- path 2: create

  function openCreation(options) {
    const opts = options || {};
    const gradeNames = CM.taxonomyFields.gradeNames(opts.catalog);
    const allSubjects = (opts.catalog && opts.catalog.subjects ? opts.catalog.subjects : [])
      .filter((row) => row && row.active !== false)
      .map((row) => row.name);
    const classGrade = (opts.classes || []).map((row) => row && row.grade).filter(Boolean)[0] || '';
    const lib = promptLib();

    const state = { prompt: '' };
    const fields = {
      grade: choiceField(gradeNames, 'پایهٔ تحصیلی'),
      subject: choiceField(allSubjects, 'درس'),
      topic: D.input({ placeholder: 'مبحث' }),
      objective: D.input({ placeholder: 'هدف یادگیری' }),
      audience: D.input({ placeholder: 'گروه سنی یا سطح دانش‌آموز (اختیاری)' }),
      idea: D.textarea({ rows: 3, placeholder: 'ایدهٔ اولیهٔ بازی (اختیاری)' }),
      genre: D.select(lib.GENRES.map((name) => ({ value: name, label: name })), 'ماجراجویی'),
      mechanic: D.select(lib.MECHANICS.map((name) => ({ value: name, label: name })), 'ترکیبی'),
      stages: D.input({ type: 'number', min: '1', max: '20', value: '5' }),
      minutes: D.input({ type: 'number', min: '1', max: '60', value: '5' }),
      difficulty: D.select((CM.gameEngine ? CM.gameEngine.DIFFICULTIES : ['آسان', 'متوسط', 'دشوار']).map((name) => ({ value: name, label: name })), 'متوسط'),
      replay: D.select(REPLAY, 'yes'),
      artStyle: D.select(lib.ART_STYLES.map((name) => ({ value: name, label: name })), 'کارتونی حرفه‌ای'),
      story: D.input({ placeholder: 'فضای داستانی (اختیاری)' }),
      animation: D.select(lib.ANIMATION_LEVELS.map((name) => ({ value: name, label: name })), 'متوسط'),
      sfx: D.select([
        { value: 'بدون صدا', label: 'بدون صدا' },
        { value: 'ملایم', label: 'ملایم' },
        { value: 'پرانرژی', label: 'پرانرژی' }
      ], 'ملایم'),
      characters: D.input({ placeholder: 'شخصیت‌ها و عناصر بصری (اختیاری)' }),
      playMode: D.select(lib.PLAY_MODES.map((name) => ({ value: name, label: name })), 'فردی'),
      hints: D.select(HINTS, 'yes'),
      screens: D.select(SCREENS, 'yes'),
      scoring: D.select(RESULT_MODES, 'self_reported')
    };
    if (classGrade && fields.grade.tagName === 'SELECT') fields.grade.value = classGrade;

    function buildPrompt() {
      state.prompt = lib.buildCreationPrompt({
        grade: collectValue(fields.grade),
        subject: collectValue(fields.subject),
        topic: collectValue(fields.topic),
        objective: collectValue(fields.objective),
        audience: collectValue(fields.audience),
        idea: collectValue(fields.idea),
        genre: fields.genre.value,
        mechanic: fields.mechanic.value,
        stages: Number(fields.stages.value) || 5,
        minutes: Number(fields.minutes.value) || 5,
        difficulty: fields.difficulty.value,
        replay: fields.replay.value === 'yes',
        artStyle: fields.artStyle.value,
        story: collectValue(fields.story),
        animation: fields.animation.value,
        sfx: fields.sfx.value,
        characters: collectValue(fields.characters),
        playMode: fields.playMode.value,
        hints: fields.hints.value === 'yes',
        screens: fields.screens.value === 'yes',
        scoring: fields.scoring.value
      });
      return state.prompt;
    }

    wizard({
      title: 'ساخت بازی جدید با پرامپت تخصصی',
      subtitle: 'مشخصات آموزشی را وارد کنید؛ Xdars یک سند XML کامل برای ساخت بازی می‌سازد.',
      state: state,
      steps: [
        {
          label: 'مشخصات آموزشی',
          build: () => h('div', null,
            D.notice('فقط پایه، درس و هدف یادگیری برای ساخت یک بازی دقیق لازم است؛ بقیهٔ فیلدها اختیاری‌اند.', 'info'),
            h('div', { class: 'form-grid' },
              D.field('پایهٔ تحصیلی', fields.grade),
              D.field('درس', fields.subject),
              D.field('مبحث', fields.topic),
              D.field('گروه سنی یا سطح دانش‌آموز', fields.audience)
            ),
            D.field('هدف یادگیری', fields.objective, 'دانش‌آموز پس از بازی چه چیزی را باید بداند یا بتواند انجام دهد؟')
          )
        },
        {
          label: 'ایده و سبک بازی',
          build: () => h('div', null,
            D.field('ایدهٔ اولیهٔ بازی', fields.idea, 'اگر ایده‌ای ندارید خالی بگذارید؛ هوش مصنوعی طراحی را کامل می‌کند.'),
            h('div', { class: 'form-grid' },
              D.field('سبک بازی', fields.genre),
              D.field('مکانیک اصلی', fields.mechanic),
              D.field('تعداد مرحله‌ها', fields.stages),
              D.field('زمان تقریبی (دقیقه)', fields.minutes),
              D.field('سطح دشواری', fields.difficulty),
              D.field('امکان بازی مجدد', fields.replay)
            )
          )
        },
        {
          label: 'تجربه و ظاهر',
          build: () => h('div', null,
            h('div', { class: 'form-grid' },
              D.field('سبک گرافیکی', fields.artStyle),
              D.field('فضای داستانی', fields.story),
              D.field('میزان انیمیشن', fields.animation),
              D.field('افکت صوتی', fields.sfx),
              D.field('حالت بازی', fields.playMode),
              D.field('نمایش راهنمای مرحله', fields.hints)
            ),
            D.field('شخصیت‌ها و عناصر بصری', fields.characters),
            D.field('صفحه‌های بازی', fields.screens)
          )
        },
        {
          label: 'امتیازدهی و خروجی',
          build: () => h('div', null,
            D.field('مدل نتیجه', fields.scoring, 'حالت «امتیاز تأییدشده توسط سرور» برای بازی HTML5 وجود ندارد.'),
            D.notice('خروجی این پرامپت یک فایل index.html مستقل است: HTML، CSS و JavaScript در همان فایل، بدون کتابخانهٔ اینترنتی و بدون درخواست شبکه.', 'info')
          )
        },
        {
          label: 'پرامپت ساخت بازی',
          build: (api) => {
            buildPrompt();
            api.setNext({ hidden: true });
            return h('div', null,
              D.notice('این سند XML را کامل در ابزار هوش مصنوعی خود بچسبانید. خروجی مورد انتظار یک فایل index.html است که در مسیر سوم آزمایش و بارگذاری می‌شود.', 'warn'),
              promptOutput(state.prompt)
            );
          }
        }
      ]
    });
  }

  // ------------------------------------------------------- path 3: upload

  function openUpload(options) {
    const opts = options || {};
    const state = { pkg: null, preview: null };

    wizard({
      title: 'بارگذاری بازی ساخته‌شده',
      subtitle: 'فایل را آزمایش کنید، پیش‌نمایش بگیرید و پس از تأیید در بانک بازی بارگذاری کنید.',
      state: state,
      onClose: () => {
        if (state.preview) state.preview.cleanup();
        state.preview = null;
      },
      steps: [
        {
          label: 'انتخاب و بررسی فایل',
          build: (api) => {
            api.setNext({ blocked: true, label: 'ادامه به پیش‌نمایش' });
            return attachFilePicker({
              onPackage: (pkg) => {
                state.pkg = pkg;
                api.setNext({ blocked: !pkg || !pkg.report || pkg.report.status === 'failed' });
              }
            });
          }
        },
        {
          label: 'پیش‌نمایش محلی',
          build: (api) => {
            api.setNext({ label: 'ادامه به بارگذاری' });
            const host = h('div');
            const pkg = state.pkg;
            if (!pkg) {
              host.appendChild(D.notice('فایلی انتخاب نشده است؛ به مرحلهٔ قبل برگردید.', 'error'));
              api.setNext({ blocked: true });
              return host;
            }
            if (state.preview) state.preview.cleanup();
            state.preview = previewLib().mount({ host: host, pkg: pkg });
            state.preview.ready.then(() => {
              if (!state.preview.state.mounted) api.setNext({ label: 'ادامه بدون پیش‌نمایش' });
            });
            return host;
          }
        },
        {
          label: 'بارگذاری در بانک بازی',
          build: (api) => {
            api.setNext({ hidden: true });
            const pkg = state.pkg;
            const host = h('div');
            if (!pkg) {
              host.appendChild(D.notice('فایلی انتخاب نشده است؛ به مرحلهٔ قبل برگردید.', 'error'));
              return host;
            }
            host.appendChild(D.notice('در این مرحله اطلاعات بازی را کامل می‌کنید و بسته به سرور فرستاده می‌شود. اعتبارسنجی سمت سرور مرجع نهایی است و پیش‌نمایش رسمی پس از ذخیره در دسترس قرار می‌گیرد.', 'info'));
            host.appendChild(h('div', { class: 'studio-file-info' },
              D.badge(pkg.kind === 'zip' ? 'ZIP' : 'HTML', 'violet'),
              h('strong', { text: pkg.name }),
              h('span', { class: 'muted small', text: previewLib().formatBytes(pkg.size) })
            ));
            host.appendChild(h('div', { class: 'btn-row' },
              D.button('ادامه و تکمیل اطلاعات بازی', {
                icon: 'upload',
                onclick: () => {
                  const file = pkg.file;
                  const report = pkg.report;
                  if (state.preview) state.preview.cleanup();
                  state.preview = null;
                  api.close();
                  CM.gameUpload.open({
                    file: file,
                    report: report,
                    onSaved: opts.onUpload
                  });
                }
              })
            ));
            return host;
          }
        }
      ]
    });
  }

  CM.gameStudio = {
    section: section,
    openConversion: openConversion,
    openCreation: openCreation,
    openUpload: openUpload
  };
})(typeof window !== 'undefined' ? window : globalThis);
