import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn
} from 'typeorm';

const ts = { type: 'timestamptz' as const };

@Entity('users')
@Index('users_email_lower_uq', { synchronize: false })
export class User {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 160 }) name: string;
  @Column({ type: 'varchar', length: 255 }) email: string;
  @Column({ name: 'password_hash', type: 'text' }) passwordHash: string;
  /** pending | active | rejected | suspended | deleted */
  @Column({ type: 'varchar', length: 20, default: 'active' }) status: string;
  @Column({ name: 'is_platform_admin', type: 'boolean', default: false }) isPlatformAdmin: boolean;
  /** Forces the one-time super-admin password to be replaced on first sign-in. */
  @Column({ name: 'must_change_password', type: 'boolean', default: false }) mustChangePassword: boolean;
  /** Shown to a rejected teacher; never contains internal notes. */
  @Column({ name: 'rejection_reason', type: 'text', default: '' }) rejectionReason: string;
  @Column({ name: 'approved_at', ...ts, nullable: true }) approvedAt: Date | null;
  @Column({ name: 'approved_by', type: 'uuid', nullable: true }) approvedBy: string | null;
  @Column({ name: 'deleted_at', ...ts, nullable: true }) deletedAt: Date | null;
  /**
   * The last successful sign-in, in UTC. NULL means no sign-in has been recorded
   * since the column was added — never a guessed or back-filled value.
   */
  @Column({ name: 'last_login_at', ...ts, nullable: true }) lastLoginAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('workspaces')
@Unique('workspaces_slug_uq', ['slug'])
export class Workspace {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 160 }) name: string;
  @Column({ type: 'varchar', length: 80 }) slug: string;
  @Column({ type: 'varchar', length: 20, default: 'teacher' }) type: string;
  @Column({ name: 'owner_user_id', type: 'uuid', nullable: true }) ownerUserId: string | null;
  @Column({ type: 'varchar', length: 20, default: 'active' }) status: string;
  /** Workspace profile, subjects and auto-grading rules (offline settings parity). */
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) settings: Record<string, unknown>;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * The teacher's own profile, one row per user account.
 *
 * Completion (first name, last name, national code, phone) is required before
 * the workspace APIs open. The national code follows the student identity
 * policy: an HMAC for lookup/uniqueness, AES-GCM ciphertext for authorized
 * display, and only the last four digits for lists. `grade` and
 * `defaultClassId` drive the automatic grade/class preselection.
 */
@Entity('teacher_profiles')
@Index('teacher_profiles_national_code_hmac_uq', ['nationalCodeHmac'], { unique: true })
export class TeacherProfile {
  @PrimaryColumn({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ name: 'first_name', type: 'varchar', length: 80, default: '' }) firstName: string;
  @Column({ name: 'last_name', type: 'varchar', length: 80, default: '' }) lastName: string;
  @Column({ name: 'national_code_hmac', type: 'varchar', length: 64, nullable: true }) nationalCodeHmac: string | null;
  @Column({ name: 'national_code_enc', type: 'text', nullable: true }) nationalCodeEnc: string | null;
  @Column({ name: 'national_code_last4', type: 'varchar', length: 4, nullable: true }) nationalCodeLast4: string | null;
  @Column({ type: 'varchar', length: 20, default: '' }) phone: string;
  /** The teacher's academic grade, used as the preset default in the UI. */
  @Column({ type: 'varchar', length: 40, default: '' }) grade: string;
  @Column({ name: 'default_class_id', type: 'uuid', nullable: true }) defaultClassId: string | null;
  /**
   * Super-admin permission to own more than one active class. Off by default,
   * so every account starts on the platform's one-class policy. The flag only
   * governs *creating* another class: an account that already holds several
   * classes keeps and manages all of them when the permission is switched off.
   */
  @Column({ name: 'allow_multiple_classes', type: 'boolean', default: false }) allowMultipleClasses: boolean;
  @Column({ name: 'completed_at', ...ts, nullable: true }) completedAt: Date | null;
  /** Professional profile shown only to the account owner. */
  @Column({ name: 'display_name', type: 'varchar', length: 120, default: '' }) displayName: string;
  @Column({ type: 'varchar', length: 40, nullable: true }) username: string | null;
  @Column({ type: 'varchar', length: 60, default: '' }) province: string;
  @Column({ type: 'varchar', length: 80, default: '' }) city: string;
  @Column({ name: 'school_name', type: 'varchar', length: 160, default: '' }) schoolName: string;
  @Column({ name: 'job_title', type: 'varchar', length: 120, default: '' }) jobTitle: string;
  @Column({ name: 'teaching_grades', type: 'jsonb', default: () => "'[]'::jsonb" }) teachingGrades: string[];
  @Column({ name: 'teaching_subjects', type: 'jsonb', default: () => "'[]'::jsonb" }) teachingSubjects: string[];
  @Column({ type: 'varchar', length: 600, default: '' }) bio: string;
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" }) specialties: string[];
  @Column({ name: 'support_email', type: 'varchar', length: 160, default: '' }) supportEmail: string;
  @Column({ name: 'support_phone', type: 'varchar', length: 20, default: '' }) supportPhone: string;
  /** private | public — whether the support contact may appear on the public page. */
  @Column({ name: 'contact_visibility', type: 'varchar', length: 10, default: 'private' }) contactVisibility: string;
  /** Public creator page. Nothing here is exposed until `publicEnabled` is true. */
  @Column({ name: 'public_enabled', type: 'boolean', default: false }) publicEnabled: boolean;
  @Column({ name: 'public_slug', type: 'varchar', length: 60, nullable: true }) publicSlug: string | null;
  @Column({ name: 'public_headline', type: 'varchar', length: 160, default: '' }) publicHeadline: string;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * One standardized square avatar per teacher, stored as `bytea`.
 *
 * Same policy as the student photo (schema 17): no public file path exists, so
 * the bytes are only readable through a route that checks the request — the
 * owner's authenticated route, or the public creator route while the teacher
 * has explicitly enabled their public page.
 */
@Entity('teacher_profile_photos')
export class TeacherProfilePhoto {
  @PrimaryColumn({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ type: 'varchar', length: 40 }) mime: string;
  @Column({ type: 'bytea' }) data: Buffer;
  @Column({ type: 'int' }) size: number;
  @Column({ type: 'int' }) width: number;
  @Column({ type: 'int' }) height: number;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * A teacher's curated public content entry.
 *
 * The row carries only the public metadata the teacher chose to show. The
 * referenced exam/game stays in its private workspace and is never exposed
 * through the public API; ownership is bound to the account here.
 */
@Entity('creator_publications')
export class CreatorPublication {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'owner_user_id', type: 'uuid' }) ownerUserId: string;
  /** exam | game */
  @Column({ type: 'varchar', length: 20 }) kind: string;
  @Column({ name: 'ref_id', type: 'uuid', nullable: true }) refId: string | null;
  @Column({ type: 'varchar', length: 200 }) title: string;
  @Column({ type: 'varchar', length: 600, default: '' }) summary: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  /** draft | published | disabled */
  @Column({ type: 'varchar', length: 20, default: 'draft' }) status: string;
  @Column({ name: 'published_at', ...ts, nullable: true }) publishedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('workspace_games')
export class WorkspaceGame {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ type: 'varchar', length: 160 }) title: string;
  @Column({ type: 'varchar', length: 60, default: '' }) subject: string;
  @Column({ type: 'varchar', length: 20, default: '' }) grade: string;
  @Column({ type: 'text', default: '' }) description: string;
  /** The offline app stores game metadata only; execution is not part of it. */
  @Column({ type: 'varchar', length: 20, default: 'metadata_only' }) status: string;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('workspace_memberships')
@Unique('memberships_workspace_user_uq', ['workspaceId', 'userId'])
export class WorkspaceMembership {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ type: 'varchar', length: 20, default: 'teacher' }) role: string;
  @Column({ type: 'varchar', length: 20, default: 'active' }) status: string;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('classes')
export class ClassRoom {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ type: 'varchar', length: 160 }) name: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ type: 'varchar', length: 40, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 20, default: 'active' }) status: string;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * The global identity of one person across Xdars.
 *
 * `workspaceId`, `classId`, `code` and `username` are the legacy single-teacher
 * columns kept during the migration: old accounts and their data still resolve
 * through them. New memberships live in `student_enrollments`, and the national
 * code is stored only as an HMAC (lookup/uniqueness) plus AES-GCM ciphertext.
 */
@Entity('students')
@Unique('students_workspace_code_uq', ['workspaceId', 'code'])
export class Student {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid', nullable: true }) workspaceId: string | null;
  @Column({ name: 'class_id', type: 'uuid', nullable: true }) classId: string | null;
  @Column({ type: 'varchar', length: 40, nullable: true }) code: string | null;
  /** Legacy teacher-chosen sign-in name; retired once national-code login lands. */
  @Column({ type: 'varchar', length: 60, nullable: true }) username: string | null;
  @Column({ name: 'full_name', type: 'varchar', length: 160 }) fullName: string;
  @Column({ type: 'varchar', length: 20, default: 'active' }) status: string;
  /** HMAC-SHA256 of the normalized national code — unique across the platform. */
  @Column({ name: 'national_code_hmac', type: 'varchar', length: 64, nullable: true }) nationalCodeHmac: string | null;
  /** AES-256-GCM ciphertext of the national code, for authorized display only. */
  @Column({ name: 'national_code_enc', type: 'text', nullable: true }) nationalCodeEnc: string | null;
  /** Last four digits, the only part any list or export may show. */
  @Column({ name: 'national_code_last4', type: 'varchar', length: 4, nullable: true }) nationalCodeLast4: string | null;
  @Column({ name: 'last_login_at', ...ts, nullable: true }) lastLoginAt: Date | null;
  /** Set by an administrative suspension; the identity row itself is never deleted. */
  @Column({ name: 'suspended_at', ...ts, nullable: true }) suspendedAt: Date | null;
  @Column({ name: 'suspended_by', type: 'uuid', nullable: true }) suspendedBy: string | null;
  @Column({ name: 'suspension_reason', type: 'text', default: '' }) suspensionReason: string;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * One student's membership in a teacher's workspace. A person may hold several
 * of these; removing one never deletes the global student or their history.
 */
@Entity('student_enrollments')
@Unique('student_enrollments_student_workspace_uq', ['studentId', 'workspaceId'])
export class StudentEnrollment {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'student_id', type: 'uuid' }) studentId: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'class_id', type: 'uuid', nullable: true }) classId: string | null;
  /** The student's code inside this workspace (unique there, not globally). */
  @Column({ name: 'local_code', type: 'varchar', length: 40, nullable: true }) localCode: string | null;
  /** active | pending | rejected | inactive | removed */
  @Column({ type: 'varchar', length: 20, default: 'active' }) status: string;
  @Column({ name: 'requested_at', ...ts, nullable: true }) requestedAt: Date | null;
  @Column({ name: 'approved_at', ...ts, nullable: true }) approvedAt: Date | null;
  /** The administrator who approved or rejected the request. */
  @Column({ name: 'decided_by', type: 'uuid', nullable: true }) decidedBy: string | null;
  @Column({ name: 'decided_at', ...ts, nullable: true }) decidedAt: Date | null;
  @Column({ name: 'decision_reason', type: 'text', default: '' }) decisionReason: string;
  /** Provenance of an administrative revocation; the row is never deleted. */
  @Column({ name: 'revoked_at', ...ts, nullable: true }) revokedAt: Date | null;
  @Column({ name: 'revoked_by', type: 'uuid', nullable: true }) revokedBy: string | null;
  @Column({ name: 'revoked_scope', type: 'varchar', length: 20, nullable: true }) revokedScope: string | null;
  @Column({ name: 'revoke_reason', type: 'text', default: '' }) revokeReason: string;
  @Column({ name: 'restored_at', ...ts, nullable: true }) restoredAt: Date | null;
  @Column({ name: 'restored_by', type: 'uuid', nullable: true }) restoredBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/** A teacher-issued, expiring, single-purpose class invitation code. */
