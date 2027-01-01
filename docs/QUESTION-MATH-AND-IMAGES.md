# Formulas and question images

Two things a teacher of maths or science needs while writing a question: a formula
inside the sentence, and a picture of the diagram from the book. Both travel with the
question — through the personal bank, the shared bank, the exam draft, the published
snapshot and the student's paper — without being re-typed or re-uploaded.

Status: implemented and covered by `tests/math-text.test.js`, `tests/math-keys.test.js`,
`tests/formula-surfaces.test.js`, `tests/question-images.test.js`,
`tests/question-images-field.test.js`, `tests/question-bank-image-retention.test.js`,
`tests/cmq-question-images.test.js`, `tests/cmq-prompt.test.js`,
`tests/answer-sheet-math.test.js`, `tests/cmq-visible-text.test.js`,
`tests/cmq-answer-sheet-source.test.js`, `tests/math-readability.test.js`,
`backend/src/test/cmq-raw-math-gate.unit.test.ts` and, in a real Chromium,
`tests/browser/cmq-math-readability.test.js` and
`tests/browser/cmq-sequence-direction.test.js`.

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

Prompt version **3.10.0** (`src/core/cmq-prompt.js`) states the rules the importer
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
  by hand to make it look right in a right-to-left paragraph;
- the computational instruction — explain the relation, substitute the source data, show
  the calculation to its result — is itself conditional on the shape of the source sheet.
  With a worked solution the source method, its order and its relations are kept and only
  the language is simplified; with a final answer only the instruction **does not run**,
  and the explanation states that answer in one clear sentence without inventing a
  relation, a substitution, a calculation or an argument; with no source sheet at all a
  teaching explanation matched to the grade is allowed; with an unclear or contradictory
  sheet the question is reported to the teacher. No other general instruction in the
  prompt may override the final-answer-only rule.

The importer enforces the same rule it already applied to conversion notes
(`INTERNAL_NOTE_PATTERNS` in `src/core/cmq.js`): an explanation that points at a page,
file, source or picture is kept as the review note and never released to the student
(`tests/cmq-explanation-release.test.js`).

### The source answer sheet is the authority

A file that carries its own answer sheet, answer key or worked solution is the reference
for the answer, and the importer never replaces it with the model's own method: the
generated answer must agree with the source, and when the source shows the steps, they
are the steps the student reads. The prompt states this in both modes, together with the
worked example every sheet is measured against (`tests/cmq-answer-sheet-source.test.js`).

The two shapes a source can arrive in are held to the same standard:

- **a full worked solution** — every step of the source method is kept, in the source's
  order, with its own numbers;
- **a final answer only** — the answer is kept and *no method is invented for it*; the
  importer adds nothing to a sheet that states only the result.

The precedence is stated in the prompt itself, in both modes: the source answer sheet
outranks every general instruction about explanations, and the demand that a sheet always
justify *why* the answer is right applies only when the source states a solution. With a
final answer alone the sheet states that answer in one clear sentence and builds no
reasoning of its own — a short sheet there is complete, not deficient
(`tests/cmq-prompt.test.js`).

Simplifying the language for the student's grade is allowed and expected, but it may not
change the method, the order of the steps, the relationships, the numbers or the result;
the importer itself rewrites no prose, so reading the Persian digits back gives exactly
the sentence the package wrote.

### When the sheet and the key disagree

The sheet is what the student reads and the key is what the question is graded on, so
they must state the same result. `CM.cmq.answerSheetConflict` reads the result the sheet
states — after a closing label («پاسخ نهایی: ۴۹»، «جواب صحیح = ۴۹»), or as the right-hand
side of the last calculation it shows (`$5 + 11 \times 4 = 49$`) — and compares it with
the recorded answer.

Only one plain number counts, and two limits keep a false contradiction out of the review:

- the generic «نتیجه» is read only when it is written as a label (`نتیجه:` / `نتیجه =`).
  A step sentence — «در نتیجه ۱۱ بار ۴ واحد اضافه می‌کنیم» — is not a final answer, and
  its ۱۱ is not one either;
