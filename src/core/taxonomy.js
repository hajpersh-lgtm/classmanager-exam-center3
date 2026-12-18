/*
 * Xdars — question taxonomy.
 *
 * One shared source of truth for grades, subjects, chapters, topics, question
 * types and difficulty levels. It is pure data + pure functions: the browser
 * (offline workspace and server UI) and the Node backend both load this file,
 * so the standard catalog and the duplicate-detection rules cannot drift apart.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  const GRADES = [
    { name: 'اول', level: 'ابتدایی', position: 1 },
    { name: 'دوم', level: 'ابتدایی', position: 2 },
    { name: 'سوم', level: 'ابتدایی', position: 3 },
    { name: 'چهارم', level: 'ابتدایی', position: 4 },
    { name: 'پنجم', level: 'ابتدایی', position: 5 },
    { name: 'ششم', level: 'ابتدایی', position: 6 },
    { name: 'هفتم', level: 'متوسطه اول', position: 7 },
    { name: 'هشتم', level: 'متوسطه اول', position: 8 },
    { name: 'نهم', level: 'متوسطه اول', position: 9 },
    { name: 'دهم', level: 'متوسطه دوم', position: 10 },
    { name: 'یازدهم', level: 'متوسطه دوم', position: 11 },
    { name: 'دوازدهم', level: 'متوسطه دوم', position: 12 }
  ];

  const SUBJECTS = [
    'ریاضی',
    'حسابان',
    'هندسه',
    'فیزیک',
    'شیمی',
    'زیست‌شناسی',
    'علوم',
    'علوم تجربی',
    'فارسی',
    'مطالعات اجتماعی',
    'عربی',
    'انگلیسی',
    'هدیه‌های آسمان',
    'پیام‌های آسمان',
    'دین و زندگی',
    'قرآن',
    'تفکر و پژوهش',
    'کار و فناوری',
    'آمادگی دفاعی',
    'کارگاه کارآفرینی'
  ];

  /** Which subjects each grade teaches; a subject may be shared by many grades. */
  const GRADE_SUBJECTS = {
    'اول': ['ریاضی', 'فارسی', 'علوم', 'هدیه‌های آسمان'],
    'دوم': ['ریاضی', 'فارسی', 'علوم', 'هدیه‌های آسمان'],
    'سوم': ['ریاضی', 'فارسی', 'علوم', 'مطالعات اجتماعی', 'هدیه‌های آسمان'],
    'چهارم': ['ریاضی', 'فارسی', 'علوم', 'مطالعات اجتماعی', 'هدیه‌های آسمان'],
    'پنجم': ['ریاضی', 'فارسی', 'علوم', 'مطالعات اجتماعی', 'هدیه‌های آسمان'],
    'ششم': ['ریاضی', 'فارسی', 'علوم', 'مطالعات اجتماعی', 'هدیه‌های آسمان', 'تفکر و پژوهش'],
    'هفتم': ['ریاضی', 'علوم تجربی', 'فارسی', 'مطالعات اجتماعی', 'عربی', 'انگلیسی', 'پیام‌های آسمان', 'کار و فناوری'],
    'هشتم': ['ریاضی', 'علوم تجربی', 'فارسی', 'مطالعات اجتماعی', 'عربی', 'انگلیسی', 'پیام‌های آسمان', 'کار و فناوری'],
    'نهم': ['ریاضی', 'علوم تجربی', 'فارسی', 'مطالعات اجتماعی', 'عربی', 'انگلیسی', 'پیام‌های آسمان', 'کار و فناوری'],
    'دهم': ['ریاضی', 'هندسه', 'فیزیک', 'شیمی', 'زیست‌شناسی', 'فارسی', 'عربی', 'انگلیسی', 'دین و زندگی', 'آمادگی دفاعی', 'کارگاه کارآفرینی'],
    'یازدهم': ['ریاضی', 'حسابان', 'هندسه', 'فیزیک', 'شیمی', 'زیست‌شناسی', 'فارسی', 'عربی', 'انگلیسی', 'دین و زندگی'],
    'دوازدهم': ['ریاضی', 'حسابان', 'هندسه', 'فیزیک', 'شیمی', 'زیست‌شناسی', 'فارسی', 'عربی', 'انگلیسی', 'دین و زندگی']
  };

  /** Ordered chapters per subject and grade. */
  const CHAPTERS = {
    'ریاضی': {
      'اول': ['عدد و رقم', 'شمارش و الگوها', 'جمع و تفریق', 'شکل‌های هندسی', 'اندازه‌گیری'],
      'دوم': ['عددهای سه‌رقمی', 'جمع و تفریق', 'ضرب و تقسیم', 'کسرها', 'شکل‌های هندسی', 'اندازه‌گیری'],
      'سوم': ['عددهای چهاررقمی', 'جمع و تفریق', 'ضرب و تقسیم', 'کسرها', 'محیط و مساحت', 'آمار و احتمال'],
      'چهارم': ['عددها و الگوها', 'کسرها', 'ضرب و تقسیم', 'اندازه‌گیری', 'محیط و مساحت', 'آمار و احتمال'],
      'پنجم': ['عددها و الگوها', 'کسرها', 'نسبت و درصد', 'تقارن و چندضلعی‌ها', 'اندازه‌گیری', 'حجم و مساحت', 'آمار و احتمال'],
      'ششم': ['عددها و الگوها', 'کسرها', 'اعداد اعشاری', 'نسبت و درصد', 'هندسه و تقارن', 'اندازه‌گیری', 'آمار و احتمال'],
      'هفتم': ['راهبردهای حل مسئله', 'عددهای صحیح', 'جبر و معادله', 'هندسه و استدلال', 'شمارنده‌ها و اعداد اول', 'سطح و حجم', 'توان و جذر', 'بردار و مختصات', 'آمار و احتمال'],
      'هشتم': ['عددهای صحیح و گویا', 'عددهای اول', 'چندضلعی‌ها', 'جبر و معادله', 'بردار و مختصات', 'مثلث', 'توان و جذر', 'آمار و احتمال', 'دایره'],
      'نهم': ['مجموعه‌ها', 'عددهای حقیقی', 'استدلال و اثبات', 'توان و ریشه', 'عبارت‌های جبری', 'خط و معادله‌های خطی', 'عبارت‌های گویا', 'حجم و مساحت', 'دوران و تبدیل‌های هندسی'],
      'دهم': ['مجموعه، الگو و دنباله', 'مثلثات', 'توان‌های رسا', 'چندجمله‌ای‌ها و معادله‌ها', 'تابع', 'شمارش و احتمال', 'آمار'],
      'یازدهم': ['هندسه تحلیلی', 'تابع', 'توابع نمایی و لگاریتمی', 'مثلثات', 'حد و پیوستگی', 'آمار و احتمال'],
      'دوازدهم': ['تابع', 'مثلثات', 'حدهای نامتناهی', 'مشتق', 'کاربرد مشتق', 'احتمال']
    },
    'حسابان': {
      'یازدهم': ['جبر و معادله', 'تابع', 'توابع نمایی و لگاریتمی', 'مثلثات', 'حد و پیوستگی', 'مشتق'],
      'دوازدهم': ['تابع', 'مثلثات', 'حدهای نامتناهی', 'مشتق', 'کاربرد مشتق']
    },
    'هندسه': {
      'دهم': ['ترسیم‌های هندسی و استدلال', 'قضیه تالس و تشابه', 'چندضلعی‌ها', 'تجسم فضایی'],
      'یازدهم': ['دایره', 'تبدیل‌های هندسی', 'روابط طولی در مثلث'],
      'دوازدهم': ['ماتریس و دترمینان', 'هندسه فضایی', 'مقاطع مخروطی']
    },
    'فیزیک': {
      'دهم': ['فیزیک و اندازه‌گیری', 'کار و انرژی', 'ویژگی‌های فیزیکی مواد', 'دما و گرما'],
      'یازدهم': ['الکتریسیته ساکن', 'جریان الکتریکی', 'مغناطیس', 'القای الکترومغناطیسی'],
      'دوازدهم': ['حرکت بر خط راست', 'دینامیک', 'نوسان و موج', 'برهم‌کنش‌های موج', 'آشنایی با فیزیک اتمی و هسته‌ای']
    },
    'شیمی': {
      'دهم': ['کیهان زادگاه الفبای هستی', 'ردپای گازها در زندگی', 'آب آهنگ زندگی'],
      'یازدهم': ['قدر هدایای زمینی', 'در پی غذای سالم', 'پوشاک نیازی پایان‌ناپذیر'],
      'دوازدهم': ['مولکول‌ها در خدمت تندرستی', 'آسایش و رفاه در سایه شیمی', 'شیمی جلوه‌ای از هنر و زیبایی']
    },
    'زیست‌شناسی': {
      'دهم': ['دنیای زنده', 'گوارش و جذب مواد', 'تبادلات گازی', 'گردش مواد', 'تنظیم اسمزی', 'از یاخته تا گیاه', 'جذب و انتقال مواد در گیاهان'],
      'یازدهم': ['تنظیم عصبی', 'حواس', 'دستگاه حرکتی', 'تنظیم شیمیایی', 'ایمنی', 'تقسیم یاخته', 'تولید مثل', 'تولید مثل نهان‌دانگان', 'پاسخ گیاهان'],
      'دوازدهم': ['مولکول‌های اطلاعاتی', 'جریان اطلاعات در یاخته', 'انتقال اطلاعات در نسل‌ها', 'تغییر در اطلاعات وراثتی', 'از ماده به انرژی', 'فناوری‌های نوین زیستی']
    },
    'علوم': {
      'اول': ['جانداران', 'مواد', 'زمین و آسمان', 'انرژی'],
      'دوم': ['جانداران', 'مواد', 'زمین و آسمان', 'انرژی'],
      'سوم': ['جانداران', 'مواد و تغییرها', 'زمین و آسمان', 'انرژی و نیرو'],
      'چهارم': ['جانداران', 'مواد و تغییرها', 'زمین و آسمان', 'انرژی و نیرو'],
      'پنجم': ['جانداران', 'مواد و تغییرها', 'زمین و آسمان', 'انرژی و نیرو'],
      'ششم': ['جانداران', 'مواد و تغییرها', 'زمین و آسمان', 'انرژی و نیرو']
    },
    'علوم تجربی': {
      'هفتم': ['تجربه و تفکر', 'اندازه‌گیری', 'اتم‌ها الفبای مواد', 'مواد پیرامون ما', 'از معدن تا خانه', 'سفر آب روی زمین', 'سفر آب درون زمین', 'انرژی و تبدیل‌های آن', 'منابع انرژی', 'گرما و بهینه‌سازی', 'یاخته و سازمان‌بندی', 'سفره سلامت', 'از همه مهربان‌تر'],
      'هشتم': ['مخلوط و جداسازی مواد', 'تغییرهای شیمیایی در خدمت زندگی', 'از درون اتم چه خبر', 'تنظیم عصبی', 'حس و حرکت', 'تنظیم شیمیایی', 'الفبای زیست‌فناوری', 'تولید مثل', 'الکتریسیته', 'مغناطیس', 'نیرو', 'فشار و آثار آن', 'سفر غذا', 'گردش مواد', 'شکست نور'],
      'نهم': ['مواد و نقش آن‌ها در زندگی', 'رفتار اتم‌ها با یکدیگر', 'به دنبال محیطی بهتر برای زندگی', 'حرکت چیست', 'نیرو', 'زمین‌ساخت ورقه‌ای', 'آثاری از گذشته زمین', 'ماشین‌ها', 'فشار و آثار آن', 'نگاهی به فضا', 'گوناگونی جانداران', 'دنیای گیاهان', 'جانوران بی‌مهره', 'جانوران مهره‌دار']
    },
    'فارسی': {
      'اول': ['نگاره‌ها', 'آموزش نشانه‌ها', 'خواندن و نوشتن'],
      'دوم': ['نهادها', 'مدرسه', 'ایران', 'نام‌آوران', 'راه زندگی', 'طبیعت'],
      'سوم': ['نهادها', 'بهداشت', 'ایران', 'راه زندگی', 'طبیعت', 'آفرینش'],
      'چهارم': ['آفریدگار', 'داستان‌ها', 'ایران', 'نام‌آوران', 'راه زندگی', 'طبیعت'],
      'پنجم': ['آفریدگار', 'داستان‌ها', 'ایران', 'نام‌آوران', 'راه زندگی', 'طبیعت'],
      'ششم': ['آفریدگار', 'داستان‌ها', 'ایران', 'نام‌آوران', 'راه زندگی', 'طبیعت'],
      'هفتم': ['زیبایی آفرینش', 'شکفتن', 'سبک زندگی', 'نام‌آوران', 'اسلام و انقلاب', 'ادبیات بومی'],
      'هشتم': ['زیبایی آفرینش', 'شکفتن', 'سبک زندگی', 'نام‌آوران', 'اسلام و انقلاب', 'ادبیات بومی'],
      'نهم': ['زیبایی آفرینش', 'شکفتن', 'سبک زندگی', 'نام‌آوران', 'اسلام و انقلاب', 'ادبیات بومی'],
      'دهم': ['ادبیات تعلیمی', 'ادبیات پایداری', 'ادبیات غنایی', 'ادبیات انقلاب', 'ادبیات جهان', 'ادبیات بومی'],
      'یازدهم': ['ادبیات تعلیمی', 'ادبیات پایداری', 'ادبیات غنایی', 'ادبیات انقلاب', 'ادبیات جهان', 'ادبیات بومی'],
      'دوازدهم': ['ادبیات تعلیمی', 'ادبیات پایداری', 'ادبیات غنایی', 'ادبیات انقلاب', 'ادبیات جهان', 'ادبیات بومی']
    },
    'مطالعات اجتماعی': {
      'سوم': ['خانواده', 'مدرسه', 'محله', 'شهر و روستا'],
      'چهارم': ['خانواده و محله', 'شهر و روستا', 'ایران و همسایگان'],
      'پنجم': ['خانواده و جامعه', 'ایران و همسایگان', 'زندگی در ایران'],
      'ششم': ['خانواده و جامعه', 'ایران و همسایگان', 'زندگی در ایران', 'اقتصاد'],
      'هفتم': ['حقوق و مسئولیت‌ها', 'شهروندی', 'جغرافیای ایران', 'تاریخ ایران'],
      'هشتم': ['حقوق و مسئولیت‌ها', 'شهروندی', 'جغرافیای ایران', 'تاریخ ایران'],
      'نهم': ['حقوق و مسئولیت‌ها', 'شهروندی', 'جغرافیای ایران', 'تاریخ ایران']
    },
    'عربی': {
      'هفتم': ['درس‌های پایه', 'واژگان', 'قواعد'],
      'هشتم': ['درس‌های پایه', 'واژگان', 'قواعد'],
      'نهم': ['درس‌های پایه', 'واژگان', 'قواعد'],
      'دهم': ['درس‌های پایه', 'واژگان', 'قواعد', 'ترجمه'],
      'یازدهم': ['درس‌های پایه', 'واژگان', 'قواعد', 'ترجمه'],
      'دوازدهم': ['درس‌های پایه', 'واژگان', 'قواعد', 'ترجمه']
    },
    'انگلیسی': {
      'هفتم': ['واژگان', 'دستور زبان', 'خواندن', 'نوشتن'],
      'هشتم': ['واژگان', 'دستور زبان', 'خواندن', 'نوشتن'],
      'نهم': ['واژگان', 'دستور زبان', 'خواندن', 'نوشتن'],
      'دهم': ['واژگان', 'دستور زبان', 'خواندن', 'نوشتن'],
      'یازدهم': ['واژگان', 'دستور زبان', 'خواندن', 'نوشتن'],
      'دوازدهم': ['واژگان', 'دستور زبان', 'خواندن', 'نوشتن']
    },
    'هدیه‌های آسمان': {
      'اول': ['خدا', 'پیامبران', 'اهل بیت', 'اخلاق', 'احکام', 'قرآن'],
      'دوم': ['خدا', 'پیامبران', 'اهل بیت', 'اخلاق', 'احکام', 'قرآن'],
      'سوم': ['خدا', 'پیامبران', 'اهل بیت', 'اخلاق', 'احکام', 'قرآن'],
      'چهارم': ['خدا', 'پیامبران', 'اهل بیت', 'اخلاق', 'احکام', 'قرآن'],
      'پنجم': ['خدا', 'پیامبران', 'اهل بیت', 'اخلاق', 'احکام', 'قرآن'],
      'ششم': ['خدا', 'پیامبران', 'اهل بیت', 'اخلاق', 'احکام', 'قرآن']
    },
    'پیام‌های آسمان': {
      'هفتم': ['خدا', 'پیامبران', 'اهل بیت', 'اخلاق', 'احکام', 'قرآن'],
      'هشتم': ['خدا', 'پیامبران', 'اهل بیت', 'اخلاق', 'احکام', 'قرآن'],
      'نهم': ['خدا', 'پیامبران', 'اهل بیت', 'اخلاق', 'احکام', 'قرآن']
    },
    'دین و زندگی': {
      'دهم': ['توحید', 'نبوت', 'معاد', 'اخلاق', 'احکام', 'قرآن'],
      'یازدهم': ['توحید', 'نبوت', 'معاد', 'اخلاق', 'احکام', 'قرآن'],
      'دوازدهم': ['توحید', 'نبوت', 'معاد', 'اخلاق', 'احکام', 'قرآن']
    },
    'تفکر و پژوهش': {
      'ششم': ['مهارت‌های تفکر', 'پژوهش', 'حل مسئله']
    },
    'کار و فناوری': {
      'هفتم': ['فناوری و ابزار', 'طراحی و ساخت', 'کار با رایانه', 'کسب‌وکار'],
      'هشتم': ['فناوری و ابزار', 'طراحی و ساخت', 'کار با رایانه', 'کسب‌وکار'],
      'نهم': ['فناوری و ابزار', 'طراحی و ساخت', 'کار با رایانه', 'کسب‌وکار']
    },
    'آمادگی دفاعی': {
      'دهم': ['دفاع و امنیت', 'جنگ نرم', 'امداد و نجات']
    },
    'کارگاه کارآفرینی': {
      'دهم': ['کارآفرینی', 'ایده و کسب‌وکار', 'مدیریت مالی']
    }
  };

  /** Seed topics: reusable starting points per subject (teachers can add more). */
  const TOPICS = {
    'ریاضی': ['جمع و تفریق', 'ضرب و تقسیم', 'کسرها', 'اعداد اعشاری', 'نسبت و درصد', 'معادله', 'هندسه', 'اندازه‌گیری', 'آمار و احتمال', 'الگوها'],
    'حسابان': ['تابع', 'حد', 'مشتق', 'مثلثات', 'لگاریتم'],
    'هندسه': ['مثلث', 'دایره', 'تشابه', 'هندسه فضایی', 'مختصات'],
    'فیزیک': ['حرکت', 'نیرو', 'انرژی', 'الکتریسیته', 'مغناطیس', 'موج', 'گرما'],
    'شیمی': ['ساختار اتم', 'پیوند شیمیایی', 'محلول‌ها', 'اسید و باز', 'الکتروشیمی', 'ترکیبات آلی'],
    'زیست‌شناسی': ['یاخته', 'ژنتیک', 'دستگاه‌های بدن', 'گیاهان', 'جانوران', 'بوم‌شناسی'],
    'علوم': ['مواد', 'انرژی', 'جانداران', 'زمین', 'نیرو', 'گرما', 'نور', 'الکتریسیته'],
    'علوم تجربی': ['مواد', 'انرژی', 'جانداران', 'زمین', 'نیرو', 'گرما', 'نور', 'الکتریسیته'],
    'فارسی': ['املا', 'دستور زبان', 'واژه‌آموزی', 'خواندن', 'نگارش', 'آرایه‌های ادبی', 'تاریخ ادبیات'],
    'مطالعات اجتماعی': ['جغرافیا', 'تاریخ', 'شهروندی', 'اقتصاد', 'حقوق'],
    'عربی': ['واژگان', 'قواعد', 'ترجمه', 'قرائت'],
    'انگلیسی': ['واژگان', 'گرامر', 'خواندن', 'نوشتن', 'شنیداری'],
    'هدیه‌های آسمان': ['توحید', 'نبوت', 'معاد', 'اخلاق', 'احکام', 'قرآن'],
    'پیام‌های آسمان': ['توحید', 'نبوت', 'معاد', 'اخلاق', 'احکام', 'قرآن'],
    'دین و زندگی': ['توحید', 'نبوت', 'معاد', 'اخلاق', 'احکام', 'قرآن'],
    'قرآن': ['روخوانی', 'تجوید', 'ترجمه', 'حفظ'],
    'تفکر و پژوهش': ['تفکر', 'پژوهش', 'حل مسئله'],
    'کار و فناوری': ['فناوری', 'طراحی', 'رایانه'],
    'آمادگی دفاعی': ['دفاع', 'امنیت', 'امداد'],
    'کارگاه کارآفرینی': ['کارآفرینی', 'کسب‌وکار', 'مدیریت مالی']
  };

  // ------------------------------------------------ official curriculum merge
  // The official branches, fields and per-field subject lists live in
  // curriculum.js (one data file). They are merged into the same catalog so a
  // grade, a field and a subject always come from one source.
  const CURRICULUM = CM.curriculum || {};
  const BRANCHES = (CURRICULUM.BRANCHES || []).slice();
  const FIELDS = (CURRICULUM.FIELDS || []).slice();
  const SECONDARY_GRADES = (CURRICULUM.SECONDARY_GRADES || ['دهم', 'یازدهم', 'دوازدهم']).slice();
  const FIELD_SUBJECTS = CURRICULUM.FIELD_SUBJECTS || {};
  // (شاخه, رشته) → subjects. Authoritative when present; the name-keyed map
  // above is only the legacy fallback for an older curriculum module.
  const FIELD_SUBJECT_ROWS = (CURRICULUM.FIELD_SUBJECT_ROWS || []).slice();

  (function mergeCurriculum() {
    const addSubject = (name) => {
      if (name && SUBJECTS.indexOf(name) < 0) SUBJECTS.push(name);
    };
    Object.keys(CURRICULUM.GRADE_SUBJECTS || {}).forEach((grade) => {
      const list = CURRICULUM.GRADE_SUBJECTS[grade] || [];
      list.forEach(addSubject);
      const existing = GRADE_SUBJECTS[grade] || (GRADE_SUBJECTS[grade] = []);
      list.forEach((name) => {
        if (existing.indexOf(name) < 0) existing.push(name);
      });
    });
    if (FIELD_SUBJECT_ROWS.length) {
      FIELD_SUBJECT_ROWS.forEach((row) => addSubject(row.subject));
    } else {
      Object.keys(FIELD_SUBJECTS).forEach((fieldName) => {
        const perGrade = FIELD_SUBJECTS[fieldName] || {};
        Object.keys(perGrade).forEach((grade) => {
          (perGrade[grade] || []).forEach(addSubject);
        });
      });
    }
    Object.keys(CURRICULUM.TOPICS || {}).forEach((subject) => {
      addSubject(subject);
      const list = CURRICULUM.TOPICS[subject] || [];
      const existing = TOPICS[subject] || (TOPICS[subject] = []);
      list.forEach((name) => {
        const key = normalizeTopicLite(name);
        if (!existing.some((item) => normalizeTopicLite(item) === key)) existing.push(name);
      });
    });
  })();

  /** Cheap key used while the catalog is being built (util may not be loaded). */
  function normalizeTopicLite(value) {
    return String(value == null ? '' : value)
      .replace(/[\u064a\u0649]/g, 'ی')
      .replace(/\u0643/g, 'ک')
      .replace(/[\u200c\u200d\u200e\u200f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function util() {
    return CM.util;
  }

  /**
   * Canonical key for a topic. Semantically identical spellings collapse to the
   * same key: extra/leading/trailing spaces, Arabic vs Persian yeh/kaf, Arabic
   * digits, diacritics, ZWNJ and punctuation. Genuinely different topics keep
   * different keys.
   */
  function normalizeTopic(value) {
    const U = util();
    const raw = String(value == null ? '' : value);
    // Punctuation is ignored too, so "کسرها." and "کسرها" are the same topic.
    const normalized = U
      ? U.normalizeAnswer(raw, { punctuation: true })
      : raw.toLowerCase().replace(/\s+/g, ' ').trim();
    return normalized.replace(/\s+/g, ' ').trim();
  }

  /**
   * Short names a teacher (or an AI extractor) writes for one standard subject.
   * They exist so the same subject is never stored twice: «مطالعات» and
   * «مطالعات اجتماعی» are one subject, not two. Only unambiguous short forms are
   * listed; anything else must be chosen from the standard list.
   */
  const SUBJECT_ALIAS_ROWS = [
    ['مطالعات', 'مطالعات اجتماعی'],
    ['اجتماعی', 'مطالعات اجتماعی'],
    ['ریاضیات', 'ریاضی'],
    ['ادبیات', 'فارسی'],
    ['ادبیات فارسی', 'فارسی'],
    ['زبان فارسی', 'فارسی'],
    ['زیست', 'زیست‌شناسی'],
    ['زبان انگلیسی', 'انگلیسی'],
    ['هدیه', 'هدیه‌های آسمان'],
    ['پیام', 'پیام‌های آسمان'],
    ['دینی', 'دین و زندگی'],
    ['حساب', 'حسابان']
  ];
  // Built on first use: the keys go through the same normalizer as the input,
  // so «زیست شناسی» and «زیست‌شناسی» reach the same alias.
  let subjectAliasMap = null;

  /**
   * Resolves a subject as a package or a form wrote it to the standard entry of
   * `names` (the workspace list, a grade's list or the whole catalog). Returns
   * '' when the value is not a known subject — the caller keeps the original
   * text and reports it instead of guessing a different subject.
   */
  function resolveSubject(names, value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    const list = Array.isArray(names) && names.length ? names : SUBJECTS;
    const direct = resolveName(list, raw);
    if (direct) return direct;
    if (!subjectAliasMap) {
      subjectAliasMap = new Map();
      SUBJECT_ALIAS_ROWS.forEach(([short, canonical]) => subjectAliasMap.set(normalizeTopic(short), canonical));
    }
    const alias = subjectAliasMap.get(normalizeTopic(raw));
    if (!alias) return '';
    return list.indexOf(alias) >= 0 ? alias : '';
  }

  /** Resolves a spelling variant to the canonical entry of a name list. */
  function resolveName(names, value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    const list = Array.isArray(names) ? names : [];
    if (list.indexOf(raw) >= 0) return raw;
    const key = normalizeTopic(raw);
    if (!key) return '';
    for (const name of list) {
      if (normalizeTopic(name) === key) return name;
    }
    return '';
  }

  /**
   * The classification keys stored next to a question payload. They are derived
   * server-side (never trusted from a client) so a filter matches across spelling
   * variants of an old question.
   */
  function classification(payload) {
    const data = payload || {};
    const text = (value) => String(value == null ? '' : value).trim();
    const grade = text(data.grade);
    const branch = text(data.branch);
    const field = text(data.field);
    const subject = text(data.subject);
    const chapter = text(data.chapter);
    const topic = text(data.topic);
    const difficulty = text(data.difficulty);
    return {
      gradeKey: normalizeTopic(grade),
      branchKey: normalizeTopic(branch),
      fieldKey: normalizeTopic(field),
      subjectKey: normalizeTopic(subject),
      chapterKey: normalizeTopic(chapter),
      topicKey: normalizeTopic(topic),
      difficultyKey: normalizeTopic(difficulty)
    };
  }

  /** Normalized haystack used for Persian-tolerant full-text search. */
  function searchText(payload) {
    const data = payload || {};
    const tags = Array.isArray(data.tags) ? data.tags.join(' ') : String(data.tags || '');
    return normalizeTopic(
      [data.text, data.chapter, data.topic, data.subject, data.grade, data.branch, data.field, tags, data.explanation]
        .filter((value) => value != null && String(value).trim() !== '')
        .join(' ')
    );
  }

  function sortedGrades(rows) {
    return (rows || []).slice().sort((a, b) => Number(a.position || 0) - Number(b.position || 0));
  }

  /** Builds the flat catalog shape the API also returns. */
  function buildCatalog(seed) {
    const data = seed || SEED;
    const gradeSubjects = [];
    Object.keys(GRADE_SUBJECTS).forEach((grade) => {
      if (data.grades && !data.grades.some((row) => row.name === grade)) return;
      GRADE_SUBJECTS[grade].forEach((subject, index) => {
        gradeSubjects.push({ grade: grade, subject: subject, position: index });
      });
    });
    const chapters = [];
    Object.keys(CHAPTERS).forEach((subject) => {
      Object.keys(CHAPTERS[subject]).forEach((grade) => {
        CHAPTERS[subject][grade].forEach((name, index) => {
          chapters.push({ subject: subject, grade: grade, name: name, position: index });
        });
      });
    });
    const topics = [];
    Object.keys(TOPICS).forEach((subject) => {
      TOPICS[subject].forEach((name) => topics.push({ subject: subject, name: name }));
    });
    // Grades 10–12 split into شاخه/رشته: the field carries its own subject list.
    const fieldSubjects = [];
    if (FIELD_SUBJECT_ROWS.length) {
      FIELD_SUBJECT_ROWS.forEach((row) => {
        fieldSubjects.push({
          branch: row.branch,
          field: row.field,
          grade: row.grade,
          subject: row.subject,
          position: row.position
        });
      });
    } else {
      Object.keys(FIELD_SUBJECTS).forEach((fieldName) => {
        const fieldRow = FIELDS.find((row) => row.name === fieldName);
        const perGrade = FIELD_SUBJECTS[fieldName] || {};
        Object.keys(perGrade).forEach((grade) => {
          (perGrade[grade] || []).forEach((name, index) => {
            fieldSubjects.push({
              branch: fieldRow ? fieldRow.branch : '',
              field: fieldName,
              grade: grade,
              subject: name,
              position: index
            });
          });
        });
      });
    }
    return {
      grades: data.grades || GRADES,
      subjects: (data.subjects || SUBJECTS).map((row) => (typeof row === 'string' ? { name: row } : row)),
      gradeSubjects: gradeSubjects,
      chapters: chapters,
      topics: topics,
      branches: (data.branches || BRANCHES).slice(),
      fields: (data.fields || FIELDS).slice(),
      fieldSubjects: fieldSubjects
    };
  }

  const SEED = {
    grades: GRADES,
    subjects: SUBJECTS.map((name) => ({ name: name })),
    gradeSubjects: buildCatalog({ grades: GRADES, subjects: SUBJECTS }).gradeSubjects,
    chapters: buildCatalog({ grades: GRADES, subjects: SUBJECTS }).chapters,
    topics: buildCatalog({ grades: GRADES, subjects: SUBJECTS }).topics
  };

  let localCatalog = null;
  function catalog() {
    if (!localCatalog) localCatalog = buildCatalog(SEED);
    return localCatalog;
  }

  function gradeNames(source) {
    const c = source || catalog();
    return sortedGrades(c.grades).map((row) => row.name);
  }

  function subjectsForGrade(grade, source) {
    const c = source || catalog();
    if (!grade) return [];
    const allowed = new Set(
      (c.gradeSubjects || []).filter((row) => row.grade === grade).map((row) => row.subject)
    );
    // Grades 10–12 have no single list: their subjects come from the field.
    (c.fieldSubjects || [])
      .filter((row) => row.grade === grade)
      .forEach((row) => allowed.add(row.subject));
    if (!allowed.size) return [];
    return (c.subjects || [])
      .map((row) => row.name)
      .filter((name) => allowed.has(name));
  }

  /** Branches a grade splits into (none before دهم). */
  function branchesForGrade(grade, source) {
    const c = source || catalog();
    if (!grade) return [];
    const names = new Set(
      (c.fields || [])
        .filter((row) => row.active !== false && (c.fieldSubjects || []).some((link) => link.field === row.name && link.grade === grade))
        .map((row) => row.branch)
    );
    return (c.branches || []).map((row) => row.name).filter((name) => names.has(name));
  }

  /** The official fields of one branch for a grade (empty before دهم). */
  function fieldsForGrade(grade, branch, source) {
    const c = source || catalog();
    if (!grade) return [];
    const linked = new Set(
      (c.fieldSubjects || []).filter((row) => row.grade === grade).map((row) => row.field)
    );
    return (c.fields || [])
      .filter((row) => row.active !== false && linked.has(row.name))
      .filter((row) => !branch || row.branch === branch)
      .slice()
      .sort((a, b) => Number(a.position || 0) - Number(b.position || 0))
      .map((row) => row.name);
  }

  /**
   * The subjects a field teaches in one grade, in curriculum order. A رشته
   * name can exist in two شاخه‌ها with different framework subjects, so pass
   * the branch to keep the two lists apart; without it the name matches both.
   */
  function subjectsForField(grade, fieldName, source, branch) {
    const c = source || catalog();
    if (!grade || !fieldName) return [];
    const wanted = branch ? String(branch).trim() : '';
    return (c.fieldSubjects || [])
      .filter((row) => row.grade === grade && row.field === fieldName && (!wanted || row.branch === wanted))
      .slice()
      .sort((a, b) => Number(a.position || 0) - Number(b.position || 0))
      .map((row) => row.subject)
      .filter((name, index, list) => list.indexOf(name) === index);
  }

  /**
   * The branch a field belongs to. A name shared by two branches is ambiguous,
   * so the caller's current branch wins when that branch offers the field;
   * otherwise the first match is returned.
   */
  function branchOfField(fieldName, source, preferredBranch) {
    const c = source || catalog();
    const rows = (c.fields || []).filter((item) => item.name === fieldName);
    if (!rows.length) return '';
    const preferred = preferredBranch ? String(preferredBranch).trim() : '';
    const inPreferred = preferred ? rows.find((row) => row.branch === preferred) : null;
    return (inPreferred || rows[0]).branch;
  }

  function chaptersFor(subject, grade, source) {
    const c = source || catalog();
    if (!subject) return [];
    return (c.chapters || [])
      .filter((row) => row.subject === subject && (row.grade == null || row.grade === grade || grade == null))
      .slice()
      .sort((a, b) => Number(a.position || 0) - Number(b.position || 0))
      .map((row) => row.name)
      .filter((name, index, list) => list.indexOf(name) === index);
  }

  function topicsFor(subject, source) {
    const c = source || catalog();
    if (!subject) return (c.topics || []).map((row) => row.name);
    return (c.topics || [])
      .filter((row) => !row.subject || row.subject === subject)
      .map((row) => row.name)
      .filter((name, index, list) => list.indexOf(name) === index);
  }

  function questionTypes() {
    const S = CM.schema;
    const map = S && S.QUESTION_TYPES ? S.QUESTION_TYPES : {};
    return Object.keys(map).map((value) => ({ value: value, label: map[value].label, auto: map[value].auto }));
  }

  /**
   * Catalog for the offline workspace: the standard catalog plus the workspace's
   * own subjects, topics saved in settings, and topics that already exist on a
   * question. Nothing the teacher used before disappears from the lists.
   */
  function workspaceCatalog(workspace, questions) {
    const base = buildCatalog(SEED);
    const ws = workspace || {};
    const extraSubjects = (ws.subjects || [])
      .map((row) => (typeof row === 'string' ? row : row && row.name))
      .filter(Boolean);
    extraSubjects.forEach((name) => {
      if (!base.subjects.some((row) => row.name === name)) base.subjects.push({ name: name });
      base.grades.forEach((grade) => {
        if (!base.gradeSubjects.some((row) => row.grade === grade.name && row.subject === name)) {
          base.gradeSubjects.push({ grade: grade.name, subject: name, position: 900 });
        }
      });
    });
    const savedTopics = ws.settings && Array.isArray(ws.settings.topics) ? ws.settings.topics : [];
    savedTopics.forEach((row) => {
      if (!row || !row.name) return;
      const key = normalizeTopic(row.name);
      if (base.topics.some((item) => normalizeTopic(item.name) === key && (item.subject || '') === (row.subject || ''))) return;
      base.topics.push({ subject: row.subject || null, name: row.name });
    });
    (questions || []).forEach((question) => {
      if (!question || !question.subject || !question.topic) return;
      const key = normalizeTopic(question.topic);
      if (base.topics.some((item) => normalizeTopic(item.name) === key && (item.subject || '') === question.subject)) return;
      base.topics.push({ subject: question.subject, name: question.topic });
    });
    return base;
  }

  function difficulties() {
    const S = CM.schema;
    return S && Array.isArray(S.DIFFICULTIES) ? S.DIFFICULTIES.slice() : ['آسان', 'متوسط', 'دشوار'];
  }

  /**
   * Adds a topic the teacher typed to a local (offline) catalog. Returns the
   * canonical name; an equivalent existing topic is reused instead of adding a
   * duplicate.
   */
  function addLocalTopic(subject, name, source) {
    const c = source || catalog();
    const canonical = String(name || '').trim();
    if (!canonical) return '';
    const key = normalizeTopic(canonical);
    const existing = (c.topics || []).find(
      (row) => (!subject || !row.subject || row.subject === subject) && normalizeTopic(row.name) === key
    );
    if (existing) return existing.name;
    c.topics = c.topics || [];
    c.topics.push({ subject: subject || null, name: canonical });
    return canonical;
  }

  CM.taxonomy = {
    GRADES,
    SUBJECTS,
    GRADE_SUBJECTS,
    CHAPTERS,
    TOPICS,
    BRANCHES,
    FIELDS,
    FIELD_SUBJECTS,
    FIELD_SUBJECT_ROWS,
    SECONDARY_GRADES,
    SEED,
    catalog,
    buildCatalog,
    gradeNames,
    branchesForGrade,
    fieldsForGrade,
    subjectsForField,
    branchOfField,
    subjectsForGrade,
    chaptersFor,
    topicsFor,
    normalizeTopic,
    resolveName,
    resolveSubject,
    classification,
    searchText,
    questionTypes,
    difficulties,
    addLocalTopic,
    workspaceCatalog
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.taxonomy;
})(typeof window !== 'undefined' ? window : globalThis);
