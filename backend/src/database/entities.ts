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
  /** Schools the teacher works at; the last entry is the «last school» shown publicly. */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" }) schools: string[];
  /** elementary | middle | high | multi — what kind of teaching the profile describes. */
  @Column({ name: 'activity_type', type: 'varchar', length: 20, default: '' }) activityType: string;
  /** Every grade the teacher teaches (an elementary teacher may have several). */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" }) grades: string[];
  /** Structured subjects the teacher teaches, reused by the question bank defaults. */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" }) subjects: string[];
  /** The subject last used in the question builder, for the smart default. */
  @Column({ name: 'last_subject', type: 'varchar', length: 120, default: '' }) lastSubject: string;
  /** Reserved for the future badges/achievements system; always [] for now. */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" }) badges: unknown[];
  /** Reserved for future profile titles and accent colours; empty for now. */
  @Column({ type: 'varchar', length: 80, default: '' }) title: string;
  @Column({ name: 'accent_color', type: 'varchar', length: 20, default: '' }) accentColor: string;
  @Column({ name: 'default_class_id', type: 'uuid', nullable: true }) defaultClassId: string | null;
  @Column({ name: 'completed_at', ...ts, nullable: true }) completedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

/**
 * The teacher's optional profile picture. Bytes live in the database and are
 * read only through an authorized endpoint, so the picture has no public URL.
 */
@Entity('teacher_avatars')
export class TeacherAvatar {
  @PrimaryColumn({ name: 'user_id', type: 'uuid' }) userId: string;
  @Column({ name: 'content_type', type: 'varchar', length: 60, default: 'image/jpeg' }) contentType: string;
  @Column({ name: 'size_bytes', type: 'int', default: 0 }) sizeBytes: number;
  @Column({ type: 'bytea' }) content: Buffer;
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
  /** active | pending | rejected | removed */
  @Column({ type: 'varchar', length: 20, default: 'active' }) status: string;
  @Column({ name: 'requested_at', ...ts, nullable: true }) requestedAt: Date | null;
  @Column({ name: 'approved_at', ...ts, nullable: true }) approvedAt: Date | null;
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

/**
 * A student's profile photo, keyed by the global student identity so it follows
 * the national code across workspaces and school years. `variant` is `original`
 * (exactly what was uploaded) or `standard` (the standardized copy, when one
 * exists). Bytes are never served from a public path: the read endpoint checks
 * that the caller teaches this student.
 */
@Entity('student_photos')
export class StudentPhoto {
  @PrimaryColumn({ name: 'student_id', type: 'uuid' }) studentId: string;
  @PrimaryColumn({ type: 'varchar', length: 20, default: 'original' }) variant: string;
  @Column({ name: 'content_type', type: 'varchar', length: 60, default: 'image/jpeg' }) contentType: string;
  @Column({ name: 'size_bytes', type: 'int', default: 0 }) sizeBytes: number;
  @Column({ type: 'bytea' }) content: Buffer;
  @Column({ name: 'uploaded_by', type: 'uuid', nullable: true }) uploadedBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('student_credentials')
export class StudentCredential {
  @PrimaryGeneratedColumn('uuid', { name: 'student_id' }) studentId: string;
  @Column({ name: 'password_hash', type: 'text' }) passwordHash: string;
  @Column({ name: 'password_salt', type: 'text' }) passwordSalt: string;
  @Column({ name: 'must_change', type: 'boolean', default: true }) mustChange: boolean;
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
  /** The study field (رشته) this subject belongs to in grades 10–12; '' otherwise. */
  @PrimaryColumn({ type: 'varchar', length: 60, default: '' }) field: string;
  @Column({ type: 'int', default: 0 }) position: number;
}

@Entity('taxonomy_chapters')
@Index('taxonomy_chapters_subject_idx', ['subjectId', 'gradeId', 'position'])
export class TaxonomyChapter {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'subject_id', type: 'uuid' }) subjectId: string;
  @Column({ name: 'grade_id', type: 'uuid', nullable: true }) gradeId: string | null;
  @Column({ type: 'varchar', length: 160 }) name: string;
  /** chapter | section | special | custom — not every entry is a numbered chapter. */
  @Column({ type: 'varchar', length: 20, default: 'chapter' }) kind: string;
  /** The printed chapter number when the teacher states one; null otherwise. */
  @Column({ type: 'int', nullable: true }) number: number | null;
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
  /**
   * SHA-256 of the standardized content (type, text, options, correct answer).
   * Two questions with the same hash are the same question, which is what the
   * duplicate rule acts on.
   */
  @Column({ name: 'content_hash', type: 'varchar', length: 64, default: '' }) contentHash: string;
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

@Entity('exams')
export class Exam {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ type: 'varchar', length: 200 }) title: string;
  @Column({ type: 'text', default: '' }) description: string;
  /** The exam's own grade/subject, used to pre-filter the question picker. */
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  /** Content fingerprint used by the exam duplicate report. */
  @Column({ name: 'content_hash', type: 'varchar', length: 64, default: '' }) contentHash: string;
  @Column({ name: 'duration_minutes', type: 'int', default: 0 }) durationMinutes: number;
  @Column({ type: 'varchar', length: 20, default: 'graded' }) type: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) settings: Record<string, unknown>;
  @Column({ type: 'varchar', length: 20, default: 'draft' }) status: string;
  @Column({ name: 'published_snapshot', type: 'jsonb', nullable: true }) publishedSnapshot: Record<string, unknown> | null;
  @Column({ name: 'published_at', ...ts, nullable: true }) publishedAt: Date | null;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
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
  @Column({ name: 'due_at', ...ts, nullable: true }) dueAt: Date | null;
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
  /** Content fingerprint used by the game duplicate report. */
  @Column({ name: 'content_hash', type: 'varchar', length: 64, default: '' }) contentHash: string;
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

