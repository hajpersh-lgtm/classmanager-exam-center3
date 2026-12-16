import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import sharp from 'sharp';
import { fakePng, png } from './photo-fixtures';
import { PHOTO_MAX_BYTES } from '../modules/workspaces/student-photo';
import { PHOTO_OUTPUT_MAX_BYTES, PHOTO_PROFILE_SIZE } from '../modules/workspaces/student-photo-codec';

/**
 * Private student photos, end to end against real PostgreSQL.
 *
 * Proves the contract the UI depends on: two independent files are stored (a
 * 512-pixel square for the profile and a bounded full-frame reference), both
 * are re-encoded on the server whatever format arrived, only a teacher of the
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

/** A real image in the requested format, for the format matrix below. */
async function photo(width: number, height: number, format: 'jpeg' | 'png' | 'webp'): Promise<Buffer> {
  const base = sharp({ create: { width, height, channels: 3, background: { r: 120, g: 90, b: 200 } } });
  if (format === 'jpeg') return base.jpeg({ quality: 95 }).toBuffer();
  if (format === 'png') return base.png().toBuffer();
  return base.webp({ quality: 95 }).toBuffer();
}

async function storedShape(buffer: Buffer) {
  const metadata = await sharp(buffer).metadata();
  return { format: metadata.format, width: metadata.width, height: metadata.height, exif: metadata.exif };
}

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://*****@host:5432/database');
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
  // The client sends the file it has; a `standardized` part from an older build
  // is still accepted by the route but never stored.
  const upload = (token: string | undefined, original: Buffer, standardized?: Buffer) =>
    helpers.api(
      ctx,
      'PUT',
      photoPath,
      {
        original: { data: original.toString('base64') },
        ...(standardized ? { standardized: { data: standardized.toString('base64') } } : {})
      },
      token
    );

  const readPhoto = async (token: string | undefined, variant: string) => {
    const res = await fetch(ctx.base + photoPath + '?variant=' + variant, {
      headers: token ? { authorization: `Bearer ${token}` } : {}
    });
    return {
      status: res.status,
      type: res.headers.get('content-type'),
      cache: res.headers.get('cache-control'),
      disposition: res.headers.get('content-disposition'),
      body: Buffer.from(await res.arrayBuffer())
    };
  };

  // 1) Store the photo as the owning teacher.
  const stored = await upload(owner.token, PNG_ONE);
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  assert.equal(stored.body.hasPhoto, true);

  // 2) Both stored copies are re-encoded WebP images the profile can show.
  const standardized = await readPhoto(owner.token, 'standardized');
  assert.equal(standardized.status, 200);
  assert.equal(standardized.type, 'image/webp');
  assert.match(String(standardized.cache), /no-store/, 'a child’s photo is never cached');
  assert.equal(standardized.disposition, 'inline');
  const profileShape = await storedShape(standardized.body);
  assert.equal(profileShape.format, 'webp');
  assert.equal(profileShape.width, PHOTO_PROFILE_SIZE, 'the profile copy is the UI square');
  assert.equal(profileShape.height, PHOTO_PROFILE_SIZE);
  assert.equal(profileShape.exif, undefined, 'no metadata is stored');
  assert.ok(standardized.body.length <= PHOTO_OUTPUT_MAX_BYTES, 'the stored copy respects the byte ceiling');
  const storedOne = standardized.body;

  const reference = await readPhoto(owner.token, 'original');
  assert.equal(reference.status, 200);
  assert.equal(reference.type, 'image/webp');
  const referenceShape = await storedShape(reference.body);
  assert.equal(referenceShape.format, 'webp');
  assert.equal(referenceShape.exif, undefined);

  // 3) No public address: anonymous and foreign-workspace reads are refused.
  assert.equal((await readPhoto(undefined, 'standardized')).status, 401);
  assert.equal((await readPhoto(stranger.token, 'standardized')).status, 403);
  assert.equal((await readPhoto(undefined, 'original')).status, 401, 'the reference copy has no public address either');

  // 3b) The write and delete routes are equally private.
  assert.equal((await upload(undefined, PNG_ONE)).status, 401, 'an anonymous upload is refused');
  assert.equal((await upload(stranger.token, PNG_ONE)).status, 403, 'a foreign teacher cannot replace the photo');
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

  // 5) JPEG, PNG and WebP uploads are all accepted and all stored as WebP.
  for (const format of ['jpeg', 'png', 'webp'] as const) {
    const res = await upload(owner.token, await photo(1200, 900, format));
    assert.equal(res.status, 200, format + ': ' + JSON.stringify(res.body));
    const shape = await storedShape((await readPhoto(owner.token, 'standardized')).body);
    assert.equal(shape.format, 'webp', format + ' is stored as webp');
    assert.equal(shape.width, PHOTO_PROFILE_SIZE, format + ': profile width');
  }
  await upload(owner.token, PNG_ONE);

  // 5b) A file whose extension claims an image but whose bytes are not one, a
  // fake image (signature only), an illegal dimension header, an oversized file
  // and a corrupt image are each refused — and the stored photo stays untouched.
  const notAnImage = await helpers.api(
    ctx,
    'PUT',
    photoPath,
    { original: { data: Buffer.from('<html>not an image</html>').toString('base64') } },
    owner.token
  );
  assert.equal(notAnImage.status, 422, JSON.stringify(notAnImage.body));

  const rejected: Array<[string, Buffer]> = [
    ['fake image', fakePng()],
    ['illegal dimensions', png(20000, 20000)],
    ['oversized file', Buffer.alloc(PHOTO_MAX_BYTES + 1)],
    ['header without pixels', png(64, 64)],
    ['corrupt bytes', Buffer.concat([PNG_ONE.subarray(0, 20), Buffer.from('broken')])]
  ];
  for (const [label, bytes] of rejected) {
    const res = await upload(owner.token, bytes);
    assert.equal(res.status, 422, label + ': ' + JSON.stringify(res.body));
  }
  assert.deepEqual((await readPhoto(owner.token, 'standardized')).body, storedOne, 'a refused upload changes nothing');

  // 6) Replacing swaps both files.
  const replaced = await upload(owner.token, PNG_TWO);
  assert.equal(replaced.status, 200);
  const storedTwo = (await readPhoto(owner.token, 'standardized')).body;
  assert.equal(storedTwo.equals(storedOne), false, 'the replacement is a different image');
  assert.equal((await readPhoto(owner.token, 'original')).status, 200);

  // 6b) Two concurrent replacements never leave a duplicate or a half row.
  const [first, second] = await Promise.all([upload(owner.token, PNG_ONE), upload(owner.token, PNG_TWO)]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const rows = await ctx.dataSource.query(
    'SELECT count(*)::int AS n FROM student_photos WHERE student_id = $1',
    [studentId]
  );
  assert.equal(rows[0].n, 1, 'exactly one photo row survives concurrent replacements');
  const winner = (await readPhoto(owner.token, 'standardized')).body;
  assert.ok(
    winner.equals(storedOne) || winner.equals(storedTwo),
    'the stored photo is one complete upload, never a mix of the two'
  );

  // 6c) The bytes that reach the database are the compressed copies, not the upload.
  const sizes = await ctx.dataSource.query(
    'SELECT original_size, standardized_size FROM student_photos WHERE student_id = $1',
    [studentId]
  );
  assert.ok(sizes[0].standardized_size <= PHOTO_OUTPUT_MAX_BYTES, 'the profile copy is bounded in the database');
  assert.ok(sizes[0].original_size <= PHOTO_OUTPUT_MAX_BYTES, 'the reference copy is bounded in the database');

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
  const auditText = JSON.stringify(auditPayload[0].metadata);
  assert.ok(!auditText.includes('base64'), 'the audit log never stores image data');
  assert.ok(typeof auditPayload[0].metadata.uploadedBytes === 'number', 'the audit records the upload size');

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
