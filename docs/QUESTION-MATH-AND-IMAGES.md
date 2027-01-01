# Formulas and question images

Two things a teacher of maths or science needs while writing a question: a formula
inside the sentence, and a picture of the diagram from the book. Both travel with the
question — through the personal bank, the shared bank, the exam draft, the published
snapshot and the student's paper — without being re-typed or re-uploaded.

Status: implemented and covered by `tests/math-text.test.js`, `tests/math-keys.test.js`,
`tests/formula-surfaces.test.js`, `tests/question-images.test.js`,
`tests/question-images-field.test.js`, `tests/question-bank-image-retention.test.js`,
`tests/cmq-question-images.test.js`, `tests/cmq-prompt.test.js` and
`tests/answer-sheet-math.test.js`.

## 1. The stored text is plain text with formulas marked

A question's `text`, `explanation`, options, statements, pairs and accepted answers are
**plain strings**. A formula is marked inside that string:

| Where the formula sits | Markup | Example |
| --- | --- | --- |
| inside a sentence | one `$` on each side | `حاصل $\frac{1}{2}+\frac{1}{3}$ را حساب کنید.` |
| on its own line, or several lines | `$$` on each side | `$$\begin{cases} x+y=5 \\ x-y=1 \end{cases}$$` |

Consequences that the code depends on:

- nothing about the format changes when the question is stored, copied, snapshotted into
  an exam or served to a student — it is the same string everywhere;
- the renderer (`src/core/math-text.js`) splits the string into text and formula
  segments and typesets only the formula; the plain text is never run as markup;
- `CM.mathText.truncate` shortens a summary without cutting a formula in half, so a bank
  card never shows `$\frac{1` .

`CM.mathText.renderInto(parent, text)` is the single entry point every surface uses;
`CM.dom.mathText(text, props)` is the element helper built on it. A surface that renders
question text through that helper gets formulas for free. If the offline KaTeX bundle is
unavailable the formula is shown as its own source text rather than dropped.

## 2. The math keyboard

`src/ui/math-field.js` attaches the keyboard and the live preview to one textarea:

```js
CM.mathField.attach(textarea, { preview: true });
```

- ten categories, in `src/core/math-keys.js`: اعداد و عملگرها، کسرها، توان و ریشه،
  مقایسه و رابطه‌ها، هندسه، مجموعه‌ها، نمادهای یونانی و ریاضی، توابع و مثلثات،
  آمار و احتمال، ماتریس و دستگاه معادلات;
- a key with no selection inserts its template and puts the caret in its first empty
  slot (`\frac{□}{□}`); a key with a selection wraps that selection (`x` → `\frac{x}{□}`);
- the field remembers its last selection, so pressing keys never steals the caret away
  from the textarea;
- the preview under the field renders exactly what the reader will see, including the
  fraction bar — the teacher never has to know LaTeX to check the result.

Where it is attached (all through the same helper):

| Surface | File |
| --- | --- |
| question text, explanation, options, statements, pairs, accepted answers | `src/ui/teacher-question-bank.js` |
| CMQ review card (edit before import) | `src/ui/cmq-review-card.js` |
| statement editor rows | `src/ui/statement-editor.js` |
| import / paste surfaces | `src/ui/server-teacher.js` |

A row inside a list keeps the keyboard but not its own preview block, so a statement
list stays readable.

## 3. Question images

An image is stored in the question's `assets` array — the same shape the CMQ package
uses, so the manual form and the AI import produce one format:

```json
{ "path": "assets/q1-figure.png", "mime": "image/png", "size": 48213,
  "dataUrl": "data:image/png;base64,…", "alt": "نمودار تابع درجهٔ دوم" }
```

Limits (`src/core/question-images.js`, mirrored by the API in
`backend/src/modules/questions/questions.controller.ts`):

| Rule | Value |
| --- | --- |
| images per question | 8 |
| one image (data URL length) | 280 KB |
| all images of one question | 1.6 MB |
| source file read from the device | 12 MB |
| alternative text | 200 characters, plain text |
| accepted formats | PNG, JPG, WebP, GIF |

