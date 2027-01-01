/*
 * The CMQ question review card, shared by the review screens.
 *
 * The card is built for fast review of a long list: at rest it shows only the
 * question number, its text, and small coloured badges for type, subject,
 * marks, the fields still missing and the teacher's own decision. The full
 * editor — every supported field, the answer key per type, formulas and the
 * attached images — opens for one question at a time from its «ویرایش» button
 * and folds back after saving. No source document, page, excerpt, extraction
 * confidence or match verdict is shown anywhere on it.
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

  // The math keyboard is its own module. A host that renders the card without
  // it still gets a working text area, so the attachment is optional here.
  function mathField(el, options) {
    return CM.mathField ? CM.mathField.attach(el, options) : null;
  }

  function latexField(el, options) {
    return CM.mathField ? CM.mathField.attachLatex(el, options) : null;
  }

  function teacherChip(options) {
    const opts = options || {};
    if (opts.approved) return D.badge('تأییدشده', 'green');
    if (opts.excluded) return D.badge('کنارگذاشته‌شده', 'gray');
    if (!Q.isTeacherApprovable(opts.draft)) return D.badge('ناقص', 'red');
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
      // A grouped true/false question states its answer statement by statement;
      // a legacy one keeps its single boolean.
      const statements = Array.isArray(q.statements) ? q.statements.filter((row) => row && row.text) : [];
      if (statements.length) {
        label = 'پاسخ گزاره‌ها';
        statements.forEach((row, index) => {
          const answer = row.correct === true ? 'درست' : row.correct === false ? 'نادرست' : null;
          if (answer == null) state = 'missing';
          lines.push(U.faNum(index + 1) + '. ' + row.text + ' — ' + (answer || 'نامشخص')
            + ' (' + U.faNum(Number(row.points) || 0) + ' نمره)');
        });
      } else if (q.correct === true) lines.push('درست');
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
      summary.edited ? D.badge('ویرایش معلم', 'violet') : null,
      // The teacher's explicit confirmation of the key is its own fact, shown
      // beside the edit it belongs to: an edited key that was not confirmed is
      // still only an edit.
      summary.edited && draft.answerConfirmed === true ? D.badge('پاسخ تأییدشده', 'green') : null
    ));
    if (summary.lines.length) {
      const body = h('div', { class: 'cmq-answer-body' });
      // The key is read by the teacher exactly as the student will read it, so
      // its formula is typeset here too instead of being printed with `$…$`.
      summary.lines.forEach((line) => body.appendChild(D.mathText(line, { tag: 'p', class: 'cmq-answer-line math-text' })));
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

  /**
   * The question's own information, beside the editor.
   *
   * It shows what the package recorded about the question itself — its package
   * type, its images, formulas and warnings. It deliberately shows no source
   * document, page, excerpt, extraction confidence or match status: the teacher
   * reviews the question, not a PDF, and nothing here decides the approval.
   */
  function infoPanel(draft) {
    const panel = h('aside', { class: 'cmq-source' });
    panel.appendChild(h('div', { class: 'cmq-source-head' },
      h('b', { text: 'اطلاعات سؤال' }),
      D.badge('بارم ' + (draft.points == null ? '—' : U.faNum(draft.points)), 'gray')
    ));
    if (draft.originalType && draft.originalType !== 'manual') {
      panel.appendChild(h('div', { class: 'cmq-source-line' },
        h('span', { class: 'muted', text: 'نوع در بسته: ' }),
        h('span', { text: Q.CMQ_TYPES[draft.originalType] || draft.originalType })
      ));
    }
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
   * The mandatory fields this question still needs, listed on the card itself.
   *
   * Approving is a decision about the question, so the card names exactly what
   * is missing instead of a generic "not approved" state — and a source
   * document is never part of it.
   */
  function missingFieldsNotice(draft) {
    const missing = Q.missingMandatoryFields(draft);
    if (!missing.length) return null;
    const list = h('ul', { class: 'cmq-compact-reasons' });
    missing.forEach((row) => {
      if (!row || !row.message) return;
      list.appendChild(h('li', { class: 'is-error', text: row.message }));
    });
    return h('div', { class: 'cmq-compact-reason-box' }, D.icon('info', 15), list);
  }

  /**
   * The automatic-mode refusal, shown where the teacher decides to approve. A
   * complete question can still be blocked here, so the reason is the type or
   * the answer — never a missing field.
   */
  function autoGradeNotice() {
    return h('div', { class: 'cmq-compact-reason-box' }, D.icon('info', 15),
      h('ul', { class: 'cmq-compact-reasons' },
        h('li', { class: 'is-error', text: Q.AUTO_GRADE_BLOCK_MESSAGE })
      ));
  }

  /**
   * The notice shown when the only thing missing is the teacher's confirmation
   * of a key they rewrote themselves.
   *
   * Approving the question's content is a different decision, so the card says
   * so here instead of letting the teacher believe an approval covered the key.
   */
  function answerConfirmationNotice() {
    return h('div', { class: 'cmq-compact-reason-box' }, D.icon('info', 15),
      h('ul', { class: 'cmq-compact-reasons' },
        h('li', {
          class: 'is-error',
          text: 'کلید این سؤال را خودتان بازنویسی کرده‌اید. برای ورود در حالت کاملاً خودکار، ابتدا «تأیید درستی پاسخ» را بزنید؛ تأیید محتوای سؤال، درستی پاسخ را تأیید نمی‌کند.'
        })
      ));
  }

  /**
   * Renders one review card.
   *
   * options: draft, index, total, locked, excluded, approved, autoGradeOnly,
   *          answerConfirmed, unsaved, gradeOptions (array), onSave(patch),
   *          onApprove(boolean), onConfirmAnswer(), onMove(delta),
   *          onExclude(boolean), onDirty()
   */
  function render(options) {
    const opts = options || {};
    const q = opts.draft;
    const locked = opts.locked === true;
    // A question is approvable when every mandatory field is present. The
    // server applies the same rule, so the button is disabled rather than
    // letting the request fail. In the fully automatic mode the type rule is
    // part of the same decision: a short-answer or essay question stays
    // unapprovable however complete it is.
    const complete = Q.isTeacherApprovable(q);
    const autoBlocked = opts.autoGradeOnly === true && !Q.isAutoGradableDraft(q);
    const approvable = complete && !autoBlocked;
    const missing = Q.missingMandatoryFields(q);
    // A key the teacher rewrote needs its own explicit confirmation: the server
    // records that as a signed answer confirmation, and the automatic mode
    // refuses the question until it is on record. It is a separate decision from
    // approving the content, so it gets its own button.
    const needsAnswerConfirmation = opts.autoGradeOnly === true && q.provenance === 'teacher_confirmed';
    const answerConfirmed = opts.answerConfirmed === true || q.answerConfirmed === true;
    const confirmationPending = needsAnswerConfirmation && !answerConfirmed;
    // The card's own state is completeness and the teacher's decision, nothing
    // else: a structurally unusable draft is red, a complete one green, a draft
    // with a missing mandatory field orange. No extraction confidence and no
    // source verdict reaches this class.
    const stateClass = q.status === 'invalid' ? 'invalid' : (approvable ? 'high' : 'review');
    const card = h('article', {
      class: 'cmq-q cmq-compact cmq-q-' + stateClass +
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
          disabled: locked || !approvable || q.status === 'invalid' || opts.excluded,
          title: autoBlocked
            ? confirmationPending
              ? 'ابتدا درستی پاسخ این سؤال را تأیید کنید؛ تا آن تأیید، حالت کاملاً خودکار این پاسخ را نمی‌پذیرد.'
              : Q.AUTO_GRADE_BLOCK_MESSAGE
            : !approvable
              ? 'این سؤال کامل نیست؛ ابتدا این فیلدها را تکمیل کنید: ' + missing.map((row) => row.label).join('، ')
              : 'تأیید این سؤال بر اساس بررسی خود شما ثبت می‌شود.',
          onclick: () => opts.onApprove && opts.onApprove(true)
        });

    // The distinct, explicit action the automatic mode needs for a rewritten key.
    // Nothing here approves the question: it only says the answer is correct.
    const confirmAnswerBtn = needsAnswerConfirmation && !opts.approved
      ? D.button(answerConfirmed ? 'پاسخ تأیید شد' : 'تأیید درستی پاسخ', {
          variant: 'secondary',
          small: true,
          icon: 'check',
          disabled: locked || answerConfirmed || !complete,
          title: answerConfirmed
            ? 'درستی این پاسخ در همین بازبینی تأیید شده است.'
            : complete
              ? 'تأیید می‌کنید که کلید این سؤال درست است؟ این تصمیم جدا از تأیید محتوای سؤال ثبت می‌شود.'
              : 'ابتدا فیلدهای اجباری سؤال را تکمیل کنید.',
          onclick: () => opts.onConfirmAnswer && opts.onConfirmAnswer()
        })
      : null;

    const compact = h('div', { class: 'cmq-compact-main' },
      h('div', { class: 'cmq-compact-top' },
        h('span', { class: 'cmq-q-index', text: U.faNum((opts.index || 0) + 1) }),
        h('div', { class: 'cmq-compact-title' },
          D.mathText(q.text || '— متن سؤال در بسته نیامده —', { class: 'cmq-compact-text math-text' }),
          h('div', { class: 'cmq-compact-chips' },
            D.badge(S.QUESTION_TYPES[q.type] ? S.QUESTION_TYPES[q.type].label : 'نوع نامشخص', 'violet'),
            q.grade ? D.badge('پایه ' + q.grade, 'violet') : D.badge('پایه نامشخص', 'red'),
            q.subject ? D.badge(q.subject, 'gray') : D.badge('درس نامشخص', 'red'),
            q.chapter || q.topic ? D.badge(String(q.chapter || q.topic), 'gray') : null,
            D.badge('بارم ' + (q.points == null ? '—' : U.faNum(q.points)), 'gray'),
            q.number ? D.badge('شماره ' + q.number, 'gray') : null,
            teacherChip({ draft: q, approved: opts.approved, excluded: opts.excluded }),
            // An edit that is not saved yet is shown as its own state: the
            // draft on screen is not the question the server holds.
            opts.unsaved ? D.badge('ذخیره‌نشده', 'orange') : null
          )
        )
      ),
      answerBlock(q),
      missingFieldsNotice(q),
      autoBlocked ? (confirmationPending ? answerConfirmationNotice() : autoGradeNotice()) : null,
      h('div', { class: 'cmq-compact-actions' },
        editBtn,
        confirmAnswerBtn,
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

    // The same math keyboard and preview the question form uses: a formula the
    // package put in the text stays editable in place here too.
    const text = D.textarea({ rows: 3, value: q.text, placeholder: 'متن سؤال…' });
    const textMath = mathField(text, {});
    const textControl = h('div', { class: 'math-field-host' }, text, textMath ? textMath.el : null);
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
      ? 'بارم اعلام‌شده در بسته؛ می‌توانید آن را تغییر دهید.'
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
    const explanationMath = mathField(explanation, {});
    const explanationControl = h('div', { class: 'math-field-host' }, explanation, explanationMath ? explanationMath.el : null);

    const optionsArea = D.textarea({ rows: Math.max(2, (q.options || []).length), value: (q.options || []).join('\n'), placeholder: 'هر گزینه در یک خط' });
    const optionsMath = mathField(optionsArea, { preview: false });
    const optionsControl = h('div', { class: 'math-field-host' }, optionsArea, optionsMath ? optionsMath.el : null);
    const correct = D.select([], '');
    const accepted = D.textarea({ rows: 2, value: (q.acceptedAnswers || []).join('\n'), placeholder: 'هر پاسخ پذیرفته‌شده در یک خط' });
    const caseSensitive = h('input', { type: 'checkbox', checked: q.caseSensitive === true });
    const tfCorrect = D.select([{ value: '', label: '— انتخاب نشده —' }, { value: 'true', label: 'درست' }, { value: 'false', label: 'نادرست' }],
      q.correct === true ? 'true' : q.correct === false ? 'false' : '');
    // A grouped true/false question is edited statement by statement: each line
    // is its text, its own درست/نادرست answer and its own mark.
    const groupedStatements = Array.isArray(q.statements) && q.statements.length > 0;
    const statements = D.textarea({
      rows: Math.max(2, (q.statements || []).length),
      value: (q.statements || []).map((row) => row.text + ' | '
        + (row.correct === true ? 'درست' : row.correct === false ? 'نادرست' : '') + ' | '
        + String(Number(row.points) || 0)).join('\n'),
      placeholder: 'هر گزاره در یک خط: متن | درست یا نادرست | بارم'
    });

    function statementLines(text) {
      return String(text || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line, index) => {
          const parts = line.split('|').map((part) => part.trim());
          const answer = U.toLatinDigits(parts[1] || '').toLowerCase();
          const rawPoints = U.toLatinDigits(parts[2] || '').replace(/[،,]/g, '').replace(/٫/g, '.');
          const points = Number(rawPoints);
          const original = (q.statements || [])[index];
          return {
            // The statement id is kept by position, so a saved student answer and
            // a stored grading row keep pointing at the same statement.
            id: original && original.id ? original.id : undefined,
            text: parts[0] || '',
            correct: answer === 'درست' || answer === 'true' ? true : answer === 'نادرست' || answer === 'false' ? false : null,
            points: Number.isFinite(points) ? points : null
          };
        });
    }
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
      D.field('گزینه‌ها', optionsControl, null, 'هر گزینه در یک خط؛ در هر گزینه هم می‌توانید فرمول بگذارید.'),
      D.field('گزینه صحیح', correct)
    );
    const acceptedBlock = h('div', { class: 'cmq-field-block' },
      D.field('پاسخ‌های پذیرفته‌شده', accepted),
      h('label', { class: 'inline tiny', style: { gap: '6px', minHeight: '44px' } }, caseSensitive,
        h('span', { text: 'مقایسه به بزرگی و کوچکی حروف حساس باشد.' })
      )
    );
    const tfBlock = h('div', { class: 'cmq-field-block' },
      D.field('پاسخ درست/نادرست', tfCorrect,
        groupedStatements ? 'برای سؤال گروهی، پاسخ هر گزاره در فهرست گزاره‌ها ثبت می‌شود.' : null),
      groupedStatements
        ? D.field('گزاره‌ها *', statements,
            'هر گزاره در یک خط: متن | درست یا نادرست | بارم. مجموع بارم گزاره‌ها باید برابر بارم سؤال باشد.')
        : null
    );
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
    const formulasMath = latexField(formulas);
    const formulasControl = h('div', { class: 'math-field-host' }, formulas, formulasMath ? formulasMath.el : null);

    // The package's images are editable here: the teacher can add one the
    // extractor missed, replace a wrong one, reorder them or remove a stray
    // picture before the question reaches the bank.
    const images = CM.questionImageField
      ? CM.questionImageField.create({
          assets: Array.isArray(q.assets) ? q.assets : [],
          pasteTargets: [text]
        })
      : null;

    // The editor's warnings are part of the field list and are built with it,
    // so they are never injected into an element that already exists: the card
    // renders the same way on every host, and a warning can not arrive after the
    // fields it belongs to.
    const fieldNotices = [];
    if (q.type === 'unsupported') {
      fieldNotices.push(D.notice('نوع «' + (Q.CMQ_TYPES[q.originalType] || q.originalType) + '» در این نسخه تصحیح خودکار نمی‌شود. برای تأیید، نوع سؤال را به یکی از انواع پشتیبانی‌شده تغییر دهید و پاسخ صحیح را تعیین کنید.', 'warn'));
    }
    if (autoBlocked) {
      fieldNotices.push(D.notice(Q.AUTO_GRADE_BLOCK_MESSAGE, 'warn'));
    }
    if (!complete) {
      fieldNotices.push(D.notice('این سؤال کامل نیست و تا تکمیل فیلدهای اجباری قابل تأیید نیست. موارد ناقص در بالای کارت فهرست شده‌اند.', 'warn'));
    }

    const fields = h('div', { class: 'cmq-fields' },
      fieldNotices,
      D.field('متن سؤال', textControl),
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
        D.field('تا درس', lessonTo)
      ),
      D.field('توضیح / معیار تصحیح', explanationControl),
      images ? images.el : null,
      // A note the package carried about its own extraction or conversion is
      // review material, never student feedback: it is shown here, beside the
      // review, and is never saved as the question's explanation.
      q.qcNote ? h('div', { class: 'notice notice-warn', role: 'note' }, h('span', { text: 'یادداشت استخراج (فقط برای بازبینی): ' + q.qcNote })) : null,
      D.field('فرمول‌های مستقل (LaTeX)', formulasControl, null, 'برای فرمول چندخطی جدا از متن؛ هر فرمول در یک خط و متن اصلی دست‌نخورده می‌ماند.'),
      formulaPreview
    );
    // Every field change marks the card dirty, so leaving the screen can warn
    // before an unsaved edit is lost.
    fields.addEventListener('input', dirty);
    fields.addEventListener('change', dirty);

    /**
     * The answer fields this save really changes.
     *
     * Every answer control is pre-filled from the draft, so a field equal to the
     * draft's own value is left out of the patch. `applyDraftPatch` reads an
     * answer field in the patch as "the teacher rewrote this key": it moves the
     * provenance to `teacher_confirmed` and clears the answer confirmation. An
     * untouched key must not travel, or correcting a question's text would report
     * a rewrite that never happened and demand a confirmation for an answer
     * nobody changed.
     */
    function answerPatch(type) {
      const out = {};
      const typeChanged = type !== q.type;
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const statementsOf = (rows) =>
        (rows || []).map((row) => [
          String(row.text || ''),
          row.correct === true ? true : row.correct === false ? false : null,
          Number(row.points) || 0
        ]);
      if (type === 'mcq') {
        const next = correct.value === '' ? null : Number(correct.value);
        if (typeChanged || next !== (q.correct == null ? null : Number(q.correct))) out.correct = next;
      } else if (type === 'multi') {
        const next = correctIndexes.slice().sort();
        const current = (Array.isArray(q.correctIndexes) ? q.correctIndexes : []).slice().sort();
        if (typeChanged || !same(next, current)) out.correctIndexes = correctIndexes.slice();
      } else if (type === 'tf') {
        const rows = statementLines(statements.value);
        if (rows.length) {
          if (typeChanged || !same(statementsOf(rows), statementsOf(q.statements))) out.statements = rows;
        } else if (groupedStatements) {
          // Clearing every statement turns the question back into the legacy
          // single-answer form, so the boolean control is what gets saved.
          out.statements = [];
        } else {
          const next = tfCorrect.value === '' ? null : tfCorrect.value === 'true';
          const current = q.correct === true ? true : q.correct === false ? false : null;
          if (typeChanged || next !== current) out.correct = next;
        }
      } else if (type === 'matching') {
        const next = pairLines(pairs.value);
        const current = (Array.isArray(q.pairs) ? q.pairs : []).map((row) => [String(row.left || ''), String(row.right || '')]);
        if (typeChanged || !same(next.map((row) => [row.left, row.right]), current)) out.pairs = next;
        if (typeChanged || shuffle.checked !== (q.shuffleRight === true)) out.shuffleRight = shuffle.checked;
      } else if (type === 'numeric') {
        const next = numericAnswer.value === '' ? null : Number(numericAnswer.value);
        const current = q.numericAnswer == null || q.numericAnswer === '' ? null : Number(q.numericAnswer);
        if (typeChanged || next !== current) out.numericAnswer = next;
        const tolerance = Number(tolerance.value) || 0;
        if (typeChanged || tolerance !== (Number(q.tolerance) || 0)) out.tolerance = tolerance;
      } else if (type === 'short' || type === 'fill') {
        const next = optionLines(accepted.value);
        const current = (Array.isArray(q.acceptedAnswers) ? q.acceptedAnswers : []).map((row) => String(row));
        if (typeChanged || !same(next, current)) out.acceptedAnswers = next;
        if (typeChanged || caseSensitive.checked !== (q.caseSensitive === true)) out.caseSensitive = caseSensitive.checked;
      } else if (type === 'essay' && typeChanged) {
        // Converting to a descriptive question drops the key it had.
        out.correct = null;
        out.correctIndexes = [];
        out.pairs = [];
        out.numericAnswer = null;
        out.acceptedAnswers = [];
      }
      return out;
    }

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
      // The images the teacher kept, added, replaced or reordered travel with
      // the question, so a review never drops a picture the question needs.
      if (images) patch.assets = images.assets();
      if (type === 'mcq' || type === 'multi') patch.options = optionLines(optionsArea.value);
      if (type === 'essay' && type !== q.type) patch.options = [];
      Object.assign(patch, answerPatch(type));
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

    const body = h('div', { class: 'cmq-q-body' }, fields, infoPanel(q));
    details.appendChild(body);
    details.appendChild(h('div', { class: 'cmq-q-foot' }, saveBtn, cancelBtn,
      h('span', { class: 'tiny muted', text: 'تغییرات فقط برای همین سؤال ذخیره می‌شود.' })
    ));
    card.appendChild(details);
    return card;
  }

  CM.cmqReviewCard = {
    render: render,
    missingFieldsNotice: missingFieldsNotice,
    answerSummary: answerSummary,
    answerBlock: answerBlock
  };
})(typeof window !== 'undefined' ? window : globalThis);
