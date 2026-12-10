# User guide

The interface is Persian and right-to-left. This guide explains the main workflows.

## Teacher workspace

### 1. Configure the workspace

Open **تنظیمات و پشتیبان**:

- Enter the workspace name, school, teacher name and academic year, then save.
- Add or remove subjects. A subject in use by an exam or question cannot be removed.
- Review the auto-grading rules. They apply only to short-answer/fill questions that have
  explicit accepted answers.

### 2. Create classes and students

**کلاسها → کلاس جدید**: name, grade, subject, academic year.

**دانشآموزان → دانشآموز جدید**: first/last name, optional school code (auto-generated if
empty), one or more classes, status, optional PIN. The school code is the student’s sign-in
identifier.

- **ورود از CSV**: choose a class, pick a CSV with columns `کد دانشآموزی, نام, نام خانوادگی`
  (header optional), review the preview, then import. Duplicate codes or names are skipped.
  In server mode the required columns are `کد دانش‌آموزی, نام, نام خانوادگی, کد ملی` plus an
  optional `رمز عبور`: the national code is validated (ten digits + check digit) and must be
  unique across the whole platform, the default password typed in the dialog (minimum 6
  characters) fills rows without one, and no username account is created — students sign in
  with their national code and password. The dialog's «دانلود قالب CSV» button downloads a
  ready-made sample file.
- **خروجی CSV**: downloads the filtered student list.
- The eye icon shows that student’s exam history.
- A student with exam history cannot be deleted; set the status to inactive instead.

### 3. Build the question bank

**بانک سؤال → سؤال جدید**:

- Choose the type: multiple choice, true/false, short answer, fill in the blank, essay.
- Add subject, grade, chapter, topic, skill, difficulty, tags, explanation and an optional
  HTTPS image URL.
- For short/fill questions, enter one accepted answer per line. Without an accepted answer the
  question is graded manually.
- Filters cover every dimension; use the checkboxes to add several questions to the builder,
  or add them to an existing draft exam.

Bank edits do not change questions already placed in an exam.

### 4. Build and publish an exam

**آزمونساز**:

1. Enter the title, subject, grade, chapter/topic, type, duration (0 = untimed) and
   instructions.
2. Add questions with **سؤال جدید** or **افزودن از بانک**. Set each question’s score, reorder
   with the arrows, edit or remove it.
3. The summary shows the question count, total score and duration. The total score is the sum
   of question scores and is validated before publishing.
4. **ذخیره پیشنویس** saves a draft (no questions required). **انتشار آزمون** requires at least
   one valid question.
5. **پیشنمایش دانشآموز** shows exactly what the student sees, without answer keys.

From the exam list you can duplicate, archive/unpublish or delete. An exam with assignments
cannot be deleted; an exam with submissions is archived instead of deleted.

### 5. Assign the exam

**تخصیص آزمون → تخصیص جدید**:

- Only published exams with questions are listed.
- Choose the class, type (practice or graded), start time, optional deadline, instructions and
  deadline policy.
- Activate the assignment. Students only see active assignments for their own class, within
  the time window.
- The table shows participation and pending grading. Use **نتایج** to jump to the filtered
  report, or deactivate/delete the assignment. Deletion is soft and keeps submissions.

### 6. Grade and report

**نتایج و تصحیح**:

- Filter by exam, class, student, subject, date range and grading status.
- **تصحیح** opens the answer sheet: automatic scores are shown, essay scores are entered
  manually (0..question score), and overall feedback can be written.
- **ذخیره پیشرفت** keeps partial grading; the submission stays “در انتظار تصحیح”.
- **نهایی کردن تصحیح** is allowed only when every manual score is present.
- **بازگشایی برای ویرایش** reopens a finalized submission.
- **خروجی CSV** exports the filtered rows.
- When an exam is selected, question-level statistics show answer counts, correct rate,
  average score and pending manual grading.

Averages are calculated only from fully graded submissions; when there are none, “—” is shown.

## Colleague exam bank

