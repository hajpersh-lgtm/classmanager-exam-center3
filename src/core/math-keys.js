/*
 * Xdars — the Persian math keyboard.
 *
 * Pure data: every key the teacher can press, grouped in the ten categories a
 * school book actually uses. A key carries the LaTeX template it inserts (`#`
 * marks a slot, see `CM.mathText.expandTemplate`), the plain character it
 * inserts when the caret is in the prose rather than inside a formula, and a
 * Persian name that is both the tooltip and the accessible label — a teacher who
 * does not know LaTeX reads «کسر با خط افقی» and gets a real fraction.
 *
 * No engine, no DOM: the tests read this table directly, so a key can never
 * point at a template the renderer refuses.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});

  function key(label, title, template, extra) {
    return Object.assign({ label: label, title: title, template: template }, extra || {});
  }

  // Persian digits inside a formula are written as `\text{…}`: the digit is the
  // character the teacher pressed, and `\text` is what makes the renderer draw
  // it with the reading font instead of asking for a math symbol it does not
  // have. Outside a formula the same key inserts the bare digit.
  const PERSIAN_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
  const LATIN_DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

  const categories = [
    {
      id: 'numbers',
      label: 'اعداد و عملگرها',
      keys: []
        .concat(
          PERSIAN_DIGITS.map((digit) =>
            key(digit, 'رقم فارسی ' + digit, '\\text{' + digit + '}', { text: digit })
          )
        )
        .concat(
          LATIN_DIGITS.map((digit) => key(digit, 'رقم لاتین ' + digit, digit, { text: digit }))
        )
        .concat([
          key('+', 'جمع', '+', { text: '+' }),
          key('−', 'تفریق', '-', { text: '−' }),
          key('×', 'ضرب', '\\times', { text: '×' }),
          key('÷', 'تقسیم', '\\div', { text: '÷' }),
          key('(', 'پرانتز باز', '(', { text: '(' }),
          key(')', 'پرانتز بسته', ')', { text: ')' }),
          key('( )', 'پرانتز با محتوای دلخواه', '\\left( # \\right)'),
          key('=', 'مساوی', '=', { text: '=' }),
          key('٫', 'ممیز اعشار', '\\text{٫}', { text: '٫' }),
          key('٪', 'درصد', '\\%', { text: '٪' }),
          key('|x|', 'قدر مطلق', '\\left| # \\right|')
        ])
    },
    {
      id: 'fractions',
      label: 'کسرها',
      keys: [
        key('کسر', 'کسر با خط افقی', '\\frac{#}{#}'),
        key('کسر مرکب', 'کسر مرکب (صورت و مخرج بزرگ‌تر)', '\\dfrac{#}{#}'),
        key('کسر تو در تو', 'کسر تو در تو', '\\frac{\\frac{#}{#}}{#}'),
        key('کسر زنجیره‌ای', 'کسر زنجیره‌ای', '#+\\frac{1}{#+\\frac{1}{#}}'),
        key('عدد مخلوط', 'عدد مخلوط', '#\\frac{#}{#}'),
        key('سه‌طبقه', 'کسر سه‌طبقه', '\\frac{\\frac{#}{#}}{\\frac{#}{#}}')
      ]
    },
    {
      id: 'powers',
      label: 'توان و ریشه',
      keys: [
        key('توان', 'توان (بالانویس)', '#^{#}'),
        key('زیرنویس', 'زیرنویس (اندیس)', '#_{#}'),
        key('√', 'ریشه دوم', '\\sqrt{#}'),
        key('∛', 'ریشه سوم', '\\sqrt[3]{#}'),
        key('ⁿ√', 'ریشه با درجهٔ دلخواه', '\\sqrt[#]{#}'),
        key('توان منفی', 'توان منفی', '#^{-#}'),
        key('توان کسری', 'توان کسری', '#^{\\frac{#}{#}}')
      ]
    },
    {
      id: 'relations',
      label: 'مقایسه و رابطه‌ها',
      keys: [
        key('>', 'بزرگ‌تر از', '>', { text: '>' }),
        key('<', 'کوچک‌تر از', '<', { text: '<' }),
        key('≥', 'بزرگ‌تر یا مساوی', '\\ge', { text: '≥' }),
        key('≤', 'کوچک‌تر یا مساوی', '\\le', { text: '≤' }),
        key('=', 'مساوی', '=', { text: '=' }),
        key('≠', 'نامساوی', '\\neq', { text: '≠' }),
        key('≈', 'تقریب (تقریباً مساوی)', '\\approx', { text: '≈' }),
        key('∝', 'تناسب مستقیم', '\\propto', { text: '∝' }),
        key('≡', 'معادل (هم‌ارز)', '\\equiv', { text: '≡' })
      ]
    },
    {
      id: 'geometry',
      label: 'هندسه',
      keys: [
        key('∠', 'زاویه', '\\angle', { text: '∠' }),
        key('°', 'درجه', '^{\\circ}', { text: '°' }),
        key('⊥', 'عمود', '\\perp', { text: '⊥' }),
        key('∥', 'موازی', '\\parallel', { text: '∥' }),
        key('≅', 'مساوی (هم‌نهشت)', '\\cong', { text: '≅' }),
        key('∼', 'تشابه', '\\sim', { text: '∼' }),
        key('≃', 'تجانس', '\\simeq', { text: '≃' }),
        key('AB', 'پاره‌خط', '\\overline{#}'),
        key('→', 'بردار', '\\vec{#}'),
        key('△', 'مثلث', '\\triangle', { text: '△' })
      ]
    },
    {
      id: 'sets',
      label: 'مجموعه‌ها',
      keys: [
        key('∈', 'عضویت', '\\in', { text: '∈' }),
        key('∉', 'عضو نیست', '\\notin', { text: '∉' }),
        key('⊂', 'زیرمجموعه', '\\subset', { text: '⊂' }),
        key('∪', 'اجتماع', '\\cup', { text: '∪' }),
        key('∩', 'اشتراک', '\\cap', { text: '∩' }),
        key('∅', 'مجموعهٔ تهی', '\\varnothing', { text: '∅' }),
        key('(a,b)', 'بازهٔ باز', '\\left( # , # \\right)'),
        key('[a,b]', 'بازهٔ بسته', '\\left[ # , # \\right]'),
        key('(a,b]', 'بازهٔ نیم‌باز', '\\left( # , # \\right]')
      ]
    },
    {
      id: 'symbols',
      label: 'نمادهای یونانی و ریاضی',
      keys: [
        key('π', 'پی', '\\pi', { text: 'π' }),
        key('α', 'آلفا', '\\alpha', { text: 'α' }),
        key('β', 'بتا', '\\beta', { text: 'β' }),
        key('θ', 'تتا', '\\theta', { text: 'θ' }),
        key('Δ', 'دلتا', '\\Delta', { text: 'Δ' }),
        key('Σ', 'سیگما', '\\Sigma', { text: 'Σ' }),
        key('λ', 'لامبدا', '\\lambda', { text: 'λ' }),
        key('μ', 'مو', '\\mu', { text: 'μ' }),
        key('ω', 'امگا', '\\omega', { text: 'ω' }),
        key('∞', 'بی‌نهایت', '\\infty', { text: '∞' }),
        key('±', 'به‌علاوه یا منهای', '\\pm', { text: '±' }),
        key('Σi', 'سیگما با اندیس', '\\sum_{i=1}^{n}')
      ]
    },
    {
      id: 'functions',
      label: 'توابع و مثلثات',
      keys: [
        key('sin', 'سینوس', '\\sin'),
        key('cos', 'کسینوس', '\\cos'),
        key('tan', 'تانژانت', '\\tan'),
        key('cot', 'کتانژانت', '\\cot'),
        key('log', 'لگاریتم', '\\log'),
        key('ln', 'لگاریتم طبیعی', '\\ln'),
        key('f(x)', 'تابع', 'f\\left( # \\right)'),
        key('lim', 'حد', '\\lim_{# \\to #}')
      ]
    },
    {
      id: 'statistics',
      label: 'آمار و احتمال',
      keys: [
        key('x̄', 'میانگین', '\\bar{#}'),
        key('P(A)', 'احتمال', 'P\\left( # \\right)'),
        key('σ', 'انحراف معیار', '\\sigma', { text: 'σ' }),
        key('σ²', 'واریانس', '\\sigma^{2}'),
        key('μ', 'میانگین جامعه', '\\mu', { text: 'μ' }),
        key('Σ', 'مجموع داده‌ها', '\\sum_{i=1}^{n}'),
        key('جدول', 'جدول داده', '\\begin{array}{|c|c|}\\hline # & # \\\\ \\hline # & # \\\\ \\hline \\end{array}', { display: true })
      ]
    },
    {
      id: 'matrices',
      label: 'ماتریس و دستگاه معادلات',
      keys: [
        key('ماتریس', 'ماتریس دو در دو', '\\begin{pmatrix}# & # \\\\ # & #\\end{pmatrix}', { display: true }),
        key('دترمینان', 'دترمینان دو در دو', '\\begin{vmatrix}# & # \\\\ # & #\\end{vmatrix}', { display: true }),
        key('دستگاه', 'دستگاه دو معادله', '\\begin{cases}# \\\\ #\\end{cases}', { display: true }),
        key('چندخطی', 'معادلات چندخطی', '\\begin{aligned}# &= # \\\\ # &= #\\end{aligned}', { display: true }),
        key('ماتریس ۳×۳', 'ماتریس سه در سه', '\\begin{pmatrix}# & # & # \\\\ # & # & # \\\\ # & # & #\\end{pmatrix}', { display: true })
      ]
    }
  ];

  const byId = new Map(categories.map((category) => [category.id, category]));

  function find(id) {
    return byId.get(id) || null;
  }

  function all() {
    return categories.reduce((list, category) => list.concat(category.keys), []);
  }

  function count() {
    return all().length;
  }

  CM.mathKeys = {
    categories: categories,
    find: find,
    all: all,
    count: count
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CM.mathKeys;
})(typeof window !== 'undefined' ? window : globalThis);