@Entity('student_invites')
@Index('student_invites_code_uq', ['code'], { unique: true })
export class StudentInvite {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'class_id', type: 'uuid', nullable: true }) classId: string | null;
  @Column({ type: 'varchar', length: 24 }) code: string;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  @Column({ name: 'expires_at', ...ts }) expiresAt: Date;
  @Column({ name: 'max_uses', type: 'int', default: 1 }) maxUses: number;
  @Column({ name: 'used_count', type: 'int', default: 0 }) usedCount: number;
  /** active | revoked */
  @Column({ type: 'varchar', length: 20, default: 'active' }) status: string;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('student_credentials')
export class StudentCredential {
  @PrimaryGeneratedColumn('uuid', { name: 'student_id' }) studentId: string;
  @Column({ name: 'password_hash', type: 'text' }) passwordHash: string;
  @Column({ name: 'password_salt', type: 'text' }) passwordSalt: string;
  @Column({ name: 'must_change', type: 'boolean', default: true }) mustChange: boolean;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * A student's photo, stored privately as two independent files: the original
 * upload and the standardized square copy shown in the profile. There is no
 * public URL — the authenticated API is the only reader.
 */
@Entity('student_photos')
export class StudentPhoto {
  @PrimaryColumn({ name: 'student_id', type: 'uuid' }) studentId: string;
  @Column({ name: 'original_mime', type: 'varchar', length: 40 }) originalMime: string;
  @Column({ name: 'original_data', type: 'bytea' }) originalData: Buffer;
  @Column({ name: 'original_size', type: 'int' }) originalSize: number;
  @Column({ name: 'standardized_mime', type: 'varchar', length: 40 }) standardizedMime: string;
  @Column({ name: 'standardized_data', type: 'bytea' }) standardizedData: Buffer;
  @Column({ name: 'standardized_size', type: 'int' }) standardizedSize: number;
  @Column({ name: 'updated_by', type: 'uuid', nullable: true }) updatedBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('refresh_sessions')
export class RefreshSession {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'family_id', type: 'uuid' }) familyId: string;
  @Column({ name: 'user_id', type: 'uuid', nullable: true }) userId: string | null;
  @Column({ name: 'student_id', type: 'uuid', nullable: true }) studentId: string | null;
  @Column({ name: 'access_hash', type: 'text' }) accessHash: string;
  @Column({ name: 'refresh_hash', type: 'text' }) refreshHash: string;
  @Column({ name: 'rotated_from', type: 'uuid', nullable: true }) rotatedFrom: string | null;
  @Column({ name: 'user_agent', type: 'text', default: '' }) userAgent: string;
  @Column({ type: 'varchar', length: 64, default: '' }) ip: string;
  @Column({ name: 'expires_at', ...ts }) expiresAt: Date;
  @Column({ name: 'refresh_expires_at', ...ts }) refreshExpiresAt: Date;
  @Column({ name: 'revoked_at', ...ts, nullable: true }) revokedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @Column({ name: 'last_used_at', ...ts, nullable: true }) lastUsedAt: Date | null;
}

// ------------------------------------------------------------------ taxonomy
//
// The controlled vocabulary shared by every question form and filter. Names are
// the stable, human-facing key (questions keep their grade/subject/chapter/topic
// names, so old payloads and exam snapshots stay valid); ids and relations keep
// the catalog extensible and let a chapter belong to one subject and, when the
// textbook differs, to one grade.

@Entity('taxonomy_grades')
@Unique('taxonomy_grades_name_uq', ['name'])
export class TaxonomyGrade {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 60 }) name: string;
  @Column({ type: 'varchar', length: 40, default: 'عمومی' }) level: string;
  @Column({ type: 'int', default: 0 }) position: number;
  @Column({ type: 'boolean', default: true }) active: boolean;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('taxonomy_subjects')
@Unique('taxonomy_subjects_name_uq', ['name'])
export class TaxonomySubject {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 120 }) name: string;
  @Column({ type: 'int', default: 0 }) position: number;
  @Column({ type: 'boolean', default: true }) active: boolean;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('taxonomy_grade_subjects')
export class TaxonomyGradeSubject {
  @PrimaryColumn({ name: 'grade_id', type: 'uuid' }) gradeId: string;
  @PrimaryColumn({ name: 'subject_id', type: 'uuid' }) subjectId: string;
  @Column({ type: 'int', default: 0 }) position: number;
}

@Entity('taxonomy_chapters')
@Index('taxonomy_chapters_subject_idx', ['subjectId', 'gradeId', 'position'])
export class TaxonomyChapter {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'subject_id', type: 'uuid' }) subjectId: string;
  @Column({ name: 'grade_id', type: 'uuid', nullable: true }) gradeId: string | null;
  @Column({ type: 'varchar', length: 160 }) name: string;
  @Column({ type: 'int', default: 0 }) position: number;
  @Column({ type: 'boolean', default: true }) active: boolean;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('taxonomy_topics')
@Index('taxonomy_topics_normalized_idx', ['normalized'])
export class TaxonomyTopic {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'subject_id', type: 'uuid', nullable: true }) subjectId: string | null;
  @Column({ type: 'varchar', length: 160 }) name: string;
  /** Case/spacing/letter-variant-insensitive key; uniqueness lives on this. */
  @Column({ type: 'varchar', length: 200 }) normalized: string;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  @Column({ type: 'boolean', default: true }) active: boolean;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('taxonomy_fields')
@Unique('taxonomy_fields_branch_name_uq', ['branch', 'name'])
export class TaxonomyField {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 120 }) name: string;
  /** شاخه: نظری | فنی و حرفه‌ای | کاردانش */
  @Column({ type: 'varchar', length: 60, default: '' }) branch: string;
  @Column({ type: 'int', default: 0 }) position: number;
  @Column({ type: 'boolean', default: true }) active: boolean;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('taxonomy_field_subjects')
@Index('taxonomy_field_subjects_grade_idx', ['gradeId', 'fieldId', 'position'])
export class TaxonomyFieldSubject {
  @PrimaryColumn({ name: 'field_id', type: 'uuid' }) fieldId: string;
  @PrimaryColumn({ name: 'subject_id', type: 'uuid' }) subjectId: string;
  @PrimaryColumn({ name: 'grade_id', type: 'uuid' }) gradeId: string;
  @Column({ type: 'int', default: 0 }) position: number;
}

@Entity('questions')
export class Question {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ type: 'varchar', length: 20 }) type: string;
  @Column({ type: 'jsonb' }) payload: Record<string, unknown>;
  /**
   * Normalized haystack (text, chapter, topic, tags, explanation) used by the
   * Persian-tolerant search. Written on every save; never trusted from clients.
   */
  @Column({ name: 'search_text', type: 'text', default: '' }) searchText: string;
  @Column({ type: 'varchar', length: 20, default: 'active' }) status: string;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  /** private | shared — a shared question is visible in the cross-workspace bank. */
  @Column({ type: 'varchar', length: 20, default: 'private' }) visibility: string;
  /** private | published | rejected — only `published` rows appear in the shared bank. */
  @Column({ name: 'publish_status', type: 'varchar', length: 20, default: 'private' }) publishStatus: string;
  @Column({ name: 'shared_at', ...ts, nullable: true }) sharedAt: Date | null;
  @Column({ name: 'shared_by', type: 'uuid', nullable: true }) sharedBy: string | null;
  @Column({ name: 'report_count', type: 'int', default: 0 }) reportCount: number;
  @Column({ name: 'moderation_note', type: 'text', default: '' }) moderationNote: string;
  /** Set on a personal copy that was imported from the shared bank. */
  @Column({ name: 'source_question_id', type: 'uuid', nullable: true }) sourceQuestionId: string | null;
  @Column({ name: 'bank_version', type: 'int', default: 1 }) bankVersion: number;
  /** Hash of the question's own content; equal hashes mean the same question. */
  @Column({ name: 'content_hash', type: 'varchar', length: 64, default: '' }) contentHash: string;
  /** active | duplicate — a duplicate stays owned but leaves the public bank. */
  @Column({ name: 'publication_state', type: 'varchar', length: 20, default: 'active' }) publicationState: string;
  /** The original this question duplicates, when one was found. */
  @Column({ name: 'canonical_question_id', type: 'uuid', nullable: true }) canonicalQuestionId: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('question_reports')
export class QuestionReport {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'question_id', type: 'uuid' }) questionId: string;
  @Column({ name: 'reporter_user_id', type: 'uuid', nullable: true }) reporterUserId: string | null;
  @Column({ name: 'workspace_id', type: 'uuid', nullable: true }) workspaceId: string | null;
  @Column({ type: 'varchar', length: 60, default: '' }) reason: string;
  @Column({ type: 'text', default: '' }) note: string;
  @Column({ type: 'varchar', length: 20, default: 'open' }) status: string;
  @Column({ name: 'resolved_by', type: 'uuid', nullable: true }) resolvedBy: string | null;
  @Column({ name: 'resolved_at', ...ts, nullable: true }) resolvedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/**
 * Unified report about shared content (question, shared exam or game).
 *
 * The subject is a polymorphic `(entityType, entityId)` pair; no FK is possible
 * across three tables, so the moderation centre resolves it at read time.
 * `legacyId` keeps a real FK to the legacy question report it mirrors/derives
 * from, and a unique index on it guarantees the backfill never duplicates.
 */
@Entity('content_reports')
export class ContentReport {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'entity_type', type: 'varchar', length: 40 }) entityType: string;
  @Column({ name: 'entity_id', type: 'uuid' }) entityId: string;
  @Column({ type: 'varchar', length: 40, default: 'content' }) category: string;
  @Column({ type: 'varchar', length: 20, default: 'medium' }) severity: string;
  @Column({ type: 'text', default: '' }) description: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) evidence: Record<string, unknown>;
  @Column({ name: 'reporter_user_id', type: 'uuid', nullable: true }) reporterUserId: string | null;
  @Column({ name: 'reporter_workspace_id', type: 'uuid', nullable: true }) reporterWorkspaceId: string | null;
  @Column({ name: 'reporter_anonymous', type: 'boolean', default: false }) reporterAnonymous: boolean;
  @Column({ name: 'reporter_ip', type: 'varchar', length: 64, default: '' }) reporterIp: string;
  @Column({ type: 'varchar', length: 20, default: 'open' }) status: string;
  @Column({ name: 'assigned_to', type: 'uuid', nullable: true }) assignedTo: string | null;
  @Column({ name: 'assigned_at', ...ts, nullable: true }) assignedAt: Date | null;
  @Column({ type: 'varchar', length: 20, default: '' }) decision: string;
  @Column({ name: 'decision_reason', type: 'text', default: '' }) decisionReason: string;
  @Column({ name: 'resolved_by', type: 'uuid', nullable: true }) resolvedBy: string | null;
  @Column({ name: 'resolved_at', ...ts, nullable: true }) resolvedAt: Date | null;
  @Column({ name: 'legacy_source', type: 'varchar', length: 40, default: '' }) legacySource: string;
  @Column({ name: 'legacy_id', type: 'uuid', nullable: true }) legacyId: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/** Immutable audit trail of one report: assignment, review, decisions. */
@Entity('content_report_events')
export class ContentReportEvent {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'report_id', type: 'uuid' }) reportId: string;
  @Column({ type: 'varchar', length: 40 }) action: string;
  @Column({ name: 'actor_user_id', type: 'uuid', nullable: true }) actorUserId: string | null;
  @Column({ type: 'text', default: '' }) reason: string;
  @Column({ name: 'from_status', type: 'varchar', length: 20, default: '' }) fromStatus: string;
  @Column({ name: 'to_status', type: 'varchar', length: 20, default: '' }) toStatus: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) metadata: Record<string, unknown>;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('exams')
