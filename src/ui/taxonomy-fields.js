/*
 * Reusable taxonomy controls (grade → subject → chapter → topic).
 *
 * One component feeds the question form, the bank filters and the exam question
 * picker, in the server workspace and in the offline workspace. The catalog is
 * the shared taxonomy (loaded once per session from the API, or the built-in
 * standard catalog offline), so dependent lists and duplicate detection behave
 * identically everywhere.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const T = CM.taxonomy;
  const h = D.h;

  let counter = 0;
  const cache = { catalog: null, promise: null };

  /** Loads (and caches) the server catalog. Offline callers skip this. */
  function load(client, force) {
    if (!client) return Promise.resolve(T.catalog());
    if (cache.catalog && !force) return Promise.resolve(cache.catalog);
    if (cache.promise && !force) return cache.promise;
    cache.promise = client
      .get('/taxonomy')
      .then((catalog) => {
        cache.catalog = catalog;
        cache.promise = null;
        return catalog;
      })
      .catch((error) => {
        cache.promise = null;
        throw error;
      });
    return cache.promise;
  }

  function invalidate() {
    cache.catalog = null;
    cache.promise = null;
  }

  function activeNames(rows, positionKey) {
    return (rows || [])
      .filter((row) => row && row.active !== false)
      .slice()
      .sort((a, b) => Number(a[positionKey || 'position'] || 0) - Number(b[positionKey || 'position'] || 0))
      .map((row) => row.name);
  }

  function gradeNames(catalog) {
    return activeNames(catalog && catalog.grades, 'position');
  }

  function subjectNames(catalog, grade) {
    const list = catalog && catalog.subjects ? catalog.subjects : [];
    const allowed = new Set(
      ((catalog && catalog.gradeSubjects) || []).filter((row) => row.grade === grade).map((row) => row.subject)
    );
    return list
      .filter((row) => row && row.active !== false && (!grade || allowed.has(row.name)))
      .slice()
      .sort((a, b) => Number(a.position || 0) - Number(b.position || 0))
      .map((row) => row.name);
  }

  function chapterNames(catalog, subject, grade) {
    const rows = ((catalog && catalog.chapters) || []).filter(
      (row) =>
        row &&
        row.active !== false &&
        row.subject === subject &&
        (row.grade == null || row.grade === grade || !grade)
    );
    return rows
      .slice()
      .sort((a, b) => Number(a.position || 0) - Number(b.position || 0))
      .map((row) => row.name)
      .filter((name, index, list) => list.indexOf(name) === index);
  }

  function topicNames(catalog, subject) {
    return ((catalog && catalog.topics) || [])
      .filter((row) => row && row.active !== false && (!subject || !row.subject || row.subject === subject))
      .map((row) => row.name)
      .filter((name, index, list) => list.indexOf(name) === index);
  }

  function fillSelect(select, names, value, placeholder, disabledPlaceholder) {
    select.textContent = '';
    const first = document.createElement('option');
    first.value = '';
    first.textContent = disabledPlaceholder || placeholder || '— همه —';
    select.appendChild(first);
    names.forEach((name) => {
      const option = document.createElement('option');
      option.value = name;
      option.textContent = name;
      if (name === value) option.selected = true;
      select.appendChild(option);
    });
    // A legacy value that is no longer in the catalog stays visible (and stays
    // selected) so editing an old question never silently drops it.
    if (value && names.indexOf(value) < 0) {
      const legacy = document.createElement('option');
      legacy.value = value;
      legacy.textContent = value + ' (قدیمی)';
      legacy.selected = true;
      select.appendChild(legacy);
    }
  }

  /**
   * Builds the four dependent controls.
   *
   * options.values          initial { grade, subject, chapter, topic }
   * options.catalog         a loaded catalog (offline: CM.taxonomy.catalog())
   * options.client          API client, used to register a new topic
   * options.onAddTopic      async (name, subject) => canonical name (offline)
   * options.onChange        (values) => void
   * options.requireGradeSubject  marks grade/subject as required
   * options.compact         renders without the outer form grid
   */
  function create(options) {
    const opts = options || {};
    const values = Object.assign({ grade: '', subject: '', chapter: '', topic: '' }, opts.values || {});
    let catalog = opts.catalog || T.catalog();
    const uid = 'tax' + (counter += 1);
    const gradeSelect = D.select([], '', { 'aria-label': 'پایه تحصیلی' });
    const subjectSelect = D.select([], '', { 'aria-label': 'درس' });
    const chapterSelect = D.select([], '', { 'aria-label': 'فصل' });
    const topicInput = D.input({ placeholder: 'جست‌وجو یا افزودن مبحث…', list: uid + '-topics', 'aria-label': 'مبحث' });
    topicInput.setAttribute('autocomplete', 'off');
    const topicList = h('datalist', { id: uid + '-topics' });
    const addTopicBtn = D.button('افزودن', { variant: 'ghost', small: true, icon: 'plus', title: 'افزودن مبحث جدید به فهرست' });
    const hint = h('div', { class: 'taxonomy-hint' });
    const topicRow = h('div', { class: 'topic-row' }, topicInput, addTopicBtn);
    const host = h(
      'div',
      { class: opts.compact ? 'taxonomy-fields is-compact' : 'taxonomy-fields' },
      D.field('پایه تحصیلی' + (opts.requireGradeSubject ? ' *' : ''), gradeSelect),
      D.field('درس' + (opts.requireGradeSubject ? ' *' : ''), subjectSelect),
      D.field('فصل', chapterSelect),
      D.field('مبحث', h('div', null, topicRow, hint))
    );

    function emit() {
      if (opts.onChange) opts.onChange(Object.assign({}, values));
    }

    function setHint(text) {
      hint.textContent = text || '';
      hint.style.display = text ? '' : 'none';
    }

    function validSubjects() {
      return subjectNames(catalog, values.grade);
    }

    function validChapters() {
      return values.subject ? chapterNames(catalog, values.subject, values.grade) : [];
    }

    /** Clears only what became invalid; a still-valid choice is kept. */
    function reconcile(changed) {
      if (!values.grade) {
        values.subject = '';
        values.chapter = '';
        values.topic = '';
        return;
      }
      if (values.subject && validSubjects().indexOf(values.subject) < 0) {
        values.subject = '';
        values.chapter = '';
        values.topic = '';
      }
      if (!values.subject) {
        values.chapter = '';
        values.topic = '';
        return;
      }
      if (values.chapter && validChapters().indexOf(values.chapter) < 0) values.chapter = '';
      if (changed === 'subject') values.topic = '';
    }

    function render() {
      const disabled = opts.disabled === true;
      fillSelect(gradeSelect, gradeNames(catalog), values.grade, '— انتخاب پایه —');
      gradeSelect.disabled = disabled;

      const subjects = validSubjects();
      if (!values.grade) {
        fillSelect(subjectSelect, [], '', '— ابتدا پایه را انتخاب کنید —');
        subjectSelect.disabled = true;
      } else if (!subjects.length) {
        fillSelect(subjectSelect, [], '', '— درسی برای این پایه ثبت نشده —');
        subjectSelect.disabled = true;
      } else {
        fillSelect(subjectSelect, subjects, values.subject, '— انتخاب درس —');
        subjectSelect.disabled = disabled;
      }

      if (!values.subject) {
        fillSelect(chapterSelect, [], '', '— ابتدا درس را انتخاب کنید —');
        chapterSelect.disabled = true;
      } else {
        fillSelect(chapterSelect, validChapters(), values.chapter, '— بدون فصل —');
        chapterSelect.disabled = disabled;
      }

      topicInput.disabled = disabled || !values.subject;
      addTopicBtn.disabled = disabled || !values.subject;
      topicList.textContent = '';
      topicNames(catalog, values.subject).forEach((name) => {
        const option = document.createElement('option');
        option.value = name;
        topicList.appendChild(option);
      });
      topicInput.value = values.topic || '';
      topicInput.placeholder = values.subject ? 'جست‌وجو یا افزودن مبحث…' : 'ابتدا درس را انتخاب کنید';

      if (!values.grade) setHint('برای فعال‌شدن درس، ابتدا پایه را انتخاب کنید.');
      else if (!values.subject) setHint('درس‌های این پایه در فهرست بالا آمده‌اند.');
      else setHint('مبحث را جست‌وجو کنید یا با «افزودن» یک مبحث تازه ثبت کنید.');
    }

    gradeSelect.addEventListener('change', () => {
      values.grade = gradeSelect.value;
      reconcile('grade');
      render();
      emit();
    });
    subjectSelect.addEventListener('change', () => {
      values.subject = subjectSelect.value;
      reconcile('subject');
      render();
      emit();
    });
    chapterSelect.addEventListener('change', () => {
      values.chapter = chapterSelect.value;
      render();
      emit();
    });
    topicInput.addEventListener('input', () => {
      values.topic = topicInput.value.trim();
      emit();
    });

    addTopicBtn.addEventListener('click', async () => {
      const name = topicInput.value.trim();
      if (!values.subject) {
        D.toast('ابتدا درس را انتخاب کنید.', 'error');
        return;
      }
      if (!name) {
        D.toast('نام مبحث را وارد کنید.', 'error');
        topicInput.focus();
        return;
      }
      D.setBusy(addTopicBtn, true);
      try {
        let canonical = name;
        if (opts.onAddTopic) {
          canonical = await opts.onAddTopic(name, values.subject);
        } else if (opts.client) {
          const result = await opts.client.post('/taxonomy/topics', { name: name, subject: values.subject });
          canonical = result.topic.name;
          D.toast(result.created ? 'مبحث جدید به فهرست اضافه شد.' : 'این مبحث از قبل وجود داشت و انتخاب شد.', result.created ? 'success' : 'info');
        }
        if (!canonical) throw new Error('ثبت مبحث انجام نشد.');
        values.topic = canonical;
        catalog.topics = catalog.topics || [];
        if (!catalog.topics.some((row) => row.name === canonical && (row.subject || '') === values.subject)) {
          catalog.topics.push({ subject: values.subject, name: canonical, active: true });
        }
        render();
        emit();
      } catch (error) {
        D.toast(error.message || 'ثبت مبحث انجام نشد.', 'error');
      } finally {
        D.setBusy(addTopicBtn, false);
      }
    });

    render();

    return {
      el: host,
      values: () => Object.assign({}, values),
      setValues: (next) => {
        Object.assign(values, next || {});
        render();
      },
      setCatalog: (next) => {
        if (next) catalog = next;
        render();
      },
      setDisabled: (flag) => {
        opts.disabled = flag === true;
        render();
      },
      inputs: { grade: gradeSelect, subject: subjectSelect, chapter: chapterSelect, topic: topicInput },
      refresh: render
    };
  }

  // ------------------------------------------------------------ admin catalog

  /**
   * Platform-admin panel for the global lists. Teachers can only add topics; the
   * standard grades/subjects/chapters are managed here (the API enforces the
   * same rule, so hiding the button is never the only protection).
   */
  function openAdmin(options) {
    const opts = options || {};
    const client = opts.client;
    const changed = opts.onChanged || function () {};
    let catalog = null;
    let chapterSubject = '';

    const m = D.modal({
      title: 'مدیریت دسته‌بندی‌ها',
      subtitle: 'فهرست پایه‌ها، درس‌ها و فصل‌ها را کامل کنید. معلمان فقط می‌توانند مبحث اضافه کنند.',
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })]
    });

    function rowLine(label, active, onToggle, extra) {
      return h(
        'div',
        { class: 'list-item' },
        h('div', { class: 'grow' }, h('b', { text: label }), extra ? h('small', { text: extra }) : null),
        active === false ? D.badge('غیرفعال', 'gray') : D.badge('فعال', 'green'),
        D.button(active === false ? 'فعال‌سازی' : 'غیرفعال‌سازی', { variant: 'ghost', small: true, onclick: onToggle })
      );
    }

    function gradeList() {
      const host = h('div', { class: 'selected-list' });
      catalog.grades.forEach((row) => {
        host.appendChild(
          rowLine(row.name, row.active, async () => {
            try {
              await client.patch('/taxonomy/grades/' + row.id, { active: row.active === false });
              await refresh();
            } catch (error) {
              D.toast(error.message, 'error');
            }
          }, row.level || '')
        );
      });
      return host;
    }

    function subjectList() {
      const host = h('div', { class: 'selected-list' });
      catalog.subjects.forEach((row) => {
        const grades = catalog.gradeSubjects
          .filter((link) => link.subject === row.name)
          .map((link) => link.grade)
          .join('، ');
        host.appendChild(
          rowLine(row.name, row.active, async () => {
            try {
              await client.patch('/taxonomy/subjects/' + row.id, { active: row.active === false });
              await refresh();
            } catch (error) {
              D.toast(error.message, 'error');
            }
          }, grades || 'بدون پایه')
        );
      });
      return host;
    }

    function chapterList() {
      if (!chapterSubject && catalog.subjects.length) chapterSubject = catalog.subjects[0].name;
      const host = h('div', { class: 'selected-list' });
      const chapters = catalog.chapters.filter((row) => row.subject === chapterSubject);
      if (!chapters.length) host.appendChild(h('p', { class: 'muted small', text: 'فصلی برای این درس ثبت نشده است.' }));
      chapters.forEach((row) => {
        host.appendChild(
          rowLine(row.name, row.active, async () => {
            try {
              await client.patch('/taxonomy/chapters/' + row.id, { active: row.active === false });
              await refresh();
            } catch (error) {
              D.toast(error.message, 'error');
            }
          }, row.grade ? 'پایه ' + row.grade : 'همه پایه‌ها')
        );
      });
      return host;
    }

    function buildGradeForm() {
      const name = D.input({ placeholder: 'نام پایه (مثلاً پیش‌دانشگاهی)' });
      const level = D.input({ placeholder: 'مقطع (اختیاری)' });
      return h(
        'div',
        { class: 'picker-setup' },
        h('b', { text: 'افزودن پایه' }),
        h('div', { class: 'form-grid' }, D.field('نام پایه', name), D.field('مقطع', level)),
        D.button('افزودن پایه', {
          small: true,
          icon: 'plus',
          onclick: async (event) => {
            if (!name.value.trim()) {
              D.toast('نام پایه را وارد کنید.', 'error');
              return;
            }
            D.setBusy(event.currentTarget, true);
            try {
              await client.post('/taxonomy/grades', { name: name.value.trim(), level: level.value.trim() || undefined });
              D.toast('پایه اضافه شد.', 'success');
              await refresh();
            } catch (error) {
              D.toast(error.message, 'error');
            } finally {
              D.setBusy(event.currentTarget, false);
            }
          }
        })
      );
    }

    function buildSubjectForm() {
      const name = D.input({ placeholder: 'نام درس' });
      const gradeHost = h('div', { class: 'chip-row' });
      const checks = [];
      catalog.grades.forEach((grade) => {
        const box = h('input', { type: 'checkbox' });
        checks.push({ grade: grade, box: box });
        gradeHost.appendChild(h('label', { class: 'check' }, box, h('span', { text: grade.name })));
      });
      return h(
        'div',
        { class: 'picker-setup' },
        h('b', { text: 'افزودن درس' }),
        D.field('نام درس', name),
        h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'پایه‌هایی که این درس را دارند' }), gradeHost),
        D.button('افزودن درس', {
          small: true,
          icon: 'plus',
          onclick: async (event) => {
            if (!name.value.trim()) {
              D.toast('نام درس را وارد کنید.', 'error');
              return;
            }
            D.setBusy(event.currentTarget, true);
            try {
              await client.post('/taxonomy/subjects', {
                name: name.value.trim(),
                gradeIds: checks.filter((row) => row.box.checked).map((row) => row.grade.id)
              });
              D.toast('درس اضافه شد.', 'success');
              await refresh();
            } catch (error) {
              D.toast(error.message, 'error');
            } finally {
              D.setBusy(event.currentTarget, false);
            }
          }
        })
      );
    }

    function buildChapterForm() {
      const subjectSelect = D.select(
        catalog.subjects.map((row) => ({ value: row.name, label: row.name })),
        chapterSubject
      );
      const gradeSelect = D.select(
        [{ value: '', label: 'همه پایه‌ها' }].concat(catalog.grades.map((row) => ({ value: row.name, label: row.name }))),
        ''
      );
      const name = D.input({ placeholder: 'نام فصل' });
      subjectSelect.addEventListener('change', () => {
        chapterSubject = subjectSelect.value;
        renderAll();
      });
      return h(
        'div',
        { class: 'picker-setup' },
        h('b', { text: 'افزودن فصل' }),
        h('div', { class: 'form-grid' }, D.field('درس', subjectSelect), D.field('پایه (اختیاری)', gradeSelect)),
        D.field('نام فصل', name),
        D.button('افزودن فصل', {
          small: true,
          icon: 'plus',
          onclick: async (event) => {
            if (!name.value.trim()) {
              D.toast('نام فصل را وارد کنید.', 'error');
              return;
            }
            const subject = catalog.subjects.find((row) => row.name === subjectSelect.value);
            const grade = gradeSelect.value ? catalog.grades.find((row) => row.name === gradeSelect.value) : null;
            if (!subject) {
              D.toast('درس را انتخاب کنید.', 'error');
              return;
            }
            D.setBusy(event.currentTarget, true);
            try {
              await client.post('/taxonomy/chapters', {
                subjectId: subject.id,
                gradeId: grade ? grade.id : undefined,
                name: name.value.trim()
              });
              D.toast('فصل اضافه شد.', 'success');
              await refresh();
            } catch (error) {
              D.toast(error.message, 'error');
            } finally {
              D.setBusy(event.currentTarget, false);
            }
          }
        })
      );
    }

    function renderAll() {
      if (!catalog) return;
      m.body.textContent = '';
      m.body.appendChild(
        h(
          'div',
          { class: 'grid-2' },
          h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'پایه‌ها' })), gradeList(), buildGradeForm()),
          h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'درس‌ها' })), subjectList(), buildSubjectForm()),
          h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'فصل‌ها' })), chapterList(), buildChapterForm())
        )
      );
    }

    async function refresh() {
      try {
        catalog = await load(client, true);
        renderAll();
        changed();
      } catch (error) {
        D.toast(error.message || 'بارگذاری فهرست‌ها ممکن نشد.', 'error');
      }
    }

    m.body.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری فهرست‌ها…' }));
    refresh();
  }


  /**
   * The correct-answer picker for a multiple-choice question.
   *
   * The old form asked for a zero-based number, so a teacher who typed «2»
   * meaning the second option actually stored index 2 — the third option. That
   * is the reported «the second option is chosen but the third is marked
   * correct» bug. The teacher now ticks an option labelled from ۱, and the
   * value handed to the payload is the 0-based index storage and grading use.
   */
  function correctPicker(type, optionsBox, initial) {
    const U = CM.util || {};
    const multi = type === 'multi';
    const group = 'correct-option-' + (counter += 1);
    let single = Number.isInteger(Number(initial)) && Number(initial) >= 0 ? Number(initial) : 0;
    const selected = new Set(
      (Array.isArray(initial) ? initial : [])
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value >= 0)
    );
    const host = h('div', { class: 'chip-grid' });

    function lines() {
      return String(optionsBox.value || '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    }

    function paint() {
      host.innerHTML = '';
      const list = lines();
      if (!list.length) {
        host.appendChild(h('p', { class: 'muted small', text: 'ابتدا گزینه‌ها را در کادر بالا بنویسید.' }));
        return;
      }
      list.forEach((option, index) => {
        const input = D.input({ type: multi ? 'checkbox' : 'radio', name: group, value: String(index) });
        input.checked = multi ? selected.has(index) : single === index;
        input.addEventListener('change', () => {
          if (multi) {
            if (input.checked) selected.add(index);
            else selected.delete(index);
          } else {
            single = index;
          }
          paint();
        });
        host.appendChild(
          h(
            'label',
            { class: 'chip' + (input.checked ? ' is-on' : '') },
            input,
            h('span', { text: (U.faNum ? U.faNum(index + 1) : String(index + 1)) + '. ' + option })
          )
        );
      });
    }

    optionsBox.addEventListener('input', paint);
    paint();

    return {
      node: host,
      /** The stored answer: a 0-based index (mcq) or sorted indexes (multi). */
      value: () => (multi ? Array.from(selected).sort((a, b) => a - b) : single)
    };
  }

  CM.taxonomyFields = {
    load,
    invalidate,
    create,
    openAdmin,
    gradeNames,
    subjectNames,
    chapterNames,
    topicNames,
    correctPicker
  };
})(typeof window !== 'undefined' ? window : globalThis);
