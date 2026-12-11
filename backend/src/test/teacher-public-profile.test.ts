import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { fakePng, png } from './photo-fixtures';

/**
 * Teacher professional profile, private avatar and the public creator page.
 *
 * Proves the security contract, not just the happy path:
 *  - only the owner's session changes the owner's row;
 *  - the username and the public slug are unique and cannot be claimed by
 *    another account;
 *  - the anonymous public API never returns a real name, national code, private
 *    phone/email, school, city, workspace or student data;
 *  - drafts and disabled content never appear publicly;
 *  - only the creator (or a platform administrator) can edit, publish or delete
 *    a publication, and a publication can only reference the creator's content;
 *  - the avatar follows the student-photo policy: real bytes are validated and
 *    the image is readable only while the public page is enabled.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'teacher-profile-national-code-hmac-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'teacher-profile-national-code-encryption-2026';

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_teacher_public_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://user:pass@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

test('teacher profile — ownership, uniqueness, privacy and public page', async (t) => {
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

  async function teacher(label: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('creator');
    const password = 'Secret12345';
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: label,
      email,
      password,
      workspaceName: label + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const userId = registered.body.user.id as string;
    await helpers.activateTeacherFixture(ctx, userId, registered.body.workspace.id);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return {
      userId,
      email,
      token: login.body.accessToken as string,
      workspaceId: registered.body.workspace.id as string
    };
  }

  const owner = await teacher('Creator owner');
  const stranger = await teacher('Creator stranger');

  // ---------------------------------------------------------- profile save

  const slug = 'maryam-creator';
  const username = 'maryam.creator';
  const saved = await helpers.api(
    ctx,
    'PATCH',
    '/auth/me/profile',
    {
      displayName: 'خانم کریمی',
      username,
      province: 'تهران',
      city: 'تهران',
      schoolName: 'دبیرستان نمونه آزمایشی',
      jobTitle: 'دبیر ریاضی',
      teachingGrades: ['هفتم', 'هشتم'],
      teachingSubjects: ['ریاضی', 'علوم'],
      bio: 'آموزش مفهومی ریاضی برای پایه‌های متوسطه.',
      specialties: ['حل مسئله', 'آموزش مفهومی'],
      supportEmail: 'support.owner@example.com',
      supportPhone: '02112345678',
      contactVisibility: 'private',
      publicEnabled: true,
      publicSlug: slug,
      publicHeadline: 'دبیر ریاضی و طراح محتوای آموزشی'
    },
    owner.token
  );
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.profile.username, username);
  assert.equal(saved.body.profile.publicSlug, slug);
  assert.equal(saved.body.profile.publicEnabled, true);
  assert.deepEqual(saved.body.profile.teachingGrades, ['هفتم', 'هشتم']);

  // A stranger cannot change the owner's row: the endpoint always acts on the
  // session's own account. Saving as the stranger must leave the owner intact.
  const ownerBefore = await ctx.dataSource.query(
    'SELECT display_name, username, public_slug, bio FROM teacher_profiles WHERE user_id = $1',
    [owner.userId]
  );
  // A PATCH that carries only professional fields must keep the stored
  // identity: the settings cards never re-send the national code or the phone.
  const strangerIdentityBefore = await ctx.dataSource.query(
    'SELECT first_name, last_name, phone, grade, national_code_hmac FROM teacher_profiles WHERE user_id = $1',
    [stranger.userId]
  );
  const strangerSave = await helpers.api(
    ctx,
    'PATCH',
    '/auth/me/profile',
    { displayName: 'نام جعلی', bio: 'تلاش برای تغییر پروفایل دیگری' },
    stranger.token
  );
  assert.equal(strangerSave.status, 200, JSON.stringify(strangerSave.body));
  const strangerIdentityAfter = await ctx.dataSource.query(
    'SELECT first_name, last_name, phone, grade, national_code_hmac FROM teacher_profiles WHERE user_id = $1',
    [stranger.userId]
  );
  assert.deepEqual(strangerIdentityAfter[0], strangerIdentityBefore[0], 'an omitted field keeps its stored value');
  assert.equal(strangerSave.body.profile.displayName, 'نام جعلی');
  assert.equal(strangerSave.body.profile.complete, true);
  assert.equal(strangerSave.body.profile.hasNationalCode, true);
  const ownerAfter = await ctx.dataSource.query(
    'SELECT display_name, username, public_slug, bio FROM teacher_profiles WHERE user_id = $1',
    [owner.userId]
  );
  assert.deepEqual(ownerAfter[0], ownerBefore[0], 'another account never edits the owner row');

  // Username is unique across teacher accounts.
  const usernameClash = await helpers.api(ctx, 'PATCH', '/auth/me/profile', { username }, stranger.token);
  assert.equal(usernameClash.status, 409, JSON.stringify(usernameClash.body));

  // The public slug is unique too: a stranger cannot claim the owner's address.
  const slugClash = await helpers.api(
    ctx,
    'PATCH',
    '/auth/me/profile',
    { publicEnabled: true, publicSlug: slug, displayName: 'جعلی' },
    stranger.token
  );
  assert.equal(slugClash.status, 409, JSON.stringify(slugClash.body));

  // Reserved identifiers are refused as well.
  const reserved = await helpers.api(ctx, 'PATCH', '/auth/me/profile', { publicSlug: 'admin' }, stranger.token);
  assert.equal(reserved.status, 422, JSON.stringify(reserved.body));

  // ------------------------------------------------------------- public API

  const publicPage = await helpers.api(ctx, 'GET', `/public/creators/${slug}`);
  assert.equal(publicPage.status, 200, JSON.stringify(publicPage.body));
  const publicProfile = publicPage.body.profile;
  assert.equal(publicProfile.displayName, 'خانم کریمی');
  assert.equal(publicProfile.headline, 'دبیر ریاضی و طراح محتوای آموزشی');
  assert.deepEqual(publicProfile.subjects, ['ریاضی', 'علوم']);
  // The contact was left private: it must not be present at all.
  assert.equal(publicProfile.contact, null);

  const ownerRow = await ctx.dataSource.query(
    'SELECT first_name, last_name, phone, support_email, support_phone, school_name, city, national_code_enc FROM teacher_profiles WHERE user_id = $1',
    [owner.userId]
  );
  const secretValues = [
    ownerRow[0].first_name,
    ownerRow[0].last_name,
    ownerRow[0].phone,
    ownerRow[0].support_email,
    ownerRow[0].support_phone,
    ownerRow[0].school_name,
    ownerRow[0].city,
    ownerRow[0].national_code_enc
  ].filter(Boolean);
  const publicText = JSON.stringify(publicPage.body);
  for (const secret of secretValues) {
    assert.equal(publicText.includes(String(secret)), false, 'public payload leaks a private value');
  }
  const forbiddenKeys = ['firstName', 'lastName', 'nationalCode', 'nationalCodeEnc', 'nationalCodeHmac', 'phone', 'supportEmail', 'supportPhone', 'schoolName', 'city', 'username', 'email'];
  for (const key of forbiddenKeys) {
    assert.equal(Object.prototype.hasOwnProperty.call(publicProfile, key), false, `public profile exposes ${key}`);
  }

  // When the teacher explicitly publishes the contact, it appears; the private
  // identity fields still do not.
  const contactPublic = await helpers.api(
    ctx,
    'PATCH',
    '/auth/me/profile',
    { contactVisibility: 'public' },
    owner.token
  );
  assert.equal(contactPublic.status, 200, JSON.stringify(contactPublic.body));
  const withContact = await helpers.api(ctx, 'GET', `/public/creators/${slug}`);
  assert.deepEqual(withContact.body.profile.contact, {
    email: 'support.owner@example.com',
    phone: '02112345678'
  });
  assert.equal(JSON.stringify(withContact.body).includes(ownerRow[0].phone), false);

  // --------------------------------------------------------- content ownership

  const draft = await helpers.api(
    ctx,
    'POST',
    '/creator/content',
    { kind: 'note', title: 'جزوه کسری‌ها', summary: 'خلاصه فصل اول', subject: 'ریاضی', grade: 'هفتم' },
    owner.token
  );
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const draftId = draft.body.item.id as string;
  assert.equal(draft.body.item.status, 'draft');

  // A draft is never public.
  const afterDraft = await helpers.api(ctx, 'GET', `/public/creators/${slug}`);
  assert.equal(afterDraft.body.items.length, 0, 'a draft is not listed publicly');

  // Only the creator may edit, publish or delete it. A stranger gets a plain
  // 404 so the existence of another account's content is not revealed.
  const strangerEdit = await helpers.api(ctx, 'PATCH', `/creator/content/${draftId}`, { title: 'دزدی' }, stranger.token);
  assert.equal(strangerEdit.status, 404, JSON.stringify(strangerEdit.body));
  const strangerPublish = await helpers.api(ctx, 'POST', `/creator/content/${draftId}/publish`, {}, stranger.token);
  assert.equal(strangerPublish.status, 404, JSON.stringify(strangerPublish.body));
  const strangerDelete = await helpers.api(ctx, 'DELETE', `/creator/content/${draftId}`, undefined, stranger.token);
  assert.equal(strangerDelete.status, 404, JSON.stringify(strangerDelete.body));

  const edited = await helpers.api(
    ctx,
    'PATCH',
    `/creator/content/${draftId}`,
    { title: 'جزوه کسری‌ها — ویرایش‌شده' },
    owner.token
  );
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.item.title, 'جزوه کسری‌ها — ویرایش‌شده');

  const published = await helpers.api(ctx, 'POST', `/creator/content/${draftId}/publish`, {}, owner.token);
  assert.equal(published.status, 201, JSON.stringify(published.body));
  assert.equal(published.body.item.status, 'published');

  const publicWithItem = await helpers.api(ctx, 'GET', `/public/creators/${slug}`);
  assert.equal(publicWithItem.body.items.length, 1);
  assert.deepEqual(Object.keys(publicWithItem.body.items[0]).sort(), [
    'grade',
    'id',
    'kind',
    'publishedAt',
    'subject',
    'summary',
    'title'
  ]);

  // Disabling hides it without deleting it.
  const disabled = await helpers.api(ctx, 'PATCH', `/creator/content/${draftId}`, { status: 'disabled' }, owner.token);
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  const afterDisable = await helpers.api(ctx, 'GET', `/public/creators/${slug}`);
  assert.equal(afterDisable.body.items.length, 0);

  // Re-publish, then a platform administrator may moderate (delete) it.
  await helpers.api(ctx, 'POST', `/creator/content/${draftId}/publish`, {}, owner.token);
  await ctx.dataSource.query('UPDATE users SET is_platform_admin = true WHERE id = $1', [stranger.userId]);
  const adminDelete = await helpers.api(ctx, 'DELETE', `/creator/content/${draftId}`, undefined, stranger.token);
  assert.equal(adminDelete.status, 200, JSON.stringify(adminDelete.body));
  await ctx.dataSource.query('UPDATE users SET is_platform_admin = false WHERE id = $1', [stranger.userId]);

  // A malformed reference is a client error, never a server fault, and it
  // creates no row.
  const beforeBadRef = await helpers.api(ctx, 'GET', '/creator/content', undefined, owner.token);
  const badRef = await helpers.api(
    ctx,
    'POST',
    '/creator/content',
    { kind: 'exam', refId: 'not-a-uuid', title: 'مرجع نامعتبر' },
    owner.token
  );
  assert.ok(badRef.status >= 400 && badRef.status < 500, `a malformed refId is a client error, got ${badRef.status}`);
  const afterBadRef = await helpers.api(ctx, 'GET', '/creator/content', undefined, owner.token);
  assert.equal(afterBadRef.body.items.length, beforeBadRef.body.items.length, 'a malformed refId creates nothing');

  // A publication may only reference the creator's own content.
  const exam = await helpers.api(ctx, 'POST', `/workspaces/${owner.workspaceId}/exams`, { title: 'آزمون فصل اول' }, owner.token);
  assert.equal(exam.status, 201, JSON.stringify(exam.body));
  const examId = exam.body.id as string;

  const foreignRef = await helpers.api(
    ctx,
    'POST',
    '/creator/content',
    { kind: 'exam', refId: examId, title: 'آزمون دیگری' },
    stranger.token
  );
  assert.equal(foreignRef.status, 403, JSON.stringify(foreignRef.body));

  const ownRef = await helpers.api(
    ctx,
    'POST',
    '/creator/content',
    { kind: 'exam', refId: examId, title: 'آزمون فصل اول', subject: 'ریاضی', grade: 'هفتم' },
    owner.token
  );
  assert.equal(ownRef.status, 201, JSON.stringify(ownRef.body));
  await helpers.api(ctx, 'POST', `/creator/content/${ownRef.body.item.id}/publish`, {}, owner.token);
  const publicExam = await helpers.api(ctx, 'GET', `/public/creators/${slug}`);
  const examItem = publicExam.body.items.find((item: any) => item.id === ownRef.body.item.id);
  assert.ok(examItem);
  assert.equal(examItem.kind, 'exam');
  // The public item never carries the private exam id or its questions.
  assert.equal(Object.prototype.hasOwnProperty.call(examItem, 'refId'), false);

  // --------------------------------------------------------------- avatar

  const badAvatar = await helpers.api(ctx, 'PUT', '/auth/me/avatar', { data: fakePng().toString('base64') }, owner.token);
  assert.equal(badAvatar.status, 422, JSON.stringify(badAvatar.body));

  const goodAvatar = await helpers.api(
    ctx,
    'PUT',
    '/auth/me/avatar',
    { data: 'data:image/png;base64,' + png(64, 64).toString('base64') },
    owner.token
  );
  assert.equal(goodAvatar.status, 200, JSON.stringify(goodAvatar.body));
  assert.equal(goodAvatar.body.hasAvatar, true);

  const ownAvatar = await fetch(ctx.base + '/auth/me/avatar', {
    headers: { authorization: `Bearer ${owner.token}` }
  });
  assert.equal(ownAvatar.status, 200);
  assert.equal(ownAvatar.headers.get('content-type'), 'image/png');
  assert.equal((await ownAvatar.arrayBuffer()).byteLength, png(64, 64).length);

  // The public avatar follows the page: enabled now, so it is readable.
  const publicAvatar = await fetch(ctx.base + `/public/creators/${slug}/avatar`);
  assert.equal(publicAvatar.status, 200);
  assert.equal(publicAvatar.headers.get('content-type'), 'image/png');

  // ------------------------------------------------- enable / disable page

  const disabledPage = await helpers.api(ctx, 'PATCH', '/auth/me/profile', { publicEnabled: false }, owner.token);
  assert.equal(disabledPage.status, 200, JSON.stringify(disabledPage.body));
  const gone = await helpers.api(ctx, 'GET', `/public/creators/${slug}`);
  assert.equal(gone.status, 404, 'a disabled page answers 404');
  assert.equal(
    JSON.stringify(gone.body).includes('خانم کریمی'),
    false,
    'a disabled page reveals nothing about the account'
  );
  const goneAvatar = await fetch(ctx.base + `/public/creators/${slug}/avatar`);
  assert.equal(goneAvatar.status, 404, 'the avatar is not readable while the page is disabled');

  // Re-enabling keeps the same address and brings the content back.
  const reEnabled = await helpers.api(ctx, 'PATCH', '/auth/me/profile', { publicEnabled: true }, owner.token);
  assert.equal(reEnabled.status, 200, JSON.stringify(reEnabled.body));
  const back = await helpers.api(ctx, 'GET', `/public/creators/${slug}`);
  assert.equal(back.status, 200);
  assert.equal(back.body.items.length, 1);

  // The account status is the authority for the public page: suspending or
  // rejecting the teacher takes it offline even though `publicEnabled` stays
  // true, and the answer must reveal nothing about the account.
  await ctx.dataSource.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [owner.userId]);
  const suspendedPage = await helpers.api(ctx, 'GET', `/public/creators/${slug}`);
  assert.equal(suspendedPage.status, 404, 'a suspended teacher has no public page');
  assert.equal(JSON.stringify(suspendedPage.body).includes('خانم کریمی'), false, 'the answer reveals nothing');
  const suspendedAvatar = await fetch(ctx.base + `/public/creators/${slug}/avatar`);
  assert.equal(suspendedAvatar.status, 404, 'the avatar is not readable while the account is suspended');

  await ctx.dataSource.query(`UPDATE users SET status = 'rejected' WHERE id = $1`, [owner.userId]);
  assert.equal(
    (await helpers.api(ctx, 'GET', `/public/creators/${slug}`)).status,
    404,
    'a rejected teacher has no public page'
  );

  // Reactivating the account brings the page back; the profile was never touched.
  await ctx.dataSource.query(`UPDATE users SET status = 'active' WHERE id = $1`, [owner.userId]);
  const restoredPage = await helpers.api(ctx, 'GET', `/public/creators/${slug}`);
  assert.equal(restoredPage.status, 200, 'reactivating the account restores the page');
  assert.equal(restoredPage.body.items.length, 1);

  // Deleting the avatar removes it from the public page as well.
  const removed = await helpers.api(ctx, 'DELETE', '/auth/me/avatar', undefined, owner.token);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  const avatarGone = await fetch(ctx.base + `/public/creators/${slug}/avatar`);
  assert.equal(avatarGone.status, 404);
  const ownAvatarGone = await fetch(ctx.base + '/auth/me/avatar', {
    headers: { authorization: `Bearer ${owner.token}` }
  });
  assert.equal(ownAvatarGone.status, 404, 'the owner route answers 404 once the avatar is removed');

  // The audit trail recorded the sensitive changes without the raw values.
  const audit = await ctx.dataSource.query(
    `SELECT action, metadata FROM audit_events WHERE actor_user_id = $1 AND action LIKE 'teacher.%' ORDER BY created_at`,
    [owner.userId]
  );
  const actions = audit.map((row: any) => row.action);
  assert.ok(actions.includes('teacher.profile.updated'));
  assert.ok(actions.includes('teacher.avatar.updated'));
  assert.ok(actions.includes('teacher.avatar.removed'));
  assert.equal(JSON.stringify(audit).includes(ownerRow[0].national_code_enc), false);
});
