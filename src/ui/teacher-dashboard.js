/*
 * Teacher dashboard.
 *
 * The first screen of the workspace: a short welcome, the real numbers of the
 * active workspace, the most recent exams and submissions, one focused next
 * action and the everyday shortcuts. Every value comes from the stored
 * document — nothing here is sample data.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  function statusBadge(status) {
    if (status === 'published') return D.badge('منتشرشده', 'green');
    if (status === 'draft') return D.badge('پیش‌نویس', 'orange');
    return D.badge('بایگانی', 'gray');
  }

  function hero(workspace, stats, greeting) {
    const meta = [workspace.schoolName, workspace.academicYear ? 'سال تحصیلی ' + workspace.academicYear : '']
      .filter(Boolean)
      .join(' · ');
    const counts = [
      U.faNum(stats.classes) + ' کلاس',
      U.faNum(stats.students) + ' دانش‌آموز فعال',
      U.faNum(stats.exams) + ' آزمون منتشرشده'
    ].join(' · ');
    return h('section', { class: 'hero' },
      h('div', { class: 'hero-main' },
        h('span', { class: 'hero-eyebrow' }, D.icon('star', 13), 'فضای کاری من'),
        h('h1', { text: greeting }),
        h('p', { text: meta ? meta + ' — ' + counts : counts }),
        h('div', { class: 'hero-actions' },
          D.button('آزمون جدید', { icon: 'plus', onclick: () => CM.shell.navigate('builder') }),
          D.button('تخصیص آزمون', { variant: 'secondary', icon: 'assignment', onclick: () => CM.shell.navigate('assignments') })
        )
      ),
      h('div', { class: 'hero-art' }, D.mark('hero-logo', 94))
    );
  }

  function recentExamsCard(exams) {
    const card = h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h3', { text: 'آزمون‌های اخیر' }),
        D.button('همه آزمون‌ها', { variant: 'ghost', small: true, onclick: () => CM.shell.navigate('exams') })
      )
    );
    if (!exams.length) {
      card.appendChild(D.emptyState('هنوز آزمونی نساخته‌اید', 'از آزمون‌ساز یک پیش‌نویس بسازید و آن را منتشر کنید.'));
      return card;
    }
    exams.forEach((exam) => {
      const meta = [
        [exam.subject, exam.grade].filter(Boolean).join(' · '),
        U.faNum((exam.questions || []).length) + ' سؤال',
        U.formatDate(exam.updatedAt)
      ].filter(Boolean).join(' · ');
      card.appendChild(h('button', {
        type: 'button',
        class: 'activity-row is-button',
        onclick: () => CM.shell.navigate('exams')
      },
        h('span', { class: 'list-icon' }, D.icon('exam', 17)),
        h('span', { class: 'grow' },
          h('b', { text: exam.title }),
          h('small', { text: meta })
        ),
        statusBadge(exam.status)
      ));
    });
    return card;
  }

  function recentSubmissionsCard(stats) {
    const card = h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h3', { text: 'آخرین پاسخ‌برگ‌ها' }),
        D.button('همه نتایج', { variant: 'ghost', small: true, onclick: () => CM.shell.navigate('reports') })
      )
    );
    if (!stats.recentSubmissions.length) {
      card.appendChild(D.emptyState('هنوز پاسخ‌برگی ثبت نشده است', 'پس از تخصیص یک آزمون منتشرشده به کلاس، پاسخ دانش‌آموزان اینجا نمایش داده می‌شود.'));
      return card;
    }
    stats.recentSubmissions.forEach((sub) => {
      const graded = !sub.manualPending && typeof sub.earned === 'number' && typeof sub.total === 'number';
      card.appendChild(h('div', { class: 'activity-row' },
        h('span', { class: 'list-icon' }, D.icon('reports', 17)),
        h('span', { class: 'grow' },
          h('b', { text: sub.studentName + ' — ' + sub.examTitle }),
          h('small', { text: U.formatDateTime(sub.submittedAt) + (graded ? ' · نمره ' + U.faNum(sub.earned) + ' از ' + U.faNum(sub.total) : '') })
        ),
        D.badge(sub.manualPending ? 'در انتظار تصحیح' : 'تصحیح‌شده', sub.manualPending ? 'orange' : 'green')
      ));
    });
    return card;
  }

  function pendingCard(count) {
    return h('div', { class: 'focus-card' },
      h('span', { class: 'hero-eyebrow', style: { background: 'rgba(255,255,255,.16)', borderColor: 'rgba(255,255,255,.3)', color: '#fff' } },
        D.icon('reports', 13), 'کار در انتظار شما'),
      h('span', { class: 'focus-count', text: U.faNum(count) }),
      h('h3', { text: 'پاسخ‌برگ در انتظار تصحیح' }),
      h('p', { text: 'پاسخ‌های تشریحی تا زمانی که تصحیح نشوند در نتیجه نهایی دانش‌آموز لحاظ نمی‌شوند.' }),
      D.button('شروع تصحیح', { icon: 'arrowLeft', onclick: () => CM.shell.navigate('reports') })
    );
  }

  function quickCard() {
    const card = h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'دسترسی سریع' }))
    );
    const quick = h('div', { class: 'quick-grid' });
    [
      { label: 'افزودن دانش‌آموز', hint: 'ثبت در کلاس‌ها', icon: 'users', path: 'students' },
      { label: 'ساخت آزمون', hint: 'آزمون‌ساز گام‌به‌گام', icon: 'builder', path: 'builder' },
      { label: 'بانک سؤال', hint: 'افزودن و دسته‌بندی', icon: 'bank', path: 'bank' },
      { label: 'پشتیبان‌گیری', hint: 'خروجی JSON کامل', icon: 'backup', path: 'settings' }
    ].forEach((item) => {
      quick.appendChild(h('button', { type: 'button', class: 'quick-tile', onclick: () => CM.shell.navigate(item.path) },
        h('span', { class: 'quick-ico' }, D.icon(item.icon, 20)),
        h('b', { text: item.label }),
        h('small', { text: item.hint })
      ));
    });
    card.appendChild(quick);
    return card;
  }

  function modeCard(stats) {
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'وضعیت فضای کاری' }), D.badge('ذخیره محلی', 'gray')),
      h('div', { class: 'kv' },
        h('dt', { text: 'آزمون‌ها' }), h('dd', { text: U.faNum(stats.exams + stats.drafts) + ' آزمون · ' + U.faNum(stats.questions) + ' سؤال در بانک' }),
        h('dt', { text: 'کلاس‌ها' }), h('dd', { text: U.faNum(stats.classes) + ' کلاس' }),
        h('dt', { text: 'پاسخ‌برگ‌ها' }), h('dd', { text: U.faNum(stats.submissions) })
      ),
      D.notice('این نسخه بدون سرور کار می‌کند و همه داده‌ها در همین مرورگر ذخیره می‌شوند. برای انتقال بین دستگاه‌ها از بخش «تنظیمات و پشتیبان» فایل JSON بگیرید.', 'info')
    );
  }

  CM.views.dashboard = {
    render(container) {
      const stats = CM.Service.dashboardStats();
      const workspace = CM.Service.getWorkspace();
      const exams = CM.Service.listExams().slice(0, 5);
      const greeting = workspace.teacherName ? workspace.teacherName + ' عزیز، خوش آمدید' : 'به فضای کاری خود خوش آمدید';

      container.appendChild(hero(workspace, stats, greeting));

      container.appendChild(h('div', { class: 'stats-grid' },
        D.statCard('دانش‌آموزان فعال', U.faNum(stats.students), U.faNum(stats.classes) + ' کلاس', 'users', 'blue'),
        D.statCard('آزمون‌های منتشرشده', U.faNum(stats.exams), U.faNum(stats.drafts) + ' پیش‌نویس', 'exam', 'green'),
        D.statCard('تخصیص‌های در جریان', U.faNum(stats.activeAssignments), 'فعال و در بازه زمانی', 'assignment', 'violet'),
        D.statCard('در انتظار تصحیح', U.faNum(stats.pendingGrading), U.faNum(stats.submissions) + ' پاسخ‌برگ ثبت‌شده', 'reports', 'orange')
      ));

      container.appendChild(h('div', { class: 'dash-grid' },
        h('div', { class: 'dash-stack' },
          recentExamsCard(exams),
          recentSubmissionsCard(stats)
        ),
        h('div', { class: 'dash-stack' },
          stats.pendingGrading > 0 ? pendingCard(stats.pendingGrading) : null,
          quickCard(),
          modeCard(stats)
        )
      ));
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
