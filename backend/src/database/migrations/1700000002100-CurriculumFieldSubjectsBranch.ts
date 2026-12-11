import { MigrationInterface, QueryRunner } from 'typeorm';
import { shared } from '../../shared/engine';

/**
 * Database schema version 21 — correct the per-شاخه subject list of a رشته.
 *
 * Migration 1700000002000 keyed the field→subject seed by the رشته name alone,
 * while the official catalog keys it by (شاخه, رشته). Three names exist in two
 * branches — «طراحی و دوخت», «معماری داخلی» and «نقاشی» are both فنی و حرفه‌ای
 * and کاردانش — so the earlier run linked whichever list was written last to
 * the first branch's field and left the second branch empty. This migration
 * reads the branch-aware rows and:
 *
 *  - adds every missing (field, grade, subject) link, and
 *  - for the three shared names, removes the links that belong to the other
 *    branch's framework so each رشته shows only its own official subjects.
 *
 * Purely catalog data: questions, exams, answer sheets and any subject a
 * teacher already used are never touched, and an extra subject linked to a
 * non-shared field is left in place (a legacy value is adopted, not dropped).
 */
export class CurriculumFieldSubjectsBranch1700000002100 implements MigrationInterface {
  name = 'CurriculumFieldSubjectsBranch1700000002100';

  public async up(q: QueryRunner): Promise<void> {
    const curriculum = (shared as any).curriculum || {};
    const rows: Array<{ branch: string; field: string; grade: string; subject: string; position: number }> =
      (curriculum.FIELD_SUBJECT_ROWS || []).slice();
    if (!rows.length) return;

    // ------------------------------------------------------------ subjects
    const subjectNames = new Set<string>();
    rows.forEach((row) => subjectNames.add(row.subject));
    const subjectIds = new Map<string, string>();
    (await q.query(`SELECT id, name FROM taxonomy_subjects`)).forEach((row: any) => subjectIds.set(row.name, row.id));
    let position = 800;
    for (const name of Array.from(subjectNames)) {
      if (subjectIds.has(name)) continue;
      position += 1;
      const saved = await q.query(
        `INSERT INTO taxonomy_subjects (name, position) VALUES ($1, $2)
         ON CONFLICT (name) DO NOTHING RETURNING id`,
        [name, position]
      );
      if (saved.length) subjectIds.set(name, saved[0].id);
      else {
        const found = await q.query(`SELECT id FROM taxonomy_subjects WHERE name = $1`, [name]);
        if (found.length) subjectIds.set(name, found[0].id);
      }
    }

    const gradeIds = new Map<string, string>();
    (await q.query(`SELECT id, name FROM taxonomy_grades`)).forEach((row: any) => gradeIds.set(row.name, row.id));

    // ------------------------------------------------ fields of every شاخه
    const fields: Array<{ name: string; branch: string; position: number }> = (curriculum.FIELDS || []).slice();
    const fieldIds = new Map<string, string>();
    for (const row of fields) {
      const saved = await q.query(
        `INSERT INTO taxonomy_fields (name, branch, position) VALUES ($1, $2, $3)
         ON CONFLICT (branch, name) DO NOTHING RETURNING id`,
        [row.name, row.branch, row.position || 0]
      );
      if (saved.length) fieldIds.set(row.branch + '|' + row.name, saved[0].id);
      else {
        const found = await q.query(`SELECT id FROM taxonomy_fields WHERE branch = $1 AND name = $2`, [
          row.branch,
          row.name
        ]);
        if (found.length) fieldIds.set(row.branch + '|' + row.name, found[0].id);
      }
    }

    // ------------------------------------------- drop the other شاخه's list
    const branchCount = new Map<string, number>();
    fields.forEach((row) => branchCount.set(row.name, (branchCount.get(row.name) || 0) + 1));
    const sharedNames = new Set(
      Array.from(branchCount.entries())
        .filter(([, count]) => count > 1)
        .map(([name]) => name)
    );

    const correct = new Map<string, Set<string>>();
    rows.forEach((row) => {
      const key = row.branch + '|' + row.field;
      if (!correct.has(key)) correct.set(key, new Set());
      correct.get(key)!.add(row.grade + '|' + row.subject);
    });

    for (const row of fields) {
      if (!sharedNames.has(row.name)) continue;
      const fieldId = fieldIds.get(row.branch + '|' + row.name);
      const keep = correct.get(row.branch + '|' + row.name);
      if (!fieldId || !keep) continue;
      const existing = await q.query(
        `SELECT fs.grade_id, fs.subject_id, g.name AS grade, s.name AS subject
         FROM taxonomy_field_subjects fs
         JOIN taxonomy_grades g ON g.id = fs.grade_id
         JOIN taxonomy_subjects s ON s.id = fs.subject_id
         WHERE fs.field_id = $1`,
        [fieldId]
      );
      for (const link of existing) {
        if (keep.has(link.grade + '|' + link.subject)) continue;
        await q.query(
          `DELETE FROM taxonomy_field_subjects WHERE field_id = $1 AND grade_id = $2 AND subject_id = $3`,
          [fieldId, link.grade_id, link.subject_id]
        );
      }
    }

    // ------------------------------------------------------------ add links
    const linkRows: any[] = [];
    rows.forEach((row) => {
      const fieldId = fieldIds.get(row.branch + '|' + row.field);
      const gradeId = gradeIds.get(row.grade);
      const subjectId = subjectIds.get(row.subject);
      if (fieldId && gradeId && subjectId) linkRows.push([fieldId, subjectId, gradeId, row.position || 0]);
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
  }

  public async down(): Promise<void> {
    // Catalog repair only: there is no safe inverse. Reverting would delete the
    // links this migration added and leave the shared fields unusable again.
  }
}
