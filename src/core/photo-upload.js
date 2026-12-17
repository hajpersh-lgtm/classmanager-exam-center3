/*
 * Xdars — student photo upload progress.
 *
 * The interface has to say what is really happening while a photo travels: how
 * much of it the browser has actually sent, whether the bytes are complete but
 * the server has not answered yet, and whether the photo was stored. This module
 * owns that state machine and the wording, so the dialog only paints what it is
 * given and the tests can drive every state without a browser.
 *
 * The percentage is never simulated. It comes from the request body's real byte
 * count (`loaded / total`); when the browser cannot compute the total there is
 * no percentage at all and the state stays "sending".
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const MESSAGES = {
    ready: 'آماده بارگذاری عکس',
    idle: 'آماده بارگذاری عکس',
    uploading: 'در حال بارگذاری عکس',
    sent: 'ارسال فایل کامل شد؛ در حال ثبت عکس...',
    success: 'عکس با موفقیت ثبت شد.',
    error: 'بارگذاری عکس ناموفق بود. دوباره تلاش کنید.',
    cancelled: 'بارگذاری عکس لغو شد.'
  };

  /** Persian digits, matching the rest of the interface. */
  function faNum(value) {
    if (CM.util && typeof CM.util.faNum === 'function') return CM.util.faNum(value);
    return String(value).replace(/[0-9]/g, (digit) => String.fromCharCode(0x06f0 + Number(digit)));
  }

  function formatBytes(bytes) {
    if (CM.studentPhoto && typeof CM.studentPhoto.formatBytes === 'function') {
      return CM.studentPhoto.formatBytes(bytes);
    }
    return faNum(Math.round(Number(bytes) || 0)) + ' بایت';
  }

  /**
   * The real share of the body the browser has handed to the network, or null
   * when the browser does not know the total. A missing total is reported as
   * "unknown", never as an invented number.
   */
  function percentOf(loaded, total) {
    const sent = Number(loaded);
    const size = Number(total);
    if (!isFinite(sent) || !isFinite(size) || size <= 0 || sent < 0) return null;
    return Math.max(0, Math.min(100, Math.round((sent / size) * 100)));
  }

  /**
   * "۲٫۱ از ۵٫۰ مگابایت" — both sides in one unit, chosen from the file, so the
   * pair never mixes kilobytes with megabytes as the upload advances.
   */
  function pairText(sent, total) {
    const unit = total >= 1024 * 1024 ? 1024 * 1024 : total >= 1024 ? 1024 : 1;
    const suffix = unit === 1 ? ' بایت' : unit === 1024 ? ' کیلوبایت' : ' مگابایت';
    const one = (value) => {
      if (unit === 1) return faNum(Math.round(value));
      return faNum((Math.round((value / unit) * 10) / 10).toFixed(1)).replace('.', '٫');
    };
    return one(sent) + ' از ' + one(total) + suffix;
  }

  /**
   * The same ratio applied to the file the teacher chose. The body is the file's
   * base64 plus a small JSON envelope, so the two grow together; naming the file
   * is what the teacher can recognise (۵ مگابایت, not ۶٫۷ مگابایت of envelope).
   */
  function sentBytes(loaded, total, size) {
    const bytes = Number(size) || 0;
    const sent = Number(loaded);
    const whole = Number(total);
    if (!bytes || !isFinite(sent) || !isFinite(whole) || whole <= 0) return null;
    return Math.max(0, Math.min(bytes, Math.round((bytes * sent) / whole)));
  }

  /**
   * Everything the progress strip shows, derived from one state snapshot:
   * the status line, the percentage, the "sent of total" line and the bar width.
   */
  function describe(state) {
    const current = state || {};
    const phase = current.phase || 'idle';
    const percent = current.percent == null ? null : Number(current.percent);
    const view = {
      phase: phase,
      message: MESSAGES[phase] || MESSAGES.idle,
      percentText: '',
      sizeText: '',
      width: 0,
      done: false
    };
    const size = Number(current.size) || 0;

    if (phase === 'ready') {
      view.sizeText = size ? formatBytes(size) : '';
      return view;
    }
    if (phase === 'sent' || phase === 'success') {
      view.width = 100;
      view.done = true;
      view.percentText = faNum(100) + '٪';
      view.sizeText = size ? pairText(size, size) : '';
      return view;
    }
    if (phase === 'uploading') {
      if (percent === null) {
        // No total: the state says "sending" and shows no number at all.
        view.width = 0;
        return view;
      }
      view.width = percent;
      view.percentText = faNum(percent) + '٪';
      const sent = sentBytes(current.loaded, current.total, size);
      if (sent !== null) view.sizeText = pairText(sent, size);
      return view;
    }
    if (phase === 'error' || phase === 'cancelled') {
      // How far it got, so a failure is not a silent reset.
      if (percent !== null) {
        view.width = percent;
        view.percentText = faNum(percent) + '٪';
      }
      return view;
    }
    return view;
  }

  /**
   * Creates one upload at a time.
   *
   * `send(hooks)` performs the request and must resolve only after the server
   * answered; `hooks.onProgress({loaded, total})` is the browser's own upload
   * event and `hooks.onUploadComplete()` fires when the last byte is sent.
   * A second `start()` while one is running returns the same promise, so a
   * repeated click can never open a second upload.
   */
  function create(options) {
    const opts = options || {};
    const send = opts.send;
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : function () {};
    let state = { phase: 'idle', percent: null, loaded: 0, total: 0, size: 0 };
    let inFlight = null;
    let cancelled = false;
    let handle = null;

    function emit() {
      try {
        onChange(state, describe(state));
      } catch (err) {
        /* a paint error never breaks the upload */
      }
    }

    function move(patch) {
      state = Object.assign({}, state, patch);
      emit();
    }

    function busy() {
      return state.phase === 'uploading' || state.phase === 'sent';
    }

    function start(startOptions) {
      if (inFlight) return inFlight;
      const size = Number(startOptions && startOptions.size) || Number(opts.size) || 0;
      cancelled = false;
      move({ phase: 'uploading', percent: 0, loaded: 0, total: 0, size: size });
      inFlight = Promise.resolve()
        .then(() => {
          if (typeof send !== 'function') throw new Error(MESSAGES.error);
          const pending = send({
            onProgress: (event) => {
              const loaded = Number(event && event.loaded) || 0;
              const total = Number(event && event.total) || 0;
              move({ phase: 'uploading', loaded: loaded, total: total, percent: percentOf(loaded, total) });
            },
            onUploadComplete: () => {
              // 100% means the bytes left the browser; the photo is not stored
              // until the promise resolves.
              const total = state.total || state.loaded;
              move({ phase: 'sent', percent: 100, loaded: total, total: total });
            }
          });
          // A sender may expose `abort()` (the XHR client does).
          handle = pending;
          return pending;
        })
        .then(
          (result) => {
            move({ phase: 'success', percent: 100 });
            return result;
          },
          (error) => {
            move({ phase: cancelled || (error && error.code === 'ABORTED') ? 'cancelled' : 'error' });
            throw error;
          }
        )
        .finally(() => {
          handle = null;
          inFlight = null;
        });
      return inFlight;
    }

    function cancel() {
      if (!busy()) return false;
      cancelled = true;
      if (handle && typeof handle.abort === 'function') handle.abort();
      return true;
    }

    return {
      start: start,
      cancel: cancel,
      busy: busy,
      snapshot: () => state,
      describe: () => describe(state)
    };
  }

  CM.photoUpload = {
    MESSAGES: MESSAGES,
    percentOf: percentOf,
    sentBytes: sentBytes,
    describe: describe,
    create: create
  };
})(typeof window !== 'undefined' ? window : globalThis);
