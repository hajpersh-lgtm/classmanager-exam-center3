/*
 * Public marketing site.
 *
 * Served at /site by tools/dev-server.mjs in the preview and by the static
 * layer (any dotless client route) in production, and rendered before the
 * workspace boots — exactly like the public creator page and the teacher
 * recovery page. It never touches the authenticated workspace, the API, or the
 * local demo, so the application entry at "/" keeps its own behaviour.
 *
 * The markup is static, so it is written as one template and the two dynamic
 * pieces (the official brand lockup and the mobile menu) are wired after it is
 * inserted.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const SITE_ROUTE = /^\/site\/?$/;

  const svg = (paths, size) =>
    '<svg viewBox="0 0 24 24" width="' + (size || 20) + '" height="' + (size || 20) + '" fill="none" stroke="currentColor" ' +
    'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';

  const ICON = {
    check: svg('<path d="m4 12 5 5L20 6"/>', 16),
    arrowLeft: svg('<path d="M19 12H5"/><path d="m11 18-6-6 6-6"/>', 18),
    exam: svg('<path d="M6 3h9l3 3v15H6z"/><path d="M9 11h6M9 15h6M9 7h3"/>', 22),
    bank: svg('<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/><path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/>', 22),
    play: svg('<path d="m8 5 11 7-11 7z"/>', 22),
    checkBig: svg('<path d="m4 12 5 5L20 6"/>', 22),
    chart: svg('<path d="M4 19V9M10 19V5M16 19v-6M22 19H2"/>', 22),
    users: svg('<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><circle cx="17" cy="9" r="2.5"/><path d="M15.5 14.2c2.6.4 4.5 2.6 4.5 5.8"/>', 22),
    support: svg('<path d="M4 13a8 8 0 0 1 16 0"/><rect x="2" y="13" width="4" height="6" rx="2"/><rect x="18" y="13" width="4" height="6" rx="2"/><path d="M20 19a3 3 0 0 1-3 3h-3"/>', 17),
    mail: svg('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.8 8.5 6 8.5-6"/>', 17),
    pin: svg('<path d="M12 21s7-5.6 7-11a7 7 0 1 0-14 0c0 5.4 7 11 7 11z"/><circle cx="12" cy="10" r="2.6"/>', 17),
    menu: svg('<path d="M4 7h16M4 12h16M4 17h16"/>', 22)
  };

  const FEATURES = [
    {
      icon: ICON.exam,
      title: 'طراحی سؤال',
      body: 'ساخت سؤال‌های چندگزینه‌ای، تشریحی و فرمولی با ویرایشگر ساده و پیش‌نمایش زنده.'
    },
    {
      icon: ICON.bank,
      title: 'بانک سؤال',
      body: 'دسته‌بندی سؤال‌ها بر اساس درس، پایه و سطح دشواری و استفادهٔ دوباره در آزمون‌های بعدی.'
    },
    {
      icon: ICON.play,
      title: 'برگزاری آزمون',
      body: 'اجرای آزمون زمان‌بندی‌شده برای چند کلاس، با کنترل ورود دانش‌آموزان و پایان خودکار.'
    },
    {
      icon: ICON.checkBig,
      title: 'تصحیح خودکار',
      body: 'تصحیح لحظه‌ای پاسخ‌ها و محاسبهٔ نمرهٔ هر دانش‌آموز بدون کار دستی.'
    },
    {
      icon: ICON.chart,
      title: 'تحلیل نتایج',
      body: 'گزارش دقیق از عملکرد کلاس، مقایسهٔ نمره‌ها و شناسایی سؤال‌های دشوار.'
    },
    {
      icon: ICON.users,
      title: 'مدیریت کاربران',
      body: 'تعریف معلم و دانش‌آموز، مدیریت کلاس‌ها و دسترسی‌ها در یک فضای کاری.'
    }
  ];

  const FAQ = [
    {
      q: 'آیا برای استفاده از سامانه باید نرم‌افزاری نصب کنیم؟',
      a: 'نه. اکس درس کاملاً تحت وب است؛ معلمان و دانش‌آموزان فقط با مرورگر و از هر دستگاهی وارد سامانه می‌شوند و هیچ نصبی لازم نیست.'
    },
    {
      q: 'آیا می‌توان آزمون را هم‌زمان برای چند کلاس برگزار کرد؟',
      a: 'بله. هر آزمون را می‌توانید به چند کلاس تخصیص دهید؛ زمان شروع و پایان، مدت پاسخ‌گویی و دسترسی هر کلاس جداگانه کنترل می‌شود.'
    },
    {
      q: 'تصحیح سؤال‌های تشریحی چگونه انجام می‌شود؟',
      a: 'پاسخ‌های چندگزینه‌ای به‌صورت خودکار تصحیح می‌شوند و برای سؤال‌های تشریحی، برگه‌ها در همان صفحه با کلید تصحیح در اختیار معلم قرار می‌گیرد تا نمره ثبت شود.'
    },
    {
      q: 'اطلاعات و پاسخ‌های دانش‌آموزان چگونه محافظت می‌شود؟',
      a: 'دسترسی هر کاربر بر اساس نقش و کلاس محدود است و ارتباط با سامانه روی بستر امن انجام می‌شود؛ کد ملی دانش‌آموزان نیز به‌صورت رمزنگاری‌شده نگهداری می‌شود.'
    },
    {
      q: 'آیا می‌توان از نتایج آزمون خروجی گرفت؟',
      a: 'بله. کارنامهٔ هر دانش‌آموز و گزارش تحلیلی کلاس قابل مشاهده و چاپ است تا برای ثبت در پروندهٔ آموزشی استفاده شود.'
    }
  ];

  const CHART = [
    { h: 46, peak: false, label: 'شنبه' },
    { h: 62, peak: false, label: 'یکشنبه' },
    { h: 54, peak: false, label: 'دوشنبه' },
    { h: 78, peak: false, label: 'سه‌شنبه' },
    { h: 100, peak: true, label: 'چهارشنبه' },
    { h: 70, peak: false, label: 'پنجشنبه' },
    { h: 58, peak: false, label: 'جمعه' }
  ];

  const featureCard = (item) =>
    '<article class="lp-card">' +
    '<span class="lp-card-icon">' + item.icon + '</span>' +
    '<h3>' + item.title + '</h3>' +
    '<p>' + item.body + '</p>' +
    '</article>';

  const faqItem = (item) =>
    '<details class="lp-faq">' +
    '<summary><span>' + item.q + '</span><span class="lp-faq-plus" aria-hidden="true">+</span></summary>' +
    '<p>' + item.a + '</p>' +
    '</details>';

  function template() {
    return '' +
      '<header class="lp-header" id="top">' +
        '<div class="lp-container lp-header-inner">' +
          '<a class="lp-brand" href="/site" aria-label="اکس درس — خانه">' +
            '<img class="lp-brand-img" data-lp-logo alt="اکس درس — سامانه آزمون هوشمند">' +
          '</a>' +
          '<nav class="lp-nav" id="lp-nav" aria-label="فهرست اصلی">' +
            '<a class="lp-nav-link is-active" href="#top">خانه</a>' +
            '<a class="lp-nav-link" href="#features">امکانات</a>' +
            '<a class="lp-nav-link" href="#faq">سوالات متداول</a>' +
            '<a class="lp-nav-link" href="#contact">تماس با ما</a>' +
            '<a class="lp-btn lp-btn-primary lp-btn-sm lp-nav-cta" href="/">ورود به سامانه</a>' +
          '</nav>' +
          '<button class="lp-burger" type="button" aria-label="نمایش فهرست" aria-expanded="false" aria-controls="lp-nav" data-lp-burger>' +
            ICON.menu +
          '</button>' +
        '</div>' +
      '</header>' +

      '<section class="lp-hero">' +
        '<div class="lp-container lp-hero-inner">' +
          '<div class="lp-hero-copy">' +
            '<span class="lp-eyebrow">پلتفرم مدیریت آزمون</span>' +
            '<h1>سامانه جامع مدیریت <span class="lp-accent">آزمون</span></h1>' +
            '<p>پلتفرم هوشمند برای طراحی، برگزاری و تحلیل آزمون‌ها؛ با تجربه‌ای ساده برای معلمان و دانش‌آموزان.</p>' +
            '<div class="lp-hero-actions">' +
              '<a class="lp-btn lp-btn-primary" href="/">ورود به سامانه' + ICON.arrowLeft + '</a>' +
              '<a class="lp-btn lp-btn-ghost" href="#contact">درخواست دمو</a>' +
            '</div>' +
            '<div class="lp-hero-chips">' +
              '<span class="lp-chip">' + ICON.check + 'راه‌اندازی سریع</span>' +
              '<span class="lp-chip">' + ICON.check + 'پشتیبانی فارسی</span>' +
              '<span class="lp-chip">' + ICON.check + 'امنیت داده‌ها</span>' +
            '</div>' +
          '</div>' +
          '<div class="lp-visual" aria-hidden="true">' +
            '<div class="lp-mock">' +
              '<div class="lp-mock-top">' +
                '<span class="lp-dots"><i></i><i></i><i></i></span>' +
                '<span class="lp-mock-title">داشبورد آزمون</span>' +
                '<span class="lp-mock-live">زنده</span>' +
              '</div>' +
              '<div class="lp-mock-stats">' +
                '<div class="lp-stat"><b>۱۲</b><span>آزمون فعال</span></div>' +
                '<div class="lp-stat"><b>۳۴۰</b><span>دانش‌آموز</span></div>' +
                '<div class="lp-stat"><b>۱۸.۵</b><span>میانگین نمره</span></div>' +
              '</div>' +
              '<div class="lp-chart">' +
                CHART.map((bar) => '<i class="' + (bar.peak ? 'is-peak' : '') + '" style="height:' + bar.h + '%"></i>').join('') +
              '</div>' +
              '<div class="lp-chart-axis">' + CHART.map((bar) => '<span>' + bar.label + '</span>').join('') + '</div>' +
              '<div class="lp-mock-list">' +
                '<div class="lp-mock-row"><span>ریاضی — فصل ۳</span><span class="lp-bar"><i style="width:82%"></i></span><b>۸۲٪</b></div>' +
                '<div class="lp-mock-row"><span>علوم — نوبت اول</span><span class="lp-bar"><i class="is-gold" style="width:64%"></i></span><b>۶۴٪</b></div>' +
              '</div>' +
            '</div>' +
            '<div class="lp-float lp-float-a">' +
              '<span class="lp-float-icon">' + ICON.check + '</span>' +
              '<span><b>تصحیح خودکار انجام شد</b><span>۲۳۰ پاسخ ثبت شد</span></span>' +
            '</div>' +
            '<div class="lp-float lp-float-b">' +
              '<span class="lp-float-icon">' + ICON.users + '</span>' +
              '<span><b>۹۸٪ رضایت کاربران</b><span>از ۱۲۰ مرکز آموزشی</span></span>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</section>' +

      '<section class="lp-trust">' +
        '<div class="lp-container">' +
          '<div class="lp-trust-card">' +
            '<div class="lp-trust-lead">' +
              '<h2>مورد اعتماد مراکز آموزشی</h2>' +
              '<span class="lp-big">۱۲۰+</span>' +
              '<p>آزمون‌ها، معلمان و دانش‌آموزانی که هر روز با اکس درس کار می‌کنند.</p>' +
            '</div>' +
            '<div class="lp-trust-stats">' +
              '<div class="lp-trust-stat"><b>۵۰,۰۰۰+</b><span>آزمون برگزارشده</span></div>' +
              '<div class="lp-trust-stat"><b>۹۸٪</b><span>رضایت کاربران</span></div>' +
              '<div class="lp-trust-stat"><b>۲۴/۷</b><span>پشتیبانی</span></div>' +
              '<div class="lp-trust-stat"><b>۹۹.۹٪</b><span>آپتایم</span></div>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</section>' +

      '<section class="lp-section lp-features" id="features">' +
        '<div class="lp-container">' +
          '<div class="lp-section-head">' +
            '<span class="lp-eyebrow">امکانات</span>' +
            '<h2 class="lp-h2">همه‌چیز برای برگزاری یک آزمون حرفه‌ای</h2>' +
            '<p class="lp-lead">از طراحی سؤال تا تحلیل نتیجه، همهٔ ابزارها در یک سامانهٔ یکپارچه.</p>' +
          '</div>' +
          '<div class="lp-grid">' + FEATURES.map(featureCard).join('') + '</div>' +
        '</div>' +
      '</section>' +

      '<section class="lp-section" id="faq">' +
        '<div class="lp-container">' +
          '<div class="lp-section-head">' +
            '<span class="lp-eyebrow">سوالات متداول</span>' +
            '<h2 class="lp-h2">پاسخ پرسش‌های شما</h2>' +
            '<p class="lp-lead">اگر پاسخ پرسش خود را پیدا نکردید، با ما در تماس باشید.</p>' +
          '</div>' +
          '<div class="lp-faq-list">' + FAQ.map(faqItem).join('') + '</div>' +
        '</div>' +
      '</section>' +

      '<footer class="lp-footer" id="contact">' +
        '<div class="lp-container">' +
          '<div class="lp-footer-grid">' +
            '<div class="lp-footer-brand">' +
              '<span class="lp-footer-wordmark"><i></i>اکس درس</span>' +
              '<p>سامانهٔ جامع مدیریت آزمون برای معلمان، مدارس و مراکز آموزشی؛ طراحی، برگزاری و تحلیل آزمون در یک فضا.</p>' +
            '</div>' +
            '<div>' +
              '<h3>دسترسی سریع</h3>' +
              '<ul>' +
                '<li><a href="#top">خانه</a></li>' +
                '<li><a href="#features">امکانات</a></li>' +
                '<li><a href="#faq">سوالات متداول</a></li>' +
                '<li><a href="/">ورود به سامانه</a></li>' +
              '</ul>' +
            '</div>' +
            '<div>' +
              '<h3>امکانات</h3>' +
              '<ul>' +
                '<li><a href="#features">طراحی سؤال</a></li>' +
                '<li><a href="#features">بانک سؤال</a></li>' +
                '<li><a href="#features">برگزاری آزمون</a></li>' +
                '<li><a href="#features">تحلیل نتایج</a></li>' +
              '</ul>' +
            '</div>' +
            '<div>' +
              '<h3>اطلاعات تماس</h3>' +
              '<ul>' +
                '<li><span class="lp-contact-item">' + ICON.support + '<span>۰۲۱–۹۱۰۰۲۰۳۰</span></span></li>' +
                '<li><span class="lp-contact-item">' + ICON.mail + '<span>info@xdars.ir</span></span></li>' +
                '<li><span class="lp-contact-item">' + ICON.pin + '<span>تهران، ایران</span></span></li>' +
              '</ul>' +
            '</div>' +
          '</div>' +
          '<div class="lp-footer-bottom">' +
            '<span>© ۲۰۲۵ اکس درس. تمامی حقوق محفوظ است.</span>' +
            '<span>ساخته شده با <span class="lp-heart">♥</span> برای معلمان و دانش‌آموزان</span>' +
          '</div>' +
        '</div>' +
      '</footer>';
  }

  function wireMenu(host) {
    const header = host.querySelector('.lp-header');
    const burger = host.querySelector('[data-lp-burger]');
    if (!header || !burger) return;
    const setOpen = (open) => {
      header.classList.toggle('lp-open', open);
      burger.setAttribute('aria-expanded', open ? 'true' : 'false');
      burger.setAttribute('aria-label', open ? 'بستن فهرست' : 'نمایش فهرست');
    };
    burger.addEventListener('click', () => setOpen(!header.classList.contains('lp-open')));
    // A link that stays on this page closes the panel; the app link navigates.
    host.querySelectorAll('.lp-nav a').forEach((link) => link.addEventListener('click', () => setOpen(false)));
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') setOpen(false);
    });
  }

  function render() {
    const host = document.getElementById('app');
    if (!host) return;
    host.innerHTML = template();
    host.classList.add('lp');
    document.body.classList.add('lp-body');
    document.title = 'اکس درس — سامانه جامع مدیریت آزمون';
    const logo = host.querySelector('[data-lp-logo]');
    if (logo && CM.brand && CM.brand.logo) logo.src = CM.brand.logo;
    wireMenu(host);
  }

  function isSiteRoute(win) {
    const view = win || root;
    const pathname = String((view.location && view.location.pathname) || '/');
    return SITE_ROUTE.test(pathname);
  }

  CM.landing = { isSiteRoute: isSiteRoute, render: render };
})(typeof window !== 'undefined' ? window : globalThis);
