/*
 * Bootstraps storage, auth, the server connection and the router.
 *
 * When the API answers, the app opens the secure server workspace (login is
 * required). When it does not, the standalone offline build may open the local
 * demonstration workspace — explicitly, never as a silent fallback for
 * authentication. That local workspace does not exist on a served page: the
 * production build marks its document with `data-runtime="server"`
 * (src/core/runtime.js), so on the deployed site this module has no way to
 * start it, no global that exposes it and no callback that reaches it.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  /** The local demonstration workspace is only part of the standalone build. */
  function localAllowed() {
    return !CM.runtime || CM.runtime.localModeAllowed();
  }

  function startLocal() {
    // Defence in depth: even a direct call from a script or the console must
    // not open the client-only workspace on a served page.
    if (!localAllowed()) {
      throw new Error('حالت نمایشی محلی در این نسخه غیرفعال است؛ برای ادامه وارد حساب خود شوید.');
    }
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
    if (CM.server) {
      // The offline screen offers the local workspace only where it is the
      // whole product; on a served page the callback is null.
      CM.server.start({ onDemo: localAllowed() ? startLocal : null });
      return;
    }
    if (localAllowed()) startLocal();
  }

  CM.app = localAllowed() ? { boot: boot, startLocal: startLocal } : { boot: boot };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(typeof window !== 'undefined' ? window : globalThis);
