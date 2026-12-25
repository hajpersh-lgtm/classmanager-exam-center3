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
   * The introduction column is the one part of the screen that changes with the
   * chosen role: a teacher sees an exam under construction and the result of a
   * class, a student sees one question being answered. Both are the same
   * drawing, so the two roles feel like one product, not two products.
   */
  const ROLE_COPY = {
    teacher: {
      eyebrow: 'پنل معلم',
      text: 'آزمون بسازید، کلاس را مدیریت کنید و نتیجه هر دانش‌آموز را یک‌جا ببینید.',
      tag: 'ساخت آزمون',
      footNote: 'نشست امن روی سرور'
    },
    student: {
      eyebrow: 'پنل دانش‌آموز',
      text: 'وارد آزمون شوید، با تمرکز پاسخ بدهید و نتیجه خود را همان‌جا ببینید.',
      tag: 'آزمون ریاضی',
      footNote: 'نشست امن روی سرور'
    }
  };

  /** One answer bubble; `is-on` is the chosen answer. */
  function bubble(on) {
    return h('span', { class: 'auth-illus-dot' + (on ? ' is-on' : '') });
  }

  /** Teacher sheet: one question line with its four answer bubbles. */
  function answerRow(marked) {
    const dots = [];
    for (let i = 0; i < 4; i += 1) dots.push(bubble(i === marked));
    return h(
      'span',
      { class: 'auth-illus-row' },
      h('span', { class: 'auth-illus-line' }),
      h('span', { class: 'auth-illus-dots' }, dots)
    );
  }

  /** Student sheet: one answer option, its bubble first in reading order. */
  function optionRow(on, short) {
    return h(
      'span',
      { class: 'auth-illus-opt' + (on ? ' is-on' : '') },
      bubble(on),
      h('span', { class: 'auth-illus-line' + (short ? ' is-short' : '') })
    );
  }

  function illustration(role) {
    const teacher = role !== 'student';
    const copy = ROLE_COPY[teacher ? 'teacher' : 'student'];
    const bars = [];
    for (let i = 0; i < 4; i += 1) bars.push(h('span', { class: 'auth-illus-bar' }));
    return h(
      'div',
      { class: 'auth-illus is-' + (teacher ? 'teacher' : 'student'), 'aria-hidden': 'true' },
      h('span', { class: 'auth-illus-glow' }),
      h('span', { class: 'auth-illus-grid' }),
      h('span', { class: 'auth-illus-orbit auth-illus-orbit-a' }),
      h('span', { class: 'auth-illus-orbit auth-illus-orbit-b' }),
      h(
        'span',
        { class: 'auth-illus-sheet' },
        h(
          'span',
          { class: 'auth-illus-sheet-top' },
          h('span', { class: 'auth-illus-tag' }, D.icon(teacher ? 'builder' : 'exam', 12), h('span', { text: copy.tag })),
          h('span', { class: 'auth-illus-pips' }, h('span'), h('span'), h('span'))
        ),
        teacher
          ? h('span', { class: 'auth-illus-body' }, answerRow(1), answerRow(2), answerRow(0))
          : h(
              'span',
              { class: 'auth-illus-body' },
              h(
                'span',
                { class: 'auth-illus-question' },
                h('span', { class: 'auth-illus-line' }),
                h('span', { class: 'auth-illus-line is-short' })
              ),
              optionRow(true),
              optionRow(false),
              optionRow(false, true)
            ),
        h('span', { class: 'auth-illus-progress' }, h('span', { class: 'auth-illus-progress-fill' }))
      ),
      teacher
        ? h(
            'span',
            { class: 'auth-illus-float is-results' },
            h('span', { class: 'auth-illus-float-head' }, D.icon('chart', 12), h('span', { text: 'نتایج کلاس' })),
            h('span', { class: 'auth-illus-bars' }, bars)
          )
        : h(
            'span',
            { class: 'auth-illus-float is-timer' },
            h('span', { class: 'auth-illus-float-head' }, D.icon('clock', 12), h('span', { text: 'زمان آزمون' })),
            h('span', { class: 'auth-illus-time', text: '۲۳:۵۹' })
          ),
      h('span', { class: 'auth-illus-badge' }, D.icon('check', 18))
    );
  }

  /**
   * The introduction column: the real logo, the product's name and one line
   * about this screen — plus the drawing of the chosen role. The sign-in page
   * is not the place for a feature list, so the copy stays a description of the
   * product, never a pitch.
   */
  function brandPanel(options, role) {
    const o = options || {};
    const copy = ROLE_COPY[role === 'student' ? 'student' : 'teacher'];
    return h(
      'aside',
      { class: 'auth-brand-panel is-' + (role === 'student' ? 'student' : 'teacher') },
      h(
        'div',
        { class: 'auth-brand-inner' },
        h('div', { class: 'auth-brand-logo' }, D.logo('auth-brand-img', 38)),
        h(
          'div',
          { class: 'auth-brand-copy' },
          h('p', { class: 'auth-eyebrow', text: o.eyebrow || copy.eyebrow }),
          h('p', { class: 'auth-brand-title', text: o.title || 'ایکس‌درس' }),
          h('p', { class: 'auth-brand-text', text: o.text || copy.text })
        ),
        illustration(role),
        h(
          'p',
          { class: 'auth-brand-foot' },
          D.icon('lock', 14),
          h('span', { text: o.footNote || copy.footNote })
        )
      )
    );
  }

  /**
   * The full screen: brand panel beside the form panel, one column on phones.
   * `role` drives the introduction column's drawing and copy, so switching the
   * role changes the whole stage, not only the form. `compact: true` drops the
   * brand panel and sizes one narrow card to its own content — the shape a
   * single short form (the password-recovery page) needs, instead of the wide
   * two-column sign-in stage.
   */
  function shell(options) {
    const o = options || {};
    const compact = o.compact === true;
    const role = o.role === 'student' ? 'student' : 'teacher';
    const brand = o.brand || {};
    return h(
      'div',
      { class: 'auth-shell' + (compact ? ' auth-shell-compact' : '') + ' is-' + role },
      h(
        'div',
        { class: 'auth-stage is-' + role },
        compact ? null : brandPanel(o.brand, role),
        h(
          // The form column is the page's main landmark; the brand column is a
          // complementary region. `.auth-form-panel` styles it either way.
          'main',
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
   * One sentence that switches between two screens of the same form ("برای
   * دریافت دسترسی معلم، درخواست خود را ثبت کنید."). It is a real button inside
   * the sentence, so it is reachable by keyboard and announced as an action,
   * while the sentence around it explains what the action leads to — the
   * teacher access request that the platform administrator still has to
   * approve. `note` is the optional line under it saying what happens next.
   */
  function switchLink(promptText, actionLabel, onClick, note) {
    return h(
      'div',
      { class: 'auth-switch' },
      h(
        'p',
        { class: 'auth-switch-line' },
        h('span', { class: 'auth-switch-prompt', text: promptText }),
        h('button', { type: 'button', class: 'auth-switch-btn', onclick: onClick }, h('span', { text: actionLabel }), D.icon('arrowLeft', 14))
      ),
      note ? h('p', { class: 'auth-switch-note', text: note }) : null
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

  /**
   * Form-level message slot: the server's own text, announced immediately.
   * `note` is an optional second line for state the message alone does not name
   * (a teacher account that still waits for approval).
   */
  function errorSlot() {
    // `role="alert"` is already assertive; an extra `aria-live="polite"` here
    // would contradict it and can make the same message announced twice.
    const el = h('div', { class: 'auth-error', role: 'alert' });
    el.show = function (message, note) {
      el.textContent = '';
      el.appendChild(D.icon('warning', 16));
      el.appendChild(
        h(
          'span',
          { class: 'auth-error-body' },
          h('span', { class: 'auth-error-msg', text: message }),
          note ? h('span', { class: 'auth-error-note', text: note }) : null
        )
      );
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
