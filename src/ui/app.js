/*
 * Bootstraps storage, auth, the server connection and the router.
 *
 * When the API answers, the app opens the secure server workspace (login is
 * required). When it does not, the local demonstration workspace is available
 * explicitly — never as a silent fallback for authentication.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  function startLocal() {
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

  function boot() {
    if (CM.booted) return;
    CM.booted = true;
    // The marketing site is anonymous: it renders on its own route and never
    // boots the authenticated workspace or the local demo.
    if (CM.landing && CM.landing.isSiteRoute(root)) {
      CM.landing.render();
      return;
    }
    // A public creator page is anonymous: it renders from its own public API
    // route and never boots the authenticated workspace or the local demo.
    const publicSlug = CM.publicCreator && CM.publicCreator.slugFromLocation(root);
    if (publicSlug) {
      CM.publicCreator.render(publicSlug);
      return;
    }
    // The teacher recovery page is anonymous too: it renders from its own
    // public reset route and never boots the authenticated workspace. The
    // one-time token was captured from the URL fragment and the fragment was
    // stripped by recovery-token.js before this script ran.
    const recovery = CM.recoveryToken;
    if (CM.teacherRecovery && recovery && recovery.isResetRoute()) {
      CM.teacherRecovery.render(recovery.token());
      return;
    }
    CM.auth = CM.createAuth(root);
    CM.store = CM.createStore(CM.storage.createLocalStorageAdapter(root));
    CM.store.init();
    if (CM.server) CM.server.start({ onDemo: startLocal });
    else startLocal();
  }

  CM.app = { boot: boot, startLocal: startLocal };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(typeof window !== 'undefined' ? window : globalThis);
