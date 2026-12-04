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
exports.AuthController = void 0;
const common_1 = require("@nestjs/common");
const class_validator_1 = require("class-validator");
const config_1 = require("../../config");
const principal_1 = require("../../common/principal");
const session_guard_1 = require("./session.guard");
const auth_service_1 = require("./auth.service");
const rate_limit_1 = require("./rate-limit");
const password_1 = require("./password");
class RegisterTeacherDto {
    name;
    email;
    password;
    workspaceName;
}
__decorate([
    (0, class_validator_1.IsString)(),
    (0, class_validator_1.Length)(2, 160),
    __metadata("design:type", String)
], RegisterTeacherDto.prototype, "name", void 0);
__decorate([
    (0, class_validator_1.IsEmail)(),
    __metadata("design:type", String)
], RegisterTeacherDto.prototype, "email", void 0);
__decorate([
    (0, class_validator_1.IsString)(),
    (0, class_validator_1.MinLength)(8),
    __metadata("design:type", String)
], RegisterTeacherDto.prototype, "password", void 0);
__decorate([
    (0, class_validator_1.IsOptional)(),
    (0, class_validator_1.IsString)(),
    (0, class_validator_1.Length)(2, 160),
    __metadata("design:type", String)
], RegisterTeacherDto.prototype, "workspaceName", void 0);
class TeacherLoginDto {
    email;
    password;
}
__decorate([
    (0, class_validator_1.IsEmail)(),
    __metadata("design:type", String)
], TeacherLoginDto.prototype, "email", void 0);
__decorate([
    (0, class_validator_1.IsString)(),
    __metadata("design:type", String)
], TeacherLoginDto.prototype, "password", void 0);
class StudentLoginDto {
    workspace;
    code;
    pin;
}
__decorate([
    (0, class_validator_1.IsString)(),
    __metadata("design:type", String)
], StudentLoginDto.prototype, "workspace", void 0);
__decorate([
    (0, class_validator_1.IsString)(),
    __metadata("design:type", String)
], StudentLoginDto.prototype, "code", void 0);
__decorate([
    (0, class_validator_1.IsString)(),
    __metadata("design:type", String)
], StudentLoginDto.prototype, "pin", void 0);
class RefreshDto {
    refreshToken;
}
__decorate([
    (0, class_validator_1.IsOptional)(),
    (0, class_validator_1.IsString)(),
    __metadata("design:type", String)
], RefreshDto.prototype, "refreshToken", void 0);
class ChangePasswordDto {
    currentPassword;
    newPassword;
}
__decorate([
    (0, class_validator_1.IsString)(),
    __metadata("design:type", String)
], ChangePasswordDto.prototype, "currentPassword", void 0);
__decorate([
    (0, class_validator_1.IsString)(),
    (0, class_validator_1.MinLength)(8),
    __metadata("design:type", String)
], ChangePasswordDto.prototype, "newPassword", void 0);
function meta(req) {
    return { ip: req.ip || req.socket?.remoteAddress || '', userAgent: req.headers['user-agent'] || '' };
}
let AuthController = class AuthController {
    auth;
    constructor(auth) {
        this.auth = auth;
    }
    async register(dto, req, res) {
        rate_limit_1.loginLimiter.hit(`register:${meta(req).ip}`);
        const result = await this.auth.registerTeacher(dto, meta(req));
        return this.finish(res, result);
    }
    async teacherLogin(dto, req, res) {
        const key = `teacher:${meta(req).ip}:${String(dto.email || '').toLowerCase()}`;
        rate_limit_1.loginLimiter.hit(key);
        const result = await this.auth.loginTeacher(dto, meta(req));
        rate_limit_1.loginLimiter.reset(key);
        return this.finish(res, result);
    }
    async studentLogin(dto, req, res) {
        const key = `student:${meta(req).ip}:${String(dto.workspace || '').toLowerCase()}:${String(dto.code || '').toUpperCase()}`;
        rate_limit_1.loginLimiter.hit(key);
        const result = await this.auth.loginStudent(dto, meta(req));
        rate_limit_1.loginLimiter.reset(key);
        return this.finish(res, result);
    }
    async refresh(dto, req, res) {
        const token = dto.refreshToken || (req.cookies ? req.cookies.cmec_rt : '');
        const result = await this.auth.refresh(token, meta(req));
        return this.finish(res, result);
    }
    async logout(principal, res) {
        await this.auth.logout(principal.sessionId);
        this.clearCookies(res);
        return { ok: true };
    }
    async logoutAll(principal, res) {
        await this.auth.logoutEverywhere({ userId: principal.kind === 'user' ? principal.userId : undefined, studentId: principal.kind === 'student' ? principal.studentId : undefined });
        this.clearCookies(res);
        return { ok: true };
    }
    async changePassword(principal, dto, req) {
        if (principal.kind !== 'user')
            throw new Error('only teachers change passwords');
        return this.auth.changePassword(principal.userId, dto.currentPassword, dto.newPassword, meta(req));
    }
    async me(principal, res) {
        // A fresh CSRF token is issued on every session read, so a page reload
        // always has a usable double-submit token even if the readable cookie was
        // dropped by a proxy.
        const csrfToken = (0, password_1.randomToken)(24);
        res.cookie('cmec_csrf', csrfToken, { httpOnly: false, sameSite: 'lax', secure: config_1.config.isProd, path: '/' });
        return { ...(await this.auth.me(principal)), csrfToken };
    }
    finish(res, result) {
        const secure = config_1.config.isProd;
        res.cookie('cmec_at', result.accessToken, {
            httpOnly: true,
            sameSite: 'lax',
            secure,
            path: '/',
            expires: result.expiresAt
        });
        res.cookie('cmec_rt', result.refreshToken, {
            httpOnly: true,
            sameSite: 'lax',
            secure,
            path: '/api/v1/auth',
            maxAge: config_1.config.refreshTokenDays * 24 * 60 * 60 * 1000
        });
        res.cookie('cmec_csrf', result.csrfToken, {
            httpOnly: false,
            sameSite: 'lax',
            secure,
            path: '/'
        });
        return {
            accessToken: result.accessToken,
            refreshToken: result.refreshToken,
            csrfToken: result.csrfToken,
            expiresAt: result.expiresAt,
            ...(result.user ? { user: result.user } : {}),
            ...(result.student ? { student: result.student } : {}),
            ...(result.workspace !== undefined ? { workspace: result.workspace } : {})
        };
    }
    clearCookies(res) {
        res.clearCookie('cmec_at', { path: '/' });
        res.clearCookie('cmec_rt', { path: '/api/v1/auth' });
        res.clearCookie('cmec_csrf', { path: '/' });
    }
};
exports.AuthController = AuthController;
__decorate([
    (0, common_1.Post)('teacher/register'),
    __param(0, (0, common_1.Body)()),
    __param(1, (0, common_1.Req)()),
    __param(2, (0, common_1.Res)({ passthrough: true })),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [RegisterTeacherDto, Object, Object]),
    __metadata("design:returntype", Promise)
], AuthController.prototype, "register", null);
__decorate([
    (0, common_1.Post)('teacher/login'),
    __param(0, (0, common_1.Body)()),
    __param(1, (0, common_1.Req)()),
    __param(2, (0, common_1.Res)({ passthrough: true })),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [TeacherLoginDto, Object, Object]),
    __metadata("design:returntype", Promise)
], AuthController.prototype, "teacherLogin", null);
__decorate([
    (0, common_1.Post)('student/login'),
    __param(0, (0, common_1.Body)()),
    __param(1, (0, common_1.Req)()),
    __param(2, (0, common_1.Res)({ passthrough: true })),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [StudentLoginDto, Object, Object]),
    __metadata("design:returntype", Promise)
], AuthController.prototype, "studentLogin", null);
__decorate([
    (0, common_1.Post)('refresh'),
    __param(0, (0, common_1.Body)()),
    __param(1, (0, common_1.Req)()),
    __param(2, (0, common_1.Res)({ passthrough: true })),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [RefreshDto, Object, Object]),
    __metadata("design:returntype", Promise)
], AuthController.prototype, "refresh", null);
__decorate([
    (0, common_1.UseGuards)(session_guard_1.SessionGuard),
    (0, common_1.Post)('logout'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Res)({ passthrough: true })),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, Object]),
    __metadata("design:returntype", Promise)
], AuthController.prototype, "logout", null);
__decorate([
    (0, common_1.UseGuards)(session_guard_1.SessionGuard),
    (0, common_1.Post)('logout-all'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Res)({ passthrough: true })),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, Object]),
    __metadata("design:returntype", Promise)
], AuthController.prototype, "logoutAll", null);
__decorate([
    (0, common_1.UseGuards)(session_guard_1.SessionGuard),
    (0, common_1.Post)('password'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Body)()),
    __param(2, (0, common_1.Req)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, ChangePasswordDto, Object]),
    __metadata("design:returntype", Promise)
], AuthController.prototype, "changePassword", null);
__decorate([
    (0, common_1.UseGuards)(session_guard_1.SessionGuard),
    (0, common_1.Get)('me'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Res)({ passthrough: true })),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, Object]),
    __metadata("design:returntype", Promise)
], AuthController.prototype, "me", null);
exports.AuthController = AuthController = __decorate([
    (0, common_1.Controller)('auth'),
    __metadata("design:paramtypes", [auth_service_1.AuthService])
], AuthController);
