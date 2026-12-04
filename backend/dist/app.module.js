"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AppModule = void 0;
const common_1 = require("@nestjs/common");
const typeorm_1 = require("@nestjs/typeorm");
const config_1 = require("./config");
const entities_1 = require("./database/entities");
const _1700000000000_InitialSchema_1 = require("./database/migrations/1700000000000-InitialSchema");
const audit_module_1 = require("./modules/audit/audit.module");
const auth_module_1 = require("./modules/auth/auth.module");
const workspaces_module_1 = require("./modules/workspaces/workspaces.module");
const questions_module_1 = require("./modules/questions/questions.module");
const exams_module_1 = require("./modules/exams/exams.module");
const attempts_module_1 = require("./modules/attempts/attempts.module");
const data_module_1 = require("./modules/data/data.module");
const health_controller_1 = require("./modules/health/health.controller");
let AppModule = class AppModule {
};
exports.AppModule = AppModule;
exports.AppModule = AppModule = __decorate([
    (0, common_1.Module)({
        imports: [
            typeorm_1.TypeOrmModule.forRoot({
                type: 'postgres',
                url: config_1.config.databaseUrl,
                entities: entities_1.ENTITIES,
                migrations: [_1700000000000_InitialSchema_1.InitialSchema1700000000000],
                synchronize: false,
                migrationsRun: false,
                logging: false
            }),
            audit_module_1.AuditModule,
            auth_module_1.AuthModule,
            workspaces_module_1.WorkspacesModule,
            questions_module_1.QuestionsModule,
            exams_module_1.ExamsModule,
            attempts_module_1.AttemptsModule,
            data_module_1.DataModule
        ],
        controllers: [health_controller_1.HealthController]
    })
], AppModule);