- a fraction (`\frac{1}{2}`), a root (`\sqrt{49}`), a power or an expression is never
  guessed from its first number. Such a result comes back as `unclear`: the review card
  carries an `ANSWER_SHEET_RESULT_UNCLEAR` warning asking the teacher to compare it by
  hand, and nothing is recorded as a conflict and nothing is blocked
  (`tests/cmq-answer-sheet-source.test.js`, `backend/src/test/cmq-raw-math-gate.unit.test.ts`).

A number that merely appears in the prose (a page number, a count of steps, a year) is
never read as the answer either.

When they disagree, nothing is swapped in either direction: the recorded answer stays
exactly as the package stated it, the source method and its result stay as written, the
review card carries an `ANSWER_SHEET_CONFLICT` warning naming both numbers, and the
question is **not approvable** until a teacher settles which one the source supports. The
prompt states the same rule for the model: keep the source answer, and report the conflict
in `warnings` instead of replacing it.

### The visible form of what the student reads

`src/core/cmq-visible-text.js` (`CM.cmqVisibleText`) is the one place that decides how a
visible string is written, and the importer runs every visible field of a package through
it — question text, options, statements, both sides of a matching pair, accepted answers,
the answer sheet and the standalone `formulas` array:

- every number is written with Persian digits, while a digit inside a Latin token
  (`H2O`, `cm2`) stays as it is, because there it is notation and not a number;
- a formula keeps its delimiters and its own left-to-right order, and only its digits
  change: `$39 \times 2 + 1 = 79$` becomes `$۳۹ \times ۲ + ۱ = ۷۹$`, never re-ordered;
- a LaTeX command that escaped the delimiters is repaired: `\ldots` becomes `…`, and a
  command that carries its own arguments (`\frac{1}{2}`) becomes a real inline formula;
- a command it cannot convert with certainty (`\left`, `\right`) is left exactly as
  written and reported, so the teacher sees it in review instead of a student seeing raw
  code — the importer adds one warning per distinct finding, and the warning names the
  field («متن سؤال»، «گزینهٔ ۲»، «توضیح»);
- each command's arguments are read according to what they mean, not all the same way. A
  dimension, length, scale or environment name keeps Latin digits (`\hspace{2mm}`,
  `\rule{2mm}{0.4pt}`, `\fontsize{12}{14}`, `\begin{cases}`), because KaTeX refuses a
  Persian digit in a length and the formula would fall back to its raw source; the content
  inside a box keeps Persian digits like every other number — `\raisebox{2pt}{x=3}` keeps
  its offset and writes `x=۳`, `\scalebox{1.5}[2]{y=12}` keeps the scale (and its optional
  vertical scale) and writes `y=۱۲`, and `\resizebox{2cm}{3cm}{z=4}` keeps both sizes and
  writes `z=۴`. The body of `cases`, `aligned` or `array`, a power, a fraction and a
  decimal keep Persian digits, and no character moves: reading the digits back gives
  exactly the source;
- a standalone formula (`q.formulas`) is *bare LaTeX* — it is what
  `CM.math.formulaNode` typesets, so no `$` is added to it and none belongs in it. It gets
  the same digit and argument rules as a formula inside a sentence, and one that would not
  typeset is reported instead of being completed by guesswork: an unbalanced brace, an
  unpaired `\left`/`\right`, an unclosed or mismatched `\begin`/`\end`, a command that
  arrived without its arguments (`\frac{1}`), or a `$` inside the entry;
- the render engine is the final judge. A command it does not support (`\unknowncommand`)
  or a construct it refuses leaves no structural trace in the string, so the module asks
  the same KaTeX build the page typesets with — `window.katex` in the browser, the bundled
  `src/vendor/katex` build in Node (always resolvable, so the server gate never depends on
  the page having loaded its engine) — with the renderer's own `trust: false`, `strict`
  and size bounds. A formula it throws on is reported as `MATH_FORMULA_UNSUPPORTED`, for a
  standalone entry and for one inside a sentence, so the readable-source fallback can
  never be the first thing a student sees. A valid fraction, root, power, `cases`
  environment, paired `\left…\right` or physical length is never refused.

### Raw code blocks approval and publishing

The repair above is not advisory. `CM.cmq.missingMandatoryFields` scans every visible
field of a question — text, options, statements, both sides of a matching pair, accepted
answers, the answer sheet and the standalone formulas — for what the module could not
repair, and reports it as a blocking field with the name of the field and of the command:

