/*
 * Student game player and game list.
 *
 * The player is shared by the student portal and the teacher's preview. It
 * never decides a score: answers are stored on the server and graded there.
 * What it does own is resilience — answers are mirrored into localStorage, a
 * lost connection keeps the attempt playable, and finishing is retried with an
 * idempotency token until the server confirms it.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const G = CM.gameEngine;
  const h = D.h;

  const PROGRESS_PREFIX = 'cmec_game_progress_';
  const FINISH_PREFIX = 'cmec_game_pending_finish_';

  function store() {
    try {
      return root.localStorage || null;
    } catch (error) {
      return null;
    }
  }

  function readJson(key) {
    const s = store();
    if (!s) return null;
    try {
      const raw = s.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }

  function writeJson(key, value) {
    const s = store();
    if (!s) return;
    try {
      if (value == null) s.removeItem(key);
      else s.setItem(key, JSON.stringify(value));
    } catch (error) {
      /* storage may be full or blocked; the server copy still exists */
    }
  }

  function progressKey(attemptId) {
    return PROGRESS_PREFIX + attemptId;
  }

  function finishKey(attemptId) {
    return FINISH_PREFIX + attemptId;
  }

  function randomToken() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    return 'tok_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
  }

  function answered(value) {
    if (value == null) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    if (typeof value === 'boolean' || typeof value === 'number') return true;
    if (typeof value === 'object') return Object.keys(value).some((key) => value[key] != null && value[key] !== '');
    return false;
  }

  function stageStatusLabel(stage) {
    if (stage.kind === 'matching') return 'جفت‌سازی';
    if (stage.kind === 'boolean') return 'درست / نادرست';
    if (stage.kind === 'text') return 'پاسخ واژه';
    return 'چندگزینه‌ای';
  }

  function formatSeconds(total) {
    const safe = Math.max(0, Math.round(Number(total) || 0));
    const minutes = Math.floor(safe / 60);
    const seconds = safe % 60;
    return U.faNum(minutes) + ':' + U.faNum(String(seconds).padStart(2, '0'));
  }

  // ------------------------------------------------------------------ player

  /**
   * Renders a playable attempt into `options.host`.
   * options: { host, attempt, client, readOnly?, onFinished(result), onExit(), onResult(attemptId) }
   */
  function mount(options) {
    const opts = options || {};
    const host = opts.host;
    const attempt = opts.attempt;
    if (attempt && attempt.game && attempt.game.format === 'html5') return mountHtml5(options);
    const client = opts.client;
    const readOnly = opts.readOnly === true;
    const game = attempt.game || { stages: [] };
    const stages = Array.isArray(game.stages) ? game.stages : [];
    const local = readJson(progressKey(attempt.id)) || {};
    const answers = Object.assign({}, attempt.answers || {}, local.answers || {});
    const pending = {};
    let active = 0;
    let finished = false;
    let syncState = 'synced';
    let syncing = false;
    let flushTimer = null;
    let retryTimer = null;
    let remaining = attempt.remainingSeconds;
    let clockTimer = null;

    const timerBadge = h('span', { class: 'badge badge-orange', text: '—' });
    const syncBadge = h('span', { class: 'badge badge-green', text: 'همگام با سرور' });
    const progressFill = h('div', { class: 'game-progress-fill' });
    const progressLabel = h('span', { class: 'muted small', text: '' });
    const chipsHost = h('div', { class: 'chip-row' });
    const stageHost = h('div');
    const noticeHost = h('div');

    function setSync(state) {
      syncState = state;
      syncBadge.className = 'badge ' + (state === 'synced' ? 'badge-green' : state === 'saving' ? 'badge-orange' : 'badge-red');
      syncBadge.textContent =
        state === 'synced' ? 'همگام با سرور' : state === 'saving' ? 'در حال ذخیره…' : 'اتصال قطع است — پیشرفت روی دستگاه ذخیره شد';
    }

    function persistLocal() {
      writeJson(progressKey(attempt.id), { answers: answers, updatedAt: new Date().toISOString() });
    }

    async function flush() {
      if (readOnly || syncing || !client) return;
      const keys = Object.keys(pending);
      if (!keys.length) return;
      const payload = {};
      keys.forEach((key) => {
        payload[key] = answers[key];
      });
      syncing = true;
      setSync('saving');
      try {
        const saved = await client.put('/student/game-attempts/' + attempt.id + '/progress', { answers: payload });
        keys.forEach((key) => {
          delete pending[key];
        });
        if (saved && saved.answers) {
          Object.keys(saved.answers).forEach((key) => {
            answers[key] = saved.answers[key];
          });
        }
        persistLocal();
        setSync(Object.keys(pending).length ? 'saving' : 'synced');
      } catch (error) {
        setSync('offline');
      } finally {
        syncing = false;
      }
    }

    function queueSave(stageId, value) {
      answers[stageId] = value;
      persistLocal();
      if (readOnly) return;
      pending[stageId] = true;
      setSync('saving');
      clearTimeout(flushTimer);
      flushTimer = setTimeout(flush, 400);
    }

    function answeredCount() {
      return stages.filter((stage) => answered(answers[stage.id])).length;
    }

    function drawProgress() {
      const done = answeredCount();
      const ratio = stages.length ? (done / stages.length) * 100 : 0;
      progressFill.style.width = ratio + '%';
      progressLabel.textContent = U.faNum(done) + ' از ' + U.faNum(stages.length) + ' مرحله پاسخ داده شد';
      chipsHost.textContent = '';
      stages.forEach((stage, index) => {
        const isAnswered = answered(answers[stage.id]);
        chipsHost.appendChild(h('button', {
          type: 'button',
          class: 'chip chip-btn' + (index === active ? ' active' : '') + (isAnswered ? ' answered' : ''),
          'aria-label': 'مرحله ' + U.faNum(index + 1),
          'aria-current': index === active ? 'true' : null,
          onclick: () => {
            active = index;
            draw();
          }
        }, h('span', { text: U.faNum(index + 1) })));
      });
    }

    function drawChoice(stage, body) {
      const group = h('div', { class: 'game-options', role: 'radiogroup', 'aria-label': 'گزینه‌های پاسخ' });
      (stage.options || []).forEach((option, index) => {
        const selected = answers[stage.id] === index;
        const button = h('button', {
          type: 'button',
          class: 'game-option' + (selected ? ' selected' : ''),
          role: 'radio',
          'aria-checked': selected ? 'true' : 'false',
          onclick: () => {
            if (readOnly) return;
            queueSave(stage.id, index);
            draw();
          }
        }, h('span', { class: 'game-option-index', text: U.faNum(index + 1) }), h('span', { text: option }));
        group.appendChild(button);
      });
      body.appendChild(group);
    }

    function drawBoolean(stage, body) {
      const group = h('div', { class: 'game-options game-options-bool', role: 'radiogroup', 'aria-label': 'درست یا نادرست' });
      [
        { value: true, label: 'درست', tone: 'green' },
        { value: false, label: 'نادرست', tone: 'red' }
      ].forEach((choice) => {
        const selected = answers[stage.id] === choice.value;
        group.appendChild(h('button', {
          type: 'button',
          class: 'game-option game-option-bool' + (selected ? ' selected tone-' + choice.tone : ''),
          role: 'radio',
          'aria-checked': selected ? 'true' : 'false',
          onclick: () => {
            if (readOnly) return;
            queueSave(stage.id, choice.value);
            draw();
          }
        }, h('span', { text: choice.label })));
      });
      body.appendChild(group);
    }

    function drawMatching(stage, body) {
      const current = answers[stage.id] && typeof answers[stage.id] === 'object' ? answers[stage.id] : {};
      const rights = stage.rights || [];
      (stage.lefts || []).forEach((left) => {
        const select = D.select(
          [{ value: '', label: '— انتخاب کنید —' }].concat(rights.map((right) => ({ value: right.id, label: right.text }))),
          current[left.id] || ''
        );
        select.setAttribute('aria-label', 'جفت ' + left.text);
        select.disabled = readOnly;
        select.addEventListener('change', () => {
          const next = Object.assign({}, answers[stage.id] || {});
          if (select.value) next[left.id] = select.value;
          else delete next[left.id];
          queueSave(stage.id, next);
          drawProgress();
        });
        body.appendChild(h('div', { class: 'game-match-row' }, h('span', { class: 'game-match-left', text: left.text }), select));
      });
    }

    function drawText(stage, body) {
      const input = D.input({ placeholder: 'پاسخ خود را بنویسید…', value: typeof answers[stage.id] === 'string' ? answers[stage.id] : '' });
      input.disabled = readOnly;
      input.setAttribute('aria-label', 'پاسخ واژه');
      input.addEventListener('input', () => queueSave(stage.id, input.value));
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          if (active < stages.length - 1) {
            active += 1;
            draw();
          }
        }
      });
      body.appendChild(input);
    }

    function drawStage() {
      const stage = stages[active];
      if (!stage) return;
      const card = h('div', { class: 'card game-stage-card' });
      card.appendChild(h('div', { class: 'card-head' },
        h('div', null,
          h('h3', { text: 'مرحله ' + U.faNum(active + 1) + ' از ' + U.faNum(stages.length) }),
          h('p', { class: 'muted small', text: stageStatusLabel(stage) })
        ),
        D.badge(U.faNum(stage.points) + ' امتیاز', 'violet')
      ));
      card.appendChild(h('p', { class: 'game-prompt', text: stage.prompt }));
      if (stage.kind === 'choice') drawChoice(stage, card);
      else if (stage.kind === 'boolean') drawBoolean(stage, card);
      else if (stage.kind === 'matching') drawMatching(stage, card);
      else drawText(stage, card);
      return card;
    }

    function draw() {
      stageHost.textContent = '';
      stageHost.appendChild(drawStage());
      stageHost.appendChild(h('div', { class: 'btn-row game-stage-actions' },
        D.button('مرحله قبل', { variant: 'ghost', disabled: active <= 0, onclick: () => { active -= 1; draw(); } }),
        D.button('مرحله بعد', { variant: 'secondary', disabled: active >= stages.length - 1, onclick: () => { active += 1; draw(); } })
      ));
      drawProgress();
    }

    function setNotice(message, tone) {
      noticeHost.textContent = '';
      if (message) noticeHost.appendChild(D.notice(message, tone || 'info'));
    }

    function clearLocal() {
      writeJson(progressKey(attempt.id), null);
      writeJson(finishKey(attempt.id), null);
    }

    async function submitFinal(token, auto) {
      setSync('saving');
      try {
        const result = await client.post('/student/game-attempts/' + attempt.id + '/finish', { token: token });
        clearLocal();
        if (clockTimer) clearInterval(clockTimer);
        if (retryTimer) clearInterval(retryTimer);
        setSync('synced');
        if (opts.onFinished) opts.onFinished(result, auto);
        return true;
      } catch (error) {
        setSync('offline');
        writeJson(finishKey(attempt.id), { token: token, queuedAt: new Date().toISOString() });
        setNotice('ارسال نهایی انجام نشد. پاسخ‌های شما روی دستگاه ذخیره شده است و به‌محض برقراری اتصال خودکار ارسال می‌شود.', 'error');
        if (!retryTimer) retryTimer = setInterval(retryFinish, 8000);
        return false;
      }
    }

    async function retryFinish() {
      const queued = readJson(finishKey(attempt.id));
      if (!queued || !queued.token) {
        if (retryTimer) clearInterval(retryTimer);
        retryTimer = null;
        return;
      }
      await submitFinal(queued.token, true);
    }

    async function finish(auto) {
      if (readOnly || finished) return;
      if (!auto) {
        const unanswered = stages.length - answeredCount();
        const message = unanswered
          ? 'هنوز ' + U.faNum(unanswered) + ' مرحله بی‌پاسخ مانده است. بازی را نهایی می‌کنید؟'
          : 'پاسخ‌های خود را نهایی می‌کنید؟ پس از پایان، امکان ویرایش نیست.';
        if (!root.confirm(message)) return;
      }
      finished = true;
      await flush();
      await submitFinal(randomToken(), auto);
      finished = false;
    }

    function tick() {
      if (remaining == null) {
        timerBadge.textContent = 'بدون محدودیت زمانی';
        timerBadge.className = 'badge badge-gray';
        return;
      }
      const safe = Math.max(0, remaining);
      timerBadge.textContent = 'زمان باقی‌مانده: ' + formatSeconds(safe);
      timerBadge.className = 'badge ' + (safe <= 60 ? 'badge-red' : 'badge-orange');
      if (safe <= 0 && !finished) {
        setNotice('زمان بازی به پایان رسید — پاسخ‌ها در حال ارسال است.', 'info');
        finish(true);
        return;
      }
      remaining -= 1;
    }

    function onOnline() {
      if (Object.keys(pending).length) flush();
      const queued = readJson(finishKey(attempt.id));
      if (queued) retryFinish();
    }

    root.addEventListener('online', onOnline);

    // ------------------------------------------------------------ render

    const timerInfo = h('span', { class: 'muted small', text: attempt.expiresAt ? 'پایان: ' + U.formatDateTime(attempt.expiresAt) : 'بدون مهلت زمانی' });
    host.textContent = '';
    host.appendChild(h('header', { class: 'topbar game-topbar' },
      h('div', { class: 'brand' },
        D.logo('brand-logo', 30),
        h('div', null,
          h('strong', { text: game.title || 'بازی آموزشی' }),
          h('div', { class: 'muted small', text: 'تلاش ' + U.faNum(attempt.attemptNumber || 1) + ' · ' + (game.grade || '') + (game.subject ? ' · ' + game.subject : '') })
        )
      ),
      h('div', { class: 'inline game-topbar-actions' },
        syncBadge,
        timerBadge,
        D.button('خروج موقت', { variant: 'ghost', small: true, onclick: () => {
          if (clockTimer) clearInterval(clockTimer);
          root.removeEventListener('online', onOnline);
          if (opts.onExit) opts.onExit();
        } })
      )
    ));
    host.appendChild(h('div', { class: 'page game-page' },
      noticeHost,
      h('div', { class: 'game-progress' },
        h('div', { class: 'game-progress-head' }, progressLabel, timerInfo),
        h('div', { class: 'game-progress-track' }, progressFill)
      ),
      chipsHost,
      stageHost,
      h('div', { class: 'btn-row game-finish-row' },
        D.button('پایان و ارسال بازی', { icon: 'check', onclick: () => finish(false) })
      )
    ));

    setSync(Object.keys(pending).length ? 'saving' : 'synced');
    draw();
    tick();
    if (remaining != null) clockTimer = setInterval(tick, 1000);

    // A submission that never reached the server is retried immediately.
    const queued = readJson(finishKey(attempt.id));
    if (queued) retryFinish();
    if (Object.keys(pending).length) flush();
  }

  // ------------------------------------------------------- HTML5 game player

  const BRIDGE_TYPES = ['game_ready', 'game_started', 'game_progress', 'game_completed', 'game_score', 'game_error'];

  function html5Badge(text, tone) {
    return h('span', { class: 'badge badge-' + tone, text: text });
  }

  /**
   * Runs an uploaded game inside a sandboxed iframe (no allow-same-origin, no
   * top navigation, no popups) and accepts only bridge messages that carry this
   * attempt's nonce and come from that exact frame.
   */
  function mountHtml5(options) {
    const opts = options || {};
    const host = opts.host;
    const attempt = opts.attempt;
    const client = opts.client;
    const info = attempt.html5 || {};
    const game = attempt.game || {};
    const readOnly = opts.readOnly === true;
    let finished = false;
    let submitting = false;
    let lastScore = null;
    let clockTimer = null;

    host.textContent = '';
    if (!info.contentUrl) {
      host.appendChild(D.notice('فایل این بازی در دسترس نیست. اتصال خود را بررسی کنید و صفحه را دوباره باز کنید.', 'error'));
      return;
    }

    const noticeHost = h('div');
    const statusBadge = html5Badge('در حال بارگذاری…', 'gray');
    const progressFill = h('div', { class: 'game-progress-fill' });
    const progressLabel = h('span', { class: 'muted small', text: 'در انتظار پیام آماده‌شدن بازی…' });
    const timerBadge = h('span', { class: 'badge badge-orange', text: '—' });
    const frame = h('iframe', {
      class: 'game-html5-frame',
      sandbox: 'allow-scripts allow-forms allow-modals allow-pointer-lock allow-downloads',
      title: game.title || 'بازی آموزشی',
      src: info.contentUrl + '?nonce=' + encodeURIComponent(info.nonce || '') + '&attemptId=' + encodeURIComponent(attempt.id)
    });

    function setNotice(text, tone) {
      noticeHost.textContent = '';
      if (text) noticeHost.appendChild(D.notice(text, tone || 'info'));
    }

    function setProgress(percent, message) {
      const safe = Math.max(0, Math.min(100, Number(percent) || 0));
      progressFill.style.width = safe + '%';
      progressLabel.textContent = message ? String(message).slice(0, 200) : 'پیشرفت: ' + U.faNum(safe) + '٪';
    }

    function cleanup() {
      window.removeEventListener('message', onMessage);
      if (clockTimer) clearInterval(clockTimer);
      frame.setAttribute('src', 'about:blank');
    }

    function showCompletion(result) {
      frame.style.display = 'none';
      const box = h('div', { class: 'card game-html5-result' },
        h('h3', { text: 'بازی کامل شد' })
      );
      if (result && result.showScore && result.score != null) {
        box.appendChild(h('div', { class: 'result-score' },
          h('strong', { text: U.faNum(result.score) }),
          h('span', { class: 'muted', text: ' از ' + U.faNum(result.maxScore) })
        ));
        box.appendChild(D.notice(result.message || 'این امتیاز خودگزارش‌شده است و توسط سرور تأیید نشده.', 'warn'));
      } else {
        box.appendChild(h('p', { class: 'muted', text: (result && result.message) || 'شرکت شما در این بازی ثبت شد.' }));
      }
      box.appendChild(h('div', { class: 'btn-row' },
        D.button('بازگشت به بازی‌ها', { onclick: () => {
          cleanup();
          if (opts.onFinished) opts.onFinished();
        } })
      ));
      host.appendChild(box);
    }

    async function submitCompletion(type, payload) {
      if (finished || submitting || readOnly) return;
      submitting = true;
      statusBadge.textContent = 'در حال ثبت نتیجه…';
      statusBadge.className = 'badge badge-orange';
      try {
        const body = {
          type: type,
          nonce: info.nonce,
          score: payload && payload.score != null ? payload.score : null,
          maxScore: payload && payload.maxScore != null ? payload.maxScore : null,
          summary: payload && payload.summary ? String(payload.summary).slice(0, 1000) : ''
        };
        const result = await client.post('/student/game-attempts/' + attempt.id + '/result', body);
        finished = true;
        showCompletion(result && result.result ? result.result : result);
      } catch (error) {
        submitting = false;
        statusBadge.textContent = 'ثبت نتیجه ناموفق بود';
        statusBadge.className = 'badge badge-red';
        setNotice(error && error.message ? error.message : 'ثبت نتیجه ممکن نشد.', 'error');
      }
    }

    async function manualFinish() {
      if (finished || submitting || readOnly) return;
      submitting = true;
      try {
        const result = await client.post('/student/game-attempts/' + attempt.id + '/finish', {});
        finished = true;
        showCompletion(result && result.result ? result.result : result);
      } catch (error) {
        submitting = false;
        setNotice(error && error.message ? error.message : 'پایان بازی ثبت نشد.', 'error');
      }
    }

    function onMessage(event) {
      if (event.source !== frame.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.channel !== 'xdars-game' || data.version !== 1) return;
      if (!info.nonce || data.nonce !== info.nonce) return;
      if (data.attemptId && data.attemptId !== attempt.id) return;
      const type = String(data.type || '');
      if (BRIDGE_TYPES.indexOf(type) < 0) return;
      const payload = data.payload && typeof data.payload === 'object' ? data.payload : {};
      if (type === 'game_ready') {
        statusBadge.textContent = 'بازی آماده است';
        statusBadge.className = 'badge badge-green';
      } else if (type === 'game_started') {
        statusBadge.textContent = 'در حال اجرا';
        statusBadge.className = 'badge badge-green';
      } else if (type === 'game_progress') {
        setProgress(payload.percent, payload.message);
      } else if (type === 'game_error') {
        setNotice('خطای بازی: ' + String(payload.message || 'نامشخص').slice(0, 300), 'error');
      } else if (type === 'game_score') {
        lastScore = payload;
        setNotice('امتیاز گزارش‌شده توسط بازی: ' + U.faNum(Number(payload.score) || 0) + (payload.maxScore != null ? ' از ' + U.faNum(payload.maxScore) : ''), 'info');
      } else if (type === 'game_completed') {
        setProgress(100, 'بازی کامل شد');
        submitCompletion('game_completed', Object.assign({}, lastScore || {}, payload));
      }
    }

    function tick() {
      if (attempt.remainingSeconds == null) {
        timerBadge.textContent = 'بدون مهلت زمانی';
        timerBadge.className = 'badge badge-gray';
        return;
      }
      const now = Date.now();
      const elapsed = Math.round((now - new Date(attempt.startedAt || now).getTime()) / 1000);
      const safe = Math.max(0, attempt.remainingSeconds - elapsed);
      timerBadge.textContent = 'زمان باقی‌مانده: ' + formatSeconds(safe);
      timerBadge.className = 'badge ' + (safe <= 60 ? 'badge-red' : 'badge-orange');
      if (safe <= 0 && !finished) {
        clearInterval(clockTimer);
        setNotice('زمان بازی به پایان رسید؛ نتیجه در حال ثبت است.', 'info');
        manualFinish();
      }
    }

    window.addEventListener('message', onMessage);

    host.appendChild(h('header', { class: 'topbar game-topbar' },
      h('div', { class: 'brand' },
        D.logo('brand-logo', 30),
        h('div', null,
          h('strong', { text: game.title || 'بازی آموزشی' }),
          h('div', { class: 'muted small', text: 'تلاش ' + U.faNum(attempt.attemptNumber || 1) + ' · ' + G.resultModeLabel(info.resultMode) })
        )
      ),
      h('div', { class: 'inline game-topbar-actions' },
        statusBadge,
        timerBadge,
        D.button('خروج موقت', { variant: 'ghost', small: true, onclick: () => {
          cleanup();
          if (opts.onExit) opts.onExit();
        } })
      )
    ));
    host.appendChild(h('div', { class: 'page game-page' },
      noticeHost,
      h('div', { class: 'game-progress' },
        h('div', { class: 'game-progress-head' }, progressLabel,
          h('span', { class: 'muted small', text: 'این بازی در محیط ایزوله اجرا می‌شود و به اتصال اینترنت نیاز دارد.' })),
        h('div', { class: 'game-progress-track' }, progressFill)
      ),
      frame,
      h('div', { class: 'btn-row game-finish-row' },
        D.button('پایان بازی', { icon: 'check', onclick: () => manualFinish() })
      )
    ));

    tick();
    if (attempt.remainingSeconds != null) clockTimer = setInterval(tick, 1000);
  }

  // ------------------------------------------------------------- game list

  /**
   * options: { host, client, onPlay(attemptId), onStart(assignmentId), onResult(attemptId) }
   */
  async function renderStudentGames(options) {
    const opts = options || {};
    const host = opts.host;
    host.textContent = '';
    host.appendChild(h('div', { class: 'loading', text: 'در حال بارگذاری بازی‌ها…' }));
    let rows;
    try {
      rows = await opts.client.get('/student/games');
      if (opts.workspaceId) rows = rows.filter((row) => row.workspaceId === opts.workspaceId);
    } catch (error) {
      host.textContent = '';
      host.appendChild(h('div', { class: 'notice notice-error', role: 'alert' }, h('span', { text: error.message })));
      return;
    }
    host.textContent = '';
    host.appendChild(h('div', { class: 'page-head' },
      h('div', null,
        h('h2', { text: 'بازی‌های من' }),
        h('p', { class: 'muted', text: 'بازی‌هایی که معلم برای کلاس یا خود شما تعیین کرده است.' })
      )
    ));

    if (!rows.length) {
      host.appendChild(D.emptyState('هنوز بازی‌ای برای شما تعیین نشده است.', 'پس از تعیین بازی توسط معلم، اینجا نمایش داده می‌شود.'));
      return;
    }

    const grid = h('div', { class: 'assignment-grid game-grid' });
    rows.forEach((row) => {
      const statusBadge = row.canResume
        ? D.badge('در حال اجرا', 'orange')
        : row.completed
          ? D.badge('انجام‌شده', 'green')
          : row.notStarted
            ? D.badge('به‌زودی', 'violet')
            : row.ended
              ? D.badge('پایان‌یافته', 'gray')
              : D.badge('آماده شروع', 'green');
      const meta = [
        row.typeLabel,
        row.format === 'html5' ? 'نیازمند اتصال به اینترنت' : null,
        row.format === 'html5' ? row.resultModeLabel : null,
        row.subject || null,
        row.stageCount ? U.faNum(row.stageCount) + ' مرحله' : null,
        row.timeLimitSeconds ? U.faNum(Math.round(row.timeLimitSeconds / 60)) + ' دقیقه' : null
      ].filter(Boolean).join(' · ');
      const card = h('div', { class: 'card game-card' },
        h('div', { class: 'card-head' },
          h('h3', { text: row.title }),
          statusBadge
        ),
        h('p', { class: 'muted small', text: meta }),
        row.instructions ? h('p', { class: 'game-card-instructions', text: row.instructions }) : null,
        row.score != null ? h('p', { class: 'game-score-line' },
          h('strong', { text: U.faNum(row.score) }),
          h('span', { class: 'muted', text: ' از ' + U.faNum(row.maxScore) + ' امتیاز' })
        ) : null,
        h('div', { class: 'btn-row' },
          row.canStart ? D.button(row.completed ? 'تلاش دوباره' : 'شروع بازی', { icon: 'play', onclick: async () => {
            try {
              const result = await opts.client.post('/student/games/' + row.assignmentId + '/start');
              if (result.expired) {
                D.toast('زمان این بازی به پایان رسیده است.', 'error');
                return;
              }
              if (opts.onPlay) opts.onPlay(result.attempt.id);
            } catch (error) {
              D.toast(error.message, 'error');
            }
          } }) : null,
          row.canResume ? D.button('ادامه بازی', { icon: 'play', onclick: () => opts.onPlay(row.attemptId) }) : null,
          row.completed && row.lastAttemptId ? D.button('نتیجه', { variant: 'ghost', small: true, onclick: () => opts.onResult(row.lastAttemptId) }) : null
        ),
        h('p', { class: 'muted tiny', text: 'تلاش‌های استفاده‌شده: ' + U.faNum(row.attemptsUsed) + ' از ' + U.faNum(row.maxAttempts) })
      );
      grid.appendChild(card);
    });
    host.appendChild(grid);
  }

  /** Student-facing result dialog (score only when the assignment allows it). */
  async function showStudentResult(client, attemptId) {
    const result = await client.get('/student/game-attempts/' + attemptId + '/result');
    const modal = D.modal({ title: 'نتیجه بازی', size: 'lg', footer: [D.button('بستن', { variant: 'ghost', onclick: () => modal.close() })] });
    if (!result.completed) {
      modal.body.appendChild(D.notice('این بازی هنوز به پایان نرسیده است.', 'info'));
      return;
    }
    if (result.showScore === false) {
      modal.body.appendChild(D.notice(result.message || 'نتیجه پس از اعلام معلم نمایش داده می‌شود.', 'info'));
      return;
    }
    if (result.selfReported) {
      modal.body.appendChild(D.notice(result.message || 'این امتیاز توسط خود بازی گزارش شده و توسط سرور تأیید نشده است.', 'warn'));
    }
    modal.body.appendChild(h('div', { class: 'result-summary' },
      h('div', { class: 'result-score' },
        h('strong', { text: U.faNum(result.score) }),
        h('span', { class: 'muted', text: ' از ' + U.faNum(result.maxScore) })
      ),
      h('div', { class: 'result-meta' },
        D.badge(U.faNum(result.percentage) + '٪', result.percentage >= 60 ? 'green' : 'orange'),
        h('span', { class: 'muted small', text: 'درست: ' + U.faNum(result.correctCount) + ' · نادرست: ' + U.faNum(result.incorrectCount) + ' · بی‌پاسخ: ' + U.faNum(result.unansweredCount) }),
        result.durationSeconds != null ? h('span', { class: 'muted small', text: 'زمان: ' + U.faNum(Math.round(result.durationSeconds / 60)) + ' دقیقه' }) : null
      )
    ));
    if ((result.stages || []).length) {
      modal.body.appendChild(D.dataTable({
        columns: [
          { title: 'مرحله', render: (row) => row.prompt || '—' },
          { title: 'امتیاز', render: (row) => U.faNum(row.earned) + ' / ' + U.faNum(row.points) },
          { title: 'وضعیت', render: (row) => (row.correct ? D.badge('درست', 'green') : row.answered ? D.badge('نادرست', 'red') : D.badge('بی‌پاسخ', 'gray')) }
        ],
        rows: result.stages || []
      }));
    }
  }

  CM.gamePlayer = {
    mount,
    renderStudentGames,
    showStudentResult,
    formatSeconds
  };
})(typeof window !== 'undefined' ? window : globalThis);
