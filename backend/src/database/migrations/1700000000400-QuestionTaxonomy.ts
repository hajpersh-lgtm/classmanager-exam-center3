import { MigrationInterface, QueryRunner } from 'typeorm';
import { shared } from '../../shared/engine';
import { ensureOptionalExtension } from './optional-extension';

/**
 * Database schema version 4 — the standardized question taxonomy.
 *
 *  - taxonomy_grades / taxonomy_subjects / taxonomy_grade_subjects describe the
 *    standard curriculum: a subject is shared by every grade that teaches it.
 *  - taxonomy_chapters belongs to a subject and, when the textbook differs, to
 *    one grade; `grade_id = NULL` is a subject-wide chapter.
 *  - taxonomy_topics is the reusable topic list. `normalized` is the duplicate
 *    key (spacing, Arabic/Persian letters, digits, diacritics and punctuation
 *    are ignored), so "كسرها" and "کسرها " cannot become two topics.
 *
 *  - questions gains `search_text` (a normalized haystack for the Persian-
 *    tolerant search) plus `gradeKey/subjectKey/chapterKey/topicKey/
 *    difficultyKey` inside the payload so filters match old rows regardless of
 *    spelling variants.
 *  - exams gains its own grade and subject, used to pre-filter the picker.
 *
 * Purely additive and data-preserving: the catalog is seeded from the shared
 * module, then extended with every value that already exists on a question, so
 * no old question loses its classification.
 */
export class QuestionTaxonomy1700000000400 implements MigrationInterface {
  name = 'QuestionTaxonomy1700000000400';

