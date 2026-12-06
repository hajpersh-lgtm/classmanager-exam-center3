/*
 * Teacher dashboard — offline workspace.
 *
 * Builds the dashboard model from the stored document and hands it to the shared
 * dashboard view, so the offline and server workspaces render the same screen.
 * Every value comes from real stored data; nothing here is sample data.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const U = CM.util;

  function buildModel() {
    const stats = CM.Service.dashboardStats();
    const workspace = CM.Service.getWorkspace();
    const exams = CM.Service.listExams().slice(0, 5);
    const meta = [workspace.schoolName, workspace.academicYear ? 'سال تحصیلی ' + workspace.academicYear : '']
      .filter(Boolean)
      .join(' · ');
    const counts = [
      U.faNum(stats.classes) + ' کلاس',
      U.faNum(stats.students) + ' دانش‌آموز فعال',
      U.faNum(stats.exams) + ' آزمون منتشرشده'
    ].join(' · ');

    return {
      eyebrow: 'فضای کاری من',
      greeting: workspace.teacherName ? workspace.teacherName + ' عزیز، خوش آمدید' : 'به فضای کاری خود خوش آمدید',
      meta: meta ? meta + ' — ' + counts : counts,
      primary: { label: 'آزمون جدید', icon: 'plus', onclick: () => CM.shell.navigate('builder') },
      secondary: { label: 'تخصیص آزمون', icon: 'assignment', onclick: () => CM.shell.navigate('assignments') },
      stats: [
        { label: 'دانش‌آموزان فعال', value: U.faNum(stats.students), hint: U.faNum(stats.classes) + ' کلاس', icon: 'users', tone: 'blue' },
        { label: 'آزمون‌های منتشرشده', value: U.faNum(stats.exams), hint: U.faNum(stats.drafts) + ' پیش‌نویس', icon: 'exam', tone: 'green' },
        { label: 'تخصیص‌های در جریان', value: U.faNum(stats.activeAssignments), hint: 'فعال و در بازه زمانی', icon: 'assignment', tone: 'violet' },
        { label: 'در انتظار تصحیح', value: U.faNum(stats.pendingGrading), hint: U.faNum(stats.submissions) + ' پاسخ‌برگ ثبت‌شده', icon: 'reports', tone: 'orange' }
      ],
      recentExams: exams.map((exam) => ({
        title: exam.title,
        meta: [
          [exam.subject, exam.grade].filter(Boolean).join(' · '),
          U.faNum((exam.questions || []).length) + ' سؤال',
          U.formatDate(exam.updatedAt)
        ].filter(Boolean).join(' · '),
        status: exam.status,
        onclick: () => CM.shell.navigate('exams')
      })),
      examsAction: { label: 'همه آزمون‌ها', onclick: () => CM.shell.navigate('exams') },
      emptyExams: { title: 'هنوز آزمونی نساخته‌اید', text: 'از آزمون‌ساز یک پیش‌نویس بسازید و آن را منتشر کنید.' },
      recentSubmissions: stats.recentSubmissions.map((sub) => {
        const graded = !sub.manualPending && typeof sub.earned === 'number' && typeof sub.total === 'number';
        return {
          title: sub.studentName + ' — ' + sub.examTitle,
          meta: U.formatDateTime(sub.submittedAt) + (graded ? ' · نمره ' + U.faNum(sub.earned) + ' از ' + U.faNum(sub.total) : ''),
          badge: { text: sub.manualPending ? 'در انتظار تصحیح' : 'تصحیح‌شده', tone: sub.manualPending ? 'orange' : 'green' }
        };
      }),
      submissionsAction: { label: 'همه نتایج', onclick: () => CM.shell.navigate('reports') },
      emptySubmissions: { title: 'هنوز پاسخ‌برگی ثبت نشده است', text: 'پس از تخصیص یک آزمون منتشرشده به کلاس، پاسخ دانش‌آموزان اینجا نمایش داده می‌شود.' },
      pending: stats.pendingGrading > 0
        ? {
            count: stats.pendingGrading,
            title: 'پاسخ‌برگ در انتظار تصحیح',
            text: 'پاسخ‌های تشریحی تا زمانی که تصحیح نشوند در نتیجه نهایی دانش‌آموز لحاظ نمی‌شوند.',
            action: { label: 'شروع تصحیح', onclick: () => CM.shell.navigate('reports') }
          }
        : null,
      quick: [
        { label: 'افزودن دانش‌آموز', hint: 'ثبت در کلاس‌ها', icon: 'users', onclick: () => CM.shell.navigate('students') },
        { label: 'ساخت آزمون', hint: 'آزمون‌ساز گام‌به‌گام', icon: 'builder', onclick: () => CM.shell.navigate('builder') },
        { label: 'بانک سؤال', hint: 'افزودن و دسته‌بندی', icon: 'bank', onclick: () => CM.shell.navigate('bank') },
        { label: 'پشتیبان‌گیری', hint: 'خروجی JSON کامل', icon: 'backup', onclick: () => CM.shell.navigate('settings') }
      ],
      mode: {
        title: 'وضعیت فضای کاری',
        badge: { text: 'ذخیره محلی', tone: 'gray' },
        rows: [
          ['آزمون‌ها', U.faNum(stats.exams + stats.drafts) + ' آزمون · ' + U.faNum(stats.questions) + ' سؤال در بانک'],
          ['کلاس‌ها', U.faNum(stats.classes) + ' کلاس'],
          ['پاسخ‌برگ‌ها', U.faNum(stats.submissions)]
        ],
        notice: {
          text: 'این نسخه بدون سرور کار می‌کند و همه داده‌ها در همین مرورگر ذخیره می‌شوند. برای انتقال بین دستگاه‌ها از بخش «تنظیمات و پشتیبان» فایل JSON بگیرید.',
          tone: 'info'
        }
      }
    };
  }

  CM.views.dashboard = {
    render(container) {
      CM.dashboardView.render(container, buildModel());
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
