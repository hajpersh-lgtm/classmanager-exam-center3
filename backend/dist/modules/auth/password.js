"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.hashSecret = hashSecret;
exports.verifySecret = verifySecret;
exports.randomToken = randomToken;
exports.sha256 = sha256;
exports.studentCode = studentCode;
exports.pinValue = pinValue;
const node_crypto_1 = __importDefault(require("node:crypto"));
/**
 * Password / PIN hashing.
 *
 * scrypt (N=2^15, r=8, p=1, 64-byte key) is used instead of Argon2id: it is a
 * memory-hard KDF built into Node, so deployments need no native build step.
 * Format: scrypt$N$r$p$salt$hash — parameters travel with the hash, so they can
 * be raised later without breaking existing accounts.
 */
const N = 1 << 15;
const R = 8;
const P = 1;
const KEYLEN = 64;
function hashSecret(secret) {
    const salt = node_crypto_1.default.randomBytes(16);
    const hash = node_crypto_1.default.scryptSync(secret.normalize('NFKC'), salt, KEYLEN, { N, r: R, p: P, maxmem: 128 * 1024 * 1024 });
    return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifySecret(secret, stored) {
    if (!stored || !secret)
        return false;
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt')
        return false;
    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p))
        return false;
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    const actual = node_crypto_1.default.scryptSync(secret.normalize('NFKC'), salt, expected.length, { N: n, r, p, maxmem: 256 * 1024 * 1024 });
    return actual.length === expected.length && node_crypto_1.default.timingSafeEqual(actual, expected);
}
function randomToken(bytes = 32) {
    return node_crypto_1.default.randomBytes(bytes).toString('base64url');
}
function sha256(value) {
    return node_crypto_1.default.createHash('sha256').update(value).digest('hex');
}
/** Deterministic, low-entropy student code generator (no ambiguous characters). */
function studentCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let out = '';
    for (let i = 0; i < 6; i += 1)
        out += alphabet[node_crypto_1.default.randomInt(alphabet.length)];
    return out;
}
function pinValue() {
    return String(node_crypto_1.default.randomInt(100000, 1000000));
}
