"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ENTITIES = exports.AuditEvent = exports.PublishedResult = exports.GradingRecord = exports.ExamAnswer = exports.ExamAttempt = exports.ExamAssignment = exports.ExamQuestion = exports.Exam = exports.Question = exports.RefreshSession = exports.StudentCredential = exports.Student = exports.ClassRoom = exports.WorkspaceMembership = exports.Workspace = exports.User = void 0;
const typeorm_1 = require("typeorm");
const ts = { type: 'timestamptz' };
let User = class User {
    id;
    name;
    email;
    passwordHash;
    status;
    isPlatformAdmin;
    createdAt;
    updatedAt;
};
exports.User = User;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], User.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 160 }),
    __metadata("design:type", String)
], User.prototype, "name", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 255 }),
    __metadata("design:type", String)
], User.prototype, "email", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'password_hash', type: 'text' }),
    __metadata("design:type", String)
], User.prototype, "passwordHash", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'active' }),
    __metadata("design:type", String)
], User.prototype, "status", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'is_platform_admin', type: 'boolean', default: false }),
    __metadata("design:type", Boolean)
], User.prototype, "isPlatformAdmin", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], User.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], User.prototype, "updatedAt", void 0);
exports.User = User = __decorate([
    (0, typeorm_1.Entity)('users'),
    (0, typeorm_1.Index)('users_email_lower_uq', { synchronize: false })
], User);
let Workspace = class Workspace {
    id;
    name;
    slug;
    type;
    ownerUserId;
    status;
    createdAt;
    updatedAt;
};
exports.Workspace = Workspace;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], Workspace.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 160 }),
    __metadata("design:type", String)
], Workspace.prototype, "name", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 80 }),
    __metadata("design:type", String)
], Workspace.prototype, "slug", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'teacher' }),
    __metadata("design:type", String)
], Workspace.prototype, "type", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'owner_user_id', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], Workspace.prototype, "ownerUserId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'active' }),
    __metadata("design:type", String)
], Workspace.prototype, "status", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], Workspace.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], Workspace.prototype, "updatedAt", void 0);
exports.Workspace = Workspace = __decorate([
    (0, typeorm_1.Entity)('workspaces'),
    (0, typeorm_1.Unique)('workspaces_slug_uq', ['slug'])
], Workspace);
let WorkspaceMembership = class WorkspaceMembership {
    id;
    workspaceId;
    userId;
    role;
    status;
    createdAt;
    updatedAt;
};
exports.WorkspaceMembership = WorkspaceMembership;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], WorkspaceMembership.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'workspace_id', type: 'uuid' }),
    __metadata("design:type", String)
], WorkspaceMembership.prototype, "workspaceId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'user_id', type: 'uuid' }),
    __metadata("design:type", String)
], WorkspaceMembership.prototype, "userId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'teacher' }),
    __metadata("design:type", String)
], WorkspaceMembership.prototype, "role", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'active' }),
    __metadata("design:type", String)
], WorkspaceMembership.prototype, "status", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], WorkspaceMembership.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], WorkspaceMembership.prototype, "updatedAt", void 0);
exports.WorkspaceMembership = WorkspaceMembership = __decorate([
    (0, typeorm_1.Entity)('workspace_memberships'),
    (0, typeorm_1.Unique)('memberships_workspace_user_uq', ['workspaceId', 'userId'])
], WorkspaceMembership);
let ClassRoom = class ClassRoom {
    id;
    workspaceId;
    name;
    subject;
    grade;
    status;
    createdAt;
    updatedAt;
};
exports.ClassRoom = ClassRoom;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], ClassRoom.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'workspace_id', type: 'uuid' }),
    __metadata("design:type", String)
], ClassRoom.prototype, "workspaceId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 160 }),
    __metadata("design:type", String)
], ClassRoom.prototype, "name", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 120, default: '' }),
    __metadata("design:type", String)
], ClassRoom.prototype, "subject", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 40, default: '' }),
    __metadata("design:type", String)
], ClassRoom.prototype, "grade", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'active' }),
    __metadata("design:type", String)
], ClassRoom.prototype, "status", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], ClassRoom.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], ClassRoom.prototype, "updatedAt", void 0);
exports.ClassRoom = ClassRoom = __decorate([
    (0, typeorm_1.Entity)('classes')
], ClassRoom);
let Student = class Student {
    id;
    workspaceId;
    classId;
    code;
    fullName;
    status;
    createdAt;
    updatedAt;
};
exports.Student = Student;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], Student.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'workspace_id', type: 'uuid' }),
    __metadata("design:type", String)
], Student.prototype, "workspaceId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'class_id', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], Student.prototype, "classId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 40 }),
    __metadata("design:type", String)
], Student.prototype, "code", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'full_name', type: 'varchar', length: 160 }),
    __metadata("design:type", String)
], Student.prototype, "fullName", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'active' }),
    __metadata("design:type", String)
], Student.prototype, "status", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], Student.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], Student.prototype, "updatedAt", void 0);
exports.Student = Student = __decorate([
    (0, typeorm_1.Entity)('students'),
    (0, typeorm_1.Unique)('students_workspace_code_uq', ['workspaceId', 'code'])
], Student);
let StudentCredential = class StudentCredential {
    studentId;
    pinHash;
    pinSalt;
    mustChange;
    updatedAt;
};
exports.StudentCredential = StudentCredential;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid', { name: 'student_id' }),
    __metadata("design:type", String)
], StudentCredential.prototype, "studentId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'pin_hash', type: 'text' }),
    __metadata("design:type", String)
], StudentCredential.prototype, "pinHash", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'pin_salt', type: 'text' }),
    __metadata("design:type", String)
], StudentCredential.prototype, "pinSalt", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'must_change', type: 'boolean', default: true }),
    __metadata("design:type", Boolean)
], StudentCredential.prototype, "mustChange", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], StudentCredential.prototype, "updatedAt", void 0);
exports.StudentCredential = StudentCredential = __decorate([
    (0, typeorm_1.Entity)('student_credentials')
], StudentCredential);
let RefreshSession = class RefreshSession {
    id;
    familyId;
    userId;
    studentId;
    accessHash;
    refreshHash;
    rotatedFrom;
    userAgent;
    ip;
    expiresAt;
    refreshExpiresAt;
    revokedAt;
    createdAt;
    lastUsedAt;
};
exports.RefreshSession = RefreshSession;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], RefreshSession.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'family_id', type: 'uuid' }),
    __metadata("design:type", String)
], RefreshSession.prototype, "familyId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'user_id', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], RefreshSession.prototype, "userId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'student_id', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], RefreshSession.prototype, "studentId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'access_hash', type: 'text' }),
    __metadata("design:type", String)
], RefreshSession.prototype, "accessHash", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'refresh_hash', type: 'text' }),
    __metadata("design:type", String)
], RefreshSession.prototype, "refreshHash", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'rotated_from', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], RefreshSession.prototype, "rotatedFrom", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'user_agent', type: 'text', default: '' }),
    __metadata("design:type", String)
], RefreshSession.prototype, "userAgent", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 64, default: '' }),
    __metadata("design:type", String)
], RefreshSession.prototype, "ip", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'expires_at', ...ts }),
    __metadata("design:type", Date)
], RefreshSession.prototype, "expiresAt", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'refresh_expires_at', ...ts }),
    __metadata("design:type", Date)
], RefreshSession.prototype, "refreshExpiresAt", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'revoked_at', ...ts, nullable: true }),
    __metadata("design:type", Date)
], RefreshSession.prototype, "revokedAt", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], RefreshSession.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'last_used_at', ...ts, nullable: true }),
    __metadata("design:type", Date)
], RefreshSession.prototype, "lastUsedAt", void 0);
exports.RefreshSession = RefreshSession = __decorate([
    (0, typeorm_1.Entity)('refresh_sessions')
], RefreshSession);
let Question = class Question {
    id;
    workspaceId;
    type;
    payload;
    status;
    createdBy;
    createdAt;
    updatedAt;
};
exports.Question = Question;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], Question.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'workspace_id', type: 'uuid' }),
    __metadata("design:type", String)
], Question.prototype, "workspaceId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20 }),
    __metadata("design:type", String)
], Question.prototype, "type", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'jsonb' }),
    __metadata("design:type", Object)
], Question.prototype, "payload", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'active' }),
    __metadata("design:type", String)
], Question.prototype, "status", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'created_by', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], Question.prototype, "createdBy", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], Question.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], Question.prototype, "updatedAt", void 0);
exports.Question = Question = __decorate([
    (0, typeorm_1.Entity)('questions')
], Question);
let Exam = class Exam {
    id;
    workspaceId;
    title;
    description;
    durationMinutes;
    type;
    settings;
    status;
    publishedSnapshot;
    publishedAt;
    createdBy;
    createdAt;
    updatedAt;
};
exports.Exam = Exam;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], Exam.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'workspace_id', type: 'uuid' }),
    __metadata("design:type", String)
], Exam.prototype, "workspaceId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 200 }),
    __metadata("design:type", String)
], Exam.prototype, "title", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'text', default: '' }),
    __metadata("design:type", String)
], Exam.prototype, "description", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'duration_minutes', type: 'int', default: 0 }),
    __metadata("design:type", Number)
], Exam.prototype, "durationMinutes", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'graded' }),
    __metadata("design:type", String)
], Exam.prototype, "type", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'jsonb', default: () => "'{}'::jsonb" }),
    __metadata("design:type", Object)
], Exam.prototype, "settings", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'draft' }),
    __metadata("design:type", String)
], Exam.prototype, "status", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'published_snapshot', type: 'jsonb', nullable: true }),
    __metadata("design:type", Object)
], Exam.prototype, "publishedSnapshot", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'published_at', ...ts, nullable: true }),
    __metadata("design:type", Date)
], Exam.prototype, "publishedAt", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'created_by', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], Exam.prototype, "createdBy", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], Exam.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], Exam.prototype, "updatedAt", void 0);
exports.Exam = Exam = __decorate([
    (0, typeorm_1.Entity)('exams')
], Exam);
let ExamQuestion = class ExamQuestion {
    id;
    examId;
    questionId;
    position;
    points;
};
exports.ExamQuestion = ExamQuestion;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], ExamQuestion.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'exam_id', type: 'uuid' }),
    __metadata("design:type", String)
], ExamQuestion.prototype, "examId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'question_id', type: 'uuid' }),
    __metadata("design:type", String)
], ExamQuestion.prototype, "questionId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'int', default: 0 }),
    __metadata("design:type", Number)
], ExamQuestion.prototype, "position", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'numeric', precision: 8, scale: 2, default: 1 }),
    __metadata("design:type", String)
], ExamQuestion.prototype, "points", void 0);
exports.ExamQuestion = ExamQuestion = __decorate([
    (0, typeorm_1.Entity)('exam_questions'),
    (0, typeorm_1.Unique)('exam_questions_uq', ['examId', 'questionId'])
], ExamQuestion);
let ExamAssignment = class ExamAssignment {
    id;
    workspaceId;
    examId;
    classId;
    studentId;
    type;
    dueAt;
    active;
    createdBy;
    createdAt;
    updatedAt;
};
exports.ExamAssignment = ExamAssignment;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], ExamAssignment.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'workspace_id', type: 'uuid' }),
    __metadata("design:type", String)
], ExamAssignment.prototype, "workspaceId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'exam_id', type: 'uuid' }),
    __metadata("design:type", String)
], ExamAssignment.prototype, "examId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'class_id', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], ExamAssignment.prototype, "classId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'student_id', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], ExamAssignment.prototype, "studentId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'graded' }),
    __metadata("design:type", String)
], ExamAssignment.prototype, "type", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'due_at', ...ts, nullable: true }),
    __metadata("design:type", Date)
], ExamAssignment.prototype, "dueAt", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'boolean', default: true }),
    __metadata("design:type", Boolean)
], ExamAssignment.prototype, "active", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'created_by', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], ExamAssignment.prototype, "createdBy", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], ExamAssignment.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], ExamAssignment.prototype, "updatedAt", void 0);
exports.ExamAssignment = ExamAssignment = __decorate([
    (0, typeorm_1.Entity)('exam_assignments')
], ExamAssignment);
let ExamAttempt = class ExamAttempt {
    id;
    workspaceId;
    assignmentId;
    examId;
    studentId;
    status;
    startedAt;
    expiresAt;
    lastSeenAt;
    submittedAt;
    snapshot;
    createdAt;
    updatedAt;
};
exports.ExamAttempt = ExamAttempt;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], ExamAttempt.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'workspace_id', type: 'uuid' }),
    __metadata("design:type", String)
], ExamAttempt.prototype, "workspaceId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'assignment_id', type: 'uuid' }),
    __metadata("design:type", String)
], ExamAttempt.prototype, "assignmentId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'exam_id', type: 'uuid' }),
    __metadata("design:type", String)
], ExamAttempt.prototype, "examId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'student_id', type: 'uuid' }),
    __metadata("design:type", String)
], ExamAttempt.prototype, "studentId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 20, default: 'in_progress' }),
    __metadata("design:type", String)
], ExamAttempt.prototype, "status", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'started_at', ...ts }),
    __metadata("design:type", Date)
], ExamAttempt.prototype, "startedAt", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'expires_at', ...ts, nullable: true }),
    __metadata("design:type", Date)
], ExamAttempt.prototype, "expiresAt", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'last_seen_at', ...ts }),
    __metadata("design:type", Date)
], ExamAttempt.prototype, "lastSeenAt", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'submitted_at', ...ts, nullable: true }),
    __metadata("design:type", Date)
], ExamAttempt.prototype, "submittedAt", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'jsonb' }),
    __metadata("design:type", Object)
], ExamAttempt.prototype, "snapshot", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], ExamAttempt.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], ExamAttempt.prototype, "updatedAt", void 0);
exports.ExamAttempt = ExamAttempt = __decorate([
    (0, typeorm_1.Entity)('exam_attempts'),
    (0, typeorm_1.Unique)('attempts_assignment_student_uq', ['assignmentId', 'studentId'])
], ExamAttempt);
let ExamAnswer = class ExamAnswer {
    id;
    attemptId;
    questionId;
    answer;
    flagged;
    updatedAt;
};
exports.ExamAnswer = ExamAnswer;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], ExamAnswer.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'attempt_id', type: 'uuid' }),
    __metadata("design:type", String)
], ExamAnswer.prototype, "attemptId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'question_id', type: 'uuid' }),
    __metadata("design:type", String)
], ExamAnswer.prototype, "questionId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'jsonb', nullable: true }),
    __metadata("design:type", Object)
], ExamAnswer.prototype, "answer", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'boolean', default: false }),
    __metadata("design:type", Boolean)
], ExamAnswer.prototype, "flagged", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], ExamAnswer.prototype, "updatedAt", void 0);
exports.ExamAnswer = ExamAnswer = __decorate([
    (0, typeorm_1.Entity)('exam_answers'),
    (0, typeorm_1.Unique)('answers_attempt_question_uq', ['attemptId', 'questionId'])
], ExamAnswer);
let GradingRecord = class GradingRecord {
    id;
    attemptId;
    workspaceId;
    autoScore;
    manualScore;
    total;
    maxScore;
    status;
    details;
    gradedBy;
    finalizedAt;
    createdAt;
    updatedAt;
};
exports.GradingRecord = GradingRecord;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], GradingRecord.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'attempt_id', type: 'uuid' }),
    __metadata("design:type", String)
], GradingRecord.prototype, "attemptId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'workspace_id', type: 'uuid' }),
    __metadata("design:type", String)
], GradingRecord.prototype, "workspaceId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'auto_score', type: 'numeric', precision: 8, scale: 2, default: 0 }),
    __metadata("design:type", String)
], GradingRecord.prototype, "autoScore", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'manual_score', type: 'numeric', precision: 8, scale: 2, nullable: true }),
    __metadata("design:type", String)
], GradingRecord.prototype, "manualScore", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'numeric', precision: 8, scale: 2, default: 0 }),
    __metadata("design:type", String)
], GradingRecord.prototype, "total", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'max_score', type: 'numeric', precision: 8, scale: 2, default: 0 }),
    __metadata("design:type", String)
], GradingRecord.prototype, "maxScore", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 24, default: 'pending_manual' }),
    __metadata("design:type", String)
], GradingRecord.prototype, "status", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'jsonb', default: () => "'{}'::jsonb" }),
    __metadata("design:type", Object)
], GradingRecord.prototype, "details", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'graded_by', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], GradingRecord.prototype, "gradedBy", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'finalized_at', ...ts, nullable: true }),
    __metadata("design:type", Date)
], GradingRecord.prototype, "finalizedAt", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], GradingRecord.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ name: 'updated_at', ...ts }),
    __metadata("design:type", Date)
], GradingRecord.prototype, "updatedAt", void 0);
exports.GradingRecord = GradingRecord = __decorate([
    (0, typeorm_1.Entity)('grading_records')
], GradingRecord);
let PublishedResult = class PublishedResult {
    id;
    attemptId;
    workspaceId;
    examId;
    studentId;
    releasedBy;
    releasedAt;
    payload;
};
exports.PublishedResult = PublishedResult;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], PublishedResult.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'attempt_id', type: 'uuid' }),
    __metadata("design:type", String)
], PublishedResult.prototype, "attemptId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'workspace_id', type: 'uuid' }),
    __metadata("design:type", String)
], PublishedResult.prototype, "workspaceId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'exam_id', type: 'uuid' }),
    __metadata("design:type", String)
], PublishedResult.prototype, "examId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'student_id', type: 'uuid' }),
    __metadata("design:type", String)
], PublishedResult.prototype, "studentId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'released_by', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], PublishedResult.prototype, "releasedBy", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'released_at', ...ts }),
    __metadata("design:type", Date)
], PublishedResult.prototype, "releasedAt", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'jsonb' }),
    __metadata("design:type", Object)
], PublishedResult.prototype, "payload", void 0);
exports.PublishedResult = PublishedResult = __decorate([
    (0, typeorm_1.Entity)('published_results')
], PublishedResult);
let AuditEvent = class AuditEvent {
    id;
    workspaceId;
    actorUserId;
    actorStudentId;
    action;
    entity;
    entityId;
    metadata;
    ip;
    createdAt;
};
exports.AuditEvent = AuditEvent;
__decorate([
    (0, typeorm_1.PrimaryGeneratedColumn)('uuid'),
    __metadata("design:type", String)
], AuditEvent.prototype, "id", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'workspace_id', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], AuditEvent.prototype, "workspaceId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'actor_user_id', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], AuditEvent.prototype, "actorUserId", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'actor_student_id', type: 'uuid', nullable: true }),
    __metadata("design:type", String)
], AuditEvent.prototype, "actorStudentId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 80 }),
    __metadata("design:type", String)
], AuditEvent.prototype, "action", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 60, default: '' }),
    __metadata("design:type", String)
], AuditEvent.prototype, "entity", void 0);
__decorate([
    (0, typeorm_1.Column)({ name: 'entity_id', type: 'varchar', length: 64, default: '' }),
    __metadata("design:type", String)
], AuditEvent.prototype, "entityId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'jsonb', default: () => "'{}'::jsonb" }),
    __metadata("design:type", Object)
], AuditEvent.prototype, "metadata", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 64, default: '' }),
    __metadata("design:type", String)
], AuditEvent.prototype, "ip", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ name: 'created_at', ...ts }),
    __metadata("design:type", Date)
], AuditEvent.prototype, "createdAt", void 0);
exports.AuditEvent = AuditEvent = __decorate([
    (0, typeorm_1.Entity)('audit_events')
], AuditEvent);
exports.ENTITIES = [
    User,
    Workspace,
    WorkspaceMembership,
    ClassRoom,
    Student,
    StudentCredential,
    RefreshSession,
    Question,
    Exam,
    ExamQuestion,
    ExamAssignment,
    ExamAttempt,
    ExamAnswer,
    GradingRecord,
    PublishedResult,
    AuditEvent
];
