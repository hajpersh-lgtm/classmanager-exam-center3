import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Client } from 'pg';
import { buildDataSource } from '../database/data-source';
import {
  decryptCredentialSecret,
  encryptCredentialSecret
} from '../modules/content-studio/content-studio-credential-crypto';

/**
 * `rotate-content-studio-credentials` — command-line coverage.
 *
 * These tests run the compiled CLI as a real child process, so they exercise
 * the argument parser the operator actually invokes, not a copy of it. An
 * invalid `--limit` must be rejected before the DataSource exists: that is
 * proven twice — against a database address nothing listens on (the process
 * must fail on the flag, never on a connection) and against a real, seeded
 * database (no row may change).
 *
 * Every secret below is an obvious fixture. Nothing here uses a provider key,
 * and no assertion ever prints key material or ciphertext.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.NATIONAL_CODE_ENC_KEY =
  process.env.NATIONAL_CODE_ENC_KEY || 'rotation-cli-national-code-encryption-key-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_rotate_cli_${process.pid}_${randomBytes(3).toString('hex')}_test`;
/** Nothing listens on port 1: a connection attempt there fails immediately. */
const UNREACHABLE_URL = 'postgres://rotation_cli@127.0.0.1:1/cmec_rotate_cli_unreachable_test';

const CLI = path.join(__dirname, '..', 'database', 'rotate-content-studio-credentials.js');

const OLD_KEY = 'rotation-cli-old-dedicated-key-0123456789';
const NEW_KEY = 'rotation-cli-new-dedicated-key-9876543210';
const ROW_COUNT = 12;
const SECRETS = Array.from({ length: ROW_COUNT }, (_, index) => `rotation-cli-fixture-secret-${index}-never-leak`);

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** The active key is the new one; the old key is retained for decryption only. */
function cliEnv(url: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DATABASE_URL: url,
    DATABASE_URL_TEST: url,
    AI_CONTENT_CREDENTIAL_ENC_KEY: NEW_KEY,
    AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION: 'v2',
    AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS: `v1:${OLD_KEY}`,
    CMEC_ROTATE_CONFIRM: ''
  };
}

