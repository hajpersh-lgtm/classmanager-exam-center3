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
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.WorkspacesController = void 0;
const common_1 = require("@nestjs/common");
const typeorm_1 = require("@nestjs/typeorm");
const typeorm_2 = require("typeorm");
const class_validator_1 = require("class-validator");
const entities_1 = require("../../database/entities");
const session_guard_1 = require("../auth/session.guard");
const principal_1 = require("../../common/principal");
const errors_1 = require("../../common/errors");
const audit_service_1 = require("../audit/audit.service");
const access_service_1 = require("./access.service");
const password_1 = require("../auth/password");
class WorkspaceDto {
    name;
}
__decorate([
    (0, class_validator_1.IsString)(),
    (0, class_validator_1.Length)(2, 160),
    __metadata("design:type", String)
], WorkspaceDto.prototype, "name", void 0);
class ClassDto {
    name;
    subject;
    grade;
}
__decorate([
    (0, class_validator_1.IsString)(),
    (0, class_validator_1.Length)(1, 160),
    __metadata("design:type", String)
], ClassDto.prototype, "name", void 0);
__decorate([
    (0, class_validator_1.IsOptional)(),
    (0, class_validator_1.IsString)(),
    __metadata("design:type", String)
], ClassDto.prototype, "subject", void 0);
__decorate([
    (0, class_validator_1.IsOptional)(),
    (0, class_validator_1.IsString)(),
    __metadata("design:type", String)
], ClassDto.prototype, "grade", void 0);
class StudentDto {
    fullName;
    code;
    classId;
}
__decorate([
    (0, class_validator_1.IsString)(),
    (0, class_validator_1.Length)(1, 160),
    __metadata("design:type", String)
], StudentDto.prototype, "fullName", void 0);
__decorate([
    (0, class_validator_1.IsOptional)(),
    (0, class_validator_1.IsString)(),
    __metadata("design:type", String)
], StudentDto.prototype, "code", void 0);
__decorate([
    (0, class_validator_1.IsOptional)(),
    (0, class_validator_1.IsUUID)(),
    __metadata("design:type", String)
], StudentDto.prototype, "classId", void 0);
class InviteDto {
    email;
    role;
}
__decorate([
    (0, class_validator_1.IsString)(),
    __metadata("design:type", String)
], InviteDto.prototype, "email", void 0);
__decorate([
    (0, class_validator_1.IsOptional)(),
    (0, class_validator_1.IsString)(),
    __metadata("design:type", String)
], InviteDto.prototype, "role", void 0);
function teacherOnly(principal) {
    if (principal.kind !== 'user')
        throw errors_1.errors.forbidden();
    return principal.userId;
}
let WorkspacesController = class WorkspacesController {
    access;
    audit;
    workspaces;
    memberships;
    classes;
    students;
    credentials;
    questions;
    exams;
    assignments;
    attempts;
    users;
    constructor(access, audit, workspaces, memberships, classes, students, credentials, questions, exams, assignments, attempts, users) {
        this.access = access;
        this.audit = audit;
        this.workspaces = workspaces;
        this.memberships = memberships;
        this.classes = classes;
        this.students = students;
        this.credentials = credentials;
        this.questions = questions;
        this.exams = exams;
        this.assignments = assignments;
        this.attempts = attempts;
        this.users = users;
    }
    // ------------------------------------------------------------- workspaces
    async list(principal) {
        return this.access.listForUser(teacherOnly(principal));
    }
    async get(principal, id) {
        const ctx = await this.access.requireMember(teacherOnly(principal), id);
        return { ...ctx.workspace, role: ctx.role };
    }
    async update(principal, id, dto) {
        const userId = teacherOnly(principal);
        await this.access.requireManager(userId, id);
        await this.workspaces.update({ id }, { name: dto.name, updatedAt: new Date() });
        return this.access.requireMember(userId, id).then((ctx) => ({ ...ctx.workspace, role: ctx.role }));
    }
    async overview(principal, id) {
        const userId = teacherOnly(principal);
        await this.access.requireMember(userId, id);
        const [classes, students, questions, exams, assignments, attempts] = await Promise.all([
            this.classes.count({ where: { workspaceId: id } }),
            this.students.count({ where: { workspaceId: id } }),
            this.questions.count({ where: { workspaceId: id } }),
            this.exams.count({ where: { workspaceId: id } }),
            this.assignments.count({ where: { workspaceId: id } }),
            this.attempts.count({ where: { workspaceId: id } })
        ]);
        return { classes, students, questions, exams, assignments, attempts };
    }
    // ------------------------------------------------------------- memberships
    async listMembers(principal, id) {
        const userId = teacherOnly(principal);
        await this.access.requireMember(userId, id);
        const rows = await this.memberships.find({ where: { workspaceId: id } });
        const users = rows.length ? await this.users.findByIds(rows.map((r) => r.userId)) : [];
        return rows.map((row) => {
            const user = users.find((u) => u.id === row.userId);
            return {
                id: row.id,
                userId: row.userId,
                role: row.role,
                status: row.status,
                name: user?.name || '',
                email: user?.email || ''
            };
        });
    }
    async invite(principal, id, dto) {
        const userId = teacherOnly(principal);
        await this.access.requireManager(userId, id);
        const email = dto.email.trim().toLowerCase();
        const user = await this.users.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
        if (!user)
            throw errors_1.errors.notFound('کاربری با این ایمیل ثبت نشده است. ابتدا حساب معلم بسازد.');
        const existing = await this.memberships.findOne({ where: { workspaceId: id, userId: user.id } });
        if (existing)
            throw errors_1.errors.conflict('این کاربر عضو فضای کاری است.');
        const row = await this.memberships.save({
            workspaceId: id,
            userId: user.id,
            role: ['owner', 'teacher', 'assistant'].includes(dto.role || '') ? dto.role : 'teacher',
            status: 'active'
        });
        await this.audit.record({ workspaceId: id, actorUserId: userId, action: 'membership.added', entity: 'user', entityId: user.id });
        return { id: row.id, userId: user.id, role: row.role, status: row.status, name: user.name, email: user.email };
    }
    async removeMember(principal, id, membershipId) {
        const userId = teacherOnly(principal);
        const ctx = await this.access.requireManager(userId, id);
        if (ctx.workspace.ownerUserId === userId && ctx.role !== 'owner')
            throw errors_1.errors.forbidden();
        const row = await this.memberships.findOne({ where: { id: membershipId, workspaceId: id } });
        if (!row)
            throw errors_1.errors.notFound();
        if (row.role === 'owner')
            throw errors_1.errors.conflict('مالک فضای کاری قابل حذف نیست.');
        await this.memberships.update({ id: membershipId }, { status: 'removed', updatedAt: new Date() });
        return { ok: true };
    }
    // ----------------------------------------------------------------- classes
    async listClasses(principal, id) {
        await this.access.requireMember(teacherOnly(principal), id);
        return this.classes.find({ where: { workspaceId: id }, order: { createdAt: 'ASC' } });
    }
    async createClass(principal, id, dto) {
        const userId = teacherOnly(principal);
        await this.access.requireManager(userId, id);
        const row = await this.classes.save({
            workspaceId: id,
            name: dto.name.trim(),
            subject: dto.subject || '',
            grade: dto.grade || '',
            status: 'active'
        });
        await this.audit.record({ workspaceId: id, actorUserId: userId, action: 'class.created', entity: 'class', entityId: row.id });
        return row;
    }
    async updateClass(principal, classId, dto) {
        const row = await this.classes.findOne({ where: { id: classId } });
        if (!row)
            throw errors_1.errors.notFound('کلاس پیدا نشد.');
        await this.access.requireManager(teacherOnly(principal), row.workspaceId);
        await this.classes.update({ id: classId }, { name: dto.name, subject: dto.subject || '', grade: dto.grade || '', updatedAt: new Date() });
        return this.classes.findOne({ where: { id: classId } });
    }
    async deleteClass(principal, classId) {
        const row = await this.classes.findOne({ where: { id: classId } });
        if (!row)
            throw errors_1.errors.notFound('کلاس پیدا نشد.');
        await this.access.requireManager(teacherOnly(principal), row.workspaceId);
        await this.classes.update({ id: classId }, { status: 'archived', updatedAt: new Date() });
        return { ok: true };
    }
    // ---------------------------------------------------------------- students
    async listStudents(principal, id, classId) {
        await this.access.requireMember(teacherOnly(principal), id);
        const where = { workspaceId: id };
        if (classId)
            where.classId = classId;
        return this.students.find({ where, order: { fullName: 'ASC' } });
    }
    async createStudent(principal, id, dto) {
        const userId = teacherOnly(principal);
        await this.access.requireManager(userId, id);
        if (dto.classId)
            await this.assertClass(id, dto.classId);
        const code = (dto.code || '').trim().toUpperCase() || (await this.uniqueCode(id));
        const existing = await this.students.findOne({ where: { workspaceId: id, code } });
        if (existing)
            throw errors_1.errors.conflict('این کد دانش‌آموزی قبلاً در این فضای کاری ثبت شده است.');
        const pin = (0, password_1.pinValue)();
        const student = await this.students.save({
            workspaceId: id,
            classId: dto.classId || null,
            code,
            fullName: dto.fullName.trim(),
            status: 'active'
        });
        await this.credentials.save({ studentId: student.id, pinHash: (0, password_1.hashSecret)(pin), pinSalt: 'scrypt', mustChange: true });
        await this.audit.record({ workspaceId: id, actorUserId: userId, action: 'student.created', entity: 'student', entityId: student.id });
        return { ...student, pin };
    }
    async updateStudent(principal, studentId, dto) {
        const row = await this.students.findOne({ where: { id: studentId } });
        if (!row)
            throw errors_1.errors.notFound('دانش‌آموز پیدا نشد.');
        await this.access.requireManager(teacherOnly(principal), row.workspaceId);
        if (dto.classId)
            await this.assertClass(row.workspaceId, dto.classId);
        await this.students.update({ id: studentId }, { fullName: dto.fullName, classId: dto.classId === undefined ? row.classId : dto.classId, updatedAt: new Date() });
        return this.students.findOne({ where: { id: studentId } });
    }
    async deleteStudent(principal, studentId) {
        const row = await this.students.findOne({ where: { id: studentId } });
        if (!row)
            throw errors_1.errors.notFound('دانش‌آموز پیدا نشد.');
        await this.access.requireManager(teacherOnly(principal), row.workspaceId);
        await this.students.update({ id: studentId }, { status: 'inactive', updatedAt: new Date() });
        return { ok: true };
    }
    async resetCredential(principal, studentId) {
        const row = await this.students.findOne({ where: { id: studentId } });
        if (!row)
            throw errors_1.errors.notFound('دانش‌آموز پیدا نشد.');
        const userId = teacherOnly(principal);
        await this.access.requireManager(userId, row.workspaceId);
        const pin = (0, password_1.pinValue)();
        await this.credentials.save({ studentId, pinHash: (0, password_1.hashSecret)(pin), pinSalt: 'scrypt', mustChange: true, updatedAt: new Date() });
        await this.audit.record({
            workspaceId: row.workspaceId,
            actorUserId: userId,
            action: 'student.credential.reset',
            entity: 'student',
            entityId: studentId
        });
        return { ok: true, pin };
    }
    async importStudents(principal, id, body) {
        const userId = teacherOnly(principal);
        await this.access.requireManager(userId, id);
        const rows = Array.isArray(body?.students) ? body.students : [];
        if (!rows.length)
            throw errors_1.errors.validation('فهرست دانش‌آموزان خالی است.');
        if (rows.length > 500)
            throw errors_1.errors.validation('حداکثر ۵۰۰ دانش‌آموز در هر بار وارد کردن.');
        const created = [];
        for (const row of rows) {
            const fullName = String(row.fullName || row.name || '').trim();
            if (!fullName)
                continue;
            const code = String(row.code || '').trim().toUpperCase() || (await this.uniqueCode(id));
            const exists = await this.students.findOne({ where: { workspaceId: id, code } });
            if (exists)
                continue;
            const pin = (0, password_1.pinValue)();
            const student = await this.students.save({
                workspaceId: id,
                classId: row.classId || null,
                code,
                fullName,
                status: 'active'
            });
            await this.credentials.save({ studentId: student.id, pinHash: (0, password_1.hashSecret)(pin), pinSalt: 'scrypt', mustChange: true });
            created.push({ ...student, pin });
        }
        await this.audit.record({
            workspaceId: id,
            actorUserId: userId,
            action: 'students.imported',
            entity: 'student',
            metadata: { count: created.length }
        });
        return { created: created.length, students: created };
    }
    async assertClass(workspaceId, classId) {
        const row = await this.classes.findOne({ where: { id: classId, workspaceId } });
        if (!row)
            throw errors_1.errors.validation('کلاس انتخاب‌شده متعلق به این فضای کاری نیست.');
    }
    async uniqueCode(workspaceId) {
        for (let i = 0; i < 20; i += 1) {
            const code = `ST${Math.floor(100000 + Math.random() * 900000)}`;
            const exists = await this.students.findOne({ where: { workspaceId, code } });
            if (!exists)
                return code;
        }
        return `ST${Date.now().toString().slice(-8)}`;
    }
};
exports.WorkspacesController = WorkspacesController;
__decorate([
    (0, common_1.Get)('workspaces'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "list", null);
__decorate([
    (0, common_1.Get)('workspaces/:id'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "get", null);
__decorate([
    (0, common_1.Patch)('workspaces/:id'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, WorkspaceDto]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "update", null);
__decorate([
    (0, common_1.Get)('workspaces/:id/overview'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "overview", null);
__decorate([
    (0, common_1.Get)('workspaces/:id/members'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "listMembers", null);
__decorate([
    (0, common_1.Post)('workspaces/:id/members'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, InviteDto]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "invite", null);
__decorate([
    (0, common_1.Delete)('workspaces/:id/members/:membershipId'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __param(2, (0, common_1.Param)('membershipId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, String]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "removeMember", null);
__decorate([
    (0, common_1.Get)('workspaces/:id/classes'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "listClasses", null);
__decorate([
    (0, common_1.Post)('workspaces/:id/classes'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, ClassDto]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "createClass", null);
__decorate([
    (0, common_1.Patch)('classes/:classId'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('classId')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, ClassDto]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "updateClass", null);
__decorate([
    (0, common_1.Delete)('classes/:classId'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('classId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "deleteClass", null);
__decorate([
    (0, common_1.Get)('workspaces/:id/students'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __param(2, (0, common_1.Query)('classId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, String]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "listStudents", null);
__decorate([
    (0, common_1.Post)('workspaces/:id/students'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, StudentDto]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "createStudent", null);
__decorate([
    (0, common_1.Patch)('students/:studentId'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('studentId')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, StudentDto]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "updateStudent", null);
__decorate([
    (0, common_1.Delete)('students/:studentId'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('studentId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "deleteStudent", null);
__decorate([
    (0, common_1.Post)('students/:studentId/credentials/reset'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('studentId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "resetCredential", null);
__decorate([
    (0, common_1.Post)('workspaces/:id/students/import'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", Promise)
], WorkspacesController.prototype, "importStudents", null);
exports.WorkspacesController = WorkspacesController = __decorate([
    (0, common_1.Controller)(),
    (0, common_1.UseGuards)(session_guard_1.SessionGuard),
    __param(2, (0, typeorm_1.InjectRepository)(entities_1.Workspace)),
    __param(3, (0, typeorm_1.InjectRepository)(entities_1.WorkspaceMembership)),
    __param(4, (0, typeorm_1.InjectRepository)(entities_1.ClassRoom)),
    __param(5, (0, typeorm_1.InjectRepository)(entities_1.Student)),
    __param(6, (0, typeorm_1.InjectRepository)(entities_1.StudentCredential)),
    __param(7, (0, typeorm_1.InjectRepository)(entities_1.Question)),
    __param(8, (0, typeorm_1.InjectRepository)(entities_1.Exam)),
    __param(9, (0, typeorm_1.InjectRepository)(entities_1.ExamAssignment)),
    __param(10, (0, typeorm_1.InjectRepository)(entities_1.ExamAttempt)),
    __param(11, (0, typeorm_1.InjectRepository)(entities_1.User)),
    __metadata("design:paramtypes", [access_service_1.WorkspaceAccess,
        audit_service_1.AuditService,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository])
], WorkspacesController);
