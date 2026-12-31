/*
 * Teacher game bank: browse, search and filter the bank, preview a game,
 * create/edit/duplicate/archive, publish, share and assign it to classes.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const G = CM.gameEngine;
  const SG = CM.sharedGames;
  const h = D.h;

  const filters = {
    search: '',
    scope: 'all',
    grade: '',
    subject: '',
    topic: '',
    type: '',
    format: '',
    difficulty: '',
    status: ''
  };
  let catalogCache = null;

  function client() {
    return CM.serverCtx.state.client;
  }

  function workspaceId() {
    return CM.serverCtx.state.workspaceId;
  }

  async function loadCatalog() {
    if (catalogCache) return catalogCache;
    try {
      catalogCache = await CM.taxonomyFields.load(client());
    } catch (error) {
      catalogCache = CM.taxonomy.catalog();
    }
    return catalogCache;
  }

  function queryString() {
    const params = [];
    Object.keys(filters).forEach((key) => {
      if (filters[key]) params.push(encodeURIComponent(key) + '=' + encodeURIComponent(filters[key]));
    });
    return params.length ? '?' + params.join('&') : '';
  }

  function statusBadge(game) {
    if (game.status === 'published') return D.badge('منتشرشده', 'green');
    if (game.status === 'archived') return D.badge('بایگانی', 'gray');
    return D.badge('پیش‌نویس', 'orange');
  }

  // ------------------------------------------------------------- preview

  function previewGame(summary) {
    if (summary.format === 'html5') {
      CM.gameUpload.openPreview(summary);
      return;
    }
    client().get('/games/' + summary.id).then((game) => {
      const snapshot = G.buildSnapshot({
        id: game.id,
        type: game.type,
        title: game.title,
        description: game.description,
        instructions: game.instructions,
        grade: game.grade,
        subject: game.subject,
        difficulty: game.difficulty,
        settings: game.settings || {},
        content: game.content || { stages: [] }
      });
      const saved = {};
      const attempt = {
        id: 'preview_' + Date.now(),
        attemptNumber: 1,
        startedAt: new Date().toISOString(),
        expiresAt: null,
        remainingSeconds: snapshot.settings.timeLimitSeconds > 0 ? snapshot.settings.timeLimitSeconds : null,
        game: G.toStudentSnapshot(snapshot),
        answers: {}
      };
      const stub = {
        put: async (path, body) => {
          Object.assign(saved, body.answers || {});
          return { answers: saved };
        },
        post: async () => ({ duplicate: false, expired: false, status: 'submitted', result: G.gradeAttempt(snapshot, saved) })
      };
      const modal = D.modal({
        title: 'پیش‌نمایش: ' + game.title,
        wide: true,
        footer: [D.button('بستن پیش‌نمایش', { variant: 'ghost', onclick: () => modal.close() })]
      });
      const host = h('div', { class: 'game-preview' });
      modal.body.appendChild(host);
      CM.gamePlayer.mount({
        host: host,
        attempt: attempt,
        client: stub,
        onExit: () => modal.close(),
        onFinished: (result) => {
          const graded = result.result || {};
          const resultModal = D.modal({ title: 'نتیجه پیش‌نمایش', wide: true, footer: [D.button('بستن', { variant: 'ghost', onclick: () => resultModal.close() })] });
          resultModal.body.appendChild(h('p', { class: 'result-score' }, h('strong', { text: U.faNum(graded.score) }), h('span', { class: 'muted', text: ' از ' + U.faNum(graded.maxScore) + ' امتیاز' })));
          resultModal.body.appendChild(D.dataTable({
            columns: [
              { title: 'مرحله', render: (row) => row.prompt || '—' },
              { title: 'امتیاز', render: (row) => U.faNum(row.earned) + ' / ' + U.faNum(row.points) },
              { title: 'وضعیت', render: (row) => (row.correct ? D.badge('درست', 'green') : row.answered ? D.badge('نادرست', 'red') : D.badge('بی‌پاسخ', 'gray')) }
            ],
            rows: graded.stages || []
          }));
        }
      });
    }).catch((error) => D.toast(error.message, 'error'));
  }

  // -------------------------------------------------------- shared game bank

  /** Preview of a bank game: metadata and provenance, plus a real playthrough. */
  function previewShared(game) {
    client().get('/games/shared/' + game.id + '/preview').then((detail) => {
      const designer = (detail.designer && detail.designer.name) || detail.designerName || 'همکار';
      if (detail.format === 'html5') {
        const modal = D.modal({
          title: 'پیش‌نمایش: ' + detail.title,
          subtitle: 'بازی HTML5 — پس از دریافت، بستهٔ بازی مستقل در فضای کاری شما ساخته می‌شود.',
          footer: [
            D.button('بستن', { variant: 'ghost', onclick: () => modal.close() }),
            D.button('دریافت بازی', { icon: 'download', onclick: () => { modal.close(); receiveGame(detail); } })
          ]
        });
        D.append(modal.body, [
          h('p', { class: 'muted', text: 'سازنده: ' + designer }),
          h('p', { class: 'muted small', text: [detail.typeLabel, detail.subject || null, detail.grade || null, detail.difficulty].filter(Boolean).join(' · ') }),
          detail.description ? h('p', { text: detail.description }) : null,
          detail.instructions ? D.notice(detail.instructions, 'info') : null
        ]);
        return;
      }
      const snapshot = G.buildSnapshot({
        id: detail.id,
        type: detail.type,
        title: detail.title,
        description: detail.description,
        instructions: detail.instructions,
        grade: detail.grade,
        subject: detail.subject,
        difficulty: detail.difficulty,
        settings: detail.settings || {},
        content: detail.content || { stages: [] }
      });
      const saved = {};
      const attempt = {
        id: 'preview_' + Date.now(),
        attemptNumber: 1,
        startedAt: new Date().toISOString(),
        expiresAt: null,
        remainingSeconds: snapshot.settings.timeLimitSeconds > 0 ? snapshot.settings.timeLimitSeconds : null,
        game: G.toStudentSnapshot(snapshot),
        answers: {}
      };
      const stub = {
        put: async (path, body) => {
          Object.assign(saved, body.answers || {});
          return { answers: saved };
        },
        post: async () => ({ duplicate: false, expired: false, status: 'submitted', result: G.gradeAttempt(snapshot, saved) })
      };
      const modal = D.modal({
        title: 'پیش‌نمایش: ' + detail.title,
        subtitle: 'سازنده: ' + designer + (detail.currentVersion ? ' — ' + SG.versionLabel(detail.currentVersion) : ''),
        wide: true,
        footer: [
          D.button('بستن پیش‌نمایش', { variant: 'ghost', onclick: () => modal.close() }),
          D.button('دریافت بازی', { icon: 'download', onclick: () => { modal.close(); receiveGame(detail); } })
        ]
      });
      const host = h('div', { class: 'game-preview' });
      modal.body.appendChild(host);
      CM.gamePlayer.mount({
        host: host,
        attempt: attempt,
        client: stub,
        onExit: () => modal.close(),
        onFinished: () => {
          D.toast('پیش‌نمایش پایان یافت. برای استفاده در کلاس، بازی را دریافت کنید.', 'info');
        }
      });
    }).catch((error) => D.toast(error.message, 'error'));
  }

  /** Takes an independent copy of the newest published version. */
  function receiveGame(game) {
    return CM.serverCtx.withBusy(null, async () => {
      try {
        const copy = await client().post('/workspaces/' + workspaceId() + '/games/from-shared/' + game.id);
        D.toast(copy.alreadyImported ? 'این بازی از قبل در کتابخانهٔ شما هست.' : 'بازی در کتابخانهٔ شما ساخته شد.', 'success');
        CM.serverCtx.renderTeacher('games');
      } catch (error) {
        D.toast(error.message || 'دریافت بازی انجام نشد.', 'error');
      }
    })();
  }

  function decideUpdate(update, action) {
    return CM.serverCtx.withBusy(null, async () => {
      try {
        if (action === 'accept') {
          const ok = await D.confirmDialog({
            title: 'به‌روزرسانی بازی',
            message: SG.updateNotice(update) + ' نسخهٔ تازه در کتابخانهٔ شما ساخته می‌شود و نسخهٔ فعلی با تخصیص‌ها و نتایجش دست‌نخورده می‌ماند.',
            confirmText: 'به‌روزرسانی کن'
          });
          if (!ok) return;
          await client().post('/workspaces/' + workspaceId() + '/game-updates/' + update.id + '/accept');
          D.toast('نسخهٔ تازه ساخته شد.', 'success');
        } else {
          await client().post('/workspaces/' + workspaceId() + '/game-updates/' + update.id + '/decline');
          D.toast('به‌روزرسانی رد شد.', 'success');
        }
        CM.serverCtx.renderTeacher('games');
      } catch (error) {
        D.toast(error.message || 'عملیات انجام نشد.', 'error');
      }
    })();
  }

  function updatesCard(updates) {
    const pending = (updates.items || []).filter((row) => row.status === 'pending');
    if (!pending.length) return null;
    const list = h('div', { class: 'update-list' });
    pending.forEach((update) => {
      list.appendChild(h('div', { class: 'card update-card' },
        h('div', { class: 'update-head' },
          h('h4', { text: update.gameTitle }),
          D.badge(SG.updateStatusLabel(update.status), SG.updateStatusTone(update.status))
        ),
        h('p', { class: 'muted small', text: SG.updateNotice(update) }),
        h('div', { class: 'btn-row' },
          D.button('به‌روزرسانی کن', { small: true, icon: 'check', onclick: () => decideUpdate(update, 'accept') }),
          D.button('رد کن', { variant: 'ghost', small: true, onclick: () => decideUpdate(update, 'decline') })
        )
      ));
    });
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h3', { text: 'نسخه‌های تازهٔ بازی‌های دریافتی' }),
        D.badge(U.faNum(pending.length) + ' در انتظار', 'orange')
      ),
      h('p', { class: 'muted small', text: 'به‌روزرسانی فقط با تأیید شما انجام می‌شود؛ تخصیص‌ها و نتایج قبلی تغییر نمی‌کنند.' }),
      list
    );
  }

  // ------------------------------------------------------------- assigning

  function openAssign(game, classes, students) {
    const classBoxes = new Map();
    const studentBoxes = new Map();
    const classHost = h('div', { class: 'check-grid' });
    const studentHost = h('div', { class: 'check-grid' });

    classes.forEach((row) => {
      const box = h('input', { type: 'checkbox' });
      classBoxes.set(row.id, box);
      classHost.appendChild(h('label', { class: 'check' }, box, h('span', { text: row.name + (row.grade ? ' · ' + row.grade : '') })));
    });
    students.forEach((row) => {
      const box = h('input', { type: 'checkbox' });
      studentBoxes.set(row.id, box);
      studentHost.appendChild(h('label', { class: 'check' }, box, h('span', { text: (row.fullName || '') + (row.code ? ' (' + row.code + ')' : '') })));
    });

    // Jalali pickers with an hour/minute pair; the values they hand the API are
    // the same ISO instants the native inputs produced, in the local clock.
    const startInput = CM.datepicker.create({ withTime: true, ariaLabel: 'شروع تخصیص' });
    const endInput = CM.datepicker.create({ withTime: true, ariaLabel: 'پایان تخصیص' });
    const attemptsInput = D.input({ type: 'number', min: '1', max: '10', value: '1' });
    const replayInput = h('input', { type: 'checkbox' });
    const limitInput = D.input({ type: 'number', min: '0', max: '7200', value: String((game.settings || {}).timeLimitSeconds || 0) });
    const instructionsInput = D.textarea({ rows: 3, value: game.instructions || '', placeholder: 'توضیح یا دستور برای دانش‌آموزان' });
    const errorHost = h('div');

    const modal = D.modal({
      title: 'تخصیص بازی: ' + game.title,
      subtitle: 'نسخهٔ منتشرشدهٔ بازی ثابت می‌شود؛ ویرایش بعدی بازی این تخصیص را تغییر نمی‌دهد.',
      wide: true,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => modal.close() }),
        D.button('تخصیص بازی', { icon: 'publish', onclick: () => submitAssign() })
      ]
    });

    async function submitAssign() {
      errorHost.textContent = '';
      // A typed start/end that no longer parses keeps the previous valid value
      // inside the picker; saving would then store a time the teacher did not
      // choose, so the save stops until the field is corrected.
      if (!startInput.isValid()) {
        errorHost.appendChild(D.notice('تاریخ و ساعت شروع معتبر نیست؛ ابتدا آن را اصلاح کنید.', 'error'));
        return;
      }
      if (!endInput.isValid()) {
        errorHost.appendChild(D.notice('تاریخ و ساعت پایان معتبر نیست؛ ابتدا آن را اصلاح کنید.', 'error'));
        return;
      }
      const classIds = Array.from(classBoxes.entries()).filter(([, box]) => box.checked).map(([id]) => id);
      const studentIds = Array.from(studentBoxes.entries()).filter(([, box]) => box.checked).map(([id]) => id);
      if (!classIds.length && !studentIds.length) {
        errorHost.appendChild(D.notice('دست‌کم یک کلاس یا یک دانش‌آموز را انتخاب کنید.', 'error'));
        return;
      }
      try {
        await client().post('/workspaces/' + workspaceId() + '/game-assignments', {
          gameId: game.id,
          classIds: classIds,
          studentIds: studentIds,
          startAt: startInput.getValue(),
          endAt: endInput.getValue(),
          maxAttempts: Number(attemptsInput.value) || 1,
          allowReplay: replayInput.checked,
          timeLimitSeconds: Number(limitInput.value) > 0 ? Number(limitInput.value) : null,
          instructions: instructionsInput.value.trim()
        });
        D.toast('بازی برای دانش‌آموزان تخصیص یافت.', 'success');
        modal.close();
        CM.serverCtx.renderTeacher('game-assignments');
      } catch (error) {
        errorHost.appendChild(D.notice(error.message || 'تخصیص انجام نشد.', 'error'));
      }
    }

    D.append(modal.body, [
      errorHost,
      D.field('کلاس‌ها', classHost),
      D.field('دانش‌آموزان (اختیاری)', studentHost, 'انتخاب دانش‌آموز به‌صورت موردی، مستقل از کلاس است.'),
      h('div', { class: 'form-grid' },
        D.field('شروع (اختیاری)', startInput.el, 'تاریخ شمسی؛ ساعت به وقت محلی دستگاه است.'),
        D.field('پایان (اختیاری)', endInput.el, 'تاریخ شمسی؛ ساعت به وقت محلی دستگاه است.'),
        D.field('حداکثر تلاش', attemptsInput),
        D.field('محدودیت زمانی (ثانیه)', limitInput)
      ),
      h('label', { class: 'check' }, replayInput, h('span', { text: 'اجازهٔ بازی دوباره تا سقف تلاش‌ها' })),
      D.field('دستور تخصیص', instructionsInput)
    ]);
  }

  // ---------------------------------------------------------------- actions

  function act(game, action, body) {
    return CM.serverCtx.withBusy(null, async () => {
      try {
        if (action === 'publish') await client().post('/games/' + game.id + '/publish');
        else if (action === 'share') await client().post('/games/' + game.id + '/share', { shared: !game.isShared });
        else if (action === 'duplicate') await client().post('/workspaces/' + workspaceId() + '/games/' + game.id + '/duplicate');
        else if (action === 'archive') {
          const ok = await D.confirmDialog({
            title: 'بایگانی بازی',
            message: 'بازی «' + game.title + '» بایگانی شود؟ تخصیص‌های قبلی و نتایج دست‌نخورده می‌مانند.',
            confirmText: 'بایگانی',
            danger: true
          });
          if (!ok) return;
          await client().del('/games/' + game.id);
        }
        D.toast('انجام شد.', 'success');
        CM.serverCtx.renderTeacher('games');
      } catch (error) {
        D.toast(error.message || 'عملیات انجام نشد.', 'error');
      }
    })();
  }

  // ------------------------------------------------------------------ render

  async function render(body) {
    CM.serverCtx.setView(body, [h('div', { class: 'loading', text: 'در حال بارگذاری بانک بازی…' })]);
    try {
      const [catalog, classes, students, games, updates] = await Promise.all([
        loadCatalog(),
        client().get('/workspaces/' + workspaceId() + '/classes'),
        client().get('/workspaces/' + workspaceId() + '/students'),
        client().get('/workspaces/' + workspaceId() + '/games' + queryString()),
        client().get('/workspaces/' + workspaceId() + '/game-updates')
      ]);
      draw(body, { catalog: catalog, classes: classes, students: students, games: games, updates: updates });
    } catch (error) {
      CM.serverCtx.setView(body, [CM.serverCtx.errorBox(error.message)]);
    }
  }

  function draw(body, data) {
    const { catalog, classes, students, games, updates } = data;
    const gradeNames = CM.taxonomyFields.gradeNames(catalog);
    const subjectNames = (catalog.subjects || []).filter((row) => row.active !== false).map((row) => row.name);

    const searchInput = D.input({ value: filters.search, placeholder: 'جستجو در عنوان، درس یا مبحث…', 'aria-label': 'جستجوی بازی' });
    let searchTimer = null;
    searchInput.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        filters.search = searchInput.value.trim();
        render(body);
      }, 350);
    });
    const scopeSelect = D.select([
      { value: 'all', label: 'همهٔ بازی‌های قابل دسترس' },
      { value: 'mine', label: 'بازی‌های فضای کاری من' },
      { value: 'shared', label: 'بانک اشتراکی' }
    ], filters.scope);
    scopeSelect.addEventListener('change', () => { filters.scope = scopeSelect.value; render(body); });
    const gradeSelect = D.select([{ value: '', label: 'همهٔ پایه‌ها' }].concat(gradeNames.map((name) => ({ value: name, label: name }))), filters.grade);
    gradeSelect.addEventListener('change', () => { filters.grade = gradeSelect.value; render(body); });
    const subjectSelect = D.select([{ value: '', label: 'همهٔ درس‌ها' }].concat(subjectNames.map((name) => ({ value: name, label: name }))), filters.subject);
    subjectSelect.addEventListener('change', () => { filters.subject = subjectSelect.value; render(body); });
    const topicInput = D.input({ value: filters.topic, placeholder: 'موضوع یا مبحث…', 'aria-label': 'فیلتر موضوع' });
    let topicTimer = null;
    topicInput.addEventListener('input', () => {
      clearTimeout(topicTimer);
      topicTimer = setTimeout(() => {
        filters.topic = topicInput.value.trim();
        render(body);
      }, 350);
    });
    const typeSelect = D.select([{ value: '', label: 'همهٔ انواع بازی' }]
      .concat(G.GAME_TYPE_ORDER.map((id) => ({ value: id, label: G.typeLabel(id) })))
      .concat([{ value: 'html5', label: G.FORMAT_LABELS.html5 }]), filters.type);
    typeSelect.addEventListener('change', () => { filters.type = typeSelect.value; render(body); });
    const formatSelect = D.select([
      { value: '', label: 'همهٔ فرمت‌ها' },
      { value: 'native', label: 'بازی بومی ایکس درس' },
      { value: 'html5', label: 'بازی HTML5 (بارگذاری‌شده)' }
    ], filters.format);
    formatSelect.addEventListener('change', () => { filters.format = formatSelect.value; render(body); });
    const difficultySelect = D.select([{ value: '', label: 'همهٔ سطح‌ها' }].concat(G.DIFFICULTIES.map((name) => ({ value: name, label: name }))), filters.difficulty);
    difficultySelect.addEventListener('change', () => { filters.difficulty = difficultySelect.value; render(body); });
    const statusSelect = D.select([
      { value: '', label: 'همهٔ وضعیت‌ها' },
      { value: 'draft', label: 'پیش‌نویس' },
      { value: 'published', label: 'منتشرشده' },
      { value: 'archived', label: 'بایگانی' }
    ], filters.status);
    statusSelect.addEventListener('change', () => { filters.status = statusSelect.value; render(body); });

    const createButton = D.button('ساخت بازی بومی ایکس‌درس', {
      icon: 'plus',
      onclick: () => CM.gameBuilder.open({
        client: client(),
        workspaceId: workspaceId(),
        catalog: catalog,
        onSaved: () => CM.serverCtx.renderTeacher('games')
      })
    });
    const uploadButton = D.button('بارگذاری بازی HTML5', {
      variant: 'secondary',
      icon: 'upload',
      onclick: () => CM.gameUpload.open({ onSaved: () => CM.serverCtx.renderTeacher('games') })
    });
    const promptButton = D.button('راهنمای بازی با هوش مصنوعی', {
      variant: 'ghost',
      icon: 'star',
      onclick: () => CM.gameUpload.openPrompt()
    });

    const children = [
      CM.serverCtx.pageHead('بانک بازی‌های آموزشی', 'بازی بومی بسازید یا بازی HTML5 آماده را بارگذاری و تخصیص دهید.', [uploadButton, createButton, promptButton])
    ];
    // The preparation studio sits above the bank: three independent paths that
    // all end in this same bank (see src/ui/game-studio.js). The native builder
    // keeps its own button in the page head.
    if (CM.gameStudio) {
      children.push(CM.gameStudio.section({
        catalog: catalog,
        classes: classes,
        onUpload: () => CM.serverCtx.renderTeacher('games')
      }));
    }
    const updateCard = updatesCard(updates);
    if (updateCard) children.push(updateCard);
    children.push(
      h('div', { class: 'card game-filters' },
        h('div', { class: 'filter-grid' },
          D.field('جستجو', searchInput),
          D.field('دامنه', scopeSelect),
          D.field('پایه', gradeSelect),
          D.field('درس', subjectSelect),
          D.field('موضوع', topicInput),
          D.field('نوع بازی', typeSelect),
          D.field('فرمت', formatSelect),
          D.field('سطح', difficultySelect),
          D.field('وضعیت', statusSelect)
        )
      )
    );

    if (!games.length) {
      children.push(D.emptyState('بازی‌ای با این فیلترها پیدا نشد.', 'فیلترها را تغییر دهید یا نخستین بازی خود را بسازید.', createButton));
      CM.serverCtx.setView(body, children);
      return;
    }

    const grid = h('div', { class: 'game-bank-grid' });
    games.forEach((game) => {
      const actions = [];
      actions.push(D.button('پیش‌نمایش', { variant: 'ghost', small: true, icon: 'eye', onclick: () => (game.isShared && !game.isOwner ? previewShared(game) : previewGame(game)) }));
      if (game.isOwner) {
        actions.push(D.button('ویرایش', { variant: 'secondary', small: true, icon: 'edit', onclick: () => {
          if (game.format === 'html5') {
            client().get('/games/' + game.id)
              .then((full) => CM.gameUpload.open({ game: full, onSaved: () => CM.serverCtx.renderTeacher('games') }))
              .catch((error) => D.toast(error.message, 'error'));
            return;
          }
          CM.gameBuilder.open({
            client: client(),
            workspaceId: workspaceId(),
            catalog: catalog,
            game: game,
            onSaved: () => CM.serverCtx.renderTeacher('games')
          });
        } }));
        if (game.status === 'draft') {
          actions.push(D.button('انتشار', { small: true, icon: 'publish', onclick: () => act(game, 'publish') }));
        }
        if (game.status === 'published' && game.version > (game.publishedVersion || 0)) {
          // A newer edit is published as a new frozen version; receivers are
          // notified and decide for themselves.
          actions.push(D.button('انتشار نسخهٔ ' + U.faNum(game.version), { small: true, icon: 'publish', onclick: () => act(game, 'publish') }));
        }
        if (game.status === 'published') {
          actions.push(D.button(game.isShared ? 'حذف از بانک اشتراکی' : 'اشتراک در بانک', { variant: 'ghost', small: true, icon: 'users', onclick: () => act(game, 'share') }));
        }
      }
      if (!game.isOwner && game.isShared && game.status === 'published' && game.publicationState !== 'duplicate') {
        actions.push(D.button('دریافت بازی', { small: true, icon: 'download', onclick: () => receiveGame(game) }));
      }
      actions.push(D.button('تکثیر', { variant: 'ghost', small: true, icon: 'copy', onclick: () => act(game, 'duplicate') }));
      if (game.status === 'published') {
        actions.push(D.button('تخصیص به کلاس', { small: true, icon: 'assignment', onclick: () => openAssign(game, classes, students) }));
      }
      if (game.isOwner && game.status !== 'archived') {
        actions.push(D.button('بایگانی', { variant: 'ghost', small: true, icon: 'archive', onclick: () => act(game, 'archive') }));
      }

      grid.appendChild(h('div', { class: 'card game-bank-card' },
        h('div', { class: 'card-head' },
          h('h3', { text: game.title }),
          h('div', { class: 'inline' },
            statusBadge(game),
            game.isShared ? D.badge('اشتراکی', 'violet') : null,
            game.publicationState === 'duplicate' ? D.badge('تکراری — خارج از بانک عمومی', 'orange') : null,
            game.originGameId ? D.badge('دریافت‌شده', 'gray') : null,
            game.format === 'html5' ? D.badge('HTML5', 'violet') : null,
            game.format === 'html5'
              ? D.badge(game.resultMode === 'self_reported' ? 'امتیاز خودگزارش‌شده' : 'بدون امتیاز', game.resultMode === 'self_reported' ? 'orange' : 'gray')
              : D.badge('امتیاز تأییدشده', 'green')
          )
        ),
        h('p', { class: 'muted small', text: [game.typeLabel, game.subject || null, game.grade || null, game.difficulty].filter(Boolean).join(' · ') }),
        game.description ? h('p', { class: 'game-card-description', text: game.description }) : null,
        game.isShared && !game.isOwner && game.designerName
          ? h('p', { class: 'muted small', text: 'سازنده: ' + game.designerName })
          : null,
        game.originGameId
          ? h('p', { class: 'muted small', text: SG.originLabel(game) })
          : null,
        SG.duplicateNotice(game) ? D.notice(SG.duplicateNotice(game), 'warn') : null,
        h('div', { class: 'game-card-stats' },
          game.format === 'html5' ? h('span', { text: 'بازی HTML5 بارگذاری‌شده' }) : h('span', { text: U.faNum(game.stageCount) + ' مرحله' }),
          game.format === 'html5' ? null : h('span', { text: U.faNum(game.totalPoints) + ' امتیاز' }),
          game.estimatedMinutes ? h('span', { text: U.faNum(game.estimatedMinutes) + ' دقیقه' }) : null,
          h('span', { text: game.isOwner ? 'ساختهٔ شما' : game.designerName ? 'سازنده: ' + game.designerName : 'بانک اشتراکی' })
        ),
        h('div', { class: 'btn-row game-card-actions' }, actions)
      ));
    });
    children.push(grid);
    CM.serverCtx.setView(body, children);
  }

  CM.gameBank = { render };
})(typeof window !== 'undefined' ? window : globalThis);
