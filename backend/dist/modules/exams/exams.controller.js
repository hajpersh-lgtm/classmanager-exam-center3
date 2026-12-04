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
exports.ExamsController = void 0;
const common_1 = require("@nestjs/common");
const typeorm_1 = require("@nestjs/typeorm");
const typeorm_2 = require("typeorm");
const entities_1 = require("../../database/entities");
const session_guard_1 = require("../auth/session.guard");
const principal_1 = require("../../common/principal");
const errors_1 = require("../../common/errors");
const engine_1 = require("../../shared/engine");
const access_service_1 = require("../workspaces/access.service");
const audit_service_1 = require("../audit/audit.service");
const snapshot_1 = require("./snapshot");
function actor(principal) {
    if (principal.kind !== 'user')
        throw errors_1.errors.forbidden();
    return principal.userId;
}
let ExamsController = class ExamsController {
    access;
    audit;
    dataSource;
    exams;
    links;
    questions;
    attempts;
    constructor(access, audit, dataSource, exams, links, questions, attempts) {
        this.access = access;
        this.audit = audit;
        this.dataSource = dataSource;
        this.exams = exams;
        this.links = links;
        this.questions = questions;
        this.attempts = attempts;
    }
    async list(principal, workspaceId) {
        await this.access.requireMember(actor(principal), workspaceId);
        const rows = await this.exams.find({ where: { workspaceId }, order: { createdAt: 'DESC' } });
        return Promise.all(rows.map((row) => this.view(row)));
    }
    async create(principal, workspaceId, body) {
        const userId = actor(principal);
        await this.access.requireManager(userId, workspaceId);
        const title = String(body?.title || '').trim();
        if (!title)
            throw errors_1.errors.validation('عنوان آزمون الزامی است.');
        const exam = await this.exams.save({
            workspaceId,
            title: title.slice(0, 200),
            description: String(body?.description || '').slice(0, 4000),
            durationMinutes: Math.max(0, Math.floor(Number(body?.durationMinutes) || 0)),
            type: body?.type === 'practice' ? 'practice' : 'graded',
            settings: this.cleanSettings(body?.settings),
            status: 'draft',
            createdBy: userId
        });
        await this.replaceQuestions(workspaceId, exam.id, body?.questions);
        await this.audit.record({ workspaceId, actorUserId: userId, action: 'exam.created', entity: 'exam', entityId: exam.id });
        return this.view(exam);
    }
    async get(principal, id) {
        const exam = await this.exams.findOne({ where: { id } });
        if (!exam)
            throw errors_1.errors.notFound('آزمون پیدا نشد.');
        await this.access.requireMember(actor(principal), exam.workspaceId);
        return this.view(exam, true);
    }
    async update(principal, id, body) {
        const exam = await this.exams.findOne({ where: { id } });
        if (!exam)
            throw errors_1.errors.notFound('آزمون پیدا نشد.');
        const userId = actor(principal);
        await this.access.requireManager(userId, exam.workspaceId);
        if (exam.status !== 'draft')
            throw errors_1.errors.conflict('آزمون منتشرشده قابل ویرایش نیست. ابتدا نسخه جدید بسازید.');
        await this.exams.update({ id }, {
            title: body?.title != null ? String(body.title).trim().slice(0, 200) : exam.title,
            description: body?.description != null ? String(body.description).slice(0, 4000) : exam.description,
            durationMinutes: body?.durationMinutes != null ? Math.max(0, Math.floor(Number(body.durationMinutes) || 0)) : exam.durationMinutes,
            type: body?.type === 'practice' || body?.type === 'graded' ? body.type : exam.type,
            settings: body?.settings != null ? this.cleanSettings(body.settings) : exam.settings,
            updatedAt: new Date()
        });
        if (body?.questions != null)
            await this.replaceQuestions(exam.workspaceId, id, body.questions);
        await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.updated', entity: 'exam', entityId: id });
        return this.view(await this.exams.findOneOrFail({ where: { id } }));
    }
    async publish(principal, id) {
        const exam = await this.exams.findOne({ where: { id } });
        if (!exam)
            throw errors_1.errors.notFound('آزمون پیدا نشد.');
        const userId = actor(principal);
        await this.access.requireManager(userId, exam.workspaceId);
        const links = await this.links.find({ where: { examId: id } });
        if (!links.length)
            throw errors_1.errors.validation('آزمون بدون سؤال قابل انتشار نیست.');
        const bank = await this.questions.findByIds(links.map((l) => l.questionId));
        if (bank.length !== links.length)
            throw errors_1.errors.validation('یکی از سؤال‌های آزمون در بانک سؤال موجود نیست.');
        if (exam.status === 'published' && exam.publishedSnapshot) {
            const attempts = await this.attempts.count({ where: { examId: id } });
            if (attempts > 0)
                throw errors_1.errors.conflict('این آزمون شرکت‌کننده دارد؛ نسخه منتشرشده تغییر نمی‌کند.');
        }
        const snapshot = (0, snapshot_1.buildSnapshot)(exam, links, bank);
        await this.exams.update({ id }, { status: 'published', publishedSnapshot: snapshot, publishedAt: new Date(), updatedAt: new Date() });
        await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.published', entity: 'exam', entityId: id });
        return this.view(await this.exams.findOneOrFail({ where: { id } }), true);
    }
    async archive(principal, id) {
        const exam = await this.exams.findOne({ where: { id } });
        if (!exam)
            throw errors_1.errors.notFound('آزمون پیدا نشد.');
        const userId = actor(principal);
        await this.access.requireManager(userId, exam.workspaceId);
        await this.exams.update({ id }, { status: 'archived', updatedAt: new Date() });
        await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.archived', entity: 'exam', entityId: id });
        return { ok: true };
    }
    async remove(principal, id) {
        const exam = await this.exams.findOne({ where: { id } });
        if (!exam)
            throw errors_1.errors.notFound('آزمون پیدا نشد.');
        const userId = actor(principal);
        await this.access.requireManager(userId, exam.workspaceId);
        const attempts = await this.attempts.count({ where: { examId: id } });
        if (attempts > 0)
            throw errors_1.errors.conflict('آزمون دارای شرکت‌کننده قابل حذف نیست؛ آن را بایگانی کنید.');
        await this.dataSource.transaction(async (tx) => {
            await tx.delete(entities_1.ExamQuestion, { examId: id });
            await tx.delete(entities_1.Exam, { id });
        });
        await this.audit.record({ workspaceId: exam.workspaceId, actorUserId: userId, action: 'exam.deleted', entity: 'exam', entityId: id });
        return { ok: true };
    }
    /** Teacher preview: the full snapshot, keys included (teacher-only route). */
    async preview(principal, id) {
        const exam = await this.exams.findOne({ where: { id } });
        if (!exam)
            throw errors_1.errors.notFound('آزمون پیدا نشد.');
        await this.access.requireMember(actor(principal), exam.workspaceId);
        if (!exam.publishedSnapshot)
            throw errors_1.errors.conflict('آزمون هنوز منتشر نشده است.');
        const snapshot = exam.publishedSnapshot;
        return { exam: (0, snapshot_1.toStudentSnapshot)(snapshot), keys: snapshot.questions };
    }
    async replaceQuestions(workspaceId, examId, rows) {
        const list = Array.isArray(rows) ? rows : [];
        const bank = list.length ? await this.questions.findByIds(list.map((r) => r.questionId).filter(Boolean)) : [];
        for (const row of list) {
            const question = bank.find((q) => q.id === row.questionId);
            if (!question || question.workspaceId !== workspaceId) {
                throw errors_1.errors.validation('سؤال انتخاب‌شده متعلق به این فضای کاری نیست.');
            }
            const points = Number(row.points);
            if (!Number.isFinite(points) || points < 0)
                throw errors_1.errors.validation('بارم سؤال باید عددی نامنفی باشد.');
        }
        await this.dataSource.transaction(async (tx) => {
            await tx.delete(entities_1.ExamQuestion, { examId });
            for (let index = 0; index < list.length; index += 1) {
                await tx.insert(entities_1.ExamQuestion, {
                    examId,
                    questionId: list[index].questionId,
                    position: index,
                    points: String(engine_1.shared.util.roundTo(Number(list[index].points) || 0, 2))
                });
            }
        });
    }
    cleanSettings(input) {
        const settings = input && typeof input === 'object' ? input : {};
        return {
            releaseAnswers: settings.releaseAnswers !== false,
            releaseExplanation: settings.releaseExplanation !== false,
            showScoreBeforeRelease: settings.showScoreBeforeRelease === true,
            grading: settings.grading && typeof settings.grading === 'object' ? settings.grading : engine_1.shared.schema.defaultGradingSettings()
        };
    }
    async view(exam, withQuestions = false) {
        const links = await this.links.find({ where: { examId: exam.id }, order: { position: 'ASC' } });
        const attempts = await this.attempts.count({ where: { examId: exam.id } });
        const out = {
            id: exam.id,
            workspaceId: exam.workspaceId,
            title: exam.title,
            description: exam.description,
            duration: exam.durationMinutes,
            durationMinutes: exam.durationMinutes,
            type: exam.type,
            settings: exam.settings,
            status: exam.status,
            publishedAt: exam.publishedAt,
            createdAt: exam.createdAt,
            updatedAt: exam.updatedAt,
            attemptCount: attempts,
            questions: links.map((link) => ({ questionId: link.questionId, points: Number(link.points), position: link.position }))
        };
        if (withQuestions && exam.publishedSnapshot)
            out.snapshot = exam.publishedSnapshot;
        return out;
    }
};
exports.ExamsController = ExamsController;
__decorate([
    (0, common_1.Get)('workspaces/:workspaceId/exams'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('workspaceId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], ExamsController.prototype, "list", null);
__decorate([
    (0, common_1.Post)('workspaces/:workspaceId/exams'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('workspaceId')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", Promise)
], ExamsController.prototype, "create", null);
__decorate([
    (0, common_1.Get)('exams/:id'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], ExamsController.prototype, "get", null);
__decorate([
    (0, common_1.Patch)('exams/:id'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", Promise)
], ExamsController.prototype, "update", null);
__decorate([
    (0, common_1.Post)('exams/:id/publish'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], ExamsController.prototype, "publish", null);
__decorate([
    (0, common_1.Post)('exams/:id/archive'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], ExamsController.prototype, "archive", null);
__decorate([
    (0, common_1.Delete)('exams/:id'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], ExamsController.prototype, "remove", null);
__decorate([
    (0, common_1.Get)('exams/:id/preview'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], ExamsController.prototype, "preview", null);
exports.ExamsController = ExamsController = __decorate([
    (0, common_1.Controller)(),
    (0, common_1.UseGuards)(session_guard_1.SessionGuard),
    __param(3, (0, typeorm_1.InjectRepository)(entities_1.Exam)),
    __param(4, (0, typeorm_1.InjectRepository)(entities_1.ExamQuestion)),
    __param(5, (0, typeorm_1.InjectRepository)(entities_1.Question)),
    __param(6, (0, typeorm_1.InjectRepository)(entities_1.ExamAttempt)),
    __metadata("design:paramtypes", [access_service_1.WorkspaceAccess,
        audit_service_1.AuditService,
        typeorm_2.DataSource,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository])
], ExamsController);
