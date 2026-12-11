import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database schema version 31 — support centre & notification centre (Phase I-1).
 *
 * Purely additive: six new tables, their foreign keys and their indexes. No
 * existing table, column or row is altered, so a rollback drops only what this
 * migration created and leaves every production record untouched.
 *
 *  - `support_tickets` is one request a teacher raised inside a workspace.
 *  - `support_messages` keeps the full conversation; an internal note is a row
 *    with `internal = true` and is filtered out of every teacher response.
 *  - `support_attachments` stores validated image bytes next to the message
 *    they belong to (never inline in the message JSON).
 *  - `support_events` is the append-only ticket timeline. `visibility` decides
 *    whether a teacher may see the event (status changes) or only an admin may
 *    (assignment, internal notes).
 *  - `notifications` is the per-user inbox. `dedupe_key` plus a partial unique
 *    index makes a repeated event insert nothing instead of a second row.
 *  - `announcements` is the platform-wide broadcast record; publishing fans out
 *    one notification per recipient with a per-announcement dedupe key.
 */
export class SupportNotifications1700000003100 implements MigrationInterface {
  name = 'SupportNotifications1700000003100';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS support_tickets (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        created_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category varchar(40) NOT NULL,
        subject varchar(200) NOT NULL,
        priority varchar(20) NOT NULL DEFAULT 'normal',
        status varchar(30) NOT NULL DEFAULT 'open',
        assigned_to uuid REFERENCES users(id) ON DELETE SET NULL,
        assigned_at timestamptz,
        last_message_at timestamptz NOT NULL DEFAULT now(),
        last_activity_at timestamptz NOT NULL DEFAULT now(),
        teacher_unread boolean NOT NULL DEFAULT false,
        closed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT support_tickets_status_chk CHECK (status IN ('open', 'in_progress', 'waiting_teacher', 'resolved', 'closed')),
        CONSTRAINT support_tickets_priority_chk CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
        CONSTRAINT support_tickets_category_chk CHECK (category IN ('exam', 'technical', 'account', 'billing', 'content', 'other'))
      )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS support_tickets_creator_idx ON support_tickets (created_by, created_at DESC)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS support_tickets_workspace_idx ON support_tickets (workspace_id, created_at DESC)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS support_tickets_status_idx ON support_tickets (status, created_at DESC)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS support_tickets_assignee_idx ON support_tickets (assigned_to, updated_at DESC)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS support_tickets_activity_idx ON support_tickets (last_activity_at DESC)`
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS support_messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        ticket_id uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
        author_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        author_role varchar(20) NOT NULL,
        body text NOT NULL,
        internal boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT support_messages_author_chk CHECK (author_role IN ('teacher', 'admin'))
      )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS support_messages_ticket_idx ON support_messages (ticket_id, created_at ASC)`
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS support_attachments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        ticket_id uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
        message_id uuid NOT NULL REFERENCES support_messages(id) ON DELETE CASCADE,
        uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
        filename varchar(200) NOT NULL DEFAULT '',
        mime varchar(60) NOT NULL,
        size_bytes int NOT NULL,
        data bytea NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT support_attachments_size_chk CHECK (size_bytes > 0 AND size_bytes <= 5242880)
      )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS support_attachments_message_idx ON support_attachments (message_id)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS support_attachments_ticket_idx ON support_attachments (ticket_id)`
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS support_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        ticket_id uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
        action varchar(40) NOT NULL,
        actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        reason text NOT NULL DEFAULT '',
        from_status varchar(30) NOT NULL DEFAULT '',
        to_status varchar(30) NOT NULL DEFAULT '',
        visibility varchar(20) NOT NULL DEFAULT 'public',
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT support_events_visibility_chk CHECK (visibility IN ('public', 'internal'))
      )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS support_events_ticket_idx ON support_events (ticket_id, created_at ASC)`
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS notifications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind varchar(40) NOT NULL,
        title varchar(200) NOT NULL,
        body text NOT NULL DEFAULT '',
        link varchar(300) NOT NULL DEFAULT '',
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        dedupe_key varchar(200),
        read_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT notifications_kind_chk CHECK (kind IN ('support_reply', 'support_status', 'account_security', 'announcement'))
      )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, created_at DESC)`
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS notifications_unread_idx ON notifications (user_id, created_at DESC) WHERE read_at IS NULL`
    );
    // One row per (user, event). A repeated insert of the same event is a no-op
    // even when two requests race, because the database enforces it.
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedupe_uq ON notifications (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL`
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS announcements (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        title varchar(200) NOT NULL,
        body text NOT NULL,
        audience varchar(20) NOT NULL DEFAULT 'teachers',
        created_by uuid REFERENCES users(id) ON DELETE SET NULL,
        recipient_count int NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT announcements_audience_chk CHECK (audience IN ('teachers', 'admins'))
      )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS announcements_created_idx ON announcements (created_at DESC)`
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS announcements_created_idx`);
    await q.query(`DROP TABLE IF EXISTS announcements`);
    await q.query(`DROP INDEX IF EXISTS notifications_dedupe_uq`);
    await q.query(`DROP INDEX IF EXISTS notifications_unread_idx`);
    await q.query(`DROP INDEX IF EXISTS notifications_user_idx`);
    await q.query(`DROP TABLE IF EXISTS notifications`);
    await q.query(`DROP INDEX IF EXISTS support_events_ticket_idx`);
    await q.query(`DROP TABLE IF EXISTS support_events`);
    await q.query(`DROP INDEX IF EXISTS support_attachments_ticket_idx`);
    await q.query(`DROP INDEX IF EXISTS support_attachments_message_idx`);
    await q.query(`DROP TABLE IF EXISTS support_attachments`);
    await q.query(`DROP INDEX IF EXISTS support_messages_ticket_idx`);
    await q.query(`DROP TABLE IF EXISTS support_messages`);
    await q.query(`DROP INDEX IF EXISTS support_tickets_activity_idx`);
    await q.query(`DROP INDEX IF EXISTS support_tickets_assignee_idx`);
    await q.query(`DROP INDEX IF EXISTS support_tickets_status_idx`);
    await q.query(`DROP INDEX IF EXISTS support_tickets_workspace_idx`);
    await q.query(`DROP INDEX IF EXISTS support_tickets_creator_idx`);
    await q.query(`DROP TABLE IF EXISTS support_tickets`);
  }
}
