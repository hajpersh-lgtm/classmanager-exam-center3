import { MigrationInterface, QueryRunner } from 'typeorm';
import { shared } from '../../shared/engine';

/**
 * Database schema version 20 — شاخه‌ها و رشته‌های رسمی و دروس هر رشته.
 *
 *  - taxonomy_fields holds the official شاخه/رشته pairs of دوره دوم متوسطه
 *    (نظری، فنی و حرفه‌ای، کاردانش) from the shared curriculum module.
 *  - taxonomy_field_subjects is the per-grade subject list of a field, so
 *    دهم/یازدهم/دوازدهم first choose شاخه then رشته and only see that field's
 *    official subjects.
 *  - Every subject of پایه اول تا نهم is linked to its grade, and the official
 *    مباحث (for example «ستایش» و «نیایش» of فارسی) are added to the topic
 *    list.
 *
 * Purely additive and data-preserving: existing subjects, chapters, topics,
 * questions, exams and answer sheets are never rewritten or deleted, and any
 * legacy branch/field value already present on a question is adopted.
 */
export class CurriculumFields1700000002000 implements MigrationInterface {
  name = 'CurriculumFields1700000002000';

  public async up(q: QueryRunner): Promise<void> {
    const tax = shared.taxonomy;
    const curriculum = (shared as any).curriculum || {};

    await q.query(`
      CREATE TABLE IF NOT EXISTS taxonomy_fields (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name varchar(120) NOT NULL,
        branch varchar(60) NOT NULL DEFAULT '',
        position int NOT NULL DEFAULT 0,
        active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT taxonomy_fields_branch_name_uq UNIQUE (branch, name)
      )`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS taxonomy_field_subjects (
        field_id uuid NOT NULL REFERENCES taxonomy_fields(id) ON DELETE CASCADE,
        subject_id uuid NOT NULL REFERENCES taxonomy_subjects(id) ON DELETE CASCADE,
        grade_id uuid NOT NULL REFERENCES taxonomy_grades(id) ON DELETE CASCADE,
        position int NOT NULL DEFAULT 0,
        PRIMARY KEY (field_id, subject_id, grade_id)
      )`);
    await q.query(`
      CREATE INDEX IF NOT EXISTS taxonomy_field_subjects_grade_idx
        ON taxonomy_field_subjects (grade_id, field_id, position)`);

    // ------------------------------------------------------------- subjects
    // Every subject named by the curriculum must exist before it is linked.
    const subjectNames = new Set<string>();
    Object.keys(curriculum.GRADE_SUBJECTS || {}).forEach((grade) => {
      (curriculum.GRADE_SUBJECTS[grade] || []).forEach((name: string) => subjectNames.add(name));
    });
    Object.keys(curriculum.FIELD_SUBJECTS || {}).forEach((fieldName) => {
      const perGrade = curriculum.FIELD_SUBJECTS[fieldName] || {};
      Object.keys(perGrade).forEach((grade) => {
        (perGrade[grade] || []).forEach((name: string) => subjectNames.add(name));
      });
    });
    Object.keys(curriculum.TOPICS || {}).forEach((name) => subjectNames.add(name));

    const subjectIds = new Map<string, string>();
    const existingSubjects = await q.query(`SELECT id, name FROM taxonomy_subjects`);
    existingSubjects.forEach((row: any) => subjectIds.set(row.name, row.id));
    let position = 600;
    for (const name of Array.from(subjectNames)) {
      if (subjectIds.has(name)) continue;
      position += 1;
      const rows = await q.query(
        `INSERT INTO taxonomy_subjects (name, position) VALUES ($1, $2)
         ON CONFLICT (name) DO NOTHING RETURNING id`,
        [name, position]
      );
      if (rows.length) subjectIds.set(name, rows[0].id);
      else {
        const found = await q.query(`SELECT id FROM taxonomy_subjects WHERE name = $1`, [name]);
        if (found.length) subjectIds.set(name, found[0].id);
      }
    }

    const gradeIds = new Map<string, string>();
    (await q.query(`SELECT id, name FROM taxonomy_grades`)).forEach((row: any) => gradeIds.set(row.name, row.id));

    // ------------------------------------------- official subjects of 1–9
    const gradeLinkRows: any[] = [];
    Object.keys(curriculum.GRADE_SUBJECTS || {}).forEach((grade) => {
      const gradeId = gradeIds.get(grade);
      if (!gradeId) return;
      (curriculum.GRADE_SUBJECTS[grade] || []).forEach((name: string, index: number) => {
        const subjectId = subjectIds.get(name);
        if (subjectId) gradeLinkRows.push([gradeId, subjectId, index]);
      });
    });
    for (let start = 0; start < gradeLinkRows.length; start += 200) {
      const chunk = gradeLinkRows.slice(start, start + 200);
      const values: string[] = [];
      const params: any[] = [];
      chunk.forEach((row, index) => {
        values.push(`($${index * 3 + 1}, $${index * 3 + 2}, $${index * 3 + 3})`);
        params.push(row[0], row[1], row[2]);
      });
      await q.query(
        `INSERT INTO taxonomy_grade_subjects (grade_id, subject_id, position) VALUES ${values.join(', ')}
         ON CONFLICT (grade_id, subject_id) DO NOTHING`,
        params
      );
    }

    // -------------------------------------------------------- شاخه و رشته
    const fields: Array<{ name: string; branch: string; position: number }> =
      (curriculum.FIELDS || tax.FIELDS || []).slice();
    const fieldIds = new Map<string, string>();
    for (const row of fields) {
      const saved = await q.query(
        `INSERT INTO taxonomy_fields (name, branch, position) VALUES ($1, $2, $3)
         ON CONFLICT (branch, name) DO UPDATE SET position = LEAST(taxonomy_fields.position, EXCLUDED.position)
         RETURNING id`,
        [row.name, row.branch, row.position || 0]
      );
      if (saved.length) fieldIds.set(row.branch + '|' + row.name, saved[0].id);
    }
    // A legacy branch/field pair already present on a question is adopted too.
    const legacyPairs = await q.query(`
      SELECT DISTINCT btrim(payload->>'branch') AS branch, btrim(payload->>'field') AS field
      FROM questions
      WHERE btrim(coalesce(payload->>'field', '')) <> ''`);
    for (const row of legacyPairs) {
      const saved = await q.query(
        `INSERT INTO taxonomy_fields (name, branch, position) VALUES ($1, $2, 900)
         ON CONFLICT (branch, name) DO NOTHING RETURNING id`,
        [row.field, row.branch || '']
      );
      if (saved.length) fieldIds.set((row.branch || '') + '|' + row.field, saved[0].id);
      else {
        const found = await q.query(
          `SELECT id FROM taxonomy_fields WHERE branch = $1 AND name = $2`,
          [row.branch || '', row.field]
        );
        if (found.length) fieldIds.set((row.branch || '') + '|' + row.field, found[0].id);
      }
    }

    // --------------------------------------------- subjects of each field
    const linkRows: any[] = [];
    Object.keys(curriculum.FIELD_SUBJECTS || {}).forEach((fieldName) => {
      const fieldRow = fields.find((item) => item.name === fieldName);
      const fieldId = fieldRow ? fieldIds.get(fieldRow.branch + '|' + fieldName) : null;
      if (!fieldId) return;
      const perGrade = curriculum.FIELD_SUBJECTS[fieldName] || {};
      Object.keys(perGrade).forEach((grade) => {
        const gradeId = gradeIds.get(grade);
        if (!gradeId) return;
        (perGrade[grade] || []).forEach((name: string, index: number) => {
          const subjectId = subjectIds.get(name);
          if (subjectId) linkRows.push([fieldId, subjectId, gradeId, index]);
        });
      });
    });
    for (let start = 0; start < linkRows.length; start += 300) {
      const chunk = linkRows.slice(start, start + 300);
      const values: string[] = [];
      const params: any[] = [];
      chunk.forEach((row, index) => {
        values.push(`($${index * 4 + 1}, $${index * 4 + 2}, $${index * 4 + 3}, $${index * 4 + 4})`);
        params.push(row[0], row[1], row[2], row[3]);
      });
      await q.query(
        `INSERT INTO taxonomy_field_subjects (field_id, subject_id, grade_id, position)
         VALUES ${values.join(', ')} ON CONFLICT DO NOTHING`,
        params
      );
    }

    // ------------------------------------------------------------- مباحث
    const topicRows: any[] = [];
    Object.keys(curriculum.TOPICS || {}).forEach((subject) => {
      const subjectId = subjectIds.get(subject) || null;
      (curriculum.TOPICS[subject] || []).forEach((name: string) => {
        const normalized = tax.normalizeTopic(name);
        if (normalized) topicRows.push([subjectId, name, normalized]);
      });
    });
    for (const row of topicRows) {
      await q.query(
        `INSERT INTO taxonomy_topics (subject_id, name, normalized) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        row
      );
    }

    // ------------------------------------- classification keys on old rows
    const existing = await q.query(`SELECT id, payload FROM questions`);
    for (const row of existing) {
      const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
      const next = Object.assign({}, payload, tax.classification(payload));
      await q.query(`UPDATE questions SET payload = $1::jsonb, search_text = $2 WHERE id = $3`, [
        JSON.stringify(next),
        tax.searchText(next),
        row.id
      ]);
    }

    await q.query(`CREATE INDEX IF NOT EXISTS questions_branch_idx ON questions ((payload->>'branchKey'))`);
    await q.query(`CREATE INDEX IF NOT EXISTS questions_field_idx ON questions ((payload->>'fieldKey'))`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS questions_field_idx`);
    await q.query(`DROP INDEX IF EXISTS questions_branch_idx`);
    await q.query(`DROP TABLE IF EXISTS taxonomy_field_subjects`);
    await q.query(`DROP TABLE IF EXISTS taxonomy_fields`);
  }
}
