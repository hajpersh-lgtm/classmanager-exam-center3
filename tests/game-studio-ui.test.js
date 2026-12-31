'use strict';
/*
 * The game preparation studio in the game bank.
 *
 * The three paths must be visible and independent, and each must end where the
 * product says it ends: path 1 and path 2 produce a prompt, path 3 checks the
 * file locally, previews it in the sandboxed frame and only hands it to the
 * existing upload flow after the teacher confirms. Nothing here uploads a file
 * by itself, and the native Xdars builder keeps its own entry.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createFakeDom } = require('./support/dom-fake');

const root = path.join(__dirname, '..');
const core = (name) => path.join(root, 'src', 'core', name);
const ui = (name) => path.join(root, 'src', 'ui', name);

const encoder = new TextEncoder();
const GAME_HTML = '<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width"></head><body><script>window.Xdars.ready();</script></body></html>';

// One fake document for the whole file: the plain-script modules capture
// `CM.dom` when they load, so a per-test document would be invisible to them.
const fake = createFakeDom();

function load() {
  const uploads = [];
  globalThis.window = globalThis;
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.URL.createObjectURL = () => 'blob:studio/1';
  globalThis.URL.revokeObjectURL = () => {};

  ['version.js', 'util.js', 'html5-package.js', 'html5-prompt.js'].forEach((file) => require(core(file)));
  const CM = globalThis.CM;
  CM.dom = fake.dom;
  CM.taxonomyFields = { gradeNames: () => ['پایهٔ ششم', 'پایهٔ هفتم'] };
  CM.gameEngine = { DIFFICULTIES: ['آسان', 'متوسط', 'دشوار'] };
  CM.gameUpload = {
    open: (options) => uploads.push(options)
  };
  require(ui('game-local-preview.js'));
  require(ui('game-studio.js'));
  return { CM, fake, uploads };
}

function gameFile(name) {
  const name2 = name || 'game.html';
  return { name: name2, size: GAME_HTML.length, bytes: encoder.encode(GAME_HTML) };
}

function lastModal(fake) {
  return fake.modals[fake.modals.length - 1];
}

/** The wizard's footer buttons, in order: close, back, next. */
function wizardButtons(modal) {
  const buttons = modal.footer.children.filter((node) => node.tagName === 'BUTTON');
  return { close: buttons[0], back: buttons[1], next: buttons[2] };
}

