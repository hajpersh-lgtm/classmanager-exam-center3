import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  credentialKeyStatus,
  decryptCredentialSecret,
  decryptCredentialSecretWithActiveKey,
  encryptCredentialSecret,
  secretHint
} from '../modules/content-studio/content-studio-credential-crypto';
import { rotateCredentialSecrets } from '../modules/content-studio/content-studio-credential-rotation';

/**
 * Versioned Content Studio credential keys — unit coverage.
 *
 * These tests never touch a database and never use a real provider key: every
 * secret below is an obvious fixture. They pin the guarantees the rotation tool
 * relies on: old versions stay readable while their key is retained, new
 * records use the active version, and a missing key, an unknown version or a
 * tampered payload fails closed without ever leaking plaintext.
 */

const ENV_KEYS = [
  'AI_CONTENT_CREDENTIAL_ENC_KEY',
  'AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION',
  'AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS',
  'NATIONAL_CODE_ENC_KEY'
] as const;

type EnvValues = Partial<Record<(typeof ENV_KEYS)[number], string | null>>;

function snapshotEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

async function withEnv<T>(values: EnvValues, fn: () => T | Promise<T>): Promise<T> {
  const saved = snapshotEnv();
  try {
    for (const key of ENV_KEYS) {
      const value = values[key];
      if (value === undefined) continue;
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    restoreEnv(saved);
  }
}

const NATIONAL_KEY = 'unit-national-code-encryption-key-0123456789';
const KEY_OLD = 'unit-dedicated-credential-key-old-0123456789';
const KEY_NEW = 'unit-dedicated-credential-key-new-9876543210';
const SECRET = 'unit-secret-value-never-leak-9f2a7c';

function fallbackEnv(): EnvValues {
  return {
    AI_CONTENT_CREDENTIAL_ENC_KEY: null,
    AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION: null,
    AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS: null,
    NATIONAL_CODE_ENC_KEY: NATIONAL_KEY
  };
}

function dedicatedEnv(key: string, version: string, previous?: string): EnvValues {
  return {
    AI_CONTENT_CREDENTIAL_ENC_KEY: key,
    AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION: version,
    AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS: previous ?? null,
    NATIONAL_CODE_ENC_KEY: NATIONAL_KEY
  };
}

interface FakeRow {
  id: string;
  encrypted_secret: string;
  secret_key_version: string;
  deleted_at: string | null;
}

/** Minimal stand-in for the two statements the rotation tool issues. */
class FakeTable {
  readonly rows: FakeRow[];
  readonly updates: Array<{ id: string; version: string }> = [];
  readonly conflicts = new Set<string>();

  constructor(rows: Array<Omit<FakeRow, 'deleted_at'>>) {
    this.rows = rows.map((row) => ({ ...row, deleted_at: null }));
  }

  async query(sql: string, params: any[] = []): Promise<any> {
    if (/^\s*SELECT/i.test(sql)) {
      const ordered = this.rows
        .filter((row) => row.deleted_at === null)
        .sort((left, right) => left.id.localeCompare(right.id));
      const hasCursor = params.length === 2;
      const cursor = hasCursor ? String(params[0]) : '';
      const limit = Number(params[params.length - 1]);
      const list = hasCursor ? ordered.filter((row) => row.id > cursor) : ordered;
      return list.slice(0, limit).map((row) => ({
        id: row.id,
        encrypted_secret: row.encrypted_secret,
        secret_key_version: row.secret_key_version
      }));
    }
    const [id, ciphertext, version, previousCiphertext] = params;
    const row = this.rows.find(
      (item) => item.id === id && item.deleted_at === null && item.encrypted_secret === previousCiphertext
    );
    if (!row || this.conflicts.has(id)) return [];
    row.encrypted_secret = ciphertext;
    row.secret_key_version = version;
    this.updates.push({ id, version });
    return [{ id }];
  }
}

function row(encrypted: { ciphertext: string; keyVersion: string }): Omit<FakeRow, 'deleted_at'> {
  return { id: randomUUID(), encrypted_secret: encrypted.ciphertext, secret_key_version: encrypted.keyVersion };
}

test('legacy fallback still writes and reads the v1 format', async () => {
  await withEnv(fallbackEnv(), () => {
    const encrypted = encryptCredentialSecret(SECRET);
    assert.equal(encrypted.keyVersion, 'v1');
    assert.match(encrypted.ciphertext, /^v1:[^:]+:[^:]+:[^:]+$/);
    assert.equal(decryptCredentialSecret(encrypted.ciphertext), SECRET);
    assert.equal(credentialKeyStatus().source, 'legacy-fallback');
  });
});

test('a v1 record written with the national-code key stays readable after a dedicated key is set', async () => {
  const legacy = await withEnv(fallbackEnv(), () => encryptCredentialSecret(SECRET));
  await withEnv(dedicatedEnv(KEY_NEW, 'v1'), () => {
    assert.equal(credentialKeyStatus().source, 'dedicated');
    assert.equal(decryptCredentialSecret(legacy.ciphertext), SECRET);
  });
});

test('new records use the active version and key; previous versions stay readable', async () => {
  const oldRecord = await withEnv(dedicatedEnv(KEY_OLD, 'v1'), () => encryptCredentialSecret(SECRET));
  await withEnv(dedicatedEnv(KEY_NEW, 'v2', `v1:${KEY_OLD}`), () => {
    const status = credentialKeyStatus();
    assert.equal(status.version, 'v2');
    assert.equal(status.source, 'dedicated');
    assert.deepEqual(status.previousVersions, ['v1']);

    const fresh = encryptCredentialSecret('new-secret-value-11223344');
    assert.equal(fresh.keyVersion, 'v2');
    assert.match(fresh.ciphertext, /^v2:/);
    assert.equal(decryptCredentialSecret(fresh.ciphertext), 'new-secret-value-11223344');

    // The old record still decrypts, but only because its key was retained.
    assert.equal(decryptCredentialSecret(oldRecord.ciphertext), SECRET);
  });
});

test('a record whose key version is no longer configured fails closed', async () => {
  const oldRecord = await withEnv(dedicatedEnv(KEY_OLD, 'v1'), () => encryptCredentialSecret(SECRET));
  await withEnv(dedicatedEnv(KEY_NEW, 'v2'), () => {
    assert.throws(
      () => decryptCredentialSecret(oldRecord.ciphertext),
      (error: any) => {
        assert.match(error.message, /could not be decrypted/);
        assert.equal(error.message.includes(SECRET), false);
        return true;
      }
    );
  });
});

test('unknown versions, malformed payloads and tampered ciphertext fail closed', async () => {
  await withEnv(dedicatedEnv(KEY_NEW, 'v2'), () => {
    const valid = encryptCredentialSecret(SECRET);
    const [, iv, tag, data] = valid.ciphertext.split(':');

    assert.throws(() => decryptCredentialSecret(`v9:${iv}:${tag}:${data}`), /not configured/);
    assert.throws(() => decryptCredentialSecret('not-a-ciphertext'), /malformed/);
    assert.throws(() => decryptCredentialSecret(`v2:${iv}:${tag}:`), /malformed/);
    assert.throws(() => decryptCredentialSecret(`v2:AAAA:${tag}:${data}`), /malformed/);

    const tampered = Buffer.from(data, 'base64');
    tampered[0] = tampered[0] ^ 0xff;
    assert.throws(
      () => decryptCredentialSecret(`v2:${iv}:${tag}:${tampered.toString('base64')}`),
      (error: any) => {
        assert.match(error.message, /could not be decrypted/);
        assert.equal(error.message.includes(SECRET), false);
        return true;
      }
    );
  });
});

test('encryption fails closed when the active version has no usable key', async () => {
  await withEnv(
    {
      AI_CONTENT_CREDENTIAL_ENC_KEY: null,
      AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION: 'v2',
      AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS: null,
      NATIONAL_CODE_ENC_KEY: NATIONAL_KEY
    },
    () => {
      assert.throws(() => encryptCredentialSecret(SECRET), /No server encryption key/);
      assert.throws(() => credentialKeyStatus(), /No server encryption key/);
    }
  );
});

test('a previous-key configuration may not reuse the active version or be malformed', async () => {
  await withEnv(dedicatedEnv(KEY_NEW, 'v2', `v2:${KEY_OLD}`), () => {
    assert.throws(() => credentialKeyStatus(), /must not repeat the active key version/);
  });
  await withEnv(dedicatedEnv(KEY_NEW, 'v2', 'v1'), () => {
    assert.throws(() => credentialKeyStatus(), /<version>:<secret>/);
  });
  await withEnv(dedicatedEnv(KEY_NEW, 'v2', 'v1:short'), () => {
    assert.throws(() => credentialKeyStatus(), /shorter than 32 characters/);
  });
  await withEnv({ ...dedicatedEnv(KEY_NEW, 'v2'), AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION: 'latest' }, () => {
    assert.throws(() => credentialKeyStatus(), /must look like v1, v2/);
  });
});

test('rotation re-encrypts every readable version, is idempotent and keeps secrets usable', async () => {
  const legacy = await withEnv(fallbackEnv(), () => encryptCredentialSecret('legacy-fallback-secret-1111'));
  const oldDedicated = await withEnv(dedicatedEnv(KEY_OLD, 'v1'), () => encryptCredentialSecret('old-dedicated-secret-2222'));
  const current = await withEnv(dedicatedEnv(KEY_NEW, 'v2'), () => encryptCredentialSecret('current-secret-3333'));
  const table = new FakeTable([row(legacy), row(oldDedicated), row(current)]);

  await withEnv(dedicatedEnv(KEY_NEW, 'v2', `v1:${KEY_OLD}`), async () => {
    const first = await rotateCredentialSecrets(table, { batchSize: 2 });
    assert.equal(first.activeKeyVersion, 'v2');
    assert.equal(first.scanned, 3);
    assert.equal(first.rotated, 2);
    assert.equal(first.alreadyCurrent, 1);
    assert.equal(first.failed, 0);
    assert.deepEqual(first.fromVersions, { v1: 2, v2: 1 });

    for (const stored of table.rows) {
      assert.equal(stored.secret_key_version, 'v2');
      assert.match(stored.encrypted_secret, /^v2:/);
      // Every rotated record is readable with the active key alone.
      assert.ok(decryptCredentialSecretWithActiveKey(stored.encrypted_secret).length > 0);
    }
    const secrets = table.rows.map((stored) => decryptCredentialSecret(stored.encrypted_secret)).sort();
    assert.deepEqual(secrets, ['current-secret-3333', 'legacy-fallback-secret-1111', 'old-dedicated-secret-2222']);

    const second = await rotateCredentialSecrets(table, {});
    assert.equal(second.scanned, 3);
    assert.equal(second.rotated, 0);
    assert.equal(second.alreadyCurrent, 3);
    assert.equal(second.failed, 0);
  });
});

test('an interrupted rotation resumes with --limit and completes safely', async () => {
  const first = await withEnv(dedicatedEnv(KEY_OLD, 'v1'), () => encryptCredentialSecret('resume-secret-aaaa'));
  const second = await withEnv(dedicatedEnv(KEY_OLD, 'v1'), () => encryptCredentialSecret('resume-secret-bbbb'));
  const third = await withEnv(dedicatedEnv(KEY_OLD, 'v1'), () => encryptCredentialSecret('resume-secret-cccc'));
  const table = new FakeTable([row(first), row(second), row(third)]);

  await withEnv(dedicatedEnv(KEY_NEW, 'v2', `v1:${KEY_OLD}`), async () => {
    const partial = await rotateCredentialSecrets(table, { limit: 2, batchSize: 1 });
    assert.equal(partial.scanned, 2);
    assert.equal(partial.rotated, 2);
    assert.equal(partial.failed, 0);

    const resumed = await rotateCredentialSecrets(table, {});
    assert.equal(resumed.scanned, 3);
    assert.equal(resumed.rotated, 1);
    assert.equal(resumed.alreadyCurrent, 2);
    assert.equal(resumed.failed, 0);

    for (const stored of table.rows) assert.equal(stored.secret_key_version, 'v2');
  });
});

test('an unreadable row is reported and left byte-for-byte unchanged', async () => {
  const readable = await withEnv(dedicatedEnv(KEY_OLD, 'v1'), () => encryptCredentialSecret('readable-secret-dddd'));
  const corrupt = await withEnv(dedicatedEnv(KEY_OLD, 'v1'), () => encryptCredentialSecret('corrupt-secret-eeee'));
  const [version, iv, tag, data] = corrupt.ciphertext.split(':');
  const tampered = Buffer.from(data, 'base64');
  tampered[1] = tampered[1] ^ 0xff;
  const damaged = { id: randomUUID(), encrypted_secret: `${version}:${iv}:${tag}:${tampered.toString('base64')}`, secret_key_version: 'v1' };
  const table = new FakeTable([row(readable), damaged]);

  await withEnv(dedicatedEnv(KEY_NEW, 'v2', `v1:${KEY_OLD}`), async () => {
    const report = await rotateCredentialSecrets(table, {});
    assert.equal(report.rotated, 1);
    assert.equal(report.failed, 1);
    assert.deepEqual(report.errors, [{ id: damaged.id, reason: 'undecryptable' }]);
    const untouched = table.rows.find((stored) => stored.id === damaged.id)!;
    assert.equal(untouched.encrypted_secret, damaged.encrypted_secret);
    assert.equal(untouched.secret_key_version, 'v1');
    assert.equal(JSON.stringify(report).includes('corrupt-secret'), false);
  });
});

test('a concurrent change wins over the rotation write and the row is picked up next run', async () => {
  const encrypted = await withEnv(dedicatedEnv(KEY_OLD, 'v1'), () => encryptCredentialSecret('conflict-secret-ffff'));
  const target = row(encrypted);
  const table = new FakeTable([target]);
  table.conflicts.add(target.id);

  await withEnv(dedicatedEnv(KEY_NEW, 'v2', `v1:${KEY_OLD}`), async () => {
    const conflicted = await rotateCredentialSecrets(table, {});
    assert.equal(conflicted.rotated, 0);
    assert.equal(conflicted.failed, 0);
    assert.deepEqual(conflicted.errors, [{ id: target.id, reason: 'conflict' }]);
    assert.equal(table.rows[0].secret_key_version, 'v1');

    table.conflicts.delete(target.id);
    const resumed = await rotateCredentialSecrets(table, {});
    assert.equal(resumed.rotated, 1);
    assert.equal(table.rows[0].secret_key_version, 'v2');
    assert.equal(decryptCredentialSecret(table.rows[0].encrypted_secret), 'conflict-secret-ffff');
  });
});

test('rotation refuses to run on the legacy fallback key', async () => {
  const table = new FakeTable([]);
  await withEnv(fallbackEnv(), async () => {
    await assert.rejects(rotateCredentialSecrets(table, {}), /dedicated AI_CONTENT_CREDENTIAL_ENC_KEY/);
  });
});

test('a dry run reports the work without writing anything', async () => {
  const encrypted = await withEnv(dedicatedEnv(KEY_OLD, 'v1'), () => encryptCredentialSecret('dry-run-secret-9999'));
  const table = new FakeTable([row(encrypted)]);
  await withEnv(dedicatedEnv(KEY_NEW, 'v2', `v1:${KEY_OLD}`), async () => {
    const report = await rotateCredentialSecrets(table, { dryRun: true });
    assert.equal(report.dryRun, true);
    assert.equal(report.rotated, 1);
    assert.equal(table.updates.length, 0);
    assert.equal(table.rows[0].secret_key_version, 'v1');
  });
});

test('the masked hint never exposes more than four characters', () => {
  assert.equal(secretHint('abcd'), '••••');
  const hint = secretHint('unit-secret-value-9f2a7c');
  assert.equal(hint, '••••2a7c');
  assert.equal(hint.includes('unit-secret'), false);
});
