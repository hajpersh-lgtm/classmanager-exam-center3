"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.TEST_DB = void 0;
exports.prepareDatabase = prepareDatabase;
exports.startApp = startApp;
exports.api = api;
exports.uniqueEmail = uniqueEmail;
const common_1 = require("@nestjs/common");
const core_1 = require("@nestjs/core");
const cookie_parser_1 = __importDefault(require("cookie-parser"));
const typeorm_1 = require("typeorm");
const app_module_1 = require("../app.module");
const errors_1 = require("../common/errors");
const data_source_1 = require("../database/data-source");
exports.TEST_DB = process.env.DATABASE_URL_TEST || 'postgres://cmec@localhost:55432/cmec_test';
async function prepareDatabase() {
    const dataSource = (0, data_source_1.buildDataSource)(exports.TEST_DB);
    await dataSource.initialize();
    await dataSource.runMigrations({ transaction: 'each' });
    await dataSource.destroy();
}
async function startApp() {
    process.env.DATABASE_URL = exports.TEST_DB;
    const app = await core_1.NestFactory.create(app_module_1.AppModule, { logger: false });
    app.setGlobalPrefix('api/v1');
    app.use((0, cookie_parser_1.default)());
    app.useGlobalPipes(new common_1.ValidationPipe({ transform: true, whitelist: false }));
    app.useGlobalFilters(new errors_1.ApiExceptionFilter());
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const base = url.replace('[::1]', '127.0.0.1') + '/api/v1';
    return { app, base, dataSource: app.get(typeorm_1.DataSource) };
}
async function api(ctx, method, path, body, token) {
    const res = await fetch(ctx.base + path, {
        method,
        headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let parsed = null;
    try {
        parsed = text ? JSON.parse(text) : null;
    }
    catch {
        parsed = text;
    }
    return { status: res.status, body: parsed };
}
function uniqueEmail(prefix = 'teacher') {
    return `${prefix}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}@example.com`;
}
