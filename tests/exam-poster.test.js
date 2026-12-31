'use strict';
/*
 * The class exam poster's three layers.
 *
 * The sheet is drawn on a canvas, so what can be checked without a browser is
 * the part the drawing depends on:
 *
 *   - the art layer paints a page and never a word (a background image may
 *     carry illustration, never a name, a date or a sample exam), and it ships
 *     the approved Xdars artwork as a real file in the repository;
 *   - the content layer draws the variable facts: class, grade, teacher, school;
 *   - the exam layer draws one row per exam, for any number of exams, with the
 *     block growing and no row dropped, clipped or overlapping — a title too
 *     long for one line takes a second one and the row grows with it;
 *   - the artwork is drawn one to one from its own pixels: never cropped, never
 *     stretched, and the typed content stays inside the panel it measured;
 *   - the file that leaves the browser is a PNG.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CM } = require('./support/harness');

require('../src/ui/exam-poster-kit.js');
require('../src/ui/exam-poster-background.js');
require('../src/ui/exam-poster-content.js');
require('../src/ui/exam-poster-exams.js');
require('../src/ui/exam-poster.js');

const poster = CM.examPoster;
const art = CM.examPosterBackground;
const content = CM.examPosterContent;
const exams = CM.examPosterExams;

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
 * A canvas context that records what a layer actually draws: the strings, and
 * any image — the art layer is allowed one image and no text at all.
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
    drawImage(image, x, y, width, height) {
      images.push({ image, x, y, width, height });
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

/** A class with `count` exams, all titled. */
function payloadWithExams(count) {
  const list = [];
  for (let i = 0; i < count; i += 1) {
    list.push({
      title: 'آزمون شمارهٔ ' + (i + 1) + ' — فصل ' + (i + 1),
      startsAt: '2027-01-02T09:00:00.000Z',
      endsAt: '2027-01-02T09:45:00.000Z',
      durationMinutes: 45
    });
  }
  return Object.assign({}, payload, { exams: list });
}