  public async up(q: QueryRunner): Promise<void> {
    const tax = shared.taxonomy;

    await q.query(`
      CREATE TABLE IF NOT EXISTS taxonomy_grades (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name varchar(60) NOT NULL,
        level varchar(40) NOT NULL DEFAULT 'عمومی',
        position int NOT NULL DEFAULT 0,
        active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT taxonomy_grades_name_uq UNIQUE (name)
      )`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS taxonomy_subjects (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name varchar(120) NOT NULL,
        position int NOT NULL DEFAULT 0,
        active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT taxonomy_subjects_name_uq UNIQUE (name)
      )`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS taxonomy_grade_subjects (
        grade_id uuid NOT NULL REFERENCES taxonomy_grades(id) ON DELETE CASCADE,
        subject_id uuid NOT NULL REFERENCES taxonomy_subjects(id) ON DELETE CASCADE,
        position int NOT NULL DEFAULT 0,
        PRIMARY KEY (grade_id, subject_id)
      )`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS taxonomy_chapters (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        subject_id uuid NOT NULL REFERENCES taxonomy_subjects(id) ON DELETE CASCADE,
        grade_id uuid REFERENCES taxonomy_grades(id) ON DELETE CASCADE,
        name varchar(160) NOT NULL,
        position int NOT NULL DEFAULT 0,
        active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS taxonomy_chapters_subject_grade_uq
        ON taxonomy_chapters (subject_id, grade_id, name) WHERE grade_id IS NOT NULL`);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS taxonomy_chapters_subject_generic_uq
        ON taxonomy_chapters (subject_id, name) WHERE grade_id IS NULL`);
    await q.query(`
      CREATE INDEX IF NOT EXISTS taxonomy_chapters_subject_idx
        ON taxonomy_chapters (subject_id, grade_id, position)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS taxonomy_topics (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        subject_id uuid REFERENCES taxonomy_subjects(id) ON DELETE SET NULL,
        name varchar(160) NOT NULL,
        normalized varchar(200) NOT NULL,
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS taxonomy_topics_subject_normalized_uq
        ON taxonomy_topics (COALESCE(subject_id, '00000000-0000-0000-0000-000000000000'::uuid), normalized)`);
    await q.query(`CREATE INDEX IF NOT EXISTS taxonomy_topics_normalized_idx ON taxonomy_topics (normalized)`);

    // ------------------------------------------------------------- seed catalog
    const gradeIds = new Map<string, string>();
    for (const grade of tax.SEED.grades) {
      const rows = await q.query(
        `INSERT INTO taxonomy_grades (name, level, position) VALUES ($1, $2, $3)
         ON CONFLICT (name) DO UPDATE SET position = LEAST(taxonomy_grades.position, EXCLUDED.position)
         RETURNING id`,
        [grade.name, grade.level || 'عمومی', grade.position || 0]
      );
      gradeIds.set(grade.name, rows[0].id);
    }

    const subjectIds = new Map<string, string>();
    for (let index = 0; index < tax.SEED.subjects.length; index += 1) {
      const subject = tax.SEED.subjects[index];
      const rows = await q.query(
        `INSERT INTO taxonomy_subjects (name, position) VALUES ($1, $2)
         ON CONFLICT (name) DO NOTHING RETURNING id`,
        [subject.name, index]
      );
      if (rows.length) subjectIds.set(subject.name, rows[0].id);
      else {
        const found = await q.query(`SELECT id FROM taxonomy_subjects WHERE name = $1`, [subject.name]);
        subjectIds.set(subject.name, found[0].id);
      }
    }

    for (const link of tax.SEED.gradeSubjects) {
      const gradeId = gradeIds.get(link.grade);
      const subjectId = subjectIds.get(link.subject);
      if (!gradeId || !subjectId) continue;
      await q.query(
        `INSERT INTO taxonomy_grade_subjects (grade_id, subject_id, position) VALUES ($1, $2, $3)
         ON CONFLICT (grade_id, subject_id) DO NOTHING`,
        [gradeId, subjectId, link.position || 0]
      );
    }

    for (const chapter of tax.SEED.chapters) {
      const subjectId = subjectIds.get(chapter.subject);
      if (!subjectId) continue;
      const gradeId = chapter.grade ? gradeIds.get(chapter.grade) || null : null;
      await q.query(
        `INSERT INTO taxonomy_chapters (subject_id, grade_id, name, position)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [subjectId, gradeId, chapter.name, chapter.position || 0]
      );
    }

    for (const topic of tax.SEED.topics) {
      const subjectId = subjectIds.get(topic.subject) || null;
      const normalized = tax.normalizeTopic(topic.name);
      if (!normalized) continue;
      await q.query(
        `INSERT INTO taxonomy_topics (subject_id, name, normalized) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [subjectId, topic.name, normalized]
      );
    }

    // ------------------------------------- adopt every value already in the bank
    await q.query(`
      INSERT INTO taxonomy_grades (name, position)
      SELECT DISTINCT btrim(payload->>'grade'), 500 FROM questions
      WHERE btrim(coalesce(payload->>'grade', '')) <> ''
      ON CONFLICT (name) DO NOTHING`);
    await q.query(`
      INSERT INTO taxonomy_subjects (name, position)
      SELECT DISTINCT btrim(payload->>'subject'), 500 FROM questions
      WHERE btrim(coalesce(payload->>'subject', '')) <> ''
      ON CONFLICT (name) DO NOTHING`);
    await q.query(`
      INSERT INTO taxonomy_grade_subjects (grade_id, subject_id, position)
      SELECT g.id, s.id, 500
      FROM (SELECT DISTINCT btrim(payload->>'grade') AS grade, btrim(payload->>'subject') AS subject
            FROM questions
            WHERE btrim(coalesce(payload->>'grade', '')) <> '' AND btrim(coalesce(payload->>'subject', '')) <> '') legacy
      JOIN taxonomy_grades g ON g.name = legacy.grade
      JOIN taxonomy_subjects s ON s.name = legacy.subject
      ON CONFLICT (grade_id, subject_id) DO NOTHING`);
    await q.query(`
      INSERT INTO taxonomy_chapters (subject_id, grade_id, name, position)
      SELECT s.id, g.id, legacy.chapter, 500
      FROM (SELECT DISTINCT btrim(payload->>'grade') AS grade, btrim(payload->>'subject') AS subject,
                   btrim(payload->>'chapter') AS chapter
            FROM questions
            WHERE btrim(coalesce(payload->>'chapter', '')) <> '' AND btrim(coalesce(payload->>'subject', '')) <> '') legacy
      JOIN taxonomy_subjects s ON s.name = legacy.subject
      LEFT JOIN taxonomy_grades g ON g.name = legacy.grade
      WHERE NOT EXISTS (
        SELECT 1 FROM taxonomy_chapters c
        WHERE c.subject_id = s.id AND c.name = legacy.chapter AND c.grade_id IS NOT DISTINCT FROM g.id
      )`);

    // Existing topics keep their exact display text; the normalized key decides
    // whether an equivalent topic already exists.
    const legacyTopics = await q.query(`
      SELECT DISTINCT btrim(payload->>'subject') AS subject, btrim(payload->>'topic') AS topic
      FROM questions WHERE btrim(coalesce(payload->>'topic', '')) <> ''`);
    for (const row of legacyTopics) {
      const normalized = tax.normalizeTopic(row.topic);
      if (!normalized) continue;
      const subjectId = subjectIds.get(row.subject) || null;
      await q.query(
        `INSERT INTO taxonomy_topics (subject_id, name, normalized) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [subjectId, row.topic, normalized]
      );
    }

    // ------------------------------------------- search text + classification
    await q.query(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS search_text text NOT NULL DEFAULT ''`);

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

    await q.query(`CREATE INDEX IF NOT EXISTS questions_search_idx ON questions (search_text text_pattern_ops)`);
    // Substring search at scale: a trigram GIN index when the server provides
    // `pg_trgm`. The extension is optional — a shared host may not ship it, and
    // the btree above still serves the search — so it is installed through the
    // savepoint-safe helper instead of a bare `CREATE EXTENSION`.
    const hasTrgm = await ensureOptionalExtension(q, 'pg_trgm');
    if (hasTrgm) {
      await q.query(`CREATE INDEX IF NOT EXISTS questions_search_trgm_idx ON questions USING gin (search_text gin_trgm_ops)`);
    }
    await q.query(`CREATE INDEX IF NOT EXISTS questions_grade_idx ON questions ((payload->>'gradeKey'))`);
    await q.query(`CREATE INDEX IF NOT EXISTS questions_subject_idx ON questions ((payload->>'subjectKey'))`);
    await q.query(`CREATE INDEX IF NOT EXISTS questions_chapter_idx ON questions ((payload->>'chapterKey'))`);
    await q.query(`CREATE INDEX IF NOT EXISTS questions_topic_idx ON questions ((payload->>'topicKey'))`);
    await q.query(`CREATE INDEX IF NOT EXISTS questions_difficulty_idx ON questions ((payload->>'difficultyKey'))`);
    await q.query(`CREATE INDEX IF NOT EXISTS questions_type_idx ON questions (type)`);

    // --------------------------------------------------------------- exam meta
    await q.query(`ALTER TABLE exams ADD COLUMN IF NOT EXISTS grade varchar(60) NOT NULL DEFAULT ''`);
    await q.query(`ALTER TABLE exams ADD COLUMN IF NOT EXISTS subject varchar(120) NOT NULL DEFAULT ''`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE exams DROP COLUMN IF EXISTS subject`);
    await q.query(`ALTER TABLE exams DROP COLUMN IF EXISTS grade`);
    for (const index of [
      'questions_type_idx',
      'questions_difficulty_idx',
      'questions_topic_idx',
      'questions_chapter_idx',
      'questions_subject_idx',
      'questions_grade_idx',
      'questions_search_trgm_idx',
      'questions_search_idx'
    ]) {
      await q.query(`DROP INDEX IF EXISTS ${index}`);
    }
    await q.query(`ALTER TABLE questions DROP COLUMN IF EXISTS search_text`);
    await q.query(`DROP TABLE IF EXISTS taxonomy_topics`);
    await q.query(`DROP TABLE IF EXISTS taxonomy_chapters`);
    await q.query(`DROP TABLE IF EXISTS taxonomy_grade_subjects`);
    await q.query(`DROP TABLE IF EXISTS taxonomy_subjects`);
    await q.query(`DROP TABLE IF EXISTS taxonomy_grades`);
  }
}