export class Exam {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ type: 'varchar', length: 200 }) title: string;
  @Column({ type: 'text', default: '' }) description: string;
  /** The exam's own grade/subject, used to pre-filter the question picker. */
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ name: 'duration_minutes', type: 'int', default: 0 }) durationMinutes: number;
  @Column({ type: 'varchar', length: 20, default: 'graded' }) type: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) settings: Record<string, unknown>;
  @Column({ type: 'varchar', length: 20, default: 'draft' }) status: string;
  @Column({ name: 'published_snapshot', type: 'jsonb', nullable: true }) publishedSnapshot: Record<string, unknown> | null;
  @Column({ name: 'published_at', ...ts, nullable: true }) publishedAt: Date | null;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  /** Set when this exam was received from the shared exam bank. */
  @Column({ name: 'source_shared_exam_id', type: 'uuid', nullable: true }) sourceSharedExamId: string | null;
  /** The received copy this one replaced after accepting a newer bank version. */
  @Column({ name: 'supersedes_exam_id', type: 'uuid', nullable: true }) supersedesExamId: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * A teacher's exam published to the cross-workspace bank.
 *
 * `snapshot` is the immutable content (questions, answer keys, points, timing
 * and settings) captured at publication. Nothing here is read live from the
 * source exam, so editing or deleting the original never changes what the bank
 * shows, and a teacher who received a copy owns an independent set of rows.
 */
@Entity('shared_exams')
export class SharedExam {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  /** The publishing workspace's own exam; no FK, so deleting it never touches the bank. */
  @Column({ name: 'source_exam_id', type: 'uuid', nullable: true }) sourceExamId: string | null;
  @Column({ type: 'varchar', length: 200, default: '' }) title: string;
  @Column({ type: 'text', default: '' }) description: string;
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  /** «رشته» — the academic branch, when the textbook has one. */
  @Column({ type: 'varchar', length: 120, default: '' }) field: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ type: 'varchar', length: 160, default: '' }) chapter: string;
  @Column({ type: 'varchar', length: 160, default: '' }) topic: string;
  @Column({ name: 'exam_type', type: 'varchar', length: 20, default: 'graded' }) examType: string;
  @Column({ type: 'varchar', length: 20, default: '' }) difficulty: string;
  @Column({ name: 'duration_minutes', type: 'int', default: 0 }) durationMinutes: number;
  @Column({ name: 'question_count', type: 'int', default: 0 }) questionCount: number;
  /** node-pg returns numeric as a string; every consumer converts with Number(). */
  @Column({ name: 'total_score', type: 'numeric', default: 0 }) totalScore: string;
  @Column({ name: 'search_text', type: 'text', default: '' }) searchText: string;
  /** Normalized classification keys, so a filter matches Persian spelling variants. */
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) filters: Record<string, unknown>;
  /** published | withdrawn | removed */
  @Column({ type: 'varchar', length: 20, default: 'published' }) status: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) snapshot: Record<string, unknown>;
  /** Link key for the designer's future public profile; never sent to clients. */
  @Column({ name: 'designer_user_id', type: 'uuid', nullable: true }) designerUserId: string | null;
  /** The designer's display name frozen with the publication — the only designer data shared. */
  @Column({ name: 'designer_name', type: 'varchar', length: 160, default: '' }) designerName: string;
  @Column({ name: 'published_at', ...ts, nullable: true }) publishedAt: Date | null;
  /** The newest published version; the row itself always mirrors it. */
  @Column({ name: 'current_version', type: 'int', default: 1 }) currentVersion: number;
  /** Hash of the published content; equal hashes mean the same exam. */
  @Column({ name: 'content_hash', type: 'varchar', length: 64, default: '' }) contentHash: string;
  /** active | duplicate — a duplicate leaves the public bank but keeps its versions. */
  @Column({ name: 'publication_state', type: 'varchar', length: 20, default: 'active' }) publicationState: string;
  @Column({ name: 'canonical_shared_exam_id', type: 'uuid', nullable: true }) canonicalSharedExamId: string | null;
  /**
   * Administrative moderation of the public entry: '' (no decision),
   * approved, rejected, suspended or revoked. Kept apart from `status`, so a
   * decision never rewrites the exam, its versions or its recipients.
   */
  @Column({ name: 'moderation_status', type: 'varchar', length: 20, default: '' }) moderationStatus: string;
  @Column({ name: 'moderation_reason', type: 'text', default: '' }) moderationReason: string;
  @Column({ name: 'moderated_by', type: 'uuid', nullable: true }) moderatedBy: string | null;
  @Column({ name: 'moderated_at', ...ts, nullable: true }) moderatedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * One immutable published version of a bank entry.
 *
 * `snapshot` is the complete exam the receiving teacher would get — questions,
 * order, options, keys, points, timing and settings. It is written once and
 * never updated: a later version is a new row, so version 1 keeps saying
 * exactly what version 1 said.
 */
@Entity('shared_exam_versions')
@Unique('shared_exam_versions_uq', ['sharedExamId', 'version'])
export class SharedExamVersion {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'shared_exam_id', type: 'uuid' }) sharedExamId: string;
  @Column({ type: 'int' }) version: number;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) snapshot: Record<string, unknown>;
  /** Fingerprint of the content; an identical re-publish creates no version. */
  @Column({ name: 'content_hash', type: 'varchar', length: 64, default: '' }) contentHash: string;
  @Column({ type: 'varchar', length: 200, default: '' }) title: string;
  @Column({ type: 'text', default: '' }) description: string;
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 120, default: '' }) field: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ type: 'varchar', length: 160, default: '' }) chapter: string;
  @Column({ type: 'varchar', length: 160, default: '' }) topic: string;
  @Column({ name: 'exam_type', type: 'varchar', length: 20, default: 'graded' }) examType: string;
  @Column({ type: 'varchar', length: 20, default: '' }) difficulty: string;
  @Column({ name: 'duration_minutes', type: 'int', default: 0 }) durationMinutes: number;
  @Column({ name: 'question_count', type: 'int', default: 0 }) questionCount: number;
  @Column({ name: 'total_score', type: 'numeric', default: 0 }) totalScore: string;
  @Column({ type: 'varchar', length: 20, default: 'published' }) status: string;
  @Column({ name: 'published_by', type: 'uuid', nullable: true }) publishedBy: string | null;
  @Column({ name: 'published_at', ...ts }) publishedAt: Date;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/**
 * «به‌روزرسانی در انتظار بررسی» — one notice, one receiving workspace, one
 * previously received copy. The decision belongs to that workspace alone.
 */
@Entity('shared_exam_updates')
export class SharedExamUpdate {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'shared_exam_id', type: 'uuid' }) sharedExamId: string;
  @Column({ name: 'version_id', type: 'uuid' }) versionId: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'import_id', type: 'uuid', nullable: true }) importId: string | null;
  /** The copy the teacher holds today; it is never modified by an acceptance. */
  @Column({ name: 'exam_id', type: 'uuid', nullable: true }) examId: string | null;
  @Column({ name: 'from_version', type: 'int', default: 0 }) fromVersion: number;
  @Column({ name: 'to_version', type: 'int' }) toVersion: number;
  @Column({ name: 'exam_title', type: 'varchar', length: 200, default: '' }) examTitle: string;
  @Column({ name: 'designer_name', type: 'varchar', length: 160, default: '' }) designerName: string;
  /** pending | accepted | declined */
  @Column({ type: 'varchar', length: 20, default: 'pending' }) status: string;
  @Column({ name: 'decided_by', type: 'uuid', nullable: true }) decidedBy: string | null;
  @Column({ name: 'decided_at', ...ts, nullable: true }) decidedAt: Date | null;
  @Column({ name: 'successor_exam_id', type: 'uuid', nullable: true }) successorExamId: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/** Provenance of a copy received from the shared exam bank. */
@Entity('shared_exam_imports')
export class SharedExamImport {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'shared_exam_id', type: 'uuid', nullable: true }) sharedExamId: string | null;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'exam_id', type: 'uuid' }) examId: string;
  /** The exact version this copy was built from. */
  @Column({ name: 'version_id', type: 'uuid', nullable: true }) versionId: string | null;
  @Column({ name: 'version_number', type: 'int', default: 1 }) versionNumber: number;
  /** The copy this one superseded, when it came from an accepted update. */
  @Column({ name: 'previous_exam_id', type: 'uuid', nullable: true }) previousExamId: string | null;
  @Column({ name: 'imported_by', type: 'uuid', nullable: true }) importedBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('exam_questions')
@Unique('exam_questions_uq', ['examId', 'questionId'])
export class ExamQuestion {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'exam_id', type: 'uuid' }) examId: string;
  @Column({ name: 'question_id', type: 'uuid' }) questionId: string;
  @Column({ type: 'int', default: 0 }) position: number;
  // numeric without a precision or scale keeps a score stated by the source
  // document exactly as it was parsed; the former numeric(8,2) silently
  // rounded every stored value. node-pg returns numeric as a string, and every
  // consumer converts it with Number().
  @Column({ type: 'numeric', default: 1 }) points: string;
}

@Entity('exam_assignments')
export class ExamAssignment {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'exam_id', type: 'uuid' }) examId: string;
  @Column({ name: 'class_id', type: 'uuid', nullable: true }) classId: string | null;
  @Column({ name: 'student_id', type: 'uuid', nullable: true }) studentId: string | null;
  @Column({ type: 'varchar', length: 20, default: 'graded' }) type: string;
  /**
   * The assignment's own window. `due_at` (the end) predates this version and
   * stays as it was; `starts_at` is NULL on every assignment created before it,
   * which means "open immediately".
   */
  @Column({ name: 'starts_at', ...ts, nullable: true }) startsAt: Date | null;
  @Column({ name: 'due_at', ...ts, nullable: true }) dueAt: Date | null;
  /**
   * The assignment's editable duration in minutes. NULL means "use the exam's
   * own duration", the behaviour every existing assignment already had.
   */
  @Column({ name: 'duration_minutes', type: 'int', nullable: true }) durationMinutes: number | null;
  /**
   * Per-assignment overrides of the exam controls (`shuffleQuestions`,
   * `allowPreviousQuestion`). An empty object inherits the exam.
   */
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) settings: Record<string, unknown>;
  @Column({ type: 'boolean', default: true }) active: boolean;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('exam_attempts')
@Unique('attempts_assignment_student_uq', ['assignmentId', 'studentId'])
export class ExamAttempt {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'assignment_id', type: 'uuid' }) assignmentId: string;
  @Column({ name: 'exam_id', type: 'uuid' }) examId: string;
  @Column({ name: 'student_id', type: 'uuid' }) studentId: string;
  @Column({ type: 'varchar', length: 20, default: 'in_progress' }) status: string;
  @Column({ name: 'started_at', ...ts }) startedAt: Date;
  @Column({ name: 'expires_at', ...ts, nullable: true }) expiresAt: Date | null;
  @Column({ name: 'last_seen_at', ...ts }) lastSeenAt: Date;
  @Column({ name: 'submitted_at', ...ts, nullable: true }) submittedAt: Date | null;
  @Column({ type: 'jsonb' }) snapshot: Record<string, unknown>;
  /**
   * The furthest question, in the attempt's own frozen order, the student has
   * reached. The server owns it: it only ever moves forward, and while
   * `allowPreviousQuestion` is off it is what refuses a write to an earlier
   * question. NULL on an attempt started before the column existed.
   */
  @Column({ name: 'furthest_index', type: 'int', nullable: true }) furthestIndex: number | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('exam_answers')
@Unique('answers_attempt_question_uq', ['attemptId', 'questionId'])
export class ExamAnswer {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'attempt_id', type: 'uuid' }) attemptId: string;
  @Column({ name: 'question_id', type: 'uuid' }) questionId: string;
  @Column({ type: 'jsonb', nullable: true }) answer: unknown;
  @Column({ type: 'boolean', default: false }) flagged: boolean;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * One supervision event reported by a student's own browser while an exam runs
 * with proctoring on (`focus_lost`, `clipboard`). The row is written by the
 * server from the authenticated student's session; the browser only says what
 * happened, never who or when.
 */
