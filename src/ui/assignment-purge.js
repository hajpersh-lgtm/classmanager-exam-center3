/*
 * Permanent deletion of a class assignment, shared by every teacher surface.
 *
 * The warning copy lives here, in one place, so the teacher always reads the
 * same text: what disappears (the assignment and every result of this class),
 * what survives (the exam itself, the question bank and the same exam's other
 * assignments) and that the operation cannot be undone.
 *
 * The dialog owns the request: the confirm button is disabled while it runs, so
 * a second click cannot send a second delete, and the dialog stays open on a
 * failure so the teacher can retry or cancel.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const h = D.h;

  const COPY = {
    title: 'هشدار: حذف دائمی آزمون',
    consequence:
      'با تأیید این عملیات، آزمون از فهرست معلم و دانش‌آموزان این کلاس حذف خواهد شد. تمام اطلاعات مرتبط با این تخصیص، از جمله پاسخ‌های ثبت‌شده، برگه‌های آزمون، نمرات، نتایج و سوابق شرکت دانش‌آموزان نیز به‌صورت دائمی حذف می‌شوند.',
    irreversible: 'این عملیات قابل بازگشت نیست.',
    preserved:
      'نسخه اصلی آزمون و سؤال‌های موجود در بانک سؤال و همچنین تخصیص‌های همین آزمون به کلاس‌های دیگر حذف نخواهند شد.',
    question: 'آیا از حذف دائمی این آزمون و تمام نتایج آن اطمینان دارید؟',
    cancel: 'انصراف',
    confirm: 'بله، حذف دائمی آزمون و نتایج',
    busy: 'در حال حذف آزمون و نتایج…',
    success: 'آزمون و تمام نتایج مرتبط با آن با موفقیت حذف شدند.',
    failed: 'حذف آزمون انجام نشد. لطفاً دوباره تلاش کنید.'
  };

  // One purge at a time across the whole app: a second surface cannot start a
  // second delete while the first request is still in flight.
  let running = false;

  /**
   * Shows the warning and, only after the teacher confirms, runs `options.purge`
   * (the real request). Resolves `{ confirmed: true, result }` after a successful
   * delete and `{ confirmed: false }` when the teacher cancels.
   */
  function confirm(options) {
    const opts = options || {};
    return new Promise((resolve) => {
      if (running) {
        resolve({ confirmed: false, busy: true });
        return;
      }
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      const status = h('p', { class: 'sub', role: 'status', text: '' });
      const cancelBtn = D.button(COPY.cancel, { variant: 'ghost' });
      const confirmBtn = D.button(COPY.confirm, { variant: 'danger' });
      const m = D.modal({
        title: COPY.title,
        subtitle: opts.subtitle || '',
        footer: [cancelBtn, confirmBtn]
      });
      D.append(m.body, [
        h('p', { class: 'modal-message', text: COPY.consequence }),
        h('div', { class: 'notice notice-warn', role: 'alert' }, h('span', { text: COPY.irreversible })),
        h('p', { class: 'modal-message', text: COPY.preserved }),
        h('p', { class: 'modal-message', text: COPY.question }),
        status
      ]);

      cancelBtn.addEventListener('click', () => {
        if (running) return;
        m.close();
        finish({ confirmed: false });
      });

      confirmBtn.addEventListener('click', async () => {
        if (running) return;
        running = true;
        D.setBusy(confirmBtn, true);
        D.setBusy(cancelBtn, true);
        status.textContent = COPY.busy;
        try {
          const result = await opts.purge();
          m.close();
          D.toast(COPY.success, 'success');
          finish({ confirmed: true, result });
        } catch (error) {
          // Nothing was deleted: the server rolled the whole operation back, so
          // the teacher may retry or cancel from the same dialog.
          status.textContent = '';
          D.setBusy(confirmBtn, false);
          D.setBusy(cancelBtn, false);
          D.toast((error && error.message) || COPY.failed, 'error');
        } finally {
          running = false;
        }
      });
    });
  }

  CM.assignmentPurge = { COPY: COPY, confirm: confirm };
})(typeof window !== 'undefined' ? window : globalThis);
