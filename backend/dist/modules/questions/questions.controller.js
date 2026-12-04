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
exports.QuestionsController = void 0;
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
function userId(principal) {
    if (principal.kind !== 'user')
        throw errors_1.errors.forbidden();
    return principal.userId;
}
let QuestionsController = class QuestionsController {
    access;
    audit;
    questions;
    constructor(access, audit, questions) {
        this.access = access;
        this.audit = audit;
        this.questions = questions;
    }
    async list(principal, workspaceId) {
        await this.access.requireMember(userId(principal), workspaceId);
        const rows = await this.questions.find({ where: { workspaceId, status: 'active' }, order: { createdAt: 'DESC' } });
        return rows.map((row) => this.view(row));
    }
    async create(principal, workspaceId, body) {
        const actor = userId(principal);
        await this.access.requireManager(actor, workspaceId);
        const payload = this.validate(body);
        const row = await this.questions.save({
            workspaceId,
            type: payload.type,
            payload,
            status: 'active',
            createdBy: actor
        });
        await this.audit.record({ workspaceId, actorUserId: actor, action: 'question.created', entity: 'question', entityId: row.id });
        return this.view(row);
    }
    async update(principal, id, body) {
        const row = await this.questions.findOne({ where: { id } });
        if (!row)
            throw errors_1.errors.notFound('سؤال پیدا نشد.');
        const actor = userId(principal);
        await this.access.requireManager(actor, row.workspaceId);
        const payload = this.validate(Object.assign({}, row.payload, body));
        await this.questions.update({ id }, { payload, type: payload.type, updatedAt: new Date() });
        await this.audit.record({ workspaceId: row.workspaceId, actorUserId: actor, action: 'question.updated', entity: 'question', entityId: id });
        return this.view(await this.questions.findOneOrFail({ where: { id } }));
    }
    async remove(principal, id) {
        const row = await this.questions.findOne({ where: { id } });
        if (!row)
            throw errors_1.errors.notFound('سؤال پیدا نشد.');
        const actor = userId(principal);
        await this.access.requireManager(actor, row.workspaceId);
        await this.questions.update({ id }, { status: 'archived', updatedAt: new Date() });
        await this.audit.record({ workspaceId: row.workspaceId, actorUserId: actor, action: 'question.archived', entity: 'question', entityId: id });
        return { ok: true };
    }
    async importMany(principal, workspaceId, body) {
        const actor = userId(principal);
        await this.access.requireManager(actor, workspaceId);
        const rows = Array.isArray(body?.questions) ? body.questions : [];
        if (!rows.length)
            throw errors_1.errors.validation('فهرست سؤال‌ها خالی است.');
        if (rows.length > 500)
            throw errors_1.errors.validation('حداکثر ۵۰۰ سؤال در هر بار وارد کردن.');
        const saved = [];
        for (const row of rows) {
            const payload = this.validate(row);
            const created = await this.questions.save({ workspaceId, type: payload.type, payload, status: 'active', createdBy: actor });
            saved.push(this.view(created));
        }
        await this.audit.record({ workspaceId, actorUserId: actor, action: 'questions.imported', entity: 'question', metadata: { count: saved.length } });
        return { created: saved.length, questions: saved };
    }
    validate(input) {
        const draft = engine_1.shared.schema.normalizeQuestionDraft(input);
        const problems = engine_1.shared.schema.validateQuestionDraft(draft);
        if (problems.length)
            throw errors_1.errors.validation(problems[0], problems);
        if (input && input.id)
            draft.clientId = String(input.id).slice(0, 64);
        return draft;
    }
    view(row) {
        return { id: row.id, workspaceId: row.workspaceId, status: row.status, createdAt: row.createdAt, ...row.payload };
    }
};
exports.QuestionsController = QuestionsController;
__decorate([
    (0, common_1.Get)('workspaces/:workspaceId/questions'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('workspaceId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], QuestionsController.prototype, "list", null);
__decorate([
    (0, common_1.Post)('workspaces/:workspaceId/questions'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('workspaceId')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuestionsController.prototype, "create", null);
__decorate([
    (0, common_1.Patch)('questions/:id'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuestionsController.prototype, "update", null);
__decorate([
    (0, common_1.Delete)('questions/:id'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", Promise)
], QuestionsController.prototype, "remove", null);
__decorate([
    (0, common_1.Post)('workspaces/:workspaceId/questions/import'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('workspaceId')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuestionsController.prototype, "importMany", null);
exports.QuestionsController = QuestionsController = __decorate([
    (0, common_1.Controller)(),
    (0, common_1.UseGuards)(session_guard_1.SessionGuard),
    __param(2, (0, typeorm_1.InjectRepository)(entities_1.Question)),
    __metadata("design:paramtypes", [access_service_1.WorkspaceAccess,
        audit_service_1.AuditService,
        typeorm_2.Repository])
], QuestionsController);
