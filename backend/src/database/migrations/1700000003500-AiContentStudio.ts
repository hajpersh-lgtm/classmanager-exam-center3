import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 35 — Xdars AI Content Studio.
 *
 * Purely additive. The studio keeps its own staging tables and a private
 * `bytea` store for source PDFs; nothing here touches the existing question
 * bank, teacher AI quota tables or exam tables. Only an explicit super-admin
 * transfer writes into the central `questions` table.
 */
export class AiContentStudio1700000003500 implements MigrationInterface {
  name = 'AiContentStudio1700000003500';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS educational_sources (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        title varchar(200) NOT NULL,
        grade varchar(60) NOT NULL DEFAULT '',
        subject varchar(120) NOT NULL DEFAULT '',
        school_year varchar(40) NOT NULL DEFAULT '',
        book_version varchar(60) NOT NULL DEFAULT '',
        publisher varchar(200) NOT NULL DEFAULT '',
        license_status varchar(30) NOT NULL DEFAULT 'needs_review',
        description text NOT NULL DEFAULT '',
        tags jsonb NOT NULL DEFAULT '[]'::jsonb,
        active boolean NOT NULL DEFAULT true,
        status varchar(20) NOT NULL DEFAULT 'uploaded',
        previous_version_id uuid,
        file_name varchar(255) NOT NULL DEFAULT '',
        file_size int NOT NULL DEFAULT 0,
        file_sha256 varchar(64) NOT NULL DEFAULT '',
        page_count int NOT NULL DEFAULT 0,
        extracted_pages int NOT NULL DEFAULT 0,
        extraction_error text NOT NULL DEFAULT '',
        processed_at timestamptz,
        created_by uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX IF NOT EXISTS educational_sources_status_idx ON educational_sources (status, active)`);
    await q.query(`CREATE INDEX IF NOT EXISTS educational_sources_grade_subject_idx ON educational_sources (grade, subject)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS educational_source_files (
        source_id uuid PRIMARY KEY,
        mime varchar(80) NOT NULL DEFAULT 'application/pdf',
        data bytea NOT NULL,
        size int NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS educational_source_pages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        source_id uuid NOT NULL,
        page_number int NOT NULL,
        text text NOT NULL DEFAULT '',
        is_scanned boolean NOT NULL DEFAULT false,
        chapter_title varchar(200) NOT NULL DEFAULT '',
        section_title varchar(200) NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT educational_source_pages_source_page_uq UNIQUE (source_id, page_number)
      )
    `);
    await q.query(`CREATE INDEX IF NOT EXISTS educational_source_pages_source_idx ON educational_source_pages (source_id, page_number)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS curriculum_nodes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        parent_id uuid,
        node_type varchar(30) NOT NULL,
        title varchar(200) NOT NULL,
        grade varchar(60) NOT NULL DEFAULT '',
        subject varchar(120) NOT NULL DEFAULT '',
        source_id uuid,
        position int NOT NULL DEFAULT 0,
        active boolean NOT NULL DEFAULT true,
        created_by uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX IF NOT EXISTS curriculum_nodes_parent_idx ON curriculum_nodes (parent_id, position)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_content_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        requested_by uuid NOT NULL,
        source_id uuid,
        status varchar(20) NOT NULL DEFAULT 'pending',
        requested_count int NOT NULL,
        generated_count int NOT NULL DEFAULT 0,
        question_type varchar(30) NOT NULL DEFAULT 'mcq',
        difficulty varchar(30) NOT NULL DEFAULT 'متوسط',
        compliance_mode varchar(30) NOT NULL DEFAULT 'exact',
        grade varchar(60) NOT NULL DEFAULT '',
        subject varchar(120) NOT NULL DEFAULT '',
        chapter varchar(120) NOT NULL DEFAULT '',
        topic varchar(120) NOT NULL DEFAULT '',
        subtopic varchar(120) NOT NULL DEFAULT '',
        learning_objective varchar(300) NOT NULL DEFAULT '',
        page_from int,
        page_to int,
        extra_instructions text NOT NULL DEFAULT '',
        provider varchar(60) NOT NULL DEFAULT '',
        model varchar(120) NOT NULL DEFAULT '',
        prompt_tokens int,
        completion_tokens int,
        error_code varchar(60),
        error_message text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz
      )
    `);
    await q.query(`CREATE INDEX IF NOT EXISTS ai_content_requests_created_idx ON ai_content_requests (created_at DESC)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_content_questions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        request_id uuid NOT NULL,
        source_id uuid,
        source_page int,
        status varchar(30) NOT NULL DEFAULT 'generated',
        question_type varchar(30) NOT NULL DEFAULT 'mcq',
        difficulty varchar(30) NOT NULL DEFAULT 'متوسط',
        compliance_mode varchar(30) NOT NULL DEFAULT 'exact',
        grade varchar(60) NOT NULL DEFAULT '',
        subject varchar(120) NOT NULL DEFAULT '',
        chapter varchar(120) NOT NULL DEFAULT '',
        topic varchar(120) NOT NULL DEFAULT '',
        subtopic varchar(120) NOT NULL DEFAULT '',
        learning_objective varchar(300) NOT NULL DEFAULT '',
        payload jsonb NOT NULL DEFAULT '{}'::jsonb,
        original_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
        validation_issues jsonb NOT NULL DEFAULT '[]'::jsonb,
        duplicate_flag boolean NOT NULL DEFAULT false,
        duplicate_score double precision NOT NULL DEFAULT 0,
        duplicate_of_question_id uuid,
        source_verified boolean NOT NULL DEFAULT false,
        source_verification_note text NOT NULL DEFAULT '',
        beyond_textbook boolean NOT NULL DEFAULT false,
        reviewed_by uuid,
        reviewed_at timestamptz,
        rejection_reason text NOT NULL DEFAULT '',
        transferred_question_id uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX IF NOT EXISTS ai_content_questions_request_idx ON ai_content_questions (request_id)`);
    await q.query(`CREATE INDEX IF NOT EXISTS ai_content_questions_status_idx ON ai_content_questions (status, created_at DESC)`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_content_providers (
        provider varchar(60) PRIMARY KEY,
        model varchar(120) NOT NULL DEFAULT '',
        enabled boolean NOT NULL DEFAULT false,
        is_paid boolean NOT NULL DEFAULT false,
        notes text NOT NULL DEFAULT '',
        updated_by uuid,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      INSERT INTO ai_content_providers (provider, model, enabled, is_paid, notes)
      VALUES ('gemini', '', true, false, 'ارائه‌دهندهٔ رایگان نسخهٔ اول؛ کلید فقط از متغیر محیطی سرور خوانده می‌شود.')
      ON CONFLICT (provider) DO NOTHING
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_content_settings (
        id int PRIMARY KEY,
        daily_request_limit int NOT NULL DEFAULT 20,
        monthly_question_limit int NOT NULL DEFAULT 200,
        max_questions_per_request int NOT NULL DEFAULT 10,
        max_concurrent_requests int NOT NULL DEFAULT 1,
        updated_by uuid,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`
      INSERT INTO ai_content_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_content_usage (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        actor_user_id uuid NOT NULL,
        request_id uuid,
        provider varchar(60) NOT NULL,
        model varchar(120) NOT NULL DEFAULT '',
        status varchar(20) NOT NULL DEFAULT 'reserved',
        question_count int NOT NULL DEFAULT 0,
        prompt_tokens int,
        completion_tokens int,
        total_tokens int,
        estimated_cost numeric(12,6),
        currency varchar(10) NOT NULL DEFAULT '',
        latency_ms int NOT NULL DEFAULT 0,
        error_code varchar(60),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX IF NOT EXISTS ai_content_usage_created_idx ON ai_content_usage (created_at DESC)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS ai_content_usage');
    await q.query('DROP TABLE IF EXISTS ai_content_settings');
    await q.query('DROP TABLE IF EXISTS ai_content_providers');
    await q.query('DROP TABLE IF EXISTS ai_content_questions');
    await q.query('DROP TABLE IF EXISTS ai_content_requests');
    await q.query('DROP TABLE IF EXISTS curriculum_nodes');
    await q.query('DROP TABLE IF EXISTS educational_source_pages');
    await q.query('DROP TABLE IF EXISTS educational_source_files');
    await q.query('DROP TABLE IF EXISTS educational_sources');
  }
}
