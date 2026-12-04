"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AppDataSource = void 0;
exports.buildDataSource = buildDataSource;
require("reflect-metadata");
const typeorm_1 = require("typeorm");
const config_1 = require("../config");
const entities_1 = require("./entities");
const _1700000000000_InitialSchema_1 = require("./migrations/1700000000000-InitialSchema");
function buildDataSource(url = config_1.config.databaseUrl) {
    return new typeorm_1.DataSource({
        type: 'postgres',
        url,
        entities: entities_1.ENTITIES,
        migrations: [_1700000000000_InitialSchema_1.InitialSchema1700000000000],
        synchronize: false,
        logging: false
    });
}
exports.AppDataSource = buildDataSource();
