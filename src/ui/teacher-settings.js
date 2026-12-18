/*
 * Teacher workspace: settings, backup/restore and the games integration
 * foundation (metadata only — execution is explicitly unavailable).
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const S = CM.schema;
  const h = D.h;

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return U.faNum(n) + ' بایت';
    if (n < 1024 * 1024) return U.faNum(U.roundTo(n / 1024, 1)) + ' کیلوبایت';
    return U.faNum(U.roundTo(n / (1024 * 1024), 2)) + ' مگابایت';
  }

  CM.views.settings = {
    render(container) {
      const workspace = CM.Service.getWorkspace();
      const diagnostics = CM.store.getDiagnostics();

      container.appendChild(D.pageHead(
        'تنظیمات و پشتیبان‌گیری',
        'مشخصات فضای کاری، درس‌ها، قواعد تصحیح خودکار و پشتیبان کامل داده‌ها.',
        [D.button('دریافت پشتیبان', { icon: 'download', onclick: () => exportBackup() })]
      ));

      // workspace ---------------------------------------------------------
      const name = D.input({ value: workspace.name || '' });
      const school = D.input({ value: workspace.schoolName || '', placeholder: 'نام مدرسه' });
      const teacher = D.input({ value: workspace.teacherName || '' });
      const year = D.input({ value: workspace.academicYear || '', placeholder: 'مثلاً ۱۴۰۵-۱۴۰۶' });
      const workspaceCard = h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'مشخصات فضای کاری' }), D.badge('یک فضای کاری', 'gray')),
        D.notice('ساختار داده از چند فضای کاری پشتیبانی می‌کند؛ این نسخه با یک فضای کاری فعال کار می‌کند و آماده اتصال به فضای کاری مشترک آینده است.', 'info'),
        h('div', { class: 'form-grid' }, D.field('نام فضای کاری', name), D.field('نام مدرسه', school)),
        h('div', { class: 'form-grid' }, D.field('نام معلم', teacher), D.field('سال تحصیلی', year)),
        D.button('ذخیره مشخصات', { onclick: () => {
          try {
            CM.Service.updateWorkspace({ name: name.value, schoolName: school.value, teacherName: teacher.value, academicYear: year.value });
            D.toast('مشخصات فضای کاری ذخیره شد.');
            CM.shell.refreshChrome();
          } catch (err) {
            D.toast(err.message, 'error');
          }
        } })
      );

      // subjects ----------------------------------------------------------
      const subjectInput = D.input({ placeholder: 'نام درس جدید…' });
      const subjectHost = h('div', { class: 'chip-row', style: { marginBottom: '10px' } });
      function renderSubjects() {
        const ws = CM.Service.getWorkspace();
        subjectHost.textContent = '';
        ws.subjects.forEach((subject) => {
          subjectHost.appendChild(h('span', { class: 'chip' },
            h('span', { text: subject.name }),
            D.iconButton('x', 'حذف درس', async () => {
              const ok = await D.confirmDialog({
                title: 'حذف درس',
                message: 'درس «' + subject.name + '» حذف شود؟',
                detail: 'اگر در آزمون یا بانک سؤال استفاده شده باشد حذف نمی‌شود.',
                danger: true,
                confirmText: 'حذف'
              });
              if (!ok) return;
              try {
                CM.Service.removeSubject(subject.id);
                D.toast('درس حذف شد.');
                renderSubjects();
              } catch (err) {
                D.toast(err.message, 'error');
              }
            })
          ));
        });
      }
      const subjectCard = h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'درس‌ها' })),
        subjectHost,
        h('div', { class: 'inline' }, subjectInput, D.button('افزودن درس', { variant: 'secondary', icon: 'plus', onclick: () => {
          try {
            CM.Service.addSubject(subjectInput.value);
            subjectInput.value = '';
            D.toast('درس اضافه شد.');
            renderSubjects();
          } catch (err) {
            D.toast(err.message, 'error');
          }
        } }))
      );

      // grading -----------------------------------------------------------
      const grading = (workspace.settings && workspace.settings.grading) || S.defaultGradingSettings();
      const boxes = {
        whitespace: h('input', { type: 'checkbox', checked: grading.whitespace }),
        persian: h('input', { type: 'checkbox', checked: grading.persian }),
        digits: h('input', { type: 'checkbox', checked: grading.digits }),
        punctuation: h('input', { type: 'checkbox', checked: grading.punctuation }),
        diacritics: h('input', { type: 'checkbox', checked: grading.diacritics })
      };
      const gradingCard = h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'قواعد تصحیح خودکار پاسخ کوتاه و جای خالی' })),
        D.notice('این قواعد فقط برای سؤال‌هایی اعمال می‌شود که پاسخ پذیرفته‌شده دارند. هیچ حدس یا تطبیق مبهمی انجام نمی‌شود؛ اگر پاسخ صریح ثبت نشده باشد، سؤال دستی تصحیح می‌شود.', 'info'),
        h('label', { class: 'check' }, boxes.whitespace, h('span', { text: 'یکسان‌سازی فاصله‌های اضافی و حذف فاصله ابتدا/انتها' })),
        h('label', { class: 'check' }, boxes.persian, h('span', { text: 'یکسان‌سازی حروف فارسی/عربی (ی/ي، ک/ك، ه/ة) و اعداد فارسی/عربی' })),
        h('label', { class: 'check' }, boxes.digits, h('span', { text: 'تبدیل ارقام فارسی و عربی به ارقام لاتین' })),
        h('label', { class: 'check' }, boxes.punctuation, h('span', { text: 'نادیده گرفتن نقطه‌گذاری‌های پایانی (نقطه، ویرگول، علامت سؤال)' })),
        h('label', { class: 'check' }, boxes.diacritics, h('span', { text: 'نادیده گرفتن اعراب و کشیده' })),
        D.button('ذخیره قواعد تصحیح', { variant: 'secondary', onclick: () => {
          try {
            CM.Service.saveGradingSettings({
              whitespace: boxes.whitespace.checked,
              persian: boxes.persian.checked,
              // Latin case is always ignored when comparing answers (the
              // option had no meaning for Persian); the stored value is kept
              // as it is so an old workspace setting loads unchanged.
              caseInsensitive: grading.caseInsensitive !== false,
              digits: boxes.digits.checked,
              punctuation: boxes.punctuation.checked,
              diacritics: boxes.diacritics.checked
            });
            D.toast('قواعد تصحیح ذخیره شد.');
          } catch (err) {
            D.toast(err.message, 'error');
          }
        } })
      );

      // backup ------------------------------------------------------------
      const fileInput = D.input({ type: 'file', accept: '.json,application/json' });
      const preRestore = CM.Service.getPreRestoreInfo();
      const backupCard = h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'پشتیبان‌گیری و بازیابی' }), D.badge('JSON · نسخه ' + S.SCHEMA_VERSION, 'green')),
        D.notice('پشتیبان شامل فضای کاری، کلاس‌ها، دانش‌آموزان، بانک سؤال، آزمون‌ها، تخصیص‌ها، آزمون‌های در حال اجرا، پاسخ‌برگ‌ها و نمره‌دهی است. فایل‌های پشتیبان نسخه ۰.۷.۰ نیز پذیرفته و به‌صورت خودکار منتقل می‌شوند.', 'info'),
        h('div', { class: 'grid-2' },
          h('div', { class: 'notice' },
            h('div', null,
              h('b', { text: 'گرفتن نسخه پشتیبان' }),
              h('p', { class: 'small', text: 'یک فایل JSON کامل از همه داده‌ها دریافت کنید.' }),
              D.button('دریافت فایل پشتیبان', { icon: 'download', onclick: () => exportBackup() })
            )
          ),
          h('div', { class: 'notice' },
            h('div', null,
              h('b', { text: 'بازیابی از فایل' }),
              h('p', { class: 'small', text: 'فایل پیش از هر تغییری به‌طور کامل بررسی می‌شود.' }),
              fileInput,
              D.button('بررسی فایل', { variant: 'secondary', icon: 'upload', onclick: () => inspectFile() })
            )
          )
        ),
        preRestore
          ? h('div', { class: 'notice notice-warn' },
              h('div', null,
                h('b', { text: 'نسخه امن بازیابی قبلی موجود است' }),
                h('p', { class: 'small', text: 'پیش از آخرین جایگزینی، یک نسخه امن ساخته شده است (' + U.formatDateTime(preRestore.createdAt) + '). می‌توانید آن را بازگردانید.' }),
                D.button('بازگردانی نسخه قبل از بازیابی', { variant: 'ghost', small: true, icon: 'refresh', onclick: () => undoRestore() })
              )
            )
          : null,
        h('p', { class: 'small muted', style: { marginTop: '8px' }, text: 'آخرین پشتیبان‌گیری: ' + (CM.store.getState().meta.lastBackupAt ? U.formatDateTime(CM.store.getState().meta.lastBackupAt) : 'هنوز انجام نشده') + ' · آخرین بازیابی: ' + (CM.store.getState().meta.lastImportAt ? U.formatDateTime(CM.store.getState().meta.lastImportAt) : 'هنوز انجام نشده') })
      );

      // diagnostics -------------------------------------------------------
      const diagnosticsCard = h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'وضعیت ذخیره‌سازی' }), D.badge(diagnostics.available ? 'در دسترس' : 'در دسترس نیست', diagnostics.available ? 'green' : 'red')),
        h('dl', { class: 'kv' },
          h('dt', { text: 'نوع ذخیره‌سازی' }), h('dd', { text: diagnostics.storage === 'localStorage' ? 'حافظه محلی مرورگر' : diagnostics.storage }),
          h('dt', { text: 'حجم داده' }), h('dd', { text: formatBytes(diagnostics.bytes) }),
          h('dt', { text: 'نسخه شما' }), h('dd', { text: S.SCHEMA_VERSION }),
          h('dt', { text: 'منتقل‌شده از' }), h('dd', { text: CM.store.getState().meta.migratedFrom || '—' }),
          h('dt', { text: 'کلیدهای نسخه قبل' }), h('dd', { text: (CM.store.getState().meta.legacyKeys || []).join('، ') || '—' })
        ),
        D.notice('این نسخه برای استفاده تک‌دستگاهی طراحی شده است. localStorage نه احراز هویت امن ارائه می‌دهد و نه در برابر دسترسی فیزیکی به مرورگر محافظت می‌کند. برای چند کاربر یا اینترنت، به بک‌اند و پایگاه داده نیاز است.', 'warn')
      );

      container.appendChild(workspaceCard);
      container.appendChild(subjectCard);
      container.appendChild(gradingCard);
      container.appendChild(backupCard);
      container.appendChild(diagnosticsCard);

      function exportBackup() {
        try {
          const payload = CM.Service.exportBackup();
          // Jalali file name only: the backup payload keeps its ISO timestamps.
          D.downloadFile('xdars-backup-' + U.jalaliFileStamp() + '.json', JSON.stringify(payload, null, 2), 'application/json');
          D.toast('فایل پشتیبان آماده شد.');
        } catch (err) {
          D.toast(err.message, 'error');
        }
      }

      async function inspectFile() {
        const file = fileInput.files && fileInput.files[0];
        if (!file) {
          D.toast('ابتدا فایل پشتیبان JSON را انتخاب کنید.', 'error');
          return;
        }
        if (file.size > S.LIMITS.maxImportBytes) {
          D.toast('حجم فایل بیش از حد مجاز است.', 'error');
          return;
        }
        let payload;
        try {
          payload = JSON.parse(await D.readFileText(file));
        } catch (err) {
          D.toast('فایل JSON معتبر نیست.', 'error');
          return;
        }
        const result = CM.Service.validateBackupPayload(payload);
        showImportPreview(payload, result, file.name);
      }

      function showImportPreview(payload, result, filename) {
        const errorHost = h('div');
        const warningHost = h('div');
        const modeMerge = h('input', { type: 'radio', name: 'import-mode', value: 'merge', checked: true });
        const modeReplace = h('input', { type: 'radio', name: 'import-mode', value: 'replace' });
        const replaceAck = h('input', { type: 'checkbox', disabled: true });
        const importBtn = D.button('اجرای بازیابی', { icon: 'upload', disabled: !result.ok });
        const summary = result.summary || {};
        const counts = h('div', { class: 'kv' },
          h('dt', { text: 'کلاس‌ها' }), h('dd', { text: U.faNum(summary.classes || 0) }),
          h('dt', { text: 'دانش‌آموزان' }), h('dd', { text: U.faNum(summary.students || 0) }),
          h('dt', { text: 'بانک سؤال' }), h('dd', { text: U.faNum(summary.questions || 0) }),
          h('dt', { text: 'آزمون‌ها' }), h('dd', { text: U.faNum(summary.exams || 0) }),
          h('dt', { text: 'تخصیص‌ها' }), h('dd', { text: U.faNum(summary.assignments || 0) }),
          h('dt', { text: 'پاسخ‌برگ‌ها' }), h('dd', { text: U.faNum(summary.submissions || 0) })
        );
        const m = D.modal({
          title: 'بررسی فایل پشتیبان',
          subtitle: filename + (result.exportedAt ? ' · صادرشده در ' + U.formatDateTime(result.exportedAt) : ''),
          wide: true,
          footer: [D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }), importBtn]
        });
        D.append(m.body, [
          errorHost,
          result.legacy ? D.notice('این فایل از نسخه ۰.۷.۰ است. در حین بازیابی به نسخه ' + S.SCHEMA_VERSION + ' منتقل می‌شود و فیلدهای ناشناخته حفظ می‌شوند.', 'warn') : null,
          result.errors.length ? h('div', null, result.errors.map((e) => D.notice(e, 'error'))) : null,
          result.warnings.length ? h('div', null, result.warnings.slice(0, 6).map((w) => D.notice(w, 'warn'))) : null,
          h('div', { class: 'card', style: { boxShadow: 'none' } }, h('div', { class: 'card-head' }, h('h3', { text: 'محتوای فایل' })), counts),
          h('div', { class: 'field' },
            h('span', { class: 'field-label', text: 'روش بازیابی' }),
            h('label', { class: 'check' }, modeMerge, h('span', { text: 'ادغام: رکوردهای جدید افزوده می‌شوند و داده‌های موجود بازنویسی نمی‌شوند (پیشنهادی)' })),
            h('label', { class: 'check' }, modeReplace, h('span', { text: 'جایگزینی کامل: داده‌های فعلی کنار گذاشته و محتوای فایل جایگزین می‌شود' })),
            h('label', { class: 'check' }, replaceAck, h('span', { text: 'می‌دانم در حالت جایگزینی، داده‌های فعلی کنار گذاشته می‌شوند (نسخه امن برای بازگردانی ساخته می‌شود).' }))
          )
        ]);
        modeReplace.addEventListener('change', () => {
          replaceAck.disabled = !modeReplace.checked;
          if (!modeReplace.checked) replaceAck.checked = false;
        });
        modeMerge.addEventListener('change', () => {
          if (modeMerge.checked) {
            replaceAck.checked = false;
            replaceAck.disabled = true;
          }
        });
        importBtn.addEventListener('click', async () => {
          errorHost.textContent = '';
          const mode = modeReplace.checked ? 'replace' : 'merge';
          if (mode === 'replace' && !replaceAck.checked) {
            errorHost.appendChild(D.notice('برای جایگزینی کامل، تأیید لازم است.', 'error'));
            return;
          }
          if (mode === 'replace') {
            const ok = await D.confirmDialog({
              title: 'جایگزینی کامل داده‌ها',
              message: 'همه داده‌های فعلی با محتوای فایل پشتیبان جایگزین شود؟',
              detail: 'یک نسخه امن از داده‌های فعلی ساخته می‌شود و تا پایان این نشست قابل بازگردانی است.',
              danger: true,
              confirmText: 'جایگزین کن'
            });
            if (!ok) return;
          }
          try {
            D.setBusy(importBtn, true);
            const imported = CM.Service.importBackup(payload, { mode: mode, confirmReplace: mode === 'replace' });
            m.close();
            D.toast(imported.mode === 'merge'
              ? 'بازیابی ادغامی انجام شد' + (imported.added ? ' · ' + U.faNum(Object.values(imported.added).reduce((a, b) => a + b, 0)) + ' رکورد افزوده شد' : ' · رکورد جدیدی نبود')
              : 'داده‌ها با فایل پشتیبان جایگزین شد.');
            CM.shell.render();
          } catch (err) {
            D.setBusy(importBtn, false);
            errorHost.appendChild(D.notice(err.message || 'بازیابی انجام نشد.', 'error'));
          }
        });
      }

      async function undoRestore() {
        const ok = await D.confirmDialog({
          title: 'بازگردانی نسخه قبل از بازیابی',
          message: 'داده‌های فعلی با نسخه امن ذخیره‌شده جایگزین شوند؟',
          danger: true,
          confirmText: 'بازگردانی'
        });
        if (!ok) return;
        try {
          CM.Service.undoLastRestore();
          D.toast('نسخه قبل از بازیابی بازگردانده شد.');
          CM.shell.render();
        } catch (err) {
          D.toast(err.message, 'error');
        }
      }

      renderSubjects();
    }
  };

  // ------------------------------------------------------------------- games
  CM.views.games = {
    render(container) {
      const games = CM.Service.listGames();
      container.appendChild(D.pageHead(
        'بازی‌های آموزشی',
        'این بخش پایه یکپارچه‌سازی بازی‌های آموزشی است. در نسخه مستقل، فقط فهرست و فراداده بازی‌ها مدیریت می‌شود.',
        [D.button('افزودن فراداده بازی', { icon: 'plus', onclick: () => openGameForm() })]
      ));
      container.appendChild(D.notice('اجرای بازی و بارگذاری بسته HTML در این نسخه در دسترس نیست. هیچ دکمه اجرایی نمایش داده نمی‌شود تا عملکرد ناقص القا نشود. اجرای آینده در iframe سندباکس‌شده با بررسی مبدأ پیام، هویت دانش‌آموز و مجوز تخصیص انجام خواهد شد.', 'warn'));

      if (!games.length) {
        container.appendChild(h('div', { class: 'card' }, D.emptyState(
          'هنوز بازی‌ای ثبت نشده است',
          'می‌توانید فراداده بازی (نام، درس، پایه و توضیح) را برای فهرست آینده ثبت کنید. اجرای بازی در این نسخه فعال نیست.',
          D.button('افزودن فراداده بازی', { small: true, onclick: () => openGameForm() })
        )));
      } else {
        const grid = h('div', { class: 'grid-3' });
        games.forEach((game) => {
          grid.appendChild(h('div', { class: 'card', style: { marginBottom: 0 } },
            h('div', { class: 'card-head' }, h('h3', { text: game.title }), D.badge('فقط فهرست', 'gray')),
            h('p', { class: 'small muted', text: [game.subject, game.grade].filter(Boolean).join(' · ') || 'بدون دسته‌بندی' }),
            h('p', { class: 'small', style: { marginTop: '8px', lineHeight: '1.9' }, text: game.description || 'بدون توضیح' }),
            h('div', { class: 'btn-row', style: { marginTop: '12px' } },
              D.button('اجرا', { variant: 'ghost', small: true, disabled: true, title: 'اجرای بازی در این نسخه در دسترس نیست' }),
              D.iconButton('trash', 'حذف فراداده', async () => {
                const ok = await D.confirmDialog({ title: 'حذف بازی', message: 'فراداده «' + game.title + '» حذف شود؟', danger: true, confirmText: 'حذف' });
                if (!ok) return;
                try {
                  CM.Service.deleteGame(game.id);
                  D.toast('فراداده بازی حذف شد.');
                  CM.shell.refresh();
                } catch (err) {
                  D.toast(err.message, 'error');
                }
              }, 'danger')
            )
          ));
        });
        container.appendChild(grid);
      }

      function openGameForm() {
        const ws = CM.Service.getWorkspace();
        const title = D.input({ placeholder: 'نام بازی' });
        const subject = D.select([{ value: '', label: 'بدون درس' }].concat(ws.subjects.map((s) => ({ value: s.name, label: s.name }))), '');
        const grade = D.select([{ value: '', label: 'همه پایه‌ها' }].concat(S.GRADES.map((g) => ({ value: g, label: g }))), '');
        const description = D.textarea({ placeholder: 'توضیح کوتاه', rows: 2 });
        const m = D.modal({
          title: 'افزودن فراداده بازی',
          subtitle: 'فقط اطلاعات فهرست ذخیره می‌شود؛ فایل بازی پذیرفته نمی‌شود.',
          footer: [
            D.button('انصراف', { variant: 'ghost', onclick: () => m.close() }),
            D.button('ذخیره فراداده', { onclick: () => {
              try {
                CM.Service.saveGame({ title: title.value, subject: subject.value, grade: grade.value, description: description.value });
                m.close();
                D.toast('فراداده بازی ذخیره شد.');
                CM.shell.refresh();
              } catch (err) {
                D.toast(err.message, 'error');
              }
            } })
          ]
        });
        D.append(m.body, [D.field('نام بازی *', title), h('div', { class: 'form-grid' }, D.field('درس', subject), D.field('پایه', grade)), D.field('توضیح', description)]);
      }
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
