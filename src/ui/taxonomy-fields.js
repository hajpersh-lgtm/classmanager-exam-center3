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

  /** The شاخه‌ها a grade splits into (empty for پایه اول تا نهم). */
  function branchNames(catalog, grade) {
    return T.branchesForGrade(grade, catalog || T.catalog());
  }

  /** The official رشته‌ها of one شاخه, or all of them when none is chosen. */
  function fieldNames(catalog, grade, branch) {
    return T.fieldsForGrade(grade, branch, catalog || T.catalog());
  }

  /**
   * Subjects of a grade. A grade with fields (دهم تا دوازدهم) needs its field
   * first: the list is exactly that field's official subjects.
   */
  function subjectNames(catalog, grade, field, branch) {
    const c = catalog || T.catalog();
    if (grade && branchNames(c, grade).length) {
      // With a field: exactly that field's official subjects. Without one
      // (a legacy screen or an old question) the union keeps every subject.
      if (field) {
        const fromField = T.subjectsForField(grade, field, c, branch);
        if (fromField.length) return fromField;
      }
      return T.subjectsForGrade(grade, c);
    }
    const list = c.subjects ? c.subjects : [];
    const allowed = new Set(
      (c.gradeSubjects || []).filter((row) => row.grade === grade).map((row) => row.subject)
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
    const values = Object.assign({ grade: '', branch: '', field: '', subject: '', chapter: '', topic: '' }, opts.values || {});
    let catalog = opts.catalog || T.catalog();
    const uid = 'tax' + (counter += 1);
    const gradeSelect = D.select([], '', { 'aria-label': 'پایه تحصیلی' });
    const branchSelect = D.select([], '', { 'aria-label': 'شاخه تحصیلی' });
    const fieldSelect = D.select([], '', { 'aria-label': 'رشته تحصیلی' });
    const subjectSelect = D.select([], '', { 'aria-label': 'درس' });
    // فصل is free text: a number («۳»), a name, or a legacy value — never
    // limited to a fixed list. The datalist only offers suggestions.
    const chapterInput = D.input({ placeholder: 'شماره یا نام فصل (اختیاری)', 'aria-label': 'فصل' });
    chapterInput.setAttribute('autocomplete', 'off');
    const chapterList = h('datalist', { id: uid + '-chapters' });
    chapterInput.setAttribute('list', uid + '-chapters');
    const topicInput = D.input({ placeholder: 'جست‌وجو یا افزودن مبحث…', list: uid + '-topics', 'aria-label': 'مبحث' });
    topicInput.setAttribute('autocomplete', 'off');
    const topicList = h('datalist', { id: uid + '-topics' });
    const addTopicBtn = D.button('افزودن', { variant: 'ghost', small: true, icon: 'plus', title: 'افزودن مبحث جدید به فهرست' });
    const hint = h('div', { class: 'taxonomy-hint' });
    const topicRow = h('div', { class: 'topic-row' }, topicInput, addTopicBtn);
    const branchField = D.field('شاخه تحصیلی' + (opts.requireGradeSubject ? ' *' : ''), branchSelect);
    const fieldField = D.field('رشته تحصیلی' + (opts.requireGradeSubject ? ' *' : ''), fieldSelect);
    const host = h(
      'div',
      { class: opts.compact ? 'taxonomy-fields is-compact' : 'taxonomy-fields' },
      D.field('پایه تحصیلی' + (opts.requireGradeSubject ? ' *' : ''), gradeSelect),
      branchField,
      fieldField,
      D.field('درس' + (opts.requireGradeSubject ? ' *' : ''), subjectSelect),
      D.field('فصل', h('div', null, chapterInput, chapterList), 'شماره یا نام فصل را می‌توانید آزادانه وارد کنید.'),
      D.field('مبحث', h('div', null, topicRow, topicList, hint))
    );

    function emit() {
      if (opts.onChange) opts.onChange(Object.assign({}, values));
    }

    function setHint(text) {
      hint.textContent = text || '';
      hint.style.display = text ? '' : 'none';
    }

    function gradeHasFields() {
      return !!values.grade && branchNames(catalog, values.grade).length > 0;
    }

    function validSubjects() {
      return subjectNames(catalog, values.grade, values.field, values.branch);
    }

    function validChapters() {
      return values.subject ? chapterNames(catalog, values.subject, values.grade) : [];
    }

    /** Clears only what became invalid; a still-valid choice is kept. */
    function reconcile(changed) {
      if (!values.grade) {
        values.branch = '';
        values.field = '';
        values.subject = '';
        values.chapter = '';
        values.topic = '';
        return;
      }
      const branches = branchNames(catalog, values.grade);
      if (!branches.length) {
        values.branch = '';
        values.field = '';
      } else {
        if (values.branch && branches.indexOf(values.branch) < 0) {
          values.branch = '';
          values.field = '';
        }
        const fields = fieldNames(catalog, values.grade, values.branch);
        if (values.field && fields.indexOf(values.field) < 0) values.field = '';
        // An older question may carry a field-less classification: adopt the
        // field that actually teaches its subject instead of dropping it.
        if (!values.field && values.subject) {
          const inferred = fields.find(
            (name) => T.subjectsForField(values.grade, name, catalog, values.branch).indexOf(values.subject) >= 0
          );
          if (inferred) values.field = inferred;
        }
        if (values.field) {
          values.branch = T.branchOfField(values.field, catalog, values.branch) || values.branch;
        }
        if (!values.field) {
          values.subject = '';
          values.chapter = '';
          values.topic = '';
          return;
        }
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
      if (changed === 'subject' || changed === 'field') values.topic = '';
    }

    function render() {
      const disabled = opts.disabled === true;
      fillSelect(gradeSelect, gradeNames(catalog), values.grade, '— انتخاب پایه —');
      gradeSelect.disabled = disabled;

      const branches = branchNames(catalog, values.grade);
      branchField.style.display = branches.length ? '' : 'none';
      fieldField.style.display = branches.length ? '' : 'none';
      if (branches.length) {
        fillSelect(branchSelect, branches, values.branch, '— انتخاب شاخه —');
        branchSelect.disabled = disabled;
        const fields = fieldNames(catalog, values.grade, values.branch);
        if (!values.branch) {
          fillSelect(fieldSelect, [], '', '— ابتدا شاخه را انتخاب کنید —');
          fieldSelect.disabled = true;
        } else if (!fields.length) {
          fillSelect(fieldSelect, [], '', '— رشته‌ای برای این شاخه ثبت نشده —');
          fieldSelect.disabled = true;
        } else {
          fillSelect(fieldSelect, fields, values.field, '— انتخاب رشته —');
          fieldSelect.disabled = disabled;
        }
      }

      const subjects = validSubjects();
      if (!values.grade) {
        fillSelect(subjectSelect, [], '', '— ابتدا پایه را انتخاب کنید —');
        subjectSelect.disabled = true;
      } else if (branches.length && !values.field) {
        fillSelect(subjectSelect, [], '', '— ابتدا رشته را انتخاب کنید —');
        subjectSelect.disabled = true;
      } else if (!subjects.length) {
        fillSelect(subjectSelect, [], '', '— درسی برای این پایه ثبت نشده —');
        subjectSelect.disabled = true;
      } else {
        fillSelect(subjectSelect, subjects, values.subject, '— انتخاب درس —');
        subjectSelect.disabled = disabled;
      }

      chapterList.textContent = '';
      validChapters().forEach((name) => {
        const option = document.createElement('option');
        option.value = name;
        chapterList.appendChild(option);
      });
      chapterInput.disabled = disabled || !values.subject;
      chapterInput.value = values.chapter || '';
      chapterInput.placeholder = values.subject ? 'شماره یا نام فصل (اختیاری)' : 'ابتدا درس را انتخاب کنید';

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
      else if (branches.length && !values.branch) setHint('پایه‌های دهم تا دوازدهم نخست شاخه و رشته را می‌خواهند.');
      else if (branches.length && !values.field) setHint('رشته تحصیلی را انتخاب کنید تا درس‌های رسمی آن نمایش داده شود.');
      else if (!values.subject) setHint('درس‌های این پایه در فهرست بالا آمده‌اند.');
      else setHint('فصل را آزادانه وارد کنید؛ مبحث را جست‌وجو کنید یا با «افزودن» ثبت کنید.');
    }

    gradeSelect.addEventListener('change', () => {
      values.grade = gradeSelect.value;
      reconcile('grade');
      render();
      emit();
    });
    branchSelect.addEventListener('change', () => {
      values.branch = branchSelect.value;
      reconcile('branch');
      render();
      emit();
    });
    fieldSelect.addEventListener('change', () => {
      values.field = fieldSelect.value;
      reconcile('field');
      render();
      emit();
    });
    subjectSelect.addEventListener('change', () => {
      values.subject = subjectSelect.value;
      reconcile('subject');
      render();
      emit();
    });
    chapterInput.addEventListener('input', () => {
      values.chapter = chapterInput.value.trim();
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
      inputs: {
        grade: gradeSelect,
        branch: branchSelect,
        field: fieldSelect,
        subject: subjectSelect,
        chapter: chapterInput,
        topic: topicInput
      },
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

    /**
     * Deactivation removes the entry from every teacher form, so the API asks
     * for a fresh password and a written reason; activation is a plain change.
     */
    function toggle(path, row) {
      if (row.active === false) {
        return client
          .patch(path, { active: true })
          .then(() => refresh())
          .catch((error) => D.toast(error.message, 'error'));
      }
      const reason = D.textarea({ rows: 3, placeholder: 'دلیل غیرفعال‌سازی (حداقل ۳ نویسه)' });
      const password = D.input({ type: 'password', autocomplete: 'current-password' });
      const errorHost = h('div');
      const problem = (message) =>
        errorHost.appendChild(h('div', { class: 'notice notice-error', role: 'alert' }, h('span', { text: message })));
      const confirm = D.button('غیرفعال‌سازی', {
        variant: 'danger',
        onclick: async () => {
          errorHost.textContent = '';
          const note = String(reason.value || '').trim();
          if (note.length < 3) return problem('دلیل این عملیات را وارد کنید.');
          if (!password.value) return problem('گذرواژه فعلی مدیر کل را وارد کنید.');
          D.setBusy(confirm, true);
          try {
            const grant = await client.post('/admin/reauth', { password: password.value, scope: 'taxonomy' });
            await client.patch(path, { active: false, reason: note }, { headers: { 'x-admin-reauth': grant && grant.token } });
            modal.close();
            await refresh();
          } catch (error) {
            problem((error && error.message) || 'عملیات انجام نشد.');
            D.setBusy(confirm, false);
          }
        }
      });
      const modal = D.modal({
        title: 'غیرفعال‌سازی دسته‌بندی',
        subtitle: 'این مورد از فرم همه معلمان حذف می‌شود.',
        footer: [D.button('انصراف', { variant: 'ghost', onclick: () => modal.close() }), confirm]
      });
      D.append(modal.body, [D.field('دلیل غیرفعال‌سازی *', reason), D.field('گذرواژه فعلی مدیر کل', password), errorHost]);
    }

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
          rowLine(row.name, row.active, () => toggle('/taxonomy/grades/' + row.id, row), row.level || '')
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
          rowLine(row.name, row.active, () => toggle('/taxonomy/subjects/' + row.id, row), grades || 'بدون پایه')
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
          rowLine(row.name, row.active, () => toggle('/taxonomy/chapters/' + row.id, row), row.grade ? 'پایه ' + row.grade : 'همه پایه‌ها')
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

  CM.taxonomyFields = {
    load,
    invalidate,
    create,
    openAdmin,
    gradeNames,
    branchNames,
    fieldNames,
    subjectNames,
    chapterNames,
    topicNames
  };
})(typeof window !== 'undefined' ? window : globalThis);
