/*
 * Public creator page — the teacher's own settings card.
 *
 * Enabling the page publishes only the fields the teacher explicitly chose
 * (display name, headline, bio, specialties, taught grades and subjects, the
 * avatar and — only when switched to public — the support contact). This card
 * also manages the teacher's published educational content: the server binds
 * every item to the signed-in account, so a teacher can only publish, edit,
 * unpublish or delete their own content.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const D = CM.dom;
  const h = D.h;
  const U = CM.util;

  function client() {
    return CM.server && CM.server.state ? CM.server.state.client : null;
  }

  function session() {
    return (CM.server && CM.server.state && CM.server.state.session) || {};
  }

  function profile() {
    return session().profile || {};
  }

  function workspaceId() {
    return CM.server && CM.server.state ? CM.server.state.workspaceId : null;
  }

  function setProfile(next) {
    if (CM.server && CM.server.state && CM.server.state.session) CM.server.state.session.profile = next;
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return Promise.reject(new Error('کپی در این مرورگر پشتیبانی نمی‌شود.'));
  }

  function refOptions(kind) {
    if (kind === 'note') return Promise.resolve([]);
    const ws = workspaceId();
    if (!ws) return Promise.resolve([]);
    const path = kind === 'exam' ? '/workspaces/' + ws + '/exams' : '/workspaces/' + ws + '/games';
    return client()
      .get(path)
      .then((rows) => (Array.isArray(rows) ? rows : []).map((row) => ({ id: row.id, title: row.title, subject: row.subject || '', grade: row.grade || '' })))
      .catch(() => []);
  }

  function fillSelect(select, items, placeholder) {
    select.textContent = '';
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = placeholder;
    select.appendChild(empty);
    items.forEach((item) => {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.title || 'بدون عنوان';
      select.appendChild(option);
    });
  }

  function render(host, me, onChanged) {
    const p = profile();
    let enabled = p.publicEnabled === true;
    let slug = p.publicSlug || '';

    const statusBadge = D.badge(enabled ? 'فعال' : 'غیرفعال', enabled ? 'green' : 'gray');
    const enableBox = h('input', { type: 'checkbox', checked: enabled });
    const slugInput = D.input({
      value: slug,
      placeholder: 'my-teacher-name',
      dir: 'ltr',
      maxlength: '40',
      autocomplete: 'off',
      spellcheck: 'false'
    });
    const headlineInput = D.input({
      value: p.publicHeadline || '',
      placeholder: 'مثلاً: دبیر ریاضی، آموزش مفهومی و حل مسئله',
      maxlength: '160'
    });
    const address = h('span', { class: 'muted small', dir: 'ltr' });
    const errorHost = CM.authScreen.errorSlot();

    function paintAddress() {
      const value = CM.creatorProfile.slugify(slugInput.value);
      address.textContent = value ? 'xdars.ir' + CM.creatorProfile.publicPath(value) : 'نشانی هنوز تعیین نشده است.';
    }
    paintAddress();
    slugInput.addEventListener('input', paintAddress);

    enableBox.addEventListener('change', () => {
      enabled = enableBox.checked;
      if (enabled && !slugInput.value.trim()) {
        slugInput.value = CM.creatorProfile.slugify(p.displayName || p.username || '');
        paintAddress();
      }
    });

    const saveButton = D.button('ذخیره تنظیمات صفحه عمومی', {
      onclick: () =>
        CM.serverCtx.withBusy(saveButton, async () => {
          errorHost.clear();
          const wantedSlug = CM.creatorProfile.slugify(slugInput.value);
          if (enableBox.checked && !wantedSlug) {
            errorHost.show('برای فعال‌کردن صفحه عمومی، یک شناسه عمومی انتخاب کنید.');
            slugInput.focus();
            return;
          }
          if (wantedSlug && !CM.creatorProfile.isValidSlug(wantedSlug)) {
            errorHost.show('شناسه عمومی باید ۳ تا ۴۰ نویسه و شامل حروف انگلیسی کوچک، رقم یا خط تیره باشد.');
            slugInput.focus();
            return;
          }
          try {
            const saved = await client().patch('/auth/me/profile', {
              publicEnabled: enableBox.checked,
              publicSlug: wantedSlug,
              publicHeadline: headlineInput.value
            });
            if (saved && saved.profile) setProfile(saved.profile);
            D.toast('تنظیمات صفحه عمومی ذخیره شد.', 'success');
            if (onChanged) onChanged();
          } catch (error) {
            errorHost.show((error && error.message) || 'ذخیره تنظیمات صفحه عمومی انجام نشد.');
          }
        })()
    });

    const openButton = D.button('باز کردن صفحه عمومی', {
      variant: 'secondary',
      small: true,
      onclick: () => {
        const value = CM.creatorProfile.slugify(slugInput.value || p.publicSlug || '');
        if (!value) {
          D.toast('ابتدا شناسه عمومی را ذخیره کنید.', 'error');
          return;
        }
        root.open(CM.creatorProfile.publicPath(value), '_blank', 'noopener');
      }
    });

    const copyButton = D.button('کپی نشانی', {
      variant: 'ghost',
      small: true,
      onclick: () => {
        const value = CM.creatorProfile.slugify(slugInput.value || p.publicSlug || '');
        if (!value) {
          D.toast('ابتدا شناسه عمومی را ذخیره کنید.', 'error');
          return;
        }
        copyText(CM.creatorProfile.publicUrl(value, root.location && root.location.origin))
          .then(() => D.toast('نشانی صفحه عمومی کپی شد.', 'success'))
          .catch((error) => D.toast(error.message, 'error'));
      }
    });

    // ------------------------------------------------------------- content
    const listHost = h('div', null, h('p', { class: 'muted small', text: 'در حال بارگذاری محتوا…' }));
    const countBadge = D.badge('—', 'violet');

    const kindSelect = D.select(
      [
        { value: 'note', label: 'محتوای آزاد (معرفی)' },
        { value: 'exam', label: 'آزمون' },
        { value: 'game', label: 'بازی آموزشی' }
      ],
      'note'
    );
    const refSelect = D.select([{ value: '', label: 'انتخاب نشده' }], '');
    const refField = h('div', { class: 'field', style: { display: 'none' } }, h('span', { class: 'field-label', text: 'انتخاب محتوا' }), refSelect);
    const titleInput = D.input({ placeholder: 'عنوان محتوا', maxlength: '200' });
    const summaryInput = D.textarea({ rows: 2, maxlength: '600', placeholder: 'خلاصه کوتاه برای صفحه عمومی' });
    const subjectInput = D.input({ placeholder: 'درس', maxlength: '120' });
    const gradeInput = D.input({ placeholder: 'پایه', maxlength: '60' });

    async function refreshRefs() {
      const kind = kindSelect.value;
      if (kind === 'note') {
        refField.style.display = 'none';
        fillSelect(refSelect, [], 'انتخاب نشده');
        return;
      }
      refField.style.display = '';
      const items = await refOptions(kind);
      fillSelect(refSelect, items, items.length ? 'یک مورد را انتخاب کنید' : 'محتوایی برای انتشار پیدا نشد');
    }

    kindSelect.addEventListener('change', () => {
      refreshRefs();
    });
    refSelect.addEventListener('change', () => {
      const kind = kindSelect.value;
      const ws = workspaceId();
      if (!ws || !refSelect.value) return;
      const path = kind === 'exam' ? '/workspaces/' + ws + '/exams' : '/workspaces/' + ws + '/games';
      client()
        .get(path)
        .then((rows) => {
          const found = (Array.isArray(rows) ? rows : []).find((row) => row.id === refSelect.value);
          if (!found) return;
          if (!titleInput.value.trim()) titleInput.value = found.title || '';
          if (!subjectInput.value.trim()) subjectInput.value = found.subject || '';
          if (!gradeInput.value.trim()) gradeInput.value = found.grade || '';
        })
        .catch(() => {});
    });

    const addButton = D.button('افزودن به پیش‌نویس‌ها', {
      variant: 'secondary',
      icon: 'plus',
      onclick: () =>
        CM.serverCtx.withBusy(addButton, async () => {
          const kind = kindSelect.value;
          const title = String(titleInput.value || '').trim();
          if (title.length < 2) {
            D.toast('عنوان محتوا را کامل وارد کنید.', 'error');
            titleInput.focus();
            return;
          }
          if (kind !== 'note' && !refSelect.value) {
            D.toast('آزمون یا بازی موردنظر را انتخاب کنید.', 'error');
            refSelect.focus();
            return;
          }
          try {
            await client().post('/creator/content', {
              kind,
              refId: kind === 'note' ? undefined : refSelect.value,
              title,
              summary: summaryInput.value,
              subject: subjectInput.value,
              grade: gradeInput.value
            });
            titleInput.value = '';
            summaryInput.value = '';
            subjectInput.value = '';
            gradeInput.value = '';
            fillSelect(refSelect, [], 'انتخاب نشده');
            D.toast('محتوا به پیش‌نویس‌ها اضافه شد.', 'success');
            await loadList();
          } catch (error) {
            D.toast((error && error.message) || 'افزودن محتوا انجام نشد.', 'error');
          }
        })()
    });

    function openEdit(item) {
      const title = D.input({ value: item.title || '', maxlength: '200' });
      const summary = D.textarea({ rows: 3, maxlength: '600', value: item.summary || '' });
      const subject = D.input({ value: item.subject || '', maxlength: '120' });
      const grade = D.input({ value: item.grade || '', maxlength: '60' });
      const m = D.modal({
        title: 'ویرایش محتوا',
        subtitle: 'تغییرات فقط روی صفحه عمومی همین حساب اثر دارد.',
        footer: [
          D.button('بستن', { variant: 'ghost', onclick: () => m.close() }),
          D.button('ذخیره تغییرات', {
            onclick: () =>
              CM.serverCtx.withBusy(null, async () => {
                try {
                  await client().patch('/creator/content/' + item.id, {
                    title: title.value,
                    summary: summary.value,
                    subject: subject.value,
                    grade: grade.value
                  });
                  D.toast('محتوا به‌روز شد.', 'success');
                  m.close();
                  await loadList();
                } catch (error) {
                  D.toast((error && error.message) || 'ویرایش انجام نشد.', 'error');
                }
              })()
          })
        ]
      });
      D.append(m.body, [
        D.field('عنوان', title),
        D.field('خلاصه', summary),
        h('div', { class: 'form-grid' }, D.field('درس', subject), D.field('پایه', grade))
      ]);
    }

    function actionFor(item, action) {
      return async () => {
        try {
          if (action === 'delete') {
            const ok = await D.confirmDialog({
              title: 'حذف محتوا',
              message: '«' + item.title + '» از صفحه عمومی حذف شود؟',
              detail: 'این عمل فقط رکورد انتشار را حذف می‌کند؛ آزمون یا بازی اصلی در فضای کاری شما دست‌نخورده می‌ماند.',
              confirmText: 'حذف',
              danger: true
            });
            if (!ok) return;
            await client().del('/creator/content/' + item.id);
            D.toast('محتوا حذف شد.', 'success');
          } else if (action === 'publish') {
            await client().post('/creator/content/' + item.id + '/publish', {});
            D.toast('محتوا منتشر شد.', 'success');
          } else if (action === 'unpublish') {
            await client().post('/creator/content/' + item.id + '/unpublish', {});
            D.toast('انتشار محتوا لغو شد.', 'success');
          } else if (action === 'disable') {
            await client().patch('/creator/content/' + item.id, { status: 'disabled' });
            D.toast('محتوا غیرفعال شد.', 'success');
          }
          await loadList();
        } catch (error) {
          D.toast((error && error.message) || 'عملیات انجام نشد.', 'error');
        }
      };
    }

    function renderList(items) {
      listHost.textContent = '';
      countBadge.textContent = U.faNum(items.length) + ' مورد';
      if (!items.length) {
        listHost.appendChild(
          D.emptyState('هنوز محتوایی منتشر نکرده‌اید.', 'از فرم بالا یک آزمون، بازی یا معرفی اضافه کنید؛ ابتدا به‌صورت پیش‌نویس ذخیره می‌شود.')
        );
        return;
      }
      listHost.appendChild(
        D.dataTable({
          columns: [
            { title: 'عنوان', render: (row) => h('div', null, h('strong', { text: row.title }), h('div', { class: 'muted small', text: CM.creatorProfile.kindLabel(row.kind) })) },
            { title: 'درس / پایه', render: (row) => [row.subject, row.grade].filter(Boolean).join(' · ') || '—' },
            { title: 'وضعیت', render: (row) => D.badge(CM.creatorProfile.statusLabel(row.status), CM.creatorProfile.statusTone(row.status)) },
            {
              title: '',
              render: (row) =>
                h(
                  'div',
                  { class: 'inline' },
                  D.button('ویرایش', { variant: 'ghost', small: true, onclick: () => openEdit(row) }),
                  row.status === 'published'
                    ? D.button('لغو انتشار', { variant: 'ghost', small: true, onclick: actionFor(row, 'unpublish') })
                    : D.button('انتشار', { variant: 'secondary', small: true, onclick: actionFor(row, 'publish') }),
                  row.status !== 'disabled'
                    ? D.button('غیرفعال', { variant: 'ghost', small: true, onclick: actionFor(row, 'disable') })
                    : null,
                  D.iconButton('x', 'حذف محتوا', actionFor(row, 'delete'))
                )
            }
          ],
          rows: items
        })
      );
    }

    async function loadList() {
      try {
        const result = await client().get('/creator/content');
        renderList((result && result.items) || []);
      } catch (error) {
        listHost.textContent = '';
        listHost.appendChild(D.notice((error && error.message) || 'بارگذاری محتوا انجام نشد.', 'error'));
      }
    }

    CM.serverCtx.setView(host, [
      h(
        'div',
        { class: 'card-head' },
        h('h3', { text: 'صفحه عمومی طراح محتوا' }),
        statusBadge
      ),
      h('p', {
        class: 'muted small',
        text: 'با فعال‌کردن این صفحه، یک نشانی قابل‌اشتراک برای معرفی شما و محتوای منتشرشده‌تان ساخته می‌شود. فقط نام نمایشی، معرفی، تخصص‌ها، پایه‌ها، درس‌ها، تصویر پروفایل و محتوای منتشرشده دیده می‌شود؛ نام واقعی، کد ملی، شماره خصوصی و اطلاعات دانش‌آموزان هرگز نمایش داده نمی‌شود.'
      }),
      h('label', { class: 'check' }, enableBox, h('span', { text: 'صفحه عمومی من فعال باشد' })),
      h(
        'div',
        { class: 'form-grid' },
        D.field('شناسه عمومی', slugInput, 'حروف انگلیسی کوچک، رقم و خط تیره؛ بخشی از نشانی صفحه.'),
        D.field('تیتر معرفی', headlineInput, 'یک جمله کوتاه درباره شما و شیوه تدریس‌تان.')
      ),
      h('div', { class: 'inline muted small' }, h('span', { text: 'نشانی صفحه: ' }), address),
      errorHost,
      h('div', { class: 'btn-row' }, saveButton, openButton, copyButton),
      h('h4', { class: 'section-title', text: 'محتوای من' }),
      h(
        'div',
        { class: 'creator-content-form' },
        h('div', { class: 'form-grid' }, D.field('نوع محتوا', kindSelect), refField),
        D.field('عنوان', titleInput),
        D.field('خلاصه', summaryInput, 'در صفحه عمومی زیر عنوان نمایش داده می‌شود؛ سؤال‌ها و پاسخ‌ها هرگز عمومی نمی‌شوند.'),
        h('div', { class: 'form-grid' }, D.field('درس', subjectInput), D.field('پایه', gradeInput)),
        h('div', { class: 'btn-row' }, addButton)
      ),
      h('div', { class: 'card-head', style: { marginTop: '6px' } }, h('h4', { class: 'section-title', text: 'فهرست محتوا' }), countBadge),
      listHost
    ]);

    refreshRefs();
    loadList();
  }

  CM.teacherPublicProfile = { render: render };
})(typeof window !== 'undefined' ? window : globalThis);
