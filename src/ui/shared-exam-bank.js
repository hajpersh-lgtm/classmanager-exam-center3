/*
 * Server mode — the shared exam bank («بانک آزمون همکاران»).
 *
 * Three surfaces in one page: the public bank other teachers published, the
 * workspace's own publications, and the copies this workspace received. Every
 * read and write goes through the authenticated /api/v1 backend; ownership,
 * publication state and copying are decided there, never here. The browser
 * only ever holds one page of bank entries and the preview of one exam.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;
  const PAGE_SIZE = 12;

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

  function bank() {
    return CM.sharedExams;
  }

  function snippet(text, max) {
    const value = String(text == null ? '' : text).trim();
    return value.length > max ? value.slice(0, max - 1) + '…' : value;
  }

  function debounce(fn, wait) {
    let timer = null;
    return function () {
      const args = arguments;
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(null, args), wait);
    };
  }

  function examStatusLabel(status) {
    if (status === 'published') return 'منتشرشده';
    if (status === 'draft') return 'پیش‌نویس';
    if (status === 'archived') return 'بایگانی';
    return status || '—';
  }

  function examStatusTone(status) {
    if (status === 'published') return 'green';
    if (status === 'draft') return 'orange';
    return 'gray';
  }

  /** The answer key of one previewed question, worded like the exam preview. */
  function answerKeyText(key) {
    if (!key || !key.type) return '—';
    if (key.type === 'tf') return key.correct === true || key.correct === 'true' ? 'درست' : 'نادرست';
    if (key.type === 'mcq') return (key.options || [])[Number(key.correct)] || '—';
    if (key.type === 'multi') return (key.correctIndexes || []).map((index) => (key.options || [])[index]).filter(Boolean).join(' / ') || '—';
    if (key.type === 'numeric') return U.faNum(key.numericAnswer) + (key.tolerance ? ' ± ' + U.faNum(key.tolerance) : '');
    if (key.type === 'short' || key.type === 'fill') return (key.acceptedAnswers || []).join(' / ') || '—';
    if (key.type === 'matching') return (key.pairs || []).map((pair) => pair.left + ' = ' + pair.right).join(' / ');
    return 'تصحیح دستی';
  }

  function questionBlock(question, key, index) {
    const correct = key && key.type === 'mcq' ? Number(key.correct) : -1;
    const correctIndexes = key && Array.isArray(key.correctIndexes) ? key.correctIndexes : [];
    const options = Array.isArray(question.options) ? question.options : [];
    return h(
      'div',
      { class: 'question-preview' },
      h('h4', { text: 'سؤال ' + U.faNum(index + 1) + ' — ' + (CM.schema.QUESTION_TYPES[question.type] ? CM.schema.QUESTION_TYPES[question.type].label : question.type) + ' (' + U.faNum(question.points) + ' نمره)' }),
      h('div', { class: 'preview-text', text: question.text }),
      options.length
        ? h(
            'div',
            { class: 'bank-options' },
            options.map((option, optionIndex) =>
              h(
                'div',
                { class: 'option-preview' + (correct === optionIndex || correctIndexes.indexOf(optionIndex) >= 0 ? ' is-correct' : '') },
                h('span', { class: 'letter', text: String.fromCharCode(65 + optionIndex) }),
                h('span', { text: option })
              )
            )
          )
        : null,
      h('span', { class: 'answer-key', text: 'کلید: ' + answerKeyText(key) }),
      question.explanation ? h('p', { class: 'muted small', text: 'توضیح: ' + snippet(question.explanation, 240) }) : null
    );
  }

  // ---------------------------------------------------------------- publish

  /**
   * Publication form, also used from the exams list. The teacher confirms the
   * bank metadata (title, branch, chapter, topic, difficulty) and the server
   * freezes the exam's current questions into the bank entry.
   */
  function openPublish(exam, onDone) {
    const source = exam || {};
    const titleInput = D.input({ value: source.title || '', maxlength: 200 });
    const descriptionInput = D.textarea({ value: source.description || '', rows: 2, maxlength: 4000 });
    const gradeInput = D.input({ value: source.grade || '', maxlength: 60, placeholder: 'مثلاً ششم' });
    const fieldInput = D.input({ value: '', maxlength: 120, placeholder: 'مثلاً ریاضی و فیزیک' });
    const subjectInput = D.input({ value: source.subject || '', maxlength: 120, placeholder: 'مثلاً ریاضی' });
    const chapterInput = D.input({ value: '', maxlength: 160 });
    const topicInput = D.input({ value: '', maxlength: 160 });
    const typeSelect = D.select(
      [
        { value: 'graded', label: 'نمره‌دار' },
        { value: 'practice', label: 'تمرینی' }
      ],
      source.type === 'practice' ? 'practice' : 'graded'
    );
    const difficultySelect = D.select(
      bank().DIFFICULTIES.map((value) => ({ value: value, label: value })),
      'متوسط'
    );
    const errorHost = h('div');

    function draft() {
      return {
        title: titleInput.value,
        description: descriptionInput.value,
        grade: gradeInput.value,
        field: fieldInput.value,
        subject: subjectInput.value,
        chapter: chapterInput.value,
        topic: topicInput.value,
        type: typeSelect.value,
        difficulty: difficultySelect.value
      };
    }

    const m = D.modal({
      title: 'انتشار در بانک آزمون همکاران',
      subtitle: 'آزمون با همین سؤال‌ها، بارم‌ها و تنظیمات در بانک ثبت می‌شود؛ معلمان دیگر می‌توانند نسخه مستقل دریافت کنند.',
      wide: true,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button('انتشار در بانک', {
          icon: 'upload',
          onclick: () =>
            ctx().withBusy(null, async () => {
              const values = draft();
              const problems = bank().validatePublishDraft(values);
              errorHost.textContent = '';
              if (problems.length) {
                errorHost.appendChild(ctx().errorBox(problems.join(' ')));
                return;
              }
              try {
                await client().post(wsPath('/shared-exams'), Object.assign({ examId: source.id }, values));
                D.toast('آزمون در بانک آزمون همکاران منتشر شد.', 'success');
                m.close();
                if (onDone) onDone();
              } catch (error) {
                errorHost.textContent = '';
                errorHost.appendChild(ctx().errorBox(error.message));
              }
            })()
        })
      ]
    });
    D.append(m.body, [
      h('p', { class: 'muted small', text: 'این آزمون ' + U.faNum((source.questions || []).length) + ' سؤال دارد. تغییرات بعدی شما روی نسخه‌های دریافت‌شده اثر ندارد.' }),
      h('div', { class: 'form-grid' }, D.field('عنوان آزمون', titleInput), D.field('نوع آزمون', typeSelect)),
      h('div', { class: 'form-grid' }, D.field('پایه', gradeInput), D.field('رشته (اختیاری)', fieldInput)),
      h('div', { class: 'form-grid' }, D.field('درس', subjectInput), D.field('سطح دشواری', difficultySelect)),
      h('div', { class: 'form-grid' }, D.field('فصل (اختیاری)', chapterInput), D.field('مبحث (اختیاری)', topicInput)),
      D.field('توضیحات', descriptionInput),
      errorHost
    ]);
  }

  /**
   * The page-head shortcut: pick one of this workspace's exams first, then open
   * the publication form for it, instead of dropping the teacher on the exam
   * list without context.
   */
  async function openPublishPicker(onDone) {
    let exams;
    try {
      exams = await client().get(wsPath('/exams'));
    } catch (error) {
      D.toast(error.message, 'error');
      return;
    }
    if (!Array.isArray(exams) || !exams.length) {
      D.toast('هنوز آزمونی نساخته‌اید. ابتدا از بخش «آزمون‌ها» یک آزمون بسازید.', 'error');
      return;
    }
    const m = D.modal({
      title: 'انتشار آزمون در بانک همکاران',
      subtitle: 'آزمونی را که می‌خواهید در بانک منتشر کنید انتخاب کنید؛ سپس مشخصات بانک را تأیید می‌کنید.',
      wide: true,
      footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() })]
    });
    D.append(m.body, [
      D.dataTable({
        columns: [
          { title: 'آزمون', render: (row) => row.title },
          { title: 'وضعیت', render: (row) => D.badge(examStatusLabel(row.status), examStatusTone(row.status)) },
          { title: 'سؤال', render: (row) => U.faNum((row.questions || []).length) },
          {
            title: '',
            render: (row) =>
              D.button('انتخاب و انتشار', {
                small: true,
                icon: 'upload',
                onclick: () => {
                  m.close();
                  openPublish(row, onDone);
                }
              })
          }
        ],
        rows: exams
      })
    ]);
  }

  // ------------------------------------------------------------------- page

  function render(body) {
    const content = h('div');
    const tabsEl = h('div', { class: 'tabs bank-tabs', role: 'tablist' });
    const filterHost = h('div', { class: 'card bank-filters' });
    let activeTab = 'bank';
    let page = 1;
    let options = { grades: [], fields: [], subjects: [], difficulties: bank().DIFFICULTIES };
    const filters = { q: '', grade: '', field: '', subject: '', difficulty: '', type: '', sort: 'newest' };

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
      tabsEl.appendChild(tabButton('bank', 'بانک آزمون همکاران', 'bank'));
      tabsEl.appendChild(tabButton('mine', 'انتشارهای من', 'upload'));
      tabsEl.appendChild(tabButton('imports', 'دریافت‌شده‌ها', 'copy'));
    }

    function selectField(label, key, values, allLabel) {
      const list = [{ value: '', label: allLabel }].concat((values || []).map((value) => ({ value: value, label: value })));
      const el = D.select(list, filters[key]);
      el.addEventListener('change', () => {
        filters[key] = el.value;
        page = 1;
        loadBank(host);
      });
      return D.field(label, el);
    }

    const host = h('div');

    function drawFilters() {
      filterHost.textContent = '';
      const search = D.input({ type: 'search', value: filters.q, placeholder: 'جست‌وجو در عنوان، درس، فصل و نام طراح…' });
      search.addEventListener(
        'input',
        debounce(() => {
          filters.q = search.value;
          page = 1;
          loadBank(host);
        }, 350)
      );
      const typeSelect = D.select(
        [
          { value: '', label: 'همه انواع' },
          { value: 'graded', label: 'نمره‌دار' },
          { value: 'practice', label: 'تمرینی' }
        ],
        filters.type
      );
      typeSelect.addEventListener('change', () => {
        filters.type = typeSelect.value;
        page = 1;
        loadBank(host);
      });
      const sortSelect = D.select(
        [
          { value: 'newest', label: 'تازه‌ترین' },
          { value: 'oldest', label: 'قدیمی‌ترین' },
          { value: 'score', label: 'بیشترین بارم' },
          { value: 'questions', label: 'بیشترین سؤال' }
        ],
        filters.sort
      );
      sortSelect.addEventListener('change', () => {
        filters.sort = sortSelect.value;
        page = 1;
        loadBank(host);
      });
      D.append(filterHost, [
        h('div', { class: 'form-grid bank-filter-grid' }, D.field('جست‌وجو', search), D.field('نوع آزمون', typeSelect), D.field('ترتیب', sortSelect)),
        h(
          'div',
          { class: 'form-grid bank-filter-grid' },
          selectField('پایه', 'grade', options.grades, 'همه پایه‌ها'),
          selectField('رشته', 'field', options.fields, 'همه رشته‌ها'),
          selectField('درس', 'subject', options.subjects, 'همه درس‌ها'),
          selectField('سطح دشواری', 'difficulty', options.difficulties, 'همه سطوح')
        )
      ]);
    }

    function card(row) {
      const chips = bank().metaChips(row);
      const actions = h('div', { class: 'card-actions' });
      actions.appendChild(
        D.button('پیش‌نمایش', { variant: 'secondary', small: true, icon: 'eye', onclick: () => openDetail(row.id) })
      );
      if (row.mine) {
        actions.appendChild(D.badge('منتشرشده توسط شما', 'violet'));
      } else if (row.imported) {
        actions.appendChild(D.badge('دریافت‌شده', 'green'));
      } else {
        actions.appendChild(
          D.button('دریافت آزمون', {
            small: true,
            icon: 'copy',
            onclick: () => receive(row)
          })
        );
      }
      return h(
        'article',
        { class: 'exam-bank-card' },
        h(
          'header',
          { class: 'exam-bank-head' },
          h('h4', { text: row.title }),
          h('div', { class: 'inline' }, D.badge(bank().typeLabel(row.type), 'violet'), row.difficulty ? D.badge(row.difficulty, row.difficulty === 'آسان' ? 'green' : row.difficulty === 'دشوار' ? 'red' : 'orange') : null)
        ),
        h('p', { class: 'exam-bank-designer', text: 'طراح: ' + bank().designerName(row) }),
        row.description ? h('p', { class: 'muted small exam-bank-desc', text: snippet(row.description, 140) }) : null,
        chips.length ? h('div', { class: 'chip-row bank-chips' }, chips.map((label) => h('span', { class: 'chip', text: label }))) : null,
        h(
          'div',
          { class: 'exam-bank-metrics' },
          h('span', null, D.icon('exam', 14), U.faNum(row.questionCount) + ' سؤال'),
          h('span', null, D.icon('reports', 14), U.faNum(row.totalScore) + ' نمره'),
          h('span', null, D.icon('clock', 14), U.faNum(row.durationMinutes) + ' دقیقه'),
          h('span', null, D.icon('calendar', 14), row.publishedAt ? U.formatDate(row.publishedAt) : '—')
        ),
        actions
      );
    }

    async function receive(row) {
      try {
        const result = await client().post(wsPath('/shared-exams/' + row.id + '/import'));
        D.toast(
          result.alreadyImported
            ? 'این آزمون قبلاً دریافت شده و در فهرست آزمون‌های شماست.'
            : 'آزمون دریافت شد و به‌صورت پیش‌نویس در آزمون‌های شما قرار گرفت.',
          'success'
        );
        page = 1;
        loadBank(host);
      } catch (error) {
        D.toast(error.message, 'error');
      }
    }

    async function openDetail(id) {
      let detail;
      try {
        detail = await client().get('/shared-exams/' + id + bank().buildQuery({ workspaceId: workspaceId() }));
      } catch (error) {
        D.toast(error.message, 'error');
        return;
      }
      const keys = new Map((detail.keys || []).map((row) => [row.id, row]));
      const footer = [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })];
      if (!detail.mine) {
        footer.push(
          D.button(detail.imported ? 'دریافت مجدد (کپی موجود است)' : 'دریافت آزمون', {
            icon: 'copy',
            onclick: () => {
              m.close();
              receive(detail);
            }
          })
        );
      }
      const m = D.modal({
        title: detail.title,
        subtitle: 'طراح: ' + bank().designerName(detail) + ' — ' + U.faNum(detail.questionCount) + ' سؤال، مجموع بارم ' + U.faNum(detail.totalScore),
        wide: true,
        footer: footer
      });
      D.append(m.body, [
        h(
          'div',
          { class: 'chip-row bank-chips' },
          bank().metaChips(detail).map((label) => h('span', { class: 'chip', text: label }))
        ),
        detail.description ? h('p', { class: 'muted', text: detail.description }) : null,
        h('p', { class: 'muted small', text: 'مدت آزمون: ' + U.faNum(detail.durationMinutes) + ' دقیقه — ' + bank().typeLabel(detail.type) + (detail.publishedAt ? ' — انتشار در بانک: ' + U.formatDate(detail.publishedAt) : '') }),
        h('hr', { class: 'divider' }),
        h('div', { class: 'list' }, (detail.exam.questions || []).map((question, index) => questionBlock(question, keys.get(question.id), index)))
      ]);
    }

    async function loadBank(target) {
      target.textContent = '';
      target.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری بانک آزمون…' }));
      let result;
      try {
        result = await client().get(
          '/shared-exams' + bank().buildQuery(Object.assign({}, filters, { page: page, pageSize: PAGE_SIZE, workspaceId: workspaceId() }))
        );
      } catch (error) {
        target.textContent = '';
        target.appendChild(ctx().errorBox(error.message));
        return;
      }
      options = result.options || options;
      drawFilters();
      target.textContent = '';
      if (!result.items.length) {
        target.appendChild(D.emptyState('آزمونی با این فیلترها پیدا نشد.', 'فیلترها را پاک کنید یا آزمون خود را در بانک منتشر کنید.'));
        return;
      }
      const grid = h('div', { class: 'exam-bank-grid' });
      result.items.forEach((row) => grid.appendChild(card(row)));
      target.appendChild(grid);
      if (result.totalPages > 1) {
        target.appendChild(
          D.pager({
            page: result.page,
            totalPages: result.totalPages,
            onChange: (next) => {
              page = next;
              loadBank(target);
            }
          })
        );
      }
    }

    async function loadMine() {
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری انتشارهای شما…' }));
      let result;
      try {
        result = await client().get(wsPath('/shared-exams'));
      } catch (error) {
        host.textContent = '';
        host.appendChild(ctx().errorBox(error.message));
        return;
      }
      host.textContent = '';
      if (!result.published.length) {
        host.appendChild(D.emptyState('هنوز آزمونی در بانک منتشر نکرده‌اید.', 'از فهرست آزمون‌ها، آزمون مورد نظر را در بانک همکاران منتشر کنید.'));
        return;
      }
      const grid = h('div', { class: 'exam-bank-grid' });
      result.published.forEach((row) => {
        grid.appendChild(
          h(
            'article',
            { class: 'exam-bank-card' },
            h(
              'header',
              { class: 'exam-bank-head' },
              h('h4', { text: row.title }),
              D.badge(bank().statusLabel(row.status), bank().statusTone(row.status))
            ),
            h('p', { class: 'exam-bank-designer', text: 'طراح: ' + bank().designerName(row) }),
            bank().metaChips(row).length
              ? h('div', { class: 'chip-row bank-chips' }, bank().metaChips(row).map((label) => h('span', { class: 'chip', text: label })))
              : null,
            h(
              'div',
              { class: 'exam-bank-metrics' },
              h('span', null, D.icon('exam', 14), U.faNum(row.questionCount) + ' سؤال'),
              h('span', null, D.icon('reports', 14), U.faNum(row.totalScore) + ' نمره'),
              h('span', null, D.icon('copy', 14), U.faNum(row.importCount) + ' دریافت')
            ),
            h(
              'div',
              { class: 'card-actions' },
              D.button('پیش‌نمایش', { variant: 'secondary', small: true, icon: 'eye', onclick: () => openDetail(row.id) }),
              row.status === 'published'
                ? D.button('لغو انتشار', {
                    variant: 'ghost',
                    small: true,
                    onclick: () =>
                      ctx().withBusy(null, async () => {
                        try {
                          await client().post('/shared-exams/' + row.id + '/withdraw');
                          D.toast('انتشار آزمون در بانک لغو شد. نسخه‌های دریافت‌شده دست‌نخورده می‌مانند.', 'success');
                          show('mine');
                        } catch (error) {
                          D.toast(error.message, 'error');
                        }
                      })()
                  })
                : null,
              D.button('حذف از بانک', {
                variant: 'ghost',
                small: true,
                onclick: async () => {
                  const ok = await D.confirmDialog({
                    title: 'حذف از بانک آزمون',
                    message: 'این آزمون از بانک همکاران حذف شود؟ نسخه‌هایی که معلمان دریافت کرده‌اند و سوابق دانش‌آموزان دست‌نخورده می‌مانند.',
                    danger: true,
                    confirmText: 'حذف از بانک'
                  });
                  if (!ok) return;
                  ctx().withBusy(null, async () => {
                    try {
                      await client().del('/shared-exams/' + row.id);
                      D.toast('آزمون از بانک حذف شد.', 'success');
                      show('mine');
                    } catch (error) {
                      D.toast(error.message, 'error');
                    }
                  })();
                }
              })
            )
          )
        );
      });
      host.appendChild(grid);
    }

    async function loadImports() {
      host.textContent = '';
      host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری آزمون‌های دریافتی…' }));
      let result;
      try {
        result = await client().get(wsPath('/shared-exams'));
      } catch (error) {
        host.textContent = '';
        host.appendChild(ctx().errorBox(error.message));
        return;
      }
      host.textContent = '';
      if (!result.imports.length) {
        host.appendChild(D.emptyState('هنوز آزمونی دریافت نکرده‌اید.', 'از بانک آزمون همکاران، آزمون مناسب را دریافت کنید.'));
        return;
      }
      host.appendChild(
        D.dataTable({
          columns: [
            { title: 'آزمون', render: (row) => row.examTitle },
            { title: 'منبع', render: (row) => (row.sourceTitle ? row.sourceTitle + (row.sourceStatus === 'removed' ? ' (حذف‌شده از بانک)' : row.sourceStatus === 'withdrawn' ? ' (لغو انتشار)' : '') : '—') },
            { title: 'طراح', render: (row) => row.designerName || '—' },
            { title: 'سؤال', render: (row) => U.faNum(row.questionCount) },
            { title: 'بارم', render: (row) => U.faNum(row.totalScore) },
            { title: 'وضعیت آزمون', render: (row) => D.badge(examStatusLabel(row.examStatus), examStatusTone(row.examStatus)) },
            { title: 'تاریخ دریافت', render: (row) => U.formatDate(row.importedAt) }
          ],
          rows: result.imports
        })
      );
    }

    async function show(tab) {
      activeTab = tab;
      page = 1;
      drawTabs();
      content.textContent = '';
      if (tab === 'bank') {
        drawFilters();
        content.appendChild(filterHost);
        content.appendChild(host);
        await loadBank(host);
        return;
      }
      content.appendChild(host);
      if (tab === 'mine') await loadMine();
      else await loadImports();
    }

    ctx().setView(body, [
      ctx().pageHead('بانک آزمون همکاران', 'آزمون‌های منتشرشده معلمان Xdars؛ پیش‌نمایش بگیرید و نسخه مستقل خودتان را دریافت کنید.', [
        D.button('انتشار آزمون من', { icon: 'upload', onclick: () => openPublishPicker(() => show('mine')) })
      ]),
      tabsEl,
      content
    ]);
    drawTabs();
    show('bank');
  }

  CM.sharedExamBank = { render: render, openPublish: openPublish };
})(typeof window !== 'undefined' ? window : globalThis);
