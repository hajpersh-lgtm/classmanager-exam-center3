/*
 * Server mode — the question bank.
 *
 * One surface for the teacher's private bank and the cross-workspace shared
 * bank, plus the picker the exam builder uses to add bank questions without
 * leaving the exam workflow. Every read/write goes through the authenticated
 * /api/v1 backend; the server owns ownership, publication and moderation.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const h = D.h;

  const TYPE_OPTIONS = Object.keys(S.QUESTION_TYPES).map((value) => ({ value: value, label: S.QUESTION_TYPES[value].label }));
  const DIFFICULTY_TONES = { 'آسان': 'green', 'متوسط': 'orange', 'دشوار': 'red' };
  const REPORT_REASONS = [
    { value: 'wrong_answer', label: 'پاسخ یا کلید اشتباه' },
    { value: 'inappropriate', label: 'محتوای نامناسب' },
    { value: 'duplicate', label: 'سؤال تکراری' },
    { value: 'copyright', label: 'حق نشر' },
    { value: 'other', label: 'سایر' }
  ];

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

  function snippet(text, max) {
    const value = String(text == null ? '' : text);
    return value.length > max ? value.slice(0, max - 1) + '…' : value;
  }

  function splitLines(value) {
    return String(value || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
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

  function configuredSubjects() {
    const workspace = state().workspace || {};
    const settings = workspace.settings || {};
    const list = Array.isArray(settings.subjects) ? settings.subjects : [];
    const names = list.map((row) => (typeof row === 'string' ? row : row && row.name)).filter(Boolean);
    return names.length ? names : S.DEFAULT_SUBJECTS.slice();
  }

  function subjectNames(rows) {
    const set = new Set(configuredSubjects());
    (rows || []).forEach((row) => {
      if (row && row.subject) set.add(row.subject);
    });
    return Array.from(set);
  }

  function syncSelectOptions(select, values) {
    const existing = new Set(Array.prototype.map.call(select.options, (option) => option.value));
    (values || []).forEach((value) => {
      if (!value || existing.has(value)) return;
      const option = document.createElement('option');
      option.value = value;
      option.textContent = value;
      select.appendChild(option);
      existing.add(value);
    });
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
    if (row.type === 'tf') return row.correct ? 'درست' : 'نادرست';
    if (row.type === 'matching') return (row.pairs || []).map((pair) => pair.left + ' ← ' + pair.right).join('؛ ') || '—';
    if (row.type === 'numeric') {
      const tolerance = Number(row.tolerance) || 0;
      return U.faNum(row.numericAnswer) + (tolerance > 0 ? ' (خطای مجاز: ' + U.faNum(tolerance) + ')' : '');
    }
    if (row.type === 'short' || row.type === 'fill') return (row.acceptedAnswers || []).join(' / ') || row.accepted || '—';
    return 'تصحیح دستی';
  }

  // ------------------------------------------------------------- filter bar

  function makeFilters(rows, onChange, options) {
    const opts = options || {};
    const search = D.input({ placeholder: 'جست‌وجو در متن سؤال…', class: 'input search-input' });
    const grade = D.select([{ value: '', label: 'همه پایه‌ها' }].concat(S.GRADES.map((value) => ({ value: value, label: value }))), '');
    const subject = D.select([{ value: '', label: 'همه درس‌ها' }].concat(subjectNames(rows).map((name) => ({ value: name, label: name }))), '');
    const type = D.select([{ value: '', label: 'همه نوع‌ها' }].concat(TYPE_OPTIONS), '');
    const difficulty = D.select([{ value: '', label: 'همه سطوح' }].concat(S.DIFFICULTIES.map((value) => ({ value: value, label: value }))), '');
    const chapter = D.input({ placeholder: 'فصل / مبحث' });
    const topic = D.input({ placeholder: 'موضوع' });
    const tag = D.input({ placeholder: 'برچسب' });
    const fire = debounce(onChange, opts.debounce || 0);
    [search, chapter, topic, tag].forEach((input) => input.addEventListener('input', fire));
    [grade, subject, type, difficulty].forEach((select) => select.addEventListener('change', onChange));
    const el = h(
      'div',
      { class: 'filters bank-filters' },
      search,
      grade,
      subject,
      type,
      difficulty,
      chapter,
      topic,
      tag
    );
    return { el: el, search: search, grade: grade, subject: subject, type: type, difficulty: difficulty, chapter: chapter, topic: topic, tag: tag };
  }

  function matchesFilters(row, filters) {
    const term = U.normalizeSearch(filters.search.value.trim());
    if (term) {
      const hay = U.normalizeSearch([row.text, row.chapter, row.topic, (row.tags || []).join(' '), row.explanation].join(' '));
      if (hay.indexOf(term) < 0) return false;
    }
    if (filters.grade.value && row.grade !== filters.grade.value) return false;
    if (filters.subject.value && row.subject !== filters.subject.value) return false;
    if (filters.type.value && row.type !== filters.type.value) return false;
    if (filters.difficulty.value && row.difficulty !== filters.difficulty.value) return false;
    const chapter = U.normalizeSearch(filters.chapter.value.trim());
    if (chapter && U.normalizeSearch(row.chapter || '').indexOf(chapter) < 0) return false;
    const topic = U.normalizeSearch(filters.topic.value.trim());
    if (topic && U.normalizeSearch(row.topic || '').indexOf(topic) < 0) return false;
    const tag = U.normalizeSearch(filters.tag.value.trim());
    if (tag && !(row.tags || []).some((value) => U.normalizeSearch(value).indexOf(tag) >= 0)) return false;
    return true;
  }

  // -------------------------------------------------------------- question form

  function openForm(question, onSaved) {
    const data = question || {};
    const typeSelect = D.select(TYPE_OPTIONS, data.type || 'mcq');
    const text = D.textarea({ rows: 3, value: data.text || '', placeholder: 'متن سؤال' });
    const grade = D.select([{ value: '', label: '— انتخاب پایه —' }].concat(S.GRADES.map((value) => ({ value: value, label: value }))), data.grade || '');
    const subject = D.input({ value: data.subject || '', placeholder: 'درس', list: 'bank-subject-options' });
    const chapter = D.input({ value: data.chapter || '', placeholder: 'فصل یا مبحث' });
    const topic = D.input({ value: data.topic || '', placeholder: 'موضوع دقیق' });
    const difficulty = D.select(S.DIFFICULTIES.map((value) => ({ value: value, label: value })), data.difficulty || 'آسان');
    const points = D.input({ type: 'number', min: '0.25', max: '100', step: '0.25', value: String(data.points == null ? 1 : data.points) });
    const tags = D.input({ value: (data.tags || []).join('، '), placeholder: 'برچسب‌ها را با کاما جدا کنید' });
    const explanation = D.textarea({ rows: 2, value: data.explanation || '', placeholder: 'توضیح پاسخ (اختیاری)' });
    const publish = h('input', { type: 'checkbox', checked: data.publishStatus === 'published' });
    const dynamic = h('div', { class: 'form-grid' });
    const existingPairs = Array.isArray(data.pairs) ? data.pairs : [];
    let controls = {};

    function buildDynamic() {
      dynamic.textContent = '';
      controls = {};
      const type = typeSelect.value;
      if (type === 'mcq' || type === 'multi') {
        controls.options = D.textarea({ rows: 4, value: (data.options || []).join('\n'), placeholder: 'هر خط یک گزینه' });
        dynamic.appendChild(D.field('گزینه‌ها', controls.options));
        if (type === 'mcq') {
          controls.correct = D.input({ type: 'number', min: '0', value: String(data.correct == null ? 0 : data.correct) });
          dynamic.appendChild(D.field('شماره گزینه صحیح (از صفر)', controls.correct));
        } else {
          controls.correct = D.input({ value: (data.correctIndexes || []).join(', '), placeholder: 'مثلاً 0, 2' });
          dynamic.appendChild(D.field('شماره گزینه‌های صحیح (با کاما)', controls.correct));
        }
      } else if (type === 'tf') {
        controls.correct = D.select([{ value: 'true', label: 'درست' }, { value: 'false', label: 'نادرست' }], data.correct === true ? 'true' : 'false');
        dynamic.appendChild(D.field('پاسخ صحیح', controls.correct));
      } else if (type === 'short' || type === 'fill') {
        controls.accepted = D.textarea({ rows: 3, value: (data.acceptedAnswers || []).join('\n'), placeholder: 'هر خط یک پاسخ قابل قبول' });
        dynamic.appendChild(D.field('پاسخ‌های قابل قبول', controls.accepted));
      } else if (type === 'numeric') {
        controls.answer = D.input({ type: 'number', step: 'any', value: data.numericAnswer == null ? '' : String(data.numericAnswer) });
        controls.tolerance = D.input({ type: 'number', step: 'any', min: '0', value: String(data.tolerance || 0) });
        dynamic.appendChild(h('div', { class: 'form-grid' }, D.field('پاسخ عددی', controls.answer), D.field('تلورانس مجاز', controls.tolerance)));
      } else if (type === 'matching') {
        controls.pairs = D.textarea({ rows: 4, value: existingPairs.map((pair) => pair.left + ' = ' + (pair.right || '')).join('\n'), placeholder: 'هر خط: چپ = راست' });
        dynamic.appendChild(D.field('جفت‌ها', controls.pairs));
      }
    }

    function values() {
      const type = typeSelect.value;
      const payload = {
        type: type,
        text: text.value.trim(),
        grade: grade.value,
        subject: subject.value.trim(),
        chapter: chapter.value.trim(),
        topic: topic.value.trim(),
        difficulty: difficulty.value,
        points: Number(points.value) || 1,
        tags: tags.value.split(/[,،]/).map((value) => value.trim()).filter(Boolean),
        explanation: explanation.value.trim()
      };
      if (type === 'mcq' || type === 'multi') {
        payload.options = splitLines(controls.options.value);
        if (type === 'mcq') payload.correct = Number(controls.correct.value) || 0;
        else {
          payload.correctIndexes = String(controls.correct.value)
            .split(/[,،]/)
            .map((part) => Number(part.trim()))
            .filter((value) => Number.isInteger(value) && value >= 0);
        }
      } else if (type === 'tf') payload.correct = controls.correct.value === 'true';
      else if (type === 'short' || type === 'fill') payload.acceptedAnswers = splitLines(controls.accepted.value);
      else if (type === 'numeric') {
        payload.numericAnswer = controls.answer.value === '' ? null : Number(controls.answer.value);
        payload.tolerance = Number(controls.tolerance.value) || 0;
      } else if (type === 'matching') {
        payload.pairs = splitLines(controls.pairs.value)
          .map((line, index) => {
            const parts = line.split('=');
            const reuse = existingPairs[index] && existingPairs[index].id;
            return { id: reuse || 'p' + (index + 1) + '_' + Date.now().toString(36), left: (parts[0] || '').trim(), right: (parts[1] || '').trim() };
          })
          .filter((pair) => pair.left && pair.right);
      }
      return payload;
    }

    typeSelect.addEventListener('change', buildDynamic);
    buildDynamic();

    const m = D.modal({
      title: question ? 'ویرایش سؤال' : 'سؤال جدید',
      subtitle: 'سؤال در بانک فضای کاری ذخیره می‌شود؛ کلید پاسخ فقط برای معلمان است.',
      wide: true,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button(question ? 'ذخیره تغییرات' : 'ذخیره در بانک سؤال', {
          onclick: () =>
            ctx().withBusy(null, async () => {
              const payload = values();
              if (!payload.text) {
                D.toast('متن سؤال الزامی است.', 'error');
                return;
              }
              const saved = question ? await client().patch('/questions/' + question.id, payload) : await client().post(wsPath('/questions'), payload);
              const wantPublish = publish.checked;
              if (wantPublish && saved.publishStatus !== 'published') await client().post('/questions/' + saved.id + '/publish');
              if (!wantPublish && saved.publishStatus === 'published') await client().post('/questions/' + saved.id + '/unpublish');
              D.toast(question ? 'سؤال به‌روزرسانی شد.' : 'سؤال در بانک ذخیره شد.', 'success');
              m.close();
              if (onSaved) onSaved();
            })()
        })
      ]
    });
    D.append(m.body, [
      D.field('نوع سؤال', typeSelect),
      D.field('متن سؤال *', text),
      h('div', { class: 'form-grid' }, D.field('پایه تحصیلی', grade), D.field('درس', subject)),
      h('div', { class: 'form-grid' }, D.field('فصل / مبحث', chapter), D.field('موضوع', topic)),
      h('div', { class: 'form-grid' }, D.field('سطح دشواری', difficulty), D.field('بارم پیش‌فرض', points)),
      D.field('برچسب‌ها', tags),
      dynamic,
      D.field('توضیح پاسخ', explanation),
      h('label', { class: 'check' }, publish, h('span', { text: 'انتشار در بانک سؤال اشتراکی (برای همه معلمان قابل مشاهده)' })),
      h('datalist', { id: 'bank-subject-options' }, subjectNames([]).map((name) => h('option', { value: name })))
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

  async function ensureImported(row) {
    if (!row.imported) {
      const imported = await client().post(wsPath('/questions/from-shared/' + row.id));
      row.imported = true;
      return imported;
    }
    const personal = await client().get(wsPath('/questions'));
    const copy = personal.find((item) => item.sourceQuestionId === row.id);
    if (!copy) throw new Error('نسخه‌ای از این سؤال در بانک شما نیست؛ دوباره به بانک اضافه کنید.');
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
      h('p', { class: 'question-text', text: row.text }),
      metaChips(row),
      optionsView(row),
      h('div', { class: 'notice notice-info bank-answer' }, h('span', { text: 'کلید پاسخ: ' + answerKeyText(row) })),
      row.explanation ? h('p', { class: 'muted bank-explanation', text: 'توضیح: ' + row.explanation }) : null,
      D.assetGallery(row.assets, { alt: 'تصویر سؤال' }),
      h('div', { class: 'bank-detail-foot' }, D.badge(U.faNum(row.points || 1) + ' نمره', 'violet'), row.reportCount ? D.badge(U.faNum(row.reportCount) + ' گزارش', 'orange') : null)
    ]);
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

  function openPicker(options) {
    const opts = options || {};
    const selected = new Set(opts.selectedIds || []);
    let personal = [];
    let shared = [];
    let tab = 'personal';
    const listHost = h('div', { class: 'bank-picker-list' });
    const search = D.input({ placeholder: 'جست‌وجو…', class: 'input search-input' });
    const typeFilter = D.select([{ value: '', label: 'همه نوع‌ها' }].concat(TYPE_OPTIONS), '');
    const gradeFilter = D.select([{ value: '', label: 'همه پایه‌ها' }].concat(S.GRADES.map((value) => ({ value: value, label: value }))), '');
    const subjectFilter = D.select([{ value: '', label: 'همه درس‌ها' }], '');
    const tabsEl = h('div', { class: 'tabs' });
    const status = h('span', { class: 'muted small' });

    const m = D.modal({
      title: 'افزودن از بانک سؤال',
      subtitle: 'سؤال‌های بانک شخصی یا اشتراکی را بدون خروج از ساخت آزمون اضافه کنید.',
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })]
    });

    function matches(row) {
      const term = U.normalizeSearch(search.value.trim());
      if (term) {
        const hay = U.normalizeSearch([row.text, row.chapter, row.topic, (row.tags || []).join(' ')].join(' '));
        if (hay.indexOf(term) < 0) return false;
      }
      if (typeFilter.value && row.type !== typeFilter.value) return false;
      if (gradeFilter.value && row.grade !== gradeFilter.value) return false;
      if (subjectFilter.value && row.subject !== subjectFilter.value) return false;
      return true;
    }

    function tabButton(id, label) {
      const active = tab === id;
      return h('button', {
        type: 'button',
        class: active ? 'active' : '',
        'aria-current': active ? 'page' : null,
        onclick: () => {
          tab = id;
          drawTabs();
          draw();
        }
      }, h('span', { text: label }));
    }

    function drawTabs() {
      tabsEl.textContent = '';
      tabsEl.appendChild(tabButton('personal', 'بانک من'));
      tabsEl.appendChild(tabButton('shared', 'بانک اشتراکی'));
    }

    function pickerRow(row, isShared) {
      const copy = isShared ? personal.find((item) => item.sourceQuestionId === row.id) : row;
      const targetId = copy ? copy.id : isShared ? null : row.id;
      const added = targetId ? selected.has(targetId) : false;
      const meta = [typeLabel(row.type), row.grade, row.subject, row.chapter].filter(Boolean).join(' • ');
      const action = added
        ? D.badge('افزوده‌شده', 'green')
        : D.button(isShared && !copy ? 'افزودن به بانک و آزمون' : 'افزودن به آزمون', {
            variant: 'secondary',
            small: true,
            onclick: () =>
              ctx().withBusy(null, async () => {
                let question = row;
                if (isShared) {
                  if (copy) question = copy;
                  else {
                    question = await client().post(wsPath('/questions/from-shared/' + row.id));
                    personal.unshift(question);
                  }
                }
                selected.add(question.id);
                if (opts.onAdd) opts.onAdd(question);
                draw();
              })()
          });
      return h(
        'div',
        { class: 'bank-pick' },
        h('div', { class: 'grow' }, h('b', { text: snippet(row.text, 120) }), h('small', { text: meta + (row.points ? ' • ' + U.faNum(row.points) + ' نمره' : '') })),
        action
      );
    }

    function draw() {
      const rows = (tab === 'personal' ? personal : shared).filter(matches);
      status.textContent = U.faNum(rows.length) + ' سؤال در ' + (tab === 'personal' ? 'بانک شخصی' : 'بانک اشتراکی');
      if (!rows.length) {
        listHost.textContent = '';
        listHost.appendChild(D.emptyState(tab === 'personal' ? 'سؤالی در بانک شخصی پیدا نشد.' : 'سؤال اشتراکی پیدا نشد.', 'عبارت جست‌وجو یا فیلترها را تغییر دهید.'));
        return;
      }
      listHost.textContent = '';
      rows.forEach((row) => listHost.appendChild(pickerRow(row, tab === 'shared')));
    }

    async function load() {
      listHost.textContent = '';
      listHost.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری بانک سؤال…' }));
      try {
        const [personalRows, sharedRows] = await Promise.all([
          client().get(wsPath('/questions')),
          client().get('/questions/shared?workspaceId=' + encodeURIComponent(workspaceId()) + '&limit=100')
        ]);
        personal = personalRows;
        shared = sharedRows;
        syncSelectOptions(subjectFilter, subjectNames(personal.concat(shared)));
        drawTabs();
        draw();
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(ctx().errorBox(error.message));
      }
    }

    [search, typeFilter, gradeFilter, subjectFilter].forEach((control) => {
      control.addEventListener('input', draw);
      control.addEventListener('change', draw);
    });
    D.append(m.body, [
      tabsEl,
      h('div', { class: 'filters bank-filters' }, search, typeFilter, gradeFilter, subjectFilter),
      status,
      listHost
    ]);
    drawTabs();
    load();
    return m;
  }

  // --------------------------------------------------------------- bank page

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

    async function showPersonal() {
      const rows = await client().get(wsPath('/questions'));
      const count = D.badge('…', 'violet');
      const grid = h('div', { class: 'bank-grid' });
      const filters = makeFilters(rows, draw);

      function draw() {
        const list = rows.filter((row) => matchesFilters(row, filters));
        count.textContent = U.faNum(list.length) + ' سؤال';
        if (!list.length) {
          ctx().setView(grid, D.emptyState(rows.length ? 'سؤالی با این فیلترها پیدا نشد.' : 'بانک سؤال شما خالی است.', rows.length ? 'فیلترها را تغییر دهید.' : 'نخستین سؤال را بسازید و بعد می‌توانید آن را به آزمون‌ها اضافه کنید.'));
          return;
        }
        ctx().setView(grid, list.map((row) => personalCard(row)));
      }

      function personalCard(row) {
        return h(
          'article',
          { class: 'bank-card' },
          h(
            'div',
            { class: 'bank-card-head' },
            h('div', { class: 'bank-card-title' }, h('strong', { text: snippet(row.text, 150) }), h('div', { class: 'bank-meta' }, D.badge(typeLabel(row.type), 'violet'), publishBadge(row))),
            pointsBadge(row)
          ),
          metaChips(row),
          row.explanation ? h('p', { class: 'bank-explanation', text: snippet(row.explanation, 150) }) : null,
          D.assetGallery(row.assets, { alt: 'تصویر سؤال' }),
          h(
            'div',
            { class: 'bank-actions' },
            D.button('ویرایش', { variant: 'ghost', small: true, icon: 'edit', onclick: () => openForm(row, () => show('personal')) }),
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
                  title: 'بایگانی سؤال',
                  message: 'این سؤال از بانک بایگانی و از بانک اشتراکی خارج شود؟ آزمون‌های منتشرشده دست‌نخورده می‌مانند.',
                  danger: true,
                  confirmText: 'بایگانی'
                });
                if (!ok) return;
                ctx().withBusy(null, async () => {
                  await client().del('/questions/' + row.id);
                  D.toast('سؤال بایگانی شد.', 'success');
                  show('personal');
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
          h(
            'div',
            { class: 'card-head' },
            h('h3', { text: 'بانک سؤال شخصی' }),
            count,
            D.button('سؤال جدید', { icon: 'plus', onclick: () => openForm(null, () => show('personal')) })
          ),
          filters.el,
          grid
        )
      ]);
      draw();
    }

    async function showShared() {
      const count = D.badge('…', 'violet');
      const grid = h('div', { class: 'bank-grid' });
      const filters = makeFilters([], load, { debounce: 250 });
      let requestSeq = 0;

      async function load() {
        const seq = (requestSeq += 1);
        const params = new URLSearchParams();
        params.set('workspaceId', workspaceId());
        params.set('limit', '100');
        if (filters.search.value.trim()) params.set('q', filters.search.value.trim());
        ['grade', 'subject', 'type', 'difficulty', 'chapter', 'topic', 'tag'].forEach((key) => {
          const value = String(filters[key].value || '').trim();
          if (value) params.set(key, value);
        });
        try {
          const rows = await client().get('/questions/shared?' + params.toString());
          if (seq !== requestSeq) return;
          syncSelectOptions(filters.subject, subjectNames(rows));
          count.textContent = U.faNum(rows.length) + ' سؤال';
          if (!rows.length) {
            ctx().setView(grid, D.emptyState('سؤال اشتراکی پیدا نشد.', 'فیلترها را تغییر دهید یا بعداً دوباره سر بزنید.'));
            return;
          }
          ctx().setView(grid, rows.map((row) => sharedCard(row, load)));
        } catch (error) {
          if (seq !== requestSeq) return;
          ctx().setView(grid, ctx().errorBox(error.message || 'بارگذاری بانک اشتراکی ممکن نشد.'));
        }
      }

      function sharedCard(row, refresh) {
        return h(
          'article',
          { class: 'bank-card bank-shared' },
          h(
            'div',
            { class: 'bank-card-head' },
            h('div', { class: 'bank-card-title' }, h('strong', { text: snippet(row.text, 150) }), h('div', { class: 'bank-meta' }, D.badge(typeLabel(row.type), 'violet'), row.imported ? D.badge('در بانک شما', 'green') : D.badge('اشتراکی', 'orange'))),
            pointsBadge(row)
          ),
          metaChips(row),
          row.explanation ? h('p', { class: 'bank-explanation', text: snippet(row.explanation, 150) }) : null,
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
          grid
        )
      ]);
      await load();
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
              h('div', { class: 'bank-card-title' }, h('strong', { text: snippet(row.text, 140) }), h('div', { class: 'bank-meta' }, D.badge('گزارش: ' + (report.reason || '—'), 'orange'), report.publishStatus === 'rejected' ? D.badge('ردشده', 'red') : D.badge('منتشرشده', 'green'))),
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
                onclick: () =>
                  ctx().withBusy(null, async () => {
                    await client().post('/questions/' + report.questionId + '/moderate', { action: 'reject', note: report.note || 'ردشده پس از بازبینی' });
                    D.toast('سؤال از بانک اشتراکی خارج شد.', 'success');
                    show('moderation');
                  })()
              }),
              D.button('بازگرداندن', {
                variant: 'secondary',
                small: true,
                icon: 'check',
                onclick: () =>
                  ctx().withBusy(null, async () => {
                    await client().post('/questions/' + report.questionId + '/moderate', { action: 'restore' });
                    D.toast('سؤال تأیید و منتشر شد.', 'success');
                    show('moderation');
                  })()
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
      content.textContent = '';
      content.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری بانک سؤال…' }));
      try {
        if (tab === 'shared') await showShared();
        else if (tab === 'moderation') await showModeration();
        else await showPersonal();
      } catch (error) {
        ctx().setView(content, ctx().errorBox(error.message || 'بارگذاری بانک سؤال ممکن نشد.'));
      }
    }

    ctx().setView(body, [
      ctx().pageHead('بانک سؤال', 'سؤال بسازید، دسته‌بندی کنید، در آزمون‌ها به کار ببرید و در بانک اشتراکی منتشر کنید.', [
        D.button('سؤال جدید', { icon: 'plus', onclick: () => openForm(null, () => show('personal')) })
      ]),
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
    openAddToExam: openAddToExam
  };
})(typeof window !== 'undefined' ? window : globalThis);
