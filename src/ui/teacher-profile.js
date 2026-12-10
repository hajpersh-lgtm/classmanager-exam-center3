/*
 * Teacher profile — the mandatory first-login completion screen and the
 * editable profile card in settings.
 *
 * The profile describes what the teacher actually teaches: the kind of
 * activity, several grades, the subjects they teach and the schools they work
 * at. The API is the control: it refuses every workspace route until the
 * profile is complete and re-validates the national code, its uniqueness, the
 * phone and the grade/activity combination. These forms only make the failure
 * readable in Persian before it is sent.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const h = D.h;
  const U = CM.util;

  const GRADES = (CM.schema && CM.schema.GRADES) || [];
  const GRADE_LEVELS = (CM.taxonomy && CM.taxonomy.GRADES) || [];

  /** The activity kinds, with the grade levels each one covers. */
  const ACTIVITIES = [
    { value: 'elementary', label: 'آموزگار ابتدایی', levels: ['ابتدایی'] },
    { value: 'middle', label: 'دبیر متوسطه اول', levels: ['متوسطه اول'] },
    { value: 'high', label: 'دبیر متوسطه دوم', levels: ['متوسطه دوم'] },
    { value: 'multi', label: 'چند مقطع', levels: ['ابتدایی', 'متوسطه اول', 'متوسطه دوم'] }
  ];

  function defaults() {
    return CM.teacherDefaults;
  }

  function client() {
    return CM.server && CM.server.state ? CM.server.state.client : null;
  }

  function levelOf(grade) {
    const row = GRADE_LEVELS.find((item) => item.name === grade);
    return row ? row.level : '';
  }

  function activityOf(value) {
    return ACTIVITIES.find((item) => item.value === value) || null;
  }

  /** Grades the chosen activity kind allows (all of them before a choice). */
  function allowedGrades(activityValue) {
    const activity = activityOf(activityValue);
    const list = activity ? GRADES.filter((grade) => activity.levels.indexOf(levelOf(grade)) >= 0) : GRADES.slice();
    return list.length ? list : GRADES.slice();
  }

  /** A checkbox chip list; returns the node plus a value() reader. */
  function chipList(options, selected, emptyText) {
    const chosen = new Set((selected || []).map((value) => String(value)));
    const grid = h('div', { class: 'chip-grid' });
    options.forEach((option) => {
      const box = D.input({ type: 'checkbox', value: option.value });
      box.checked = chosen.has(option.value);
      const label = h('label', { class: 'chip' + (box.checked ? ' is-on' : '') }, box, h('span', { text: option.label }));
      box.addEventListener('change', () => label.classList.toggle('is-on', !!box.checked));
      grid.appendChild(label);
    });
    if (!options.length) grid.appendChild(h('p', { class: 'muted small', text: 'گزینه‌ای برای این انتخاب نیست.' }));
    return {
      node: grid,
      value: () =>
        Array.prototype.slice
          .call(grid.querySelectorAll('input[type="checkbox"]'))
          .filter((input) => input.checked)
          .map((input) => input.value),
      repaint: (values) => {
        const next = new Set((values || []).map((value) => String(value)));
        grid.querySelectorAll('label.chip').forEach((label) => {
          const input = label.querySelector('input');
          if (!input) return;
          input.checked = next.has(input.value);
          label.classList.toggle('is-on', input.checked);
        });
      }
    };
  }

  /** A free-text list (subjects): chips plus an input that adds a value. */
  function tagList(initial, placeholder, listId) {
    const values = (initial || []).slice();
    const wrap = h('div', { class: 'tag-list' });
    const input = D.input({ placeholder: placeholder || '', list: listId || null });
    const add = D.button('افزودن', {
      variant: 'ghost',
      onclick: () => {
        const value = String(input.value || '').trim();
        if (!value) return;
        if (!values.some((item) => item === value)) values.push(value);
        input.value = '';
        paint();
      }
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        add.click();
      }
    });
    function paint() {
      wrap.innerHTML = '';
      values.forEach((value, index) => {
        wrap.appendChild(
          h(
            'span',
            { class: 'tag' },
            h('span', { text: value }),
            h('button', {
              type: 'button',
              class: 'tag-x',
              'aria-label': 'حذف ' + value,
              text: '×',
              onclick: () => {
                values.splice(index, 1);
                paint();
              }
            })
          )
        );
      });
      if (!values.length) wrap.appendChild(h('span', { class: 'muted small', text: 'موردی انتخاب نشده است.' }));
    }
    paint();
    return {
      node: h('div', {}, wrap, h('div', { class: 'tag-add' }, input, add)),
      value: () => values.slice()
    };
  }

  function initials(profile) {
    const p = profile || {};
    const first = String(p.firstName || '').trim().charAt(0);
    const last = String(p.lastName || '').trim().charAt(0);
    return (first + last) || 'م';
  }

  /**
   * The optional profile picture. The bytes are stored on the server and read
   * back through an authorized endpoint, so there is no public file URL.
   */
  function avatarBlock(profile, onChanged) {
    const preview = h('div', { class: 'profile-avatar' });
    const file = D.input({ type: 'file', accept: 'image/jpeg,image/png,image/webp' });
    file.classList.add('profile-avatar-file');
    const remove = D.button('حذف تصویر', {
      variant: 'ghost',
      onclick: () =>
        CM.serverCtx.withBusy(remove, async () => {
          try {
            await client().del('/auth/me/avatar');
            paint('');
            D.toast('تصویر پروفایل حذف شد.', 'success');
            if (onChanged) onChanged('');
          } catch (error) {
            D.toast((error && error.message) || 'حذف تصویر انجام نشد.', 'error');
          }
        })
    });

    function paint(url) {
      preview.innerHTML = '';
      if (url) {
        const img = h('img', { src: url, alt: 'تصویر پروفایل' });
        img.addEventListener('error', () => {
          preview.innerHTML = '';
          preview.appendChild(h('span', { class: 'profile-avatar-initials', text: initials(profile) }));
        });
        preview.appendChild(img);
      } else {
        preview.appendChild(h('span', { class: 'profile-avatar-initials', text: initials(profile) }));
      }
    }
    paint(profile && profile.avatarUrl ? profile.avatarUrl + '?v=' + Date.now() : '');

    file.addEventListener('change', () => {
      const picked = file.files && file.files[0];
      if (!picked) return;
      if (picked.size > 2 * 1024 * 1024) {
        D.toast('حجم تصویر باید کمتر از ۲ مگابایت باشد.', 'error');
        file.value = '';
        return;
      }
      const reader = new FileReader();
      reader.onload = () =>
        CM.serverCtx.withBusy(file, async () => {
          try {
            const saved = await client().put('/auth/me/avatar', { dataUrl: String(reader.result || '') });
            const url = (saved && saved.avatarUrl) || '';
            if (CM.server && CM.server.state.session && CM.server.state.session.profile) {
              CM.server.state.session.profile.avatarUrl = url;
            }
            paint(url ? url + '?v=' + Date.now() : '');
            D.toast('تصویر پروفایل ذخیره شد.', 'success');
            if (onChanged) onChanged(url);
          } catch (error) {
            D.toast((error && error.message) || 'ذخیره تصویر انجام نشد.', 'error');
          }
        })();
      reader.readAsDataURL(picked);
    });

    return h(
      'div',
      { class: 'avatar-row' },
      preview,
      h(
        'div',
        { class: 'avatar-actions' },
        h('p', { class: 'muted small', text: 'اختیاری؛ JPG، PNG یا WebP تا ۲ مگابایت.' }),
        file,
        remove
      )
    );
  }

  /** Reads the form and returns the payload plus the first field that failed. */
  function readFields(fields) {
    const firstName = String(fields.firstName.value || '').trim();
    const lastName = String(fields.lastName.value || '').trim();
    const nationalCode = defaults().normalizeDigits(fields.nationalCode.value);
    const phone = defaults().normalizePhone(fields.phone.value);
    const activityType = fields.activity.value || '';
    const grades = fields.grades.value();
    const subjects = fields.subjects.value();
    const schools = String(fields.schools.value || '')
      .split('\n')
      .map((row) => row.trim())
      .filter(Boolean);

    if (firstName.length < 2) return { problem: 'نام را کامل وارد کنید.', field: fields.firstName };
    if (lastName.length < 2) return { problem: 'نام خانوادگی را کامل وارد کنید.', field: fields.lastName };
    if (!defaults().isValidNationalCode(nationalCode)) {
      return { problem: 'کد ملی وارد‌شده معتبر نیست؛ ۱۰ رقم با رقم کنترلی درست لازم است.', field: fields.nationalCode };
    }
    if (!defaults().isValidPhone(phone)) {
      return { problem: 'شماره تماس معتبر نیست؛ مانند ۰۹۱۲۳۴۵۶۷۸۹.', field: fields.phone };
    }
    if (activityType && activityType !== 'elementary' && !subjects.length) {
      return { problem: 'برای دبیر متوسطه، دست‌کم یک درس تدریس را وارد کنید.', field: fields.subjects.node };
    }
    if (activityType === 'elementary' && !grades.length) {
      return { problem: 'برای آموزگار ابتدایی، دست‌کم یک پایه را انتخاب کنید.', field: fields.grades.node };
    }
    return {
      payload: {
        firstName,
        lastName,
        nationalCode,
        phone,
        activityType,
        grades,
        subjects,
        schools,
        // The single grade keeps the class/question preselection working.
        grade: grades[0] || ''
      }
    };
  }

  function buildFields(profile) {
    const p = profile || {};
    const activity = D.select(
      [{ value: '', label: 'انتخاب نشده' }].concat(ACTIVITIES.map((item) => ({ value: item.value, label: item.label }))),
      p.activityType || ''
    );
    const grades = chipList(
      allowedGrades(p.activityType || '').map((name) => ({ value: name, label: name })),
      p.grades && p.grades.length ? p.grades : p.grade ? [p.grade] : []
    );
    const subjects = tagList(p.subjects || [], 'مثلاً ریاضی یا کار و فناوری', 'profile-subject-options');
    const schools = D.textarea({ rows: 2, value: (p.schools || []).join('\n') });

    // Changing the activity kind re-filters the grade list, and the chosen
    // grades follow the new levels instead of silently staying invalid.
    activity.addEventListener('change', () => {
      const allowed = allowedGrades(activity.value);
      const grid = grades.node;
      const selected = grades.value().filter((name) => allowed.indexOf(name) >= 0);
      grid.innerHTML = '';
      allowed.forEach((name) => {
        const box = D.input({ type: 'checkbox', value: name });
        box.checked = selected.indexOf(name) >= 0;
        const label = h('label', { class: 'chip' + (box.checked ? ' is-on' : '') }, box, h('span', { text: name }));
        box.addEventListener('change', () => label.classList.toggle('is-on', !!box.checked));
        grid.appendChild(label);
      });
      if (!allowed.length) grid.appendChild(h('p', { class: 'muted small', text: 'گزینه‌ای برای این انتخاب نیست.' }));
    });

    return {
      firstName: D.input({ value: p.firstName || '', placeholder: 'نام', autocomplete: 'given-name' }),
      lastName: D.input({ value: p.lastName || '', placeholder: 'نام خانوادگی', autocomplete: 'family-name' }),
      nationalCode: D.input({
        value: p.nationalCode || '',
        placeholder: 'کد ملی ۱۰ رقمی',
        dir: 'ltr',
        inputmode: 'numeric',
        maxlength: '14',
        autocomplete: 'off',
        spellcheck: 'false'
      }),
      phone: D.input({
        value: p.phone || '',
        placeholder: '۰۹۱۲۳۴۵۶۷۸۹',
        dir: 'ltr',
        inputmode: 'tel',
        maxlength: '16',
        autocomplete: 'tel'
      }),
      activity,
      grades,
      subjects,
      schools
    };
  }

  /** The subject suggestions for the free-text list (standard catalog). */
  function subjectDatalist() {
    const names = (CM.taxonomy && CM.taxonomy.SUBJECTS ? CM.taxonomy.SUBJECTS : []).slice();
    const list = h('datalist', { id: 'profile-subject-options' });
    names.forEach((name) => list.appendChild(h('option', { value: name })));
    return list;
  }

  function fieldsMarkup(fields) {
    return [
      h('div', { class: 'form-grid' }, D.field('نام *', fields.firstName), D.field('نام خانوادگی *', fields.lastName)),
      h(
        'div',
        { class: 'form-grid' },
        D.field('کد ملی *', fields.nationalCode, '۱۰ رقم؛ هویت حساب شما و یکتا در کل سامانه.'),
        D.field('شماره تماس *', fields.phone, 'شماره موبایل ۱۱ رقمی؛ برای ارتباط مدیر با شما.')
      ),
      D.field(
        'نوع فعالیت آموزشی',
        fields.activity,
        'آموزگار ابتدایی چند پایه و چند کلاس دارد؛ دبیر متوسطه چند درس تدریس می‌کند.'
      ),
      D.field('پایه‌های تدریس', fields.grades.node, 'می‌توانید چند پایه را انتخاب کنید.'),
      D.field('درس‌های تدریس', fields.subjects.node, 'هر درس را اضافه کنید؛ درس سفارشی مانند «کار و فناوری» هم مجاز است.'),
      subjectDatalist(),
      D.field('مدرسه یا مدارس محل تدریس', fields.schools, 'هر مدرسه در یک خط؛ آخرین مدرسه در پروفایل عمومی نمایش داده می‌شود.')
    ];
  }

  function submit(clientInstance, fields, errorHost, button, onSaved) {
    return CM.serverCtx.withBusy(button, async () => {
      errorHost.clear();
      [fields.firstName, fields.lastName, fields.nationalCode, fields.phone].forEach((input) =>
        input.removeAttribute('aria-invalid')
      );
      const result = readFields(fields);
      if (result.problem) {
        errorHost.show(result.problem);
        if (result.field && result.field.focus) {
          if (result.field.setAttribute) result.field.setAttribute('aria-invalid', 'true');
          result.field.focus();
        }
        return;
      }
      try {
        const saved = await clientInstance.patch('/auth/me/profile', result.payload);
        if (saved && saved.user && CM.server && CM.server.state.session) CM.server.state.session.user = saved.user;
        if (saved && saved.profile && CM.server && CM.server.state.session) {
          CM.server.state.session.profile = Object.assign({}, CM.server.state.session.profile, saved.profile);
        }
        D.toast('اطلاعات پروفایل ذخیره شد.', 'success');
        if (onSaved) onSaved(saved && saved.profile);
      } catch (error) {
        errorHost.show((error && error.message) || 'ذخیره پروفایل انجام نشد.');
      }
    });
  }

  /**
   * The blocking screen a teacher sees before the panel opens. It replaces the
   * whole page, so no workspace control is reachable until the API accepts the
   * profile.
   */
  function renderGate(me, onDone) {
    const A = CM.authScreen;
    const ctx = CM.serverCtx;
    const profile = (me && me.profile) || {};
    const fields = buildFields(profile);
    const errorHost = A.errorSlot();
    const button = A.submitButton('ذخیره و ورود به پنل');
    const form = h(
      'form',
      { class: 'auth-form', onsubmit: submit(client(), fields, errorHost, button, () => onDone && onDone()) },
      h('div', { class: 'auth-profile-fields' }, fieldsMarkup(fields)),
      errorHost,
      button
    );
    ctx.setView(
      ctx.app(),
      A.shell({
        brand: { eyebrow: 'پنل معلم', title: 'ایکس درس' },
        content: [
          A.head(
            'تکمیل پروفایل معلم',
            'برای ورود به پنل، پیش از هر کار دیگری اطلاعات خود را کامل کنید.',
            'گام اول ورود'
          ),
          h(
            'div',
            { class: 'notice notice-info' },
            h('span', {
              text: 'نام، نام خانوادگی، کد ملی و شماره تماس الزامی است؛ بقیه اطلاعات اختیاری است و بعداً از تنظیمات قابل ویرایش است.'
            })
          ),
          form
        ]
      })
    );
  }

  /** The editable profile card shown in «تنظیمات و پشتیبان». */
  function renderCard(host, me, onSaved) {
    const ctx = CM.serverCtx;
    const profile = (me && me.profile) || {};
    const fields = buildFields(profile);
    const errorHost = CM.authScreen.errorSlot();
    const button = D.button('ذخیره پروفایل', {
      onclick: () =>
        submit(client(), fields, errorHost, button, (saved) => {
          if (onSaved) onSaved(saved);
        })()
    });
    ctx.setView(host, [
      h(
        'div',
        { class: 'card-head' },
        h('h3', { text: 'پروفایل من' }),
        D.badge(profile.complete ? 'کامل' : 'ناقص', profile.complete ? 'green' : 'orange')
      ),
      h('p', {
        class: 'muted small',
        text: 'اطلاعات هویتی، نوع فعالیت، پایه‌ها، درس‌ها و مدرسه‌ها؛ همه پس از ثبت اولیه قابل ویرایش‌اند.'
      }),
      avatarBlock(profile, () => onSaved && onSaved(CM.server.state.session.profile)),
      h('div', { class: 'auth-profile-fields' }, fieldsMarkup(fields)),
      errorHost,
      h('div', { class: 'btn-row' }, button)
    ]);
  }

  CM.teacherProfile = {
    renderGate: renderGate,
    renderCard: renderCard,
    ACTIVITIES: ACTIVITIES
  };
})(typeof window !== 'undefined' ? window : globalThis);