// ------------------------------------------------------------ colleague bank

/**
 * One exam a teacher shares with colleagues. The row is the listing entry; the
 * content lives in immutable `shared_exam_versions` rows, so a correction
 * publishes a new version and never rewrites what a colleague already holds.
 */
@Entity('shared_exams')
export class SharedExam {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'owner_user_id', type: 'uuid', nullable: true }) ownerUserId: string | null;
  @Column({ name: 'workspace_id', type: 'uuid', nullable: true }) workspaceId: string | null;
  @Column({ name: 'source_exam_id', type: 'uuid', nullable: true }) sourceExamId: string | null;
  @Column({ type: 'varchar', length: 200 }) title: string;
  @Column({ type: 'text', default: '' }) description: string;
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ name: 'duration_minutes', type: 'int', default: 0 }) durationMinutes: number;
  @Column({ type: 'varchar', length: 20, default: 'graded' }) type: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) settings: Record<string, unknown>;
  /** published | withdrawn */
  @Column({ type: 'varchar', length: 20, default: 'published' }) status: string;
  @Column({ name: 'current_version', type: 'int', default: 1 }) currentVersion: number;
  @Column({ name: 'question_count', type: 'int', default: 0 }) questionCount: number;
  @Column({ name: 'total_score', type: 'numeric', default: 0 }) totalScore: string;
  @Column({ name: 'import_count', type: 'int', default: 0 }) importCount: number;
  /** Normalized fingerprint of the published content, for the duplicate rule. */
  @Column({ name: 'content_hash', type: 'varchar', length: 64, default: '' }) contentHash: string;
  @Column({ name: 'published_at', ...ts, nullable: true }) publishedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