@Entity('exam_proctoring_events')
export class ExamProctoringEvent {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'attempt_id', type: 'uuid' }) attemptId: string;
  @Column({ name: 'student_id', type: 'uuid' }) studentId: string;
  @Column({ type: 'varchar', length: 32 }) type: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) metadata: Record<string, unknown>;
  @CreateDateColumn({ name: 'occurred_at', ...ts }) occurredAt: Date;
}

@Entity('grading_records')
export class GradingRecord {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'attempt_id', type: 'uuid' }) attemptId: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'auto_score', type: 'numeric', precision: 8, scale: 2, default: 0 }) autoScore: string;
  @Column({ name: 'manual_score', type: 'numeric', precision: 8, scale: 2, nullable: true }) manualScore: string | null;
  @Column({ type: 'numeric', precision: 8, scale: 2, default: 0 }) total: string;
  @Column({ name: 'max_score', type: 'numeric', precision: 8, scale: 2, default: 0 }) maxScore: string;
  @Column({ type: 'varchar', length: 24, default: 'pending_manual' }) status: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) details: Record<string, unknown>;
  @Column({ name: 'graded_by', type: 'uuid', nullable: true }) gradedBy: string | null;
  @Column({ name: 'finalized_at', ...ts, nullable: true }) finalizedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('published_results')
export class PublishedResult {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'attempt_id', type: 'uuid' }) attemptId: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'exam_id', type: 'uuid' }) examId: string;
  @Column({ name: 'student_id', type: 'uuid' }) studentId: string;
  @Column({ name: 'released_by', type: 'uuid', nullable: true }) releasedBy: string | null;
  @Column({ name: 'released_at', ...ts }) releasedAt: Date;
  /**
   * A reopened answer sheet withdraws its published snapshot from the student
   * without deleting it: the row keeps the previous release for history, and a
   * later release refreshes the same row.
   */
  @Column({ name: 'withdrawn_at', ...ts, nullable: true }) withdrawnAt: Date | null;
  @Column({ type: 'jsonb' }) payload: Record<string, unknown>;
}

/**
 * A short-lived re-authentication confirmation for one administrator and one
 * sensitive operation scope. Only the token hash is stored; the raw token is
 * returned once to the browser and never persisted or logged.
 */
@Entity('admin_reauth_grants')
export class AdminReauthGrant {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ type: 'varchar', length: 80 }) scope: string;
  @Column({ name: 'token_hash', type: 'varchar', length: 64 }) tokenHash: string;
  @Column({ name: 'expires_at', ...ts }) expiresAt: Date;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @Column({ name: 'revoked_at', ...ts, nullable: true }) revokedAt: Date | null;
}

/**
 * A one-time teacher password-recovery token, issued by the platform admin.
 *
 * Only the SHA-256 hash of the token is stored. `used_at` marks a spent token
 * and `revoked_at` retires one superseded by a newer issue, so a token can
 * never be replayed and a leaked database row cannot reset a password.
 */
@Entity('teacher_recovery_tokens')
export class TeacherRecoveryToken {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ type: 'varchar', length: 40 }) purpose: string;
  @Column({ name: 'token_hash', type: 'varchar', length: 64 }) tokenHash: string;
  @Column({ name: 'expires_at', ...ts }) expiresAt: Date;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @Column({ name: 'used_at', ...ts, nullable: true }) usedAt: Date | null;
  @Column({ name: 'revoked_at', ...ts, nullable: true }) revokedAt: Date | null;
}

/**
 * One authentication event: a sign-in attempt, a sign-out, an expired session
 * or a session revoked by a security operation.
 *
 * Kept apart from `AuditEvent`: audit rows describe administrative actions and
 * are permanent, while these rows are pruned after a bounded retention window.
 * No secret has a column here — the writing service stores only the event type,
 * its outcome, an internal reason code, the request address/agent and a small
 * metadata object of primitive values.
 */
@Entity('auth_events')
export class AuthEvent {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'user_id', type: 'uuid', nullable: true }) userId: string | null;
  @Column({ name: 'student_id', type: 'uuid', nullable: true }) studentId: string | null;
  @Column({ name: 'event_type', type: 'varchar', length: 40 }) eventType: string;
  @Column({ type: 'varchar', length: 16, default: 'success' }) outcome: string;
  /** Internal code only (`invalid_credentials`, `refresh_expired`, …). */
  @Column({ type: 'varchar', length: 60, default: '' }) reason: string;
  @Column({ type: 'varchar', length: 64, default: '' }) ip: string;
  @Column({ name: 'user_agent', type: 'varchar', length: 400, default: '' }) userAgent: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) metadata: Record<string, unknown>;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('audit_events')
export class AuditEvent {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid', nullable: true }) workspaceId: string | null;
  @Column({ name: 'actor_user_id', type: 'uuid', nullable: true }) actorUserId: string | null;
  @Column({ name: 'actor_student_id', type: 'uuid', nullable: true }) actorStudentId: string | null;
  @Column({ type: 'varchar', length: 80 }) action: string;
  @Column({ type: 'varchar', length: 60, default: '' }) entity: string;
  @Column({ name: 'entity_id', type: 'varchar', length: 64, default: '' }) entityId: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) metadata: Record<string, unknown>;
  @Column({ type: 'varchar', length: 64, default: '' }) ip: string;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/**
 * Educational game bank entry. Separate from the exam tables: a game is a
 * reusable definition a teacher owns, private by default and optionally shared.
 */
@Entity('games')
export class Game {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'owner_user_id', type: 'uuid', nullable: true }) ownerUserId: string | null;
  @Column({ type: 'varchar', length: 200 }) title: string;
  @Column({ type: 'text', default: '' }) description: string;
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ type: 'varchar', length: 160, default: '' }) chapter: string;
  @Column({ type: 'varchar', length: 160, default: '' }) topic: string;
  @Column({ name: 'game_type', type: 'varchar', length: 30 }) gameType: string;
  @Column({ type: 'varchar', length: 20, default: 'متوسط' }) difficulty: string;
  @Column({ type: 'text', default: '' }) instructions: string;
  @Column({ name: 'estimated_minutes', type: 'int', default: 0 }) estimatedMinutes: number;
  @Column({ name: 'cover_image', type: 'text', default: '' }) coverImage: string;
  @Column({ type: 'varchar', length: 20, default: 'private' }) visibility: string;
  @Column({ type: 'varchar', length: 20, default: 'draft' }) status: string;
  @Column({ type: 'jsonb', default: () => "'{\"stages\":[]}'::jsonb" }) content: Record<string, unknown>;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) settings: Record<string, unknown>;
  /** 'native' (five Xdars builders) or 'html5' (an uploaded package). */
  @Column({ type: 'varchar', length: 20, default: 'native' }) format: string;
  /** How a result is trusted: server_verified | self_reported | none. */
  @Column({ name: 'result_mode', type: 'varchar', length: 20, default: 'server_verified' }) resultMode: string;
  @Column({ name: 'package_id', type: 'uuid', nullable: true }) packageId: string | null;
  @Column({ type: 'int', default: 1 }) version: number;
  @Column({ name: 'published_version', type: 'int', nullable: true }) publishedVersion: number | null;
  @Column({ name: 'published_at', ...ts, nullable: true }) publishedAt: Date | null;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  /** Hash of the game's own content (not its title); equal hashes mean the same game. */
  @Column({ name: 'content_hash', type: 'varchar', length: 64, default: '' }) contentHash: string;
  /** active | duplicate — a duplicate leaves the public bank and keeps its history. */
  @Column({ name: 'publication_state', type: 'varchar', length: 20, default: 'active' }) publicationState: string;
  @Column({ name: 'canonical_game_id', type: 'uuid', nullable: true }) canonicalGameId: string | null;
  /** Provenance of a copy received from the bank; null on an original game. */
  @Column({ name: 'origin_game_id', type: 'uuid', nullable: true }) originGameId: string | null;
  @Column({ name: 'origin_designer_name', type: 'varchar', length: 160, default: '' }) originDesignerName: string;
  @Column({ name: 'origin_version', type: 'int', default: 0 }) originVersion: number;
  /** The received copy this one replaced after accepting a newer bank version. */
  @Column({ name: 'supersedes_game_id', type: 'uuid', nullable: true }) supersedesGameId: string | null;
  @Column({ name: 'shared_at', ...ts, nullable: true }) sharedAt: Date | null;
  /** '' | approved | rejected | suspended | revoked — never rewrites the game itself. */
  @Column({ name: 'moderation_status', type: 'varchar', length: 20, default: '' }) moderationStatus: string;
  @Column({ name: 'moderation_reason', type: 'text', default: '' }) moderationReason: string;
  @Column({ name: 'moderated_by', type: 'uuid', nullable: true }) moderatedBy: string | null;
  @Column({ name: 'moderated_at', ...ts, nullable: true }) moderatedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/** A published game handed to classes/students, with its own frozen snapshot. */
@Entity('game_assignments')
export class GameAssignment {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'game_id', type: 'uuid' }) gameId: string;
  @Column({ name: 'game_version', type: 'int', default: 1 }) gameVersion: number;
  @Column({ type: 'varchar', length: 200, default: '' }) title: string;
  @Column({ type: 'jsonb' }) snapshot: Record<string, unknown>;
  @Column({ name: 'class_ids', type: 'jsonb', default: () => "'[]'::jsonb" }) classIds: string[];
  @Column({ name: 'student_ids', type: 'jsonb', default: () => "'[]'::jsonb" }) studentIds: string[];
  @Column({ name: 'start_at', ...ts, nullable: true }) startAt: Date | null;
  @Column({ name: 'end_at', ...ts, nullable: true }) endAt: Date | null;
  @Column({ name: 'max_attempts', type: 'int', default: 1 }) maxAttempts: number;
  @Column({ name: 'allow_replay', type: 'boolean', default: false }) allowReplay: boolean;
  @Column({ name: 'time_limit_seconds', type: 'int', nullable: true }) timeLimitSeconds: number | null;
  @Column({ type: 'text', default: '' }) instructions: string;
  @Column({ type: 'varchar', length: 20, default: 'active' }) status: string;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/** One student's play of an assignment, including the server-graded result. */
@Entity('game_attempts')
export class GameAttempt {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'assignment_id', type: 'uuid' }) assignmentId: string;
  @Column({ name: 'game_id', type: 'uuid' }) gameId: string;
  @Column({ name: 'student_id', type: 'uuid' }) studentId: string;
  @Column({ name: 'class_id', type: 'uuid', nullable: true }) classId: string | null;
  @Column({ name: 'attempt_number', type: 'int', default: 1 }) attemptNumber: number;
  @Column({ type: 'varchar', length: 20, default: 'in_progress' }) status: string;
  @Column({ name: 'started_at', ...ts }) startedAt: Date;
  @Column({ name: 'completed_at', ...ts, nullable: true }) completedAt: Date | null;
  @Column({ name: 'last_seen_at', ...ts }) lastSeenAt: Date;
  @Column({ name: 'expires_at', ...ts, nullable: true }) expiresAt: Date | null;
  @Column({ type: 'numeric', precision: 8, scale: 2, nullable: true }) score: string | null;
  @Column({ name: 'max_score', type: 'numeric', precision: 8, scale: 2, nullable: true }) maxScore: string | null;
  @Column({ name: 'correct_count', type: 'int', nullable: true }) correctCount: number | null;
  @Column({ name: 'incorrect_count', type: 'int', nullable: true }) incorrectCount: number | null;
  @Column({ name: 'unanswered_count', type: 'int', nullable: true }) unansweredCount: number | null;
  @Column({ name: 'duration_seconds', type: 'int', nullable: true }) durationSeconds: number | null;
  @Column({ type: 'jsonb' }) snapshot: Record<string, unknown>;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) answers: Record<string, unknown>;
  @Column({ type: 'jsonb', nullable: true }) result: Record<string, unknown> | null;
  @Column({ name: 'finalize_token', type: 'varchar', length: 80, nullable: true }) finalizeToken: string | null;
  /** Bridge nonce and content capability token of an uploaded HTML5 game. */
  @Column({ name: 'bridge_nonce', type: 'varchar', length: 80, nullable: true }) bridgeNonce: string | null;
  @Column({ name: 'content_token', type: 'varchar', length: 80, nullable: true }) contentToken: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * One uploaded HTML5 game package (a ZIP or a single HTML file). The files
 * themselves live in `game_package_files`; the validation report is stored so
 * the teacher can revisit it without re-uploading.
 */
