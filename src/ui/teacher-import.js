/*
 * CMQ import workspace: upload a package, read the validation report, then
 * review, edit, reorder, delete, add and approve questions before anything is
 * copied into the question bank.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const Q = CM.CMQ;
  const I = CM.ImportService;
  const h = D.h;

  const filterState = {};

  // The mode chosen on the prompt card. The upload card reads the same value,
  // so the package is checked, reviewed and gated in the mode its prompt was
  // generated in — never in a different one.
  const promptState = { autoGradeOnly: true };

  /** How this question will be marked once it is in the bank. */
  function gradingBadge(type) {
    const meta = S.QUESTION_TYPES[type];
    if (!meta) return null;
    return meta.auto
      ? D.badge('تصحیح خودکار', 'green')
      : D.badge('تصحیح دستی', 'orange');
  }

  function optionLines(value) {
    return String(value || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  function pairLines(value) {
    return optionLines(value).map((line) => {
      const parts = line.split(/\s*[|←→]\s*/);
      return { id: '', left: (parts[0] || '').trim(), right: (parts[1] || '').trim() };
    });
  }

  function issueList(items, tone) {
    const list = h('ul', { class: 'cmq-issue-list' + (tone ? ' is-' + tone : '') });
    (items || []).forEach((item) => {
      const text = typeof item === 'string' ? item : (item && item.message) || '';
      if (!text) return;
      list.appendChild(h('li', { text: text }));
    });
    return list;
  }

  function renderReport(result) {
    const wrap = h('div', { class: 'cmq-report' });
    if (result.errors && result.errors.length) {
      wrap.appendChild(h('div', { class: 'notice notice-error' },
        D.icon('x', 17),
        h('div', null, h('b', { text: 'بسته پذیرفته نشد (' + U.faNum(result.errors.length) + ' خطا)' }))
      ));
      wrap.appendChild(issueList(result.errors, 'error'));
    }
    if (result.warnings && result.warnings.length) {
      wrap.appendChild(h('details', { class: 'cmq-details', open: result.ok ? true : false },
        h('summary', { text: 'هشدارهای بسته (' + U.faNum(result.warnings.length) + ')' }),
        issueList(result.warnings, 'warn')
      ));
    }
    if (result.ok && result.stats) {
      const stats = result.stats;
      wrap.appendChild(h('div', { class: 'chip-row', style: { marginTop: '10px' } },
        D.badge(U.faNum(stats.questionCount) + ' سؤال', 'violet'),
        D.badge(U.faNum(stats.byStatus.invalid || 0) + ' ناقص', 'red'),
        D.badge(U.faNum(stats.assetCount || 0) + ' تصویر', 'gray')
      ));
      // Completeness is the per-question verdict this workflow runs on: a
      // question missing a mandatory field never blocks the package, and the
      // teacher sees which question still needs what. No source document is
      // read, uploaded or compared here.
      const questions = Array.isArray(result.questions) ? result.questions : [];
      // In the fully automatic mode a complete question can still be blocked by
      // its type, so the report counts it as needing work, not as ready.
      const blocked = (q) => !Q.isTeacherApprovable(q) || (promptState.autoGradeOnly && !Q.isAutoGradableDraft(q));
      const incomplete = questions.filter(blocked);
      if (questions.length) {
        wrap.appendChild(h('div', { class: 'chip-row', style: { marginTop: '8px' } },
          D.badge(U.faNum(questions.length - incomplete.length) + ' کامل و آمادهٔ تأیید', 'green'),
          D.badge(U.faNum(incomplete.length) + ' نیازمند تکمیل', incomplete.length ? 'orange' : 'gray')
        ));
        if (incomplete.length) {
          const list = h('div', { class: 'cmq-rejected-list', style: { marginTop: '8px' } });
          incomplete.slice(0, 12).forEach((row, index) => {
            const missing = Q.missingMandatoryFields(row).map((item) => item.label).join('، ');
            list.appendChild(h('div', { class: 'cmq-rejected-item' },
              h('b', { text: 'سؤال ' + U.faNum(row.number || index + 1) }),
              h('p', { text: 'فیلدهای ناقص: ' + missing })
            ));
          });
          wrap.appendChild(list);
        }
      }
    }
    if (result.ignored && result.ignored.length) {
      wrap.appendChild(h('p', { class: 'tiny muted', text: 'فایل‌های نادیده‌گرفته‌شده: ' + result.ignored.slice(0, 6).join('، ') }));
    }
    return wrap;
  }

  /** The one builder every prompt surface renders: copy, download and preview. */
  function promptText(autoGradeOnly) {
    return CM.CMQ_PROMPT.build({ autoGradeOnly: autoGradeOnly !== false });
  }

  function promptFileName(autoGradeOnly) {
    return 'xdars-cmq-prompt-v' + CM.CMQ_PROMPT.version + (autoGradeOnly !== false ? '-auto-grade' : '-keep-types') + '.txt';
  }

  function copyPrompt(autoGradeOnly) {
    const text = promptText(autoGradeOnly);
    const done = () => D.toast('پرامپت کپی شد؛ آن را در گفت‌وگو با هوش مصنوعی جای‌گذاری کنید.', 'ok');
    const fallback = () => {
      const area = D.textarea({ value: text, rows: 12 });
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand('copy');
        done();
      } catch (err) {
        D.toast('کپی خودکار ممکن نشد؛ متن پرامپت را دستی انتخاب و کپی کنید.', 'error');
      }
      area.remove();
    };
    if (root.navigator && root.navigator.clipboard && root.navigator.clipboard.writeText) {
      root.navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
  }

  function renderPromptCard() {
    // Default: every question must come out in a format Xdars grades by itself.
    const toggle = h('input', { type: 'checkbox', checked: promptState.autoGradeOnly });
    const hint = h('p', { class: 'tiny muted' });
    const preview = h('pre', { class: 'cmq-prompt' });
    const paint = () => {
      toggle.checked = promptState.autoGradeOnly;
      preview.textContent = promptText(promptState.autoGradeOnly);
      hint.textContent = promptState.autoGradeOnly
        ? 'هوش مصنوعی نوع مناسب هر سؤال را از میان قالب‌های استاندارد Xdars انتخاب می‌کند و سؤال‌های تشریحی و پاسخ کوتاه را به قالب‌های عینی و خودکار تبدیل می‌کند. پاسخ کوتاه و تشریحی در این حالت مجاز نیستند.'
        : 'نوع اصلی هر سؤال حفظ می‌شود؛ سؤال‌های تشریحی برای تصحیح دستی می‌مانند و پاسخ کوتاه هم مجاز است.';
    };
    toggle.addEventListener('change', () => {
      promptState.autoGradeOnly = toggle.checked;
      paint();
    });
    paint();

    const card = h('section', { class: 'card cmq-card-panel' },
      h('div', { class: 'cmq-panel-head' },
        h('div', null,
          h('h3', { text: 'پرامپت استاندارد استخراج CMQ Xdars (روش دستی)' }),
          h('p', { class: 'muted', text: 'این پرامپت را همراه فایل PDF در هر دستیار هوش مصنوعی (ChatGPT، Claude، Gemini و…) استفاده کنید. خروجی آن یک بسته CMQ Xdars قابل بارگذاری است.' })
        ),
        h('div', { class: 'inline' },
          D.button('کپی پرامپت', { small: true, icon: 'copy', onclick: () => copyPrompt(promptState.autoGradeOnly) }),
          D.button('دانلود پرامپت', {
            variant: 'secondary',
            small: true,
            icon: 'download',
            onclick: () => D.downloadFile(promptFileName(promptState.autoGradeOnly), promptText(promptState.autoGradeOnly), 'text/plain')
          })
        )
      ),
      h('label', { class: 'check' }, toggle, h('span', { text: 'تبدیل همهٔ سؤال‌ها به قالب‌های کاملاً قابل تصحیح خودکار' })),
      hint,
      h('details', { class: 'cmq-details' },
        h('summary', { text: 'مشاهده متن کامل پرامپت (نسخه ' + U.faNum(CM.CMQ_PROMPT.version) + ')' }),
        preview
      )
    );
    return card;
  }

  function renderUploadCard() {
    const fileInput = D.input({ type: 'file', accept: '.zip,application/zip', class: 'cmq-file-input' });
    const host = h('div', { class: 'cmq-upload-report' });
    const drop = h('div', { class: 'cmq-drop' },
      h('div', { class: 'cmq-drop-icon' }, D.icon('upload', 26)),
      h('b', { text: 'بسته CMQ را انتخاب کنید یا اینجا رها کنید' }),
      h('p', { class: 'muted', text: 'فایل ZIP شامل manifest.json، questions.json و پوشه assets. حداکثر ۲۰ مگابایت.' }),
      D.button('انتخاب فایل ZIP', { icon: 'upload', onclick: () => fileInput.click() }),
      fileInput
    );
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      handleFile(file, host);
    });
    ['dragenter', 'dragover'].forEach((type) => {
      drop.addEventListener(type, (event) => {
        event.preventDefault();
        drop.classList.add('is-over');
      });
    });
    ['dragleave', 'drop'].forEach((type) => {
      drop.addEventListener(type, (event) => {
        event.preventDefault();
        drop.classList.remove('is-over');
      });
    });
    drop.addEventListener('drop', (event) => {
      const file = event.dataTransfer && event.dataTransfer.files ? event.dataTransfer.files[0] : null;
      handleFile(file, host);
    });
    return h('section', { class: 'card cmq-card-panel' },
      h('div', { class: 'cmq-panel-head' },
        h('div', null,
          h('h3', { text: 'بارگذاری بسته CMQ Xdars' }),
          h('p', { class: 'muted', text: 'اعتبارسنجی کامل در همین مرورگر انجام می‌شود؛ این بررسی امنیتی سمت سرور نیست و هیچ سؤالی خودکار منتشر نمی‌شود.' })
        )
      ),
      drop,
      host
    );
  }

  async function handleFile(file, host) {
    host.textContent = '';
    if (!file) return;
    const name = String(file.name || '');
    if (!/\.zip$/i.test(name)) {
      host.appendChild(D.notice('فقط بسته ZIP با پسوند ‎.zip‎ پذیرفته می‌شود.', 'error'));
      return;
    }
    const busy = D.notice('در حال بررسی ساختار و اعتبار بسته…', 'info');
    host.appendChild(busy);
    try {
      const bytes = await D.readFileBuffer(file);
      const result = await Q.validatePackage(bytes);
      // Oversized package images are re-encoded here when the browser can, so
      // they are not silently dropped from the reviewed question.
      if (result.ok && Q.optimizeAssets) await Q.optimizeAssets(result);
      host.textContent = '';
      host.appendChild(renderReport(result));
      if (!result.ok) {
        D.toast('بسته معتبر نیست؛ گزارش خطاها را ببینید.', 'error');
        return;
      }
      // The package is reviewed in the mode its prompt was generated in, so a
      // question the automatic mode can not score is named here.
      if (promptState.autoGradeOnly) {
        const blocked = Q.autoGradeConversionIssues(result.questions);
        if (blocked.length) {
          host.appendChild(D.notice('در حالت کاملاً خودکار، ' + U.faNum(blocked.length) + ' سؤال تا اصلاح نوع، ساختار یا منشأ پاسخ قابل تأیید نیست: ' + blocked.slice(0, 3).map((row) => row.message).join(' — '), 'warn'));
        }
      }
      const batch = I.createBatch(result, { fileName: name, size: file.size, autoGradeOnly: promptState.autoGradeOnly });
      D.toast('بسته تأیید شد؛ ' + U.faNum(batch.questions.length) + ' سؤال برای بازبینی آماده است.', 'ok');
      CM.shell.navigate('import/' + batch.id);
    } catch (err) {
      host.textContent = '';
      host.appendChild(D.notice('بررسی بسته انجام نشد: ' + (err && err.message ? err.message : 'خطای نامشخص'), 'error'));
    }
  }

  function batchRow(batch) {
    const counts = batch.counts;
    const statusLabel = batch.status === 'committed' ? 'منتقل‌شده به بانک' : 'در حال بازبینی';
    return h('div', { class: 'cmq-batch-row' },
      h('div', { class: 'cmq-batch-main' },
        h('b', { text: batch.fileName }),
        h('div', { class: 'tiny muted', text: 'ثبت: ' + U.formatDateTime(batch.createdAt) + ' · ' + statusLabel }),
        h('div', { class: 'chip-row' },
          D.badge(U.faNum(counts.total) + ' سؤال', 'gray'),
          D.badge(U.faNum(counts.approved) + ' تأییدشده', counts.approved ? 'green' : 'gray'),
          counts.invalid ? D.badge(U.faNum(counts.invalid) + ' ناقص', 'red') : null,
          counts.review ? D.badge(U.faNum(counts.review) + ' نیازمند بازبینی', 'orange') : null
        )
      ),
      D.button(batch.status === 'committed' ? 'مشاهده' : 'ادامه بازبینی', {
        small: true,
        variant: 'secondary',
        icon: 'arrowLeft',
        onclick: () => CM.shell.navigate('import/' + batch.id)
      })
    );
  }

  function renderHome(container) {
    container.appendChild(D.pageHead(
      'ورود سؤال از بسته CMQ Xdars',
      'سؤال‌های استخراج‌شده توسط هوش مصنوعی را بازبینی کنید؛ هیچ سؤالی بدون تأیید شما به بانک سؤال نمی‌رود.',
      [D.button('بانک سؤال', { variant: 'secondary', icon: 'bank', onclick: () => CM.shell.navigate('bank') })]
    ));
    container.appendChild(renderUploadCard());
    container.appendChild(renderPromptCard());

    const batches = I.listBatches();
    const listCard = h('section', { class: 'card cmq-card-panel' },
      h('div', { class: 'cmq-panel-head' }, h('h3', { text: 'بسته‌های واردشده' }))
    );
    if (!batches.length) {
      listCard.appendChild(D.emptyState('هنوز بسته‌ای وارد نکرده‌اید', 'پس از بارگذاری یک بسته CMQ، سؤال‌ها اینجا برای بازبینی فهرست می‌شوند.'));
    } else {
      batches.forEach((batch) => listCard.appendChild(batchRow(batch)));
    }
    container.appendChild(listCard);

    container.appendChild(h('section', { class: 'card cmq-card-panel cmq-help' },
      h('h3', { text: 'روش ورود سؤال' }),
      h('p', { text: 'استخراج با هوش مصنوعی به‌صورت دستی، تحویل بسته CMQ، بازبینی و تأیید معلم. این برنامه هیچ سندی را بارگذاری، مقایسه یا تطبیق نمی‌دهد.' })
    ));
  }

  function sourcePanel(q) {
    const panel = h('aside', { class: 'cmq-source' });
    // The panel shows what the package says about the question itself. It names
    // no page, document or excerpt: approving is a decision about the question,
    // not about a file, so the card never offers a document to check.
    panel.appendChild(h('div', { class: 'cmq-source-head' },
      h('b', { text: 'اطلاعات سؤال' })
    ));
    if (q.originalType && q.originalType !== 'manual') {
      panel.appendChild(h('div', { class: 'cmq-source-line' },
        h('span', { class: 'muted', text: 'نوع در بسته: ' }),
        h('span', { text: Q.CMQ_TYPES[q.originalType] || q.originalType })
      ));
    }

    const gallery = D.assetGallery(q.assets, { alt: 'تصویر سؤال' });
    if (gallery) {
      panel.appendChild(h('div', { class: 'cmq-source-block' }, h('b', { text: 'تصویرهای سؤال' }), gallery));
    } else if ((q.assets || []).length) {
      panel.appendChild(h('div', { class: 'cmq-source-block' },
        h('b', { text: 'تصویرهای پیوست‌شده' }),
        h('p', { class: 'tiny muted', text: (q.assets || []).map((a) => a.path).join('، ') })
      ));
    }
    if ((q.formulas || []).length) {
      const box = h('div', { class: 'cmq-source-block' }, h('b', { text: 'فرمول‌ها (LaTeX)' }));
      CM.math.appendFormulas(box, q.formulas);
      panel.appendChild(box);
    }
    const warnings = (q.warnings || []).concat((q.extractorWarnings || []).map((message) => ({ message: message, severity: 'warn' })));
    if (warnings.length) {
      panel.appendChild(h('div', { class: 'cmq-source-block' },
        h('b', { text: 'هشدارها و ابهام‌ها (' + U.faNum(warnings.length) + ')' }),
        issueList(warnings)
      ));
    }
    return panel;
  }

  /**
   * The standard subject list of a grade, plus the current value. The list comes
   * from the shared taxonomy, never from a copy kept in this screen.
   */
  function subjectChoices(gradeName, current) {
    const T = CM.taxonomy;
    let names = [];
    if (T) names = T.subjectsForGrade(gradeName, null) || [];
    if (!names.length && T) names = (T.SUBJECTS || []).slice();
    if (current && names.indexOf(current) < 0) names = names.concat([current]);
    return names;
  }

  // The grade the teacher's current class or workspace already states. It only
  // seeds a question that carries no grade of its own; the package's grade and
  // the teacher's own choice always win over it. It is resolved on every call:
  // a grade cached from an earlier form would outrank the class the teacher
  // switched to since.
  function contextGrade() {
    try {
      const classes = CM.Service && CM.Service.listClasses ? CM.Service.listClasses() : [];
      const workspace = CM.Service && CM.Service.getWorkspace ? CM.Service.getWorkspace() : null;
      if (!CM.teacherDefaults) return '';
      return CM.teacherDefaults.defaultGrade({ classes: classes, workspace: workspace }) || '';
    } catch (err) {
      return '';
    }
  }

  function questionCard(batch, q, index, total) {
    const locked = batch.status === 'committed';
    // Approval is decided by completeness alone: a question with every mandatory
    // field present can be approved by the teacher, and no source document is
    // part of that decision.
    const complete = Q.isTeacherApprovable(q);
    // In the fully automatic mode the type rule is part of approval: a complete
    // short-answer or essay question still can not enter this batch.
    const autoBlocked = batch.autoGradeOnly === true && !Q.isAutoGradableDraft(q);
    const approvable = complete && !autoBlocked;
    const card = h('article', { class: 'cmq-q cmq-q-' + q.status + (approvable ? '' : ' is-incomplete') });
    // Filled by syncTypeBlocks, so the badge always describes the selected type.
    const gradingSlot = h('span', { class: 'chip-row' });

    const header = h('div', { class: 'cmq-q-head' },
      h('div', { class: 'cmq-q-title' },
        h('span', { class: 'cmq-q-index', text: U.faNum(index + 1) }),
        h('div', null,
          h('b', { text: q.number ? 'سؤال شماره ' + q.number : 'سؤال ' + U.faNum(index + 1) }),
          h('div', { class: 'tiny muted', text: 'شناسه بسته: ' + q.cmqId + ' · ' + (S.QUESTION_TYPES[q.type] ? S.QUESTION_TYPES[q.type].label : 'نوع نامشخص') })
        )
      ),
      h('div', { class: 'cmq-q-badges' },
        approvable
          ? D.badge('کامل و آمادهٔ تأیید', 'green')
          : autoBlocked ? D.badge('نیازمند اصلاح نوع یا پاسخ', 'orange') : D.badge('نیازمند تکمیل', 'orange'),
        gradingSlot,
        q.approved ? D.badge('تأییدشده', 'green') : null,
        q.approved ? D.badge('بارم تأییدشده', 'gray') : null,
        q.bankQuestionId ? D.badge('در بانک سؤال', 'violet') : null
      ),
      h('div', { class: 'cmq-q-tools' },
        D.iconButton('up', 'انتقال به بالا', () => move(batch, q, -1, index === 0, locked), 'cmq-move'),
        D.iconButton('down', 'انتقال به پایین', () => move(batch, q, 1, index === total - 1, locked), 'cmq-move'),
        D.iconButton('trash', 'حذف سؤال', () => removeQuestion(batch, q, locked), 'danger')
      )
    );
    card.appendChild(header);
    // The correct answer, in the form its own question type answers in. The
    // shared summary keeps this card and the server-mode review card showing
    // exactly the same thing.
    if (CM.cmqReviewCard && CM.cmqReviewCard.answerBlock) card.appendChild(CM.cmqReviewCard.answerBlock(q));

    const text = D.textarea({ rows: 3, value: q.text, placeholder: 'متن سؤال…' });
    const typeSelect = D.select(
      Object.keys(S.QUESTION_TYPES).map((key) => ({ value: key, label: S.QUESTION_TYPES[key].label })),
      q.type === 'unsupported' ? 'mcq' : q.type
    );
    // A missing or unusable score stays empty so the teacher decides it; a score
    // the package stated is filled in and stays editable.
    const points = D.input({
      type: 'number',
      min: '0.25',
      max: '100',
      step: 'any',
      dir: 'ltr',
      value: q.points == null ? '' : String(q.points),
      placeholder: 'بارم'
    });
    const scoreHint = q.scoreState === 'pdf'
      ? 'بارم اعلام‌شده در بسته؛ می‌توانید آن را تغییر دهید.'
      : q.scoreState === 'invalid'
        ? 'بارم بسته معتبر نبود؛ مقدار درست را وارد کنید.'
        : q.scoreState === 'missing'
          ? 'بارم در بسته مشخص نشده است؛ آن را تعیین کنید.'
          : q.scoreState === 'suggested'
            ? 'پیشنهاد هوش مصنوعی؛ با ذخیره تأیید می‌شود.'
            : '';
    // The subject is chosen from the standard catalog of the package's grade,
    // so one subject is never stored under two spellings. A subject the catalog
    // does not know stays visible as its own option instead of being dropped.
    // The grade is a mandatory field: a package that states none leaves it empty
    // and the teacher picks it here, so a question is never approved with an
    // invented level.
    // The package's own grade first, then the grade the teacher's class or
    // workspace already states — so the teacher never re-picks «ششم» by hand.
    const packageGrade = batch && batch.manifest && batch.manifest.source ? batch.manifest.source.grade : '';
    const grade = D.select(
      [{ value: '', label: '— انتخاب نشده —' }].concat((S.GRADES || []).map((name) => ({ value: name, label: name }))),
      q.grade || packageGrade || contextGrade()
    );
    const subject = D.select(
      [{ value: '', label: '— انتخاب نشده —' }].concat(subjectChoices(grade.value, q.subject).map((name) => ({ value: name, label: name }))),
      q.subject || ''
    );
    /** Repaints the subject list from the shared taxonomy of the chosen grade. */
    function syncSubjectOptions() {
      const previous = subject.value;
      const names = subjectChoices(grade.value, previous);
      subject.textContent = '';
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = '— انتخاب نشده —';
      subject.appendChild(blank);
      names.forEach((name) => {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        if (name === previous) option.selected = true;
        subject.appendChild(option);
      });
      // A subject the new grade does not offer is dropped, never kept silently.
      subject.value = names.indexOf(previous) >= 0 ? previous : '';
    }
    grade.addEventListener('change', syncSubjectOptions);
    const topic = D.input({ value: q.topic || '', placeholder: 'موضوع' });
    // درس (شماره) is numeric and separate from the chapter name.
    const lesson = D.input({
      type: 'number',
      min: '1',
      max: '99',
      step: '1',
      dir: 'ltr',
      value: q.lesson == null ? '' : String(q.lesson),
      placeholder: 'شماره درس'
    });
    const lessonTo = D.input({
      type: 'number',
      min: '1',
      max: '99',
      step: '1',
      dir: 'ltr',
      value: q.lessonTo == null ? '' : String(q.lessonTo),
      placeholder: 'تا درس (اختیاری)'
    });
    // The chapter name sits beside the lesson numbers: it is stored on the draft
    // and travels to the bank question exactly as the teacher types it.
    const chapter = D.input({ value: q.chapter || '', placeholder: 'فصل' });
    const difficulty = D.select(
      [{ value: '', label: '— انتخاب نشده —' }].concat(S.DIFFICULTIES.map((d) => ({ value: d, label: d }))),
      q.difficulty || ''
    );
    const explanation = D.textarea({ rows: 2, value: q.explanation || '', placeholder: 'توضیح یا معیار تصحیح (اختیاری)' });

    const options = D.textarea({ rows: Math.max(2, (q.options || []).length), value: (q.options || []).join('\n'), placeholder: 'هر گزینه در یک خط' });
    const correct = D.select([], '', {});
    const accepted = D.textarea({ rows: 2, value: (q.acceptedAnswers || []).join('\n'), placeholder: 'هر پاسخ پذیرفته‌شده در یک خط' });
    const tfCorrect = D.select([{ value: '', label: '— انتخاب نشده —' }, { value: 'true', label: 'درست' }, { value: 'false', label: 'نادرست' }],
      q.correct === true ? 'true' : q.correct === false ? 'false' : '');
    const tfStatements = D.textarea({
      rows: Math.max(3, (q.statements || []).length),
      value: (q.statements || []).join('\n'),
      placeholder: 'هر خط یک گزاره مستقل (۳ تا ۶ گزاره)'
    });
    let tfGroupValues = Array.isArray(q.correctValues) ? q.correctValues.slice() : [];
    let previousTfStatements = (q.statements || []).slice();
    const tfGroupRows = h('div', { class: 'cmq-field-block' });
    function syncTfGroupRows() {
      const statements = optionLines(tfStatements.value);
      const previous = new Map(previousTfStatements.map((statement, index) => [String(statement || '').trim(), tfGroupValues[index]]));
      tfGroupValues = statements.map((statement) => previous.has(String(statement || '').trim()) ? previous.get(String(statement || '').trim()) : null);
      previousTfStatements = statements.slice();
      tfGroupRows.textContent = '';
      statements.forEach((statement, index) => {
        const answer = D.select([
          { value: '', label: '— انتخاب پاسخ —' },
          { value: 'true', label: 'درست' },
          { value: 'false', label: 'نادرست' }
        ], tfGroupValues[index] === true ? 'true' : tfGroupValues[index] === false ? 'false' : '');
        answer.addEventListener('change', () => {
          tfGroupValues[index] = answer.value === 'true' ? true : answer.value === 'false' ? false : null;
        });
        tfGroupRows.appendChild(h('div', { class: 'inline', style: { flexWrap: 'wrap', marginBottom: '6px' } },
          h('span', { class: 'q-num', text: U.faNum(index + 1) }),
          h('span', { class: 'grow', text: statement }),
          answer
        ));
      });
    }
    tfStatements.addEventListener('input', syncTfGroupRows);
    syncTfGroupRows();
    let correctIndexes = Array.isArray(q.correctIndexes) ? q.correctIndexes.slice() : [];
    const multiCorrectHost = h('div', { class: 'cmq-field-block' });
    const pairs = D.textarea({
      rows: Math.max(2, (q.pairs || []).length),
      value: (q.pairs || []).map((pair) => pair.left + ' | ' + pair.right).join('\n'),
      placeholder: 'هر جفت در یک خط: مورد ستون اول | پاسخ ستون دوم'
    });
    const shuffle = h('input', { type: 'checkbox', checked: q.shuffleRight === true });
    const numericAnswer = D.input({ type: 'number', step: 'any', dir: 'ltr', value: q.numericAnswer == null ? '' : String(q.numericAnswer), placeholder: 'پاسخ عددی صحیح' });
    const tolerance = D.input({ type: 'number', min: '0', step: 'any', dir: 'ltr', value: String(q.tolerance || 0), placeholder: 'خطای مجاز' });
    const caseSensitive = h('input', { type: 'checkbox', checked: q.caseSensitive === true });

    function syncCorrectOptions() {
      const previous = correct.value;
      const lines = optionLines(options.value);
      correct.textContent = '';
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = '— انتخاب نشده —';
      correct.appendChild(blank);
      lines.forEach((line, i) => {
        const option = document.createElement('option');
        option.value = String(i);
        option.textContent = U.faNum(i + 1) + '. ' + line;
        correct.appendChild(option);
      });
      if (previous !== '' && Number(previous) < lines.length) correct.value = previous;
      else if (q.correct != null && Number(q.correct) < lines.length) correct.value = String(q.correct);
      else correct.value = '';
    }

    function syncMultiCorrect() {
      const lines = optionLines(options.value);
      correctIndexes = correctIndexes.filter((index) => index < lines.length);
      multiCorrectHost.textContent = '';
      const box = h('div', { class: 'chip-row' });
      lines.forEach((line, i) => {
        const check = h('input', { type: 'checkbox', checked: correctIndexes.indexOf(i) >= 0 });
        check.addEventListener('change', () => {
          if (check.checked) {
            if (correctIndexes.indexOf(i) < 0) correctIndexes.push(i);
          } else {
            correctIndexes = correctIndexes.filter((index) => index !== i);
          }
          correctIndexes.sort((a, b) => a - b);
        });
        box.appendChild(h('label', { class: 'inline tiny', style: { gap: '5px', minHeight: '44px' } },
          check, h('span', { text: U.faNum(i + 1) + '. ' + line })
        ));
      });
      multiCorrectHost.appendChild(D.field('پاسخ‌های صحیح *', box, 'برای نمره کامل، دانش‌آموز باید دقیقاً همین مجموعه را انتخاب کند.'));
    }
    options.addEventListener('input', () => {
      syncCorrectOptions();
      syncMultiCorrect();
    });
    syncCorrectOptions();
    syncMultiCorrect();

    const optionsBlock = h('div', { class: 'cmq-field-block' },
      D.field('گزینه‌ها', options, 'هر گزینه در یک خط؛ ترتیب اصلی حفظ می‌شود.'),
      D.field('گزینه صحیح', correct)
    );
    const acceptedBlock = h('div', { class: 'cmq-field-block' },
      D.field('پاسخ‌های پذیرفته‌شده', accepted),
      h('label', { class: 'inline tiny', style: { gap: '6px', minHeight: '44px' } }, caseSensitive,
        h('span', { text: 'مقایسه به بزرگی و کوچکی حروف حساس باشد.' })
      )
    );
    const tfBlock = h('div', { class: 'cmq-field-block' }, D.field('پاسخ درست/نادرست', tfCorrect));
    const tfGroupBlock = h('div', { class: 'cmq-field-block' }, D.field('گزاره‌ها (هر خط یک گزاره)', tfStatements), tfGroupRows, D.notice('۳ تا ۶ گزاره مستقل؛ پاسخ هر گزاره جدا ثبت می‌شود و بارم سؤال به‌طور مساوی تقسیم خواهد شد.', 'info'));
    const matchingBlock = h('div', { class: 'cmq-field-block' },
      D.field('جفت‌های تطبیق', pairs, 'هر خط یک جفت: مورد ستون اول | پاسخ ستون دوم. حداقل دو جفت لازم است.'),
      h('label', { class: 'inline tiny', style: { gap: '6px', minHeight: '44px' } }, shuffle,
        h('span', { text: 'ترتیب ستون دوم برای دانش‌آموز تصادفی شود.' })
      )
    );
    const numericBlock = h('div', { class: 'cmq-field-block' },
      h('div', { class: 'cmq-field-row' }, D.field('پاسخ عددی صحیح', numericAnswer), D.field('خطای مجاز', tolerance))
    );

    function syncTypeBlocks() {
      const type = typeSelect.value;
      gradingSlot.textContent = '';
      const badge = gradingBadge(type);
      if (badge) gradingSlot.appendChild(badge);
      optionsBlock.hidden = type !== 'mcq';
      multiCorrectHost.hidden = type !== 'multi';
      acceptedBlock.hidden = type !== 'short' && type !== 'fill';
      tfBlock.hidden = type !== 'tf';
      tfGroupBlock.hidden = type !== 'tf_group';
      matchingBlock.hidden = type !== 'matching';
      numericBlock.hidden = type !== 'numeric';
    }
    typeSelect.addEventListener('change', syncTypeBlocks);
    syncTypeBlocks();

    // The package's formula sources stay editable and are typeset right here by
    // the bundled offline renderer; an unsupported formula keeps its source.
    const formulas = D.textarea({
      rows: Math.min(4, Math.max(2, (q.formulas || []).length)),
      value: (q.formulas || []).join('\n'),
      placeholder: 'هر فرمول LaTeX در یک خط (اختیاری)'
    });
    formulas.setAttribute('dir', 'ltr');
    const formulaPreview = h('div', { class: 'cmq-formula-preview' });
    const paintFormulas = () => {
      formulaPreview.textContent = '';
      CM.math.appendFormulas(formulaPreview, formulas.value.split(/\r?\n/).filter((line) => line.trim()));
    };
    formulas.addEventListener('input', paintFormulas);
    paintFormulas();

    // The editor's warnings are built with the field list instead of being
    // inserted into it afterwards, so the card renders the same way everywhere.
    const fieldNotices = [];
    if (q.type === 'unsupported') {
      fieldNotices.push(D.notice('نوع «' + (Q.CMQ_TYPES[q.originalType] || q.originalType) + '» در این نسخه تصحیح خودکار نمی‌شود. برای تأیید، نوع سؤال را به یکی از انواع پشتیبانی‌شده تغییر دهید و پاسخ صحیح را تعیین کنید.', 'warn'));
    }
    if (autoBlocked) {
      fieldNotices.push(D.notice(Q.AUTO_GRADE_BLOCK_MESSAGE, 'warn'));
    }
    if (!complete) {
      const missing = Q.missingMandatoryFields(q).map((row) => row.label).join('، ');
      fieldNotices.push(D.notice('این سؤال کامل نیست و تا تکمیل فیلدهای اجباری قابل تأیید نیست: ' + missing, 'warn'));
    }

    const fields = h('div', { class: 'cmq-fields' },
      fieldNotices,
      D.field('متن سؤال', text),
      h('div', { class: 'cmq-field-row' },
        D.field('نوع سؤال', typeSelect),
        D.field('بارم', points, scoreHint),
        D.field('سطح دشواری', difficulty)
      ),
      optionsBlock,
      multiCorrectHost,
      acceptedBlock,
      tfBlock,
      tfGroupBlock,
      matchingBlock,
      numericBlock,
      h('div', { class: 'cmq-field-row' }, D.field('پایه', grade), D.field('درس', subject), D.field('موضوع', topic)),
      h('div', { class: 'cmq-field-row' }, D.field('شماره درس', lesson), D.field('تا درس', lessonTo, 'برای بازهٔ درس‌ها؛ مثلاً ۱۰ تا ۱۵.'), D.field('فصل', chapter)),
      D.field('توضیح / معیار تصحیح', explanation),
      D.field('فرمول‌ها (LaTeX)', formulas, 'هر فرمول در یک خط؛ متن اصلی برای ویرایش و خروجی حفظ می‌شود.'),
      formulaPreview
    );
    const body = h('div', { class: 'cmq-q-body' }, fields, sourcePanel(q));
    card.appendChild(body);

    const saveBtn = D.button('ذخیره تغییرات', {
      small: true,
      icon: 'check',
      disabled: locked,
      onclick: () => {
        const type = typeSelect.value;
        const patch = {
          text: text.value,
          type: type,
          points: points.value === '' ? null : Number(points.value),
          grade: grade.value,
          subject: subject.value,
          topic: topic.value,
          chapter: chapter.value,
          lesson: lesson.value === '' ? null : Number(lesson.value),
          lessonTo: lessonTo.value === '' ? null : Number(lessonTo.value),
          difficulty: difficulty.value,
          explanation: explanation.value,
          formulas: formulas.value.split(/\r?\n/).filter((line) => line.trim())
        };
        if (type === 'mcq') {
          patch.options = optionLines(options.value);
          patch.correct = correct.value === '' ? null : Number(correct.value);
        } else if (type === 'multi') {
          patch.options = optionLines(options.value);
          patch.correctIndexes = correctIndexes.slice();
        } else if (type === 'tf') {
          patch.correct = tfCorrect.value === '' ? null : tfCorrect.value === 'true';
        } else if (type === 'tf_group') {
          patch.statements = optionLines(tfStatements.value);
          patch.correctValues = patch.statements.map((_, index) => tfGroupValues[index] === true ? true : tfGroupValues[index] === false ? false : null);
        } else if (type === 'matching') {
          patch.pairs = pairLines(pairs.value);
          patch.shuffleRight = shuffle.checked;
        } else if (type === 'numeric') {
          patch.numericAnswer = numericAnswer.value === '' ? null : Number(numericAnswer.value);
          patch.tolerance = Number(tolerance.value) || 0;
        } else if (type === 'short' || type === 'fill') {
          patch.acceptedAnswers = optionLines(accepted.value);
          patch.caseSensitive = caseSensitive.checked;
        } else if (type === 'essay') {
          patch.options = [];
          patch.correct = null;
          patch.correctIndexes = [];
          patch.pairs = [];
          patch.numericAnswer = null;
          patch.acceptedAnswers = [];
        }
        try {
          I.updateDraftQuestion(batch.id, q.id, patch);
          D.toast('تغییرات سؤال ذخیره شد.', 'ok');
          CM.shell.refresh();
        } catch (err) {
          D.toast(err.message || 'ذخیره تغییرات انجام نشد.', 'error');
        }
      }
    });

    const approveBtn = q.approved
      ? D.button('لغو تأیید', { variant: 'secondary', small: true, disabled: locked, onclick: () => setApproved(batch, q, false, locked) })
      : D.button('تأیید سؤال', { small: true, icon: 'check', disabled: locked || q.status === 'invalid' || !approvable, onclick: () => setApproved(batch, q, true, locked) });

    const footer = h('div', { class: 'cmq-q-foot' },
      saveBtn,
      approveBtn,
      h('span', { class: 'tiny muted', text: !approvable
        ? (autoBlocked ? Q.AUTO_GRADE_BLOCK_MESSAGE : 'تا تکمیل فیلدهای اجباری تأیید ممکن نیست.')
        : q.approved ? 'این سؤال برای انتقال به بانک آماده است.' : 'پس از بازبینی، تأیید کنید.' })
    );
    card.appendChild(footer);
    return card;
  }

  function move(batch, q, delta, blocked, locked) {
    if (blocked || locked) return;
    try {
      I.moveDraftQuestion(batch.id, q.id, delta);
      CM.shell.refresh();
    } catch (err) {
      D.toast(err.message || 'جابه‌جایی انجام نشد.', 'error');
    }
  }

  async function removeQuestion(batch, q, locked) {
    if (locked) return;
    const ok = await D.confirmDialog({
      title: 'حذف سؤال از بسته',
      message: 'سؤال «' + (q.text || '').slice(0, 60) + '…» از فهرست بازبینی حذف شود؟',
      detail: 'این کار فقط روی بسته ورودی اثر دارد و بانک سؤال را تغییر نمی‌دهد.',
      confirmText: 'حذف',
      danger: true
    });
    if (!ok) return;
    try {
      I.deleteDraftQuestion(batch.id, q.id);
      D.toast('سؤال حذف شد.', 'ok');
      CM.shell.refresh();
    } catch (err) {
      D.toast(err.message || 'حذف انجام نشد.', 'error');
    }
  }

  function setApproved(batch, q, approved, locked) {
    if (locked) return;
    try {
      I.setApproval(batch.id, q.id, approved);
      CM.shell.refresh();
    } catch (err) {
      D.toast(err.message || 'تغییر وضعیت تأیید انجام نشد.', 'error');
    }
  }

  function openAddQuestion(batch) {
    const text = D.textarea({ rows: 3, placeholder: 'متن سؤال…' });
    const type = D.select(Object.keys(S.QUESTION_TYPES).map((key) => ({ value: key, label: S.QUESTION_TYPES[key].label })), 'mcq');
    const points = D.input({ type: 'number', min: '0.25', step: '0.25', dir: 'ltr', value: '1' });
    const options = D.textarea({ rows: 4, placeholder: 'هر گزینه در یک خط' });
    const correct = D.input({ type: 'number', min: '0', dir: 'ltr', value: '0', placeholder: 'شماره گزینه صحیح (از ۰)' });
    const multiCorrect = D.input({ dir: 'ltr', placeholder: 'شماره گزینه‌های صحیح با کاما، مثلاً 0,2' });
    const accepted = D.textarea({ rows: 2, placeholder: 'هر پاسخ پذیرفته‌شده در یک خط' });
    const tfCorrect = D.select([{ value: 'true', label: 'درست' }, { value: 'false', label: 'نادرست' }], 'true');
    const groupedStatements = D.textarea({ rows: 4, placeholder: 'هر خط یک گزاره مستقل (۳ تا ۶ گزاره)' });
    const groupedAnswers = D.textarea({ rows: 4, placeholder: 'هر خط یک پاسخ: درست یا نادرست' });
    const pairs = D.textarea({ rows: 3, placeholder: 'هر جفت در یک خط: مورد ستون اول | پاسخ ستون دوم' });
    const shuffle = h('input', { type: 'checkbox' });
    const numericAnswer = D.input({ type: 'number', step: 'any', dir: 'ltr', placeholder: 'پاسخ عددی صحیح' });
    const tolerance = D.input({ type: 'number', min: '0', step: 'any', dir: 'ltr', value: '0', placeholder: 'خطای مجاز' });
    const caseSensitive = h('input', { type: 'checkbox' });
    const mcqBlock = h('div', null, D.field('گزینه‌ها', options), D.field('شماره گزینه صحیح', correct));
    const multiBlock = h('div', null, D.field('گزینه‌ها', options), D.field('شماره گزینه‌های صحیح', multiCorrect));
    const shortBlock = h('div', null,
      D.field('پاسخ‌های پذیرفته‌شده', accepted),
      h('label', { class: 'inline tiny', style: { gap: '6px', minHeight: '44px' } }, caseSensitive,
        h('span', { text: 'حساس به بزرگی و کوچکی حروف' })
      )
    );
    const tfBlock = h('div', null, D.field('پاسخ درست/نادرست', tfCorrect));
    const tfGroupBlock = h('div', null, D.field('گزاره‌ها', groupedStatements), D.field('پاسخ هر گزاره (همان ترتیب)', groupedAnswers, 'هر خط فقط «درست» یا «نادرست» باشد.'));
    const matchingBlock = h('div', null,
      D.field('جفت‌های تطبیق', pairs),
      h('label', { class: 'inline tiny', style: { gap: '6px', minHeight: '44px' } }, shuffle,
        h('span', { text: 'ترتیب ستون دوم تصادفی شود' })
      )
    );
    const numericBlock = h('div', { class: 'cmq-field-row' }, D.field('پاسخ عددی صحیح', numericAnswer), D.field('خطای مجاز', tolerance));
    function sync() {
      mcqBlock.hidden = type.value !== 'mcq';
      multiBlock.hidden = type.value !== 'multi';
      shortBlock.hidden = type.value !== 'short' && type.value !== 'fill';
      tfBlock.hidden = type.value !== 'tf';
      tfGroupBlock.hidden = type.value !== 'tf_group';
      matchingBlock.hidden = type.value !== 'matching';
      numericBlock.hidden = type.value !== 'numeric';
    }
    type.addEventListener('change', sync);
    sync();

    const m = D.modal({
      title: 'افزودن سؤال دستی به این بسته',
      subtitle: 'سؤال دستی هم مثل سؤال‌های استخراج‌شده باید تأیید شود.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('افزودن', {
          icon: 'plus',
          onclick: () => {
            try {
              I.addDraftQuestion(batch.id, {
                text: text.value,
                type: type.value,
                points: Number(points.value),
                options: optionLines(options.value),
                correct: type.value === 'tf' ? tfCorrect.value === 'true' : Number(correct.value),
                statements: optionLines(groupedStatements.value),
                correctValues: optionLines(groupedAnswers.value).map((value) => /^(درست|true)$/i.test(value) ? true : /^(نادرست|false)$/i.test(value) ? false : null),
                correctIndexes: String(multiCorrect.value || '').split(/[,،\s]+/).map((x) => Number(x)).filter((n) => Number.isInteger(n)),
                pairs: pairLines(pairs.value),
                shuffleRight: shuffle.checked,
                numericAnswer: numericAnswer.value === '' ? null : Number(numericAnswer.value),
                tolerance: Number(tolerance.value) || 0,
                caseSensitive: caseSensitive.checked,
                acceptedAnswers: optionLines(accepted.value)
              });
              m.close();
              D.toast('سؤال به فهرست بازبینی اضافه شد.', 'ok');
              CM.shell.refresh();
            } catch (err) {
              D.toast(err.message || 'افزودن سؤال انجام نشد.', 'error');
            }
          }
        })
      ]
    });
    D.append(m.body, [
      D.field('متن سؤال', text),
      h('div', { class: 'cmq-field-row' }, D.field('نوع سؤال', type), D.field('بارم', points)),
      mcqBlock,
      multiBlock,
      shortBlock,
      tfBlock,
      matchingBlock,
      numericBlock
    ]);
  }

  function renderReview(container, batch) {
    const counts = I.summarizeBatch(batch);
    const locked = batch.status === 'committed';

    container.appendChild(D.pageHead(
      'بازبینی بسته: ' + batch.fileName,
      'سؤال‌ها فقط پس از تأیید شما به بانک سؤال منتقل می‌شوند؛ تأیید با بررسی خود شما و بر اساس کامل‌بودن سؤال ثبت می‌شود.',
      [
        D.button('بازگشت', { variant: 'ghost', icon: 'arrowRight', onclick: () => CM.shell.navigate('import') })
      ]
    ));

    const summary = h('div', { class: 'chip-row', style: { marginBottom: '14px' } },
      D.badge(U.faNum(counts.total) + ' سؤال', 'gray'),
      D.badge(U.faNum(counts.invalid) + ' ناقص', 'red'),
      counts.incomplete ? D.badge(U.faNum(counts.incomplete) + ' نیازمند تکمیل', 'orange') : null,
      D.badge(U.faNum(counts.approved) + ' تأییدشده', counts.approved ? 'green' : 'gray'),
      D.badge(U.faNum(counts.committed) + ' منتقل‌شده', counts.committed ? 'violet' : 'gray'),
      batch.autoGradeOnly ? D.badge('حالت کاملاً خودکار', 'violet') : null
    );
    container.appendChild(summary);

    // Marks are recomputed on every render, so a teacher edit shows up at once.
    // A total that no longer matches is stated plainly, never silently repaired.
    const score = Q.scoreSummary(batch.questions);
    const totalScore = I.totalScoreOf(batch);
    // Where the total came from decides the wording: the teacher's own value
    // wins over the one the package stated.
    const teacherTotal = CM.scoring.readScore(batch.totalScore).state === 'ok';
    const manifestTotal = batch.manifest && batch.manifest.totalScore != null ? batch.manifest.totalScore : null;
    const scoreMismatch = totalScore != null && Math.abs(score.sum - totalScore) > 0.005;

    // The teacher states the exam total here when the package does not carry
    // one; it is stored on the batch and is what the suggested split aims at.
    const totalInput = D.input({
      type: 'number',
      min: '0.25',
      max: '100',
      step: 'any',
      dir: 'ltr',
      value: totalScore == null ? '' : String(totalScore),
      placeholder: 'مثلاً ۲۰'
    });
    totalInput.disabled = locked;
    totalInput.addEventListener('change', () => {
      try {
        I.setTotalScore(batch.id, totalInput.value);
        D.toast('بارم کل آزمون ذخیره شد.', 'ok');
        CM.shell.refresh();
      } catch (err) {
        D.toast(err.message || 'ذخیره بارم کل انجام نشد.', 'error');
      }
    });

    // The proposed split is shown before it is applied, so the teacher compares
    // it with the current marks and only then presses one of the buttons.
    const suggestion = totalScore == null || locked ? null : I.previewScores(batch.id, 'complexity');
    const suggestionRow = suggestion && suggestion.ok
      ? h('div', { class: 'chip-row', style: { marginTop: '8px' } },
        h('span', { class: 'tiny muted', text: 'بارم پیشنهادی بر اساس پیچیدگی:' }),
        suggestion.rows.map((row) => {
          const index = batch.questions.findIndex((q) => q.id === row.id);
          return D.badge('س' + U.faNum(index + 1) + ': ' + U.faNum(row.points), 'gray');
        })
      )
      : null;

    const applyScores = (mode) => {
      try {
        const result = I.allocateScores(batch.id, mode);
        D.toast('بارم ' + U.faNum(result.applied) + ' سؤال توزیع شد؛ مجموع ' + U.faNum(result.total) + '.', 'ok');
        CM.shell.refresh();
      } catch (err) {
        D.toast(err.message || 'توزیع بارم انجام نشد.', 'error');
      }
    };
    const canAllocate = !locked && totalScore != null && batch.questions.length > 0;

    container.appendChild(h('div', { class: 'card cmq-card-panel cmq-score' },
      h('div', { class: 'chip-row' },
        D.badge('مجموع بارم: ' + U.faNum(score.sum), 'violet'),
        totalScore != null
          ? D.badge('بارم کل آزمون: ' + U.faNum(totalScore), scoreMismatch ? 'red' : 'green')
          : D.badge('بارم کل آزمون مشخص نشده است', 'gray'),
        totalScore != null ? D.badge('اختلاف: ' + U.faNum(U.roundTo(score.sum - totalScore, 2)), scoreMismatch ? 'red' : 'green') : null,
        score.missing ? D.badge(U.faNum(score.missing) + ' سؤال بدون بارم', 'orange') : null,
        score.invalid ? D.badge(U.faNum(score.invalid) + ' بارم نامعتبر', 'red') : null
      ),
      h('div', { class: 'cmq-field-row', style: { marginTop: '10px' } },
        D.field('بارم کل آزمون', totalInput, teacherTotal
          ? 'مقدار ثبت‌شده توسط معلم؛ بر بارم کل منبع اولویت دارد.'
          : manifestTotal != null
            ? 'از منبع بسته؛ می‌توانید آن را اصلاح کنید.'
            : 'منبع بارم کل ندارد؛ عدد اعلام‌شدهٔ معلم را وارد کنید.')
      ),
      suggestionRow,
      h('div', { class: 'chip-row', style: { marginTop: '10px', flexWrap: 'wrap' } },
        D.button('توزیع پیشنهادی بر اساس پیچیدگی', { variant: 'secondary', small: true, disabled: !canAllocate, onclick: () => applyScores('complexity') }),
        D.button('توزیع مجدد باقی‌مانده', { variant: 'secondary', small: true, disabled: !canAllocate, onclick: () => applyScores('remaining') }),
        D.button('تقسیم مساوی', { variant: 'ghost', small: true, disabled: !canAllocate, onclick: () => applyScores('even') })
      ),
      h('p', { class: 'tiny muted', style: { marginTop: '6px' }, text: 'بارم سؤال‌های تأییدشده و منتقل‌شده در توزیع تغییر نمی‌کند؛ بارم بقیه را هم می‌توانید دستی ویرایش کنید.' }),
      scoreMismatch
        ? D.notice((teacherTotal
          ? 'مجموع بارم سؤال‌ها با بارم کل آزمون برابر نیست'
          : 'مجموع بارم سؤال‌ها با بارم کل بسته برابر نیست') +
          ' (اختلاف ' + U.faNum(U.roundTo(Math.abs(score.sum - totalScore), 2)) + '). بارم سؤال‌ها را اصلاح کنید یا یکی از دکمه‌های توزیع را اجرا کنید؛ تا اصلاح نشود انتقال به بانک سؤال انجام نمی‌شود.', 'warn')
        : null,
      score.missing || score.invalid
        ? D.notice('تا وقتی هر سؤال بارم معتبر دارد، بسته کامل نیست؛ سؤال بدون بارم تأیید نمی‌شود.', 'info')
        : null
    ));

    const actions = h('div', { class: 'cmq-actions' },
      D.button('افزودن سؤال دستی', { variant: 'secondary', small: true, icon: 'plus', disabled: locked, onclick: () => openAddQuestion(batch) }),
      D.button('انتقال تأییدشده‌ها به بانک سؤال', {
        small: true,
        icon: 'download',
        // A batch whose marks do not add up never reaches the bank.
        disabled: locked || counts.approved === 0 || scoreMismatch,
        onclick: async () => {
          const ok = await D.confirmDialog({
            title: 'انتقال به بانک سؤال',
            message: U.faNum(counts.approved) + ' سؤال تأییدشده به بانک سؤال اضافه می‌شود.',
            detail: 'آزمون‌های منتشرشده و پاسخ‌برگ‌های قبلی تغییری نمی‌کنند؛ بانک سؤال مستقل از آزمون‌هاست.',
            confirmText: 'انتقال'
          });
          if (!ok) return;
          try {
            const result = I.commitApproved(batch.id);
            if (result.errors.length) {
              D.toast('برخی سؤال‌ها منتقل نشدند: ' + result.errors[0].message, 'error');
            } else {
              D.toast(U.faNum(result.created) + ' سؤال به بانک سؤال اضافه شد.', 'ok');
            }
            CM.shell.refresh();
          } catch (err) {
            D.toast(err.message || 'انتقال انجام نشد.', 'error');
          }
        }
      }),
      locked ? null : D.button('دور ریختن بسته', {
        variant: 'ghost',
        small: true,
        icon: 'trash',
        onclick: async () => {
          const ok = await D.confirmDialog({
            title: 'دور ریختن بسته',
            message: 'این بسته و سؤال‌های بازبینی‌نشده آن حذف شود؟',
            detail: 'سؤال‌هایی که قبلاً به بانک منتقل شده‌اند حذف نمی‌شوند.',
            confirmText: 'دور بریز',
            danger: true
          });
          if (!ok) return;
          try {
            I.discardBatch(batch.id);
            D.toast('بسته دور ریخته شد.', 'ok');
            CM.shell.navigate('import');
          } catch (err) {
            D.toast(err.message || 'حذف بسته انجام نشد.', 'error');
          }
        }
      })
    );
    container.appendChild(actions);

    if (batch.report && batch.report.warnings && batch.report.warnings.length) {
      const panel = h('details', { class: 'card cmq-card-panel cmq-details', style: { marginTop: '14px' } },
        h('summary', { text: 'هشدارهای سطح بسته (' + U.faNum(batch.report.warnings.length) + ')' }),
        issueList(batch.report.warnings)
      );
      container.appendChild(panel);
    }

    const filter = filterState[batch.id] || 'all';
    const filters = [
      { id: 'all', label: 'همه' },
      { id: 'review', label: 'نیازمند بازبینی' },
      { id: 'invalid', label: 'ناقص' },
      { id: 'approved', label: 'تأییدشده' }
    ];
    const filterBar = h('div', { class: 'chip-row cmq-filters', style: { margin: '16px 0 10px' } });
    filters.forEach((item) => {
      const active = filter === item.id;
      const btn = h('button', {
        type: 'button',
        class: 'chip-btn' + (active ? ' active' : ''),
        'aria-pressed': active ? 'true' : 'false',
        onclick: () => {
          filterState[batch.id] = item.id;
          CM.shell.refresh();
        }
      }, item.label);
      filterBar.appendChild(btn);
    });
    container.appendChild(filterBar);

    const visible = batch.questions.filter((q) => {
      if (filter === 'all') return true;
      if (filter === 'approved') return q.approved;
      if (filter === 'invalid') return q.status === 'invalid';
      // «نیازمند بازبینی» is every usable question the teacher has not approved
      // yet: the extraction's own confidence label groups nothing here.
      return q.status !== 'invalid' && !q.approved;
    });

    const list = h('div', { class: 'cmq-list' });
    if (!visible.length) {
      list.appendChild(D.emptyState('سؤالی در این دسته نیست', 'فیلتر دیگری را انتخاب کنید یا سؤال جدیدی اضافه کنید.'));
    } else {
      visible.forEach((q) => {
        const index = batch.questions.findIndex((item) => item.id === q.id);
        list.appendChild(questionCard(batch, q, index, batch.questions.length));
      });
    }
    container.appendChild(list);
  }

  function render(container, params) {
    if (params && params.id) {
      const batch = I.getBatch(params.id);
      if (!batch) {
        container.appendChild(D.pageHead('بسته پیدا نشد', 'ممکن است دور ریخته شده باشد.', [
          D.button('بازگشت به ورود CMQ', { variant: 'secondary', onclick: () => CM.shell.navigate('import') })
        ]));
        return;
      }
      renderReview(container, batch);
      return;
    }
    renderHome(container);
  }

  CM.views = CM.views || {};
  CM.views.import = { render };
})(typeof window !== 'undefined' ? window : globalThis);
