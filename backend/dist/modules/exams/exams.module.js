"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ExamsModule = void 0;
const common_1 = require("@nestjs/common");
const typeorm_1 = require("@nestjs/typeorm");
const entities_1 = require("../../database/entities");
const audit_module_1 = require("../audit/audit.module");
const workspaces_module_1 = require("../workspaces/workspaces.module");
const exams_controller_1 = require("./exams.controller");
const assignments_controller_1 = require("./assignments.controller");
let ExamsModule = class ExamsModule {
};
exports.ExamsModule = ExamsModule;
exports.ExamsModule = ExamsModule = __decorate([
    (0, common_1.Module)({
        imports: [
            typeorm_1.TypeOrmModule.forFeature([entities_1.Exam, entities_1.ExamQuestion, entities_1.Question, entities_1.ExamAttempt, entities_1.ExamAssignment, entities_1.ClassRoom, entities_1.Student]),
            audit_module_1.AuditModule,
            workspaces_module_1.WorkspacesModule
        ],
        controllers: [exams_controller_1.ExamsController, assignments_controller_1.AssignmentsController]
    })
], ExamsModule);