@Entity('game_packages')
export class GamePackage {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'owner_user_id', type: 'uuid', nullable: true }) ownerUserId: string | null;
  @Column({ name: 'game_id', type: 'uuid', nullable: true }) gameId: string | null;
  @Column({ type: 'int', default: 1 }) version: number;
  @Column({ name: 'original_name', type: 'varchar', length: 255, default: '' }) originalName: string;
  @Column({ type: 'varchar', length: 10, default: 'zip' }) kind: string;
  @Column({ name: 'entry_path', type: 'varchar', length: 300, default: 'index.html' }) entryPath: string;
  @Column({ name: 'size_bytes', type: 'bigint', default: 0 }) sizeBytes: string;
  @Column({ name: 'file_count', type: 'int', default: 0 }) fileCount: number;
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" }) manifest: Array<Record<string, unknown>>;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) validation: Record<string, unknown>;
  @Column({ type: 'varchar', length: 20, default: 'validated' }) status: string;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('game_package_files')
@Unique('game_package_files_package_path_uq', ['packageId', 'path'])
export class GamePackageFile {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'package_id', type: 'uuid' }) packageId: string;
  @Column({ type: 'varchar', length: 400 }) path: string;
  @Column({ name: 'content_type', type: 'varchar', length: 120, default: 'application/octet-stream' }) contentType: string;
  @Column({ name: 'size_bytes', type: 'bigint', default: 0 }) sizeBytes: string;
  @Column({ type: 'bytea' }) content: Buffer;
}

/**
 * Short-lived capability token for serving package files inside the sandboxed
 * iframe. The iframe has an opaque origin, so it cannot rely on session cookies;
 * the token is created only for an authorized teacher preview or a student's own
 * attempt and expires quickly.
 */
@Entity('game_content_tokens')
@Index('game_content_tokens_token_uq', ['token'], { unique: true })
export class GameContentToken {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 80 }) token: string;
  @Column({ name: 'package_id', type: 'uuid' }) packageId: string;
  @Column({ name: 'user_id', type: 'uuid', nullable: true }) userId: string | null;
  @Column({ name: 'student_id', type: 'uuid', nullable: true }) studentId: string | null;
  @Column({ name: 'attempt_id', type: 'uuid', nullable: true }) attemptId: string | null;
  @Column({ name: 'expires_at', ...ts }) expiresAt: Date;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

// ------------------------------------------------------- shared game bank
//
// The game bank freezes one immutable row per published version, exactly like
// the exam bank. A teacher who receives a copy owns an independent game row;
// the version row keeps saying what the copy originally came from, so a later
// publish by the designer can never change a received copy or its history.

@Entity('game_versions')
@Unique('game_versions_uq', ['gameId', 'version'])
export class GameVersion {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'game_id', type: 'uuid' }) gameId: string;
  @Column({ type: 'int' }) version: number;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) snapshot: Record<string, unknown>;
  @Column({ name: 'content_hash', type: 'varchar', length: 64, default: '' }) contentHash: string;
  @Column({ type: 'varchar', length: 200, default: '' }) title: string;
  @Column({ type: 'text', default: '' }) description: string;
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ type: 'varchar', length: 160, default: '' }) chapter: string;
  @Column({ type: 'varchar', length: 160, default: '' }) topic: string;
  @Column({ name: 'game_type', type: 'varchar', length: 30, default: '' }) gameType: string;
  @Column({ type: 'varchar', length: 20, default: 'native' }) format: string;
  @Column({ name: 'result_mode', type: 'varchar', length: 20, default: 'server_verified' }) resultMode: string;
  @Column({ type: 'varchar', length: 20, default: '' }) difficulty: string;
  @Column({ name: 'designer_name', type: 'varchar', length: 160, default: '' }) designerName: string;
  @Column({ type: 'varchar', length: 20, default: 'published' }) status: string;
  @Column({ name: 'published_by', type: 'uuid', nullable: true }) publishedBy: string | null;
  @Column({ name: 'published_at', ...ts, default: () => 'now()' }) publishedAt: Date;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/** The receipt of one received copy: which version, by whom, into which workspace. */
@Entity('game_imports')
export class GameImport {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'game_id', type: 'uuid' }) gameId: string;
  @Column({ name: 'version_id', type: 'uuid' }) versionId: string;
  @Column({ name: 'version_number', type: 'int', default: 1 }) versionNumber: number;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'copy_game_id', type: 'uuid' }) copyGameId: string;
  @Column({ name: 'previous_game_id', type: 'uuid', nullable: true }) previousGameId: string | null;
  @Column({ name: 'designer_name', type: 'varchar', length: 160, default: '' }) designerName: string;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/** A newer bank version waiting for the receiving teacher's own decision. */
@Entity('game_updates')
@Unique('game_updates_version_copy_uq', ['versionId', 'copyGameId'])
export class GameUpdate {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'game_id', type: 'uuid' }) gameId: string;
  @Column({ name: 'version_id', type: 'uuid' }) versionId: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'copy_game_id', type: 'uuid' }) copyGameId: string;
  @Column({ name: 'from_version', type: 'int', default: 0 }) fromVersion: number;
  @Column({ name: 'to_version', type: 'int' }) toVersion: number;
  @Column({ name: 'game_title', type: 'varchar', length: 200, default: '' }) gameTitle: string;
  @Column({ name: 'designer_name', type: 'varchar', length: 160, default: '' }) designerName: string;
  /** pending | accepted | declined */
  @Column({ type: 'varchar', length: 20, default: 'pending' }) status: string;
  @Column({ name: 'decided_by', type: 'uuid', nullable: true }) decidedBy: string | null;
  @Column({ name: 'decided_at', ...ts, nullable: true }) decidedAt: Date | null;
  @Column({ name: 'successor_game_id', type: 'uuid', nullable: true }) successorGameId: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/**
 * One auditable duplicate finding for any content kind.
 *
 * Nothing is deleted or merged: `canonical_id` is the original kept public,
 * `duplicate_id` is the newer row that was withdrawn (`auto_withdrawn`) or is
 * only reported for review (`reported`). The row names the metric, the score
 * and the moment, so the decision can be audited later.
 */
@Entity('content_duplicates')
@Unique('content_duplicates_pair_uq', ['kind', 'canonicalId', 'duplicateId', 'matchType'])
export class ContentDuplicate {
  @PrimaryGeneratedColumn('uuid') id: string;
  /** question | exam | game */
  @Column({ type: 'varchar', length: 20 }) kind: string;
  @Column({ name: 'canonical_id', type: 'uuid' }) canonicalId: string;
  @Column({ name: 'duplicate_id', type: 'uuid' }) duplicateId: string;
  /** exact | similar */
  @Column({ name: 'match_type', type: 'varchar', length: 20 }) matchType: string;
  @Column({ type: 'varchar', length: 40, default: '' }) metric: string;
  @Column({ type: 'numeric', default: 0 }) score: string;
  /** auto_withdrawn | reported | dismissed */
  @Column({ type: 'varchar', length: 20, default: 'reported' }) status: string;
  @Column({ name: 'canonical_title', type: 'varchar', length: 200, default: '' }) canonicalTitle: string;
  @Column({ name: 'duplicate_title', type: 'varchar', length: 200, default: '' }) duplicateTitle: string;
  @Column({ name: 'canonical_owner_user_id', type: 'uuid', nullable: true }) canonicalOwnerUserId: string | null;
  @Column({ name: 'duplicate_owner_user_id', type: 'uuid', nullable: true }) duplicateOwnerUserId: string | null;
  @Column({ name: 'workspace_id', type: 'uuid', nullable: true }) workspaceId: string | null;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) details: Record<string, unknown>;
  @Column({ name: 'detected_by', type: 'uuid', nullable: true }) detectedBy: string | null;
  @CreateDateColumn({ name: 'detected_at', ...ts }) detectedAt: Date;
}

// ----------------------------------------------------------------- AI usage
//
// Provider-independent usage accounting for the central AI gateway. Records
// never contain prompts, provider responses or credentials: only identity,
// routing metadata, outcome and optional token counts, so they stay safe for
// reporting and quota adjustments.

@Entity('ai_usage_events')
export class AiUsageEvent {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ name: 'workspace_id', type: 'uuid', nullable: true }) workspaceId: string | null;
  @Column({ type: 'varchar', length: 60 }) feature: string;
  @Column({ type: 'varchar', length: 60 }) provider: string;
  @Column({ type: 'varchar', length: 120, default: '' }) model: string;
  /** succeeded | failed | rejected */
  @Column({ type: 'varchar', length: 20 }) status: string;
  @Column({ name: 'error_code', type: 'varchar', length: 60, nullable: true }) errorCode: string | null;
  @Column({ name: 'prompt_tokens', type: 'int', nullable: true }) promptTokens: number | null;
  @Column({ name: 'completion_tokens', type: 'int', nullable: true }) completionTokens: number | null;
  @Column({ name: 'total_tokens', type: 'int', nullable: true }) totalTokens: number | null;
  @Column({ name: 'latency_ms', type: 'int', default: 0 }) latencyMs: number;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) metadata: Record<string, unknown>;
  /** Set once when the reserved request was refunded; the refund idempotency gate. */
  @Column({ name: 'refunded_at', type: 'timestamptz', nullable: true }) refundedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/**
 * Atomic per-teacher request counter, one row per teacher per UTC day. Quota is
 * reserved with a single conditional upsert so concurrent requests cannot both
 * pass the same remaining slot.
 */
@Entity('ai_usage_counters')
export class AiUsageCounter {
  @PrimaryColumn({ name: 'user_id', type: 'uuid' }) userId: string;
  @PrimaryColumn({ type: 'varchar', length: 10 }) period: string;
  @Column({ type: 'int', default: 0 }) used: number;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/** Optional per-teacher override of the environment's daily request limit. */
@Entity('ai_teacher_limits')
export class AiTeacherLimit {
  @PrimaryColumn({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ name: 'daily_limit', type: 'int' }) dailyLimit: number;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * One controlled administrator quota change.
 *
 * `delta` is applied to the teacher's `used` counter for `period` (a negative
 * value gives quota back). A refund references the failed usage event it
 * reverses; the database's partial unique index makes a second refund of the
 * same event impossible.
 */
@Entity('ai_quota_adjustments')
@Index('ai_quota_adjustments_user_idx', ['userId', 'createdAt'])
export class AiQuotaAdjustment {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ type: 'varchar', length: 10 }) period: string;
  @Column({ type: 'int' }) delta: number;
  /** adjustment | refund */
  @Column({ type: 'varchar', length: 20 }) kind: string;
  @Column({ type: 'text' }) reason: string;
  /** The usage event id a refund reverses; null for a manual adjustment. */
  @Column({ type: 'varchar', length: 64, nullable: true }) reference: string | null;
  @Column({ name: 'actor_user_id', type: 'uuid', nullable: true }) actorUserId: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/** One platform-wide setting. A missing row means the code default applies. */
