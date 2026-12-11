/*
 * Teacher profile — the mandatory first-login completion screen, the editable
 * professional profile card in settings, and the private avatar.
 *
 * The API is the control: it refuses every workspace route until the identity
 * part is complete, re-validates the national code, its uniqueness and the
 * phone, and validates every professional field again. These forms only make the
 * failure readable in Persian before it is sent. The avatar is stored privately
 * by the server (no public file path); the public creator page has its own
 * route that answers only while the teacher has enabled that page.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const h = D.h;
  const U = CM.util;

  const GRADES = (CM.schema && CM.schema.GRADES) || [];

  function defaults() {
    return CM.teacherDefaults;
  }

  function client() {
    return CM.server && CM.server.state ? CM.server.state.client : null;
  }

  function profileOf(me) {
    return (me && me.profile) || {};
  }

  function setSessionProfile(profile) {
    if (CM.server && CM.server.state && CM.server.state.session) CM.server.state.session.profile = profile;
  }

  // ------------------------------------------------------------- identity

  /** Reads the identity fields and returns the payload plus the first failure. */
  function readFields(fields) {
    const firstName = String(fields.firstName.value || '').trim();
    const lastName = String(fields.lastName.value || '').trim();
    const nationalCode = defaults().normalizeDigits(fields.nationalCode.value);
    const phone = defaults().normalizePhone(fields.phone.value);
    const grade = fields.grade.value || '';

    if (firstName.length < 2) return { problem: 'نام را کامل وارد کنید.', field: fields.firstName };
    if (lastName.length < 2) return { problem: 'نام خانوادگی را کامل وارد کنید.', field: fields.lastName };
    if (!defaults().isValidNationalCode(nationalCode)) {
      return { problem: 'کد ملی وارد‌شده معتبر نیست؛ ۱۰ رقم با رقم کنترلی درست لازم است.', field: fields.nationalCode };
    }
    if (!defaults().isValidPhone(phone)) {
      return { problem: 'شماره تماس معتبر نیست؛ مانند ۰۹۱۲۳۴۵۶۷۸۹.', field: fields.phone };
    }
    return { payload: { firstName, lastName, nationalCode, phone, grade } };
  }

  function buildFields(profile) {
    const p = profile || {};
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
      grade: D.select(
        [{ value: '', label: 'انتخاب نشده' }].concat(GRADES.map((value) => ({ value, label: value }))),
        p.grade || ''
      )
    };
  }

  function fieldsMarkup(fields) {
    return [
      h('div', { class: 'form-grid' }, D.field('نام *', fields.firstName), D.field('نام خانوادگی *', fields.lastName)),
      h(
        'div',
        { class: 'form-grid' },
        D.field('کد ملی *', fields.nationalCode, '۱۰ رقم؛ هویت حساب شما و یکتا در کل سامانه.'),
        D.field('شماره تماس *', fields.phone, 'شماره موبایل ۱۱ رقمی؛ برای ارتباط مدیر با شما. این شماره هرگز عمومی نمی‌شود.')
      ),
      D.field('پایه تحصیلی', fields.grade, 'اختیاری؛ پایه‌ای که معمولاً تدریس می‌کنید به‌صورت پیش‌فرض انتخاب می‌شود.')
    ];
  }

  // --------------------------------------------------------- professional

  /** Chip toggles for the grades the teacher teaches. */
  function gradePicker(selected) {
    const chosen = new Set(Array.isArray(selected) ? selected : []);
    const wrap = h('div', { class: 'chip-row chip-picker' });
    GRADES.forEach((grade) => {
      const button = h(
        'button',
        {
          type: 'button',
          class: 'chip chip-toggle' + (chosen.has(grade) ? ' is-active' : ''),
          'aria-pressed': chosen.has(grade) ? 'true' : 'false',
          onclick: () => {
            const active = !chosen.has(grade);
            if (active) chosen.add(grade);
            else chosen.delete(grade);
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', active ? 'true' : 'false');
          }
        },
        h('span', { text: grade })
      );
      wrap.appendChild(button);
    });
    return { el: wrap, value: () => GRADES.filter((grade) => chosen.has(grade)) };
  }

  /** A free-text list (subjects, specialties) with removable chips. */
  function tagInput(placeholder, selected, maxItems) {
    const items = (Array.isArray(selected) ? selected : []).slice(0, maxItems);
    const host = h('div', { class: 'chip-row' });
    const input = D.input({ placeholder: placeholder, maxlength: '60' });

    function paint() {
      host.textContent = '';
      items.forEach((item, index) => {
        host.appendChild(
          h(
            'span',
            { class: 'chip' },
            h('span', { text: item }),
            D.iconButton('x', 'حذف', () => {
              items.splice(index, 1);
              paint();
            })
          )
        );
      });
    }

    function add() {
      const value = String(input.value || '').trim();
      if (!value) return;
      if (items.indexOf(value) >= 0) {
        input.value = '';
        return;
      }
      if (items.length >= maxItems) {
        D.toast('حداکثر ' + U.faNum(maxItems) + ' مورد قابل افزودن است.', 'error');
        return;
      }
      items.push(value);
      input.value = '';
      paint();
    }

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        add();
      }
    });
    paint();
    return {
      el: h('div', null, host, h('div', { class: 'inline' }, input, D.button('افزودن', { variant: 'secondary', small: true, onclick: add }))),
      value: () => items.slice()
    };
  }

  // ---------------------------------------------------------------- avatar

  /** Centre-crops the chosen image to the square profile copy. */
  function standardizeAvatar(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('خواندن فایل تصویر ممکن نشد.'));
      reader.onload = () => {
        const image = new Image();
        image.onerror = () => reject(new Error('این فایل یک تصویر معتبر نیست.'));
        image.onload = () => {
          if (!CM.studentPhoto.withinPixelLimit(image.naturalWidth, image.naturalHeight)) {
            reject(new Error('ابعاد تصویر بیش از حد مجاز است؛ تصویری با ابعاد کوچک‌تر انتخاب کنید.'));
            return;
          }
          const crop = CM.studentPhoto.squareCrop(
            image.naturalWidth,
            image.naturalHeight,
            CM.studentPhoto.STANDARD_SIZE
          );
          const canvas = document.createElement('canvas');
          canvas.width = crop.outputSize;
          canvas.height = crop.outputSize;
          canvas
            .getContext('2d')
            .drawImage(image, crop.sx, crop.sy, crop.side, crop.side, 0, 0, crop.outputSize, crop.outputSize);
          resolve(canvas.toDataURL('image/jpeg', 0.9));
        };
        image.src = String(reader.result);
      };
      reader.readAsDataURL(file);
    });
  }

  function avatarUrl(version) {
    return CM.api.baseUrl() + '/auth/me/avatar?v=' + encodeURIComponent(String(version || Date.now()));
  }

  function avatarBlock(profile, onChanged) {
    const preview = h('div', { class: 'profile-avatar' });
    let prepared = null;

    function paint(hasAvatar) {
      preview.textContent = '';
      if (hasAvatar) {
        preview.appendChild(h('img', { src: avatarUrl(Date.now()), alt: 'تصویر پروفایل' }));
      } else {
        preview.appendChild(
          h('span', {
            class: 'profile-avatar-fallback',
            text: String(profile.displayName || profile.firstName || 'م').trim().charAt(0) || 'م'
          })
        );
      }
    }

    const file = D.input({ type: 'file', accept: CM.studentPhoto.ACCEPTED_MIME.join(',') });
    file.addEventListener('change', () => {
      const chosen = file.files && file.files[0];
      if (!chosen) return;
      const check = CM.studentPhoto.validateFile(chosen);
      if (!check.ok) {
        prepared = null;
        D.toast(check.message, 'error');
        return;
      }
      standardizeAvatar(chosen)
        .then((dataUrl) => {
          prepared = dataUrl;
          preview.textContent = '';
          preview.appendChild(h('img', { src: dataUrl, alt: 'پیش‌نمایش تصویر پروفایل' }));
        })
        .catch((error) => {
          prepared = null;
          D.toast(error.message, 'error');
        });
    });

    const saveButton = D.button('ذخیره تصویر', {
      variant: 'secondary',
      small: true,
      onclick: () =>
        CM.serverCtx.withBusy(saveButton, async () => {
          if (!prepared) {
            D.toast('ابتدا یک تصویر انتخاب کنید.', 'error');
            return;
          }
          await client().put('/auth/me/avatar', { data: prepared });
          profile.hasAvatar = true;
          prepared = null;
          D.toast('تصویر پروفایل ذخیره شد.', 'success');
          if (onChanged) onChanged();
        })()
    });

    const removeButton = profile.hasAvatar
      ? D.button('حذف تصویر', {
          variant: 'ghost',
          small: true,
          onclick: () =>
            CM.serverCtx.withBusy(removeButton, async () => {
              const ok = await D.confirmDialog({
                title: 'حذف تصویر پروفایل',
                message: 'تصویر پروفایل شما حذف شود؟',
                confirmText: 'حذف تصویر',
                danger: true
              });
              if (!ok) return;
              await client().del('/auth/me/avatar');
              profile.hasAvatar = false;
              paint(false);
              D.toast('تصویر پروفایل حذف شد.', 'success');
              if (onChanged) onChanged();
            })()
        })
      : null;

    paint(profile.hasAvatar === true);

    return h(
      'div',
      { class: 'profile-avatar-row' },
      preview,
      h(
        'div',
        { class: 'profile-avatar-side' },
        D.field('تصویر پروفایل (JPEG، PNG یا WebP تا ۵ مگابایت)', file, 'تصویر در مرکز برش داده و به نسخه مربعی ۵۱۲ پیکسلی تبدیل می‌شود. فایل اصلی ذخیره نمی‌شود و هیچ نشانی عمومی ندارد.'),
        h('div', { class: 'btn-row' }, saveButton, removeButton)
      )
    );
  }

  // ---------------------------------------------------------------- submit

  function submit(clientInstance, fields, errorHost, button, onSaved, extra) {
    return CM.serverCtx.withBusy(button, async () => {
      errorHost.clear();
      [fields.firstName, fields.lastName, fields.nationalCode, fields.phone].forEach((input) =>
        input.removeAttribute('aria-invalid')
      );
      const result = readFields(fields);
      if (result.problem) {
        errorHost.show(result.problem);
        if (result.field) {
          result.field.setAttribute('aria-invalid', 'true');
          result.field.focus();
        }
        return;
      }
      const payload = Object.assign({}, result.payload, extra ? extra() : {});
      try {
        const saved = await clientInstance.patch('/auth/me/profile', payload);
        if (saved && saved.user && CM.server && CM.server.state.session) CM.server.state.session.user = saved.user;
        if (saved && saved.profile) setSessionProfile(saved.profile);
        D.toast('اطلاعات پروفایل ذخیره شد.', 'success');
        if (onSaved) onSaved(saved && saved.profile);
      } catch (error) {
        errorHost.show((error && error.message) || 'ذخیره پروفایل انجام نشد.');
      }
    });
  }

  /**
   * The blocking screen a teacher sees before the panel opens. It asks only for
   * the identity part; the professional fields are edited later in settings.
   */
  function renderGate(me, onDone) {
    const A = CM.authScreen;
    const ctx = CM.serverCtx;
    const profile = profileOf(me);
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
            h('span', { text: 'این اطلاعات به حساب احراز‌هویت‌شده خودتان متصل می‌شود و فقط یک‌بار لازم است.' })
          ),
          form
        ]
      })
    );
  }

  /** The editable profile card shown in «تنظیمات و پشتیبان». */
  function renderCard(host, me, onSaved) {
    const ctx = CM.serverCtx;
    const profile = profileOf(me);
    const fields = buildFields(profile);

    const displayName = D.input({ value: profile.displayName || '', placeholder: 'نامی که در پنل و صفحه عمومی دیده می‌شود', maxlength: '120' });
    const username = D.input({
      value: profile.username || '',
      placeholder: 'teacher-name',
      dir: 'ltr',
      maxlength: '40',
      autocomplete: 'off',
      spellcheck: 'false'
    });
    const province = D.select(
      [{ value: '', label: 'انتخاب نشده' }].concat(CM.creatorProfile.PROVINCES.map((name) => ({ value: name, label: name }))),
      profile.province || ''
    );
    const city = D.input({ value: profile.city || '', placeholder: 'شهر', maxlength: '80' });
    const schoolName = D.input({ value: profile.schoolName || '', placeholder: 'نام مدرسه یا مرکز آموزشی', maxlength: '160' });
    const jobTitle = D.input({ value: profile.jobTitle || '', placeholder: 'مثلاً دبیر ریاضی', maxlength: '120' });
    const gradesPicker = gradePicker(profile.teachingGrades);
    const subjects = tagInput('نام درس را بنویسید و Enter بزنید', profile.teachingSubjects, 20);
    const bio = D.textarea({ rows: 3, maxlength: '600', value: profile.bio || '', placeholder: 'چند جمله درباره خودتان و شیوه تدریس‌تان…' });
    const specialties = tagInput('مثلاً آموزش مفهومی، حل مسئله', profile.specialties, 10);
    const supportEmail = D.input({
      value: profile.supportEmail || '',
      placeholder: 'support@example.com',
      dir: 'ltr',
      maxlength: '160',
      autocomplete: 'off'
    });
    const supportPhone = D.input({
      value: profile.supportPhone || '',
      placeholder: '۰۲۱۱۲۳۴۵۶۷۸ یا ۰۹۱۲۳۴۵۶۷۸۹',
      dir: 'ltr',
      maxlength: '20',
      autocomplete: 'off'
    });
    const contactVisibility = D.select(
      [
        { value: 'private', label: 'خصوصی — فقط خودم می‌بینم' },
        { value: 'public', label: 'عمومی — در صفحه عمومی نمایش داده شود' }
      ],
      profile.contactVisibility === 'public' ? 'public' : 'private'
    );

    const errorHost = CM.authScreen.errorSlot();
    const button = D.button('ذخیره پروفایل', {
      onclick: () =>
        submit(
          client(),
          fields,
          errorHost,
          button,
          (saved) => {
            if (onSaved) onSaved(saved);
          },
          () => ({
            displayName: displayName.value,
            username: CM.creatorProfile.normalizeUsername(username.value),
            province: province.value,
            city: city.value,
            schoolName: schoolName.value,
            jobTitle: jobTitle.value,
            teachingGrades: gradesPicker.value(),
            teachingSubjects: subjects.value(),
            bio: bio.value,
            specialties: specialties.value(),
            supportEmail: supportEmail.value,
            supportPhone: supportPhone.value,
            contactVisibility: contactVisibility.value
          })
        )()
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
        text: 'اطلاعات هویتی برای ورود و ارتباط مدیر است. اطلاعات حرفه‌ای فقط در همین پنل دیده می‌شود و هیچ‌کدام بدون انتخاب صریح شما در صفحه عمومی نمایش داده نمی‌شوند.'
      }),
      avatarBlock(profile, () => {
        if (onSaved) onSaved(profile);
      }),
      h('h4', { class: 'section-title', text: 'اطلاعات هویتی' }),
      h('div', { class: 'auth-profile-fields' }, fieldsMarkup(fields)),
      h('h4', { class: 'section-title', text: 'اطلاعات حرفه‌ای' }),
      h('div', { class: 'form-grid' }, D.field('نام نمایشی', displayName, 'در فهرست‌ها و صفحه عمومی به‌جای نام واقعی نمایش داده می‌شود.'), D.field('نام کاربری', username, 'یکتا، با حروف انگلیسی کوچک؛ برای شناسایی حساب شما.')),
      h('div', { class: 'form-grid' }, D.field('استان', province), D.field('شهر', city)),
      h('div', { class: 'form-grid' }, D.field('مدرسه / مرکز آموزشی', schoolName), D.field('عنوان شغلی', jobTitle)),
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'پایه‌های تدریس‌شده' }), gradesPicker.el, h('span', { class: 'field-hint', text: 'هر تعداد پایه که تدریس می‌کنید را انتخاب کنید.' })),
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'درس‌های تدریس‌شده' }), subjects.el),
      D.field('معرفی کوتاه', bio, 'حداکثر ۶۰۰ نویسه؛ فقط اگر صفحه عمومی را فعال کنید دیده می‌شود.'),
      h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'تخصص‌ها' }), specialties.el),
      h('h4', { class: 'section-title', text: 'راه ارتباطی و پشتیبانی' }),
      h('div', { class: 'form-grid' }, D.field('ایمیل پشتیبانی', supportEmail), D.field('شماره پشتیبانی', supportPhone)),
      D.field('نمایش راه ارتباطی', contactVisibility, 'تا وقتی «خصوصی» باشد، ایمیل و شماره پشتیبانی در صفحه عمومی نمایش داده نمی‌شود.'),
      errorHost,
      h('div', { class: 'btn-row' }, button)
    ]);
  }

  CM.teacherProfile = {
    renderGate: renderGate,
    renderCard: renderCard
  };
})(typeof window !== 'undefined' ? window : globalThis);
