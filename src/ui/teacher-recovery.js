/*
 * The public teacher password-recovery page (`/reset?token=…`).
 *
 * A teacher who lost their password receives a one-time recovery code from the
 * platform administrator and spends it here to choose a new password. The page
 * is anonymous — it starts no session and calls only the public reset route,
 * which validates the token hash server-side. Nothing about the token is kept
 * in page state once the request is sent.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const h = D.h;

  /**
   * The recovery token of a `/reset` route, `''` when the route has none, or
   * `null` when this is a different route (so app.js can boot normally).
   */
  function tokenFromLocation(win) {
    const w = win || root;
    const path = String((w.location && w.location.pathname) || '/').replace(/\/+$/, '') || '/';
    if (path !== '/reset') return null;
    try {
      return new URLSearchParams((w.location && w.location.search) || '').get('token') || '';
    } catch (error) {
      return '';
    }
  }

  function shell(content) {
    return CM.authScreen.shell({
      brand: { eyebrow: 'پنل معلم', title: 'ایکس درس' },
      content: content
    });
  }

  function goToLogin() {
    root.location.assign('/');
  }

  function notice(tone, icon, text) {
    return h('div', { class: 'notice notice-' + tone }, D.icon(icon, 16), h('span', { text: text }));
  }

  /** The page when the link carries no usable code at all. */
  function invalid() {
    return shell([
      CM.authScreen.head('پیوند بازیابی معتبر نیست', 'کد بازیابی نادرست، منقضی یا قبلاً استفاده شده است.', 'پنل معلم'),
      notice('warn', 'warning', 'برای دریافت کد تازه با مدیر سامانه تماس بگیرید.'),
      h('div', { class: 'auth-actions' }, D.button('بازگشت به صفحه ورود', { variant: 'primary', onclick: goToLogin }))
    ]);
  }

  function render(token) {
    const host = root.document.getElementById('app');
    const A = CM.authScreen;
    const client = CM.api.createClient();

    function paint(children) {
      host.textContent = '';
      host.appendChild(shell(children));
    }

    if (!token) {
      paint(invalid());
      return;
    }

    const errorHost = A.errorSlot();
    const code = D.input({ value: token, dir: 'ltr', spellcheck: 'false', autocomplete: 'off', class: 'input recovery-code', placeholder: 'کد بازیابی' });
    const password = D.input({ type: 'password', dir: 'ltr', autocomplete: 'new-password', placeholder: 'حداقل ۸ نویسه' });
    const confirm = D.input({ type: 'password', dir: 'ltr', autocomplete: 'new-password', placeholder: 'تکرار گذرواژه جدید' });
    const submit = A.submitButton('ثبت گذرواژه تازه');
    let busy = false;

    function success() {
      paint([
        A.head('گذرواژه تغییر کرد', 'اکنون با گذرواژهٔ تازه وارد شوید.', 'پنل معلم'),
        notice('ok', 'check', 'گذرواژهٔ حساب شما به‌روزرسانی شد و همهٔ نشست‌های قبلی بسته شدند.'),
        h('div', { class: 'auth-actions' }, D.button('ورود به پنل', { variant: 'primary', onclick: goToLogin }))
      ]);
    }

    const form = h(
      'form',
      {
        class: 'auth-form',
        onsubmit: async (event) => {
          event.preventDefault();
          if (busy) return;
          errorHost.clear();
          const codeValue = code.value.trim();
          // The API re-validates all of this; these checks only keep an
          // obviously incomplete form from being sent.
          if (!codeValue) return errorHost.show('کد بازیابی را وارد کنید.');
          if (password.value.length < 8) return errorHost.show('گذرواژه جدید باید حداقل ۸ نویسه باشد.');
          if (password.value !== confirm.value) return errorHost.show('تکرار گذرواژه با گذرواژهٔ جدید یکسان نیست.');
          busy = true;
          D.setBusy(submit, true);
          try {
            await client.post('/auth/teacher/recovery/reset', { token: codeValue, newPassword: password.value });
            success();
          } catch (error) {
            errorHost.show((error && error.message) || 'ثبت گذرواژه انجام نشد. دوباره تلاش کنید.');
          } finally {
            busy = false;
            D.setBusy(submit, false);
          }
        }
      },
      A.field('کد بازیابی', code, { icon: 'lock', hint: 'همان کدی که مدیر سامانه به شما داده است.' }),
      A.field('گذرواژه جدید', A.passwordReveal(password), { icon: 'lock', hint: 'حداقل ۸ نویسه؛ با گذرواژهٔ قبلی متفاوت باشد.' }),
      A.field('تکرار گذرواژه جدید', A.passwordReveal(confirm), { icon: 'lock' }),
      errorHost,
      submit
    );

    paint([
      A.head('بازیابی گذرواژه', 'کد بازیابی را وارد کنید و گذرواژهٔ تازه بسازید.', 'پنل معلم'),
      form,
      h('div', { class: 'auth-form-foot' },
        h('button', { type: 'button', class: 'auth-link', onclick: goToLogin }, 'بازگشت به صفحه ورود'))
    ]);
  }

  CM.teacherRecovery = { tokenFromLocation: tokenFromLocation, render: render };
})(typeof window !== 'undefined' ? window : globalThis);