@Entity('platform_settings')
export class PlatformSetting {
  @PrimaryColumn({ type: 'varchar', length: 80 }) key: string;
  @Column({ type: 'jsonb' }) value: unknown;
  @Column({ name: 'updated_by', type: 'uuid', nullable: true }) updatedBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/** One explicit feature-flag override. A missing row means the code default. */
@Entity('feature_flags')
export class FeatureFlag {
  @PrimaryColumn({ type: 'varchar', length: 80 }) key: string;
  @Column({ type: 'boolean' }) enabled: boolean;
  @Column({ name: 'updated_by', type: 'uuid', nullable: true }) updatedBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

// ------------------------------------------------------- support & notifications
//
// Phase I-1. A support ticket is owned by the teacher who created it and by the
// workspace it was raised in; the API filters every teacher read by
// `created_by`, so one teacher can never reach another teacher's ticket. The
// conversation, the validated image attachments and the append-only timeline
// are separate tables so a message can be internal without hiding the ticket's
// public history.

/** open | in_progress | waiting_teacher | resolved | closed */
@Entity('support_tickets')
export class SupportTicket {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'created_by', type: 'uuid' }) createdBy: string;
  @Column({ type: 'varchar', length: 40 }) category: string;
  @Column({ type: 'varchar', length: 200 }) subject: string;
  @Column({ type: 'varchar', length: 20, default: 'normal' }) priority: string;
  @Column({ type: 'varchar', length: 30, default: 'open' }) status: string;
  @Column({ name: 'assigned_to', type: 'uuid', nullable: true }) assignedTo: string | null;
  @Column({ name: 'assigned_at', ...ts, nullable: true }) assignedAt: Date | null;
  @Column({ name: 'last_message_at', ...ts }) lastMessageAt: Date;
  @Column({ name: 'last_activity_at', ...ts }) lastActivityAt: Date;
  @Column({ name: 'teacher_unread', type: 'boolean', default: false }) teacherUnread: boolean;
  @Column({ name: 'closed_at', ...ts, nullable: true }) closedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/** teacher | admin */
@Entity('support_messages')
export class SupportMessage {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'ticket_id', type: 'uuid' }) ticketId: string;
  @Column({ name: 'author_user_id', type: 'uuid', nullable: true }) authorUserId: string | null;
  @Column({ name: 'author_role', type: 'varchar', length: 20 }) authorRole: string;
  @Column({ type: 'text' }) body: string;
  @Column({ type: 'boolean', default: false }) internal: boolean;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('support_attachments')
export class SupportAttachment {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'ticket_id', type: 'uuid' }) ticketId: string;
  @Column({ name: 'message_id', type: 'uuid' }) messageId: string;
  @Column({ name: 'uploaded_by', type: 'uuid', nullable: true }) uploadedBy: string | null;
  @Column({ type: 'varchar', length: 200, default: '' }) filename: string;
  @Column({ type: 'varchar', length: 60 }) mime: string;
  @Column({ name: 'size_bytes', type: 'int' }) sizeBytes: number;
  @Column({ type: 'bytea' }) data: Buffer;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/** public | internal */
@Entity('support_events')
export class SupportEvent {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'ticket_id', type: 'uuid' }) ticketId: string;
  @Column({ type: 'varchar', length: 40 }) action: string;
  @Column({ name: 'actor_user_id', type: 'uuid', nullable: true }) actorUserId: string | null;
  @Column({ type: 'text', default: '' }) reason: string;
  @Column({ name: 'from_status', type: 'varchar', length: 30, default: '' }) fromStatus: string;
  @Column({ name: 'to_status', type: 'varchar', length: 30, default: '' }) toStatus: string;
  @Column({ type: 'varchar', length: 20, default: 'public' }) visibility: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) metadata: Record<string, unknown>;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/** support_reply | support_status | account_security | announcement */
@Entity('notifications')
export class Notification {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ type: 'varchar', length: 40 }) kind: string;
  @Column({ type: 'varchar', length: 200 }) title: string;
  @Column({ type: 'text', default: '' }) body: string;
  @Column({ type: 'varchar', length: 300, default: '' }) link: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) metadata: Record<string, unknown>;
  @Column({ name: 'dedupe_key', type: 'varchar', length: 200, nullable: true }) dedupeKey: string | null;
  @Column({ name: 'read_at', ...ts, nullable: true }) readAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/** teachers | admins */
@Entity('announcements')
export class Announcement {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 200 }) title: string;
  @Column({ type: 'text' }) body: string;
  @Column({ type: 'varchar', length: 20, default: 'teachers' }) audience: string;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  @Column({ name: 'recipient_count', type: 'int', default: 0 }) recipientCount: number;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/**
 * One operational health incident (a component was degraded or unavailable).
 *
 * Deliberately separate from `audit_events`: an incident is mutable — it is
 * resolved when the component recovers and its occurrence counter grows —
 * while the security audit trail is append-only. The database allows one open
 * incident per component (partial unique index), so repeated probes of the same
 * failure update that row instead of writing one incident per check.
 */
@Entity('health_incidents')
export class HealthIncident {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 40 }) component: string;
  /** degraded | unavailable */
  @Column({ type: 'varchar', length: 20 }) severity: string;
  @Column({ type: 'varchar', length: 120, default: '' }) signature: string;
  @Column({ type: 'text', default: '' }) detail: string;
  @Column({ type: 'int', default: 1 }) occurrences: number;
  @Column({ name: 'started_at', ...ts }) startedAt: Date;
  @Column({ name: 'last_seen_at', ...ts }) lastSeenAt: Date;
  @Column({ name: 'resolved_at', ...ts, nullable: true }) resolvedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

// ------------------------------------------------------- backup & restore
//
// Phase I-3. The encrypted archive is a file on disk; these rows are the
// control plane: lifecycle, manifest, checksums and the restore pipeline. They
// are deliberately outside the backup's own data scope, so restoring the
// application never rewrites the backup history it is restoring from.

/** full | safety */
@Entity('backup_records')
export class BackupRecord {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 20, default: 'full' }) kind: string;
  /** manual | scheduled | pre_restore */
  @Column({ type: 'varchar', length: 20, default: 'manual' }) trigger: string;
  /** queued | running | completed | failed | verifying | corrupted */
  @Column({ type: 'varchar', length: 20, default: 'queued' }) status: string;
  @Column({ type: 'varchar', length: 40, default: 'queued' }) stage: string;
  @Column({ type: 'int', default: 0 }) progress: number;
  @Column({ name: 'file_name', type: 'varchar', length: 120, default: '' }) fileName: string;
  @Column({ name: 'file_size', type: 'bigint', default: 0 }) fileSize: string;
  @Column({ name: 'file_checksum', type: 'varchar', length: 64, default: '' }) fileChecksum: string;
  @Column({ name: 'plaintext_checksum', type: 'varchar', length: 64, default: '' }) plaintextChecksum: string;
  // TypeORM migration timestamps exceed int4, so the schema version is bigint.
  @Column({
    name: 'schema_version',
    type: 'bigint',
    default: 0,
    transformer: { to: (value: number) => value, from: (value: string) => Number(value) }
  })
  schemaVersion: number;
  @Column({ name: 'app_version', type: 'varchar', length: 40, default: '' }) appVersion: string;
  @Column({ type: 'varchar', length: 40, default: 'postgresql' }) engine: string;
  @Column({ name: 'engine_version', type: 'varchar', length: 40, default: '' }) engineVersion: string;
  @Column({ type: 'varchar', length: 40, default: 'xdars-backup' }) format: string;
  @Column({ name: 'format_version', type: 'int', default: 1 }) formatVersion: number;
  @Column({ type: 'varchar', length: 40, default: 'aes-256-gcm' }) encryption: string;
  @Column({ name: 'key_id', type: 'varchar', length: 32, default: '' }) keyId: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) manifest: Record<string, unknown>;
  @Column({ name: 'table_counts', type: 'jsonb', default: () => "'{}'::jsonb" }) tableCounts: Record<string, number>;
  @Column({ name: 'error_code', type: 'varchar', length: 60, default: '' }) errorCode: string;
  @Column({ name: 'error_message', type: 'text', default: '' }) errorMessage: string;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @Column({ name: 'started_at', ...ts, nullable: true }) startedAt: Date | null;
  @Column({ name: 'completed_at', ...ts, nullable: true }) completedAt: Date | null;
  @Column({ name: 'verified_at', ...ts, nullable: true }) verifiedAt: Date | null;
  /** Set by a verification request; the runner consumes it and clears it. */
  @Column({ name: 'verify_requested_at', ...ts, nullable: true }) verifyRequestedAt: Date | null;
  @Column({ name: 'heartbeat_at', ...ts, nullable: true }) heartbeatAt: Date | null;
  @Column({ name: 'expires_at', ...ts, nullable: true }) expiresAt: Date | null;
  @Column({ name: 'deleted_at', ...ts, nullable: true }) deletedAt: Date | null;
  @Column({ name: 'download_count', type: 'int', default: 0 }) downloadCount: number;
}

/** queued | running | validating | completed | failed | rolled_back */
@Entity('backup_restore_jobs')
export class BackupRestoreJob {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'backup_id', type: 'uuid' }) backupId: string;
  @Column({ name: 'safety_backup_id', type: 'uuid', nullable: true }) safetyBackupId: string | null;
  @Column({ type: 'varchar', length: 20, default: 'queued' }) status: string;
  @Column({ type: 'varchar', length: 40, default: 'queued' }) stage: string;
  @Column({ type: 'int', default: 0 }) progress: number;
  @Column({ type: 'text', default: '' }) reason: string;
  @Column({ name: 'actor_user_id', type: 'uuid', nullable: true }) actorUserId: string | null;
  /** The initiating admin's own session, preserved through the cutover. */
  @Column({ name: 'actor_session_id', type: 'uuid', nullable: true }) actorSessionId: string | null;
  @Column({ name: 'target_environment', type: 'varchar', length: 40, default: '' }) targetEnvironment: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) validation: Record<string, unknown>;
  @Column({ name: 'error_code', type: 'varchar', length: 60, default: '' }) errorCode: string;
  @Column({ name: 'error_message', type: 'text', default: '' }) errorMessage: string;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @Column({ name: 'started_at', ...ts, nullable: true }) startedAt: Date | null;
  @Column({ name: 'completed_at', ...ts, nullable: true }) completedAt: Date | null;
  @Column({ name: 'heartbeat_at', ...ts, nullable: true }) heartbeatAt: Date | null;
  /** Set inside the cutover transaction; its presence proves the commit happened. */
  @Column({ name: 'cutover_committed_at', ...ts, nullable: true }) cutoverCommittedAt: Date | null;
}

@Entity('backup_download_tokens')
export class BackupDownloadToken {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'backup_id', type: 'uuid' }) backupId: string;
  @Column({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ name: 'token_hash', type: 'varchar', length: 64 }) tokenHash: string;
  @Column({ name: 'expires_at', ...ts }) expiresAt: Date;
  @Column({ name: 'used_at', ...ts, nullable: true }) usedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('backup_settings')
