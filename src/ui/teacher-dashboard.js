/*
 * Teacher dashboard.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const h = D.h;

  CM.views.dashboard = {
    render(container) {
      const stats = CM.Service.dashboardStats();
      const workspace = CM.Service.getWorkspace();
      const greeting = workspace.teacherName ? workspace.teacherName + ' عزیز، خوش آمدید' : 'به فضای کاری خود خوش آمدید';

      container.appendChild(D.pageHead(
        'داشبورد',
        greeting + ' — وضعیت کلی کلاس‌ها، آزمون‌ها و پاسخ‌برگ‌ها در یک نگاه.',
        [
          D.button('آزمون جدید', { icon: 'plus', onclick: () => CM.shell.navigate('builder') }),
          D.button('تخصیص آزمون', { variant: 'secondary', icon: 'assignment', onclick: () => CM.shell.navigate('assignments') })
        ]
      ));

      container.appendChild(h('div', { class: 'stats-grid' },
        D.statCard('دانش‌آموزان فعال', U.faNum(stats.students), U.faNum(stats.classes) + ' کلاس', 'users', 'blue'),
        D.statCard('آزمون‌های منتشرشده', U.faNum(stats.exams), U.faNum(stats.drafts) + ' پیش‌نویس', 'exam', 'green'),
        D.statCard('تخصیص‌های در جریان', U.faNum(stats.activeAssignments), 'فعال و در بازه زمانی', 'assignment', 'violet'),
        D.statCard('در انتظار تصحیح', U.faNum(stats.pendingGrading), U.faNum(stats.submissions) + ' پاسخ‌برگ ثبت‌شده', 'reports', 'orange')
      ));

      const recentCard = h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h3', { text: 'آخرین پاسخ‌برگ‌ها' }),
          D.button('همه نتایج', { variant: 'ghost', small: true, onclick: () => CM.shell.navigate('reports') })
        )
      );
      if (!stats.recentSubmissions.length) {
        recentCard.appendChild(D.emptyState('هنوز پاسخ‌برگی ثبت نشده است', 'پس از تخصیص یک آزمون منتشرشده به کلاس، پاسخ دانش‌آموزان اینجا نمایش داده می‌شود.'));
      } else {
        const list = h('div', { class: 'list' });
        stats.recentSubmissions.forEach((sub) => {
          list.appendChild(h('div', { class: 'list-item' },
            h('div', { class: 'list-icon' }, D.icon('reports', 17)),
            h('div', { class: 'grow' },
              h('b', { text: sub.studentName + ' — ' + sub.examTitle }),
              h('small', { text: U.formatDateTime(sub.submittedAt) })
            ),
            D.badge(sub.manualPending ? 'در انتظار تصحیح' : 'تصحیح‌شده', sub.manualPending ? 'orange' : 'green')
          ));
        });
        recentCard.appendChild(list);
      }

      const quickCard = h('div', { class: 'card' },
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
      quickCard.appendChild(quick);

      const modeCard = h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h3', { text: 'وضعیت نسخه مستقل' }), D.badge('ذخیره محلی', 'gray')),
        D.notice('این نسخه بدون سرور کار می‌کند و همه داده‌ها در همین مرورگر ذخیره می‌شوند. برای انتقال بین دستگاه‌ها از بخش «تنظیمات و پشتیبان» فایل JSON بگیرید. این حالت برای چند کاربر هم‌زمان یا امنیت تولیدی طراحی نشده است.', 'info'),
        h('div', { class: 'kv' },
          h('dt', { text: 'آزمون‌ها' }), h('dd', { text: U.faNum(stats.exams + stats.drafts) + ' آزمون · ' + U.faNum(stats.questions) + ' سؤال در بانک' }),
          h('dt', { text: 'کلاس‌ها' }), h('dd', { text: U.faNum(stats.classes) + ' کلاس' }),
          h('dt', { text: 'پاسخ‌برگ‌ها' }), h('dd', { text: U.faNum(stats.submissions) })
        )
      );

      container.appendChild(h('div', { class: 'grid-2' }, h('div', null, recentCard), h('div', null, quickCard, modeCard)));
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