**بانک آزمون همکاران** shares complete exams between teachers without ever rewriting what a
colleague already owns.

- **Publishing.** In **آزمونها**, press **بانک همکاران** on an exam with questions. A frozen
  version is published with its own title, description, grade, subject and duration. Editing the
  exam afterwards does not change what colleagues received.
- **Browsing.** The bank lists published templates with the designer’s profile, question count,
  score, duration and import count, and filters by grade, subject and text.
- **Importing.** **دریافت در فضای کاری** creates an independent draft exam in your workspace.
  Importing the same template twice is refused.
- **New versions.** The designer publishes the next version from **آزمونهای منتشرشده من**.
  Receivers choose **اعمال نسخه جدید** or **نگهداشتن نسخه فعلی**. A draft nobody has taken is
  updated in place; a published exam, or one with attempts, is never overwritten.
- **Withdrawal.** **خروج از بانک** removes the template from the public bank. Exams colleagues
  already imported stay in their workspaces.

An exact repeat never enters the public bank twice: it is recorded and shown to the platform
admin under **محتوای تکراری**, who decides whether it stays.

## Student portal

Open **پنل دانشآموز** (top bar). The student signs in with the school code, plus the PIN if
the teacher set one.

- The portal lists only active assignments for the student’s classes.
- Each card shows the exam type, subject, grade, question count, duration, deadline and
  instructions.
- **شروع آزمون** starts a new attempt; **ادامه آزمون** resumes an unfinished one.
- The runner shows one question at a time, a question palette, a flag control and a countdown.
  Answers save automatically; leaving and returning restores them.
- **مرور و ارسال** asks for confirmation and warns about unanswered questions. After submission
  the attempt is locked.
- If time runs out while the page is open, the attempt is submitted automatically. If the page
  was closed, the attempt is closed on the next visit according to the assignment policy.
- **نتیجههای من** shows released results. Practice results are immediate; graded results are
  released after the teacher finalizes grading. Open a result to see per-question scores,
  correct answers, explanations and feedback.

## Importing questions from an AI (CMQ)

Xdars does not call an AI service itself. You ask a capable assistant to read your PDF
and return a **CMQ package** (a ZIP), then you review and approve the questions.

1. Open **ورود از CMQ** and press **کپی پرامپت** (or **دانلود پرامپت**).
2. In the AI chat, attach the PDF and paste the prompt. Ask for `exam-import.cmq.zip`.
3. Back in **ورود از CMQ**, choose the ZIP. The package is checked immediately; blocking
   errors mean nothing was imported.
4. Review each question: page number, image, confidence, answer provenance, warnings, and a
   status label (استخراج مطمئن / نیازمند بازبینی / ناقص یا نامعتبر). Fix the text, options,
   answer, score, type or topic; reorder, delete, or add questions manually.
5. Approve questions individually or use **تأیید همه سؤالهای مطمئن**.
6. Press **انتقال تأییدشدهها به بانک سؤال**. Only approved questions are copied; the batch
   becomes read-only and stays as a record of the import.

Nothing is published automatically, and a package's own "high confidence" is never treated
as approval. Uploading a PDF directly (without the AI step) is not supported in this version.
Full details: `docs/CMQ_STANDARD_SPEC.md` and `docs/PDF_TO_EXAM_WORKFLOW.md`.

## Backup and restore

**تنظیمات و پشتیبان → دریافت فایل پشتیبان** downloads a JSON file containing everything.

To restore:

1. Choose the JSON file and press **بررسی فایل**.
2. Review counts, warnings and errors. Errors block the import.
3. Choose **ادغام** (add new records, never overwrite) or **جایگزینی کامل** (replace
   everything; requires confirmation).
4. After a replace, **بازگردانی نسخه قبل از بازیابی** restores the safety snapshot.

v0.7.0 backup files are accepted and migrated automatically.

## Data safety

- Data is stored in this browser only. Use a backup to move it.
- Do not clear site data for this page unless you have a backup.
- For multiple devices or real exam security, a server-backed deployment is required; see
  `docs/ARCHITECTURE.md`.
