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
exports.StudentAttemptsController = void 0;
const common_1 = require("@nestjs/common");
const session_guard_1 = require("../auth/session.guard");
const principal_1 = require("../../common/principal");
const errors_1 = require("../../common/errors");
const attempts_service_1 = require("./attempts.service");
function studentId(principal) {
    if (principal.kind !== 'student')
        throw errors_1.errors.forbidden('این بخش مخصوص دانش‌آموزان است.');
    return principal.studentId;
}
let StudentAttemptsController = class StudentAttemptsController {
    service;
    constructor(service) {
        this.service = service;
    }
    assignments(principal) {
        return this.service.listStudentAssignments(studentId(principal));
    }
    start(principal, assignmentId) {
        return this.service.start(studentId(principal), assignmentId);
    }
    get(principal, attemptId) {
        return this.service.getAttempt(studentId(principal), attemptId);
    }
    saveAnswer(principal, attemptId, questionId, body) {
        return this.service.saveAnswer(studentId(principal), attemptId, questionId, body?.answer);
    }
    flag(principal, attemptId, body) {
        return this.service.setFlag(studentId(principal), attemptId, String(body?.questionId || ''), body?.flagged === true);
    }
    submit(principal, attemptId) {
        return this.service.submit(studentId(principal), attemptId);
    }
    result(principal, attemptId) {
        return this.service.getResult(studentId(principal), attemptId);
    }
};
exports.StudentAttemptsController = StudentAttemptsController;
__decorate([
    (0, common_1.Get)('assignments'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object]),
    __metadata("design:returntype", void 0)
], StudentAttemptsController.prototype, "assignments", null);
__decorate([
    (0, common_1.Post)('assignments/:assignmentId/start'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('assignmentId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], StudentAttemptsController.prototype, "start", null);
__decorate([
    (0, common_1.Get)('attempts/:attemptId'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('attemptId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], StudentAttemptsController.prototype, "get", null);
__decorate([
    (0, common_1.Put)('attempts/:attemptId/answers/:questionId'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('attemptId')),
    __param(2, (0, common_1.Param)('questionId')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, String, Object]),
    __metadata("design:returntype", void 0)
], StudentAttemptsController.prototype, "saveAnswer", null);
__decorate([
    (0, common_1.Post)('attempts/:attemptId/flag'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('attemptId')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", void 0)
], StudentAttemptsController.prototype, "flag", null);
__decorate([
    (0, common_1.Post)('attempts/:attemptId/submit'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('attemptId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], StudentAttemptsController.prototype, "submit", null);
__decorate([
    (0, common_1.Get)('attempts/:attemptId/result'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('attemptId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], StudentAttemptsController.prototype, "result", null);
exports.StudentAttemptsController = StudentAttemptsController = __decorate([
    (0, common_1.Controller)('student'),
    (0, common_1.UseGuards)(session_guard_1.SessionGuard),
    __metadata("design:paramtypes", [attempts_service_1.AttemptsService])
], StudentAttemptsController);
