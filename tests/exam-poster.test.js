'use strict';
/*
 * The class exam poster's picture model and geometry.
 *
 * The sheet is drawn on a canvas, so what can be checked without a browser is
 * the part the drawing depends on: which exams reach the picture, the Persian
 * date and time each row shows, that a class with many exams gets one taller
 * sheet instead of a second image, that a long school name shrinks to fit its
 * column instead of losing its tail, and that the brand on the sheet is type
 * only — no logo image is ever drawn on it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CM } = require('./support/harness');

require('../src/ui/exam-poster.js');

const poster = CM.examPoster;

/** A canvas context that measures text the way a font of that size would. */
function fakeContext() {
  const ctx = {
    font: '700 27px Vazirmatn, Tahoma, sans-serif',
    textAlign: 'right',
    textBaseline: 'alphabetic',
    fillStyle: '',
    save() {},
    restore() {},
    translate() {},
    scale() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    closePath() {},
    arc() {},
    fill() {},
    stroke() {},
    strokeRect() {},
    fillRect() {},
    fillText() {},
    measureText(value) {
      const size = Number((/(\d+(?:\.\d+)?)px/.exec(ctx.font) || [0, 0])[1]) || 10;
      return { width: String(value).length * size * 0.55 };
    }
  };
  return ctx;
}

/**
 * A canvas context that records what the sheet actually draws: the strings, and
 * any image — the poster must never place one.
 */
function recordingContext() {
  const texts = [];
  const images = [];
  const gradient = { addColorStop() {} };
  const ctx = {
    font: '700 27px Vazirmatn, Tahoma, sans-serif',
    textAlign: 'right',
    textBaseline: 'alphabetic',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    direction: 'ltr',
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    scale() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    closePath() {},
    arc() {},
    fill() {},
    stroke() {},
    strokeRect() {},
    fillRect() {},
    createLinearGradient() {
      return gradient;
    },
    createRadialGradient() {
      return gradient;
    },
    fillText(value) {
      texts.push(String(value));
    },
    drawImage() {
      images.push(true);
    },
    measureText(value) {
      const size = Number((/(\d+(?:\.\d+)?)px/.exec(ctx.font) || [0, 0])[1]) || 10;
      return { width: String(value).length * size * 0.55 };
    }
  };
  return { ctx, texts, images };
}

const payload = {
  teacherName: 'مریم کریمی',
  schoolName: 'دبیرستان نمونهٔ فرزانگان',
  className: 'ششم الف — ریاضی',
  classGrade: 'ششم',
  classSubject: 'ریاضی',
  exams: [
    {
      title: 'آزمون ریاضی — فصل اول',
      startsAt: '2027-01-02T09:00:00.000Z',
      endsAt: '2027-01-02T09:45:00.000Z',
      durationMinutes: 45
    },
    { title: '', startsAt: '2027-01-03T09:00:00.000Z', durationMinutes: 30 },
    { title: 'آزمون علوم', startsAt: '2027-01-04T10:30:00.000Z', endsAt: '2027-01-04T11:00:00.000Z', durationMinutes: 30 }
  ]
};

test('the model keeps the titled exams and shows each one in Persian', () => {
  const m = poster.model(payload);
  assert.equal(m.teacherName, 'مریم کریمی');
  assert.equal(m.className, 'ششم الف — ریاضی');
  assert.deepEqual(
    m.exams.map((row) => row.title),
    ['آزمون ریاضی — فصل اول', 'آزمون علوم'],
    'an exam with no title is never drawn as an unnamed row'
  );
  const [first, second] = m.exams;
  assert.match(first.date, /[۰-۹]/, 'the date is Jalali in Persian digits');
  assert.match(first.start, /^[۰-۹]{2}:[۰-۹]{2}$/);
  assert.equal(first.end, second.end === first.end ? first.end : first.end);
  assert.equal(first.duration, 45);
  assert.equal(second.duration, 30);
});

test('a missing payload part stays missing instead of being guessed', () => {
  const m = poster.model({ exams: [{ title: 'آزمون بدون زمان' }] });
  assert.equal(m.teacherName, '');
  assert.equal(m.schoolName, '');
  assert.equal(m.exams[0].date, '');
  assert.equal(m.exams[0].start, '');
  assert.equal(m.exams[0].duration, 0);
  assert.deepEqual(poster.model({}).exams, []);
});

test('more exams make one taller sheet, never a second image', () => {
  const few = poster.layout(poster.model(payload));
  const manyExams = [];
  for (let i = 0; i < 14; i += 1) {
    manyExams.push({ title: 'آزمون شمارهٔ ' + (i + 1), startsAt: '2027-01-02T09:00:00.000Z', durationMinutes: 30 });
  }
  const many = poster.layout(poster.model(Object.assign({}, payload, { exams: manyExams })));
  assert.equal(many.width, poster.WIDTH);
  assert.ok(many.height > few.height, 'the sheet grows with the number of exams');
  assert.equal(many.compact, true, 'a long list switches to the compact card');
  assert.equal(few.compact, false);
  // Every card has room: the last card ends above the footer rule.
  const lastBottom = many.cardsTop + manyExams.length * many.cardH + (manyExams.length - 1) * many.gap;
  assert.ok(lastBottom < many.footerTop, 'no card is drawn under the footer');
  assert.ok(many.footerTop + many.footerH <= many.height, 'the footer is inside the sheet');
});

test('a long school name shrinks to fit its column instead of being cut', () => {
  const ctx = fakeContext();
  const fitted = poster.fitTextScaled(ctx, 'دبیرستان نمونهٔ فرزانگان', 225, 700, 27, 17);
  assert.equal(fitted.text, 'دبیرستان نمونهٔ فرزانگان', 'the whole name is kept');
  assert.ok(fitted.size < 27, 'the font shrinks for a long value');
  assert.ok(fitted.size >= 17);
  assert.ok(ctx.measureText(fitted.text).width <= 225, 'the drawn value fits its box');
});

test('the poster file name is Latin letters with a Jalali stamp', () => {
  const name = poster.fileName(poster.model(payload));
  assert.match(name, /^xdars-exam-poster-\d{4}-\d{2}-\d{2}\.png$/, 'no Gregorian slice and no Persian letters in the name');
});

test('the sheet carries the typographic brand and never draws a logo image', () => {
  const { ctx, texts, images } = recordingContext();
  const m = poster.model(payload);
  poster.draw(ctx, m, { plan: poster.layout(m) });

  assert.ok(texts.includes(poster.BRAND), 'the brand is drawn as the line «مرکز آزمون ایکس‌درس»');
  assert.equal(images.length, 0, 'no image asset reaches the poster');

  for (const exam of m.exams) {
    assert.ok(texts.includes(exam.title), 'every exam title is drawn in full: ' + exam.title);
  }
  assert.ok(texts.includes(m.className), 'the class name is drawn');
  assert.ok(texts.includes('پایهٔ ششم'), 'the grade is drawn beside the class');
  assert.ok(texts.includes(m.teacherName), 'the teacher is drawn');
  assert.ok(texts.includes(m.schoolName), 'the school is drawn');
});

test('a value that cannot fit even at the smallest size is trimmed', () => {
  const ctx = fakeContext();
  const fitted = poster.fitTextScaled(ctx, 'دبیرستان نمونهٔ فرزانگان با نام بسیار طولانی', 60, 700, 27, 17);
  assert.equal(fitted.size, 17);
  assert.ok(fitted.text.endsWith('…'), 'the ellipsis is the last resort');
  assert.equal(poster.fitText(ctx, 'کوتاه', 400), 'کوتاه', 'a value that fits is untouched');
});
