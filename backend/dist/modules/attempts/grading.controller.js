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
exports.GradingController = void 0;
const common_1 = require("@nestjs/common");
const session_guard_1 = require("../auth/session.guard");
const principal_1 = require("../../common/principal");
const errors_1 = require("../../common/errors");
const attempts_service_1 = require("./attempts.service");
function teacherId(principal) {
    if (principal.kind !== 'user')
        throw errors_1.errors.forbidden('این بخش مخصوص معلمان است.');
    return principal.userId;
}
let GradingController = class GradingController {
    service;
    constructor(service) {
        this.service = service;
    }
    submissions(principal, examId) {
        return this.service.listSubmissions(teacherId(principal), examId);
    }
    submission(principal, attemptId) {
        return this.service.getSubmission(teacherId(principal), attemptId);
    }
    grade(principal, attemptId, body) {
        return this.service.grade(teacherId(principal), attemptId, body?.scores || {}, body?.feedback);
    }
    finalize(principal, attemptId) {
        return this.service.finalize(teacherId(principal), attemptId);
    }
    release(principal, attemptId) {
        return this.service.release(teacherId(principal), attemptId);
    }
    report(principal, examId) {
        return this.service.report(teacherId(principal), examId);
    }
};
exports.GradingController = GradingController;
__decorate([
    (0, common_1.Get)('exams/:examId/submissions'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('examId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], GradingController.prototype, "submissions", null);
__decorate([
    (0, common_1.Get)('submissions/:attemptId'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('attemptId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], GradingController.prototype, "submission", null);
__decorate([
    (0, common_1.Patch)('submissions/:attemptId/grade'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('attemptId')),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", void 0)
], GradingController.prototype, "grade", null);
__decorate([
    (0, common_1.Post)('submissions/:attemptId/finalize'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('attemptId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], GradingController.prototype, "finalize", null);
__decorate([
    (0, common_1.Post)('submissions/:attemptId/release'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('attemptId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], GradingController.prototype, "release", null);
__decorate([
    (0, common_1.Get)('exams/:examId/report'),
    __param(0, (0, principal_1.CurrentPrincipal)()),
    __param(1, (0, common_1.Param)('examId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], GradingController.prototype, "report", null);
exports.GradingController = GradingController = __decorate([
    (0, common_1.Controller)(),
    (0, common_1.UseGuards)(session_guard_1.SessionGuard),
    __metadata("design:paramtypes", [attempts_service_1.AttemptsService])
], GradingController);