/** The PNG's own width and height, read from its IHDR chunk. */
function pngSize(file) {
  const buffer = fs.readFileSync(file);
  assert.equal(buffer.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'the artwork is a PNG');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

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

test('the poster is three independent layers, each with its own contract', () => {
  assert.equal(typeof art.paint, 'function', 'the art layer paints the page');
  assert.equal(typeof art.register, 'function', 'a finished art direction can be registered');
  assert.equal(typeof art.safeBox, 'function');
  assert.equal(typeof content.measureHeader, 'function', 'the content layer measures itself');
  assert.equal(typeof content.drawHeader, 'function');
  assert.equal(typeof exams.measure, 'function', 'the exam layer measures itself');
  assert.equal(typeof exams.rowTop, 'function');
  assert.equal(poster.background, art);
  assert.equal(poster.content, content);
  assert.equal(poster.exams, exams);

  // Each layer draws only its own facts: the content layer knows no exam, the
  // exam layer knows no class.
  const m = poster.model(payload);
  const plan = poster.layout(m);

  const header = recordingContext();
  content.drawHeader(header.ctx, m, { x: plan.box.x, y: plan.headerTop, width: plan.box.width, height: plan.headerH });
  assert.ok(header.texts.includes(m.className), 'the content layer draws the class');
  assert.ok(header.texts.includes(m.teacherName), 'the content layer draws the teacher');
  assert.ok(header.texts.includes(m.schoolName), 'the content layer draws the school');
  for (const exam of m.exams) {
    assert.ok(!header.texts.includes(exam.title), 'the content layer never draws an exam: ' + exam.title);
  }

  const list = recordingContext();
  exams.draw(list.ctx, m, { x: plan.box.x, y: plan.examsTop, width: plan.box.width, height: plan.examsH });
  for (const exam of m.exams) {
    assert.ok(list.texts.includes(exam.title), 'the exam layer draws every exam title: ' + exam.title);
  }
  assert.ok(!list.texts.includes(m.className), 'the exam layer never draws the class');
  assert.equal(list.images.length, 0, 'the exam layer draws no image');
});

test('the art layer carries the approved artwork file and never draws a word', () => {
  const theme = art.resolve();
  assert.equal(theme.id, 'artwork', 'the approved artwork is the poster’s default background');
  assert.equal(theme.art.src, '/src/assets/exam-poster-background.png', 'the file lives in the repository, not at a temporary address');

  const file = path.join(__dirname, '..', 'src', 'assets', 'exam-poster-background.png');
  assert.ok(fs.existsSync(file), 'the artwork file is committed with the source');
  const size = pngSize(file);
  assert.deepEqual(size, { width: theme.art.width, height: theme.art.height });
  assert.deepEqual(size, { width: 1080, height: 2160 }, 'the sheet is drawn at the file’s own 1:2 pixels');

  // The safe area is inside the panel the picture actually has.
  const box = art.safeBox(theme, poster.WIDTH);
  assert.ok(box.x > 228 && box.x + box.width < 959, 'the text column stays between the side waves');
  assert.ok(box.y > 344, 'the text starts below the top ribbon');
  assert.ok(box.y + 1 < size.height - box.bottom, 'the text ends above the bottom ribbon');

  const { ctx, texts, images } = recordingContext();
  theme.image = { width: size.width, height: size.height };
  const plan = poster.layout(poster.model(payload));
  art.paint(ctx, { width: plan.width, height: plan.height, box: plan.box, theme });
  delete theme.image;

  assert.deepEqual(texts, [], 'a background may carry illustration, never a name, a date or a sample exam');
  assert.equal(images.length, 1, 'the artwork file is drawn once, behind everything');
  assert.deepEqual(
    [images[0].x, images[0].y, images[0].width, images[0].height],
    [0, 0, 1080, 2160],
    'drawn from its own pixels: not cropped, not stretched'
  );
});

test('without the artwork file the sheet falls back to the plain branded page', () => {
  const theme = art.resolve();
  const plan = poster.layout(poster.model(payload));
  const { ctx, texts, images } = recordingContext();
  art.paint(ctx, { width: plan.width, height: plan.height, box: plan.box, theme });
  assert.equal(images.length, 0, 'nothing is drawn while the file cannot load');
  assert.deepEqual(texts, []);
});

test('the sheet takes the artwork height and keeps the type inside its safe area', () => {
  const m = poster.model(payload);
  const plan = poster.layout(m);
  const theme = art.resolve();

  assert.equal(plan.width, 1080);
  assert.equal(plan.height, 2160, 'a short class is still one whole artwork, never a cropped one');
  assert.equal(plan.box.x, theme.safeArea.left);
  assert.equal(plan.box.width, 1080 - theme.safeArea.left - theme.safeArea.right);
  assert.ok(plan.headerTop >= theme.safeArea.top, 'the typed content starts inside the panel');
  assert.ok(plan.footerTop + plan.footerH <= 2160 - theme.safeArea.bottom, 'the signature closes the sheet inside the panel');
  assert.ok(plan.examsTop + plan.examsH < plan.footerTop, 'the list never runs into the footer');
  assert.ok(plan.headerH > 0 && plan.examsH > 0 && plan.footerH > 0);
});

test('dropping in another artwork file sets the theme, not the engine', async () => {
  const theme = art.register({
    id: 'test-artwork',
    art: { src: 'data:image/png;base64,', width: 1080, height: 1920 },
    safeArea: { top: 420, right: 72, bottom: 260, left: 72 },
    fill: '#ffffff',
    paint() {}
  });
  // The file itself: the browser would have loaded it in `prepare`.
  theme.image = { width: 1080, height: 1920 };

  const m = poster.model(payload);
  const plan = poster.layout(m, { theme });

  assert.equal(plan.box.x, 72);
  assert.equal(plan.box.y, 420);
  assert.equal(plan.box.width, 1080 - 72 * 2);
  assert.ok(plan.height >= 1920, 'the sheet is never shorter than its artwork');
  assert.ok(plan.headerTop >= 420, 'the typed content starts inside the safe area');
  assert.equal(plan.footerTop + plan.footerH + plan.box.bottom, plan.height, 'the signature closes the sheet');

  const { ctx, texts, images } = recordingContext();
  art.paint(ctx, { width: plan.width, height: plan.height, box: plan.box, theme });
  assert.equal(images.length, 1, 'the artwork file is drawn once, behind everything');
  assert.deepEqual(texts, [], 'the artwork is background only');

  // The same payload on the default theme still draws the approved sheet.
  const plain = poster.layout(m);
  assert.equal(plain.box.x, art.resolve().safeArea.left);
});

test('more exams make one taller sheet, never a second image', () => {
  const few = poster.layout(poster.model(payload));
  const many = poster.layout(poster.model(payloadWithExams(14)));
  assert.equal(many.width, poster.WIDTH);
  assert.ok(many.height > few.height, 'the sheet grows with the number of exams');
  assert.equal(many.compact, true, 'a long list switches to the compact row');
  assert.equal(few.compact, false);
  // Every row has room: the last row ends above the footer rule.
  const lastBottom = many.examsTop + many.examsH;
  assert.ok(lastBottom < many.footerTop, 'no row is drawn under the footer');
  assert.ok(many.footerTop + many.footerH <= many.height, 'the footer is inside the sheet');
});

test('seven exams fill the panel and leave the signature right under the list', () => {
  const m = poster.model(payloadWithExams(7));
  const plan = poster.layout(m, { measure: fakeContext() });
  const box = plan.box;

  assert.equal(plan.height, 2160, 'a seven-exam sheet is exactly one whole artwork');
  assert.equal(plan.rows, 7);
  assert.ok(plan.examsH > 0);
  const listBottom = plan.examsTop + plan.examsH;
  const gap = plan.footerTop - listBottom;
  assert.ok(gap >= 24 && gap <= 48, 'the signature follows the last exam closely, never a hole: ' + gap);
  assert.ok(plan.footerTop + plan.footerH <= 2160 - box.bottom, 'the signature stays inside the panel');
  assert.ok(listBottom <= 2160 - box.bottom - plan.footerH, 'the list never runs into the footer');

  // The rhythm is even: every row shares the same base height and only a title
  // that needed a second or third line is taller.
  const base = plan.cardH;
  assert.ok(base >= exams.ROW_MIN - 1 && base <= exams.ROW_MAX + 1, 'the base row is inside the allowed band: ' + base);
  plan.rowHeights.forEach((height, index) => {
    assert.ok(height >= base, 'row ' + index + ' is never shorter than the base row');
    assert.equal((height - base) % (plan.extraLine || exams.EXTRA_LINE), 0, 'row ' + index + ' grows only by whole title lines');
  });
});

test('any number of exams keeps one row each, with no overlap and no clipping', () => {
  const ctx = fakeContext();
  for (let count = 1; count <= 40; count += 1) {
    const m = poster.model(payloadWithExams(count));
    assert.equal(m.exams.length, count, 'no exam is dropped from the model at ' + count);
    const plan = poster.layout(m, { measure: ctx });
    const area = { x: plan.box.x, y: plan.examsTop, width: plan.box.width, height: plan.examsH };
    const info = exams.measure(m, { width: plan.box.width, measure: ctx, available: plan.examsH });

    assert.equal(info.rows, count);
    assert.equal(area.height, info.headH + info.tops[count - 1] + info.heights[count - 1], 'the block is exactly its head plus its rows');
    assert.ok(plan.footerTop >= area.y + area.height, 'the block ends above the footer at ' + count);

    for (let index = 0; index < count; index += 1) {
      const top = exams.rowTop(area, info, index);
      const bottom = top + info.heights[index];
      assert.ok(bottom <= area.y + area.height, 'row ' + index + ' stays inside the block at ' + count);
      if (index > 0) {
        const previousBottom = exams.rowTop(area, info, index - 1) + info.heights[index - 1];
        assert.ok(top >= previousBottom, 'row ' + index + ' never overlaps the row above it at ' + count);
      }
    }

    const { ctx: recorder, texts } = recordingContext();
    exams.draw(recorder, m, area);
    for (const exam of m.exams) {
      assert.ok(texts.includes(exam.title), 'every title is drawn at ' + count + ': ' + exam.title);
    }
  }
});

test('a title too long for one line takes a second one and the row grows', () => {
  const ctx = fakeContext();
  const longTitle =
    'آزمون جامع ریاضی پایهٔ ششم — فصل سوم: نسبت و تناسب، درصد و حل مسئله‌های ترکیبی';
  const m = poster.model(
    Object.assign({}, payload, {
      exams: [
        { title: longTitle, startsAt: '2027-01-02T09:00:00.000Z', durationMinutes: 45 },
        { title: 'آزمون علوم', startsAt: '2027-01-03T09:00:00.000Z', durationMinutes: 30 }
      ]
    })
  );
  const width = poster.layout(m).box.width;
  const info = exams.measure(m, { width, measure: ctx });

  assert.equal(info.rows, 2);
  assert.ok(info.heights[0] > info.rowHeight, 'the long title’s row is taller');
  assert.equal(info.heights[1], info.rowHeight, 'the short title keeps the base height');

  const area = { x: 260, y: 0, width, height: info.height };
  const { ctx: recorder, texts } = recordingContext();
  exams.draw(recorder, m, area);
  const drawn = texts.join(' ');
  assert.ok(drawn.includes('آزمون جامع'), 'the first part of the long title is drawn');
  assert.ok(drawn.includes('مسئله'), 'the second part of the long title is drawn, not cut');
  assert.ok(!texts.some((line) => line.endsWith('…')), 'a long title is wrapped, not trimmed');

  // The row below starts after the taller row, so nothing is covered.
  const firstBottom = exams.rowTop(area, info, 0) + info.heights[0];
  assert.equal(exams.rowTop(area, info, 1), firstBottom);
});

test('a long school name shrinks to fit its column instead of being cut', () => {
  const ctx = fakeContext();
  const fitted = poster.fitTextScaled(ctx, 'دبیرستان نمونهٔ فرزانگان', 225, 700, 27, 17);
  assert.equal(fitted.text, 'دبیرستان نمونهٔ فرزانگان', 'the whole name is kept');
  assert.ok(fitted.size < 27, 'the font shrinks for a long value');
  assert.ok(fitted.size >= 17);
  assert.ok(ctx.measureText(fitted.text).width <= 225, 'the drawn value fits its box');
});

test('a long class and school name is drawn, never dropped', () => {
  const longName = 'دبیرستان نمونهٔ فرزانگان دورهٔ دوم متوسطهٔ ناحیهٔ چهار تهران';
  const m = poster.model(
    Object.assign({}, payload, {
      className: 'ششم الف — ریاضی و علوم تجربی با گرایش پژوهش',
      schoolName: longName
    })
  );
  const plan = poster.layout(m);
  const { ctx, texts } = recordingContext();
  content.drawHeader(ctx, m, { x: plan.box.x, y: plan.headerTop, width: plan.box.width, height: plan.headerH });

  const drawnClass = texts.filter((line) => line.startsWith('ششم الف'));
  assert.equal(drawnClass.length, 1, 'the long class name is drawn once, never dropped');
  const drawnSchool = texts.filter((line) => line !== m.teacherName && line.includes('دبیرستان'));
  assert.equal(drawnSchool.length, 1, 'the school is drawn once');
  assert.ok(
    drawnSchool[0] === longName || drawnSchool[0].endsWith('…'),
    'a name too long for its column shrinks, and is trimmed only at the smallest size'
  );
  assert.ok(texts.includes(m.teacherName), 'the teacher is unaffected by the long school name');
});

test('the sheet carries the typographic brand and never draws a logo image', () => {
  const { ctx, texts, images } = recordingContext();
  const m = poster.model(payload);
  poster.draw(ctx, m, { plan: poster.layout(m) });

  assert.ok(texts.includes(poster.BRAND), 'the brand is drawn as the line «مرکز آزمون ایکس‌درس»');
  assert.equal(images.length, 0, 'no logo or image is drawn by the type layers');

  for (const exam of m.exams) {
    assert.ok(texts.includes(exam.title), 'every exam title is drawn in full: ' + exam.title);
  }
  assert.ok(texts.includes(m.className), 'the class name is drawn');
  assert.ok(texts.includes('پایهٔ ششم'), 'the grade is drawn beside the class');
  assert.ok(texts.includes(m.teacherName), 'the teacher is drawn');
  assert.ok(texts.includes(m.schoolName), 'the school is drawn');
});

test('rendering a payload produces a PNG of the planned size', async () => {
  const m = poster.model(payload);
  const plan = poster.layout(m);
  const recorded = recordingContext();
  const blobTypes = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext() {
      return recorded.ctx;
    },
    toBlob(callback, type) {
      blobTypes.push(type);
      callback({ type, size: 1 });
    }
  };

  const drawn = await poster.render(payload, { canvas });
  assert.equal(drawn, canvas);
  assert.equal(canvas.width, plan.width);
  assert.equal(canvas.height, plan.height);
  for (const exam of m.exams) {
    assert.ok(recorded.texts.includes(exam.title), 'the rendered sheet holds every exam: ' + exam.title);
  }
  assert.ok(recorded.texts.includes(m.schoolName));

  const blob = await poster.toBlob(canvas);
  assert.deepEqual(blobTypes, ['image/png'], 'the file is a PNG');
  assert.equal(blob.type, 'image/png');
});

test('a class with no valid exam never renders an empty poster', async () => {
  await assert.rejects(() => poster.render({ exams: [] }), /آزمون/);
  await assert.rejects(() => poster.render({ exams: [{ startsAt: '2027-01-02T09:00:00.000Z' }] }), /آزمون/);
});

test('the poster file name is Latin letters with a Jalali stamp', () => {
  const name = poster.fileName(poster.model(payload));
  assert.match(name, /^xdars-exam-poster-\d{4}-\d{2}-\d{2}\.png$/, 'no Gregorian slice and no Persian letters in the name');
});

test('a value that cannot fit even at the smallest size is trimmed', () => {
  const ctx = fakeContext();
  const fitted = poster.fitTextScaled(ctx, 'دبیرستان نمونهٔ فرزانگان با نام بسیار طولانی', 60, 700, 27, 17);
  assert.equal(fitted.size, 17);
  assert.ok(fitted.text.endsWith('…'), 'the ellipsis is the last resort');
  assert.equal(poster.fitText(ctx, 'کوتاه', 400), 'کوتاه', 'a value that fits is untouched');
});
