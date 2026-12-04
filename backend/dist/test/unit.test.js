"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_test_1 = __importDefault(require("node:test"));
const strict_1 = __importDefault(require("node:assert/strict"));
const password_1 = require("../modules/auth/password");
const rate_limit_1 = require("../modules/auth/rate-limit");
const engine_1 = require("../shared/engine");
(0, node_test_1.default)('password hashing: scrypt hashes are salted, verifiable and never plaintext', () => {
    const first = (0, password_1.hashSecret)('Secret12345');
    const second = (0, password_1.hashSecret)('Secret12345');
    strict_1.default.notEqual(first, second, 'two hashes of the same password must differ (unique salt)');
    strict_1.default.ok(first.startsWith('scrypt$'));
    strict_1.default.ok(!first.includes('Secret12345'));
    strict_1.default.equal((0, password_1.verifySecret)('Secret12345', first), true);
    strict_1.default.equal((0, password_1.verifySecret)('wrong', first), false);
    strict_1.default.equal((0, password_1.verifySecret)('', first), false);
    strict_1.default.equal((0, password_1.verifySecret)('x', null), false);
    strict_1.default.equal((0, password_1.verifySecret)('x', 'garbage'), false);
});
(0, node_test_1.default)('student codes and PINs are generated, not hardcoded', () => {
    const codes = new Set(Array.from({ length: 20 }, () => (0, password_1.studentCode)()));
    strict_1.default.ok(codes.size > 15);
    for (const code of codes)
        strict_1.default.match(code, /^[A-Z2-9]{6}$/);
    const pin = (0, password_1.pinValue)();
    strict_1.default.match(pin, /^\d{6}$/);
});
(0, node_test_1.default)('rate limiter blocks after the configured number of attempts and resets', () => {
    const limiter = new rate_limit_1.RateLimiter(2, 60_000);
    limiter.hit('k');
    limiter.hit('k');
    strict_1.default.throws(() => limiter.hit('k'));
    limiter.reset('k');
    limiter.hit('k');
});
(0, node_test_1.default)('shared grading engine preserves v1.3/v1.4 rules for all eight types', () => {
    const g = engine_1.shared.grading;
    const settings = engine_1.shared.schema.defaultGradingSettings();
    strict_1.default.equal(g.gradeAnswer({ type: 'mcq', options: ['a', 'b'], correct: 1, points: 2 }, 1, settings).earned, 2);
    strict_1.default.equal(g.gradeAnswer({ type: 'mcq', options: ['a', 'b'], correct: 1, points: 2 }, 0, settings).earned, 0);
    strict_1.default.equal(g.gradeAnswer({ type: 'multi', options: ['a', 'b', 'c'], correctIndexes: [0, 2], points: 3 }, [2, 0], settings).earned, 3);
    strict_1.default.equal(g.gradeAnswer({ type: 'multi', options: ['a', 'b', 'c'], correctIndexes: [0, 2], points: 3 }, [0], settings).earned, 0);
    strict_1.default.equal(g.gradeAnswer({ type: 'tf', correct: true, points: 1 }, true, settings).earned, 1);
    strict_1.default.equal(g.gradeAnswer({ type: 'tf', correct: true, points: 1 }, false, settings).earned, 0);
    strict_1.default.equal(g.gradeAnswer({ type: 'essay', points: 5 }, 'text', settings).requiresManual, true);
    strict_1.default.equal(g.gradeAnswer({ type: 'fill', acceptedAnswers: ['تهران'], points: 1 }, ' تهران ', settings).earned, 1);
    const matching = {
        type: 'matching',
        points: 4,
        pairs: [
            { id: 'a', left: 'A', right: '1' },
            { id: 'b', left: 'B', right: '2' }
        ]
    };
    strict_1.default.equal(g.gradeAnswer(matching, { a: 'a' }, settings).earned, 2);
    strict_1.default.equal(g.gradeAnswer(matching, { a: 'a', b: 'b' }, settings).earned, 4);
    strict_1.default.equal(g.gradeAnswer({ type: 'numeric', numericAnswer: 10, tolerance: 0.5, points: 2 }, '10.4', settings).earned, 2);
    strict_1.default.equal(g.gradeAnswer({ type: 'numeric', numericAnswer: 10, tolerance: 0.5, points: 2 }, '11', settings).earned, 0);
    strict_1.default.equal(g.gradeAnswer({ type: 'short', acceptedAnswers: ['پایتخت'], points: 1 }, 'پایتخت', settings).earned, 1);
    strict_1.default.equal(g.gradeAnswer({ type: 'short', acceptedAnswers: [], points: 1 }, 'anything', settings).requiresManual, true);
    strict_1.default.equal(g.gradeAnswer({ type: 'short', acceptedAnswers: [], points: 1 }, 'anything', settings).earned, 0);
});
