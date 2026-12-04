"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
require("reflect-metadata");
const core_1 = require("@nestjs/core");
const common_1 = require("@nestjs/common");
const cookie_parser_1 = __importDefault(require("cookie-parser"));
const helmet_1 = __importDefault(require("helmet"));
const app_module_1 = require("./app.module");
const errors_1 = require("./common/errors");
const config_1 = require("./config");
async function bootstrap() {
    (0, config_1.assertConfig)();
    const app = await core_1.NestFactory.create(app_module_1.AppModule, { bodyParser: true });
    app.setGlobalPrefix('api/v1');
    app.use((0, helmet_1.default)({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
    app.use((0, cookie_parser_1.default)());
    app.useGlobalPipes(new common_1.ValidationPipe({ transform: true, whitelist: false }));
    app.useGlobalFilters(new errors_1.ApiExceptionFilter());
    const origins = config_1.config.appOrigin.split(',').map((value) => value.trim()).filter(Boolean);
    app.enableCors({
        origin: origins.length ? origins : false,
        credentials: true,
        methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token']
    });
    const express = app.getHttpAdapter().getInstance();
    express.get('/health', (_req, res) => res.json({ status: 'ok', version: config_1.config.version }));
    if (config_1.config.trustProxy)
        express.set('trust proxy', 1);
    await app.listen(config_1.config.port, '0.0.0.0');
    // eslint-disable-next-line no-console
    console.log(`ClassManager Exam Center API ${config_1.config.version} on :${config_1.config.port} (${config_1.config.nodeEnv})`);
}
bootstrap();
