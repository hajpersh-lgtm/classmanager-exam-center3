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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AuthService = void 0;
const node_crypto_1 = __importDefault(require("node:crypto"));
const common_1 = require("@nestjs/common");
const typeorm_1 = require("@nestjs/typeorm");
const typeorm_2 = require("typeorm");
const entities_1 = require("../../database/entities");
const config_1 = require("../../config");
const errors_1 = require("../../common/errors");
const audit_service_1 = require("../audit/audit.service");
const password_1 = require("./password");
let AuthService = class AuthService {
    dataSource;
    users;
    workspaces;
    memberships;
    students;
    credentials;
    sessions;
    audit;
    constructor(dataSource, users, workspaces, memberships, students, credentials, sessions, audit) {
        this.dataSource = dataSource;
        this.users = users;
        this.workspaces = workspaces;
        this.memberships = memberships;
        this.students = students;
        this.credentials = credentials;
        this.sessions = sessions;
        this.audit = audit;
    }
    // ---------------------------------------------------------------- teachers
    async registerTeacher(input, meta) {
        const email = String(input.email || '').trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
            throw errors_1.errors.validation('ایمیل معتبر نیست.');
        if (!input.password || input.password.length < 8)
            throw errors_1.errors.validation('گذرواژه باید حداقل ۸ نویسه باشد.');
        const existing = await this.users
            .createQueryBuilder('u')
            .where('lower(u.email) = :email', { email })
            .getOne();
        if (existing)
            throw errors_1.errors.conflict('این ایمیل قبلاً ثبت شده است.');
        const slug = await this.uniqueSlug(input.workspaceName || input.name || 'workspace');
        const passwordHash = (0, password_1.hashSecret)(input.password);
        const created = await this.dataSource.transaction(async (tx) => {
            const user = await tx.save(entities_1.User, {
                name: String(input.name || '').trim() || 'معلم',
                email,
                passwordHash,
                status: 'active'
            });
            const workspace = await tx.save(entities_1.Workspace, {
                name: String(input.workspaceName || '').trim() || 'فضای کاری من',
                slug,
                type: 'teacher',
                ownerUserId: user.id,
                status: 'active'
            });
            await tx.save(entities_1.WorkspaceMembership, { workspaceId: workspace.id, userId: user.id, role: 'owner', status: 'active' });
            return { user, workspace };
        });
        await this.audit.record({
            workspaceId: created.workspace.id,
            actorUserId: created.user.id,
            action: 'auth.teacher.registered',
            entity: 'user',
            entityId: created.user.id,
            ip: meta.ip
        });
        const session = await this.issue(created.user.id, null, null, meta);
        return { user: this.publicUser(created.user), workspace: created.workspace, ...session };
    }
    async loginTeacher(input, meta) {
        const email = String(input.email || '').trim().toLowerCase();
        const user = await this.users.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
        const ok = user ? (0, password_1.verifySecret)(input.password || '', user.passwordHash) : false;
        if (!ok || !user)
            throw errors_1.errors.unauthorized('ایمیل یا گذرواژه نادرست است.');
        if (user.status !== 'active')
            throw errors_1.errors.forbidden('این حساب غیرفعال است.');
        const session = await this.issue(user.id, null, null, meta);
        await this.audit.record({ actorUserId: user.id, action: 'auth.teacher.login', entity: 'user', entityId: user.id, ip: meta.ip });
        const workspace = await this.workspaces.findOne({ where: { ownerUserId: user.id } });
        return { user: this.publicUser(user), workspace: workspace || null, ...session };
    }
    // ---------------------------------------------------------------- students
    async loginStudent(input, meta) {
        const workspaceKey = String(input.workspace || '').trim();
        const workspace = await this.workspaces.findOne({
            where: [{ slug: workspaceKey.toLowerCase() }, { slug: workspaceKey }]
        });
        const generic = errors_1.errors.unauthorized('کد دانش‌آموزی یا رمز ورود نادرست است.');
        if (!workspace || workspace.status !== 'active')
            throw generic;
        const student = await this.students.findOne({
            where: { workspaceId: workspace.id, code: String(input.code || '').trim().toUpperCase() }
        });
        if (!student || student.status !== 'active')
            throw generic;
        const credential = await this.credentials.findOne({ where: { studentId: student.id } });
        if (!credential || !(0, password_1.verifySecret)(String(input.pin || ''), credential.pinHash))
            throw generic;
        const session = await this.issue(null, student.id, null, meta);
        await this.audit.record({
            workspaceId: workspace.id,
            actorStudentId: student.id,
            action: 'auth.student.login',
            entity: 'student',
            entityId: student.id,
            ip: meta.ip
        });
        return {
            student: {
                id: student.id,
                code: student.code,
                fullName: student.fullName,
                classId: student.classId,
                workspaceId: student.workspaceId
            },
            workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
            ...session
        };
    }
    // ---------------------------------------------------------------- sessions
    async refresh(refreshToken, meta) {
        if (!refreshToken)
            throw errors_1.errors.unauthorized();
        const session = await this.sessions.findOne({ where: { refreshHash: (0, password_1.sha256)(refreshToken) } });
        if (!session)
            throw errors_1.errors.unauthorized('نشست شما معتبر نیست. دوباره وارد شوید.');
        if (session.revokedAt) {
            // A rotated/revoked refresh token came back: assume theft, kill the family.
            await this.sessions.update({ familyId: session.familyId }, { revokedAt: new Date() });
            throw errors_1.errors.unauthorized('نشست شما باطل شده است. دوباره وارد شوید.');
        }
        if (session.refreshExpiresAt.getTime() <= Date.now())
            throw errors_1.errors.unauthorized('نشست شما منقضی شده است.');
        await this.sessions.update({ id: session.id }, { revokedAt: new Date(), lastUsedAt: new Date() });
        const issued = await this.issue(session.userId, session.studentId, session.familyId, meta, session.id);
        return issued;
    }
    async logout(sessionId) {
        if (sessionId)
            await this.sessions.update({ id: sessionId }, { revokedAt: new Date() });
        return { ok: true };
    }
    async logoutEverywhere(principal) {
        if (principal.userId)
            await this.sessions.update({ userId: principal.userId }, { revokedAt: new Date() });
        if (principal.studentId)
            await this.sessions.update({ studentId: principal.studentId }, { revokedAt: new Date() });
        return { ok: true };
    }
    async changePassword(userId, currentPassword, newPassword, meta) {
        const user = await this.users.findOne({ where: { id: userId } });
        if (!user)
            throw errors_1.errors.unauthorized();
        if (!(0, password_1.verifySecret)(currentPassword || '', user.passwordHash))
            throw errors_1.errors.validation('گذرواژه فعلی نادرست است.');
        if (!newPassword || newPassword.length < 8)
            throw errors_1.errors.validation('گذرواژه جدید باید حداقل ۸ نویسه باشد.');
        await this.users.update({ id: userId }, { passwordHash: (0, password_1.hashSecret)(newPassword), updatedAt: new Date() });
        await this.sessions.update({ userId }, { revokedAt: new Date() });
        await this.audit.record({ actorUserId: userId, action: 'auth.password.changed', entity: 'user', entityId: userId, ip: meta.ip });
        return { ok: true };
    }
    async me(principal) {
        if (principal.kind === 'user' && principal.userId) {
            const user = await this.users.findOne({ where: { id: principal.userId } });
            if (!user)
                throw errors_1.errors.unauthorized();
            const memberships = await this.memberships.find({ where: { userId: user.id, status: 'active' } });
            return { kind: 'user', user: this.publicUser(user), memberships };
        }
        const student = await this.students.findOne({ where: { id: principal.studentId } });
        if (!student)
            throw errors_1.errors.unauthorized();
        return {
            kind: 'student',
            student: {
                id: student.id,
                code: student.code,
                fullName: student.fullName,
                classId: student.classId,
                workspaceId: student.workspaceId
            }
        };
    }
    // ---------------------------------------------------------------- helpers
    async issue(userId, studentId, familyId, meta, rotatedFrom = null) {
        const accessToken = (0, password_1.randomToken)(32);
        const refreshToken = (0, password_1.randomToken)(48);
        const csrfToken = (0, password_1.randomToken)(24);
        const now = Date.now();
        const expiresAt = new Date(now + config_1.config.accessTokenMinutes * 60 * 1000);
        const refreshExpiresAt = new Date(now + config_1.config.refreshTokenDays * 24 * 60 * 60 * 1000);
        await this.sessions.insert({
            familyId: familyId || node_crypto_1.default.randomUUID(),
            userId,
            studentId,
            accessHash: (0, password_1.sha256)(accessToken),
            refreshHash: (0, password_1.sha256)(refreshToken),
            rotatedFrom,
            userAgent: (meta.userAgent || '').slice(0, 400),
            ip: (meta.ip || '').slice(0, 64),
            expiresAt,
            refreshExpiresAt
        });
        return { accessToken, refreshToken, csrfToken, expiresAt };
    }
    publicUser(user) {
        return { id: user.id, name: user.name, email: user.email, status: user.status };
    }
    async uniqueSlug(name) {
        const base = String(name)
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 40) || `ws-${(0, password_1.randomToken)(4).toLowerCase()}`;
        let candidate = base;
        for (let i = 0; i < 5; i += 1) {
            const taken = await this.workspaces.findOne({ where: { slug: candidate } });
            if (!taken)
                return candidate;
            candidate = `${base}-${(0, password_1.randomToken)(2).toLowerCase()}`;
        }
        return `${base}-${Date.now().toString(36)}`;
    }
};
exports.AuthService = AuthService;
exports.AuthService = AuthService = __decorate([
    (0, common_1.Injectable)(),
    __param(1, (0, typeorm_1.InjectRepository)(entities_1.User)),
    __param(2, (0, typeorm_1.InjectRepository)(entities_1.Workspace)),
    __param(3, (0, typeorm_1.InjectRepository)(entities_1.WorkspaceMembership)),
    __param(4, (0, typeorm_1.InjectRepository)(entities_1.Student)),
    __param(5, (0, typeorm_1.InjectRepository)(entities_1.StudentCredential)),
    __param(6, (0, typeorm_1.InjectRepository)(entities_1.RefreshSession)),
    __metadata("design:paramtypes", [typeorm_2.DataSource,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        typeorm_2.Repository,
        audit_service_1.AuditService])
], AuthService);
