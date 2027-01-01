/*
 * Teacher workspace: exam list, exam builder, question bank and previews.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const T = CM.taxonomy;
  const h = D.h;

  const DRAFT_KEY = 'cmec_builder_draft_v1';

  function typeLabel(type) {
    return (S.QUESTION_TYPES[type] && S.QUESTION_TYPES[type].label) || type;
  }

  function subjectList(selected) {
    const ws = CM.Service.getWorkspace();
    const names = ws.subjects.map((s) => s.name);
    if (selected && names.indexOf(selected) < 0) names.push(selected);
    return names.map((name) => ({ value: name, label: name }));
  }

  /** «درست»/«نادرست» wording for one grouped true/false statement. */
  function statementAnswerLabel(correct) {
    if (correct === true) return 'درست';
    if (correct === false) return 'نادرست';
    return '—';
  }

  function answerKeyText(q) {
    if (q.type === 'mcq') return 'پاسخ صحیح: ' + ((q.options || [])[Number(q.correct)] || '—');
    if (q.type === 'multi') {
      const texts = (q.correctIndexes || []).map((index) => (q.options || [])[index]).filter(Boolean);
      return 'پاسخ‌های صحیح: ' + (texts.join(' / ') || '—');
    }
    if (q.type === 'tf') return 'پاسخ صحیح: ' + (CM.schema.tfAnswerSummary(q) || '—');
    if (q.type === 'matching') {
      return 'جفت‌ها: ' + ((q.pairs || []).map((pair) => pair.left + ' ← ' + pair.right).join('؛ ') || '—');
    }
    if (q.type === 'numeric') {
      const tolerance = Number(q.tolerance) || 0;
      return 'پاسخ صحیح: ' + U.faNum(q.numericAnswer) + (tolerance > 0 ? ' ± ' + U.faNum(tolerance) : '');
    }
    if (q.type === 'short' || q.type === 'fill') return 'پاسخ‌های پذیرفته‌شده: ' + ((q.acceptedAnswers || []).join(' / ') || q.accepted || '—');
    return 'تصحیح دستی توسط معلم';
  }

  function statusBadge(status) {
    if (status === 'published') return D.badge('منتشرشده', 'green');
    if (status === 'archived') return D.badge('بایگانی‌شده', 'gray');
    return D.badge('پیش‌نویس', 'orange');
  }

  // ------------------------------------------------------------ question form
  function openQuestionForm(options) {
    const opts = options || {};
    const q = opts.question || null;
    const state = {
      type: q ? q.type : 'mcq',
      // Formula sources survive editing; the form shows them one per line.
      formulas: q && Array.isArray(q.formulas) ? q.formulas.slice() : [],
      options: q && q.options && q.options.length ? q.options.slice() : ['', '', '', ''],
      correct: q && Number.isInteger(Number(q.correct)) ? Number(q.correct) : 0,
      correctIndexes: q && Array.isArray(q.correctIndexes) ? q.correctIndexes.slice() : [],
      tfCorrect: q ? q.correct === true : true,
      // A grouped true/false question's statements are edited in the question
      // bank; the exam builder carries them through unchanged.
      statements: q && Array.isArray(q.statements)
        ? q.statements.filter((row) => row && row.id).map((row) => ({
          id: row.id,
          text: row.text || '',
          correct: row.correct === true ? true : row.correct === false ? false : null,
          points: Number(row.points) || 0
        }))
        : [],
      pairs: q && Array.isArray(q.pairs) && q.pairs.length
        ? q.pairs.map((pair) => ({ id: pair.id || '', left: pair.left || '', right: pair.right || '' }))
        : [{ id: '', left: '', right: '' }, { id: '', left: '', right: '' }],
      shuffleRight: q ? q.shuffleRight === true : false,
      numericAnswer: q && q.numericAnswer != null ? String(q.numericAnswer) : '',
      tolerance: q && q.tolerance != null ? String(q.tolerance) : '0',
      caseSensitive: q ? q.caseSensitive === true : false,
      accepted: q ? ((q.acceptedAnswers && q.acceptedAnswers.length ? q.acceptedAnswers : [q.accepted || '']).filter(Boolean).join('\n')) : ''
    };
    const text = D.textarea({ value: q ? q.text : '', rows: 3, placeholder: 'متن کامل سؤال…' });
    const ws = CM.Service.getWorkspace();
    const catalog = T.workspaceCatalog(ws, CM.Service.listQuestions({}));
    const defaults = opts.defaults || {};
    const taxonomy = CM.taxonomyFields.create({
      catalog: catalog,
      values: {
        grade: q ? q.grade : defaults.grade || '',
        subject: q ? q.subject : defaults.subject || '',
        chapter: q ? q.chapter : '',
        topic: q ? q.topic : ''
      },
      requireGradeSubject: true,
      onAddTopic: (name, subjectName) => {
        const canonical = CM.Service.saveTopic(subjectName, name);
        T.addLocalTopic(subjectName, canonical, catalog);
        return canonical;
      }
    });
    const type = D.select(Object.keys(S.QUESTION_TYPES).map((key) => ({ value: key, label: S.QUESTION_TYPES[key].label })), state.type);
    const difficulty = D.select(S.DIFFICULTIES.map((d) => ({ value: d, label: d })), q ? q.difficulty : 'آسان');
    const skill = D.input({ value: q ? q.skill : '', placeholder: 'هدف یادگیری (اختیاری)' });
    const tags = D.input({ value: q && q.tags ? q.tags.join('، ') : '', placeholder: 'با ویرگول جدا کنید' });
    const explanation = D.textarea({ value: q ? q.explanation || '' : '', rows: 2, placeholder: 'توضیح پاسخ برای معلم (اختیاری)' });
    const mediaUrl = D.input({ value: q ? q.mediaUrl || '' : '', placeholder: 'نشانی تصویر با https:// (اختیاری)', dir: 'ltr' });
    const formulas = D.textarea({ value: state.formulas.join('\n'), rows: 2, placeholder: 'هر فرمول LaTeX در یک خط (اختیاری)' });
    formulas.setAttribute('dir', 'ltr');
    formulas.addEventListener('input', () => {
      state.formulas = formulas.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    });
    const typeArea = h('div');
    const errorHost = h('div');

    function renderTypeArea() {
      typeArea.textContent = '';
      if (state.type === 'mcq' || state.type === 'multi') {
        const multi = state.type === 'multi';
        const optionHost = h('div');
        state.options.forEach((value, index) => {
          const inputEl = D.input({ value: value, placeholder: 'گزینه ' + U.faNum(index + 1) });
          inputEl.addEventListener('input', () => {
            state.options[index] = inputEl.value;
            if (!multi) renderCorrectSelect();
          });
          const remove = D.iconButton('trash', 'حذف گزینه', () => {
            if (state.options.length <= 2) {
              D.toast('هر سؤال گزینه‌ای حداقل دو گزینه دارد.', 'error');
              return;
            }
            state.options.splice(index, 1);
            if (state.correct >= state.options.length) state.correct = 0;
            state.correctIndexes = state.correctIndexes
              .filter((item) => item !== index)
              .map((item) => (item > index ? item - 1 : item));
            renderTypeArea();
          }, 'danger');
          remove.disabled = state.options.length <= 2;
          if (multi) {
            const check = h('input', { type: 'checkbox', checked: state.correctIndexes.indexOf(index) >= 0 });
            check.setAttribute('aria-label', 'گزینه صحیح ' + U.faNum(index + 1));
            check.addEventListener('change', () => {
              if (check.checked) {
                if (state.correctIndexes.indexOf(index) < 0) state.correctIndexes.push(index);
              } else {
                state.correctIndexes = state.correctIndexes.filter((item) => item !== index);
              }
              state.correctIndexes.sort((a, b) => a - b);
            });
            optionHost.appendChild(h('div', { class: 'inline', style: { marginBottom: '7px', flexWrap: 'wrap' } },
              inputEl,
              h('label', { class: 'inline tiny', style: { gap: '5px', minHeight: '44px' } }, check, h('span', { text: 'پاسخ صحیح' })),
              remove
            ));
          } else {
            optionHost.appendChild(h('div', { class: 'inline', style: { marginBottom: '7px' } }, inputEl, remove));
          }
        });
        const correctSelect = D.select([], '');
        function renderCorrectSelect() {
          correctSelect.textContent = '';
          state.options.forEach((opt, index) => {
            const option = document.createElement('option');
            option.value = String(index);
            option.textContent = 'گزینه ' + U.faNum(index + 1) + (opt ? ' — ' + opt.slice(0, 30) : '');
            if (index === state.correct) option.selected = true;
            correctSelect.appendChild(option);
          });
        }
        if (!multi) {
          renderCorrectSelect();
          correctSelect.addEventListener('change', () => {
            state.correct = Number(correctSelect.value);
          });
        }
        D.append(typeArea, [
          h('div', { class: 'field' }, h('span', { class: 'field-label', text: multi ? 'گزینه‌ها و پاسخ‌های صحیح *' : 'گزینه‌ها' }), optionHost,
            D.button('افزودن گزینه', { variant: 'ghost', small: true, icon: 'plus', onclick: () => {
              if (state.options.length >= S.LIMITS.maxOptions) {
                D.toast('حداکثر ' + U.faNum(S.LIMITS.maxOptions) + ' گزینه مجاز است.', 'error');
                return;
              }
              state.options.push('');
              renderTypeArea();
            } })
          ),
          multi
            ? D.notice('همه گزینه‌های صحیح را علامت بزنید. نمره‌دهی پیش‌فرض «همه یا هیچ» است: فقط تطابق کامل مجموعه پاسخ‌ها نمره می‌گیرد.', 'info')
            : D.field('گزینه صحیح', correctSelect)
        ]);
      } else if (state.type === 'tf') {
        // A grouped question is edited statement by statement right here: the
        // exam keeps its own copy of the statements, so an edit made in the
        // builder never reaches the question in the bank. The shared editor
        // applies the same 3–6 count and mark rules as the bank and the server.
        const single = D.select([{ value: 'true', label: 'درست' }, { value: 'false', label: 'نادرست' }], state.tfCorrect ? 'true' : 'false');
        single.addEventListener('change', () => {
          state.tfCorrect = single.value === 'true';
        });
        const editor = CM.statementEditor.create({
          statements: state.statements,
          points: Number(opts.question && opts.question.points) || 1,
          // The exam's mark wins over the bank's, so the statements are spread
          // over it here instead of reporting a mismatch the teacher can not fix.
          alignToPoints: true,
          onChange: (rows) => {
            state.statements = rows.slice();
            // A grouped question's own statements carry the key, so the single
            // boolean answer only applies while there are none.
            single.disabled = rows.length > 0;
          }
        });
        single.disabled = state.statements.length > 0;
        D.append(typeArea, [
          h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'گزاره‌ها و پاسخ‌ها *' }), editor.el),
          D.notice('گزاره‌ها فقط روی همین آزمون اثر دارند؛ ویرایش آن‌ها سؤال بانک را تغییر نمی‌دهد.', 'info'),
          D.field('پاسخ صحیح (سؤال تک‌گزاره‌ای)', single)
        ]);
      } else if (state.type === 'matching') {
        const pairHost = h('div');
        state.pairs.forEach((pair, index) => {
          const left = D.input({ value: pair.left, placeholder: 'مورد ستون اول ' + U.faNum(index + 1) });
          const right = D.input({ value: pair.right, placeholder: 'پاسخ ستون دوم ' + U.faNum(index + 1) });
          left.addEventListener('input', () => {
            pair.left = left.value;
          });
          right.addEventListener('input', () => {
            pair.right = right.value;
          });
          const tools = h('div', { class: 'inline' },
            D.iconButton('up', 'انتقال به بالا', () => {
              if (index === 0) return;
              const moved = state.pairs.splice(index, 1)[0];
              state.pairs.splice(index - 1, 0, moved);
              renderTypeArea();
            }),
            D.iconButton('down', 'انتقال به پایین', () => {
              if (index === state.pairs.length - 1) return;
              const moved = state.pairs.splice(index, 1)[0];
              state.pairs.splice(index + 1, 0, moved);
              renderTypeArea();
            }),
            D.iconButton('trash', 'حذف جفت', () => {
              if (state.pairs.length <= 2) {
                D.toast('سؤال تطبیق باید حداقل دو جفت داشته باشد.', 'error');
                return;
              }
              state.pairs.splice(index, 1);
              renderTypeArea();
            }, 'danger')
          );
          pairHost.appendChild(h('div', { class: 'inline', style: { marginBottom: '8px', alignItems: 'stretch', flexWrap: 'wrap' } },
            h('span', { class: 'q-num', text: U.faNum(index + 1) }),
            left,
            right,
            tools
          ));
        });
        const shuffle = h('input', { type: 'checkbox', checked: state.shuffleRight });
        shuffle.addEventListener('change', () => {
          state.shuffleRight = shuffle.checked;
        });
        D.append(typeArea, [
          h('div', { class: 'field' }, h('span', { class: 'field-label', text: 'جفت‌های تطبیق *' }), pairHost,
            D.button('افزودن جفت', { variant: 'ghost', small: true, icon: 'plus', onclick: () => {
              if (state.pairs.length >= 12) {
                D.toast('حداکثر ۱۲ جفت در هر سؤال مجاز است.', 'error');
                return;
              }
              state.pairs.push({ id: '', left: '', right: '' });
              renderTypeArea();
            } })
          ),
          h('label', { class: 'inline tiny', style: { gap: '6px', minHeight: '44px' } }, shuffle,
            h('span', { text: 'ترتیب ستون دوم هنگام نمایش برای دانش‌آموز تصادفی شود.' })
          )
        ]);
      } else if (state.type === 'numeric') {
        const expected = D.input({ value: state.numericAnswer, dir: 'ltr', inputmode: 'decimal', placeholder: 'مثلاً 3.14' });
        expected.addEventListener('input', () => {
          state.numericAnswer = expected.value;
        });
        const tolerance = D.input({ value: state.tolerance, dir: 'ltr', inputmode: 'decimal', placeholder: '۰' });
        tolerance.addEventListener('input', () => {
          state.tolerance = tolerance.value;
        });
        D.append(typeArea, [
          h('div', { class: 'form-grid' },
            D.field('پاسخ عددی صحیح *', expected, 'اعداد فارسی و عربی و جداکننده اعشاری «٫» نیز پذیرفته می‌شوند.'),
            D.field('خطای مجاز', tolerance, 'اگر صفر باشد فقط مقدار دقیق پذیرفته می‌شود.')
          )
        ]);
      } else if (state.type === 'short' || state.type === 'fill') {
        const accepted = D.textarea({ value: state.accepted, rows: 3, placeholder: 'هر پاسخ پذیرفته‌شده در یک خط (مثلاً: ۱۲ و 12)' });
        accepted.addEventListener('input', () => {
          state.accepted = accepted.value;
        });
        const caseSensitive = h('input', { type: 'checkbox', checked: state.caseSensitive });
        caseSensitive.addEventListener('change', () => {
          state.caseSensitive = caseSensitive.checked;
        });
        D.append(typeArea, [
          D.field('پاسخ‌های پذیرفته‌شده *', accepted, 'برای تصحیح خودکار حداقل یک پاسخ لازم است. فاصله‌ها، ی/ك عربی و اعداد فارسی/عربی به‌صورت خودکار یکسان‌سازی می‌شوند.'),
          h('label', { class: 'inline tiny', style: { gap: '6px', minHeight: '44px' } }, caseSensitive,
            h('span', { text: 'مقایسه به بزرگی و کوچکی حروف انگلیسی حساس باشد.' })
          )
        ]);
      } else {
        typeArea.appendChild(D.notice('این سؤال پس از ارسال، توسط معلم و با نمره‌دهی دستی تصحیح می‌شود.', 'info'));
      }
    }

    type.addEventListener('change', () => {
      state.type = type.value;
      renderTypeArea();
    });
    renderTypeArea();

    const m = D.modal({
      title: opts.title || (q ? 'ویرایش سؤال' : 'سؤال جدید'),
      subtitle: opts.subtitle || 'این سؤال به‌صورت نسخه مستقل در آزمون ذخیره می‌شود و تغییرات بعدی بانک روی آن اثر ندارد.',
      wide: true,
      footer: [
        D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
        D.button(opts.submitLabel || 'ذخیره سؤال', {
          onclick: () => {
            errorHost.textContent = '';
            const taxValues = taxonomy.values();
            const input = {
              text: text.value,
              subject: taxValues.subject,
              grade: taxValues.grade,
              type: type.value,
              difficulty: difficulty.value,
              chapter: taxValues.chapter,
              topic: taxValues.topic,
              skill: skill.value,
              tags: tags.value,
              explanation: explanation.value,
              mediaUrl: mediaUrl.value,
              formulas: state.formulas,
              options: state.options,
              correct: type.value === 'mcq' ? state.correct : state.tfCorrect,
              correctIndexes: state.correctIndexes,
              // A grouped true/false question keeps the statements it was
              // opened with; a plain true/false question sends none. The mark
              // travels with them because each statement carries its own share
              // and their sum must stay equal to the question's mark.
              statements: state.statements,
              points: q ? q.points : undefined,
              pairs: state.pairs,
              shuffleRight: state.shuffleRight,
              numericAnswer: state.numericAnswer,
              tolerance: state.tolerance,
              caseSensitive: state.caseSensitive,
              acceptedAnswers: state.accepted.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
            };
            const draft = S.normalizeQuestionDraft(input);
            const errors = S.validateQuestionDraft(draft);
            if (!draft.grade) errors.unshift('پایه تحصیلی را انتخاب کنید.');
            if (!draft.subject) errors.unshift('درس را انتخاب کنید.');
            if (draft.mediaUrl && !/^https?:\/\//i.test(draft.mediaUrl)) {
              errors.push('نشانی تصویر باید با http:// یا https:// شروع شود.');
            }
            if (errors.length) {
              errors.forEach((message) => errorHost.appendChild(D.notice(message, 'error')));
              return;
            }
            try {
              opts.onSubmit(draft, m);
            } catch (err) {
              errorHost.appendChild(D.notice(err.message || 'ذخیره سؤال انجام نشد.', 'error'));
            }
          }
        })
      ]
    });
    D.append(m.body, [
      errorHost,
      D.field('متن سؤال *', text),
      h('div', { class: 'form-grid' },
        D.field('نوع سؤال', type),
        D.field('سطح دشواری', difficulty)
      ),
      taxonomy.el,
      typeArea,
      h('div', { class: 'form-grid' },
        D.field('مهارت / هدف یادگیری', skill),
        D.field('برچسب‌ها', tags)
      ),
      D.field('نشانی تصویر سؤال', mediaUrl, 'تصویر از نشانی امن https بارگذاری می‌شود؛ فایل محلی در نسخه مستقل ذخیره نمی‌شود.'),
      D.field('فرمول‌ها (LaTeX)', formulas, 'هر فرمول در یک خط؛ متن اصلی حفظ می‌شود و در بانک، آزمون و پنل دانش‌آموز نمایش داده می‌شود.'),
      D.field('توضیح پاسخ', explanation)
    ]);
  }

  // ---------------------------------------------------------------- previews
  function renderPreview(exam) {
    const wrap = h('div');
    if (exam.instructions) wrap.appendChild(D.notice(exam.instructions, 'info'));
    const meta = h('div', { class: 'chip-row', style: { marginBottom: '14px' } },
      D.badge(exam.subject || '—', 'gray'),
      D.badge(exam.grade || '—', 'gray'),
      D.badge(U.faNum((exam.questions || []).length) + ' سؤال', 'violet'),
      D.badge(U.durationLabel(exam.duration), 'gray')
    );
    wrap.appendChild(meta);
    (exam.questions || []).forEach((q, index) => {
      const block = h('div', { class: 'question-preview' });
      block.appendChild(D.mathText(U.faNum(index + 1) + '. ' + q.text + '  (' + U.faNum(q.points) + ' نمره)', { class: 'question-preview-title math-text' }));
      D.append(block, D.formulas(q));
      if (q.mediaUrl) {
        block.appendChild(h('img', {
          src: q.mediaUrl,
          alt: 'تصویر سؤال ' + U.faNum(index + 1),
          referrerpolicy: 'no-referrer',
          style: { maxWidth: '100%', borderRadius: '10px', marginBottom: '10px' },
          loading: 'lazy'
        }));
      }
      const assets = D.assetGallery(q.assets, { alt: 'تصویر سؤال ' + U.faNum(index + 1) });
      if (assets) block.appendChild(assets);
      const statements = q.type === 'tf' && Array.isArray(q.statements)
        ? q.statements.filter((row) => row && row.id)
        : [];
      if (statements.length) {
        // A grouped true/false question is answered statement by statement, so
        // the preview lists them with a «درست / نادرست» hint each instead of
        // the two options of a plain question.
        statements.forEach((statement, statementIndex) => {
          block.appendChild(h('div', { class: 'option-preview' },
            h('span', { class: 'letter', text: U.faNum(statementIndex + 1) }),
            D.mathText(statement.text + ' — درست / نادرست', { tag: 'span', class: 'math-text' })
          ));
        });
      } else if (q.type === 'mcq' || q.type === 'multi' || q.type === 'tf') {
        const opts = q.type === 'tf' ? ['درست', 'نادرست'] : q.options || [];
        opts.forEach((opt, i) => {
          block.appendChild(h('div', { class: 'option-preview' },
            // Options are numbered from ۱, matching the teacher form and the
            // student runner; true/false keeps its ✓/✗ marks.
            h('span', { class: 'letter', text: q.type === 'tf' ? (i === 0 ? '✓' : '✗') : U.faNum(i + 1) }),
            D.mathText(opt, { tag: 'span', class: 'option-text math-text' })
          ));
        });
      } else if (q.type === 'matching') {
        const rightOptions = (q.pairs || []).map((pair) => pair.right);
        if (q.shuffleRight) {
          for (let i = rightOptions.length - 1; i > 0; i -= 1) {
            const j = Math.floor(Math.random() * (i + 1));
            const tmp = rightOptions[i];
            rightOptions[i] = rightOptions[j];
            rightOptions[j] = tmp;
          }
        }
        block.appendChild(h('div', { class: 'small muted', style: { marginBottom: '6px' }, text: 'ستون اول' }));
        (q.pairs || []).forEach((pair) => {
          block.appendChild(h('div', { class: 'option-preview' }, h('span', { class: 'letter', text: '؟' }), h('span', { text: pair.left })));
        });
        block.appendChild(h('div', { class: 'small muted', style: { margin: '8px 0 6px' }, text: 'گزینه‌های ستون دوم' }));
        rightOptions.forEach((text) => {
          block.appendChild(h('div', { class: 'option-preview' }, h('span', { class: 'letter', text: '↔' }), h('span', { text: text })));
        });
      } else if (q.type === 'essay') {
        block.appendChild(h('div', { class: 'option-preview', style: { color: '#8b98ae' } }, 'پاسخ تشریحی — تصحیح توسط معلم'));
      } else if (q.type === 'numeric') {
        block.appendChild(h('div', { class: 'option-preview', style: { color: '#8b98ae' } }, 'کادر پاسخ عددی'));
      } else {
        block.appendChild(h('div', { class: 'option-preview', style: { color: '#8b98ae' } }, 'کادر پاسخ کوتاه'));
      }
      wrap.appendChild(block);
    });
    return wrap;
  }

  function openExamPreview(exam) {
    const m = D.modal({
      title: 'پیش‌نمایش دانش‌آموز — ' + exam.title,
      subtitle: 'این نمایش دقیقاً همان چیزی است که دانش‌آموز می‌بیند؛ پاسخنامه و توضیح معلم نمایش داده نمی‌شود.',
      wide: true,
      footer: [D.button('بستن', { variant: 'ghost', onclick: () => m.close() })]
    });
    D.append(m.body, renderPreview(exam));
  }

  // ----------------------------------------------------------------- builder
  function blankDraft() {
    const ws = CM.Service.getWorkspace();
    return {
      examId: null,
      title: '',
      subject: ws.subjects[0] ? ws.subjects[0].name : '',
      grade: 'ششم',
      chapter: '',
      topic: '',
      type: 'practice',
      duration: 20,
      instructions: '',
      status: 'draft',
      questions: []
    };
  }

  function loadDraft(params) {
    if (params && params.id) {
      const exam = CM.Service.getExam(params.id);
      if (!exam) return null;
      return {
        examId: exam.id,
        title: exam.title,
        subject: exam.subject,
        grade: exam.grade,
        chapter: exam.chapter || '',
        topic: exam.topic || '',
        type: exam.type,
        duration: Number(exam.duration) || 0,
        instructions: exam.instructions || '',
        status: exam.status === 'archived' ? 'draft' : exam.status,
        questions: U.deepClone(exam.questions || [])
      };
    }
    try {
      const raw = root.sessionStorage.getItem(DRAFT_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.questions)) return parsed;
      }
    } catch (err) {
      /* ignore corrupt draft */
    }
    return blankDraft();
  }

  function persistDraft(draft) {
    try {
      root.sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch (err) {
      /* draft persistence is best-effort */
    }
  }

  function clearDraft() {
    try {
      root.sessionStorage.removeItem(DRAFT_KEY);
    } catch (err) {
      /* ignore */
    }
  }

  function appendBankQuestionsToDraft(questions) {
    const draft = loadDraft({});
    let added = 0;
    let skipped = 0;
    questions.forEach((q) => {
      if (draft.questions.some((x) => x.sourceQuestionId === q.id)) {
        skipped += 1;
        return;
      }
      draft.questions.push(S.snapshotFromBankQuestion(q, Number(q.points) || 1));
      added += 1;
    });
    persistDraft(draft);
    if (added) {
      D.toast(U.faNum(added) + ' سؤال به آزمون‌ساز اضافه شد' + (skipped ? ' · ' + U.faNum(skipped) + ' تکراری رد شد' : '') + '.');
      CM.shell.navigate(draft.examId ? 'builder/' + draft.examId : 'builder');
    } else {
      D.toast('همه سؤال‌های انتخاب‌شده از قبل در آزمون‌ساز وجود دارند.', 'error');
    }
  }

  CM.views.builder = {
    render(container, params) {
      const draft = loadDraft(params);
      if (!draft) {
        container.appendChild(D.pageHead('آزمون‌ساز', 'آزمون موردنظر پیدا نشد.'));
        container.appendChild(D.emptyState('این آزمون پیدا نشد', 'ممکن است حذف شده باشد.', D.button('بازگشت به آزمون‌ها', { onclick: () => CM.shell.navigate('exams') })));
        return;
      }
      const isEditing = !!draft.examId;

      container.appendChild(D.pageHead(
        isEditing ? 'ویرایش آزمون' : 'آزمون‌ساز',
        'مشخصات آزمون را کامل کنید، سؤال‌ها را اضافه و مرتب کنید، سپس پیش‌نویس ذخیره یا آزمون را منتشر کنید.',
        [
          D.button('پیش‌نمایش دانش‌آموز', { variant: 'ghost', icon: 'eye', onclick: () => preview() }),
          D.button('بازگشت به فهرست', { variant: 'ghost', icon: 'arrowRight', onclick: () => CM.shell.navigate('exams') })
        ]
      ));

      const errorHost = h('div');
      container.appendChild(errorHost);

      const title = D.input({ value: draft.title, placeholder: 'مثلاً آزمون فصل کسرها', required: true });
      const subject = D.select(subjectList(draft.subject), draft.subject);
      const grade = D.select(S.GRADES.map((g) => ({ value: g, label: g })), draft.grade);
      const type = D.select(Object.keys(S.EXAM_TYPES).map((k) => ({ value: k, label: S.EXAM_TYPES[k] })), draft.type);
      const duration = D.input({ type: 'number', min: '0', max: '1440', step: '1', value: String(draft.duration), dir: 'ltr' });
      const chapter = D.input({ value: draft.chapter, placeholder: 'مثلاً فصل ۲' });
      const topic = D.input({ value: draft.topic, placeholder: 'مثلاً کسرهای متعارفی' });
      const instructions = D.textarea({ value: draft.instructions, rows: 3, placeholder: 'راهنمای دانش‌آموز پیش از شروع آزمون…' });
      const statusSelect = D.select([{ value: 'draft', label: 'پیش‌نویس' }, { value: 'published', label: 'منتشرشده' }], draft.status);

      function bind(inputEl, key, transform) {
        inputEl.addEventListener('input', () => {
          draft[key] = transform ? transform(inputEl.value) : inputEl.value;
          persistDraft(draft);
          renderSummary();
        });
        inputEl.addEventListener('change', () => {
          draft[key] = transform ? transform(inputEl.value) : inputEl.value;
          persistDraft(draft);
          renderSummary();
        });
      }
      bind(title, 'title');
      bind(subject, 'subject');
      bind(grade, 'grade');
      bind(type, 'type');
      bind(duration, 'duration', (v) => Math.max(0, Number(v) || 0));
      bind(chapter, 'chapter');
      bind(topic, 'topic');
      bind(instructions, 'instructions');
      bind(statusSelect, 'status');

      const metaCard = h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: '۱. مشخصات آزمون' })),
        D.field('عنوان آزمون *', title),
        h('div', { class: 'form-grid' }, D.field('درس', subject), D.field('پایه', grade), D.field('نوع آزمون', type), D.field('مدت زمان (دقیقه)', duration, 'صفر یعنی بدون محدودیت زمانی.')),
        h('div', { class: 'form-grid' }, D.field('فصل', chapter), D.field('مبحث', topic)),
        D.field('راهنمای آزمون', instructions)
      );

      const questionsHost = h('div');
      const questionCard = h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: '۲. سؤال‌های آزمون' }),
          h('div', { class: 'btn-row' },
            D.button('سؤال جدید', { variant: 'secondary', small: true, icon: 'plus', onclick: () => addNewQuestion() }),
            D.button('افزودن از بانک', { variant: 'ghost', small: true, icon: 'bank', onclick: () => openBankPicker() })
          )
        ),
        questionsHost
      );

      const summaryHost = h('div');
      const sideCard = h('div', { class: 'card', style: { position: 'sticky', top: '88px' } },
        h('div', { class: 'card-head' }, h('h3', { text: '۳. جمع‌بندی و ذخیره' })),
        summaryHost,
        D.field('وضعیت آزمون', statusSelect),
        h('div', { class: 'btn-row' },
          D.button('ذخیره پیش‌نویس', { variant: 'secondary', onclick: () => save('draft') }),
          D.button('انتشار آزمون', { icon: 'publish', onclick: () => save('published') })
        ),
        h('div', { class: 'btn-row', style: { marginTop: '8px' } },
          D.button('پیش‌نمایش', { variant: 'ghost', small: true, icon: 'eye', onclick: () => preview() }),
          D.button(isEditing ? 'حذف تغییرات' : 'پاک‌کردن فرم', { variant: 'ghost', small: true, icon: 'refresh', onclick: reset })
        ),
        h('p', { class: 'small muted', style: { marginTop: '12px', lineHeight: '1.9' }, text: 'نمره کل آزمون برابر مجموع بارم سؤال‌هاست و پیش از انتشار بررسی می‌شود. سؤال‌های افزوده‌شده از بانک، نسخه ثابت دارند.' })
      );

      const layout = h('div', { class: 'builder-layout' }, h('div', null, metaCard, questionCard), h('div', null, sideCard));
      container.appendChild(layout);

      function renderQuestions() {
        questionsHost.textContent = '';
        if (!draft.questions.length) {
          questionsHost.appendChild(D.emptyState(
            'هنوز سؤالی اضافه نشده است',
            'می‌توانید سؤال تازه بسازید یا از بانک سؤال انتخاب کنید. آزمون بدون سؤال قابل انتشار نیست.',
            h('div', { class: 'btn-row', style: { justifyContent: 'center' } },
              D.button('سؤال جدید', { small: true, onclick: () => addNewQuestion() }),
              D.button('افزودن از بانک', { variant: 'ghost', small: true, onclick: () => openBankPicker() })
            )
          ));
          renderSummary();
          return;
        }
        draft.questions.forEach((q, index) => {
          const points = D.input({ type: 'number', min: '0.25', max: '100', step: '0.25', value: String(q.points), dir: 'ltr', class: 'input' });
          points.setAttribute('aria-label', 'بارم سؤال ' + U.faNum(index + 1));
          points.addEventListener('change', () => {
            const value = Number(points.value);
            if (!Number.isFinite(value) || value <= 0) {
              D.toast('بارم سؤال باید بیشتر از صفر باشد.', 'error');
              points.value = String(q.points);
              return;
            }
            q.points = U.roundTo(value, 2);
            // A grouped question's statements follow the exam's own mark, so
            // they always add up to the mark this exam scores — the same rule
            // the server applies when it publishes the snapshot.
            if (Array.isArray(q.statements) && q.statements.length) {
              q.statements = S.rescaleStatements(q.statements, q.points);
            }
            persistDraft(draft);
            renderQuestions();
          });
          const row = h('div', { class: 'builder-q' },
            h('span', { class: 'q-num', text: U.faNum(index + 1) }),
            h('div', { class: 'q-main' },
              h('b', { text: q.text }),
              D.formulas(q),
              h('small', { text: typeLabel(q.type) + ' · ' + (q.difficulty || '—') + (q.sourceQuestionId ? ' · از بانک (نسخه ' + U.faNum(q.sourceVersion || 1) + ')' : ' · سؤال اختصاصی آزمون') }),
              h('span', { class: 'answer-key', text: answerKeyText(q) })
            ),
            h('div', { class: 'q-score' }, points),
            h('div', { class: 'q-tools' },
              D.iconButton('up', 'انتقال به بالا', () => move(index, -1)),
              D.iconButton('down', 'انتقال به پایین', () => move(index, 1)),
              D.iconButton('edit', 'ویرایش سؤال', () => editQuestion(index)),
              D.iconButton('trash', 'حذف از آزمون', () => removeQuestion(index), 'danger')
            )
          );
          questionsHost.appendChild(row);
        });
        renderSummary();
      }

      function move(index, delta) {
        const target = index + delta;
        if (target < 0 || target >= draft.questions.length) return;
        const item = draft.questions.splice(index, 1)[0];
        draft.questions.splice(target, 0, item);
        persistDraft(draft);
        renderQuestions();
      }

      function removeQuestion(index) {
        const q = draft.questions[index];
        D.confirmDialog({
          title: 'حذف سؤال از آزمون',
          message: 'سؤال «' + q.text.slice(0, 60) + '» از این آزمون حذف شود؟',
          detail: 'نسخه اصلی در بانک سؤال تغییر نمی‌کند.',
          danger: true,
          confirmText: 'حذف از آزمون'
        }).then((ok) => {
          if (!ok) return;
          draft.questions.splice(index, 1);
          persistDraft(draft);
          renderQuestions();
          D.toast('سؤال از آزمون حذف شد.');
        });
      }

      function addNewQuestion() {
        openQuestionForm({
          title: 'سؤال جدید برای این آزمون',
          submitLabel: 'افزودن به آزمون',
          defaults: { grade: draft.grade, subject: draft.subject },
          onSubmit: (question, m) => {
            const snapshot = S.normalizeExamQuestion(Object.assign({}, question, { id: S.newId('examq'), points: 1 }), draft.questions.length);
            draft.questions.push(snapshot);
            persistDraft(draft);
            m.close();
            renderQuestions();
            D.toast('سؤال به آزمون اضافه شد.');
          }
        });
      }

      function editQuestion(index) {
        const current = draft.questions[index];
        openQuestionForm({
          question: current,
          title: 'ویرایش سؤال آزمون',
          subtitle: 'ویرایش روی همین نسخه آزمون اثر می‌گذارد؛ پاسخ‌برگ‌های ثبت‌شده قبلی تغییر نمی‌کنند.',
          submitLabel: 'ذخیره تغییرات',
          onSubmit: (question, m) => {
            draft.questions[index] = Object.assign({}, current, question, {
              id: current.id,
              sourceQuestionId: current.sourceQuestionId || null,
              sourceVersion: current.sourceVersion || null
            });
            persistDraft(draft);
            m.close();
            renderQuestions();
            D.toast('سؤال آزمون به‌روزرسانی شد.');
          }
        });
      }

      function openBankPicker() {
        const bank = CM.Service.listQuestions({});
        const catalog = T.workspaceCatalog(CM.Service.getWorkspace(), bank);
        const selected = new Map();
        const view = { page: 1, sort: 'newest' };
        const PAGE = 20;
        const listHost = h('div', { class: 'bank-picker-list' });
        const pagerHost = h('div');
        const selectedHost = h('div', { class: 'selected-list' });
        const countBadge = D.badge('۰ انتخاب', 'violet');
        const status = h('span', { class: 'muted small' });
        const addBtn = D.button('افزودن به آزمون', { disabled: true, onclick: () => addSelected() });
        let filters = null;

        const search = D.input({ placeholder: 'جست‌وجو در متن، مبحث یا برچسب…', class: 'input search-input' });
        const type = D.select([{ value: '', label: 'همه نوع‌ها' }].concat(Object.keys(S.QUESTION_TYPES).map((key) => ({ value: key, label: S.QUESTION_TYPES[key].label }))), '');
        const difficulty = D.select([{ value: '', label: 'همه سطوح' }].concat(S.DIFFICULTIES.map((value) => ({ value: value, label: value }))), '');

        function values() {
          return Object.assign({}, filters ? filters.values() : {}, {
            search: search.value.trim(),
            type: type.value,
            difficulty: difficulty.value
          });
        }

        function ready() {
          const v = values();
          return !!(v.grade && v.subject);
        }

        function pickerRow(row) {
          const already = draft.questions.some((x) => x.sourceQuestionId === row.id);
          const checked = selected.has(row.id) || already;
          const check = h('input', { type: 'checkbox', checked: checked, disabled: already, 'aria-label': 'انتخاب سؤال' });
          check.addEventListener('change', () => {
            if (check.checked) selected.set(row.id, row);
            else selected.delete(row.id);
            drawSelection();
            drawList();
          });
          const meta = [typeLabel(row.type), row.grade, row.subject, row.chapter].filter(Boolean).join(' • ');
          return h(
            'label',
            { class: 'bank-pick' + (checked ? ' is-selected' : '') },
            check,
            h(
              'div',
              { class: 'grow' },
              h('b', { text: row.text }),
              h('small', { text: meta }),
              h(
                'div',
                { class: 'pick-meta' },
                already ? D.badge('در این آزمون', 'green') : null,
                row.difficulty ? D.badge(row.difficulty, 'gray') : null,
                D.badge(U.faNum(row.points || 1) + ' نمره', 'violet')
              )
            )
          );
        }

        function drawSelection() {
          const size = selected.size;
          countBadge.textContent = U.faNum(size) + ' انتخاب';
          addBtn.disabled = size === 0;
          addBtn.textContent = '';
          addBtn.appendChild(D.icon('plus', 16));
          addBtn.appendChild(h('span', { text: size ? 'افزودن ' + U.faNum(size) + ' سؤال' : 'افزودن به آزمون' }));
          selectedHost.textContent = '';
          if (!size) {
            selectedHost.appendChild(h('p', { class: 'muted small', text: 'هنوز سؤالی انتخاب نشده است.' }));
            return;
          }
          Array.from(selected.values()).forEach((row) => {
            selectedHost.appendChild(
              h(
                'div',
                { class: 'selected-item' },
                h('div', { class: 'grow' }, h('span', { text: row.text })),
                D.iconButton('x', 'حذف از انتخاب', () => {
                  selected.delete(row.id);
                  drawSelection();
                  drawList();
                })
              )
            );
          });
        }

        function drawList() {
          listHost.textContent = '';
          pagerHost.textContent = '';
          if (!ready()) {
            status.textContent = '';
            listHost.appendChild(D.emptyState('پایه و درس را انتخاب کنید', 'تا پیش از انتخاب پایه و درس، فهرست سؤالات نمایش داده نمی‌شود.'));
            return;
          }
          const rows = CM.Service.listQuestions(Object.assign({}, values(), { sort: view.sort }));
          const totalPages = Math.max(1, Math.ceil(rows.length / PAGE));
          if (view.page > totalPages) view.page = totalPages;
          const start = rows.length ? (view.page - 1) * PAGE + 1 : 0;
          const end = Math.min(rows.length, view.page * PAGE);
          status.textContent = rows.length ? 'نمایش ' + U.faNum(start) + ' تا ' + U.faNum(end) + ' از ' + U.faNum(rows.length) + ' سؤال' : '';
          if (!rows.length) {
            listHost.appendChild(
              D.emptyState(
                'سؤالی پیدا نشد',
                'بانک سؤال خالی است یا فیلترها نتیجه‌ای ندارند.',
                D.button('رفتن به بانک سؤال', { small: true, onclick: () => { m.close(); CM.shell.navigate('bank'); } })
              )
            );
            return;
          }
          rows.slice((view.page - 1) * PAGE, view.page * PAGE).forEach((row) => listHost.appendChild(pickerRow(row)));
          if (totalPages > 1) {
            pagerHost.appendChild(
              D.pager({
                page: view.page,
                totalPages: totalPages,
                onChange: (next) => {
                  view.page = next;
                  drawList();
                }
              })
            );
          }
        }

        function addSelected() {
          if (!selected.size) {
            D.toast('حداقل یک سؤال انتخاب کنید.', 'error');
            return;
          }
          let added = 0;
          let skipped = 0;
          selected.forEach((q) => {
            if (draft.questions.some((x) => x.sourceQuestionId === q.id)) {
              skipped += 1;
              return;
            }
            draft.questions.push(S.snapshotFromBankQuestion(q, Number(q.points) || 1));
            added += 1;
          });
          persistDraft(draft);
          m.close();
          renderQuestions();
          if (added) D.toast(U.faNum(added) + ' سؤال از بانک اضافه شد' + (skipped ? ' · ' + U.faNum(skipped) + ' تکراری رد شد' : '') + '.');
          else D.toast('همه سؤال‌های انتخاب‌شده از قبل در آزمون هستند.', 'error');
        }

        const m = D.modal({
          title: 'افزودن سؤال از بانک',
          subtitle: 'هر سؤال به‌صورت نسخه ثابت به آزمون اضافه می‌شود؛ انتخاب‌ها بین صفحه‌ها و فیلترها حفظ می‌شوند.',
          wide: true,
          footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), addBtn]
        });

        filters = CM.taxonomyFields.create({
          catalog: catalog,
          values: { grade: draft.grade, subject: draft.subject, chapter: '', topic: '' },
          requireGradeSubject: true,
          onChange: () => {
            view.page = 1;
            drawList();
          }
        });
        search.addEventListener('input', U.debounce(() => { view.page = 1; drawList(); }, 200));
        type.addEventListener('change', () => { view.page = 1; drawList(); });
        difficulty.addEventListener('change', () => { view.page = 1; drawList(); });

        D.append(m.body, [
          h(
            'div',
            { class: 'picker-layout' },
            h(
              'div',
              { class: 'picker-main' },
              filters.el,
              h('div', { class: 'filters bank-filters' }, search, type, difficulty),
              h('div', { class: 'picker-status' }, status),
              listHost,
              pagerHost
            ),
            h('div', { class: 'picker-side' }, h('h4', null, h('span', { text: 'سؤال‌های انتخاب‌شده' }), countBadge), selectedHost)
          )
        ]);
        drawSelection();
        drawList();
      }

      function renderSummary() {
        const total = U.roundTo(U.sum(draft.questions, (q) => Number(q.points) || 0), 2);
        const manualCount = draft.questions.filter((q) => (S.QUESTION_TYPES[q.type] || {}).auto === false).length;
        summaryHost.textContent = '';
        summaryHost.appendChild(h('div', { class: 'summary-box' },
          h('div', { class: 'summary-metrics' },
            h('div', null, h('small', { text: 'تعداد سؤال' }), h('b', { text: U.faNum(draft.questions.length) })),
            h('div', null, h('small', { text: 'مجموع بارم' }), h('b', { text: U.faNum(total) })),
            h('div', null, h('small', { text: 'تصحیح دستی' }), h('b', { text: U.faNum(manualCount) })),
            h('div', null, h('small', { text: 'زمان' }), h('b', { text: draft.duration ? U.faNum(draft.duration) + ' دقیقه' : 'آزاد' }))
          ),
          h('div', { class: 'small muted', style: { textAlign: 'center' }, text: !draft.questions.length
            ? 'برای انتشار، حداقل یک سؤال لازم است.'
            : Math.abs(total - CM.scoring.DEFAULT_TOTAL) < 1e-9
              ? 'نمره کل آزمون دقیقاً ' + U.faNum(CM.scoring.DEFAULT_TOTAL) + ' نمره است.'
              : 'مجموع بارم ' + U.faNum(total) + ' است؛ برای انتشار باید دقیقاً ' + U.faNum(CM.scoring.DEFAULT_TOTAL) + ' نمره باشد و پیش از ذخیره پیشنهاد توزیع نمایش داده می‌شود.' })
        ));
      }

      function preview() {
        if (!draft.questions.length) {
          D.toast('ابتدا سؤال‌های آزمون را اضافه کنید.', 'error');
          return;
        }
        openExamPreview({
          title: draft.title || 'پیش‌نمایش آزمون',
          subject: draft.subject,
          grade: draft.grade,
          duration: draft.duration,
          instructions: draft.instructions,
          questions: draft.questions
        });
      }

      function save(statusOverride) {
        errorHost.textContent = '';
        // Every exam is worth exactly 20 points. A table that does not add up is
        // rescaled in proportion — shown to the teacher as a proposal they can
        // edit — never saved silently and never applied to a published exam.
        const goal = CM.scoring.DEFAULT_TOTAL;
        const total = U.roundTo(U.sum(draft.questions, (q) => Number(q.points) || 0), 2);
        if (draft.questions.length && Math.abs(total - goal) > 1e-9) {
          const stored = draft.examId ? CM.Service.getExam(draft.examId) : null;
          const alreadyPublished = !!(stored && stored.status === 'published');
          if (alreadyPublished) {
            errorHost.appendChild(D.notice('این آزمون منتشر شده و بارم‌های آن به‌طور خودکار تغییر نمی‌کند؛ مجموع بارم باید دقیقاً ' + U.faNum(goal) + ' باشد (اکنون ' + U.faNum(total) + ').', 'error'));
            errorHost.scrollIntoView({ behavior: 'smooth', block: 'start' });
            return;
          }
          const plan = CM.scoring.allocateTotal(draft.questions, goal);
          if (!plan.ok) {
            errorHost.appendChild(D.notice(plan.message || 'توزیع بارم برای رسیدن به ' + U.faNum(goal) + ' نمره ممکن نشد.', 'error'));
            errorHost.scrollIntoView({ behavior: 'smooth', block: 'start' });
            return;
          }
          draft.questions = plan.items;
          persistDraft(draft);
          renderQuestions();
          const lines = plan.changes.slice(0, 6).map((change) =>
            'سؤال ' + U.faNum(change.index + 1) + ': ' + U.faNum(change.from) + ' ← ' + U.faNum(change.to)
          );
          const more = plan.changes.length > lines.length ? ' و ' + U.faNum(plan.changes.length - lines.length) + ' تغییر دیگر' : '';
          errorHost.appendChild(D.notice('مجموع بارم ' + U.faNum(total) + ' بود؛ برای رسیدن به ' + U.faNum(goal) + ' نمره این بارم‌ها پیشنهاد می‌شود: ' + lines.join(' · ') + more + '. بارم‌ها را بررسی یا ویرایش کنید و دوباره ذخیره/انتشار بزنید.', 'warn'));
          errorHost.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
        const payload = {
          title: draft.title,
          subject: draft.subject,
          grade: draft.grade,
          chapter: draft.chapter,
          topic: draft.topic,
          type: draft.type,
          duration: draft.duration,
          instructions: draft.instructions,
          status: statusOverride || draft.status,
          questions: draft.questions
        };
        try {
          const saved = CM.Service.saveExam(payload, draft.examId);
          clearDraft();
          D.toast(saved.status === 'published' ? 'آزمون منتشر شد و آماده تخصیص است.' : 'آزمون به‌صورت پیش‌نویس ذخیره شد.');
          CM.shell.navigate('exams');
        } catch (err) {
          const details = err.details && err.details.errors ? err.details.errors : [err.message || 'ذخیره آزمون انجام نشد.'];
          details.forEach((message) => errorHost.appendChild(D.notice(message, 'error')));
          errorHost.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }

      function reset() {
        D.confirmDialog({
          title: 'پاک‌کردن فرم آزمون',
          message: 'تغییرات ذخیره‌نشده این فرم پاک شود؟',
          detail: 'آزمون ذخیره‌شده قبلی (در حالت ویرایش) حذف نمی‌شود.',
          danger: true,
          confirmText: 'پاک‌کردن'
        }).then((ok) => {
          if (!ok) return;
          clearDraft();
          CM.shell.navigate(isEditing ? 'builder/' + draft.examId : 'builder');
        });
      }

      renderQuestions();
    }
  };

  // ------------------------------------------------------------- exams list
  CM.views.exams = {
    render(container) {
      const filters = { status: '', subject: '', search: '' };
      container.appendChild(D.pageHead(
        'آزمون‌ها',
        'آزمون‌های پیش‌نویس و منتشرشده را مدیریت کنید. تنها آزمون منتشرشده و دارای سؤال قابل تخصیص است.',
        [
          D.button('آزمون جدید', { icon: 'plus', onclick: () => CM.shell.navigate('builder') }),
          D.button('بانک سؤال', { variant: 'secondary', icon: 'bank', onclick: () => CM.shell.navigate('bank') })
        ]
      ));

      const search = D.input({ placeholder: 'جست‌وجوی عنوان، درس یا مبحث…' });
      const status = D.select([{ value: '', label: 'همه وضعیت‌ها' }, { value: 'draft', label: 'پیش‌نویس' }, { value: 'published', label: 'منتشرشده' }, { value: 'archived', label: 'بایگانی‌شده' }], '');
      const subject = D.select([{ value: '', label: 'همه درس‌ها' }].concat(CM.Service.getWorkspace().subjects.map((s) => ({ value: s.name, label: s.name }))), '');
      const filterRow = h('div', { class: 'filters' },
        h('div', { class: 'search-wrap' }, D.icon('search', 16), search),
        status,
        subject
      );
      const tableHost = h('div');
      const countLabel = h('span', { class: 'muted small' });
      container.appendChild(filterRow);
      container.appendChild(h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'فهرست آزمون‌ها' }), countLabel), tableHost));

      function renderTable() {
        const exams = CM.Service.listExams(filters);
        countLabel.textContent = U.faNum(exams.length) + ' آزمون';
        tableHost.textContent = '';
        const rows = exams.map((exam) => {
          const titleCell = h('div', null,
            h('span', { class: 'row-title', text: exam.title }),
            h('span', { class: 'sub', text: [exam.chapter, exam.topic].filter(Boolean).join(' · ') || 'بدون فصل/مبحث' })
          );
          const actions = h('div', { class: 'btn-row' },
            D.iconButton('eye', 'پیش‌نمایش', () => {
              try {
                openExamPreview(CM.Service.previewExam(exam.id));
              } catch (err) {
                D.toast(err.message, 'error');
              }
            }),
            D.iconButton('edit', 'ویرایش در آزمون‌ساز', () => CM.shell.navigate('builder/' + exam.id)),
            D.iconButton('copy', 'تکرار آزمون', () => {
              try {
                CM.Service.duplicateExam(exam.id);
                D.toast('نسخه کپی به‌صورت پیش‌نویس ساخته شد.');
                renderTable();
              } catch (err) {
                D.toast(err.message, 'error');
              }
            }),
            exam.status === 'published'
              ? D.iconButton('archive', 'لغو انتشار', async () => {
                  const ok = await D.confirmDialog({
                    title: 'لغو انتشار آزمون',
                    message: 'آزمون «' + exam.title + '» از دسترس دانش‌آموزان خارج شود؟',
                    detail: 'تخصیص‌های فعال این آزمون دیگر در پنل دانش‌آموز نمایش داده نمی‌شوند. پاسخ‌برگ‌های ثبت‌شده حفظ می‌شوند.',
                    confirmText: 'لغو انتشار'
                  });
                  if (!ok) return;
                  try {
                    CM.Service.setExamStatus(exam.id, 'draft');
                    D.toast('آزمون به پیش‌نویس برگشت.');
                    renderTable();
                  } catch (err) {
                    D.toast(err.message, 'error');
                  }
                })
              : D.iconButton('publish', 'انتشار آزمون', () => {
                  const total = CM.scoring.totalOf(exam.questions || []);
                  if (Math.abs(total - CM.scoring.DEFAULT_TOTAL) > 1e-9) {
                    D.toast('مجموع بارم آزمون ' + U.faNum(total) + ' است؛ برای انتشار باید دقیقاً ' + U.faNum(CM.scoring.DEFAULT_TOTAL) + ' نمره باشد. آزمون را در آزمون‌ساز ویرایش کنید.', 'error');
                    return;
                  }
                  try {
                    CM.Service.setExamStatus(exam.id, 'published');
                    D.toast('آزمون منتشر شد.');
                    renderTable();
                  } catch (err) {
                    D.toast(err.message, 'error');
                  }
                }),
            D.iconButton('trash', 'حذف آزمون', async () => {
              const ok = await D.confirmDialog({
                title: 'حذف آزمون',
                message: 'آزمون «' + exam.title + '» حذف شود؟',
                detail: 'اگر تخصیص داشته باشد حذف نمی‌شود. اگر پاسخ‌برگ داشته باشد، به‌جای حذف بایگانی می‌شود تا تاریخچه حفظ شود.',
                danger: true,
                confirmText: 'حذف'
              });
              if (!ok) return;
              try {
                const result = CM.Service.deleteExam(exam.id);
                D.toast(result.archived ? 'آزمون به دلیل داشتن پاسخ‌برگ بایگانی شد.' : 'آزمون حذف شد.');
                renderTable();
              } catch (err) {
                D.toast(err.message, 'error');
              }
            }, 'danger')
          );
          return [
            titleCell,
            h('span', { text: exam.subject + ' · ' + exam.grade }),
            h('span', { text: U.faNum((exam.questions || []).length) + ' سؤال' }),
            h('span', { class: 'mono', text: U.faNum(exam.totalScore) }),
            statusBadge(exam.status),
            h('span', { text: U.faNum(exam.assignmentCount || 0) }),
            actions
          ];
        });
        tableHost.appendChild(D.dataTable(['آزمون', 'درس / پایه', 'سؤال', 'نمره کل', 'وضعیت', 'تخصیص', 'عملیات'], rows, {
          empty: D.emptyState('هنوز آزمونی نساخته‌اید', 'با آزمون‌ساز یک آزمون بسازید، سؤال اضافه کنید و آن را منتشر کنید.', D.button('ساخت آزمون', { small: true, onclick: () => CM.shell.navigate('builder') }))
        }));
      }
      search.addEventListener('input', U.debounce(() => {
        filters.search = search.value;
        renderTable();
      }, 160));
      status.addEventListener('change', () => {
        filters.status = status.value;
        renderTable();
      });
      subject.addEventListener('change', () => {
        filters.subject = subject.value;
        renderTable();
      });
      renderTable();
    }
  };

  // ------------------------------------------------------------- question bank
  CM.views.bank = {
    render(container) {
      const selected = new Set();
      const ws = CM.Service.getWorkspace();
      const catalog = T.workspaceCatalog(ws, CM.Service.listQuestions({}));
      const skills = U.uniqueBy(CM.Service.listQuestions({}).map((q) => q.skill).filter(Boolean), (x) => x);
      let page = 1;
      const PAGE = 50;

      container.appendChild(D.pageHead(
        'بانک سؤال',
        'سؤال‌ها را بسازید، دسته‌بندی کنید و به آزمون‌ها اضافه کنید. هر بار افزودن، یک نسخه ثابت در آزمون می‌سازد.',
        [
          D.button('سؤال جدید', { icon: 'plus', onclick: () => openQuestionForm({ onSubmit: (draft, m) => {
            const duplicate = CM.Service.findDuplicateQuestion(draft);
            const save = () => {
              try {
                CM.Service.saveQuestion(draft);
                m.close();
                D.toast('سؤال در بانک ذخیره شد.');
                CM.shell.refresh();
              } catch (err) {
                D.toast(err.message, 'error');
              }
            };
            if (duplicate) {
              D.confirmDialog({
                title: 'سؤال مشابه',
                message: 'سؤال مشابهی در همین درس وجود دارد. با این حال ذخیره شود؟',
                confirmText: 'ذخیره'
              }).then((ok) => { if (ok) save(); });
            } else save();
          } }) }),
          D.button('افزودن انتخاب‌شده‌ها به آزمون‌ساز', { variant: 'secondary', icon: 'builder', onclick: () => {
            const ids = Array.from(selected);
            if (!ids.length) {
              D.toast('ابتدا سؤال‌ها را انتخاب کنید.', 'error');
              return;
            }
            const bank = CM.Service.listQuestions({});
            appendBankQuestionsToDraft(ids.map((id) => bank.find((q) => q.id === id)).filter(Boolean));
          } })
        ]
      ));

      container.appendChild(D.notice('بانک سؤال اشتراکی (انتشار سؤال و استفاده از سؤال معلمان دیگر) به سرور نیاز دارد و فقط در حالت سرور در دسترس است. در حالت نمایشی محلی، بانک شما خصوصی می‌ماند.', 'info'));

      const taxonomy = CM.taxonomyFields.create({
        catalog: catalog,
        values: { grade: '', subject: '', chapter: '', topic: '' },
        requireGradeSubject: false,
        onChange: () => {
          page = 1;
          renderTable();
        }
      });
      const search = D.input({ placeholder: 'جست‌وجو در متن، توضیح، مبحث یا برچسب…', class: 'input search-input' });
      const type = D.select([{ value: '', label: 'همه نوع‌ها' }].concat(Object.keys(S.QUESTION_TYPES).map((k) => ({ value: k, label: S.QUESTION_TYPES[k].label }))), '');
      const difficulty = D.select([{ value: '', label: 'همه سطح‌ها' }].concat(S.DIFFICULTIES.map((d) => ({ value: d, label: d }))), '');
      const skill = D.select([{ value: '', label: 'همه مهارت‌ها' }].concat(skills.map((s) => ({ value: s, label: s }))), '');
      const sort = D.select(
        [
          { value: 'updated', label: 'آخرین ویرایش' },
          { value: 'newest', label: 'تازه‌ترین' },
          { value: 'oldest', label: 'قدیمی‌ترین' },
          { value: 'text', label: 'الفبایی' }
        ],
        'updated'
      );
      const filterRow = h(
        'div',
        null,
        taxonomy.el,
        h('div', { class: 'filters bank-filters' }, search, type, difficulty, skill, sort)
      );
      const tableHost = h('div');
      const countLabel = h('span', { class: 'muted small' });
      container.appendChild(filterRow);
      container.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'سؤال‌های بانک' }), h('div', { class: 'inline' }, countLabel, D.button('افزودن به آزمون موجود', { variant: 'ghost', small: true, onclick: () => addToExisting() }))),
        tableHost
      ));

      function renderTable() {
        const values = Object.assign({}, taxonomy.values(), {
          search: search.value.trim(),
          type: type.value,
          difficulty: difficulty.value,
          skill: skill.value,
          sort: sort.value
        });
        const questions = CM.Service.listQuestions(values);
        const totalPages = Math.max(1, Math.ceil(questions.length / PAGE));
        if (page > totalPages) page = totalPages;
        const pageRows = questions.slice((page - 1) * PAGE, page * PAGE);
        countLabel.textContent = U.faNum(questions.length) + ' سؤال';
        tableHost.textContent = '';
        const allCheck = h('input', { type: 'checkbox', 'aria-label': 'انتخاب همه' });
        allCheck.checked = pageRows.length > 0 && pageRows.every((q) => selected.has(q.id));
        allCheck.indeterminate = pageRows.some((q) => selected.has(q.id)) && !allCheck.checked;
        allCheck.addEventListener('change', () => {
          pageRows.forEach((q) => {
            if (allCheck.checked) selected.add(q.id);
            else selected.delete(q.id);
          });
          renderTable();
        });
        const rows = pageRows.map((q) => {
          const check = h('input', { type: 'checkbox', checked: selected.has(q.id), 'aria-label': 'انتخاب سؤال' });
          check.addEventListener('change', () => {
            if (check.checked) selected.add(q.id);
            else selected.delete(q.id);
          });
          return [
            check,
            h('div', null,
              h('span', { class: 'row-title', text: q.text }),
              D.formulas(q),
              h('span', { class: 'sub', text: answerKeyText(q) }),
              h('span', { class: 'sub', text: 'نسخه ' + U.faNum(q.version || 1) + ' · ' + U.formatDateTime(q.updatedAt) })
            ),
            h('span', { text: (q.subject || '—') + ' · ' + (q.grade || '—') }),
            h('span', { text: typeLabel(q.type) }),
            h('span', { text: [q.chapter, q.topic].filter(Boolean).join(' · ') || '—' }),
            h('span', { text: q.difficulty || '—' }),
            h('span', { text: q.skill || '—' }),
            h('div', { class: 'btn-row' },
              D.button('افزودن', { variant: 'secondary', small: true, onclick: () => appendBankQuestionsToDraft([q]) }),
              D.iconButton('edit', 'ویرایش سؤال', () => openQuestionForm({
                question: q,
                title: 'ویرایش سؤال بانک',
                onSubmit: (draft, m) => {
                  try {
                    CM.Service.saveQuestion(draft, q.id);
                    m.close();
                    D.toast('سؤال به‌روزرسانی شد؛ نسخه‌های داخل آزمون‌ها تغییر نکردند.');
                    renderTable();
                  } catch (err) {
                    D.toast(err.message, 'error');
                  }
                }
              })),
              D.iconButton('trash', 'حذف سؤال', async () => {
                const ok = await D.confirmDialog({
                  title: 'حذف سؤال از بانک',
                  message: 'سؤال «' + q.text.slice(0, 70) + '» از بانک حذف شود؟',
                  detail: 'نسخه‌های موجود در آزمون‌ها حذف یا تغییر نمی‌کنند.',
                  danger: true,
                  confirmText: 'حذف از بانک'
                });
                if (!ok) return;
                try {
                  CM.Service.deleteQuestion(q.id);
                  selected.delete(q.id);
                  D.toast('سؤال از بانک حذف شد.');
                  renderTable();
                } catch (err) {
                  D.toast(err.message, 'error');
                }
              }, 'danger')
            )
          ];
        });
        tableHost.appendChild(D.dataTable([
          allCheck,
          'متن سؤال',
          'درس / پایه',
          'نوع',
          'فصل / مبحث',
          'سطح',
          'مهارت',
          'عملیات'
        ], rows, {
          empty: D.emptyState('بانک سؤال خالی است', 'نخستین سؤال را بسازید یا فیلترها را پاک کنید.', D.button('سؤال جدید', { small: true, onclick: () => openQuestionForm({ onSubmit: (draft, m) => { CM.Service.saveQuestion(draft); m.close(); CM.shell.refresh(); } }) }))
        }));
        if (totalPages > 1) {
          tableHost.appendChild(
            D.pager({
              page: page,
              totalPages: totalPages,
              onChange: (next) => {
                page = next;
                renderTable();
              }
            })
          );
        }
      }

      function addToExisting() {
        const ids = Array.from(selected);
        if (!ids.length) {
          D.toast('ابتدا سؤال‌ها را انتخاب کنید.', 'error');
          return;
        }
        const exams = CM.Service.listExams({ status: 'draft' });
        if (!exams.length) {
          D.toast('آزمون پیش‌نویسی برای افزودن سؤال وجود ندارد.', 'error');
          return;
        }
        const examSelect = D.select(exams.map((e) => ({ value: e.id, label: e.title + ' · ' + U.faNum((e.questions || []).length) + ' سؤال' })), exams[0].id);
        const m = D.modal({
          title: 'افزودن سؤال‌های انتخاب‌شده به آزمون موجود',
          subtitle: 'فقط آزمون‌های پیش‌نویس قابل انتخاب‌اند تا آزمون منتشرشده ناگهان تغییر نکند.',
          footer: [
            D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
            D.button('افزودن', { onclick: () => {
              try {
                const result = CM.Service.addQuestionsToExam(examSelect.value, ids);
                m.close();
                selected.clear();
                D.toast(U.faNum(result.added) + ' سؤال به آزمون اضافه شد' + (result.skipped ? ' · ' + U.faNum(result.skipped) + ' تکراری رد شد' : '') + '.');
                CM.shell.navigate('builder/' + examSelect.value);
              } catch (err) {
                D.toast(err.message, 'error');
              }
            } })
          ]
        });
        D.append(m.body, [D.field('آزمون مقصد', examSelect), D.notice(U.faNum(ids.length) + ' سؤال انتخاب شده است.', 'info')]);
      }

      search.addEventListener('input', U.debounce(() => {
        page = 1;
        renderTable();
      }, 180));
      [type, difficulty, skill, sort].forEach((el) => {
        el.addEventListener('change', () => {
          page = 1;
          renderTable();
        });
      });
      renderTable();
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
