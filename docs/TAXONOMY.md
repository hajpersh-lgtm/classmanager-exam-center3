# Curriculum taxonomy — شاخه، رشته و دروس رسمی

How a grade, a branch (شاخه), a field (رشته), a subject and a topic reach the
question bank, the exam builder and the subject settings, and where each piece is
stored. Read this before changing any curriculum data or a migration that seeds it.

## One source, three consumers

| Layer | File | Holds |
| --- | --- | --- |
| Data (single source) | `src/core/curriculum.js` | branches, fields, official subjects per grade and per field, topics |
| Client rules | `src/core/taxonomy.js` | normalization, lookups, seed for the catalog |
| Server rules | `backend/src/modules/taxonomy/taxonomy.service.ts` | the same catalog read from the database, plus resolve/ensure helpers |

`src/core/curriculum.js` is plain data and is loaded before `taxonomy.js`. The
server imports it through the shared engine (`shared.curriculum`), so a migration
seeds exactly the lists the browser renders. The subject settings page
(`src/ui/taxonomy-fields.js`), the question bank (`src/ui/teacher-question-bank.js`)
and the exam builder all read the same catalog; a subject that exists in settings
therefore always exists in the question bank.

## Shape of the catalog

```
CM.curriculum = {
  BRANCHES,             // [{ name, position }]
  SECONDARY_GRADES,     // ['دهم', 'یازدهم', 'دوازدهم']
  FIELDS,               // [{ name, branch, position }]
  FIELD_SUBJECTS,       // legacy: { [fieldName]: { [grade]: [subject] } }
  FIELD_SUBJECT_ROWS,   // authoritative: [{ branch, field, grade, subject, position }]
  GRADE_SUBJECTS,       // { [grade]: [subject] } for اول تا نهم
  GENERAL,              // subjects every field shares
  TOPICS                // { [subject]: [topic] }
}
```

- **Branches (۳):** نظری، فنی و حرفه‌ای، کاردانش. Branches exist only in دوره دوم
  متوسطه; پایه اول تا نهم has neither branch nor field.
- **Fields (۲۱۸):** ۴ نظری، ۴۱ فنی و حرفه‌ای، ۱۷۳ کاردانش. A field name is unique
  *within* a branch, not across the catalog: «طراحی و دوخت»، «معماری داخلی» and
  «نقاشی» each exist in both فنی و حرفه‌ای and کاردانش with different framework
  subjects. This is why every lookup takes the branch.
- **`FIELD_SUBJECT_ROWS` (۵۵۰۱ rows):** the official subject list of one field in
  one grade, in order. `FIELD_SUBJECTS` is kept only as a fallback for an older
  curriculum module; when `FIELD_SUBJECT_ROWS` is present it wins.
- **Topics (۲۳ subjects):** book sections a teacher classifies questions under, for
  example «ستایش» و «نیایش» of فارسی. A topic is a suggestion — a teacher can still
  create a new one.

## Database

Two catalog tables, added by `1700000002000-CurriculumFields`:

```sql
taxonomy_fields (
  id uuid pk, name varchar(120), branch varchar(60) default '',
  position int, active boolean default true,
  UNIQUE (branch, name)            -- the same name may exist in two branches
)

taxonomy_field_subjects (
  field_id   uuid → taxonomy_fields(id)   ON DELETE CASCADE,
  subject_id uuid → taxonomy_subjects(id) ON DELETE CASCADE,
  grade_id   uuid → taxonomy_grades(id)   ON DELETE CASCADE,
  position   int,
  PRIMARY KEY (field_id, subject_id, grade_id)
)
```

The existing `taxonomy_subjects`, `taxonomy_grades` and `taxonomy_grade_subjects`
tables are unchanged; `taxonomy_grade_subjects` still describes پایه اول تا نهم.

### Migrations

| Migration | What it does |
| --- | --- |
| `1700000002000-CurriculumFields` | Creates both tables, seeds branches, fields, per-grade subjects and topics, and adopts any legacy branch/field already stored on a question. |
| `1700000002100-CurriculumFieldSubjectsBranch` | Re-seeds the per-field subject links keyed by (شاخه, رشته). Adds every missing link and, for the three names shared by two branches, removes the links that belong to the other branch's framework. |

Both are additive: questions, exams, answer sheets, chapters and any subject a
teacher already used are never rewritten or deleted. A subject linked to a
non-shared field by hand stays. Re-running either migration is safe.

`1700000002100` exists because the first migration keyed its seed by the field name
alone: for the three shared names it linked whichever list was written last to the
first branch's field and left the second branch empty. The fix reads
`FIELD_SUBJECT_ROWS` (branch-aware) instead.

## Server API

`GET /taxonomy` returns the whole catalog:

```
{
  grades:       [{ id, name, level, position, active }],
  subjects:     [{ id, name, position, active }],
  branches:     [{ name }],
  fields:       [{ id, name, branch, position, active }],
  fieldSubjects:[{ branch, field, grade, subject, position }],
  gradeSubjects:[{ grade, subject, position }],
  chapters, topics
}
```

`fieldSubjects` carries the branch on every row, so a client never has to guess
which شاخه a رشته belongs to.

### Questions

A question payload stores `branch` and `field` next to `grade`, `subject`,
`chapter` and `topic`. The question list accepts the same names as query
parameters and matches them on the normalized keys (`branchKey`, `fieldKey`), so
filtering by رشته keeps the two branches apart.

Saving normalizes the pair: the field is resolved inside the given branch, the
branch is taken from the catalog row, and a legacy value that is not in the
official list is adopted (added to the catalog) rather than dropped.

## Client rules

| Helper | Behaviour |
| --- | --- |
| `subjectsForField(grade, field, source?, branch?)` | Subjects of one رشته in one grade. Pass the branch when the name exists in two branches. |
| `branchOfField(field, source?, preferredBranch?)` | The field's branch; the caller's current branch wins when that branch offers the field. |
| `chaptersFor(subject, grade, source?)` | Chapters of a subject, falling back to the shared list. |

The question form asks for شاخه first and then رشته in دهم تا دوازدهم, so the
subject list it shows is exactly the official list of that field. فصل is a free
text input with suggestions, not a closed list.

## Verifying a change

- `node --test tests/curriculum.test.js` — catalog shape, the three shared field
  names, per-branch subject lists, and the «ستایش»/«نیایش» topic suggestions.
- API: `GET /taxonomy`, then create a question with `branch`/`field` and list it
  back with the same filters.
- UI: پایه دهم → شاخه نظری → رشته ریاضی و فیزیک → درس فارسی must offer the
  official subjects and the ستایش/نیایش topics, and the same field in کاردانش must
  not show the فنی و حرفه‌ای framework subjects.
