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
exports.WorkspaceAccess = void 0;
const common_1 = require("@nestjs/common");
const typeorm_1 = require("@nestjs/typeorm");
const typeorm_2 = require("typeorm");
const entities_1 = require("../../database/entities");
const errors_1 = require("../../common/errors");
/**
 * The single gate for tenant boundaries. Every workspace-scoped operation calls
 * this before touching a record; nothing relies on the client sending the right
 * workspace id.
 */
let WorkspaceAccess = class WorkspaceAccess {
    workspaces;
    memberships;
    constructor(workspaces, memberships) {
        this.workspaces = workspaces;
        this.memberships = memberships;
    }
    async listForUser(userId) {
        const memberships = await this.memberships.find({ where: { userId, status: 'active' } });
        const ids = memberships.map((m) => m.workspaceId);
        const owned = await this.workspaces.find({ where: { ownerUserId: userId, status: 'active' } });
        const ownedIds = owned.map((w) => w.id);
        const all = Array.from(new Set([...ids, ...ownedIds]));
        if (!all.length)
            return [];
        const workspaces = await this.workspaces.findByIds(all);
        return workspaces.map((workspace) => ({
            ...workspace,
            role: workspace.ownerUserId === userId
                ? 'owner'
                : memberships.find((m) => m.workspaceId === workspace.id)?.role || 'teacher'
        }));
    }
    async requireMember(userId, workspaceId) {
        const workspace = await this.workspaces.findOne({ where: { id: workspaceId } });
        if (!workspace)
            throw errors_1.errors.notFound('فضای کاری پیدا نشد.');
        if (workspace.ownerUserId === userId)
            return { workspace, role: 'owner' };
        const membership = await this.memberships.findOne({ where: { workspaceId, userId, status: 'active' } });
        if (!membership)
            throw errors_1.errors.forbidden('به این فضای کاری دسترسی ندارید.');
        return { workspace, role: membership.role };
    }
    async requireManager(userId, workspaceId) {
        const ctx = await this.requireMember(userId, workspaceId);
        if (!['owner', 'teacher'].includes(ctx.role))
            throw errors_1.errors.forbidden('این عملیات نیازمند دسترسی مدیریتی است.');
        return ctx;
    }
    /** A student may only ever act inside their own workspace. */
    requireStudentWorkspace(studentWorkspaceId, workspaceId) {
        if (studentWorkspaceId !== workspaceId)
            throw errors_1.errors.forbidden();
    }
};
exports.WorkspaceAccess = WorkspaceAccess;
exports.WorkspaceAccess = WorkspaceAccess = __decorate([
    (0, common_1.Injectable)(),
    __param(0, (0, typeorm_1.InjectRepository)(entities_1.Workspace)),
    __param(1, (0, typeorm_1.InjectRepository)(entities_1.WorkspaceMembership)),
    __metadata("design:paramtypes", [typeorm_2.Repository,
        typeorm_2.Repository])
], WorkspaceAccess);
