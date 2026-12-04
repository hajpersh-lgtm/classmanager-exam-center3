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
exports.DataController = void 0;
const common_1 = require("@nestjs/common");
const typeorm_1 = require("@nestjs/typeorm");
const typeorm_2 = require("typeorm");
const entities_1 = require("../../database/entities");
const session_guard_1 = require("../auth/session.guard");
const principal_1 = require("../../common/principal");
const errors_1 = require("../../common/errors");
const access_service_1 = require("../workspaces/access.service");
const audit_service_1 = require("../audit/audit.service");
const config_1 = require("../../config");
const EXPORT_VERSION = 1;
function teacher(principal) {
    if (principal.kind !== 'user')
        throw errors_1.errors.forbidden();
    return principal.userId;
}
let DataController = class DataController {
    dataSource;
    access;
    audit;
    classes;
    students;
    questions;
    exams;
    assignments;
    attempts;
    answers;
    grading;
    results;
    constructor(dataSource, access, audit, classes, students, questions, exams, assignments, attempts, answers, grading, results) {
        this.dataSource = dataSource;
        this.access = access;
        this.audit = audit;
        this.classes = classes;
        this.students = students;
        this.questions = questions;
        this.exams = exams;
        this.assignments = assignments;
        this.attempts = attempts;
        this.answers = answers;
        this.grading = grading;
        this.results = results;
    }
    /** Full workspace export (teacher backup). Never contains credentials. */
    async export(principal, workspaceId) {
        const userId = teacher(principal);
        const ctx = await this.access.requireMember(userId, workspaceId);
        const [classes, students, questions, exams, assignments, attempts] = await Promise.all([
            this.classes.find({ where: { workspaceId } }),
            this.students.find({ where: { workspaceId } }),
            this.questions.find({ where: { workspaceId } }),
            this.exams.find({ where: { workspaceId } }),
            this.assignments.find({ where: { workspaceId } }),
            this.attempts.find({ where: { workspaceId } })
        ]);
        const attemptIds = attempts.map((a) => a.id);
        const [answers, grading, results] = await Promise.all([
            attemptIds.length ? this.answers.createQueryBuilder('a').where('a.attempt_id IN (:...ids)', { ids: attemptIds }).getMany() : [],
            attemptIds.length ? this.grading.createQueryBuilder('g').where('g.attempt_id IN (:...ids)', { ids: attemptIds }).getMany() : [],
            attemptIds.length ? this.results.createQueryBuilder('r').where('r.attempt_id IN (:...ids)', { ids: attemptIds }).getMany() : []
        ]);
        await this.audit.record({ workspaceId, actorUserId: userId, action: 'workspace.exported', entity: 'workspace', entityId: workspaceId });
        return {
            format: 'cmec-server-backup',
            version: EXPORT_VERSION,
            applicationVersion: config_1.config.version,
            exportedAt: new Date().toISOString(),
            workspace: { id: ctx.workspace.id, name: ctx.workspace.name, slug: ctx.workspace.slug, type: ctx.workspace.type },
            classes,
            students,
            questions,
            exams,
            assignments,
            attempts,
            answers,
            grading,
            results
        };
    }
    /**
     * Idempotent import: rows are matched by their server UUID, so importing the
     * same export twice never duplicates data. Requires an explicit confirmation.
     */
    async import(principal, workspaceId, body) {
        const userId = teacher(principal);
        await this.access.requireManager(userId, workspaceId);
        if (body?.confirm !== true)
            throw errors_1.errors.validation('برای ورود داده، تأیید صریح لازم است.');
        const payload = body?.backup;
        if (!payload || payload.format !== 'cmec-server-backup' || Number(payload.version) !== EXPORT_VERSION) {
            throw errors_1.errors.validation('فایل پشتیبان معتبر نیست یا نسخه آن پشتیبانی نمی‌شود.');
        }
        const summary = { classes: 0, students: 0, questions: 0, exams: 0, assignments: 0, attempts: 0, grading: 0, results: 0 };
        await this.dataSource.transaction(async (tx) => {
            const rows = (list) => (Array.isArray(list) ? list : []);
            for (const row of rows(payload.classes)) {
                const result = await tx
                    .createQueryBuilder()
                    .insert()
                    .into(entities_1.ClassRoom)
                    .values({ ...row, workspaceId })
                    .orIgnore()
                    .execute();
                summary.classes += result.identifiers.length;
            }
            for (const row of rows(payload.students)) {
                const result = await tx
                    .createQueryBuilder()
                    .insert()
                    .into(entities_1.Student)
                    .values({ ...row, workspaceId })
                    .orIgnore()
                    .execute();
                summary.students += result.identifiers.length;
            }
            for (const row of rows(payload.questions)) {
                const result = await tx
                    .createQueryBuilder()
                    .insert()
                    .into(entities_1.Question)
                    .values({ ...row, workspaceId })
                    .orIgnore()
                    .execute();
                summary.questions += result.identifiers.length;
            }
            for (const row of rows(payload.exams)) {
                const result = await tx
                    .createQueryBuilder()
                    .insert()
                    .into(entities_1.Exam)
                    .values({ ...row, workspaceId })
                    .orIgnore()
                    .execute();
                summary.exams += result.identifiers.length;
            }
            for (const row of rows(payload.assignments)) {
                const result = await tx
                    .createQueryBuilder()
                    .insert()
                    .into(entities_1.ExamAssignment)
                    .values({ ...row, workspaceId })
                    .orIgnore()
                    .execute();
                summary.assignments += result.identifiers.length;
            }
            for (const row of rows(payload.attempts)) {
                const result = await tx
                    .createQueryBuilder()
                    .insert()
                    .into(entities_1.ExamAttempt)
                    .values({ ...row, workspaceId })
                    .orIgnore()
                    .execute();
                summary.attempts += result.identifiers.length;
            }
            for (const row of rows(payload.grading)) {
                const result = await tx
                    .createQueryBuilder()
                    .insert()
                    .into(entities_1.GradingRecord)
                    .values({ ...row, workspaceId })
                    .orIgnore()
                    .execute();
                summary.grading += result.identifiers.length;
            }
            for (const row of rows(payload.results)) {
                const result = await tx
                    .createQueryBuilder()
                    .insert()
                    .into(entities_1.PublishedResult)
                    .values({ ...row, workspaceId })
                    .orIgnore()
                    .execute();
                summary.results += result.identifiers.length;
            }
        });
        await this.audit.record({
            workspaceId,
            actorUserId: userId,
            action: 'workspace.imported',
            entity: 'workspace',
            entityId: workspaceId,
            metadata: summary
        });
        return { imported: summary };
    }
    async auditLog(principal, workspaceId, limit) {
        await this.access.requireMember(teacher(principal), workspaceId);
        return this.audit.list(workspaceId, Number(limit) || 100);
    }
};
exports.DataController = DataController;
__decorate([
    (0, common_1.Get)('workspaces/:workspaceId/export'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('workspaceId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], DataController.prototype, "export", null);
__decorate([
    (0, common_1.Post)('workspaces/:workspaceId/import'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('workspaceId')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", Promise)
], DataController.prototype, "import", null);
__decorate([
    (0, common_1.Get)('workspaces/:workspaceId/audit'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('workspaceId')),
    __param(2, (0, common_1.Query)('limit')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, String]),
    __metadata("design:returntype", Promise)
], DataController.prototype, "auditLog", null);
exports.DataController = DataController = __decorate([
    (0, common_1.Controller)(),
    (0, common_1.UseGuards)(session_guard_1.SessionGuard),
    __param(3, (0, typeorm_1.InjectRepository)(entities_1.ClassRoom)),
    __param(4, (0, typeorm_1.InjectRepository)(entities_1.Student)),
    __param(5, (0, typeorm_1.InjectRepository)(entities_1.Question)),
    __param(6, (0, typeorm_1.InjectRepository)(entities_1.Exam)),
    __param(7, (0, typeorm_1.InjectRepository)(entities_1.ExamAssignment)),
    __param(8, (0, typeorm_1.InjectRepository)(entities_1.ExamAttempt)),
    __param(9, (0, typeorm_1.InjectRepository)(entities_1.ExamAnswer)),
    __param(10, (0, typeorm_1.InjectRepository)(entities_1.GradingRecord)),
    __param(11, (0, typeorm_1.InjectRepository)(entities_1.PublishedResult)),
    __metadata("design:paramtypes", [typeorm_2.DataSource,
        access_service_1.WorkspaceAccess,
        audit_service_1.AuditService,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository])
], DataController);
