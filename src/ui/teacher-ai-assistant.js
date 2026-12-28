/*
 * Server mode — teacher AI assistant.
 * The provider is selected by the shared AI Center; this screen only sends a
 * bounded teacher-authored question and renders the returned draft.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const h = D.h;

  function render(host) {
    const state = CM.serverCtx.state;
    const client = state.client;
    let requestId = 0;
    let busy = false;
    const question = h('textarea', {
      class: 'input',
      rows: 5,
      maxlength: 4000,
      placeholder: 'مثلاً: برای آموزش کسرها به دانش‌آموزان پایه ششم یک فعالیت ۲۰ دقیقه‌ای پیشنهاد بده…',
      'aria-label': 'پرسش از دستیار هوشمند'
    });
    const count = h('p', { class: 'small muted', text: 'حداکثر ۴۰۰۰ نویسه · اطلاعات شناسایی دانش‌آموزان را وارد نکنید.' });
    const result = h('section', { class: 'card', 'aria-live': 'polite' });
    const send = D.button('ارسال پرسش', {
      variant: 'primary',
      icon: 'sparkles',
      onclick: async () => {
        const prompt = String(question.value || '').trim();
        if (busy) return;
        if (prompt.length < 8) {
          CM.serverCtx.setView(result, [D.notice('پرسش را با توضیح بیشتری بنویسید (حداقل ۸ نویسه).', 'warn')]);
          question.focus();
          return;
        }
        const current = ++requestId;
        busy = true;
        D.setBusy(send, true);
        CM.serverCtx.setView(result, [h('div', { class: 'loading', text: 'دستیار در حال آماده‌سازی پاسخ است…' })]);
        try {
          const response = await client.post('/teacher/ai-assistant', { question: prompt });
          if (current !== requestId) return;
          const answer = h('div', { class: 'ai-assistant-answer' });
          // Render provider output as text, never as HTML.
          String(response.answer || '').split(/\n{2,}/).forEach((paragraph) => {
            answer.appendChild(h('p', { text: paragraph }));
          });
          CM.serverCtx.setView(result, [
            h('div', { class: 'card-head' },
              h('h2', { text: 'پاسخ دستیار' }),
              D.badge('پیش‌نویس', 'violet')
            ),
            answer,
            h('p', { class: 'small muted', text: 'مدل: ' + [response.provider, response.model].filter(Boolean).join(' · ') + (response.latencyMs == null ? '' : ' · ' + String(response.latencyMs) + ' میلی‌ثانیه') }),
            D.notice('این پاسخ راهنمایی پیشنهادی است؛ تصمیم نهایی با معلم است و هیچ نمره، آزمون یا سابقه‌ای تغییر نکرده است.', 'info'),
            D.button('کپی پاسخ', { variant: 'secondary', small: true, icon: 'copy', onclick: () => {
              const text = String(response.answer || '');
              if (!root.navigator || !root.navigator.clipboard || !root.navigator.clipboard.writeText) {
                D.toast('مرورگر امکان کپی خودکار را فراهم نکرد؛ پاسخ را دستی انتخاب کنید.', 'warn');
                return;
              }
              root.navigator.clipboard.writeText(text)
                .then(() => D.toast('پاسخ کپی شد.', 'success'))
                .catch(() => D.toast('کپی پاسخ انجام نشد؛ پاسخ را دستی انتخاب کنید.', 'warn'));
            } })
          ]);
        } catch (error) {
          if (current === requestId) CM.serverCtx.setView(result, [CM.serverCtx.errorBox(error.message || 'دریافت پاسخ ممکن نشد.')]);
        } finally {
          busy = false;
          D.setBusy(send, false);
        }
      }
    });
    const card = h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h2', { text: 'دستیار هوشمند معلم' }),
        D.badge('متصل به مرکز هوش مصنوعی', 'violet')
      ),
      h('p', { class: 'muted', text: 'برای طراحی فعالیت آموزشی، توضیح مفاهیم، آماده‌سازی طرح درس و دریافت ایده‌های کاربردی سؤال بپرسید.' }),
      question,
      count,
      h('div', { class: 'form-actions' }, send)
    );
    CM.serverCtx.setView(host, [
      CM.serverCtx.pageHead('دستیار هوشمند', 'همراه آموزشی معلم؛ پاسخ‌ها پیشنهادی هستند و اقدامی خودکار انجام نمی‌شود.'),
      card,
      result
    ]);
  }

  CM.teacherAiAssistant = { render: render };
})(typeof window !== 'undefined' ? window : globalThis);
