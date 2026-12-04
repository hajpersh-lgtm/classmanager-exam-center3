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
exports.AssignmentsController = void 0;
const common_1 = require("@nestjs/common");
const typeorm_1 = require("@nestjs/typeorm");
const typeorm_2 = require("typeorm");
const entities_1 = require("../../database/entities");
const session_guard_1 = require("../auth/session.guard");
const principal_1 = require("../../common/principal");
const errors_1 = require("../../common/errors");
const access_service_1 = require("../workspaces/access.service");
const audit_service_1 = require("../audit/audit.service");
function actor(principal) {
    if (principal.kind !== 'user')
        throw errors_1.errors.forbidden();
    return principal.userId;
}
let AssignmentsController = class AssignmentsController {
    access;
    audit;
    assignments;
    exams;
    classes;
    students;
    attempts;
    constructor(access, audit, assignments, exams, classes, students, attempts) {
        this.access = access;
        this.audit = audit;
        this.assignments = assignments;
        this.exams = exams;
        this.classes = classes;
        this.students = students;
        this.attempts = attempts;
    }
    async list(principal, workspaceId) {
        await this.access.requireMember(actor(principal), workspaceId);
        const rows = await this.assignments.find({ where: { workspaceId }, order: { createdAt: 'DESC' } });
        return Promise.all(rows.map((row) => this.view(row)));
    }
    async create(principal, workspaceId, body) {
        const userId = actor(principal);
        await this.access.requireManager(userId, workspaceId);
        const exam = await this.exams.findOne({ where: { id: String(body?.examId || ''), workspaceId } });
        if (!exam)
            throw errors_1.errors.validation('آزمون انتخاب‌شده در این فضای کاری نیست.');
        if (exam.status !== 'published')
            throw errors_1.errors.validation('فقط آزمون منتشرشده قابل تخصیص است.');
        const classId = body?.classId ? String(body.classId) : null;
        const studentId = body?.studentId ? String(body.studentId) : null;
        if (!classId && !studentId)
            throw errors_1.errors.validation('کلاس یا دانش‌آموز مقصد را انتخاب کنید.');
        if (classId) {
            const classroom = await this.classes.findOne({ where: { id: classId, workspaceId } });
            if (!classroom)
                throw errors_1.errors.validation('کلاس انتخاب‌شده متعلق به این فضای کاری نیست.');
        }
        if (studentId) {
            const student = await this.students.findOne({ where: { id: studentId, workspaceId } });
            if (!student)
                throw errors_1.errors.validation('دانش‌آموز انتخاب‌شده متعلق به این فضای کاری نیست.');
        }
        let dueAt = null;
        if (body?.dueAt) {
            const parsed = new Date(body.dueAt);
            if (Number.isNaN(parsed.getTime()))
                throw errors_1.errors.validation('مهلت واردشده معتبر نیست.');
            dueAt = parsed;
        }
        const row = await this.assignments.save({
            workspaceId,
            examId: exam.id,
            classId,
            studentId,
            type: exam.type,
            dueAt,
            active: true,
            createdBy: userId
        });
        await this.audit.record({ workspaceId, actorUserId: userId, action: 'assignment.created', entity: 'assignment', entityId: row.id });
        return this.view(row);
    }
    async update(principal, id, body) {
        const row = await this.assignments.findOne({ where: { id } });
        if (!row)
            throw errors_1.errors.notFound('تخصیص پیدا نشد.');
        const userId = actor(principal);
        await this.access.requireManager(userId, row.workspaceId);
        const patch = { updatedAt: new Date() };
        if (body?.dueAt !== undefined) {
            if (body.dueAt === null || body.dueAt === '')
                patch.dueAt = null;
            else {
                const parsed = new Date(body.dueAt);
                if (Number.isNaN(parsed.getTime()))
                    throw errors_1.errors.validation('مهلت واردشده معتبر نیست.');
                patch.dueAt = parsed;
            }
        }
        if (body?.active !== undefined)
            patch.active = body.active === true;
        await this.assignments.update({ id }, patch);
        await this.audit.record({ workspaceId: row.workspaceId, actorUserId: userId, action: 'assignment.updated', entity: 'assignment', entityId: id });
        return this.view(await this.assignments.findOneOrFail({ where: { id } }));
    }
    async remove(principal, id) {
        const row = await this.assignments.findOne({ where: { id } });
        if (!row)
            throw errors_1.errors.notFound('تخصیص پیدا نشد.');
        const userId = actor(principal);
        await this.access.requireManager(userId, row.workspaceId);
        const used = await this.attempts.count({ where: { assignmentId: id } });
        if (used > 0) {
            await this.assignments.update({ id }, { active: false, updatedAt: new Date() });
            return { ok: true, deactivated: true };
        }
        await this.assignments.delete({ id });
        await this.audit.record({ workspaceId: row.workspaceId, actorUserId: userId, action: 'assignment.deleted', entity: 'assignment', entityId: id });
        return { ok: true, deleted: true };
    }
    async view(row) {
        const [exam, classroom, student, attemptCount] = await Promise.all([
            this.exams.findOne({ where: { id: row.examId } }),
            row.classId ? this.classes.findOne({ where: { id: row.classId } }) : Promise.resolve(null),
            row.studentId ? this.students.findOne({ where: { id: row.studentId } }) : Promise.resolve(null),
            this.attempts.count({ where: { assignmentId: row.id } })
        ]);
        return {
            id: row.id,
            workspaceId: row.workspaceId,
            examId: row.examId,
            examTitle: exam?.title || '',
            examStatus: exam?.status || '',
            duration: exam?.durationMinutes || 0,
            classId: row.classId,
            className: classroom?.name || '',
            studentId: row.studentId,
            studentName: student?.fullName || '',
            type: row.type,
            dueAt: row.dueAt,
            active: row.active,
            attemptCount,
            createdAt: row.createdAt
        };
    }
};
exports.AssignmentsController = AssignmentsController;
__decorate([
    (0, common_1.Get)('workspaces/:workspaceId/assignments'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('workspaceId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], AssignmentsController.prototype, "list", null);
__decorate([
    (0, common_1.Post)('workspaces/:workspaceId/assignments'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('workspaceId')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", Promise)
], AssignmentsController.prototype, "create", null);
__decorate([
    (0, common_1.Patch)('assignments/:id'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", Promise)
], AssignmentsController.prototype, "update", null);
__decorate([
    (0, common_1.Delete)('assignments/:id'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], AssignmentsController.prototype, "remove", null);
exports.AssignmentsController = AssignmentsController = __decorate([
    (0, common_1.Controller)(),
    (0, common_1.UseGuards)(session_guard_1.SessionGuard),
    __param(2, (0, typeorm_1.InjectRepository)(entities_1.ExamAssignment)),
    __param(3, (0, typeorm_1.InjectRepository)(entities_1.Exam)),
    __param(4, (0, typeorm_1.InjectRepository)(entities_1.ClassRoom)),
    __param(5, (0, typeorm_1.InjectRepository)(entities_1.Student)),
    __param(6, (0, typeorm_1.InjectRepository)(entities_1.ExamAttempt)),
    __metadata("design:paramtypes", [access_service_1.WorkspaceAccess,
        audit_service_1.AuditService,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository])
], AssignmentsController);
