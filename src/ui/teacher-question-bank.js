/*
 * Server mode — the question bank.
 *
 * One surface for the teacher's private bank and the cross-workspace shared
 * bank, plus the picker the exam builder uses to add bank questions without
 * leaving the exam workflow. Every read/write goes through the authenticated
 * /api/v1 backend; the server owns ownership, publication, moderation, search
 * and pagination — the browser only ever holds one page of rows.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const T = CM.taxonomy;
  const h = D.h;

  const TYPE_OPTIONS = Object.keys(S.QUESTION_TYPES).map((value) => ({ value: value, label: S.QUESTION_TYPES[value].label }));
  const DIFFICULTY_TONES = { 'آسان': 'green', 'متوسط': 'orange', 'دشوار': 'red' };
  const PAGE_SIZE = 20;
  const SORT_OPTIONS = [
    { value: 'newest', label: 'تازه‌ترین' },
    { value: 'oldest', label: 'قدیمی‌ترین' },
    { value: 'updated', label: 'آخرین ویرایش' },
    { value: 'text', label: 'الفبایی' }
  ];
  const REPORT_REASONS = [
    { value: 'wrong_answer', label: 'پاسخ یا کلید اشتباه' },
    { value: 'inappropriate', label: 'محتوای نامناسب' },
    { value: 'duplicate', label: 'سؤال تکراری' },
    { value: 'copyright', label: 'حق نشر' },
    { value: 'other', label: 'سایر' }
  ];

  /**
   * The grade the bank opens on.
   *
   * `null` means the teacher has not chosen one in this session yet, so the
   * grade of the class they work in (or their profile's) seeds the filter. Once
   * they pick a grade — including the empty «همه» — that choice is kept here and
   * survives switching between the two bank tabs and re-rendering the page, so a
   * re-render never throws the teacher's own selection away. It stays an
   * ordinary filter: every grade remains reachable by changing it.
   */
  let chosenGrade = null;

  function bankGrade(contextGrade) {
    return chosenGrade == null ? contextGrade || '' : chosenGrade;
  }

  // The grade of the class the teacher works in, read once per session for the
  // bank's starting filter. A failure to read the classes leaves the filter
  // empty — the bank still opens, it just does not preselect a grade.
  let contextGradePromise = null;
  function loadContextGrade() {
    if (!contextGradePromise) {
      contextGradePromise = client()
        .get(wsPath('/classes'))
        .then((rows) => {
          const list = (Array.isArray(rows) ? rows : (rows && rows.items) || []).filter(Boolean);
          return (
            CM.teacherDefaults.defaultGrade({
              classes: list,
              activeClassId: CM.teacherDefaults.resolveClass(list, state().session),
              workspace: state().workspace,
              session: state().session
            }) || ''
          );
        })
        .catch(() => {
          // A later visit may succeed, so the next call tries again.
          contextGradePromise = null;
          return '';
        });
    }
    return contextGradePromise;
  }

  function ctx() {
    return CM.serverCtx;
  }

  function state() {
    return ctx().state;
  }

  function client() {
    return state().client;
  }

  function workspaceId() {
    return state().workspaceId;
  }

  function wsPath(suffix) {
    return '/workspaces/' + workspaceId() + (suffix || '');
  }

  function typeLabel(type) {
    return (S.QUESTION_TYPES[type] && S.QUESTION_TYPES[type].label) || type || '—';
  }

  /**
   * The grouped statements of a true/false question, exactly as stored. They are
   * edited right here in the shared statement editor — each row's text, its own
   * answer and its own mark — and every row keeps the id it was stored with, so
   * a routine edit can never drop or rename a statement.
   */
  function groupedStatements(question) {
    const rows = question && Array.isArray(question.statements) ? question.statements : [];
    return rows.some((row) => row && row.id) ? rows : [];
  }

  function snippet(text, max) {
    const value = String(text == null ? '' : text);
    return value.length > max ? value.slice(0, max - 1) + '…' : value;
  }

  /**
   * A list row's text, typeset the way the exam preview and the student's page
   * typeset it.
   *
   * The row is a summary, so the text is shortened first — but only at a
   * boundary the renderer can still read: cutting inside `$…$` would leave a
   * stray delimiter and show the row's formula as broken source instead of the
   * fraction the teacher wrote.
   */
  function mathSnippet(text, max, tag, className) {
    const shortened =
      CM.mathText && typeof CM.mathText.truncate === 'function'
        ? CM.mathText.truncate(text, max)
        : snippet(text, max);
    return D.mathText(shortened, { tag: tag || 'strong', class: (className || '') + ' math-text' });
  }

  function splitLines(value) {
    return String(value || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  // Matching pairs travel through the «جفت‌ها» textarea one line per pair, and a
  // stored side may itself contain '=' (a formula like «x = 5»). The separator
  // the serializer writes is therefore marked with a zero-width space: the
  // textarea still shows the familiar `left = right`, and because the parser
  // strips the mark it can never survive into pair content, so the split is
  // never ambiguous. A line the teacher types by hand keeps the plain '=' and
  // is parsed exactly as before.
  const PAIR_MARK = '​';
  const PAIR_SEP = PAIR_MARK + ' = ' + PAIR_MARK;

  /** Stored pairs → textarea text: one `left = right` line per pair. */
  function pairsToText(pairs) {
    return (Array.isArray(pairs) ? pairs : [])
      .map((pair) => ((pair && pair.left) || '') + PAIR_SEP + ((pair && pair.right) || ''))
      .join('\n');
  }

  /**
   * One textarea line → the two sides. Both formats are accepted: the marked
   * separator written by pairsToText (sides may contain '=') and the plain
   * `left = right` a teacher types, which still splits on the first '='.
   */
  function parsePairLine(line) {
    const raw = String(line == null ? '' : line);
    if (raw.indexOf(PAIR_MARK) < 0) {
      const parts = raw.split('=');
      return { left: (parts[0] || '').trim(), right: (parts[1] || '').trim() };
    }
    // The first mark ends the left side; the '=' after it is the separator
    // itself, so every later '=' belongs to the right side.
    const cut = raw.indexOf(PAIR_MARK);
    const tail = raw.slice(cut).replace(/\u200b/g, '');
    const separator = tail.indexOf('=');
    return {
      left: raw.slice(0, cut).replace(/\u200b/g, '').trim(),
      right: (separator >= 0 ? tail.slice(separator + 1) : tail).trim()
    };
  }

  /** Textarea text → pairs, dropping lines that lost a side. */
  function parsePairsText(value) {
    return splitLines(value).map(parsePairLine).filter((pair) => pair.left && pair.right);
  }

  function debounce(fn, wait) {
    let timer = null;
    return function () {
      const args = arguments;
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(null, args), wait);
    };
  }

  function isAdmin() {
    const session = state().session || {};
    return !!(session.user && session.user.isPlatformAdmin);
  }

  function chip(text) {
    return h('span', { class: 'chip', text: text });
  }

  function metaChips(row) {
    const items = [];
    if (row.grade) items.push(chip('پایه ' + row.grade));
    if (row.subject) items.push(chip(row.subject));
    if (row.chapter) items.push(chip(row.chapter));
    if (row.topic) items.push(chip(row.topic));
    if (row.difficulty) items.push(D.badge(row.difficulty, DIFFICULTY_TONES[row.difficulty] || 'gray'));
    (row.tags || []).slice(0, 4).forEach((tag) => items.push(chip('#' + tag)));
    return items.length ? h('div', { class: 'chip-row bank-chips' }, items) : null;
  }

  function pointsBadge(row) {
    return h('span', { class: 'bank-points', text: U.faNum(row.points || 1) + ' نمره' });
  }

  function publishBadge(row) {
    if (row.publishStatus === 'published') return D.badge('منتشرشده در بانک اشتراکی', 'green');
    if (row.publishStatus === 'rejected') return D.badge('ردشده در بازبینی', 'red');
    return D.badge('خصوصی', 'gray');
  }

  /**
   * The server's own verdict about one bank question, as a teacher reads it.
   *
   * Both the state and the reason come from the API (`cmqProvenance`), which
   * reads them from the CMQ registry and the teacher's own approval — never
   * from the row's own payload. A question whose marker was stripped still
   * shows as CMQ, and a question the server can not vouch for says why it can
   * not be used yet, in the same words the exam and bank gates refuse it with.
   */
  const PROVENANCE_LABELS = {
    ordinary: { label: 'سؤال عادی', tone: 'gray' },
    approved: { label: 'تأییدشده', tone: 'green' },
    needs_approval: { label: 'در انتظار تأیید', tone: 'orange' },
    changed: { label: 'تغییرکرده پس از تأیید', tone: 'orange' },
    rejected: { label: 'ردشده', tone: 'red' },
    incomplete: { label: 'ناقص', tone: 'red' },
    unclassified: { label: 'طبقه‌بندی‌نشده', tone: 'violet' }
  };

  /**
   * The teacher's own review decision on a CMQ question.
   *
   * Approving here is the whole workflow: the teacher reads the card and
   * decides. No source document is uploaded, selected or compared, and the
   * server signs the approval over exactly this content, so any later edit
   * voids it.
   */
  function reviewActions(row, reload) {
    const view = provenanceView(row);
    if (view.status === 'ordinary' || view.status === 'unclassified') return null;
    const approved = view.status === 'approved';
    const decide = (decision) => () => {
      D.confirmDialog({
        title: decision === 'approved' ? 'تأیید سؤال' : 'رد سؤال',
        message: decision === 'approved'
          ? 'این سؤال با محتوای فعلی و بر اساس بررسی خودتان تأیید شود؟'
          : 'این سؤال رد شود؟ تا بازبینی و تأیید دوباره در آزمون قرار نمی‌گیرد.',
        detail: decision === 'approved'
          ? 'تأیید برای همین متن، گزینه‌ها، پاسخ و بارم ثبت می‌شود؛ هر تغییر بعدی آن را باطل می‌کند.'
          : '',
        danger: decision !== 'approved',
        confirmText: decision === 'approved' ? 'تأیید' : 'رد سؤال'
      }).then((ok) => {
        if (!ok) return;
        return ctx().withBusy(null, async () => {
          try {
            await client().post('/questions/' + row.id + '/review', { decision: decision });
            D.toast(decision === 'approved' ? 'سؤال تأیید شد.' : 'سؤال رد شد.', 'success');
            if (reload) reload();
          } catch (error) {
            D.toast(error.message || 'ثبت بازبینی انجام نشد.', 'error');
          }
        })();
      });
    };
    return D.button(approved ? 'رد سؤال' : 'تأیید سؤال', {
      variant: approved ? 'ghost' : 'secondary',
      small: true,
      icon: approved ? 'x' : 'check',
      title: view.reason || '',
      onclick: decide(approved ? 'rejected' : 'approved')
    });
  }

  function provenanceView(row) {
    const status = (row && row.cmqProvenance && row.cmqProvenance.status) || 'unclassified';
    const reason = (row && row.cmqProvenance && row.cmqProvenance.reason) || '';
    const view = PROVENANCE_LABELS[status] || PROVENANCE_LABELS.unclassified;
    return { status: status, label: view.label, tone: view.tone, reason: status === 'ordinary' ? '' : reason };
  }

  function provenanceBadge(row) {
    const view = provenanceView(row);
    // An ordinary question needs no badge: that is the norm, not a state to read.
    return view.status === 'ordinary' ? null : D.badge(view.label, view.tone);
  }

  function provenanceReason(row) {
    const view = provenanceView(row);
    return view.reason ? h('p', { class: 'cmq-status-reason', text: view.reason }) : null;
  }

  function optionsView(row) {
    if (row.type === 'mcq' || row.type === 'multi') {
      return h(
        'div',
        { class: 'bank-options' },
        (row.options || []).map((option, index) => {
          const correct = row.type === 'mcq' ? Number(row.correct) === index : (row.correctIndexes || []).indexOf(index) >= 0;
          return h(
            'div',
            { class: 'bank-option' + (correct ? ' is-correct' : '') },
            h('span', { class: 'bank-option-index', text: U.faNum(index + 1) }),
            h('span', { class: 'bank-option-text', text: option }),
            correct ? D.icon('check', 15) : null
          );
        })
      );
    }
    if (row.type === 'matching') {
      return h(
        'div',
        { class: 'bank-options' },
        (row.pairs || []).map((pair) =>
          h('div', { class: 'bank-option' }, h('span', { class: 'bank-option-text', text: pair.left }), h('span', { class: 'bank-arrow', text: '←' }), h('span', { class: 'bank-option-text', text: pair.right }))
        )
      );
    }
    return null;
  }

  function answerKeyText(row) {
    if (!row || !row.type) return '—';
    if (row.type === 'mcq') return (row.options || [])[Number(row.correct)] || '—';
    if (row.type === 'multi') return (row.correctIndexes || []).map((index) => (row.options || [])[index]).filter(Boolean).join(' / ') || '—';
    if (row.type === 'tf') return CM.schema.tfAnswerSummary(row) || '—';
    if (row.type === 'matching') return (row.pairs || []).map((pair) => pair.left + ' ← ' + pair.right).join('؛ ') || '—';
    if (row.type === 'numeric') {
      const tolerance = Number(row.tolerance) || 0;
      return U.faNum(row.numericAnswer) + (tolerance > 0 ? ' (خطای مجاز: ' + U.faNum(tolerance) + ')' : '');
    }
    if (row.type === 'short' || row.type === 'fill') return (row.acceptedAnswers || []).join(' / ') || row.accepted || '—';
    return 'تصحیح دستی';
  }

  // --------------------------------------------------------------- filters

  function hasFilters(values) {
    return ['q', 'grade', 'branch', 'field', 'subject', 'chapter', 'topic', 'type', 'difficulty', 'tag'].some(
      (key) => String(values[key] || '').trim() !== ''
    );
  }

  /**
   * Filter controls shared by the bank page and the picker. The taxonomy part is
   * the same component the question form uses, so the dependent lists behave
   * identically and a filter is always a valid catalog value.
   */
  function createFilters(catalog, options) {
    const opts = options || {};
    const tax = CM.taxonomyFields.create({
      catalog: catalog,
      values: opts.values || {},
      client: client(),
      requireGradeSubject: false,
      onChange: () => {
        if (opts.onChange) opts.onChange();
      }
    });
    const search = D.input({ placeholder: 'جست‌وجو در متن سؤال…', class: 'input search-input' });
    const type = D.select([{ value: '', label: 'همه نوع‌ها' }].concat(TYPE_OPTIONS), '');
    const difficulty = D.select([{ value: '', label: 'همه سطوح' }].concat(S.DIFFICULTIES.map((value) => ({ value: value, label: value }))), '');
    const tag = D.input({ placeholder: 'برچسب' });
    const reset = D.button('پاک‌کردن فیلترها', {
      variant: 'ghost',
      small: true,
      icon: 'refresh',
      onclick: () => {
        tax.setValues({ grade: '', branch: '', field: '', subject: '', chapter: '', topic: '' });
        search.value = '';
        type.value = '';
        difficulty.value = '';
        tag.value = '';
        if (opts.onChange) opts.onChange();
      }
    });
    const fire = debounce(() => {
      if (opts.onChange) opts.onChange();
    }, opts.debounce == null ? 320 : opts.debounce);
    search.addEventListener('input', fire);
    tag.addEventListener('input', fire);
    type.addEventListener('change', () => opts.onChange && opts.onChange());
    difficulty.addEventListener('change', () => opts.onChange && opts.onChange());

    const el = h(
      'div',
      null,
      tax.el,
      h('div', { class: 'filters bank-filters' }, search, type, difficulty, tag, reset)
    );

    return {
      el: el,
      tax: tax,
      values: () =>
        Object.assign({}, tax.values(), {
          q: search.value.trim(),
          type: type.value,
          difficulty: difficulty.value,
          tag: tag.value.trim()
        }),
      reset: () => reset.click()
    };
  }

  // -------------------------------------------------------------- question form

  /**
   * A text area with the shared math keyboard and its preview.
   *
   * The teacher writes the sentence and presses the keyboard where the formula
   * belongs; the stored value is still one plain string, so the same text
   * travels to the bank, the exam and the student's page unchanged. A host that
   * carries no keyboard module still gets its text area.
   */
  function withMathField(el, options) {
    const math = CM.mathField && typeof CM.mathField.attach === 'function'
      ? CM.mathField.attach(el, options || {})
      : null;
    return math ? h('div', { class: 'math-field-host' }, el, math.el) : el;
  }

  function answerControls(data, typeSelect, existingPairs, readPoints) {
    const dynamic = h('div', { class: 'form-grid' });
    const currentPoints = () => (typeof readPoints === 'function' ? Number(readPoints()) || 0 : 0);
    let controls = {};

    // The single-claim answer control applies only while the question carries no
    // statements; once it is a grouped question, the statements own the key.
    function syncTfMode() {
      if (!controls.correct) return;
      controls.correct.disabled = controls.statements ? !controls.statements.isEmpty() : false;
    }

    function build() {
      dynamic.textContent = '';
      controls = {};
      const type = typeSelect.value;
      if (type === 'mcq' || type === 'multi') {
        controls.options = D.textarea({ rows: 4, value: (data.options || []).join('\n'), placeholder: 'هر خط یک گزینه' });
        // A choice is often a formula on its own, so every option line takes
        // the keyboard too; the row previews stay off so the list stays short.
        dynamic.appendChild(D.field('گزینه‌ها *', withMathField(controls.options, { preview: false })));
        if (type === 'mcq') {
          // Numbered from ۱ for the teacher; the stored key stays zero-based so
          // «گزینه ۲» is always the second option in the bank, the exam and the
          // grading record.
          const initialCorrect = Number.isInteger(Number(data.correct)) ? Number(data.correct) : 0;
          controls.correct = D.select([], String(initialCorrect));
          const refreshCorrect = () => {
            const options = splitLines(controls.options.value);
            // Before the first render the <select> has no options, so its value
            // is ''; fall back to the stored index instead of collapsing to the
            // first option, which would silently overwrite the answer key.
            const previous = controls.correct.options.length ? Number(controls.correct.value) : initialCorrect;
            controls.correct.textContent = '';
            if (!options.length) {
              const empty = document.createElement('option');
              empty.value = '0';
              empty.textContent = 'ابتدا گزینه‌ها را وارد کنید';
              controls.correct.appendChild(empty);
              return;
            }
            options.forEach((option, index) => {
              const node = document.createElement('option');
              node.value = String(index);
              node.textContent = 'گزینه ' + U.faNum(index + 1) + (option ? ' — ' + option.slice(0, 40) : '');
              if (index === previous) node.selected = true;
              controls.correct.appendChild(node);
            });
            if (!Number.isInteger(previous) || previous < 0 || previous >= options.length) {
              controls.correct.value = '0';
            }
          };
          controls.options.addEventListener('input', refreshCorrect);
          refreshCorrect();
          dynamic.appendChild(D.field('گزینه صحیح *', controls.correct, 'شماره گزینه‌ها از ۱ شروع می‌شود.'));
        } else {
          const chosen = (data.correctIndexes || []).map((index) => index + 1).join(', ');
          controls.correct = D.input({ value: chosen, placeholder: 'مثلاً 1, 3', dir: 'ltr' });
          dynamic.appendChild(D.field('شماره گزینه‌های صحیح (از ۱؛ با کاما) *', controls.correct));
        }
      } else if (type === 'tf') {
        const statements = groupedStatements(data);
        // A grouped question is one question with several statements, and every
        // one of them is edited right here: its text, its own درست/نادرست answer
        // and its own mark. The 3–6 count and the mark rules come from the
        // shared schema, so this form accepts exactly what the server and the
        // offline grader accept.
        controls.statements = CM.statementEditor.create({
          statements: statements,
          points: currentPoints(),
          onChange: () => syncTfMode()
        });
        dynamic.appendChild(controls.statements.el);
        // A single-claim question keeps its one boolean answer until the teacher
        // turns it into a grouped one with «ساخت سؤال چندعبارتی».
        controls.correct = D.select([{ value: 'true', label: 'درست' }, { value: 'false', label: 'نادرست' }], data.correct === true ? 'true' : 'false');
        dynamic.appendChild(D.field('پاسخ صحیح (سؤال تک‌گزاره‌ای)', controls.correct));
        syncTfMode();
      } else if (type === 'short' || type === 'fill') {
        controls.accepted = D.textarea({ rows: 3, value: (data.acceptedAnswers || []).join('\n'), placeholder: 'هر خط یک پاسخ قابل قبول' });
        dynamic.appendChild(D.field('پاسخ‌های قابل قبول *', withMathField(controls.accepted, { preview: false })));
      } else if (type === 'numeric') {
        controls.answer = D.input({ type: 'number', step: 'any', value: data.numericAnswer == null ? '' : String(data.numericAnswer) });
        controls.tolerance = D.input({ type: 'number', step: 'any', min: '0', value: String(data.tolerance || 0) });
        dynamic.appendChild(h('div', { class: 'form-grid' }, D.field('پاسخ عددی *', controls.answer), D.field('تلورانس مجاز', controls.tolerance)));
      } else if (type === 'matching') {
        controls.pairs = D.textarea({ rows: 4, value: pairsToText(existingPairs), placeholder: 'هر خط: چپ = راست' });
        dynamic.appendChild(D.field('جفت‌ها *', withMathField(controls.pairs, { preview: false })));
      } else {
        dynamic.appendChild(D.notice('این سؤال پس از ارسال با تصحیح دستی معلم نمره می‌گیرد.', 'info'));
      }
    }

    function values(type) {
      const payload = {};
      if (type === 'mcq' || type === 'multi') {
        payload.options = splitLines(controls.options.value);
        if (type === 'mcq') payload.correct = Number(controls.correct.value) || 0;
        else {
          // The teacher types ۱-based numbers; the stored key is zero-based.
          payload.correctIndexes = String(controls.correct.value)
            .split(/[,،]/)
            .map((part) => Number(part.trim()))
            .filter((value) => Number.isInteger(value) && value >= 1)
            .map((value) => value - 1);
        }
      } else if (type === 'tf') {
        // A grouped question saves the statements exactly as the teacher edited
        // them (each keeping its id); a plain one keeps its boolean answer.
        const statements = controls.statements ? controls.statements.values() : [];
        if (statements.length) payload.statements = statements;
        else payload.correct = controls.correct.value === 'true';
      }
      else if (type === 'short' || type === 'fill') payload.acceptedAnswers = splitLines(controls.accepted.value);
      else if (type === 'numeric') {
        payload.numericAnswer = controls.answer.value === '' ? null : Number(controls.answer.value);
        payload.tolerance = Number(controls.tolerance.value) || 0;
      } else if (type === 'matching') {
        payload.pairs = splitLines(controls.pairs.value)
          .map((line, index) => {
            const sides = parsePairLine(line);
            const reuse = existingPairs[index] && existingPairs[index].id;
            return { id: reuse || 'p' + (index + 1) + '_' + Date.now().toString(36), left: sides.left, right: sides.right };
          })
          .filter((pair) => pair.left && pair.right);
      }
      return payload;
    }

    return {
      el: dynamic,
      build: build,
      values: values,
      // The teacher changed the question's mark: a grouped question's statements
      // are re-spread over the new mark, so they always add up to the mark the
      // question is actually scored by.
      syncPoints: () => {
        if (controls.statements) controls.statements.setPoints(currentPoints());
      }
    };
  }

  async function openForm(question, onSaved) {
    // The bank list carries a count of a question's images, not the images
    // themselves, so an edit opens on the full row: the field then starts from
    // the pictures the question really has, and saving keeps them instead of
    // replacing them with the empty list a list row would have given it.
    let assetsKnown = true;
    if (question && question.id && !Array.isArray(question.assets)) {
      try {
        question = Object.assign({}, question, await client().get('/questions/' + question.id));
      } catch (error) {
        /* the row as it came from the list is still editable */
      }
      // Without the full row the pictures are unknown; saving must not send an
      // empty list, which would delete the pictures the question already has.
      assetsKnown = Array.isArray(question.assets);
    }
    const data = question || {};
    let catalog;
    try {
      catalog = await CM.taxonomyFields.load(client());
    } catch (error) {
      catalog = T.catalog();
      D.toast('فهرست دسته‌بندی‌ها از سرور دریافت نشد؛ فهرست استاندارد نمایش داده می‌شود.', 'error');
    }

    const typeSelect = D.select(TYPE_OPTIONS, data.type || 'mcq');
    const text = D.textarea({ rows: 3, value: data.text || '', placeholder: 'متن سؤال' });
    // The images the question already carries, plus the ones the teacher adds
    // here. They are stored in the same `assets` shape the CMQ import produces,
    // so the bank, the exam snapshot and the student's page read one format.
    const images = CM.questionImageField
      ? CM.questionImageField.create({
          assets: Array.isArray(data.assets) ? data.assets : [],
          pasteTargets: [text]
        })
      : null;
    // A new question starts on the teacher's last saved grade/subject, or the
    // grade of their profile; editing keeps the question's own classification.
    const seeds = question
      ? { grade: data.grade || '', branch: data.branch || '', field: data.field || '', subject: data.subject || '' }
      : CM.teacherDefaults.taxonomyDefaults();
    const taxonomy = CM.taxonomyFields.create({
      catalog: catalog,
      values: {
        grade: seeds.grade,
        branch: seeds.branch || '',
        field: seeds.field || '',
        subject: seeds.subject,
        chapter: data.chapter || '',
        topic: data.topic || ''
      },
      client: client(),
      requireGradeSubject: true
    });
    const difficulty = D.select(S.DIFFICULTIES.map((value) => ({ value: value, label: value })), data.difficulty || 'آسان');
    const points = D.input({ type: 'number', min: '0.25', max: '100', step: '0.25', value: String(data.points == null ? 1 : data.points) });
    const tags = D.input({ value: (data.tags || []).join('، '), placeholder: 'برچسب‌ها را با کاما جدا کنید' });
    const explanation = D.textarea({ rows: 2, value: data.explanation || '', placeholder: 'توضیح پاسخ (اختیاری)' });
    const mediaUrl = D.input({ value: data.mediaUrl || '', placeholder: 'نشانی تصویر با https:// (اختیاری)', dir: 'ltr' });
    const publish = h('input', { type: 'checkbox', checked: data.publishStatus === 'published' });
    const errorHost = h('div');
    const existingPairs = Array.isArray(data.pairs) ? data.pairs : [];
    const answers = answerControls(data, typeSelect, existingPairs, () => Number(points.value) || 0);
    answers.build();
    typeSelect.addEventListener('change', answers.build);
    // A grouped question's statement marks follow the question's own mark.
    points.addEventListener('change', () => answers.syncPoints());

    let saving = false;
    const submitBtn = D.button(question ? 'ذخیره تغییرات' : 'ذخیره در بانک سؤال', {
      onclick: () => save()
    });

    const m = D.modal({
      title: question ? 'ویرایش سؤال' : 'سؤال جدید',
      subtitle: 'دسته‌بندی از فهرست استاندارد انتخاب می‌شود؛ کلید پاسخ فقط برای معلمان است.',
      wide: true,
      footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), submitBtn]
    });

    function payload() {
      const t = taxonomy.values();
      const type = typeSelect.value;
      return Object.assign(
        {
          type: type,
          text: text.value.trim(),
          grade: t.grade,
          branch: t.branch,
          field: t.field,
          subject: t.subject,
          chapter: t.chapter,
          topic: t.topic,
          difficulty: difficulty.value,
          points: Number(points.value) || 1,
          tags: tags.value.split(/[,،]/).map((value) => value.trim()).filter(Boolean),
          explanation: explanation.value.trim(),
          mediaUrl: mediaUrl.value.trim()
        },
        // The pictures the teacher kept, added, replaced or reordered travel
        // with the question, so saving never drops one.
        images && assetsKnown ? { assets: images.assets() } : {},
        answers.values(type)
      );
    }

    async function save() {
      if (saving) return;
      errorHost.textContent = '';
      const body = payload();
      const problems = [];
      if (!body.grade) problems.push('پایه تحصیلی را انتخاب کنید.');
      if (!body.subject) problems.push('درس را انتخاب کنید.');
      const draft = S.normalizeQuestionDraft(body);
      S.validateQuestionDraft(draft).forEach((message) => problems.push(message));
      if (draft.mediaUrl && !/^https?:\/\//i.test(draft.mediaUrl)) {
        problems.push('نشانی تصویر باید با http:// یا https:// شروع شود.');
      }
      if (problems.length) {
        problems.forEach((message) => errorHost.appendChild(D.notice(message, 'error')));
        errorHost.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      saving = true;
      D.setBusy(submitBtn, true);
      try {
        const saved = question ? await client().patch('/questions/' + question.id, body) : await client().post(wsPath('/questions'), body);
        const wantPublish = publish.checked;
        if (wantPublish && saved.publishStatus !== 'published') await client().post('/questions/' + saved.id + '/publish');
        if (!wantPublish && saved.publishStatus === 'published') await client().post('/questions/' + saved.id + '/unpublish');
        // The next question form starts on this grade/subject.
        CM.teacherDefaults.rememberTaxonomy(body.grade, body.subject);
        D.toast(question ? 'سؤال به‌روزرسانی شد.' : 'سؤال در بانک ذخیره شد.', 'success');
        m.close();
        if (onSaved) onSaved();
      } catch (error) {
        errorHost.appendChild(D.notice(error.message || 'ذخیره سؤال انجام نشد.', 'error'));
        errorHost.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } finally {
        saving = false;
        D.setBusy(submitBtn, false);
      }
    }

    D.append(m.body, [
      errorHost,
      D.field('نوع سؤال', typeSelect),
      D.field('متن سؤال *', withMathField(text)),
      taxonomy.el,
      h('div', { class: 'form-grid' }, D.field('سطح دشواری', difficulty), D.field('بارم پیش‌فرض', points)),
      answers.el,
      D.field('برچسب‌ها', tags),
      images ? images.el : null,
      assetsKnown ? null : D.notice('تصویرهای این سؤال بارگیری نشد؛ ذخیره، تصویرهای موجود را حذف نمی‌کند اما تغییر تصویر هم اعمال نمی‌شود.', 'warn'),
      D.field('نشانی تصویر سؤال', mediaUrl, 'تصویر از نشانی امن https بارگذاری می‌شود.'),
      D.field('توضیح پاسخ', withMathField(explanation)),
      h('label', { class: 'check' }, publish, h('span', { text: 'انتشار در بانک سؤال اشتراکی (برای همه معلمان قابل مشاهده)' }))
    ]);
  }

  // --------------------------------------------------------- add to an exam

  async function addQuestionToExam(question, examId, points) {
    const exam = await client().get('/exams/' + examId);
    if (exam.status !== 'draft') throw new Error('فقط آزمون پیش‌نویس قابل ویرایش است.');
    const rows = (exam.questions || []).map((row) => ({ questionId: row.questionId, points: Number(row.points) || 0 }));
    if (!rows.some((row) => row.questionId === question.id)) {
      rows.push({ questionId: question.id, points: Number(points) || Number(question.points) || 1 });
    }
    await client().patch('/exams/' + examId, { questions: rows });
    return exam;
  }

  async function openAddToExam(question) {
    const exams = await client().get(wsPath('/exams'));
    const drafts = exams.filter((exam) => exam.status === 'draft');
    if (!drafts.length) {
      D.toast('آزمون پیش‌نویسی وجود ندارد؛ ابتدا یک آزمون بسازید.', 'error');
      return;
    }
    const select = D.select(drafts.map((exam) => ({ value: exam.id, label: exam.title })), drafts[0].id);
    const points = D.input({ type: 'number', min: '0.25', step: '0.25', value: String(question.points || 1) });
    const m = D.modal({
      title: 'افزودن به آزمون',
      subtitle: 'سؤال به انتهای آزمون پیش‌نویس اضافه می‌شود.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('افزودن به آزمون', {
          onclick: () =>
            ctx().withBusy(null, async () => {
              await addQuestionToExam(question, select.value, points.value);
              D.toast('سؤال به آزمون اضافه شد.', 'success');
              m.close();
            })()
        })
      ]
    });
    D.append(m.body, [D.field('آزمون', select), D.field('بارم در این آزمون', points)]);
  }

  // ------------------------------------------------------------ shared detail

  /** Idempotent: the server returns the existing personal copy when there is one. */
  async function ensureImported(row) {
    const copy = await client().post(wsPath('/questions/from-shared/' + row.id));
    row.imported = true;
    return copy;
  }

  function openDetail(row, onChanged) {
    const m = D.modal({
      title: 'جزئیات سؤال اشتراکی',
      subtitle: typeLabel(row.type) + (row.grade ? ' · پایه ' + row.grade : '') + (row.subject ? ' · ' + row.subject : ''),
      wide: true,
      footer: [
        D.button('گزارش سؤال', { variant: 'ghost', small: true, icon: 'warning', onclick: () => openReport(row) }),
        row.imported
          ? D.badge('در بانک شما هست', 'green')
          : D.button('افزودن به بانک من', {
              variant: 'secondary',
              icon: 'download',
              onclick: () =>
                ctx().withBusy(null, async () => {
                  await ensureImported(row);
                  D.toast('سؤال به بانک شخصی شما اضافه شد.', 'success');
                  m.close();
                  if (onChanged) onChanged();
                })()
            }),
        D.button('افزودن به آزمون', {
          onclick: () =>
            ctx().withBusy(null, async () => {
              const copy = await ensureImported(row);
              await openAddToExam(copy);
              if (onChanged) onChanged();
            })()
        }),
        D.button('بستن', { variant: 'ghost', onclick: () => m.close() })
      ]
    });
    D.append(m.body, [
      D.mathText(row.text, { class: 'question-text math-text' }),
      D.formulas(row),
      metaChips(row),
      optionsView(row),
      h('div', { class: 'notice notice-info bank-answer' }, h('span', { text: 'کلید پاسخ: ' + answerKeyText(row) })),
      row.explanation ? D.mathText('توضیح: ' + row.explanation, { class: 'muted bank-explanation math-text' }) : null,
      D.assetGallery(row.assets, { alt: 'تصویر سؤال' }),
      h('div', { class: 'bank-detail-foot' }, D.badge(U.faNum(row.points || 1) + ' نمره', 'violet'), row.reportCount ? D.badge(U.faNum(row.reportCount) + ' گزارش', 'orange') : null)
    ]);
  }

  /** Bank list rows carry only the image count, so the images load on demand. */
  async function openAssets(row) {
    const detail = await client().get('/questions/' + row.id);
    const m = D.modal({
      title: 'تصاویر سؤال',
      subtitle: CM.mathText ? CM.mathText.plain(snippet(row.text, 80)) : snippet(row.text, 80),
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })]
    });
    const gallery = D.assetGallery(detail.assets, { alt: 'تصویر سؤال' });
    D.append(m.body, [gallery || D.emptyState('این سؤال تصویری ندارد.', 'تصاویر همراه بسته CMQ ذخیره می‌شوند.')]);
  }

  function openReport(row, onDone) {
    const reason = D.select(REPORT_REASONS, 'wrong_answer');
    const note = D.textarea({ rows: 3, placeholder: 'توضیح بیشتر (اختیاری)' });
    const m = D.modal({
      title: 'گزارش سؤال',
      subtitle: 'گزارش شما برای بازبینی مدیر پلتفرم ثبت می‌شود.',
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('ثبت گزارش', {
          variant: 'secondary',
          onclick: () =>
            ctx().withBusy(null, async () => {
              const result = await client().post('/questions/' + row.id + '/report', { reason: reason.value, note: note.value.trim() });
              D.toast(result.alreadyReported ? 'قبلاً این سؤال را گزارش کرده‌اید.' : 'گزارش شما ثبت شد.', result.alreadyReported ? 'info' : 'success');
              m.close();
              if (onDone) onDone();
            })()
        })
      ]
    });
    D.append(m.body, [D.field('دلیل گزارش', reason), D.field('توضیح', note)]);
  }

  // ------------------------------------------------------------- bank picker

  /**
   * Exam question picker. The list is server-paged (20 rows), filters run in the
   * backend, and the selection is kept by stable question id — so it survives
   * page changes, filter changes and switching between the personal and shared
   * bank. Shared questions are imported into the personal bank when added.
   */
  function openPicker(options) {
    const opts = options || {};
    const exam = opts.exam || {};
    const inExam = new Set(opts.selectedIds || []);
    const selection = new Map();
    const view = { tab: 'personal', page: 1, total: 0, totalPages: 1, sort: 'newest', ready: false, seq: 0 };
    let catalog = T.catalog();
    let filters = null;

    const listHost = h('div', { class: 'bank-picker-list' });
    const status = h('span', { class: 'muted small' });
    const countBadge = D.badge('۰ انتخاب', 'violet');
    const selectedHost = h('div', { class: 'selected-list' });
    const pagerHost = h('div');
    const errorHost = h('div');
    const filtersHost = h('div');
    const tabsEl = h('div', { class: 'tabs' });
    const sortSelect = D.select(SORT_OPTIONS, 'newest');
    const addBtn = D.button('افزودن به آزمون', { disabled: true, onclick: () => addSelected() });

    const m = D.modal({
      title: 'افزودن از بانک سؤال',
      subtitle: 'با فیلترها جست‌وجو کنید؛ انتخاب‌ها بین صفحه‌ها و بانک‌ها حفظ می‌شوند.',
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() }), addBtn]
    });

    function tabButton(id, label) {
      const active = view.tab === id;
      return h(
        'button',
        {
          type: 'button',
          class: active ? 'active' : '',
          'aria-current': active ? 'page' : null,
          onclick: () => {
            if (view.tab === id) return;
            view.tab = id;
            view.page = 1;
            drawTabs();
            if (view.ready) load();
          }
        },
        h('span', { text: label })
      );
    }

    function drawTabs() {
      tabsEl.textContent = '';
      tabsEl.appendChild(tabButton('personal', 'بانک من'));
      tabsEl.appendChild(tabButton('shared', 'بانک اشتراکی'));
    }

    function selectionKey(row, shared) {
      return (shared ? 's:' : 'p:') + row.id;
    }

    function isSelected(row, shared) {
      return selection.has(selectionKey(row, shared));
    }

    function toggle(row, shared, on) {
      const key = selectionKey(row, shared);
      if (on) selection.set(key, { shared: shared, row: row });
      else selection.delete(key);
      drawSelection();
      drawList(lastItems);
    }

    let lastItems = [];

    function pickerRow(row, shared) {
      const already = !shared && inExam.has(row.id);
      const selected = isSelected(row, shared);
      const check = h('input', { type: 'checkbox', checked: selected || already, disabled: already, 'aria-label': 'انتخاب سؤال' });
      check.addEventListener('change', () => toggle(row, shared, check.checked));
      const meta = [S.typeLabel(row), row.grade, row.subject, row.chapter].filter(Boolean).join(' • ');
      const badges = h('div', { class: 'pick-meta' });
      if (already) badges.appendChild(D.badge('در این آزمون', 'green'));
      if (shared && row.imported) badges.appendChild(D.badge('در بانک شما', 'green'));
      if (row.difficulty) badges.appendChild(D.badge(row.difficulty, DIFFICULTY_TONES[row.difficulty] || 'gray'));
      badges.appendChild(D.badge(U.faNum(row.points || 1) + ' نمره', 'violet'));
      return h(
        'label',
        { class: 'bank-pick' + (selected || already ? ' is-selected' : '') },
        check,
        h('div', { class: 'grow' }, mathSnippet(row.text, 140, 'b', 'bank-pick-text'), h('small', { text: meta }), badges)
      );
    }

    function drawList(items) {
      lastItems = items || [];
      listHost.textContent = '';
      if (!items || !items.length) {
        listHost.appendChild(
          D.emptyState(
            view.tab === 'personal' ? 'سؤالی در بانک شخصی پیدا نشد.' : 'سؤال اشتراکی پیدا نشد.',
            hasFilters(filters ? filters.values() : {}) ? 'عبارت جست‌وجو یا فیلترها را تغییر دهید.' : 'بعداً دوباره سر بزنید یا فیلترها را پاک کنید.'
          )
        );
        return;
      }
      items.forEach((row) => listHost.appendChild(pickerRow(row, view.tab === 'shared')));
    }

    function drawSelection() {
      const size = selection.size;
      countBadge.textContent = U.faNum(size) + ' انتخاب';
      addBtn.disabled = size === 0 || !view.ready;
      addBtn.textContent = '';
      addBtn.appendChild(D.icon('plus', 16));
      addBtn.appendChild(h('span', { text: size ? 'افزودن ' + U.faNum(size) + ' سؤال' : 'افزودن به آزمون' }));
      selectedHost.textContent = '';
      if (!size) {
        selectedHost.appendChild(h('p', { class: 'muted small', text: 'هنوز سؤالی انتخاب نشده است.' }));
        return;
      }
      Array.from(selection.entries()).forEach(([key, item]) => {
        selectedHost.appendChild(
          h(
            'div',
            { class: 'selected-item' },
            h('div', { class: 'grow' }, h('span', { text: snippet(item.row.text, 70) }), h('small', { class: 'muted', text: item.shared ? 'بانک اشتراکی' : 'بانک من' })),
            D.iconButton('x', 'حذف از انتخاب', () => toggle(item.row, item.shared, false))
          )
        );
      });
    }

    function buildParams() {
      const values = filters ? filters.values() : {};
      const params = new URLSearchParams();
      params.set('page', String(view.page));
      params.set('pageSize', String(PAGE_SIZE));
      params.set('sort', view.sort);
      ['q', 'grade', 'branch', 'field', 'subject', 'chapter', 'topic', 'type', 'difficulty', 'tag'].forEach((key) => {
        const value = String(values[key] || '').trim();
        if (value) params.set(key, value);
      });
      if (view.tab === 'shared') params.set('workspaceId', workspaceId());
      return params;
    }

    async function load() {
      if (!view.ready) {
        listHost.textContent = '';
        listHost.appendChild(
          D.emptyState('پایه و درس را انتخاب کنید', 'تا پیش از انتخاب پایه و درس، فهرست سؤالات نمایش داده نمی‌شود تا فقط سؤال‌های مرتبط بارگذاری شوند.')
        );
        pagerHost.textContent = '';
        status.textContent = '';
        return;
      }
      const seq = (view.seq += 1);
      errorHost.textContent = '';
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری سؤال‌ها…' }));
      pagerHost.textContent = '';
      try {
        const path = view.tab === 'shared' ? '/questions/shared' : wsPath('/questions');
        const result = await client().get(path + '?' + buildParams().toString());
        if (seq !== view.seq) return;
        view.total = Number(result.total) || 0;
        view.totalPages = Number(result.totalPages) || 1;
        view.page = Number(result.page) || 1;
        const start = view.total ? (view.page - 1) * PAGE_SIZE + 1 : 0;
        const end = Math.min(view.total, view.page * PAGE_SIZE);
        status.textContent = view.total
          ? 'نمایش ' + U.faNum(start) + ' تا ' + U.faNum(end) + ' از ' + U.faNum(view.total) + ' سؤال'
          : '';
        drawList(result.items || []);
        pagerHost.textContent = '';
        if (view.totalPages > 1) {
          pagerHost.appendChild(
            D.pager({
              page: view.page,
              totalPages: view.totalPages,
              onChange: (next) => {
                view.page = next;
                load();
              }
            })
          );
        }
      } catch (error) {
        if (seq !== view.seq) return;
        listHost.textContent = '';
        errorHost.textContent = '';
        errorHost.appendChild(
          h(
            'div',
            { class: 'notice notice-error' },
            h('span', { text: error.message || 'بارگذاری سؤال‌ها ممکن نشد.' }),
            D.button('تلاش دوباره', { variant: 'ghost', small: true, onclick: () => load() })
          )
        );
      }
    }

    async function addSelected() {
      if (!selection.size) return;
      D.setBusy(addBtn, true);
      try {
        const resolved = new Map();
        const items = Array.from(selection.values());
        for (const item of items) {
          let row = item.row;
          if (item.shared) {
            row = await client().post(wsPath('/questions/from-shared/' + item.row.id));
            item.row.imported = true;
          }
          if (!resolved.has(row.id)) resolved.set(row.id, row);
        }
        const rows = Array.from(resolved.values());
        if (opts.onAddMany) opts.onAddMany(rows);
        else if (opts.onAdd) rows.forEach((row) => opts.onAdd(row));
        m.close();
      } catch (error) {
        D.toast(error.message || 'افزودن سؤال‌ها انجام نشد.', 'error');
      } finally {
        D.setBusy(addBtn, false);
      }
    }

    function init(cat) {
      catalog = cat;
      filters = createFilters(catalog, {
        values: {
          grade: exam.grade || '',
          branch: exam.branch || '',
          field: exam.field || '',
          subject: exam.subject || '',
          chapter: '',
          topic: ''
        },
        onChange: () => {
          view.page = 1;
          if (view.ready) load();
        }
      });
      filtersHost.textContent = '';
      filtersHost.appendChild(filters.el);
      const values = filters.tax.values();
      view.ready = !!(values.grade && values.subject);
      drawTabs();
      drawSelection();
      load();
    }

    sortSelect.addEventListener('change', () => {
      view.sort = sortSelect.value;
      view.page = 1;
      if (view.ready) load();
    });

    D.append(m.body, [
      h(
        'div',
        { class: 'picker-layout' },
        h(
          'div',
          { class: 'picker-main' },
          tabsEl,
          filtersHost,
          h('div', { class: 'picker-status' }, status, h('div', { class: 'inline' }, h('span', { class: 'muted small', text: 'مرتب‌سازی' }), sortSelect)),
          errorHost,
          listHost,
          pagerHost
        ),
        h('div', { class: 'picker-side' }, h('h4', null, h('span', { text: 'سؤال‌های انتخاب‌شده' }), countBadge), selectedHost)
      )
    ]);

    drawTabs();
    drawSelection();
    load();
    CM.taxonomyFields
      .load(client())
      .then(init)
      .catch((error) => {
        D.toast(error.message || 'بارگذاری دسته‌بندی‌ها ممکن نشد.', 'error');
        init(T.catalog());
      });
    return m;
  }

  // --------------------------------------------------------------- bank page

  function pagerInto(host, result, onPage) {
    host.textContent = '';
    if (!result || result.totalPages <= 1) return;
    host.appendChild(D.pager({ page: result.page, totalPages: result.totalPages, onChange: onPage }));
  }

  function render(body) {
    let activeTab = 'personal';
    const content = h('div');
    const tabsEl = h('div', { class: 'tabs bank-tabs', role: 'tablist' });

    function tabButton(id, label, icon) {
      const active = activeTab === id;
      return h(
        'button',
        {
          type: 'button',
          class: active ? 'active' : '',
          role: 'tab',
          'aria-selected': active ? 'true' : 'false',
          onclick: () => show(id)
        },
        D.icon(icon, 16),
        h('span', { text: label })
      );
    }

    function drawTabs() {
      tabsEl.textContent = '';
      tabsEl.appendChild(tabButton('personal', 'بانک من', 'lock'));
      tabsEl.appendChild(tabButton('shared', 'بانک اشتراکی', 'bank'));
      if (isAdmin()) tabsEl.appendChild(tabButton('moderation', 'بازبینی محتوا', 'shield'));
    }

    function loadingCard() {
      const card = h('div', { class: 'card' });
      card.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری بانک سؤال…' }));
      return card;
    }

    async function showPersonal(catalog) {
      const view = { page: 1, sort: 'newest', seq: 0 };
      const grid = h('div', { class: 'bank-grid' });
      const count = D.badge('…', 'violet');
      const status = h('span', { class: 'muted small' });
      const pagerHost = h('div');
      const errorHost = h('div');
      // The questions the teacher ticked in this list, by id. It survives paging
      // and filtering inside the tab, and is emptied by a bulk action, so a
      // second operation can never repeat the first one.
      const selection = new Map();
      const bulkHost = h('div');
      const bulkResultHost = h('div');
      const sortSelect = D.select(SORT_OPTIONS, 'newest');
      const filters = createFilters(catalog, {
        values: { grade: bankGrade(await loadContextGrade()) },
        onChange: () => {
          // The teacher's own pick is remembered for the next render and the
          // other tab; an empty pick («همه») is a real choice too.
          chosenGrade = filters.tax.values().grade;
          view.page = 1;
          load();
        }
      });

      async function load() {
        const seq = (view.seq += 1);
        errorHost.textContent = '';
        ctx().setView(grid, h('div', { class: 'loading', text: 'در حال بارگذاری سؤال‌ها…' }));
        pagerHost.textContent = '';
        const values = filters.values();
        const params = new URLSearchParams();
        params.set('page', String(view.page));
        params.set('pageSize', String(PAGE_SIZE));
        params.set('sort', view.sort);
        ['q', 'grade', 'branch', 'field', 'subject', 'chapter', 'topic', 'type', 'difficulty', 'tag'].forEach((key) => {
          const value = String(values[key] || '').trim();
          if (value) params.set(key, value);
        });
        try {
          const result = await client().get(wsPath('/questions') + '?' + params.toString());
          if (seq !== view.seq) return;
          view.page = Number(result.page) || 1;
          count.textContent = U.faNum(result.total) + ' سؤال';
          const start = result.total ? (view.page - 1) * PAGE_SIZE + 1 : 0;
          const end = Math.min(result.total, view.page * PAGE_SIZE);
          status.textContent = result.total ? 'نمایش ' + U.faNum(start) + ' تا ' + U.faNum(end) + ' از ' + U.faNum(result.total) : '';
          if (!result.items.length) {
            ctx().setView(
              grid,
              D.emptyState(
                hasFilters(values) ? 'سؤالی با این فیلترها پیدا نشد.' : 'بانک سؤال شما خالی است.',
                hasFilters(values) ? 'فیلترها را تغییر دهید یا پاک کنید.' : 'نخستین سؤال را بسازید و بعد می‌توانید آن را به آزمون‌ها اضافه کنید.'
              )
            );
            renderBulkBar();
            return;
          }
          ctx().setView(grid, result.items.map((row) => personalCard(row)));
          renderBulkBar();
          pagerInto(pagerHost, result, (next) => {
            view.page = next;
            load();
          });
        } catch (error) {
          if (seq !== view.seq) return;
          ctx().setView(grid, []);
          errorHost.textContent = '';
          errorHost.appendChild(
            h(
              'div',
              { class: 'notice notice-error' },
              h('span', { text: error.message || 'بارگذاری بانک سؤال ممکن نشد.' }),
              D.button('تلاش دوباره', { variant: 'ghost', small: true, onclick: () => load() })
            )
          );
        }
      }

      /** Keeps the tick of one card in step with the selection it belongs to. */
      function toggleSelected(row, on) {
        if (on) selection.set(row.id, row);
        else selection.delete(row.id);
        renderBulkBar();
      }

      /**
       * The toolbar above the list: how many questions are selected and the two
       * operations that act on the whole selection. Both are server operations —
       * the browser only names the ids, and the API checks ownership, the shared
       * bank gate and duplicates for every one of them.
       */
      function renderBulkBar() {
        const size = selection.size;
        bulkHost.textContent = '';
        bulkHost.appendChild(
          h(
            'div',
            { class: 'bank-bulk-bar' + (size ? ' is-active' : '') },
            h('span', { class: 'bank-bulk-count', role: 'status', text: size ? U.faNum(size) + ' سؤال انتخاب شده' : 'برای عملیات گروهی، سؤال‌ها را انتخاب کنید.' }),
            D.button('حذف گروهی', {
              variant: 'ghost',
              small: true,
              icon: 'trash',
              disabled: !size,
              onclick: () => bulkArchive()
            }),
            D.button('افزودن به بانک اشتراکی', {
              variant: 'secondary',
              small: true,
              icon: 'publish',
              disabled: !size,
              onclick: () => bulkPublish()
            }),
            size
              ? D.button('پاک‌کردن انتخاب', {
                  variant: 'ghost',
                  small: true,
                  onclick: () => {
                    selection.clear();
                    Array.from(grid.querySelectorAll('input.bank-select')).forEach((input) => {
                      input.checked = false;
                    });
                    Array.from(grid.querySelectorAll('.bank-card.is-selected')).forEach((card) => card.classList.remove('is-selected'));
                    renderBulkBar();
                  }
                })
              : null
          )
        );
      }

      /** Removes every selected question from the personal bank, once confirmed. */
      async function bulkArchive() {
        const ids = Array.from(selection.keys());
        if (!ids.length) return;
        const ok = await D.confirmDialog({
          title: 'حذف سؤال‌ها',
          message:
            ids.length === 1
              ? 'یک سؤال انتخاب‌شده از بانک شما حذف شود؟'
              : U.faNum(ids.length) + ' سؤال انتخاب‌شده از بانک شما حذف شوند؟',
          detail: 'سؤال از بانک شما و از بانک اشتراکی خارج می‌شود. آزمون‌های منتشرشده، پاسخ‌ها و نمره‌های ثبت‌شده دست‌نخورده می‌مانند.',
          danger: true,
          confirmText: 'حذف'
        });
        if (!ok) return;
        ctx().withBusy(null, async () => {
          try {
            const result = await client().post(wsPath('/questions/bulk-archive'), { ids });
            const removed = Number(result && result.archivedCount) || ids.length;
            selection.clear();
            bulkResultHost.textContent = '';
            D.toast(removed === 1 ? 'سؤال حذف شد.' : 'سؤالات حذف شدند.', 'success');
            show('personal');
          } catch (error) {
            D.toast(error.message || 'حذف سؤال‌ها انجام نشد.', 'error');
          }
        })();
      }

      /** Adds every selected question to the shared bank and reports each result. */
      async function bulkPublish() {
        const ids = Array.from(selection.keys());
        if (!ids.length) return;
        const ok = await D.confirmDialog({
          title: 'افزودن به بانک اشتراکی',
          message:
            ids.length === 1
              ? 'یک سؤال انتخاب‌شده به بانک اشتراکی افزوده شود؟'
              : U.faNum(ids.length) + ' سؤال انتخاب‌شده به بانک اشتراکی افزوده شوند؟',
          detail: 'سؤال‌هایی که از قبل در بانک اشتراکی هستند یا محتوای یکسان دارند دوباره ثبت نمی‌شوند.',
          confirmText: 'افزودن به بانک اشتراکی'
        });
        if (!ok) return;
        ctx().withBusy(null, async () => {
          try {
            const result = await client().post(wsPath('/questions/bulk-publish'), { ids });
            const published = Number(result && result.publishedCount) || 0;
            const duplicate = Number(result && result.duplicateCount) || 0;
            const failed = Number(result && result.failedCount) || 0;
            selection.clear();
            bulkResultHost.textContent = '';
            bulkResultHost.appendChild(
              h(
                'div',
                { class: 'notice ' + (failed ? 'notice-warn' : 'notice-info'), role: 'status' },
                h('span', {
                  text:
                    'نتیجهٔ افزودن به بانک اشتراکی — موفق: ' +
                    U.faNum(published) +
                    ' · تکراری: ' +
                    U.faNum(duplicate) +
                    ' · ناموفق: ' +
                    U.faNum(failed)
                }),
                failed
                  ? h('ul', { class: 'cmq-issue-list is-warn' }, result.failed.slice(0, 5).map((row) => h('li', { text: row.message || 'انتشار انجام نشد.' })))
                  : null
              )
            );
            D.toast(failed ? 'برخی سؤال‌ها به بانک اشتراکی افزوده نشدند.' : 'سؤال‌ها به بانک اشتراکی افزوده شدند.', failed ? 'error' : 'success');
            await load();
          } catch (error) {
            D.toast(error.message || 'افزودن به بانک اشتراکی انجام نشد.', 'error');
          }
        })();
      }

      function personalCard(row) {
        return h(
          'article',
          { class: 'bank-card' + (selection.has(row.id) ? ' is-selected' : '') },
          h(
            'div',
            { class: 'bank-card-head' },
            h('input', {
              type: 'checkbox',
              class: 'bank-select',
              checked: selection.has(row.id),
              'aria-label': 'انتخاب سؤال',
              onchange: (event) => {
                toggleSelected(row, event.target.checked);
                const card = event.target.closest ? event.target.closest('.bank-card') : null;
                if (card) card.classList.toggle('is-selected', event.target.checked);
              }
            }),
            h(
              'div',
              { class: 'bank-card-title' },
              mathSnippet(row.text, 150, 'strong', 'bank-card-text'),
              h(
                'div',
                { class: 'bank-meta' },
                D.badge(S.typeLabel(row), 'violet'),
                publishBadge(row),
                provenanceBadge(row),
                row.assetCount ? D.badge(U.faNum(row.assetCount) + ' تصویر', 'gray') : null
              )
            ),
            pointsBadge(row)
          ),
          metaChips(row),
          provenanceReason(row),
          row.explanation ? mathSnippet(row.explanation, 150, 'p', 'bank-explanation') : null,
          h(
            'div',
            { class: 'bank-actions' },
            reviewActions(row, () => show('personal')),
            D.button('ویرایش', { variant: 'ghost', small: true, icon: 'edit', onclick: () => openForm(row, () => show('personal')) }),
            row.assetCount
              ? D.button('تصاویر', { variant: 'ghost', small: true, icon: 'eye', onclick: () => ctx().withBusy(null, () => openAssets(row))() })
              : null,
            D.button('افزودن به آزمون', { variant: 'ghost', small: true, icon: 'exam', onclick: () => ctx().withBusy(null, () => openAddToExam(row))() }),
            D.button('تکثیر', {
              variant: 'ghost',
              small: true,
              icon: 'copy',
              onclick: () =>
                ctx().withBusy(null, async () => {
                  await client().post('/questions/' + row.id + '/duplicate');
                  D.toast('سؤال تکثیر شد.', 'success');
                  show('personal');
                })()
            }),
            row.publishStatus === 'published'
              ? D.button('لغو انتشار', {
                  variant: 'ghost',
                  small: true,
                  onclick: () =>
                    ctx().withBusy(null, async () => {
                      await client().post('/questions/' + row.id + '/unpublish');
                      D.toast('سؤال از بانک اشتراکی خارج شد.', 'success');
                      show('personal');
                    })()
                })
              : D.button('انتشار', {
                  variant: 'secondary',
                  small: true,
                  icon: 'publish',
                  onclick: () =>
                    ctx().withBusy(null, async () => {
                      await client().post('/questions/' + row.id + '/publish');
                      D.toast('سؤال در بانک اشتراکی منتشر شد.', 'success');
                      show('personal');
                    })()
                }),
            D.button('حذف', {
              variant: 'ghost',
              small: true,
              icon: 'trash',
              onclick: async () => {
                const ok = await D.confirmDialog({
                  title: 'حذف سؤال',
                  message: 'این سؤال از بانک شما و از بانک اشتراکی خارج شود؟',
                  detail: 'آزمون‌های منتشرشده، پاسخ‌ها و نمره‌های ثبت‌شده دست‌نخورده می‌مانند.',
                  danger: true,
                  confirmText: 'حذف'
                });
                if (!ok) return;
                ctx().withBusy(null, async () => {
                  try {
                    await client().del('/questions/' + row.id);
                    D.toast('سؤال حذف شد.', 'success');
                    selection.delete(row.id);
                    show('personal');
                  } catch (error) {
                    D.toast(error.message || 'حذف سؤال انجام نشد.', 'error');
                  }
                })();
              }
            })
          )
        );
      }

      ctx().setView(content, [
        h(
          'div',
          { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'بانک سؤال شخصی' }), h('div', { class: 'inline' }, count, D.button('سؤال جدید', { icon: 'plus', onclick: () => openForm(null, () => show('personal')) }))),
          filters.el,
          bulkHost,
          bulkResultHost,
          h('div', { class: 'bank-list-head' }, status, h('div', { class: 'bank-filter-actions' }, h('span', { class: 'muted small', text: 'مرتب‌سازی' }), sortSelect)),
          errorHost,
          grid,
          pagerHost
        )
      ]);
      sortSelect.addEventListener('change', () => {
        view.sort = sortSelect.value;
        view.page = 1;
        load();
      });
      renderBulkBar();
      await load();
    }

    async function showShared(catalog) {
      const view = { page: 1, sort: 'newest', seq: 0 };
      const grid = h('div', { class: 'bank-grid' });
      const count = D.badge('…', 'violet');
      const status = h('span', { class: 'muted small' });
      const pagerHost = h('div');
      const errorHost = h('div');
      const sortSelect = D.select(SORT_OPTIONS, 'newest');
      // The same starting grade as the personal tab: the class the teacher
      // works in, or their own pick from either tab. Switching tabs therefore
      // keeps one grade instead of resetting the shared list to every grade.
      const filters = createFilters(catalog, {
        values: { grade: bankGrade(await loadContextGrade()) },
        onChange: () => {
          chosenGrade = filters.tax.values().grade;
          view.page = 1;
          load();
        }
      });

      async function load() {
        const seq = (view.seq += 1);
        errorHost.textContent = '';
        ctx().setView(grid, h('div', { class: 'loading', text: 'در حال بارگذاری سؤال‌های اشتراکی…' }));
        pagerHost.textContent = '';
        const values = filters.values();
        const params = new URLSearchParams();
        params.set('workspaceId', workspaceId());
        params.set('page', String(view.page));
        params.set('pageSize', String(PAGE_SIZE));
        params.set('sort', view.sort);
        ['q', 'grade', 'branch', 'field', 'subject', 'chapter', 'topic', 'type', 'difficulty', 'tag'].forEach((key) => {
          const value = String(values[key] || '').trim();
          if (value) params.set(key, value);
        });
        try {
          const result = await client().get('/questions/shared?' + params.toString());
          if (seq !== view.seq) return;
          view.page = Number(result.page) || 1;
          count.textContent = U.faNum(result.total) + ' سؤال';
          const start = result.total ? (view.page - 1) * PAGE_SIZE + 1 : 0;
          const end = Math.min(result.total, view.page * PAGE_SIZE);
          status.textContent = result.total ? 'نمایش ' + U.faNum(start) + ' تا ' + U.faNum(end) + ' از ' + U.faNum(result.total) : '';
          if (!result.items.length) {
            ctx().setView(
              grid,
              D.emptyState(
                hasFilters(values) ? 'سؤال اشتراکی با این فیلترها پیدا نشد.' : 'سؤال اشتراکی پیدا نشد.',
                hasFilters(values) ? 'فیلترها را تغییر دهید یا پاک کنید.' : 'بعداً دوباره سر بزنید.'
              )
            );
            return;
          }
          ctx().setView(grid, result.items.map((row) => sharedCard(row, load)));
          pagerInto(pagerHost, result, (next) => {
            view.page = next;
            load();
          });
        } catch (error) {
          if (seq !== view.seq) return;
          ctx().setView(grid, []);
          errorHost.textContent = '';
          errorHost.appendChild(
            h(
              'div',
              { class: 'notice notice-error' },
              h('span', { text: error.message || 'بارگذاری بانک اشتراکی ممکن نشد.' }),
              D.button('تلاش دوباره', { variant: 'ghost', small: true, onclick: () => load() })
            )
          );
        }
      }

      function sharedCard(row, refresh) {
        return h(
          'article',
          { class: 'bank-card bank-shared' },
          h(
            'div',
            { class: 'bank-card-head' },
            h('div', { class: 'bank-card-title' }, mathSnippet(row.text, 150, 'strong', 'bank-card-text'), h('div', { class: 'bank-meta' }, D.badge(S.typeLabel(row), 'violet'), row.imported ? D.badge('در بانک شما', 'green') : D.badge('اشتراکی', 'orange'))),
            pointsBadge(row)
          ),
          metaChips(row),
          row.explanation ? mathSnippet(row.explanation, 150, 'p', 'bank-explanation') : null,
          D.assetGallery(row.assets, { alt: 'تصویر سؤال' }),
          h(
            'div',
            { class: 'bank-actions' },
            D.button('مشاهده', { variant: 'ghost', small: true, icon: 'eye', onclick: () => openDetail(row, refresh) }),
            row.imported
              ? D.badge('افزوده‌شده به بانک شما', 'green')
              : D.button('افزودن به بانک من', {
                  variant: 'secondary',
                  small: true,
                  icon: 'download',
                  onclick: () =>
                    ctx().withBusy(null, async () => {
                      await ensureImported(row);
                      D.toast('سؤال به بانک شخصی شما اضافه شد.', 'success');
                      refresh();
                    })()
                }),
            D.button('گزارش', { variant: 'ghost', small: true, icon: 'warning', onclick: () => openReport(row, refresh) })
          )
        );
      }

      ctx().setView(content, [
        h(
          'div',
          { class: 'card' },
          h('div', { class: 'card-head' }, h('h3', { text: 'بانک سؤال اشتراکی' }), count),
          h('p', { class: 'muted small bank-note', text: 'سؤال‌های منتشرشده معلمان دیگر. افزودن هر سؤال یک نسخه خصوصی در بانک شما می‌سازد؛ تغییر یا حذف نسخه شما روی سؤال اصلی اثر ندارد.' }),
          filters.el,
          h('div', { class: 'bank-list-head' }, status, h('div', { class: 'bank-filter-actions' }, h('span', { class: 'muted small', text: 'مرتب‌سازی' }), sortSelect)),
          errorHost,
          grid,
          pagerHost
        )
      ]);
      sortSelect.addEventListener('change', () => {
        view.sort = sortSelect.value;
        view.page = 1;
        load();
      });
      await load();
    }

    /**
     * A moderation decision needs the administrator's fresh password and a
     * written reason; the server refuses the call without both, so the shared
     * dialog collects them instead of posting straight from the button.
     */
    function moderate(report, action) {
      const reject = action === 'reject';
      const env = CM.superAdminContent.normalizeEnv({
        client: client(),
        withBusy: ctx().withBusy,
        errorBox: ctx().errorBox,
        infoBox: ctx().infoBox,
        setView: ctx().setView
      });
      return CM.superAdminContent.runModeration(env, {
        scope: 'question.moderate',
        path: '/questions/' + encodeURIComponent(report.questionId) + '/moderate',
        action: action,
        destructive: reject,
        danger: reject,
        title: reject ? 'رد سؤال گزارش‌شده' : 'بازگرداندن سؤال به بانک',
        message: reject
          ? 'سؤال از بانک اشتراکی خارج می‌شود و گزارش‌های باز آن بسته می‌شوند.'
          : 'سؤال دوباره در بانک اشتراکی منتشر می‌شود و گزارش‌های باز آن بسته می‌شوند.',
        confirmText: reject ? 'رد سؤال' : 'بازگرداندن',
        successMessage: reject ? 'سؤال از بانک اشتراکی خارج شد.' : 'سؤال تأیید و منتشر شد.',
        onDone: () => show('moderation')
      });
    }

    async function showModeration() {
      const reports = await client().get('/questions/reports');
      const list = h('div', { class: 'bank-grid' });
      if (!reports.length) {
        ctx().setView(content, [
          h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'بازبینی محتوا' }), D.badge('مدیر پلتفرم', 'violet')), D.emptyState('گزارشی در انتظار بازبینی نیست.', 'گزارش‌های جدید معلمان اینجا نمایش داده می‌شوند.'))
        ]);
        return;
      }
      reports.forEach((report) => {
        const row = report.question || { text: 'سؤال حذف‌شده', type: '', points: 1 };
        list.appendChild(
          h(
            'article',
            { class: 'bank-card bank-moderation' },
            h(
              'div',
              { class: 'bank-card-head' },
              h('div', { class: 'bank-card-title' }, mathSnippet(row.text, 140, 'strong', 'bank-card-text'), h('div', { class: 'bank-meta' }, D.badge('گزارش: ' + (report.reason || '—'), 'orange'), report.publishStatus === 'rejected' ? D.badge('ردشده', 'red') : D.badge('منتشرشده', 'green'))),
              pointsBadge(row)
            ),
            report.note ? h('p', { class: 'bank-explanation', text: report.note }) : null,
            metaChips(row),
            optionsView(row),
            h(
              'div',
              { class: 'bank-actions' },
              D.button('رد سؤال', {
                variant: 'ghost',
                small: true,
                icon: 'x',
                onclick: () => moderate(report, 'reject')
              }),
              D.button('بازگرداندن', {
                variant: 'secondary',
                small: true,
                icon: 'check',
                onclick: () => moderate(report, 'restore')
              })
            )
          )
        );
      });
      ctx().setView(content, [
        h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'بازبینی محتوا' }), D.badge(U.faNum(reports.length) + ' گزارش', 'violet')), list)
      ]);
    }

    async function show(tab) {
      activeTab = tab;
      drawTabs();
      ctx().setView(content, loadingCard());
      try {
        if (tab === 'moderation') {
          await showModeration();
          return;
        }
        const catalog = await CM.taxonomyFields.load(client());
        if (tab === 'shared') await showShared(catalog);
        else await showPersonal(catalog);
      } catch (error) {
        ctx().setView(content, ctx().errorBox(error.message || 'بارگذاری بانک سؤال ممکن نشد.'));
      }
    }

    const actions = [D.button('سؤال جدید', { icon: 'plus', onclick: () => openForm(null, () => show('personal')) })];
    if (isAdmin()) {
      actions.push(
        D.button('مدیریت دسته‌بندی‌ها', {
          variant: 'ghost',
          icon: 'settings',
          onclick: () =>
            CM.taxonomyFields.openAdmin({
              client: client(),
              onChanged: () => {
                CM.taxonomyFields.invalidate();
                show(activeTab);
              }
            })
        })
      );
    }

    ctx().setView(body, [
      ctx().pageHead('بانک سؤال', 'سؤال بسازید، دسته‌بندی کنید، در آزمون‌ها به کار ببرید و در بانک اشتراکی منتشر کنید.', actions),
      tabsEl,
      content
    ]);
    drawTabs();
    show('personal');
  }

  CM.teacherQuestionBank = {
    render: render,
    openForm: openForm,
    openPicker: openPicker,
    openDetail: openDetail,
    openAddToExam: openAddToExam,
    // The matching-pair textarea round-trip, exposed for the regression tests.
    pairsToText: pairsToText,
    parsePairsText: parsePairsText
  };
})(typeof window !== 'undefined' ? window : globalThis);
