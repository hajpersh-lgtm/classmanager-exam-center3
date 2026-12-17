/*
 * Presentation-only building blocks for the sign-in screen.
 *
 * Nothing in this module talks to the API, keeps a session or decides who may
 * sign in: server.js owns every request, error message and the enterSession
 * hand-off. These helpers only assemble the light two-column stage — the
 * introduction column and the form column — the labelled fields, the password
 * reveal control, the role choice and the submit button, so both sign-in paths
 * share one visual language.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const h = D.h;

  /**
   * One line of the decorative answer sheet: four bubbles, one marked. It is
   * pure decoration (`aria-hidden` on its container) drawn from spans, so the
   * sign-in screen ships no image beyond the real Xdars logo.
   */
  function motifRow(marked) {
    const dots = [];
    for (let i = 0; i < 4; i += 1) {
      dots.push(h('span', { class: 'auth-motif-dot' + (i === marked ? ' is-on' : '') }));
    }
    return h('span', { class: 'auth-motif-row' }, dots);
  }

  /**
   * The introduction column: the real logo, the product's name and one line
   * about this screen. The sign-in page is not the place for a feature list,
   * so the copy stays a description of the product, never a pitch.
   */
  function brandPanel(options) {
    const o = options || {};
    return h(
      'aside',
      { class: 'auth-brand-panel' },
      h(
        'div',
        { class: 'auth-brand-inner' },
        h('div', { class: 'auth-brand-logo' }, D.logo('auth-brand-img', 38)),
        h(
          'div',
          { class: 'auth-brand-copy' },
          h('p', { class: 'auth-eyebrow', text: o.eyebrow || 'سامانه آزمون' }),
          h('p', { class: 'auth-brand-title', text: o.title || 'ایکس‌درس' }),
          h('p', { class: 'auth-brand-text', text: o.text || 'ورود معلمان و دانش‌آموزان به فضای آزمون.' })
        ),
        h(
          'span',
          { class: 'auth-motif', 'aria-hidden': 'true' },
          h('span', { class: 'auth-motif-ring auth-motif-ring-a' }),
          h('span', { class: 'auth-motif-ring auth-motif-ring-b' }),
          h('span', { class: 'auth-motif-sheet' }, motifRow(1), motifRow(2), motifRow(0)),
          h('span', { class: 'auth-motif-badge' }, D.icon('check', 18))
        ),
        h(
          'p',
          { class: 'auth-brand-foot' },
          D.icon('lock', 14),
          h('span', { text: o.footNote || 'نشست امن روی سرور' })
        )
      )
    );
  }

  /**
   * The full screen: brand panel beside the form panel, one column on phones.
   * `compact: true` drops the brand panel and sizes one narrow card to its own
   * content — the shape a single short form (the password-recovery page) needs,
   * instead of the wide two-column sign-in stage.
   */
  function shell(options) {
    const o = options || {};
    const compact = o.compact === true;
    const brand = o.brand || {};
    return h(
      'div',
      { class: 'auth-shell' + (compact ? ' auth-shell-compact' : '') },
      h(
        'div',
        { class: 'auth-stage' },
        compact ? null : brandPanel(o.brand),
        h(
          'section',
          { class: 'auth-form-panel' },
          h(
            'div',
            { class: 'auth-form-inner' },
            compact
              ? h(
                  'div',
                  { class: 'auth-compact-brand' },
                  D.logo('auth-compact-logo', 26),
                  h('span', { class: 'auth-compact-name', text: brand.title || 'ایکس‌درس' })
                )
              : null,
            o.content
          )
        )
      )
    );
  }

  /** Connection check: the brand mark and a spinner, never a blank page. */
  function boot(message) {
    return h(
      'div',
      { class: 'auth-boot', role: 'status' },
      h(
        'div',
        { class: 'auth-boot-card' },
        D.logo('auth-boot-logo', 42),
        h('span', { class: 'auth-boot-spinner', 'aria-hidden': 'true' }),
        h('p', { text: message || 'در حال اتصال…' })
      )
    );
  }

  function head(title, subtitle, eyebrow) {
    return h(
      'header',
      { class: 'auth-form-head' },
      h('p', { class: 'auth-form-eyebrow', text: eyebrow || 'Xdars' }),
      h('h1', { class: 'auth-form-title', text: title }),
      subtitle ? h('p', { class: 'auth-form-sub', text: subtitle }) : null
    );
  }

  /**
   * A labelled field with an optional leading icon. The returned element also
   * exposes the error slot's own helpers so a form can mark just the field that
   * failed without touching the markup.
   *
   * `dir` belongs on the box, not only on the control: the icon and the reveal
   * button are placed with logical properties, so a `dir="ltr"` control inside
   * an RTL box would put them on the side the input's padding does not reserve.
   */
  function field(labelText, control, options) {
    const o = options || {};
    const box = h(
      'div',
      { class: 'auth-input' + (o.icon ? ' has-icon' : ''), dir: o.dir || null },
      o.icon ? h('span', { class: 'auth-input-icon', 'aria-hidden': 'true' }, D.icon(o.icon, 17)) : null,
      control
    );
    return h(
      'label',
      { class: 'auth-field' },
      h('span', { class: 'auth-field-label', text: labelText }),
      box,
      o.hint ? h('span', { class: 'auth-field-hint', text: o.hint }) : null
    );
  }

  /**
   * Click-to-reveal control for one password input. The existing press-and-hold
   * helper in dom.js stays untouched for the other forms; this one is a toggle
   * with an explicit pressed state for screen readers.
   */
  function passwordReveal(inputEl) {
    let visible = false;
    const button = h('button', {
      type: 'button',
      class: 'auth-pw-btn',
      'aria-label': 'نمایش رمز عبور',
      'aria-pressed': 'false',
      title: 'نمایش رمز عبور'
    });
    function paint() {
      inputEl.type = visible ? 'text' : 'password';
      button.setAttribute('aria-pressed', visible ? 'true' : 'false');
      button.setAttribute('aria-label', visible ? 'مخفی‌کردن رمز عبور' : 'نمایش رمز عبور');
      button.title = visible ? 'مخفی‌کردن رمز عبور' : 'نمایش رمز عبور';
      button.classList.toggle('is-on', visible);
      button.textContent = '';
      button.appendChild(D.icon(visible ? 'eyeOff' : 'eye', 18));
    }
    button.addEventListener('click', (event) => {
      event.preventDefault();
      visible = !visible;
      paint();
      inputEl.focus();
    });
    paint();
    return h('div', { class: 'auth-pw' }, inputEl, button);
  }

  /** The primary submit control; the spinner comes from the .is-busy class. */
  function submitButton(labelText, options) {
    const button = D.button(labelText, Object.assign({ type: 'submit' }, options || {}));
    button.classList.add('auth-submit');
    return button;
  }

  /**
   * Segmented switch used for the teacher/student role. It re-renders the whole
   * screen, so it is a group of toggle buttons (`aria-pressed`), never an ARIA
   * tablist: tabs would promise a tabpanel and arrow-key navigation that do not
   * exist, and every control here is already a real, tabbable button. The group
   * carries a name, because a bare "group" in a screen reader says nothing
   * about what the two buttons choose between.
   */
  function segmented(items, activeId, onChange, className, label) {
    const wrap = h('div', { class: className || 'auth-seg', role: 'group', 'aria-label': label || null });
    (items || []).forEach((item) => {
      const on = item.id === activeId;
      wrap.appendChild(
        h(
          'button',
          {
            type: 'button',
            class: 'auth-seg-btn' + (on ? ' is-active' : ''),
            'aria-pressed': on ? 'true' : 'false',
            onclick: () => {
              if (!on && onChange) onChange(item.id);
            }
          },
          item.icon ? D.icon(item.icon, 16) : null,
          h('span', { text: item.label })
        )
      );
    });
    return wrap;
  }

  /**
   * A one-line switch between two screens of the same form ("حساب معلم
   * ندارید؟ ثبت‌نام"). It is a real button inside the sentence, so it is
   * reachable by keyboard and announced as an action, while the sentence around
   * it explains what the action leads to — the teacher access request that the
   * platform administrator still has to approve.
   */
  function switchLink(promptText, actionLabel, onClick) {
    return h(
      'p',
      { class: 'auth-switch' },
      h('span', { class: 'auth-switch-prompt', text: promptText }),
      h('button', { type: 'button', class: 'auth-switch-btn', onclick: onClick }, actionLabel)
    );
  }

  /**
   * The screen a teacher sees right after registering. Public registration
   * creates a `pending` account and issues no session, so there is nothing to
   * enter: this confirms the request, names the address it was made with and
   * offers the only useful next step — back to sign-in. It is pure markup and
   * starts no request, so nothing is retried or polled while the person waits.
   */
  function pending(options) {
    const o = options || {};
    const SUPPORT_ID = '@xdars_ir';
    const SUPPORT_URL = 'https://t.me/xdars_ir';
    return shell({
      brand: { eyebrow: 'پنل معلم', title: 'ایکس‌درس' },
      content: [
        head('حساب شما در انتظار تأیید است', 'درخواست شما ثبت شده و منتظر تأیید مدیر است.', 'پنل معلم'),
        h(
          'div',
          { class: 'auth-pending', role: 'status' },
          h('span', { class: 'auth-pending-ico', 'aria-hidden': 'true' }, D.icon('clock', 20)),
          h('p', {
            class: 'auth-pending-msg',
            text: 'درخواست ثبت‌نام شما با موفقیت دریافت شد و در انتظار تأیید مدیر است.'
          }),
          h('p', {
            class: 'auth-pending-msg',
            text: 'در صورت طولانی شدن زمان تأیید، برای پیگیری درخواست خود از طریق تلگرام با پشتیبانی Xdars در ارتباط باشید.'
          }),
          o.email
            ? h(
                'p',
                { class: 'auth-pending-email' },
                h('span', { class: 'auth-pending-label', text: 'ایمیل ثبت‌شده: ' }),
                h('span', { dir: 'ltr', text: o.email })
              )
            : null,
          h(
            'div',
            { class: 'auth-pending-support' },
            h('span', { class: 'auth-pending-support-label', text: 'پشتیبانی تلگرام' }),
            h(
              'a',
              {
                class: 'auth-pending-link',
                href: SUPPORT_URL,
                target: '_blank',
                rel: 'noopener noreferrer',
                dir: 'ltr',
                'aria-label': 'گفت‌وگو با پشتیبانی Xdars در تلگرام'
              },
              SUPPORT_ID
            ),
            h(
              'a',
              { class: 'auth-pending-link auth-pending-link-url', href: SUPPORT_URL, target: '_blank', rel: 'noopener noreferrer', dir: 'ltr' },
              SUPPORT_URL
            )
          ),
          h('p', {
            class: 'auth-pending-hint',
            text: 'پس از تأیید، با همین ایمیل و گذرواژه وارد شوید؛ نیازی به ثبت‌نام دوباره نیست.'
          })
        ),
        h('div', { class: 'auth-actions' }, D.button('بازگشت به صفحه ورود', { variant: 'primary', onclick: o.onBack }))
      ]
    });
  }

  /** Form-level message slot: the server's own text, announced immediately. */
  function errorSlot() {
    // `role="alert"` is already assertive; an extra `aria-live="polite"` here
    // would contradict it and can make the same message announced twice.
    const el = h('div', { class: 'auth-error', role: 'alert' });
    el.show = function (message) {
      el.textContent = '';
      el.appendChild(D.icon('warning', 16));
      el.appendChild(h('span', { text: message }));
      el.classList.add('is-visible');
    };
    el.clear = function () {
      el.textContent = '';
      el.classList.remove('is-visible');
    };
    return el;
  }

  CM.authScreen = {
    shell: shell,
    boot: boot,
    head: head,
    pending: pending,
    field: field,
    passwordReveal: passwordReveal,
    submitButton: submitButton,
    segmented: segmented,
    switchLink: switchLink,
    errorSlot: errorSlot
  };
})(typeof window !== 'undefined' ? window : globalThis);