@Entity('shared_exam_versions')
@Unique('shared_exam_versions_uq', ['sharedExamId', 'version'])
export class SharedExamVersion {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'shared_exam_id', type: 'uuid' }) sharedExamId: string;
  @Column({ type: 'int', default: 1 }) version: number;
  @Column({ type: 'varchar', length: 200 }) title: string;
  @Column({ type: 'text', default: '' }) description: string;
  @Column({ type: 'varchar', length: 60, default: '' }) grade: string;
  @Column({ type: 'varchar', length: 120, default: '' }) subject: string;
  @Column({ name: 'duration_minutes', type: 'int', default: 0 }) durationMinutes: number;
  @Column({ type: 'varchar', length: 20, default: 'graded' }) type: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) settings: Record<string, unknown>;
  @Column({ type: 'jsonb' }) snapshot: Record<string, unknown>;
  @Column({ type: 'text', default: '' }) note: string;
  @Column({ name: 'created_by', type: 'uuid', nullable: true }) createdBy: string | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

/**
 * A colleague's personal copy of a shared exam. `version` is the version they
 * received; `pending_version` is a newer one they have been offered but not yet
 * applied. Replacing is always the receiver's explicit decision.
 */
@Entity('shared_exam_copies')
export class SharedExamCopy {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'shared_exam_id', type: 'uuid' }) sharedExamId: string;
  @Column({ type: 'int', default: 1 }) version: number;
  @Column({ name: 'workspace_id', type: 'uuid' }) workspaceId: string;
  @Column({ name: 'exam_id', type: 'uuid', nullable: true }) examId: string | null;
  @Column({ name: 'copied_by', type: 'uuid', nullable: true }) copiedBy: string | null;
  @Column({ name: 'pending_version', type: 'int', nullable: true }) pendingVersion: number | null;
  /** active | replaced — set when the receiver applied (or declined) a version. */
  @Column({ type: 'varchar', length: 20, default: 'active' }) status: string;
  /** When the receiver last decided about an offered version. */
  @Column({ name: 'decided_at', ...ts, nullable: true }) decidedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', ...ts }) updatedAt: Date;
}

// --------------------------------------------------------------- duplicates

/**
 * The permanent record of a duplicate decision: an exact repeat removed from
 * the public bank, or a near repeat reported for the administrator. Nothing is
 * ever deleted from an exam snapshot, an answer or a score by this rule.
 */
@Entity('content_duplicates')
export class ContentDuplicate {
  @PrimaryGeneratedColumn('uuid') id: string;
  /** question | exam | game */
  @Column({ type: 'varchar', length: 20 }) kind: string;
  @Column({ name: 'content_hash', type: 'varchar', length: 64, default: '' }) contentHash: string;
  @Column({ name: 'canonical_id', type: 'uuid', nullable: true }) canonicalId: string | null;
  @Column({ name: 'duplicate_id', type: 'uuid', nullable: true }) duplicateId: string | null;
  @Column({ name: 'workspace_id', type: 'uuid', nullable: true }) workspaceId: string | null;
  /** auto_removed | reported | dismissed */
  @Column({ type: 'varchar', length: 20, default: 'reported' }) status: string;
  /** exact | similar */
  @Column({ type: 'varchar', length: 40, default: '' }) reason: string;
  @Column({ type: 'numeric', precision: 5, scale: 2, nullable: true }) similarity: string | null;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" }) metadata: Record<string, unknown>;
  @Column({ name: 'resolved_by', type: 'uuid', nullable: true }) resolvedBy: string | null;
  @Column({ name: 'resolved_at', ...ts, nullable: true }) resolvedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', ...ts }) createdAt: Date;
}

export const ENTITIES = [
  User,
  AiUsageEvent,
  AiUsageCounter,
  AiTeacherLimit,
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
  ClassRoom,
  Student,
  StudentCredential,
  StudentEnrollment,
  StudentInvite,
  RefreshSession,
  TaxonomyGrade,
  TaxonomySubject,
  TaxonomyGradeSubject,
  TaxonomyChapter,
  TaxonomyTopic,
  Question,
  QuestionReport,
  Exam,
  ExamQuestion,
  ExamAssignment,
  ExamAttempt,
  ExamAnswer,
  GradingRecord,
  PublishedResult,
  AuditEvent,
  TeacherAvatar,
  StudentPhoto,
  SharedExam,
  SharedExamVersion,
  SharedExamCopy,
  ContentDuplicate
];
