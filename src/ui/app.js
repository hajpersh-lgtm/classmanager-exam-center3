/*
 * Bootstraps storage, auth and the router.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  function boot() {
    if (CM.booted) return;
    CM.booted = true;
    CM.auth = CM.createAuth(root);
    CM.store = CM.createStore(CM.storage.createLocalStorageAdapter(root));
    CM.store.init();
    const diagnostics = CM.store.getDiagnostics();
    CM.shell.init();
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
  }

  CM.app = { boot: boot };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(typeof window !== 'undefined' ? window : globalThis);
