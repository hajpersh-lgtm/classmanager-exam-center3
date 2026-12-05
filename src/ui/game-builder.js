/*
 * Teacher game builder.
 *
 * Supports every game type in the registry, validates the definition with the
 * shared engine before saving, autosaves a local draft so an interrupted
 * session is never lost, and can play the game locally as a preview.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const G = CM.gameEngine;
  const h = D.h;

  const DRAFT_PREFIX = 'cmec_game_draft_';

  function draftStore() {
    try {
      return root.localStorage || null;
    } catch (error) {
      return null;
    }
  }

  function readDraft(key) {
    const s = draftStore();
    if (!s) return null;
    try {
      const raw = s.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }

  function writeDraft(key, value) {
    const s = draftStore();
    if (!s) return;
    try {
      if (value == null) s.removeItem(key);
      else s.setItem(key, JSON.stringify(value));
    } catch (error) {
      /* a full storage quota must never block the builder */
    }
  }

  function emptyStage(type) {
    if (type === 'truefalse') return { prompt: '', correct: true, points: 1 };
    if (type === 'matching') return { prompt: '', points: 2, pairs: [{ left: '', right: '' }, { left: '', right: '' }] };
    if (type === 'word') return { prompt: '', answer: '', accepted: [], points: 1 };
    return { prompt: '', points: 1, options: ['', ''], correctIndex: 0 };
  }

  function toForm(game, type) {
    const source = game || {};
    return {
      type: source.type || type || 'mcq',
      title: source.title || '',
      description: source.description || '',
      grade: source.grade || '',
      subject: source.subject || '',
      chapter: source.chapter || '',
      topic: source.topic || '',
      difficulty: source.difficulty || 'متوسط',
      instructions: source.instructions || '',
      estimatedMinutes: source.estimatedMinutes || 0,
      coverImage: source.coverImage || '',
      settings: Object.assign({ timeLimitSeconds: 0, maxAttempts: 1, allowReplay: false, showScore: true, shuffleStages: false }, source.settings || {}),
      stages: ((source.content && source.content.stages) || source.stages || []).map((stage) => U.deepClone(stage))
    };
  }

  function optionsOf(catalog) {
    const grades = CM.taxonomyFields.gradeNames(catalog);
    const difficulties = G.DIFFICULTIES;
    return { grades, difficulties };
  }

  function open(options) {
    const opts = options || {};
    const client = opts.client;
    const workspaceId = opts.workspaceId;
    const original = opts.game || null;
    const catalog = opts.catalog || CM.taxonomy.catalog();
    const draftKey = DRAFT_PREFIX + (original ? original.id : 'new');
    const form = opts.draftForm ? U.deepClone(opts.draftForm) : toForm(original, opts.type || 'mcq');
    let dirty = false;
    let draftTimer = null;

    const { grades, difficulties } = optionsOf(catalog);

    const modal = D.modal({
      title: original ? 'ویرایش بازی' : 'ساخت بازی جدید',
      subtitle: 'بازی را بسازید، ذخیره کنید و سپس برای کلاس‌ها منتشر کنید.',
      wide: true,
      footer: false,
      onClose: () => {
        if (dirty) writeDraft(draftKey, { form: form, savedAt: new Date().toISOString() });
      }
    });

    const errorHost = h('div');
    const stagesHost = h('div');
    const metaHost = h('div', { class: 'form-grid' });
    const settingsHost = h('div', { class: 'form-grid' });

    function touch() {
      dirty = true;
      clearTimeout(draftTimer);
      draftTimer = setTimeout(() => {
        writeDraft(draftKey, { form: form, savedAt: new Date().toISOString() });
      }, 800);
    }

    // --------------------------------------------------------------- meta
    const typeSelect = D.select(G.GAME_TYPE_ORDER.map((id) => ({ value: id, label: G.typeLabel(id) })), form.type);
    const titleInput = D.input({ value: form.title, placeholder: 'مثلاً چالش جمع و تفریق' });
    const descriptionInput = D.textarea({ rows: 2, value: form.description, placeholder: 'توضیح کوتاه بازی' });
    const gradeSelect = D.select([{ value: '', label: '— انتخاب پایه —' }].concat(grades.map((name) => ({ value: name, label: name }))), form.grade);
    const subjectSelect = D.select([], form.subject);
    const chapterSelect = D.select([], form.chapter);
    const topicSelect = D.select([], form.topic);
    const difficultySelect = D.select(difficulties.map((name) => ({ value: name, label: name })), form.difficulty);
    const instructionsInput = D.textarea({ rows: 3, value: form.instructions, placeholder: 'راهنمای دانش‌آموز پیش از شروع بازی' });
    const minutesInput = D.input({ type: 'number', min: '0', max: '240', value: String(form.estimatedMinutes || 0) });
    const coverInput = D.input({ value: form.coverImage, placeholder: 'نشانی تصویر جلد (اختیاری)', dir: 'ltr' });

    function fillSelect(select, names, selected) {
      select.textContent = '';
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = '— انتخاب کنید —';
      select.appendChild(empty);
      names.forEach((name) => {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        if (name === selected) option.selected = true;
        select.appendChild(option);
      });
      if (selected && names.indexOf(selected) < 0) {
        const legacy = document.createElement('option');
        legacy.value = selected;
        legacy.textContent = selected;
        legacy.selected = true;
        select.appendChild(legacy);
      }
    }

    function refreshTaxonomy() {
      const subjects = CM.taxonomyFields.subjectNames(catalog, form.grade);
      fillSelect(subjectSelect, subjects, form.subject);
      const chapters = CM.taxonomyFields.chapterNames(catalog, form.subject, form.grade);
      fillSelect(chapterSelect, chapters, form.chapter);
      const topics = CM.taxonomyFields.topicNames(catalog, form.subject);
      fillSelect(topicSelect, topics, form.topic);
    }

    typeSelect.addEventListener('change', () => {
      const nextType = typeSelect.value;
      if (form.stages.length && nextType !== form.type) {
        if (!root.confirm('با تغییر نوع بازی، مرحله‌های فعلی بازنشانی می‌شوند. ادامه می‌دهید؟')) {
          typeSelect.value = form.type;
          return;
        }
        form.stages = [];
      }
      form.type = nextType;
      if (nextType === 'timed' && !form.settings.timeLimitSeconds) form.settings.timeLimitSeconds = 300;
      renderSettings();
      renderStages();
      touch();
    });
    titleInput.addEventListener('input', () => { form.title = titleInput.value; touch(); });
    descriptionInput.addEventListener('input', () => { form.description = descriptionInput.value; touch(); });
    gradeSelect.addEventListener('change', () => {
      form.grade = gradeSelect.value;
      form.subject = '';
      form.chapter = '';
      form.topic = '';
      refreshTaxonomy();
      touch();
    });
    subjectSelect.addEventListener('change', () => {
      form.subject = subjectSelect.value;
      form.chapter = '';
      form.topic = '';
      refreshTaxonomy();
      touch();
    });
    chapterSelect.addEventListener('change', () => { form.chapter = chapterSelect.value; touch(); });
    topicSelect.addEventListener('change', () => { form.topic = topicSelect.value; touch(); });
    difficultySelect.addEventListener('change', () => { form.difficulty = difficultySelect.value; touch(); });
    instructionsInput.addEventListener('input', () => { form.instructions = instructionsInput.value; touch(); });
    minutesInput.addEventListener('input', () => { form.estimatedMinutes = Number(minutesInput.value) || 0; touch(); });
    coverInput.addEventListener('input', () => { form.coverImage = coverInput.value; touch(); });

    function renderMeta() {
      metaHost.textContent = '';
      D.append(metaHost, [
        D.field('نوع بازی *', typeSelect),
        D.field('عنوان بازی *', titleInput),
        D.field('توضیح', descriptionInput),
        D.field('پایه *', gradeSelect),
        D.field('درس *', subjectSelect),
        D.field('فصل', chapterSelect),
        D.field('مبحث', topicSelect),
        D.field('سطح دشواری', difficultySelect),
        D.field('زمان تقریبی (دقیقه)', minutesInput),
        D.field('تصویر جلد', coverInput),
        D.field('راهنمای بازی', instructionsInput)
      ]);
    }

    // ----------------------------------------------------------- settings
    const limitInput = D.input({ type: 'number', min: '0', max: '7200', value: String(form.settings.timeLimitSeconds || 0) });
    const attemptsInput = D.input({ type: 'number', min: '1', max: '10', value: String(form.settings.maxAttempts || 1) });
    const replayInput = h('input', { type: 'checkbox', checked: form.settings.allowReplay === true });
    const showScoreInput = h('input', { type: 'checkbox', checked: form.settings.showScore !== false });
    const shuffleInput = h('input', { type: 'checkbox', checked: form.settings.shuffleStages === true });
    limitInput.addEventListener('input', () => { form.settings.timeLimitSeconds = Math.max(0, Number(limitInput.value) || 0); touch(); });
    attemptsInput.addEventListener('input', () => { form.settings.maxAttempts = Math.min(10, Math.max(1, Number(attemptsInput.value) || 1)); touch(); });
    replayInput.addEventListener('change', () => { form.settings.allowReplay = replayInput.checked; touch(); });
    showScoreInput.addEventListener('change', () => { form.settings.showScore = showScoreInput.checked; touch(); });
    shuffleInput.addEventListener('change', () => { form.settings.shuffleStages = shuffleInput.checked; touch(); });

    function renderSettings() {
      settingsHost.textContent = '';
      D.append(settingsHost, [
        D.field('محدودیت زمانی بازی (ثانیه)', limitInput, 'صفر یعنی بدون محدودیت. برای «آزمون زمان‌دار» لازم است.'),
        D.field('حداکثر تعداد تلاش', attemptsInput),
        h('label', { class: 'check' }, replayInput, h('span', { text: 'دانش‌آموز می‌تواند دوباره بازی کند' })),
        h('label', { class: 'check' }, showScoreInput, h('span', { text: 'نمایش امتیاز به دانش‌آموز پس از پایان' })),
        h('label', { class: 'check' }, shuffleInput, h('span', { text: 'ترتیب مرحله‌ها برای هر دانش‌آموز جابه‌جا شود' }))
      ]);
    }

    // ------------------------------------------------------------- stages
    function moveStage(index, delta) {
      const next = index + delta;
      if (next < 0 || next >= form.stages.length) return;
      const tmp = form.stages[index];
      form.stages[index] = form.stages[next];
      form.stages[next] = tmp;
      renderStages();
      touch();
    }

    function stageHeader(stage, index) {
      return h('div', { class: 'game-stage-head' },
        h('strong', { text: 'مرحله ' + U.faNum(index + 1) }),
        h('div', { class: 'inline' },
          D.iconButton('up', 'جابه‌جایی به بالا', () => moveStage(index, -1), index === 0 ? 'is-disabled' : ''),
          D.iconButton('down', 'جابه‌جایی به پایین', () => moveStage(index, 1), index === form.stages.length - 1 ? 'is-disabled' : ''),
          D.iconButton('trash', 'حذف مرحله', () => {
            form.stages.splice(index, 1);
            renderStages();
            touch();
          })
        )
      );
    }

    function renderChoiceStage(stage, index, body) {
      const prompt = D.input({ value: stage.prompt || '', placeholder: 'متن پرسش' });
      prompt.addEventListener('input', () => { stage.prompt = prompt.value; touch(); });
      body.appendChild(D.field('پرسش *', prompt));
      const optionsHost = h('div', { class: 'game-options-editor' });
      stage.options = Array.isArray(stage.options) ? stage.options : ['', ''];
      stage.options.forEach((option, optionIndex) => {
        const row = h('div', { class: 'game-option-edit' });
        const radio = h('input', {
          type: 'radio',
          name: 'correct-' + index,
          checked: Number(stage.correctIndex) === optionIndex,
          'aria-label': 'گزینه درست',
          onchange: () => {
            stage.correctIndex = optionIndex;
            touch();
          }
        });
        const input = D.input({ value: option, placeholder: 'گزینه ' + U.faNum(optionIndex + 1) });
        input.addEventListener('input', () => { stage.options[optionIndex] = input.value; touch(); });
        row.appendChild(radio);
        row.appendChild(input);
        row.appendChild(D.iconButton('x', 'حذف گزینه', () => {
          if (stage.options.length <= 2) {
            D.toast('هر مرحله باید دست‌کم دو گزینه داشته باشد.', 'error');
            return;
          }
          stage.options.splice(optionIndex, 1);
          if (Number(stage.correctIndex) >= stage.options.length) stage.correctIndex = 0;
          renderStages();
          touch();
        }));
        optionsHost.appendChild(row);
      });
      body.appendChild(h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'گزینه‌ها (رادیو = پاسخ درست) *' }), optionsHost));
      body.appendChild(h('div', { class: 'btn-row' },
        D.button('افزودن گزینه', { variant: 'ghost', small: true, icon: 'plus', onclick: () => {
          if (stage.options.length >= 8) return;
          stage.options.push('');
          renderStages();
          touch();
        } })
      ));
      const points = D.input({ type: 'number', min: '0', max: '100', value: String(stage.points == null ? 1 : stage.points) });
      points.addEventListener('input', () => { stage.points = Number(points.value) || 0; touch(); });
      body.appendChild(D.field('امتیاز مرحله', points));
    }

    function renderBooleanStage(stage, index, body) {
      const prompt = D.input({ value: stage.prompt || '', placeholder: 'متن گزاره' });
      prompt.addEventListener('input', () => { stage.prompt = prompt.value; touch(); });
      body.appendChild(D.field('گزاره *', prompt));
      const correct = D.select([{ value: 'true', label: 'درست' }, { value: 'false', label: 'نادرست' }], stage.correct === false ? 'false' : 'true');
      correct.addEventListener('change', () => { stage.correct = correct.value === 'true'; touch(); });
      body.appendChild(D.field('پاسخ درست *', correct));
      const points = D.input({ type: 'number', min: '0', max: '100', value: String(stage.points == null ? 1 : stage.points) });
      points.addEventListener('input', () => { stage.points = Number(points.value) || 0; touch(); });
      body.appendChild(D.field('امتیاز مرحله', points));
    }

    function renderMatchingStage(stage, index, body) {
      const prompt = D.input({ value: stage.prompt || '', placeholder: 'راهنمای کوتاه (اختیاری)' });
      prompt.addEventListener('input', () => { stage.prompt = prompt.value; touch(); });
      body.appendChild(D.field('راهنما', prompt));
      stage.pairs = Array.isArray(stage.pairs) && stage.pairs.length ? stage.pairs : [{ left: '', right: '' }, { left: '', right: '' }];
      const pairsHost = h('div', { class: 'game-options-editor' });
      stage.pairs.forEach((pair, pairIndex) => {
        const left = D.input({ value: pair.left || '', placeholder: 'مورد سمت راست' });
        const right = D.input({ value: pair.right || '', placeholder: 'جفت درست' });
        left.addEventListener('input', () => { pair.left = left.value; touch(); });
        right.addEventListener('input', () => { pair.right = right.value; touch(); });
        pairsHost.appendChild(h('div', { class: 'game-pair-edit' },
          left,
          h('span', { class: 'muted', text: '←' }),
          right,
          D.iconButton('x', 'حذف جفت', () => {
            if (stage.pairs.length <= 2) {
              D.toast('بازی تطبیق به دست‌کم دو جفت نیاز دارد.', 'error');
              return;
            }
            stage.pairs.splice(pairIndex, 1);
            renderStages();
            touch();
          })
        ));
      });
      body.appendChild(h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'جفت‌ها *' }), pairsHost));
      body.appendChild(h('div', { class: 'btn-row' },
        D.button('افزودن جفت', { variant: 'ghost', small: true, icon: 'plus', onclick: () => {
          if (stage.pairs.length >= 10) return;
          stage.pairs.push({ left: '', right: '' });
          renderStages();
          touch();
        } })
      ));
      const points = D.input({ type: 'number', min: '0', max: '100', value: String(stage.points == null ? 2 : stage.points) });
      points.addEventListener('input', () => { stage.points = Number(points.value) || 0; touch(); });
      body.appendChild(D.field('امتیاز کل مرحله (میان جفت‌ها تقسیم می‌شود)', points));
    }

    function renderWordStage(stage, index, body) {
      const prompt = D.input({ value: stage.prompt || '', placeholder: 'سرنخ یا تعریف واژه' });
      prompt.addEventListener('input', () => { stage.prompt = prompt.value; touch(); });
      body.appendChild(D.field('سرنخ *', prompt));
      const answer = D.input({ value: stage.answer || '', placeholder: 'واژه درست' });
      answer.addEventListener('input', () => { stage.answer = answer.value; touch(); });
      body.appendChild(D.field('پاسخ درست *', answer));
      const accepted = D.input({ value: (stage.accepted || []).join('، '), placeholder: 'پاسخ‌های جایگزین با ویرگول' });
      accepted.addEventListener('input', () => {
        stage.accepted = accepted.value.split(/[،,]/).map((value) => value.trim()).filter(Boolean);
        touch();
      });
      body.appendChild(D.field('پاسخ‌های پذیرفته‌شده', accepted));
      const points = D.input({ type: 'number', min: '0', max: '100', value: String(stage.points == null ? 1 : stage.points) });
      points.addEventListener('input', () => { stage.points = Number(points.value) || 0; touch(); });
      body.appendChild(D.field('امتیاز مرحله', points));
    }

    function renderStages() {
      stagesHost.textContent = '';
      stagesHost.appendChild(h('div', { class: 'card-head' },
        h('h3', { text: 'مرحله‌های بازی' }),
        D.badge(U.faNum(form.stages.length) + ' مرحله', 'violet')
      ));
      if (!form.stages.length) {
        stagesHost.appendChild(D.emptyState('هنوز مرحله‌ای اضافه نشده است.', 'با دکمهٔ زیر نخستین مرحله را اضافه کنید.'));
      }
      form.stages.forEach((stage, index) => {
        const card = h('div', { class: 'card game-stage-editor' });
        card.appendChild(stageHeader(stage, index));
        const body = h('div');
        if (form.type === 'truefalse') renderBooleanStage(stage, index, body);
        else if (form.type === 'matching') renderMatchingStage(stage, index, body);
        else if (form.type === 'word') renderWordStage(stage, index, body);
        else renderChoiceStage(stage, index, body);
        card.appendChild(body);
        stagesHost.appendChild(card);
      });
      stagesHost.appendChild(h('div', { class: 'btn-row' },
        D.button('افزودن مرحله', { variant: 'secondary', icon: 'plus', onclick: () => {
          if (form.stages.length >= G.MAX_STAGES) return;
          form.stages.push(emptyStage(form.type));
          renderStages();
          touch();
        } })
      ));
    }

    // ------------------------------------------------------------- actions
    function currentGame() {
      return {
        type: form.type,
        title: form.title,
        description: form.description,
        grade: form.grade,
        subject: form.subject,
        chapter: form.chapter,
        topic: form.topic,
        difficulty: form.difficulty,
        instructions: form.instructions,
        estimatedMinutes: form.estimatedMinutes,
        coverImage: form.coverImage,
        settings: form.settings,
        content: { stages: form.stages }
      };
    }

    function showErrors(errors) {
      errorHost.textContent = '';
      errorHost.appendChild(h('div', { class: 'notice notice-error', role: 'alert' },
        h('strong', { text: 'بازی ذخیره نشد:' }),
        h('ul', null, errors.slice(0, 6).map((message) => h('li', { text: message })))
      ));
    }

    function preview() {
      const built = G.validateGame(currentGame());
      if (!built.ok) {
        showErrors(built.errors);
        return;
      }
      const snapshot = G.buildSnapshot(built.game);
      const studentView = G.toStudentSnapshot(snapshot);
      const saved = {};
      const attempt = {
        id: 'preview_' + Date.now(),
        attemptNumber: 1,
        startedAt: new Date().toISOString(),
        expiresAt: null,
        remainingSeconds: snapshot.settings.timeLimitSeconds > 0 ? snapshot.settings.timeLimitSeconds : null,
        game: studentView,
        answers: {}
      };
      const stub = {
        put: async (path, body) => {
          Object.assign(saved, body.answers || {});
          return { answers: saved };
        },
        post: async () => ({ duplicate: false, expired: false, status: 'submitted', result: G.gradeAttempt(snapshot, saved) })
      };
      const previewModal = D.modal({ title: 'پیش‌نمایش بازی', wide: true, footer: [D.button('بستن پیش‌نمایش', { variant: 'ghost', onclick: () => previewModal.close() })] });
      const previewHost = h('div', { class: 'game-preview' });
      previewModal.body.appendChild(previewHost);
      CM.gamePlayer.mount({
        host: previewHost,
        attempt: attempt,
        client: stub,
        onExit: () => previewModal.close(),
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
    }

    async function save(button) {
      const built = G.validateGame(currentGame());
      if (!built.ok) {
        showErrors(built.errors);
        return;
      }
      D.setBusy(button, true);
      try {
        const payload = built.game;
        const saved = original
          ? await client.patch('/games/' + original.id, payload)
          : await client.post('/workspaces/' + workspaceId + '/games', payload);
        writeDraft(draftKey, null);
        dirty = false;
        D.toast('بازی ذخیره شد.', 'success');
        modal.close();
        if (opts.onSaved) opts.onSaved(saved);
      } catch (error) {
        showErrors([error.message || 'ذخیرهٔ بازی انجام نشد.']);
      } finally {
        D.setBusy(button, false);
      }
    }

    const saveButton = D.button(original ? 'ذخیره تغییرات' : 'ذخیرهٔ بازی', { icon: 'check', onclick: () => save(saveButton) });
    const previewButton = D.button('پیش‌نمایش', { variant: 'secondary', icon: 'eye', onclick: preview });

    const body = h('div', { class: 'game-builder' },
      errorHost,
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'مشخصات بازی' })), metaHost),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'قواعد و تنظیمات' })), settingsHost),
      h('div', { class: 'card' }, stagesHost),
      h('div', { class: 'btn-row game-builder-actions' }, saveButton, previewButton,
        D.button('انصراف', { variant: 'ghost', onclick: () => modal.close() }))
    );
    modal.body.appendChild(body);

    renderMeta();
    refreshTaxonomy();
    renderSettings();
    renderStages();

    const draft = readDraft(draftKey);
    if (draft && draft.form && (!original || new Date(draft.savedAt).getTime() > new Date(original.updatedAt || 0).getTime())) {
      const notice = D.notice('یک پیش‌نویس ذخیره‌نشده از این بازی روی این دستگاه وجود دارد.', 'info');
      notice.appendChild(h('div', { class: 'btn-row' },
        D.button('بازیابی پیش‌نویس', { variant: 'secondary', small: true, onclick: () => {
          modal.close();
          open(Object.assign({}, opts, { draftForm: draft.form }));
          D.toast('پیش‌نویس محلی بازیابی شد.', 'success');
        } }),
        D.button('نادیده گرفتن', { variant: 'ghost', small: true, onclick: () => { writeDraft(draftKey, null); notice.remove(); } })
      ));
      body.insertBefore(notice, body.firstChild);
    }
  }

  CM.gameBuilder = { open };
})(typeof window !== 'undefined' ? window : globalThis);
