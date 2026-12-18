/*
 * The CMQ question review card, shared by the review screens.
 *
 * One card is the whole per-question review: the complete question with every
 * supported field editable, the answer key per type, formulas typeset by the
 * bundled offline renderer, the source document/page, provenance and confidence,
 * the attached images and every warning the package carried.
 *
 * The card only *collects* a patch and reports the teacher's actions through
 * callbacks; the caller applies it (`CM.CMQ.applyDraftPatch`) and persists the
 * approval. Editing can never approve anything by itself, and nothing is
 * approved by opening or rendering the card.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const Q = CM.CMQ;
  const h = D.h;

  const STATUS = {
    high: { label: 'استخراج مطمئن', tone: 'green', icon: 'check' },
    review: { label: 'نیازمند بازبینی', tone: 'orange', icon: 'eye' },
    invalid: { label: 'ناقص یا نامعتبر', tone: 'red', icon: 'warning' }
  };

  function pct(value) {
    return value == null ? '—' : U.faNum(Math.round(value * 100)) + '٪';
  }

  function statusChip(status) {
    const meta = STATUS[status] || STATUS.review;
    return h('span', { class: 'cmq-status cmq-status-' + status }, D.icon(meta.icon, 14), h('b', { text: meta.label }));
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

  function confidencePanel(draft) {
    const c = draft.confidence || {};
    const rows = [
      ['متن سؤال', c.text],
      ['گزینه‌ها', c.options],
      ['پاسخ صحیح', c.answer],
      ['بارم', c.score],
      ['تفسیر تصویر', c.image]
    ].filter((row) => row[1] != null);
    const wrap = h('div', { class: 'cmq-confidence' },
      h('div', { class: 'cmq-confidence-head' },
        h('span', { text: 'اطمینان استخراج' }),
        h('b', { text: pct(c.overall) })
      )
    );
    if (rows.length) {
      const list = h('div', { class: 'cmq-confidence-rows' });
      rows.forEach((row) => {
        list.appendChild(h('div', { class: 'cmq-confidence-row' },
          h('span', { text: row[0] }),
          h('span', { class: 'cmq-bar' }, h('i', { style: { width: Math.round(row[1] * 100) + '%' } })),
          h('em', { text: pct(row[1]) })
        ));
      });
      wrap.appendChild(list);
    }
    return wrap;
  }

  function sourcePanel(draft) {
    const panel = h('aside', { class: 'cmq-source' });
    panel.appendChild(h('div', { class: 'cmq-source-head' },
      h('b', { text: 'منبع و اطمینان' }),
      draft.page ? D.badge('صفحه ' + U.faNum(draft.page) + ' PDF', 'gray') : D.badge('صفحه نامشخص', 'gray')
    ));
    panel.appendChild(h('div', { class: 'cmq-source-line' },
      h('span', { class: 'muted', text: 'منشأ پاسخ: ' }),
      D.badge(Q.PROVENANCE_LABELS[draft.provenance] || Q.PROVENANCE_LABELS.unknown,
        draft.provenance === 'explicit' ? 'green' : draft.provenance === 'teacher_confirmed' ? 'violet' : draft.provenance === 'inferred' ? 'orange' : 'gray')
    ));
    if (draft.originalType && draft.originalType !== 'manual') {
      panel.appendChild(h('div', { class: 'cmq-source-line' },
        h('span', { class: 'muted', text: 'نوع در بسته: ' }),
        h('span', { text: Q.CMQ_TYPES[draft.originalType] || draft.originalType })
      ));
    }
    panel.appendChild(confidencePanel(draft));

    const gallery = D.assetGallery(draft.assets, { alt: 'تصویر سؤال' });
    if (gallery) {
      panel.appendChild(h('div', { class: 'cmq-source-block' }, h('b', { text: 'تصویرهای سؤال' }), gallery));
    } else if ((draft.assets || []).length) {
      // An image the browser could not decode is still listed, never hidden.
      panel.appendChild(h('div', { class: 'cmq-source-block' },
        h('b', { text: 'تصویرهای پیوست‌شده' }),
        h('p', { class: 'tiny muted', text: (draft.assets || []).map((asset) => asset.path).join('، ') })
      ));
    }
    if ((draft.formulas || []).length) {
      const box = h('div', { class: 'cmq-source-block' }, h('b', { text: 'فرمول‌ها (LaTeX)' }));
      CM.math.appendFormulas(box, draft.formulas);
      panel.appendChild(box);
    }
    const warnings = (draft.warnings || []).concat((draft.extractorWarnings || []).map((message) => ({ message: message, severity: 'warn' })));
    if (warnings.length) {
      panel.appendChild(h('div', { class: 'cmq-source-block' },
        h('b', { text: 'هشدارها و ابهام‌ها (' + U.faNum(warnings.length) + ')' }),
        issueList(warnings)
      ));
    }
    return panel;
  }

  /**
   * Renders one review card.
   *
   * options: draft, index, total, locked, excluded, approved,
   *          gradeOptions (array), onSave(patch), onApprove(boolean),
   *          onMove(delta), onExclude(boolean), onDirty()
   */
  function render(options) {
    const opts = options || {};
    const q = opts.draft;
    const locked = opts.locked === true;
    const card = h('article', { class: 'cmq-q cmq-q-' + q.status + (opts.excluded ? ' is-excluded' : '') });

    const header = h('div', { class: 'cmq-q-head' },
      h('div', { class: 'cmq-q-title' },
        h('span', { class: 'cmq-q-index', text: U.faNum((opts.index || 0) + 1) }),
        h('div', null,
          h('b', { text: q.number ? 'سؤال شماره ' + q.number : 'سؤال ' + U.faNum((opts.index || 0) + 1) }),
          h('div', { class: 'tiny muted', text: 'شناسه بسته: ' + q.cmqId + ' · ' + (S.QUESTION_TYPES[q.type] ? S.QUESTION_TYPES[q.type].label : 'نوع نامشخص') })
        )
      ),
      h('div', { class: 'cmq-q-badges' },
        statusChip(q.status),
        opts.approved ? D.badge('تأییدشده', 'green') : null,
        opts.excluded ? D.badge('کنارگذاشته‌شده', 'gray') : null
      ),
      h('div', { class: 'cmq-q-tools' },
        D.iconButton('up', 'انتقال به بالا', () => opts.onMove && opts.onMove(-1), 'cmq-move'),
        D.iconButton('down', 'انتقال به پایین', () => opts.onMove && opts.onMove(1), 'cmq-move'),
        D.iconButton(opts.excluded ? 'eye' : 'eyeOff', opts.excluded ? 'بازگرداندن به بازبینی' : 'کنارگذاشتن از ورود',
          () => opts.onExclude && opts.onExclude(!opts.excluded), opts.excluded ? 'cmq-move' : 'danger')
      )
    );
    if (locked) header.querySelectorAll('button').forEach((button) => { button.disabled = true; });
    card.appendChild(header);

    const dirty = () => { if (opts.onDirty) opts.onDirty(); };

    const text = D.textarea({ rows: 3, value: q.text, placeholder: 'متن سؤال…' });
    const typeSelect = D.select(
      Object.keys(S.QUESTION_TYPES).map((key) => ({ value: key, label: S.QUESTION_TYPES[key].label })),
      q.type === 'unsupported' ? 'mcq' : q.type
    );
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
      ? 'بارم اعلام‌شده در PDF (بدون تغییر)'
      : q.scoreState === 'invalid'
        ? 'بارم بسته معتبر نبود؛ مقدار درست را وارد کنید.'
        : q.scoreState === 'missing'
          ? 'بارم در بسته مشخص نشده است؛ آن را تعیین کنید.'
          : q.scoreState === 'suggested'
            ? 'پیشنهاد هوش مصنوعی؛ با ذخیره تأیید می‌شود.'
            : '';
    const grade = Array.isArray(opts.gradeOptions) && opts.gradeOptions.length
      ? D.select(
          [{ value: '', label: '— انتخاب نشده —' }].concat(opts.gradeOptions.map((name) => ({ value: name, label: name }))),
          q.grade || ''
        )
      : null;
    const subject = D.input({ value: q.subject || '', placeholder: 'درس' });
    const topic = D.input({ value: q.topic || '', placeholder: 'موضوع' });
    const chapter = D.input({ value: q.chapter || '', placeholder: 'فصل' });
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
    const difficulty = D.select(
      [{ value: '', label: '— انتخاب نشده —' }].concat(S.DIFFICULTIES.map((value) => ({ value: value, label: value }))),
      q.difficulty || ''
    );
    const explanation = D.textarea({ rows: 2, value: q.explanation || '', placeholder: 'توضیح یا معیار تصحیح (اختیاری)' });

    const optionsArea = D.textarea({ rows: Math.max(2, (q.options || []).length), value: (q.options || []).join('\n'), placeholder: 'هر گزینه در یک خط' });
    const correct = D.select([], '');
    const accepted = D.textarea({ rows: 2, value: (q.acceptedAnswers || []).join('\n'), placeholder: 'هر پاسخ پذیرفته‌شده در یک خط' });
    const caseSensitive = h('input', { type: 'checkbox', checked: q.caseSensitive === true });
    const tfCorrect = D.select([{ value: '', label: '— انتخاب نشده —' }, { value: 'true', label: 'درست' }, { value: 'false', label: 'نادرست' }],
      q.correct === true ? 'true' : q.correct === false ? 'false' : '');
    let correctIndexes = Array.isArray(q.correctIndexes) ? q.correctIndexes.slice() : [];
    const multiCorrectHost = h('div', { class: 'cmq-field-block' });
    const pairs = D.textarea({
      rows: Math.max(2, (q.pairs || []).length),
      value: (q.pairs || []).map((pair) => pair.left + ' | ' + pair.right).join('\n'),
      placeholder: 'هر جفت در یک خط: مورد ستون اول | پاسخ ستون دوم'
    });
    const shuffle = h('input', { type: 'checkbox', checked: q.shuffleRight === true });
    const numericAnswer = D.input({ type: 'number', step: 'any', dir: 'ltr', value: q.numericAnswer == null ? '' : String(q.numericAnswer) });
    const tolerance = D.input({ type: 'number', min: '0', step: 'any', dir: 'ltr', value: String(q.tolerance || 0) });

    function syncCorrectOptions() {
      const lines = optionLines(optionsArea.value);
      const previous = correct.value;
      correct.textContent = '';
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
      const lines = optionLines(optionsArea.value);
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
          dirty();
        });
        box.appendChild(h('label', { class: 'inline tiny', style: { gap: '5px', minHeight: '44px' } },
          check, h('span', { text: U.faNum(i + 1) + '. ' + line })
        ));
      });
      multiCorrectHost.appendChild(D.field('پاسخ‌های صحیح *', box, 'برای نمره کامل، دانش‌آموز باید دقیقاً همین مجموعه را انتخاب کند.'));
    }
    optionsArea.addEventListener('input', () => {
      syncCorrectOptions();
      syncMultiCorrect();
    });
    syncCorrectOptions();
    syncMultiCorrect();

    const optionsBlock = h('div', { class: 'cmq-field-block' },
      D.field('گزینه‌ها', optionsArea, 'هر گزینه در یک خط؛ ترتیب اصلی حفظ می‌شود.'),
      D.field('گزینه صحیح', correct)
    );
    const acceptedBlock = h('div', { class: 'cmq-field-block' },
      D.field('پاسخ‌های پذیرفته‌شده', accepted),
      h('label', { class: 'inline tiny', style: { gap: '6px', minHeight: '44px' } }, caseSensitive,
        h('span', { text: 'مقایسه به بزرگی و کوچکی حروف حساس باشد.' })
      )
    );
    const tfBlock = h('div', { class: 'cmq-field-block' }, D.field('پاسخ درست/نادرست', tfCorrect));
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
      optionsBlock.hidden = type !== 'mcq';
      multiCorrectHost.hidden = type !== 'multi';
      acceptedBlock.hidden = type !== 'short' && type !== 'fill';
      tfBlock.hidden = type !== 'tf';
      matchingBlock.hidden = type !== 'matching';
      numericBlock.hidden = type !== 'numeric';
    }
    typeSelect.addEventListener('change', syncTypeBlocks);
    syncTypeBlocks();

    // Formula sources stay editable and are typeset here by the bundled offline
    // renderer; an unsupported formula keeps its source instead of vanishing.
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

    const fields = h('div', { class: 'cmq-fields' },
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
      matchingBlock,
      numericBlock,
      grade ? h('div', { class: 'cmq-field-row' }, D.field('پایه', grade), D.field('درس', subject)) : D.field('درس', subject),
      h('div', { class: 'cmq-field-row' }, D.field('فصل', chapter), D.field('موضوع', topic)),
      h('div', { class: 'cmq-field-row' }, D.field('شماره درس', lesson), D.field('تا درس', lessonTo, 'برای بازهٔ درس‌ها؛ مثلاً ۱۰ تا ۱۵.')),
      D.field('توضیح / معیار تصحیح', explanation),
      D.field('فرمول‌ها (LaTeX)', formulas, 'هر فرمول در یک خط؛ متن اصلی برای ویرایش و خروجی حفظ می‌شود.'),
      formulaPreview
    );
    if (q.type === 'unsupported') {
      fields.insertBefore(D.notice('نوع «' + (Q.CMQ_TYPES[q.originalType] || q.originalType) + '» در این نسخه تصحیح خودکار نمی‌شود. برای تأیید، نوع سؤال را به یکی از انواع پشتیبانی‌شده تغییر دهید و پاسخ صحیح را تعیین کنید.', 'warn'), fields.firstChild);
    }

    // Every field change marks the card dirty, so leaving the screen can warn
    // before an unsaved edit is lost.
    fields.addEventListener('input', dirty);
    fields.addEventListener('change', dirty);

    const body = h('div', { class: 'cmq-q-body' }, fields, sourcePanel(q));
    card.appendChild(body);

    function buildPatch() {
      const type = typeSelect.value;
      const patch = {
        text: text.value,
        type: type,
        points: points.value === '' ? null : Number(points.value),
        subject: subject.value,
        topic: topic.value,
        chapter: chapter.value,
        lesson: lesson.value === '' ? null : Number(lesson.value),
        lessonTo: lessonTo.value === '' ? null : Number(lessonTo.value),
        difficulty: difficulty.value,
        explanation: explanation.value,
        formulas: formulas.value.split(/\r?\n/).filter((line) => line.trim())
      };
      if (grade) patch.grade = grade.value;
      if (type === 'mcq') {
        patch.options = optionLines(optionsArea.value);
        patch.correct = correct.value === '' ? null : Number(correct.value);
      } else if (type === 'multi') {
        patch.options = optionLines(optionsArea.value);
        patch.correctIndexes = correctIndexes.slice();
      } else if (type === 'tf') {
        patch.correct = tfCorrect.value === '' ? null : tfCorrect.value === 'true';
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
      return patch;
    }

    const saveBtn = D.button('ذخیره تغییرات', {
      small: true,
      icon: 'check',
      disabled: locked,
      onclick: () => opts.onSave && opts.onSave(buildPatch())
    });

    const approveBtn = opts.approved
      ? D.button('لغو تأیید', { variant: 'secondary', small: true, disabled: locked, onclick: () => opts.onApprove && opts.onApprove(false) })
      : D.button('تأیید سؤال', { small: true, icon: 'check', disabled: locked || q.status === 'invalid' || opts.excluded, onclick: () => opts.onApprove && opts.onApprove(true) });

    const hint = opts.excluded
      ? 'این سؤال کنار گذاشته شده و منتقل نمی‌شود.'
      : q.status === 'invalid'
        ? 'تا رفع خطاها تأیید ممکن نیست.'
        : opts.approved
          ? 'این سؤال برای انتقال به بانک آماده است.'
          : 'پس از بازبینی، این سؤال را تأیید کنید.';
    card.appendChild(h('div', { class: 'cmq-q-foot' }, saveBtn, approveBtn, h('span', { class: 'tiny muted', text: hint })));
    return card;
  }

  CM.cmqReviewCard = { render: render, statusChip: statusChip };
})(typeof window !== 'undefined' ? window : globalThis);