- a file is accepted only when its **leading bytes match** the declared type, on the
  device and again on the server;
- a larger image is compressed before it is refused; an image the server cannot store is
  reported in `warnings` — never dropped silently;
- `alt` is the teacher's own description, and it travels with the picture to the bank,
  the review, the student's paper and the screen reader.

`src/ui/question-images.js` (`CM.questionImageField.create`) is the field: add from the
device, drag and drop, paste into the question text, preview, remove, replace, reorder,
and edit the alternative text. The bank form and the CMQ review card use it.

### The bank list carries a count, not the pictures

The personal bank's list rows carry `assetCount`, never the pictures themselves. The edit
form therefore loads the full row before it renders the image field, so opening and
saving a question keeps its images. If that request fails the field says so and the save
omits `assets` entirely instead of posting an empty list — a failed read can no longer
delete a question's pictures (`tests/question-bank-image-retention.test.js`).

## 4. CMQ extraction

Prompt version **3.5.0** (`src/core/cmq-prompt.js`) states the rules the importer
enforces:

- keep every formula in place inside the question text, `$…$` when it sits in a
  sentence and `$$…$$` when it is a line of its own; the legacy `formulas` array is not
  where a sentence's formula belongs;
- a fraction is written with `\frac`, never flattened to `1/2`;
- extract the real picture into `assets/`, name it in that question's own `assets`, and
  give it a short Persian `alt`; never generate or guess a substitute picture;
- a question that needs a figure and has none keeps its warning and a low confidence.

### The answer sheet the student reads

`explanation` is the answer sheet, not a note for the teacher, so one block
(«توضیح آموزشی قابل نمایش به دانش‌آموز», both prompt modes) states what it must be:

- written for the student: simple, fluent, matched to the grade, explaining the steps
  of the method instead of reporting what the document said;
- never a reference to the source — «پاسخ‌نامهٔ صفحهٔ ۳ می‌گوید»، «در فایل PDF آمده است»،
  «طبق سند بارگذاری‌شده»، «در تصویر مشاهده می‌کنیم» and every note about the conversion,
  the model or the prompt are refused by name; those belong in `warnings`;
- every formula in its place: `$…$` inside the sentence, `$$…$$` on its own line, the
  expression written in standard mathematical order (left to right), never re-ordered
  by hand to make it look right in a right-to-left paragraph.

The importer enforces the same rule it already applied to conversion notes
(`INTERNAL_NOTE_PATTERNS` in `src/core/cmq.js`): an explanation that points at a page,
file, source or picture is kept as the review note and never released to the student
(`tests/cmq-explanation-release.test.js`).

### Direction on screen

The direction belongs to the renderer, not to the screen: `.math-inline` and
`.math-formula` carry `direction: ltr; unicode-bidi: isolate`, so a formula is
left-to-right in any container, while `.math-text` stays `direction: rtl` for the
Persian prose around it. The answer sheet is rendered through the same helper as the
question (`D.mathText`) on the student's result and in the teacher's preview, so a
`$$…$$` block is typeset instead of reaching the reader as raw source
(`tests/answer-sheet-math.test.js`).

The importer validates the same rules: a path the package names but does not carry is a
hard error (`ASSET_MISSING`), a question marked `imageNeeded` with no picture gets
`ASSET_REQUIRED_MISSING` in its review warnings, and an unbalanced `$` is reported
before the package can be imported.

## 5. Checking it by hand

1. Open the bank, press «سؤال جدید», put the caret in the question text, open the
   keyboard, choose «کسرها» and press a fraction key: the template appears at the caret
   and the preview under the field shows a real fraction bar.
2. Add a PNG from the device, then a second one; move one, replace one, remove one, and
   fill in its alternative text.
3. Save, reopen the question: text, formulas and pictures are all still there, in order.
4. Add it to a draft exam, publish, and open the student's paper — the formula is
   typeset and the picture is shown with its description.