- a math command left raw outside a formula (`MATH_COMMAND_OUTSIDE_FORMULA`);
- a `$` left without its pair (`MATH_DELIMITER_UNBALANCED`);
- in a standalone formula, a delimiter the entry must not carry
  (`MATH_DELIMITER_IN_FORMULA`), an unbalanced brace or a command without its arguments
  (`MATH_FORMULA_INCOMPLETE`), an unpaired `\left`/`\right` (`MATH_LEFT_RIGHT_UNPAIRED`),
  or an unclosed or mismatched environment (`MATH_ENVIRONMENT_UNPAIRED`) — reported under
  the field name «فرمول مستقل»;
- a formula the render engine itself refuses (`MATH_FORMULA_UNSUPPORTED`) — an unknown or
  unsupported command, a construct KaTeX will not typeset — in a standalone formula and in
  a formula inside any visible field, reported under that field's own name.

A question that still carries any of them is **not approvable**, even when every mandatory
field is filled, and the same function is the one gate every approval, import and publish
path calls on the server (`cmqMandatoryBlocker` → `exam-question-policy`), so a write that
skips the review screen is refused too. The rule is proved on both sides:
`tests/cmq-answer-sheet-source.test.js` for the client, and
`backend/src/test/cmq-raw-math-gate.unit.test.ts` for the server, which runs the same raw
command, the same unmatched `$` and the same unsupported command through **every** visible field — question text,
options, statements, both sides of a matching pair, accepted answers, the answer sheet and
the standalone formulas — and through the signed-approval path, so an approved question
with raw code is still refused a place in an exam or a publish. The server loads
`math-text.js` and `cmq-visible-text.js` in `backend/src/shared/engine.ts` so it reads the
same delimiters and applies the same rule as the browser.

The text stays a plain string, so the same value travels through the bank, the exam
snapshot, the published result and a backup.

### Direction and readable size on screen

The direction belongs to the renderer, not to the screen: `.math-inline` and
`.math-formula` carry `direction: ltr; unicode-bidi: isolate`, so a formula is
left-to-right in any container, while `.math-text` stays `direction: rtl` for the
Persian prose around it. The answer sheet is rendered through the same helper as the
question (`D.mathText`) on the student's result and in the teacher's preview, so a
`$$…$$` block is typeset instead of reaching the reader as raw source
(`tests/answer-sheet-math.test.js`).

A **plain number sequence** is the third case: it is not a formula, so it is written as
ordinary prose with Persian digits and the real ellipsis
(`۱. در الگوی عددی ۴، ۹، ۱۹، ۳۹، … عدد بعدی برابر ______ است.`), and the prompt says so
(`src/core/cmq-prompt.js`). Left alone in a right-to-left paragraph, the bidi algorithm
turned such a run around. `CM.mathText.sequences(text)` therefore finds every run of
three numbers or more separated by `،` or `,` — with an optional `…`/`...` after it — and
`renderInto` puts exactly that run inside its own `<bdi class="math-sequence" dir="ltr">`
with `direction: ltr; unicode-bidi: isolate`. The element stays inline, so a long
sequence wraps instead of widening a phone screen, and the characters inside it are the
ones the teacher wrote: no digit, comma or ellipsis is converted, dropped or reordered.
The prose around it stays right-to-left, and `.math-text`, `.question-text` and the page
direction are unchanged. A trailing comma that has no ellipsis after it belongs to the
sentence and stays outside the sequence. `tests/math-text.test.js` pins the detection and
`tests/browser/cmq-sequence-direction.test.js` proves the rendering in a real Chromium at
1200px and 375px.

A formula also has a readable floor: `.math-inline` and `.math-formula` carry
`font-size: max(1em, 13px)` / `max(1em, 14px)`, and the readable-source fallback is
declared after the compact `.cmq-formula` rule, so a formula inside an 11px answer-sheet
line is never smaller than the sentence it sits in. A long formula scrolls inside itself
instead of widening the page at 375px. The declarations are guarded by
`tests/math-readability.test.js` and the rendering by `tests/browser/cmq-math-readability.test.js`.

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
