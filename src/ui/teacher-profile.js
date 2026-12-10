/*
 * Teacher profile — the mandatory first-login completion screen and the
 * editable profile card in settings.
 *
 * The API is the control: it refuses every workspace route until the profile is
 * complete and re-validates the national code, its uniqueness and the phone.
 * These forms only make the failure readable in Persian before it is sent.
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

  /** Reads the form and returns the payload plus the first field that failed. */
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
        D.field('شماره تماس *', fields.phone, 'شماره موبایل ۱۱ رقمی؛ برای ارتباط مدیر با شما.')
      ),
      D.field('پایه تحصیلی', fields.grade, 'اختیاری؛ پایه‌ای که معمولاً تدریس می‌کنید به‌صورت پیش‌فرض انتخاب می‌شود.')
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
        if (result.field) {
          result.field.setAttribute('aria-invalid', 'true');
          result.field.focus();
        }
        return;
      }
      try {
        const saved = await clientInstance.patch('/auth/me/profile', result.payload);
        if (saved && saved.user && CM.server && CM.server.state.session) CM.server.state.session.user = saved.user;
        if (saved && saved.profile && CM.server && CM.server.state.session) CM.server.state.session.profile = saved.profile;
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
      h('div', { class: 'card-head' }, h('h3', { text: 'پروفایل من' }), D.badge(profile.complete ? 'کامل' : 'ناقص', profile.complete ? 'green' : 'orange')),
      h('p', {
        class: 'muted small',
        text: 'نام، نام خانوادگی، کد ملی و شماره تماس شما؛ پایه تحصیلی برای انتخاب پیش‌فرض صفحات استفاده می‌شود.'
      }),
      h('div', { class: 'auth-profile-fields' }, fieldsMarkup(fields)),
      errorHost,
      h('div', { class: 'btn-row' }, button)
    ]);
  }

  CM.teacherProfile = {
    renderGate: renderGate,
    renderCard: renderCard
  };
})(typeof window !== 'undefined' ? window : globalThis);
