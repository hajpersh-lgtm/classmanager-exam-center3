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
exports.SessionGuard = void 0;
const common_1 = require("@nestjs/common");
const typeorm_1 = require("typeorm");
const entities_1 = require("../../database/entities");
const password_1 = require("./password");
const errors_1 = require("../../common/errors");
const ACCESS_COOKIE = 'cmec_at';
const CSRF_COOKIE = 'cmec_csrf';
/**
 * Resolves the caller from a bearer token or the httpOnly access cookie, then
 * verifies the session against the database. Role and identity always come from
 * the server — a role flag in the browser is never consulted.
 *
 * Only the DataSource is injected so the guard can be used by any module.
 */
let SessionGuard = class SessionGuard {
    dataSource;
    constructor(dataSource) {
        this.dataSource = dataSource;
    }
    async canActivate(context) {
        const req = context.switchToHttp().getRequest();
        const header = req.headers.authorization || '';
        const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
        const cookieToken = req.cookies ? req.cookies[ACCESS_COOKIE] : '';
        const token = bearer || cookieToken;
        if (!token)
            throw errors_1.errors.unauthorized();
        if (!bearer && this.isMutating(req)) {
            const headerCsrf = String(req.headers['x-csrf-token'] || '');
            const cookieCsrf = String(req.cookies ? req.cookies[CSRF_COOKIE] || '' : '');
            if (!headerCsrf || !cookieCsrf || headerCsrf !== cookieCsrf) {
                throw errors_1.errors.forbidden('توکن محافظت CSRF معتبر نیست. صفحه را دوباره بارگذاری کنید.');
            }
        }
        const sessions = this.dataSource.getRepository(entities_1.RefreshSession);
        const session = await sessions.findOne({ where: { accessHash: (0, password_1.sha256)(token) } });
        if (!session || session.revokedAt || session.expiresAt.getTime() <= Date.now()) {
            throw errors_1.errors.unauthorized('نشست شما منقضی شده است. دوباره وارد شوید.');
        }
        if (session.userId) {
            const user = await this.dataSource.getRepository(entities_1.User).findOne({ where: { id: session.userId } });
            if (!user || user.status !== 'active')
                throw errors_1.errors.unauthorized('حساب کاربری فعال نیست.');
            req.principal = { kind: 'user', userId: user.id, sessionId: session.id };
        }
        else if (session.studentId) {
            const student = await this.dataSource.getRepository(entities_1.Student).findOne({ where: { id: session.studentId } });
            if (!student || student.status !== 'active')
                throw errors_1.errors.unauthorized('حساب دانش‌آموز فعال نیست.');
            req.principal = {
                kind: 'student',
                studentId: student.id,
                workspaceId: student.workspaceId,
                sessionId: session.id
            };
        }
        else {
            throw errors_1.errors.unauthorized();
        }
        await sessions.update({ id: session.id }, { lastUsedAt: new Date() });
        return true;
    }
    isMutating(req) {
        return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    }
};
exports.SessionGuard = SessionGuard;
exports.SessionGuard = SessionGuard = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [typeorm_1.DataSource])
], SessionGuard);
