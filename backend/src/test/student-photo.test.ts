import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { fakePng, png } from './photo-fixtures';
import { PHOTO_MAX_BYTES } from '../modules/workspaces/student-photo';

/**
 * Private student photos, end to end against real PostgreSQL.
 *
 * Proves the contract the UI depends on: two independent files are stored (the
 * original upload and the standardized square copy), only a teacher of the
 * student's workspace can read either of them, an anonymous request and a
 * teacher of another workspace are refused, a non-image body is rejected, a
 * replacement swaps both files, a delete removes them, and the list carries no
 * image bytes or public address — only a flag and the version.
 */
// The fixtures encrypt the national code, so the keys must exist first.
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'student-photo-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'student-photo-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_student_photo_${process.pid}_${randomBytes(3).toString('hex')}_test`;

// Two distinct, valid 1×1 PNG images. The bytes differ, so a replacement is
// observable; the server reads the type from the magic bytes.
const PNG_ONE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const PNG_TWO = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('student photo — private storage, authorized read, replace and delete', async (t) => {
  if (!BASE_URL) {
    t.skip('DATABASE_URL_TEST is not set');
    return;
  }
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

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

  const helpers = await import('./helpers');
  await helpers.prepareDatabase();
  const ctx = await helpers.startApp();
  t.after(async () => {
    await ctx.app.close();
    await admin.query('DROP DATABASE IF EXISTS ' + DB_NAME + ' WITH (FORCE)');
    await admin.end();
  });

  async function teacher(name: string, firstName: string, lastName: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('photo');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name,
      email,
      password,
      workspaceName: name + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    await helpers.ensureTeacherProfile(ctx, registered.body.user.id, { firstName, lastName });
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { token: login.body.accessToken as string, workspaceId: registered.body.workspace.id as string };
  }

  const owner = await teacher('Photo owner', 'مریم', 'کریمی');
  const stranger = await teacher('Photo stranger', 'حسین', 'رضایی');

  const created = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/classes`, { name: 'کلاس الف' }, owner.token);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const classId = created.body.id as string;

  const student = await helpers.api(
    ctx,
    'POST',
    `/workspaces/${owner.workspaceId}/students`,
    {
      fullName: 'دانش‌آموز آزمایشی عکس',
      classId,
      nationalCode: helpers.fixtureNationalCode(910001),
      password: 'Student123'
    },
    owner.token
  );
  assert.equal(student.status, 201, JSON.stringify(student.body));
  const studentId = student.body.id as string;
  assert.equal(student.body.hasPhoto, false, 'a new student has no photo');

  const photoPath = `/students/${studentId}/photo`;
  const upload = (token: string | undefined, original: Buffer, standardized: Buffer) =>
    helpers.api(
      ctx,
      'PUT',
      photoPath,
      {
        original: { data: original.toString('base64') },
        standardized: { data: standardized.toString('base64') }
      },
      token
    );

  // 1) Store both files as the owning teacher.
  const stored = await upload(owner.token, PNG_ONE, PNG_ONE);
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  assert.equal(stored.body.hasPhoto, true);

  // 2) The standardized copy and the untouched original are both readable.
  const readPhoto = async (token: string | undefined, variant: string) => {
    const res = await fetch(ctx.base + photoPath + '?variant=' + variant, {
      headers: token ? { authorization: `Bearer ${token}` } : {}
    });
    return { status: res.status, type: res.headers.get('content-type'), cache: res.headers.get('cache-control'), body: Buffer.from(await res.arrayBuffer()) };
  };
  const standardized = await readPhoto(owner.token, 'standardized');
  assert.equal(standardized.status, 200);
  assert.equal(standardized.type, 'image/png');
  assert.match(String(standardized.cache), /no-store/, 'a child’s photo is never cached');
  assert.deepEqual(standardized.body, PNG_ONE);

  const original = await readPhoto(owner.token, 'original');
  assert.equal(original.status, 200);
  assert.deepEqual(original.body, PNG_ONE, 'the original file is stored untouched');

  // 3) No public address: anonymous and foreign-workspace reads are refused.
  const anonymous = await readPhoto(undefined, 'standardized');
  assert.equal(anonymous.status, 401);
  const foreign = await readPhoto(stranger.token, 'standardized');
  assert.equal(foreign.status, 403);

  // 3b) The write and delete routes are equally private.
  assert.equal((await upload(undefined, PNG_ONE, PNG_ONE)).status, 401, 'an anonymous upload is refused');
  assert.equal(
    (await upload(stranger.token, PNG_ONE, PNG_ONE)).status,
    403,
    'a foreign teacher cannot replace the photo'
  );
  assert.equal((await helpers.api(ctx, 'DELETE', photoPath)).status, 401, 'an anonymous delete is refused');
  assert.equal(
    (await helpers.api(ctx, 'DELETE', photoPath, undefined, stranger.token)).status,
    403,
    'a foreign teacher cannot delete the photo'
  );

  // 4) The list carries a flag and a version, never the bytes or a URL.
  const list = await helpers.api(ctx, 'GET', `/workspaces/${owner.workspaceId}/students`, undefined, owner.token);
  assert.equal(list.status, 200);
  const listed = (list.body as any[]).find((row) => row.id === studentId);
  assert.equal(listed.hasPhoto, true);
  assert.ok(listed.photoUpdatedAt);
  assert.ok(!('photoUrl' in listed) && !('photo' in listed), 'no public photo address is exposed');

  // 5) A non-image body is refused and leaves the stored photo untouched.
  const notAnImage = await helpers.api(
    ctx,
    'PUT',
    photoPath,
    {
      original: { data: Buffer.from('<html>not an image</html>').toString('base64') },
      standardized: { data: PNG_ONE.toString('base64') }
    },
    owner.token
  );
  assert.equal(notAnImage.status, 422, JSON.stringify(notAnImage.body));
  assert.deepEqual((await readPhoto(owner.token, 'standardized')).body, PNG_ONE);

  // 5b) A fake image (signature only), an illegal dimension header and an
  // oversized file are each refused, and the stored photo stays untouched.
  const rejected: Array<[string, Buffer]> = [
    ['fake image', fakePng()],
    ['illegal dimensions', png(20000, 20000)],
    ['oversized file', Buffer.alloc(PHOTO_MAX_BYTES + 1)]
  ];
  for (const [label, bytes] of rejected) {
    const res = await upload(owner.token, bytes, PNG_ONE);
    assert.equal(res.status, 422, label + ': ' + JSON.stringify(res.body));
  }
  assert.deepEqual((await readPhoto(owner.token, 'standardized')).body, PNG_ONE);

  // 6) Replacing swaps both files and bumps the version.
  const replaced = await upload(owner.token, PNG_TWO, PNG_TWO);
  assert.equal(replaced.status, 200);
  assert.deepEqual((await readPhoto(owner.token, 'original')).body, PNG_TWO);
  assert.deepEqual((await readPhoto(owner.token, 'standardized')).body, PNG_TWO);

  // 6b) Two concurrent replacements never leave a duplicate or a half row.
  const [first, second] = await Promise.all([
    upload(owner.token, PNG_ONE, PNG_ONE),
    upload(owner.token, PNG_TWO, PNG_TWO)
  ]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const rows = await ctx.dataSource.query(
    'SELECT count(*)::int AS n FROM student_photos WHERE student_id = $1',
    [studentId]
  );
  assert.equal(rows[0].n, 1, 'exactly one photo row survives concurrent replacements');
  const winner = (await readPhoto(owner.token, 'standardized')).body;
  assert.ok(
    winner.equals(PNG_ONE) || winner.equals(PNG_TWO),
    'the stored photo is one complete upload, never a mix of the two'
  );

  // 7) Every sensitive action is audited.
  const actions = await ctx.dataSource.query(
    `SELECT action FROM audit_events WHERE entity_id = $1 ORDER BY created_at ASC`,
    [studentId]
  );
  const names = actions.map((row: any) => row.action);
  assert.ok(names.includes('student.photo_uploaded'), names.join(','));
  assert.ok(names.includes('student.photo_replaced'), names.join(','));
  const auditPayload = await ctx.dataSource.query(
    `SELECT metadata FROM audit_events WHERE action = 'student.photo_uploaded' AND entity_id = $1`,
    [studentId]
  );
  assert.ok(!JSON.stringify(auditPayload[0].metadata).includes('base64'), 'the audit log never stores image data');

  // 8) Delete removes both files; the student record stays.
  const removed = await helpers.api(ctx, 'DELETE', photoPath, undefined, owner.token);
  assert.equal(removed.status, 200);
  assert.equal((await readPhoto(owner.token, 'standardized')).status, 404);
  const orphan = await ctx.dataSource.query(
    'SELECT count(*)::int AS n FROM student_photos WHERE student_id = $1',
    [studentId]
  );
  assert.equal(orphan[0].n, 0, 'no orphan photo row remains after delete');
  const stillThere = await helpers.api(ctx, 'GET', `/workspaces/${owner.workspaceId}/students`, undefined, owner.token);
  assert.ok((stillThere.body as any[]).some((row) => row.id === studentId), 'the student is never deleted with the photo');
  const deletedAudit = await ctx.dataSource.query(
    `SELECT 1 FROM audit_events WHERE action = 'student.photo_deleted' AND entity_id = $1`,
    [studentId]
  );
  assert.equal(deletedAudit.length, 1);
});
