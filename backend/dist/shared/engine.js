"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.shared = void 0;
/*
 * The grading and validation rules of the standalone app live in src/core and
 * are plain UMD scripts. The backend loads those exact files so the official
 * score is produced by the same engine the UI has always used — one source of
 * truth, no duplicated scoring logic.
 */
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
function resolveRepoRoot() {
    const candidates = [
        process.env.CMEC_REPO_ROOT,
        process.cwd(),
        node_path_1.default.resolve(process.cwd(), '..'),
        node_path_1.default.resolve(__dirname, '../../..'),
        node_path_1.default.resolve(__dirname, '../..')
    ].filter(Boolean);
    for (const candidate of candidates) {
        if (node_fs_1.default.existsSync(node_path_1.default.join(candidate, 'src', 'core', 'grading.js')))
            return candidate;
    }
    throw new Error('Shared exam engine not found (src/core/grading.js). Set CMEC_REPO_ROOT.');
}
const repoRoot = resolveRepoRoot();
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(node_path_1.default.join(repoRoot, 'src', 'core', 'util.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(node_path_1.default.join(repoRoot, 'src', 'core', 'schema.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const grading = require(node_path_1.default.join(repoRoot, 'src', 'core', 'grading.js'));
const CM = globalThis.CM;
exports.shared = {
    grading,
    util: CM.util,
    schema: CM.schema,
    repoRoot
};
