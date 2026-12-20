/*
 * The CMQ question review card, shared by the review screens.
 *
 * The card is built for fast review of a long list: at rest it shows only the
 * question number, its text, and small coloured badges for type, subject,
 * marks, source validation and the teacher's own decision. The full editor —
 * every supported field, the answer key per type, formulas, the source page,
 * provenance, confidence and the attached images — opens for one question at a
 * time from its «ویرایش» button and folds back after saving.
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

  const CONTENT = {
    verified: { label: 'مطابق منبع', tone: 'green' },
    needs_review: { label: 'نیازمند بررسی منبع', tone: 'orange' },
    rejected: { label: 'خارج از منبع', tone: 'red' }
  };

  function pct(value) {
    return value == null ? '—' : U.faNum(Math.round(value * 100)) + '٪';
  }

  function statusChip(status) {
    const meta = STATUS[status] || STATUS.review;
    return h('span', { class: 'cmq-status cmq-status-' + status }, D.icon(meta.icon, 14), h('b', { text: meta.label }));
  }

  function contentChip(draft) {
    const verdict = draft && draft.content ? draft.content.verdict : null;
    if (!verdict) return null;
    const meta = CONTENT[verdict] || CONTENT.needs_review;
    return D.badge(meta.label, meta.tone);
  }

  function teacherChip(options) {
    const opts = options || {};
    if (opts.approved) return D.badge('تأییدشده', 'green');
    if (opts.excluded) return D.badge('کنارگذاشته‌شده', 'gray');
    if (Q.isContentRejected(opts.draft)) return D.badge('ردشده', 'red');
    return D.badge('در انتظار بررسی', 'orange');
  }

  // Persian option letters, the way a printed exam names its choices; a
  // question with more options than letters falls back to the digit.
  const OPTION_LETTERS = ['الف', 'ب', 'ج', 'د', 'ه', 'و', 'ز', 'ح', 'ط', 'ی', 'ک', 'ل', 'م', 'ن', 'س', 'ع', 'ف', 'ص', 'ق', 'ر'];

  function optionLetter(index) {
    return OPTION_LETTERS[index] || U.faNum(index + 1);
  }

  /**
   * The correct answer of one draft, in the shape its own type answers in.
   *
   * The card has to be reviewable without opening the editor, so the answer is
   * summarised here as text: every correct option with its letter and full
   * text, the true/false value, the accepted answers, the pairs, the numeric
   * value with its tolerance, or the rubric of a descriptive question. A draft
   * without an answer says so explicitly — the answer area is never blank.
   *
   * `state` drives the tone: `ok` (answered), `missing` (no answer at all),
   * `manual` (descriptive, graded by hand) and `unknown` (a type this build
   * cannot summarise).
   */
  function answerSummary(draft) {
    const q = draft || {};
    const type = q.type;
    const options = Array.isArray(q.options) ? q.options.map((option) => String(option == null ? '' : option)) : [];
    const optionAt = (index) => (Number.isInteger(index) && index >= 0 && index < options.length ? options[index] : null);
    const lines = [];
    let label = 'پاسخ صحیح';
    let state = 'ok';
    let note = '';
    let empty = 'پاسخ صحیح تعیین نشده است';

    if (type === 'mcq') {
      const text = optionAt(q.correct);
      if (text == null) state = 'missing';
      else lines.push('گزینهٔ «' + optionLetter(q.correct) + '» — ' + text);
    } else if (type === 'multi') {
      const indexes = (Array.isArray(q.correctIndexes) ? q.correctIndexes : []).filter((index) => optionAt(index) != null);
      if (!indexes.length) state = 'missing';
      if (indexes.length > 1) label = 'پاسخ‌های صحیح';
      indexes.forEach((index) => lines.push('گزینهٔ «' + optionLetter(index) + '» — ' + options[index]));
    } else if (type === 'tf') {
      if (q.correct === true) lines.push('درست');
      else if (q.correct === false) lines.push('نادرست');
      else state = 'missing';
    } else if (type === 'short' || type === 'fill') {
      const answers = (Array.isArray(q.acceptedAnswers) ? q.acceptedAnswers : [])
        .map((answer) => String(answer == null ? '' : answer).trim())
        .filter(Boolean);
      label = 'پاسخ پذیرفته‌شده';
      if (!answers.length) state = 'missing';
      else lines.push(answers.join(' یا '));
    } else if (type === 'essay') {
      // A descriptive question has no key; what the package calls an
      // explanation is a suggested rubric and is labelled as one.
      label = 'معیار تصحیح (پیشنهادی)';
      const rubric = String(q.explanation || '').trim();
      if (rubric) {
        lines.push(rubric);
        note = 'این متن پیشنهادی است، نه کلید رسمی؛ تصحیح با نظر معلم انجام می‌شود.';
      } else {
        state = 'manual';
        empty = 'پاسخ صحیح تعیین نشده است';
        note = 'سؤال تشریحی است و کلید ندارد؛ تصحیح دستی انجام می‌شود.';
      }
    } else if (type === 'matching') {
      const pairs = (q.pairs || []).filter((pair) => pair && (pair.left || pair.right));
      label = 'جفت‌های درست';
      if (!pairs.length) state = 'missing';
      pairs.forEach((pair) => lines.push(String(pair.left || '') + ' ← ' + String(pair.right || '')));
    } else if (type === 'numeric') {
      if (q.numericAnswer == null || q.numericAnswer === '') state = 'missing';
      else {
        lines.push(U.faNum(q.numericAnswer));
        const tolerance = Number(q.tolerance);
        if (Number.isFinite(tolerance) && tolerance > 0) note = 'با خطای مجاز ± ' + U.faNum(tolerance);
      }
    } else {
      state = 'unknown';
      empty = 'پاسخ این نوع سؤال قابل نمایش نیست';
      note = 'نوع «' + (Q.CMQ_TYPES[q.originalType] || q.originalType || 'نامشخص') + '» پشتیبانی نمی‌شود؛ نوع سؤال را مشخص کنید.';
    }

    return {
      state: state,
      label: label,
      lines: lines,
      note: note,
      empty: empty,
      // A key the teacher typed is theirs, not the extractor's; the card says so
      // beside the answer instead of letting it pass as extracted content.
      edited: q.provenance === 'teacher_confirmed'
    };
  }

  /** The answer summary as a compact block that is visible without expanding. */
  function answerBlock(draft) {
    const summary = answerSummary(draft);
    const box = h('div', { class: 'cmq-answer is-' + summary.state });
    box.appendChild(h('div', { class: 'cmq-answer-head' },
      h('span', { class: 'cmq-answer-label', text: summary.label }),
      summary.edited ? D.badge('ویرایش معلم', 'violet') : null
    ));
    if (summary.lines.length) {
      const body = h('div', { class: 'cmq-answer-body' });
      summary.lines.forEach((line) => body.appendChild(h('p', { class: 'cmq-answer-line', text: line })));
      box.appendChild(body);
    } else {
      box.appendChild(h('p', { class: 'cmq-answer-line is-empty', text: summary.empty }));
    }
    if (summary.note) box.appendChild(h('p', { class: 'cmq-answer-note', text: summary.note }));
    return box;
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
      draft.page ? D.badge('صفحه ' + U.faNum(draft.page) + ' فایل', 'gray') : D.badge('صفحه نامشخص', 'orange')
    ));
    panel.appendChild(h('div', { class: 'cmq-source-line' },
      h('span', { class: 'muted', text: 'منشأ پاسخ: ' }),
      D.badge(Q.PROVENANCE_LABELS[draft.provenance] || Q.PROVENANCE_LABELS.unknown,
        draft.provenance === 'explicit' ? 'green' : draft.provenance === 'teacher_confirmed' ? 'violet' : draft.provenance === 'inferred' ? 'orange' : 'red')
    ));
    if (draft.originalType && draft.originalType !== 'manual') {
      panel.appendChild(h('div', { class: 'cmq-source-line' },
        h('span', { class: 'muted', text: 'نوع در بسته: ' }),
        h('span', { text: Q.CMQ_TYPES[draft.originalType] || draft.originalType })
      ));
    }
    panel.appendChild(confidencePanel(draft));

    const evidenceBlock = evidencePanel(draft);
    if (evidenceBlock) panel.appendChild(evidenceBlock);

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

  /** The reasons a question was rejected or needs a look, shown on the card. */
  function contentReasons(draft) {
    const reasons = (draft && draft.content && draft.content.reasons) || [];
    if (!reasons.length) return null;
    const rejected = Q.isContentRejected(draft);
    const list = h('ul', { class: 'cmq-compact-reasons' });
    reasons.forEach((reason) => {
      if (!reason || !reason.message) return;
      list.appendChild(h('li', { class: reason.severity === 'error' ? 'is-error' : 'is-warn', text: reason.message }));
    });
    return h('div', { class: 'cmq-compact-reason-box' + (rejected ? ' is-rejected' : '') },
      D.icon(rejected ? 'x' : 'info', 15),
      list
    );
  }

  const EVIDENCE_STATE = {
    matched: { label: 'در منبع یافت شد', tone: 'green' },
    partial: { label: 'تطبیق ناقص', tone: 'orange' },
    missing: { label: 'در منبع یافت نشد', tone: 'red' },
    none: { label: 'قابل تطبیق نیست', tone: 'gray' }
  };

  function evidenceChip(state) {
    const meta = EVIDENCE_STATE[state] || EVIDENCE_STATE.none;
    return D.badge(meta.label, meta.tone);
  }

  function evidenceLine(label, row) {
    if (!row) return null;
    return h('div', { class: 'cmq-evidence-row' },
      h('span', { class: 'cmq-evidence-label', text: label }),
      evidenceChip(row.state),
      row.page ? D.badge('صفحه ' + U.faNum(row.page), 'gray') : null,
      row.excerpt ? h('p', { class: 'cmq-evidence-text', text: '«' + row.excerpt + '»' }) : null
    );
  }

  /**
   * The page and excerpt behind a verdict. A question is only «مطابق منبع» when
   * its own words were found in the source text, so this panel shows exactly
   * what was matched and what was not.
   */
  function evidencePanel(draft) {
    const evidence = draft && draft.content ? draft.content.evidence : null;
    if (!evidence) return null;
    const box = h('div', { class: 'cmq-source-block cmq-evidence' }, h('b', { text: 'شاهد متن منبع' }));
    if (!evidence.sourcePages) {
      box.appendChild(h('p', { class: 'tiny muted', text: 'متن سند بارگذاری‌شده در دسترس نیست؛ تطبیق سؤال با فایل انجام نشد.' }));
      return box;
    }
    box.appendChild(h('p', {
      class: 'tiny muted',
      // The hash names the exact file the evidence came from: the uploaded
      // document, not the page text the package carried about itself.
      text: 'تطبیق با متن ' + U.faNum(evidence.sourcePages) + ' صفحهٔ استخراج‌شده از سند بارگذاری‌شده انجام شده است.' +
        (evidence.fileHash ? ' (اثر انگشت ' + String(evidence.fileHash).slice(0, 12) + '…)' : '')
    }));
    const textLine = evidenceLine('متن سؤال', evidence.text);
    if (textLine) box.appendChild(textLine);
    (evidence.options || []).forEach((row) => {
      const line = evidenceLine('گزینهٔ ' + U.faNum((row.index || 0) + 1), row);
      if (line) box.appendChild(line);
    });
    const answerLine = evidenceLine('پاسخ صحیح', evidence.answer);
    if (answerLine) box.appendChild(answerLine);
    const explanationLine = evidenceLine('توضیح', evidence.explanation);
    if (explanationLine) box.appendChild(explanationLine);
    return box;
  }

  /** The excerpt that supported the question, quoted on the compact card. */
  function evidenceQuote(draft) {
    const evidence = draft && draft.content ? draft.content.evidence : null;
    const text = evidence && evidence.text;
    if (!text || !text.excerpt) return null;
    return h('div', { class: 'cmq-evidence-quote' },
      D.icon('search', 14),
      h('span', { class: 'cmq-evidence-page', text: text.page ? 'شاهد صفحهٔ ' + U.faNum(text.page) : 'شاهد متن منبع' }),
      h('span', { class: 'cmq-evidence-snippet', text: text.excerpt })
    );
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
    const rejected = Q.isContentRejected(q);
    // A question can be approved when the uploaded document settled its
    // content. What the extractor could not settle about the answer's origin or
    // the question's page is the teacher's own decision to make, so it does not
    // disable the button; the reasons stay on the card. The server applies the
    // same rule, so the button is disabled rather than letting the request fail.
    const approvable = Q.isApprovable(q);
    const card = h('article', {
      class: 'cmq-q cmq-compact cmq-q-' + q.status +
        (rejected ? ' is-rejected' : '') +
        (opts.approved ? ' is-approved' : '') +
        (opts.excluded ? ' is-excluded' : '')
    });

    // ------------------------------------------------------------ compact view
    const details = h('div', { class: 'cmq-compact-details', hidden: true });
    const editBtn = D.button('ویرایش', {
      variant: 'secondary',
      small: true,
      icon: 'edit',
      disabled: locked,
      title: 'باز کردن جزئیات این سؤال'
    });
    editBtn.setAttribute('aria-expanded', 'false');

    const approveBtn = opts.approved
      ? D.button('لغو تأیید', { variant: 'ghost', small: true, disabled: locked, onclick: () => opts.onApprove && opts.onApprove(false) })
      : D.button('تأیید', {
          small: true,
          icon: 'check',
          disabled: locked || rejected || !approvable || q.status === 'invalid' || opts.excluded,
          title: rejected
            ? 'این سؤال از نظر محتوایی رد شده است'
            : !approvable
              ? 'تا زمانی که متن، گزینه‌ها، پاسخ و توضیح این سؤال در سند بارگذاری‌شده پیدا نشود، تأیید ممکن نیست.'
              : undefined,
          onclick: () => opts.onApprove && opts.onApprove(true)
        });

    const compact = h('div', { class: 'cmq-compact-main' },
      h('div', { class: 'cmq-compact-top' },
        h('span', { class: 'cmq-q-index', text: U.faNum((opts.index || 0) + 1) }),
        h('div', { class: 'cmq-compact-title' },
          h('p', { class: 'cmq-compact-text', text: q.text || '— متن سؤال در بسته نیامده —' }),
          h('div', { class: 'cmq-compact-chips' },
            D.badge(S.QUESTION_TYPES[q.type] ? S.QUESTION_TYPES[q.type].label : 'نوع نامشخص', 'violet'),
            q.subject ? D.badge(q.subject, 'gray') : D.badge('درس نامشخص', 'gray'),
            D.badge('بارم ' + (q.points == null ? '—' : U.faNum(q.points)), 'gray'),
            q.number ? D.badge('شماره ' + q.number, 'gray') : null,
            contentChip(q),
            teacherChip({ draft: q, approved: opts.approved, excluded: opts.excluded })
          )
        )
      ),
      answerBlock(q),
      evidenceQuote(q),
      contentReasons(q),
      h('div', { class: 'cmq-compact-actions' },
        editBtn,
        approveBtn,
        h('span', { class: 'cmq-compact-tools' },
          D.iconButton('up', 'انتقال به بالا', () => opts.onMove && opts.onMove(-1), 'cmq-move'),
          D.iconButton('down', 'انتقال به پایین', () => opts.onMove && opts.onMove(1), 'cmq-move'),
          D.iconButton(opts.excluded ? 'eye' : 'eyeOff', opts.excluded ? 'بازگرداندن به بازبینی' : 'کنارگذاشتن از ورود',
            () => opts.onExclude && opts.onExclude(!opts.excluded), opts.excluded ? 'cmq-move' : 'danger')
        )
      )
    );
    if (locked) compact.querySelectorAll('button').forEach((button) => { button.disabled = true; });
    card.appendChild(compact);

    // ------------------------------------------------------------ full editor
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
    // The page the package claims: correcting it is how a false location is
    // fixed without leaving the review.
    const page = D.input({
      type: 'number',
      min: '1',
      step: '1',
      dir: 'ltr',
      value: q.page == null ? '' : String(q.page),
      placeholder: 'شماره صفحه'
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
      multiCorrectHost.appendChild(D.field('پاسخ‌های صحیح *', box, null,
        'برای نمره کامل، دانش‌آموز باید دقیقاً همین مجموعه را انتخاب کند.'));
    }
    optionsArea.addEventListener('input', () => {
      syncCorrectOptions();
      syncMultiCorrect();
    });
    syncCorrectOptions();
    syncMultiCorrect();

    const optionsBlock = h('div', { class: 'cmq-field-block' },
      D.field('گزینه‌ها', optionsArea, null, 'هر گزینه در یک خط؛ ترتیب اصلی حفظ می‌شود.'),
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
      D.field('جفت‌های تطبیق', pairs, null, 'هر خط یک جفت: مورد ستون اول | پاسخ ستون دوم. حداقل دو جفت لازم است.'),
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
      h('div', { class: 'cmq-field-row' },
        D.field('شماره درس', lesson),
        D.field('تا درس', lessonTo),
        D.field('شماره صفحه در فایل', page, null, 'شمارهای که میگوید این سؤال از کدام صفحهٔ فایل منبع آمده است؛ مبنای تطبیق محتوا با منبع است.')
      ),
      D.field('توضیح / معیار تصحیح', explanation),
      D.field('فرمول‌ها (LaTeX)', formulas, null, 'هر فرمول در یک خط؛ متن اصلی برای ویرایش و خروجی حفظ می‌شود.'),
      formulaPreview
    );
    if (q.type === 'unsupported') {
      fields.insertBefore(D.notice('نوع «' + (Q.CMQ_TYPES[q.originalType] || q.originalType) + '» در این نسخه تصحیح خودکار نمی‌شود. برای تأیید، نوع سؤال را به یکی از انواع پشتیبانی‌شده تغییر دهید و پاسخ صحیح را تعیین کنید.', 'warn'), fields.firstChild);
    }
    if (rejected) {
      fields.insertBefore(D.notice('این سؤال از نظر محتوایی رد شده است و تا اصلاح و تأیید دوباره وارد بانک سؤال یا آزمون نمی‌شود. اگر محتوای آن با فایل منبع می‌خواند، متن، پاسخ یا شماره صفحه را اصلاح و ذخیره کنید.', 'warn'), fields.firstChild);
    }

    // Every field change marks the card dirty, so leaving the screen can warn
    // before an unsaved edit is lost.
    fields.addEventListener('input', dirty);
    fields.addEventListener('change', dirty);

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
        page: page.value === '' ? null : Number(page.value),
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

    function setExpanded(open) {
      details.hidden = !open;
      card.classList.toggle('is-open', open);
      editBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      editBtn.textContent = '';
      editBtn.appendChild(D.icon('edit', 15));
      editBtn.appendChild(document.createTextNode(open ? ' بستن' : ' ویرایش'));
    }

    editBtn.addEventListener('click', () => setExpanded(details.hidden));
    card.classList.remove('is-open');

    const saveBtn = D.button('ذخیره و بستن', {
      small: true,
      icon: 'check',
      disabled: locked,
      onclick: () => {
        setExpanded(false);
        if (opts.onSave) opts.onSave(buildPatch());
      }
    });
    const cancelBtn = D.button('انصراف', { variant: 'ghost', small: true, onclick: () => setExpanded(false) });

    const body = h('div', { class: 'cmq-q-body' }, fields, sourcePanel(q));
    details.appendChild(body);
    details.appendChild(h('div', { class: 'cmq-q-foot' }, saveBtn, cancelBtn,
      h('span', { class: 'tiny muted', text: 'تغییرات فقط برای همین سؤال ذخیره می‌شود.' })
    ));
    card.appendChild(details);
    return card;
  }

  CM.cmqReviewCard = {
    render: render,
    statusChip: statusChip,
    contentChip: contentChip,
    answerSummary: answerSummary,
    answerBlock: answerBlock
  };
})(typeof window !== 'undefined' ? window : globalThis);