function clickNext(modal) {
  const { next } = wizardButtons(modal);
  assert.ok(next, 'the wizard has a next button');
  assert.equal(next.disabled, false, 'the next step is reachable');
  next.dispatch('click');
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

// ------------------------------------------------------------ the section

test('the studio shows the three paths with their own titles and wording', () => {
  const { CM } = load();
  const section = CM.gameStudio.section({ catalog: { grades: [], subjects: [] }, classes: [] });
  const text = fake.textOf(section);
  assert.match(text, /استودیوی آماده‌سازی بازی/);
  assert.match(text, /بازی آماده دارم/);
  assert.match(text, /فایل بازی‌ات را انتخاب کن و پرامپت تخصصی سازگارکردن آن با ایکس‌درس را بگیر/);
  assert.match(text, /می‌خواهم بازی جدید بسازم/);
  assert.match(text, /مشخصات بازی را وارد کن تا یک پرامپت حرفه‌ای برای ساخت بازی آموزشی تولید شود/);
  assert.match(text, /بازی ساخته‌شده را بارگذاری کن/);
  assert.match(text, /فایل HTML یا ZIP را آزمایش کن، پیش‌نمایش بگیر و وارد بانک بازی کن/);
  const cards = fake.byClass(section, 'studio-card');
  assert.equal(cards.length, 3, 'three distinct cards');
  assert.deepEqual(cards.map((card) => card.getAttribute('data-path')), ['conversion', 'creation', 'upload']);
});

test('the native Xdars builder keeps its own, clearly named entry', () => {
  const source = require('node:fs').readFileSync(path.join(root, 'src', 'ui', 'game-bank.js'), 'utf8');
  assert.match(source, /ساخت بازی بومی ایکس‌درس/, 'the native builder button says what it builds');
  assert.match(source, /CM\.gameBuilder\.open/, 'the native builder is still reachable');
  assert.match(source, /CM\.gameStudio\.section/, 'the studio is part of the same page');
});

// --------------------------------------------------------- path 1: convert

test('path 1 checks the file locally and produces the conversion prompt', async () => {
  const { CM } = load();
  CM.gameStudio.openConversion({ catalog: { grades: [], subjects: [] }, classes: [] });
  const modal = lastModal(fake);
  assert.match(modal.title, /تبدیل بازی آماده/);
  const { next } = wizardButtons(modal);
  assert.equal(next.disabled, true, 'the prompt cannot be generated before a file is chosen');

  const input = fake.byClass(modal.body, 'input-file')[0];
  assert.ok(input, 'the step offers a file picker');
  input.files = [gameFile()];
  input.dispatch('change');
  await settle();
  assert.equal(next.disabled, false, 'a checked file unlocks the next step');
  assert.match(fake.textOf(modal.body), /game\.html/, 'the file name is shown');
  assert.match(fake.textOf(modal.body), /موفق/, 'the local report is shown');

  clickNext(modal);
  assert.match(fake.textOf(modal.body), /مشخصات آموزشی/, 'the optional educational step');
  clickNext(modal);

  const output = fake.byClass(modal.body, 'prompt-output')[0];
  assert.ok(output, 'the prompt is displayed');
  assert.match(output.value, /همان بازی/);
  assert.match(output.value, /game\.html/);
  assert.match(output.value, /xdars-game/);
  assert.match(fake.textOf(modal.body), /فایل اصلی بازی را هم همراه آن پیوست کنید/);
});

// ---------------------------------------------------------- path 2: create

test('path 2 walks four steps and produces the XML creation prompt', async () => {
  const { CM } = load();
  CM.gameStudio.openCreation({ catalog: { grades: [], subjects: [{ name: 'ریاضی' }] }, classes: [{ grade: 'پایهٔ هفتم' }] });
  const modal = lastModal(fake);
  assert.match(modal.title, /ساخت بازی جدید/);

  const stepTexts = [];
  for (let i = 0; i < 4; i += 1) {
    stepTexts.push(fake.textOf(modal.body));
    clickNext(modal);
  }
  assert.match(stepTexts[0], /هدف یادگیری/);
  assert.match(stepTexts[1], /سبک بازی/);
  assert.match(stepTexts[2], /سبک گرافیکی/);
  assert.match(stepTexts[3], /مدل نتیجه/);

  const output = fake.byClass(modal.body, 'prompt-output')[0];
  assert.ok(output, 'the specification is displayed');
  assert.match(output.value, /^<\?xml version="1\.0"/);
  assert.match(output.value, /<xdars_game_creation_spec version="1\.0"/);
  assert.match(output.value, /<grade>پایهٔ هفتم<\/grade>/, 'the active class grade is the default');
  assert.match(fake.textOf(modal.body), /خروجی مورد انتظار یک فایل index\.html/);
});

test('the creation form keeps the teacher’s own values', async () => {
  const { CM } = load();
  CM.gameStudio.openCreation({ catalog: { grades: ['پایهٔ هفتم'], subjects: [{ name: 'علوم' }] }, classes: [] });
  const modal = lastModal(fake);
  const inputs = fake.byTag(modal.body, 'input');
  const topic = inputs.find((node) => node.getAttribute('placeholder') === 'مبحث');
  topic.value = 'فتوسنتز <گیاه> & نور';
  clickNext(modal);
  clickNext(modal);
  clickNext(modal);
  clickNext(modal);
  const output = fake.byClass(modal.body, 'prompt-output')[0];
  assert.match(output.value, /<topic>فتوسنتز &lt;گیاه&gt; &amp; نور<\/topic>/);
});

// ---------------------------------------------------------- path 3: upload

test('path 3 previews locally and uploads only after the teacher confirms', async () => {
  const { CM, uploads } = load();
  CM.gameStudio.openUpload({ catalog: { grades: [], subjects: [] }, classes: [], onUpload: () => {} });
  const modal = lastModal(fake);
  assert.match(modal.title, /بارگذاری بازی ساخته‌شده/);

  const input = fake.byClass(modal.body, 'input-file')[0];
  input.files = [gameFile('built.html')];
  input.dispatch('change');
  await settle();
  assert.equal(uploads.length, 0, 'choosing a file uploads nothing');

  clickNext(modal);
  await settle();
  const frame = fake.byTag(modal.body, 'iframe')[0];
  assert.ok(frame, 'the local preview mounts in the second step');
  const sandbox = frame.getAttribute('sandbox');
  assert.match(sandbox, /allow-scripts/);
  assert.equal(/allow-same-origin/.test(sandbox), false, 'the preview never shares the app origin');
  assert.equal(uploads.length, 0, 'previewing uploads nothing');

  clickNext(modal);
  const confirm = fake.byTag(modal.body, 'button').find((node) => /ادامه و تکمیل اطلاعات بازی/.test(fake.textOf(node)));
  assert.ok(confirm, 'the upload step asks for an explicit confirmation');
  assert.equal(uploads.length, 0, 'nothing is sent before the confirmation is clicked');

  confirm.dispatch('click');
  assert.equal(uploads.length, 1, 'the confirmed file reaches the existing upload flow');
  assert.equal(uploads[0].file.name, 'built.html');
  assert.ok(uploads[0].report, 'the local report travels with it');
  assert.equal(typeof uploads[0].onSaved, 'function');
  assert.equal(modal.closed, true, 'the studio closes before the upload dialog opens');
});

test('a failed package cannot reach the preview step', async () => {
  const { CM } = load();
  CM.gameStudio.openUpload({ catalog: { grades: [], subjects: [] }, classes: [] });
  const modal = lastModal(fake);
  const input = fake.byClass(modal.body, 'input-file')[0];
  // A file whose bytes are not an HTML document fails the structural check.
  input.files = [{ name: 'broken.zip', size: 4, bytes: new Uint8Array([1, 2, 3, 4]) }];
  input.dispatch('change');
  await settle();
  const { next } = wizardButtons(modal);
  assert.equal(next.disabled, true, 'a package that failed validation is not previewed');
  assert.match(fake.textOf(modal.body), /ناموفق/);
});
