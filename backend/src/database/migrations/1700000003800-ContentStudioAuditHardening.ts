import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 38 — Content Studio audit hardening.
 *
 * Backward-compatible, additive only:
 *  - `educational_sources.external_provider_allowed` records an explicit
 *    server-side permission to send source text to an external AI provider.
 *    It defaults to false, so existing rows never gain external-send rights
 *    automatically.
 *  - `ai_content_usage.reserved_questions` stores the number of questions a
 *    reservation holds until it is converted to actual usage or released.
 *  - The seeded Gemini note no longer claims the provider is free; its cost
 *    status is classified on the server as unknown/conditional.
 *
 * No license or public-publication right is granted to existing content here.
 */
export class ContentStudioAuditHardening1700000003800 implements MigrationInterface {
  name = 'ContentStudioAuditHardening1700000003800';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE educational_sources ADD COLUMN IF NOT EXISTS external_provider_allowed boolean NOT NULL DEFAULT false`
    );
    await q.query(
      `ALTER TABLE ai_content_usage ADD COLUMN IF NOT EXISTS reserved_questions int NOT NULL DEFAULT 0`
    );
    await q.query(
      `UPDATE ai_content_providers
          SET notes = 'وضعیت هزینهٔ این ارائه‌دهنده به مدل، حساب، سهمیه و وضعیت صورتحساب وابسته است و به‌صورت پیش‌فرض رایگان فرض نمی‌شود؛ استفاده فقط با تأیید صریح سرور (AI_CONTENT_ALLOW_PAID_PROVIDER=yes) مجاز است.'
        WHERE provider = 'gemini' AND notes LIKE '%رایگان%'`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE ai_content_usage DROP COLUMN IF EXISTS reserved_questions`);
    await q.query(`ALTER TABLE educational_sources DROP COLUMN IF EXISTS external_provider_allowed`);
  }
}
