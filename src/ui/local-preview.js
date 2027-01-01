/*
 * The client-only demonstration workspace ("local offline preview").
 *
 * The same sources produce two very different pages, and this module belongs to
 * only one of them:
 *
 *  - the standalone single-file build (`build.mjs`) inlines every module, so the
 *    offline artifact keeps the local workspace that IS its product;
 *  - the production page (`tools/build-frontend.mjs`) leaves out every module
 *    index.html marks with `data-local-preview`, so the deployed bundle ships no
 *    local-workspace code at all: no starter, no demo control, no wording.
 *
 * This module therefore owns everything about the local workspace, including the
 * single place it can be entered from the server screens (`CM.localDemo`, read
 * by src/ui/server.js): the offline screen, when no server answers. The served
 * sign-in form deliberately offers no demonstration entry. Nothing else in the
 * page knows how to open it.
 *
 * The `data-runtime="server"` flag (src/core/runtime.js) stays as defence in
 * depth for the builds that do carry this module: even there, a direct call
 * refuses to paint the workspace on a page the production build emitted.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const h = D.h;

  /** False only on a page the production build emitted. */
  function available() {
    return !CM.runtime || CM.runtime.localModeAllowed();
  }

  function start() {
    // Defence in depth: even a direct call from a script or the console must
    // not open the client-only workspace on a served page.
    if (!available()) {
      throw new Error('حالت نمایشی محلی در این نسخه غیرفعال است؛ برای ادامه وارد حساب خود شوید.');
    }
    // The standalone page is the whole product, so it owns its data layer: the
    // served page creates the same two singletons from its server session
    // (src/ui/server.js), and this build carries no session to borrow.
    if (!CM.store) CM.store = CM.createStore(CM.storage.createLocalStorageAdapter(root));
    CM.store.init();
    if (!CM.auth) CM.auth = CM.createAuth(root);
    const diagnostics = CM.store.getDiagnostics();
    CM.shell.init();
    // The standalone file has no API: say which capabilities therefore do not
    // exist here, instead of showing server controls that cannot work.
    CM.shell.addNotice(
      'این نسخه آفلاین است و همه داده‌ها فقط در همین مرورگر ذخیره می‌شوند. ورود دانش‌آموز با کد ملی و رمز، دعوت به فضای کاری، تأیید معلم توسط مدیر کل، پنل سوپرادمین و بانک سؤال مشترک فقط با اتصال به سرور در دسترس‌اند.',
      'info'
    );
    if (!diagnostics.available) {
      CM.shell.addNotice('ذخیره‌سازی محلی مرورگر در دسترس نیست. می‌توانید صفحات را ببینید، اما هیچ تغییری ذخیره نمی‌شود.', 'error');
    }
    if (diagnostics.loadError) {
      CM.shell.addNotice(diagnostics.loadError.message, 'error');
    }
    if (diagnostics.notes && diagnostics.notes.length) {
      CM.shell.addNotice(diagnostics.notes.join(' '), 'info');
    }
    CM.diagnostics = diagnostics;
    // Multi-tab safety: when another tab writes the document, adopt its state
    // instead of overwriting it on the next edit — but never while the user is
    // in the middle of an unsaved draft (the shell defers until it is finished).
    root.addEventListener('storage', (event) => {
      if (!event || event.key !== CM.schema.STORAGE_KEY) return;
      CM.shell.handleExternalChange();
    });
  }

  /** Explicit, worded confirmation — the local workspace is never a silent fallback. */
  function confirm() {
    if (!available()) return;
    const modal = D.modal({ title: 'حالت نمایشی محلی', size: 'sm' });
    modal.body.appendChild(
      h('p', {
        text:
          'در حالت نمایشی، داده‌ها فقط در همین مرورگر می‌مانند و هیچ رمز یا نشست واقعی وجود ندارد. برای استفاده چندکاربره و امن، سرور را متصل کنید.'
      })
    );
    modal.footer.appendChild(
      D.button('فهمیدم؛ ورود نمایشی', {
        variant: 'secondary',
        onclick: () => {
          modal.close();
          start();
        }
      })
    );
  }

  /** The offline screen's entry, or null where this build does not allow it. */
  function offlineButton() {
    if (!available()) return null;
    return D.button('ورود به نسخه نمایشی محلی', { variant: 'ghost', onclick: () => confirm() });
  }

  /** The note that replaces the "no server, no work" line when the entry is offered. */
  function offlineNote() {
    if (!available()) return null;
    return h('p', {
      class: 'auth-form-foot',
      text: 'نسخه نمایشی محلی داده‌ها را فقط در همین مرورگر ذخیره می‌کند و احراز هویت واقعی ندارد.'
    });
  }

  // Read by src/ui/server.js: one handle name, no wording and no control of its
  // own. The published bundle carries neither this module nor these renderers.
  CM.localDemo = {
    start: start,
    offlineButton: offlineButton,
    offlineNote: offlineNote
  };
  // The bootstrapper (src/ui/app.js) reads this handle when no server module is
  // part of the build. The published bundle never assigns it.
  CM.app = CM.app || {};
  CM.app.startLocal = start;
})(typeof window !== 'undefined' ? window : globalThis);