export class BackupSetting {
  @PrimaryColumn({ type: 'varchar', length: 20, default: 'default' }) id: string;
  @Column({ name: 'retention_days', type: 'int', default: 14 }) retentionDays: number;
  @Column({ name: 'keep_minimum', type: 'int', default: 3 }) keepMinimum: number;
  @Column({ name: 'schedule_enabled', type: 'boolean', default: false }) scheduleEnabled: boolean;
  @Column({ name: 'schedule_interval_hours', type: 'int', default: 24 }) scheduleIntervalHours: number;
  @Column({ name: 'last_scheduled_at', ...ts, nullable: true }) lastScheduledAt: Date | null;
  @Column({ name: 'updated_by', type: 'uuid', nullable: true }) updatedBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * One teacher's review of one CMQ package, in Server Mode.
 *
 * A review session exists only so an approval can be bound to the session it
 * was given in: an approval from one session can never authorize an import
 * through another. It is created by the server, belongs to exactly one
 * workspace and teacher, and expires; nothing here is trusted from a client.
 */
@Entity('cmq_import_reviews')
// The indexes migration 1700000004300 and 1700000004400 create, declared here so
// the entity metadata and the migrated schema describe the same table.
@Index('cmq_import_reviews_owner_idx', ['workspaceId', 'teacherId'])
@Index('cmq_import_reviews_expiry_idx', ['expiresAt'])
@Index('cmq_import_reviews_source_document_idx', ['sourceDocumentId'], { where: 'source_document_id IS NOT NULL' })
export class CmqImportReview {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'teacher_id', type: 'uuid' }) teacherId: string;
  /** The package file the review started from, for the audit trail only. */
  @Column({ name: 'source_file', type: 'varchar', length: 180, default: '' }) sourceFile: string;
  /**
   * The document the teacher uploaded that this review's questions are
   * grounded in. Chosen when the review is opened and never taken from a later
   * request, so every approval and the import are checked against the same
   * file — the one whose text the server extracted itself.
   */
  @Column({ name: 'source_document_id', type: 'uuid', nullable: true }) sourceDocumentId: string | null;
  /**
   * The SHA-256 the package claims for its own source, when it states one.
   * Only ever compared with the uploaded document's hash: a mismatch means the
   * package was built from a different file, so nothing in it can be verified
   * against the one the teacher uploaded.
   */
  @Column({ name: 'source_claimed_hash', type: 'varchar', length: 64, nullable: true }) sourceClaimedHash: string | null;
  /** Server-enforced grading policy selected when this review session was opened. */
  @Column({ name: 'auto_grade_only', type: 'boolean', default: false }) autoGradeOnly: boolean;
  /** open | imported — a closed review can not approve anything more. */
  @Column({ type: 'varchar', length: 20, default: 'open' }) status: string;
  @Column({ name: 'imported_count', type: 'int', default: 0 }) importedCount: number;
  @Column({ name: 'expires_at', ...ts }) expiresAt: Date;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * One explicit teacher approval of one reviewed question.
 *
 * `content_hash` is computed by the server from the validated draft, so the
 * approval is bound to the exact reviewed content: an edit after approval makes
 * the hash at import time differ and the approval stops authorizing anything.
 * The row is removed once the question is imported — an approval that never
 * led to an import leaves nothing permanent behind.
 */
@Entity('cmq_import_approvals')
@Unique('cmq_import_approvals_review_draft_uq', ['reviewId', 'draftKey'])
@Index('cmq_import_approvals_owner_idx', ['workspaceId', 'teacherId', 'reviewId'])
export class CmqImportApproval {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'review_id', type: 'uuid' }) reviewId: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'teacher_id', type: 'uuid' }) teacherId: string;
  @Column({ name: 'draft_key', type: 'varchar', length: 64 }) draftKey: string;
  @Column({ name: 'content_hash', type: 'varchar', length: 64 }) contentHash: string;
  @Column({ type: 'int', default: 0 }) position: number;
  @Column({ name: 'approved_at', ...ts }) approvedAt: Date;
  @Column({ name: 'consumed_at', ...ts, nullable: true }) consumedAt: Date | null;
}

/**
 * One authenticated teacher's explicit confirmation that a reviewed CMQ draft's
 * *answer key* is correct.
 *
 * It is deliberately not the same record as `CmqImportApprovals`: approving a
 * question's content says nothing about its answer, and confirming the answer
 * says nothing about the rest of the question. The automatic mode needs both —
 * the content approval to import, and this record before a key the teacher
 * rewrote may count as a traceable `teacher_confirmed` origin.
 *
 * The fingerprints bind it to what was confirmed: `answer_fingerprint` covers
 * the normalized answer and `content_hash` the whole reviewed content, so a
 * later edit to either invalidates it instead of inheriting it. `signature` is
 * the server's HMAC over every field and the session it was issued for, so a
 * row that is not exactly what this server issued proves nothing. The row is
 * removed with the review session's approvals once the draft is imported.
 */
@Entity('cmq_answer_confirmations')
@Unique('cmq_answer_confirmations_review_draft_uq', ['reviewId', 'draftKey'])
@Index('cmq_answer_confirmations_owner_idx', ['workspaceId', 'teacherId', 'reviewId'])
export class CmqAnswerConfirmation {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'review_id', type: 'uuid' }) reviewId: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'teacher_id', type: 'uuid' }) teacherId: string;
  @Column({ name: 'draft_key', type: 'varchar', length: 64 }) draftKey: string;
  @Column({ name: 'answer_fingerprint', type: 'varchar', length: 64 }) answerFingerprint: string;
  @Column({ name: 'content_hash', type: 'varchar', length: 64 }) contentHash: string;
  @Column({ name: 'confirmed_at', ...ts }) confirmedAt: Date;
  @Column({ type: 'varchar', length: 64 }) signature: string;
}

/**
 * One uploaded source document, as the server itself read it.
 *
 * CMQ grounds every imported question in a document the *teacher* uploaded, not
 * in the page text a package carries about itself: a package and its questions
 * travel in the same ZIP, so a fabricated question can bring fabricated
 * «evidence» along. `file_hash` is the SHA-256 of the exact bytes received, and
 * `pages` is the text this server extracted from them — the only evidence a
 * question can be verified against.
 *
 * The row is unique per workspace and hash, so re-uploading the same file reuses
 * one record instead of creating a second identity for the same document.
 */
@Entity('cmq_source_documents')
@Unique('cmq_source_documents_workspace_hash_uq', ['workspaceId', 'fileHash'])
@Index('cmq_source_documents_owner_idx', ['workspaceId', 'createdAt'])
export class CmqSourceDocument {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'uploaded_by', type: 'uuid' }) uploadedBy: string;
  @Column({ name: 'file_name', type: 'varchar', length: 200, default: '' }) fileName: string;
  /** SHA-256 of the uploaded bytes: the identity every evidence row names. */
  @Column({ name: 'file_hash', type: 'varchar', length: 64 }) fileHash: string;
  @Column({ name: 'byte_size', type: 'int', default: 0 }) byteSize: number;
  @Column({ name: 'page_count', type: 'int', default: 0 }) pageCount: number;
  /** complete | partial | none | unsupported — only `complete` can verify anything. */
  @Column({ name: 'extraction_status', type: 'varchar', length: 20, default: 'none' }) extractionStatus: string;
  @Column({ name: 'extraction_reason', type: 'varchar', length: 40, nullable: true }) extractionReason: string | null;
  /** Pages the extractor read no text from (scanned or empty). */
  @Column({ name: 'empty_pages', type: 'jsonb', default: () => "'[]'" }) emptyPages: number[];
  /** [{ page, text }] exactly as extracted from the uploaded bytes. */
  @Column({ type: 'jsonb', default: () => "'[]'" }) pages: Array<{ page: number; text: string }>;
  @Column({ name: 'char_count', type: 'int', default: 0 }) charCount: number;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/**
 * The server's own record of what one question is: CMQ, ordinary, or an
 * unclassified legacy row.
 *
 * This exists because a question's CMQ identity must not depend on its own
 * editable payload. Inferring "ordinary" from a missing `payload.cmq` key is
 * fail-open: an edit body, a backup file, a restore, a copy or a direct
 * statement can remove that key and hand a source-grounded question to the exam
 * builder as an ordinary one. The registry is written by the server, read under
 * the same transaction as the decision it feeds, and signed with a
 * domain-separated HMAC so a hand-written row proves nothing.
 *
 * There is deliberately **no foreign key to `questions`**: a cascade would let a
 * question delete destroy the only independent record of what it was. A
 * `BEFORE DELETE` trigger on `questions` tombstones the row instead, and a guard
 * trigger refuses an untombstoned delete and a `cmq` → anything downgrade.
 * See migration 1700000004500.
 */
@Entity('cmq_question_registry')
// Unique per workspace, not per question id: a workspace backup keeps the ids
// it exported, so the same id may legitimately arrive in a second workspace and
// each instance needs its own row.
@Unique('cmq_question_registry_question_uq', ['workspaceId', 'questionId'])
@Index('cmq_question_registry_workspace_idx', ['workspaceId', 'classification'])
export class CmqQuestionRegistry {
  @PrimaryGeneratedColumn('uuid') id: string;
  /** The question this row describes. Unique, and never a foreign key. */
  @Column({ name: 'question_id', type: 'uuid' }) questionId: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  /** cmq | ordinary | legacy_unclassified. */
  @Column({ type: 'varchar', length: 24 }) classification: string;
  /** Which server path wrote the classification: server_create, import, copy, restore, migration_backfill, teacher_classification. */
  @Column({ name: 'classification_source', type: 'varchar', length: 32, default: 'server_create' })
  classificationSource: string;
  @Column({ name: 'source_document_id', type: 'uuid', nullable: true }) sourceDocumentId: string | null;
  @Column({ name: 'source_document_hash', type: 'varchar', length: 64, nullable: true }) sourceDocumentHash: string | null;
  @Column({ name: 'content_fingerprint', type: 'varchar', length: 64, nullable: true }) contentFingerprint: string | null;
  /** approved | needs_review | unclassified | pending. */
  @Column({ name: 'review_status', type: 'varchar', length: 24, default: 'pending' }) reviewStatus: string;
  @Column({ name: 'schema_version', type: 'int', default: 1 }) schemaVersion: number;
  /**
   * The server's HMAC over the row's identity and classification, under the
   * `cmq-registry-v1` label. `null` on a row the migration back-filled (no key
   * reaches SQL) and on a row written by something other than this server;
   * neither is trusted as a classification.
   */
  @Column({ type: 'varchar', length: 64, nullable: true }) signature: string | null;
  /** active | tombstoned — a deleted question leaves its row behind, tombstoned. */
  @Column({ type: 'varchar', length: 16, default: 'active' }) lifecycle: string;
  @Column({ name: 'tombstoned_at', ...ts, nullable: true }) tombstonedAt: Date | null;
  @Column({ name: 'tombstone_reason', type: 'varchar', length: 120, nullable: true }) tombstoneReason: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

// ---------------------------------------------------- AI Content Studio
//
// Everything here belongs to the super-admin-only Xdars AI Content Studio.
// Source PDFs are stored privately as `bytea` in `educational_source_files`
// (there is no public URL); every generated question stays in this staging
// area until a super admin explicitly approves and transfers it to the central
// `questions` table.

@Entity('educational_sources')
export class EducationalSource {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar', length: 200 }) title: string;
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ name: 'school_year', type: 'varchar', length: 40, default: '' }) schoolYear: string;
  @Column({ name: 'book_version', type: 'varchar', length: 60, default: '' }) bookVersion: string;
  @Column({ type: 'varchar', length: 200, default: '' }) publisher: string;
  /** internal_only | derivative_allowed | public_allowed | public_distribution_allowed | needs_review | prohibited */
  @Column({ name: 'license_status', type: 'varchar', length: 30, default: 'needs_review' }) licenseStatus: string;
  /** Legacy flag kept for history only; new code uses allow_external_ai_processing. */
  @Column({ name: 'external_provider_allowed', type: 'boolean', default: false }) externalProviderAllowed: boolean;
  @Column({ name: 'allow_internal_use', type: 'boolean', default: false }) allowInternalUse: boolean;
  @Column({ name: 'allow_derivative_creation', type: 'boolean', default: false }) allowDerivativeCreation: boolean;
  @Column({ name: 'allow_external_ai_processing', type: 'boolean', default: false }) allowExternalAiProcessing: boolean;
  @Column({ name: 'allow_public_distribution', type: 'boolean', default: false }) allowPublicDistribution: boolean;
  @Column({ name: 'permission_revision', type: 'bigint', default: 1 }) permissionRevision: string;
  @Column({ name: 'content_revision', type: 'bigint', default: 1 }) contentRevision: string;
  @Column({ type: 'text', default: '' }) description: string;
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" }) tags: string[];
  @Column({ type: 'boolean', default: true }) active: boolean;
  /** uploaded | processing | ready | needs_ocr | needs_review | failed | archived */
  @Column({ type: 'varchar', length: 20, default: 'uploaded' }) status: string;
  @Column({ name: 'previous_version_id', type: 'uuid', nullable: true }) previousVersionId: string | null;
  @Column({ name: 'file_name', type: 'varchar', length: 255, default: '' }) fileName: string;
  @Column({ name: 'file_size', type: 'int', default: 0 }) fileSize: number;
  @Column({ name: 'file_sha256', type: 'varchar', length: 64, default: '' }) fileSha256: string;
  @Column({ name: 'page_count', type: 'int', default: 0 }) pageCount: number;
  @Column({ name: 'extracted_pages', type: 'int', default: 0 }) extractedPages: number;
  @Column({ name: 'extraction_error', type: 'text', default: '' }) extractionError: string;
  @Column({ name: 'processed_at', ...ts, nullable: true }) processedAt: Date | null;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('educational_source_files')