async function withCredentialKey<T>(key: string, version: string, fn: () => T): Promise<T> {
  const saved = {
    key: process.env.AI_CONTENT_CREDENTIAL_ENC_KEY,
    version: process.env.AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION,
    previous: process.env.AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS
  };
  process.env.AI_CONTENT_CREDENTIAL_ENC_KEY = key;
  process.env.AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION = version;
  delete process.env.AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS;
  try {
    return fn();
  } finally {
    for (const [name, value] of [
      ['AI_CONTENT_CREDENTIAL_ENC_KEY', saved.key],
      ['AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION', saved.version],
      ['AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS', saved.previous]
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

interface StoredRow {
  id: string;
  encrypted_secret: string;
  secret_key_version: string;
}

test('rotation CLI validates --limit before it touches the database', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (error: any) {
    await admin.end();
    if (error?.code === '42P04') return;
    t.skip(`cannot create a test database (${error?.code || error?.message})`);
    return;
  }
  await admin.end();

  const dataSource = buildDataSource(testUrl);
  await dataSource.initialize();
  await dataSource.runMigrations({ transaction: 'each' });
  await dataSource.destroy();

  const db = new Client({ connectionString: testUrl });
  await db.connect();
  const plaintextById = new Map<string, string>();

  try {
    for (let index = 0; index < ROW_COUNT; index += 1) {
      const ciphertext = await withCredentialKey(OLD_KEY, 'v1', () => encryptCredentialSecret(SECRETS[index]).ciphertext);
      const inserted = await db.query(
        `INSERT INTO ai_content_provider_credentials
           (display_name, provider_key, encrypted_secret, secret_key_version, secret_hint,
            status, is_active, quota_status, created_at, updated_at)
         VALUES ($1, 'gemini', $2, 'v1', '••••1234', 'unverified', false, 'unknown', now(), now())
         RETURNING id`,
        [`rotation cli fixture ${index}`, ciphertext]
      );
      plaintextById.set(String(inserted.rows[0].id), SECRETS[index]);
    }

    const snapshot = async (): Promise<StoredRow[]> => {
      const rows = await db.query(
        `SELECT id::text AS id, encrypted_secret, secret_key_version
           FROM ai_content_provider_credentials
          ORDER BY id`
      );
      return rows.rows;
    };
    const versions = (rows: StoredRow[]) => rows.map((row) => row.secret_key_version).join(',');

    // 1. Invalid budgets: rejected on the flag, before any connection is made.
    const invalidArgs: Array<{ label: string; args: string[] }> = [
      { label: '--limit 0', args: ['--limit', '0'] },
      { label: '--limit -1', args: ['--limit', '-1'] },
      { label: '--limit 1.5', args: ['--limit', '1.5'] },
      { label: '--limit abc', args: ['--limit', 'abc'] },
      { label: '--limit with no value', args: ['--limit'] },
      { label: '--limit --yes', args: ['--limit', '--yes'] },
      { label: 'repeated --limit', args: ['--limit', '5', '--limit', '6'] },
      { label: '--limit above the safe range', args: ['--limit', '100001'] },
      { label: '--limit above the largest safe integer', args: ['--limit', '99999999999999999999'] },
      { label: '--limit=N', args: ['--limit=5'] }
    ];

    await t.test('an invalid --limit never reaches the database', async () => {
      for (const item of invalidArgs) {
        const result = await runCli(item.args, cliEnv(UNREACHABLE_URL));
        assert.notEqual(result.code, 0, `${item.label} must exit non-zero`);
        assert.match(result.stderr, /--limit/, `${item.label} must name the flag`);
        assert.equal(result.stdout.trim(), '', `${item.label} must not print a rotation report`);
        assert.doesNotMatch(result.stderr, /ECONNREFUSED|connect|Credential key rotation failed/i, `${item.label} must fail before connecting`);
      }
    });

    await t.test('an invalid --limit leaves every stored row untouched', async () => {
      const before = await snapshot();
      for (const item of invalidArgs) {
        const result = await runCli(item.args, cliEnv(testUrl));
        assert.notEqual(result.code, 0, `${item.label} must exit non-zero`);
        assert.match(result.stderr, /--limit/, `${item.label} must name the flag`);
        assert.equal(result.stdout.trim(), '', `${item.label} must not print a rotation report`);
      }
      const after = await snapshot();
      assert.deepEqual(after, before, 'no ciphertext, version or row may change');
      assert.equal(versions(after), Array(ROW_COUNT).fill('v1').join(','));
    });

    // 2. A run without --limit still covers the whole table.
    await t.test('no --limit keeps the unlimited behaviour', async () => {
      const result = await runCli(['--dry-run'], cliEnv(testUrl));
      assert.equal(result.code, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.dryRun, true);
      assert.equal(report.scanned, ROW_COUNT);
      assert.equal(report.rotated, ROW_COUNT);
      assert.equal(report.failed, 0);
    });

    // 3. --limit 10 processes ten rows, never more.
    await t.test('--limit 10 processes ten rows', async () => {
      const result = await runCli(['--dry-run', '--limit', '10'], cliEnv(testUrl));
      assert.equal(result.code, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.scanned, 10);
      assert.ok(report.scanned <= 10, 'never more than the requested budget');
      assert.equal(report.rotated, 10);
    });

    // 4. --limit 1 processes exactly one row.
    await t.test('--limit 1 processes exactly one row', async () => {
      const result = await runCli(['--dry-run', '--limit', '1'], cliEnv(testUrl));
      assert.equal(result.code, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.scanned, 1);
      assert.equal(report.rotated, 1);
    });

    // 5. A real run with --limit 1 rewrites exactly one row, and keeps it readable.
    await t.test('a real --limit 1 run rewrites exactly one row', async () => {
      const before = await snapshot();
      const result = await runCli(['--limit', '1'], cliEnv(testUrl));
      assert.equal(result.code, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.dryRun, false);
      assert.equal(report.scanned, 1);
      assert.equal(report.rotated, 1);
      assert.equal(report.failed, 0);

      const after = await snapshot();
      const changed = after.filter((row, index) => row.encrypted_secret !== before[index].encrypted_secret);
      assert.equal(changed.length, 1, 'exactly one stored secret changed');
      assert.equal(changed[0].secret_key_version, 'v2');

      // The rewritten row still decrypts to its original plaintext with the
      // active key alone — rotation must never lose or alter a secret.
      const secret = await withCredentialKey(NEW_KEY, 'v2', () => decryptCredentialSecret(changed[0].encrypted_secret));
      assert.equal(secret, plaintextById.get(changed[0].id));
    });

    // 6. A second run finishes the rest and changes nothing that is current.
    await t.test('a follow-up run is idempotent and completes the rotation', async () => {
      const partial = await runCli(['--limit', '10'], cliEnv(testUrl));
      assert.equal(partial.code, 0, partial.stderr);
      const partialReport = JSON.parse(partial.stdout);
      assert.equal(partialReport.scanned, 10);
      assert.equal(partialReport.failed, 0);
      assert.equal(
        partialReport.rotated + partialReport.alreadyCurrent,
        10,
        'every scanned row is either rotated or already current'
      );

      const completed = await runCli([], cliEnv(testUrl));
      assert.equal(completed.code, 0, completed.stderr);
      const completedReport = JSON.parse(completed.stdout);
      assert.equal(completedReport.scanned, ROW_COUNT);
      assert.equal(completedReport.rotated + completedReport.alreadyCurrent, ROW_COUNT);
      assert.equal(completedReport.failed, 0);

      const rows = await snapshot();
      assert.equal(versions(rows), Array(ROW_COUNT).fill('v2').join(','));
      for (const row of rows) {
        const secret = await withCredentialKey(NEW_KEY, 'v2', () => decryptCredentialSecret(row.encrypted_secret));
        assert.equal(secret, plaintextById.get(row.id), 'every rotated row keeps its original secret');
      }

      // Running it again on a fully rotated table changes nothing at all.
      const repeat = await runCli([], cliEnv(testUrl));
      assert.equal(repeat.code, 0, repeat.stderr);
      const repeatReport = JSON.parse(repeat.stdout);
      assert.equal(repeatReport.scanned, ROW_COUNT);
      assert.equal(repeatReport.rotated, 0);
      assert.equal(repeatReport.alreadyCurrent, ROW_COUNT);
      assert.deepEqual(await snapshot(), rows, 'a second completed run rewrites nothing');
    });
  } finally {
    await db.end();
    const cleanup = new Client({ connectionString: BASE_URL });
    await cleanup.connect();
    try {
      await cleanup.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    } finally {
      await cleanup.end();
    }
  }
});