export class EducationalSourceFile {
  @PrimaryColumn({ name: 'source_id', type: 'uuid' }) sourceId: string;
  @Column({ type: 'varchar', length: 80, default: 'application/pdf' }) mime: string;
  @Column({ type: 'bytea' }) data: Buffer;
  @Column({ type: 'int' }) size: number;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('educational_source_pages')
@Unique('educational_source_pages_source_page_uq', ['sourceId', 'pageNumber'])
export class EducationalSourcePage {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'source_id', type: 'uuid' }) sourceId: string;
  @Column({ name: 'page_number', type: 'int' }) pageNumber: number;
  @Column({ type: 'text', default: '' }) text: string;
  @Column({ name: 'is_scanned', type: 'boolean', default: false }) isScanned: boolean;
  @Column({ name: 'chapter_title', type: 'varchar', length: 200, default: '' }) chapterTitle: string;
  @Column({ name: 'section_title', type: 'varchar', length: 200, default: '' }) sectionTitle: string;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

@Entity('curriculum_nodes')
@Index('curriculum_nodes_parent_idx', ['parentId', 'position'])
export class CurriculumNode {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'parent_id', type: 'uuid', nullable: true }) parentId: string | null;
  /** grade | subject | book | chapter | lesson | section | topic | subtopic | learning_objective */
  @Column({ name: 'node_type', type: 'varchar', length: 30 }) nodeType: string;
  @Column({ type: 'varchar', length: 200 }) title: string;
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ name: 'source_id', type: 'uuid', nullable: true }) sourceId: string | null;
  @Column({ type: 'int', default: 0 }) position: number;
  @Column({ type: 'boolean', default: true }) active: boolean;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('ai_content_requests')
export class AiContentRequest {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'requested_by', type: 'uuid' }) requestedBy: string;
  @Column({ name: 'source_id', type: 'uuid', nullable: true }) sourceId: string | null;
  /** pending | running | completed | partial | failed */
  @Column({ type: 'varchar', length: 20, default: 'pending' }) status: string;
  @Column({ name: 'requested_count', type: 'int' }) requestedCount: number;
  @Column({ name: 'generated_count', type: 'int', default: 0 }) generatedCount: number;
  @Column({ name: 'question_type', type: 'varchar', length: 30, default: 'mcq' }) questionType: string;
  @Column({ type: 'varchar', length: 30, default: 'متوسط' }) difficulty: string;
  @Column({ name: 'compliance_mode', type: 'varchar', length: 30, default: 'exact' }) complianceMode: string;
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ type: 'varchar', length: 120, default: '' }) chapter: string;
  @Column({ type: 'varchar', length: 120, default: '' }) topic: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subtopic: string;
  @Column({ name: 'learning_objective', type: 'varchar', length: 300, default: '' }) learningObjective: string;
  @Column({ name: 'page_from', type: 'int', nullable: true }) pageFrom: number | null;
  @Column({ name: 'page_to', type: 'int', nullable: true }) pageTo: number | null;
  @Column({ name: 'extra_instructions', type: 'text', default: '' }) extraInstructions: string;
  @Column({ type: 'varchar', length: 60, default: '' }) provider: string;
  @Column({ type: 'varchar', length: 120, default: '' }) model: string;
  @Column({ name: 'prompt_tokens', type: 'int', nullable: true }) promptTokens: number | null;
  @Column({ name: 'completion_tokens', type: 'int', nullable: true }) completionTokens: number | null;
  @Column({ name: 'error_code', type: 'varchar', length: 60, nullable: true }) errorCode: string | null;
  @Column({ name: 'error_message', type: 'text', default: '' }) errorMessage: string;
  @Column({ name: 'run_token', type: 'uuid', nullable: true }) runToken: string | null;
  @Column({ name: 'run_started_at', ...ts, nullable: true }) runStartedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @Column({ name: 'finished_at', ...ts, nullable: true }) finishedAt: Date | null;
}

@Entity('ai_content_questions')
@Index('ai_content_questions_request_idx', ['requestId'])
export class AiContentQuestion {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'request_id', type: 'uuid' }) requestId: string;
  @Column({ name: 'source_id', type: 'uuid', nullable: true }) sourceId: string | null;
  @Column({ name: 'source_page', type: 'int', nullable: true }) sourcePage: number | null;
  /** generated | pending_validation | needs_revision | pending_approval | approved | rejected | transferred | archived */
  @Column({ type: 'varchar', length: 30, default: 'generated' }) status: string;
  @Column({ name: 'question_type', type: 'varchar', length: 30, default: 'mcq' }) questionType: string;
  @Column({ type: 'varchar', length: 30, default: 'متوسط' }) difficulty: string;
  @Column({ name: 'compliance_mode', type: 'varchar', length: 30, default: 'exact' }) complianceMode: string;
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ type: 'varchar', length: 120, default: '' }) chapter: string;
  @Column({ type: 'varchar', length: 120, default: '' }) topic: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subtopic: string;
  @Column({ name: 'learning_objective', type: 'varchar', length: 300, default: '' }) learningObjective: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) payload: Record<string, unknown>;
  /** The untouched first generated version, kept for human-edit traceability. */
  @Column({ name: 'original_payload', type: 'jsonb', default: () => "'{}'::jsonb" }) originalPayload: Record<string, unknown>;
  @Column({ name: 'validation_issues', type: 'jsonb', default: () => "'[]'::jsonb" }) validationIssues: unknown[];
  @Column({ name: 'duplicate_flag', type: 'boolean', default: false }) duplicateFlag: boolean;
  @Column({ name: 'duplicate_score', type: 'double precision', default: 0 }) duplicateScore: number;
  @Column({ name: 'duplicate_of_question_id', type: 'uuid', nullable: true }) duplicateOfQuestionId: string | null;
  @Column({ name: 'source_verified', type: 'boolean', default: false }) sourceVerified: boolean;
  @Column({ name: 'source_verification_note', type: 'text', default: '' }) sourceVerificationNote: string;
  @Column({ name: 'beyond_textbook', type: 'boolean', default: false }) beyondTextbook: boolean;
  @Column({ name: 'reviewed_by', type: 'uuid', nullable: true }) reviewedBy: string | null;
  @Column({ name: 'reviewed_at', ...ts, nullable: true }) reviewedAt: Date | null;
  @Column({ name: 'rejection_reason', type: 'text', default: '' }) rejectionReason: string;
  @Column({ name: 'transferred_question_id', type: 'uuid', nullable: true }) transferredQuestionId: string | null;
  @Column({ name: 'content_hash', type: 'varchar', length: 64, nullable: true }) contentHash: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('ai_content_providers')
export class AiContentProvider {
  @PrimaryColumn({ type: 'varchar', length: 60 }) provider: string;
  @Column({ type: 'varchar', length: 120, default: '' }) model: string;
  @Column({ type: 'boolean', default: false }) enabled: boolean;
  @Column({ name: 'is_paid', type: 'boolean', default: false }) isPaid: boolean;
  @Column({ type: 'text', default: '' }) notes: string;
  @Column({ name: 'updated_by', type: 'uuid', nullable: true }) updatedBy: string | null;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('ai_content_settings')
export class AiContentSetting {
  @PrimaryColumn({ type: 'int' }) id: number;
  @Column({ name: 'daily_request_limit', type: 'int', default: 20 }) dailyRequestLimit: number;
  @Column({ name: 'monthly_question_limit', type: 'int', default: 200 }) monthlyQuestionLimit: number;
  @Column({ name: 'max_questions_per_request', type: 'int', default: 10 }) maxQuestionsPerRequest: number;
  @Column({ name: 'max_concurrent_requests', type: 'int', default: 1 }) maxConcurrentRequests: number;
  @Column({ name: 'updated_by', type: 'uuid', nullable: true }) updatedBy: string | null;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('ai_content_usage')
export class AiContentUsage {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'actor_user_id', type: 'uuid' }) actorUserId: string;
  @Column({ name: 'request_id', type: 'uuid', nullable: true }) requestId: string | null;
  @Column({ type: 'varchar', length: 60 }) provider: string;
  @Column({ type: 'varchar', length: 120, default: '' }) model: string;
  /** reserved | succeeded | failed | rejected */
  @Column({ type: 'varchar', length: 20, default: 'reserved' }) status: string;
  @Column({ name: 'question_count', type: 'int', default: 0 }) questionCount: number;
  @Column({ name: 'reserved_questions', type: 'int', default: 0 }) reservedQuestions: number;
  @Column({ name: 'reserved_until', ...ts, nullable: true }) reservedUntil: Date | null;
  @Column({ name: 'run_token', type: 'uuid', nullable: true }) runToken: string | null;
  @Column({ name: 'prompt_tokens', type: 'int', nullable: true }) promptTokens: number | null;
  @Column({ name: 'completion_tokens', type: 'int', nullable: true }) completionTokens: number | null;
  @Column({ name: 'total_tokens', type: 'int', nullable: true }) totalTokens: number | null;
  @Column({ name: 'estimated_cost', type: 'numeric', precision: 12, scale: 6, nullable: true }) estimatedCost: string | null;
  @Column({ type: 'varchar', length: 10, default: '' }) currency: string;
  @Column({ name: 'latency_ms', type: 'int', default: 0 }) latencyMs: number;
  @Column({ name: 'error_code', type: 'varchar', length: 60, nullable: true }) errorCode: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

export const ENTITIES = [
  User,
  AiUsageEvent,
  AiUsageCounter,
  AiTeacherLimit,
  AiQuotaAdjustment,
  PlatformSetting,
  FeatureFlag,
  Game,
  GameAssignment,
  GameAttempt,
  GamePackage,
  GamePackageFile,
  GameContentToken,
  Workspace,
  WorkspaceGame,
  WorkspaceMembership,
  TeacherProfile,
  TeacherProfilePhoto,
  CreatorPublication,
  ClassRoom,
  Student,
  StudentCredential,
  StudentEnrollment,
  StudentPhoto,
  StudentInvite,
  RefreshSession,
  TeacherRecoveryToken,
  TaxonomyGrade,
  TaxonomySubject,
  TaxonomyGradeSubject,
  TaxonomyChapter,
  TaxonomyTopic,
  TaxonomyField,
  TaxonomyFieldSubject,
  Question,
  QuestionReport,
  ContentReport,
  ContentReportEvent,
  Exam,
  ExamQuestion,
  SharedExam,
  SharedExamVersion,
  SharedExamUpdate,
  SharedExamImport,
  GameVersion,
  GameImport,
  GameUpdate,
  ContentDuplicate,
  ExamAssignment,
  ExamAttempt,
  ExamAnswer,
  ExamProctoringEvent,
  GradingRecord,
  PublishedResult,
  AuditEvent,
  AuthEvent,
  SupportTicket,
  SupportMessage,
  SupportAttachment,
  SupportEvent,
  Notification,
  Announcement,
  HealthIncident,
  BackupRecord,
  BackupRestoreJob,
  BackupDownloadToken,
  BackupSetting,
  CmqImportReview,
  CmqImportApproval,
  CmqAnswerConfirmation,
  CmqSourceDocument,
  CmqQuestionRegistry,
  EducationalSource,
  EducationalSourceFile,
  EducationalSourcePage,
  CurriculumNode,
  AiContentRequest,
  AiContentQuestion,
  AiContentProvider,
  AiContentSetting,
  AiContentUsage
];
