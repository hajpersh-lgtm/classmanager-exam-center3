import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { gamePackageIngress, supportIngress } from '../common/bulk-ingress';

/**
 * Ingress guards for the other large-body routes.
 *
 * `POST /support/tickets`, `POST /support/tickets/:id/messages`,
 * `POST /admin/support/tickets/:id/messages` (24 MB each) and
 * `POST /workspaces/:workspaceId/game-packages` (26 MB raw) all had their body
 * buffered before `SessionGuard` could run. These tests prove, per route, that:
 *
 *  - a request with no credential is refused before a byte of the body is read;
 *  - a request with a forged credential still reaches the real session guard,
 *    which rejects it (the ingress check is presence only, never authentication);
 *  - an authorized teacher/admin can still upload, so no client breaks;
 *  - each route's own size limit is unchanged;
 *  - the per-address rate and the concurrency window work, and each family has
 *    its own budget so one flood cannot starve the other;
 *  - a read of the same path and every unrelated route behave exactly as before.
 */
// Deterministic budgets for the real-app part. Each case below sends its own
// X-Forwarded-For address (TRUST_PROXY=1), so one case's budget cannot leak into
// another's; the unit cases pass their own limits explicitly.
process.env.TRUST_PROXY = '1';
process.env.SUPPORT_INGRESS_PER_MINUTE = '4';
process.env.SUPPORT_INGRESS_CONCURRENT = '8';
process.env.GAME_INGRESS_PER_MINUTE = '3';
process.env.GAME_INGRESS_CONCURRENT = '8';
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'bulk-ingress-hmac-key-2026';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'bulk-ingress-encryption-key-2026';
const BOOTSTRAP_SECRET = 'bulk-ingress-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;

const TICKET_CREATE = '/api/v1/support/tickets';
const TICKET_ID = '11111111-1111-4111-8111-111111111111';
const TEACHER_MESSAGE = `/api/v1/support/tickets/${TICKET_ID}/messages`;
const ADMIN_MESSAGE = `/api/v1/admin/support/tickets/${TICKET_ID}/messages`;
const GAME_PACKAGE = '/api/v1/workspaces/22222222-2222-4222-8222-222222222222/game-packages';

// A valid 1x1 PNG, so the shared image policy accepts it.
const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// ------------------------------------------------------------------ unit

function fakeResponse() {
  const state: any = { statusCode: 200, body: null, listeners: {} as Record<string, Array<() => void>> };
  const res: any = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(body: any) {
      state.body = body;
      return res;
    },
    on(type: string, handler: () => void) {
      (state.listeners[type] = state.listeners[type] || []).push(handler);
      return res;
    },
    emit(type: string) {
      (state.listeners[type] || []).forEach((handler) => handler());
    }
  };
  return { res, state };
}

function fakeRequest(path: string, method = 'POST', headers: Record<string, string> = {}, ip = '203.0.113.9'): any {
  return { path, method, headers, ip, socket: { remoteAddress: ip } };
}

function run(guard: any, req: any, res: any) {
  let nexted = false;
  guard(req, res, () => {
    nexted = true;
  });
  return nexted;
}

const SUPPORT_ROUTES: Array<[string, string]> = [
  ['ticket create', TICKET_CREATE],
  ['teacher reply', TEACHER_MESSAGE],
  ['admin reply', ADMIN_MESSAGE]
];

for (const [label, path] of SUPPORT_ROUTES) {
  test(`support ingress — ${label} without a credential is refused before the body is read`, () => {
    const guard = supportIngress();
    const { res, state } = fakeResponse();
    assert.equal(run(guard, fakeRequest(path), res), false, 'the request never reaches the body parser');
    assert.equal(state.statusCode, 401);
    assert.equal(state.body.error.code, 'UNAUTHORIZED');
  });
}

test('game ingress — a package upload without a credential is refused before the body is read', () => {
  const guard = gamePackageIngress();
  const { res, state } = fakeResponse();
  assert.equal(run(guard, fakeRequest(GAME_PACKAGE), res), false, 'the request never reaches the raw parser');
  assert.equal(state.statusCode, 401);
  assert.equal(state.body.error.code, 'UNAUTHORIZED');
});

for (const [label, path] of SUPPORT_ROUTES) {
  test(`support ingress — ${label} continues with the session cookie or a bearer token`, () => {
    const guard = supportIngress();
    const cookie = fakeResponse();
    assert.equal(run(guard, fakeRequest(path, 'POST', { cookie: 'theme=dark; cmec_at=abc123' }), cookie.res), true);
    assert.equal(cookie.state.body, null);
    const bearer = fakeResponse();
    assert.equal(run(guard, fakeRequest(path, 'POST', { authorization: 'Bearer abc123' }), bearer.res), true);
    assert.equal(bearer.state.body, null);
  });
}

test('game ingress — a package upload continues with the session cookie or a bearer token', () => {
  const guard = gamePackageIngress();
  const cookie = fakeResponse();
  assert.equal(run(guard, fakeRequest(GAME_PACKAGE, 'POST', { cookie: 'cmec_at=abc123' }), cookie.res), true);
  const bearer = fakeResponse();
  assert.equal(run(guard, fakeRequest(GAME_PACKAGE, 'POST', { authorization: 'Bearer abc123' }), bearer.res), true);
});

test('support ingress — a forged credential is only presence, not authentication', () => {
  // The guard must let it through: the real decision belongs to SessionGuard.
  const guard = supportIngress();
  const { res, state } = fakeResponse();
  assert.equal(run(guard, fakeRequest(TICKET_CREATE, 'POST', { authorization: 'Bearer forged-token' }), res), true);
  assert.equal(state.body, null);
});

test('support ingress — reading the same path is not charged and needs no credential', () => {
  // GET /support/tickets is a read: it must never spend the upload budget.
  const guard = supportIngress({ perMinute: 1 });
  for (let i = 0; i < 3; i += 1) {
    const { res, state } = fakeResponse();
    assert.equal(run(guard, fakeRequest(TICKET_CREATE, 'GET'), res), true, 'a read passes through');
    assert.equal(state.body, null);
  }
});

test('bulk ingress — unrelated routes pass straight through', () => {
  const support = supportIngress({ perMinute: 1 });
  const game = gamePackageIngress({ perMinute: 1 });
  for (const path of ['/api/v1/classes', '/api/v1/games/33333333-3333-4333-8333-333333333333', '/api/v1/support/tickets/x']) {
    const { res, state } = fakeResponse();
    assert.equal(run(support, fakeRequest(path), res), true, `${path} is untouched`);
    assert.equal(run(game, fakeRequest(path), res), true, `${path} is untouched`);
    assert.equal(state.body, null);
  }
});

test('support ingress — one address cannot exceed its per-minute budget', () => {
  const guard = supportIngress({ perMinute: 2, windowMs: 60 * 1000 });
  const headers = { cookie: 'cmec_at=abc123' };
  assert.equal(run(guard, fakeRequest(TICKET_CREATE, 'POST', headers), fakeResponse().res), true);
  assert.equal(run(guard, fakeRequest(TEACHER_MESSAGE, 'POST', headers), fakeResponse().res), true);
  const third = fakeResponse();
  assert.equal(run(guard, fakeRequest(ADMIN_MESSAGE, 'POST', headers), third.res), false, 'the third request is refused');
  assert.equal(third.state.statusCode, 429);
  assert.equal(third.state.body.error.code, 'RATE_LIMITED');
});

test('bulk ingress — each family has its own budget', () => {
  const support = supportIngress({ perMinute: 1 });
  const game = gamePackageIngress({ perMinute: 1 });
  const headers = { cookie: 'cmec_at=abc123' };
  assert.equal(run(support, fakeRequest(TICKET_CREATE, 'POST', headers), fakeResponse().res), true);
  const spent = fakeResponse();
  assert.equal(run(support, fakeRequest(TICKET_CREATE, 'POST', headers), spent.res), false);
  assert.equal(spent.state.statusCode, 429);
  // The support budget is gone; the game upload window is untouched.
  assert.equal(run(game, fakeRequest(GAME_PACKAGE, 'POST', headers), fakeResponse().res), true);
});

test('support ingress — a second request is refused while the first is still in flight', () => {
  const guard = supportIngress({ concurrent: 1 });
  const headers = { cookie: 'cmec_at=abc123' };
  const first = fakeResponse();
  assert.equal(run(guard, fakeRequest(TICKET_CREATE, 'POST', headers), first.res), true, 'the first takes the slot');
  const second = fakeResponse();
  assert.equal(run(guard, fakeRequest(TICKET_CREATE, 'POST', headers), second.res), false, 'the second is refused');
  assert.equal(second.state.statusCode, 429);
  assert.equal(second.state.body.error.code, 'RATE_LIMITED');

  first.res.emit('finish');
  assert.equal(run(guard, fakeRequest(TICKET_CREATE, 'POST', headers), fakeResponse().res), true, 'the slot is free');
});

test('game ingress — a finished or aborted upload frees its slot', () => {
  const guard = gamePackageIngress({ concurrent: 1 });
  const headers = { authorization: 'Bearer abc123' };
  const first = fakeResponse();
  assert.equal(run(guard, fakeRequest(GAME_PACKAGE, 'POST', headers), first.res), true);
  const blocked = fakeResponse();
  assert.equal(run(guard, fakeRequest(GAME_PACKAGE, 'POST', headers), blocked.res), false);
  first.res.emit('close');
  first.res.emit('finish');
  assert.equal(run(guard, fakeRequest(GAME_PACKAGE, 'POST', headers), fakeResponse().res), true, 'one release, one free slot');
});

// ----------------------------------------------------------- integration

const BASE_URL = process.env.DATABASE_URL_TEST || '';
const DB_NAME = `cmec_bulk_ingress_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

/** POST/PUT a raw body, so the request carries exactly the bytes given. */
async function send(
  base: string,
  method: string,
  path: string,
  body: string | Buffer,
  headers: Record<string, string> = {}
) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

test('bulk ingress — the real app guards support and game-package uploads', async (t) => {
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
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  /** A distinct client address per case, so each case gets its own budget. */
  const from = (ip: string) => ({ 'x-forwarded-for': ip });

  // ------------------------------------------------------------- fixtures

  const adminEmail = helpers.uniqueEmail('bulk-ingress-admin');
  const adminPassword = 'BulkAdmin12345!';
  const bootstrapped = await helpers.api(
    ctx,
    'POST',
    '/admin/bootstrap',
    { name: 'مدیر ورودی', email: adminEmail, password: 'BootstrapSecret12345!' },
    undefined,
    { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET, ...from('192.0.2.10') }
  );
  assert.equal(bootstrapped.status, 201, JSON.stringify(bootstrapped.body));
  const adminFirstLogin = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
    email: adminEmail,
    password: 'BootstrapSecret12345!'
  });
  assert.equal(adminFirstLogin.status, 201, JSON.stringify(adminFirstLogin.body));
  const adminChanged = await helpers.api(
    ctx,
    'POST',
    '/auth/password',
    { currentPassword: 'BootstrapSecret12345!', newPassword: adminPassword },
    adminFirstLogin.body.accessToken
  );
  assert.equal(adminChanged.status, 201, JSON.stringify(adminChanged.body));
  const adminLogin = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email: adminEmail, password: adminPassword });
  assert.equal(adminLogin.status, 201, JSON.stringify(adminLogin.body));
  const adminToken = adminLogin.body.accessToken as string;

  const teacherEmail = helpers.uniqueEmail('bulk-ingress-teacher');
  const teacherPassword = 'Secret12345';
  const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
    name: 'معلم ورودی',
    email: teacherEmail,
    password: teacherPassword,
    workspaceName: 'کارگاه ورودی'
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
  const teacherLogin = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
    email: teacherEmail,
    password: teacherPassword
  });
  assert.equal(teacherLogin.status, 201, JSON.stringify(teacherLogin.body));
  const teacherToken = teacherLogin.body.accessToken as string;
  const workspaceId = registered.body.workspace.id as string;

  // ------------------------------------- 1. refused before the body is read

  // A body above the route's own 24 MB limit: with the parser first this is a 413.
  const oversizedTicket = JSON.stringify({
    workspaceId,
    category: 'technical',
    subject: 'پیوست بزرگ',
    body: 'x'.repeat(24 * 1024 * 1024 + 4096)
  });
  assert.ok(oversizedTicket.length > 24 * 1024 * 1024, 'the fixture is larger than the route limit');

  const anonymous = await send(ctx.base, 'POST', '/support/tickets', oversizedTicket, from('198.51.100.1'));
  assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body).slice(0, 200));
  assert.equal(anonymous.body.error.code, 'UNAUTHORIZED');

  const anonymousReply = await send(ctx.base, 'POST', `/support/tickets/${TICKET_ID}/messages`, oversizedTicket, from('198.51.100.2'));
  assert.equal(anonymousReply.status, 401, JSON.stringify(anonymousReply.body).slice(0, 200));

  const anonymousAdmin = await send(
    ctx.base,
    'POST',
    `/admin/support/tickets/${TICKET_ID}/messages`,
    oversizedTicket,
    from('198.51.100.3')
  );
  assert.equal(anonymousAdmin.status, 401, JSON.stringify(anonymousAdmin.body).slice(0, 200));

  const oversizedPackage = Buffer.alloc(26 * 1024 * 1024 + 4096, 0x50);
  const anonymousPackage = await send(
    ctx.base,
    'POST',
    `/workspaces/${workspaceId}/game-packages`,
    oversizedPackage,
    { 'content-type': 'application/zip', ...from('198.51.100.4') }
  );
  assert.equal(anonymousPackage.status, 401, JSON.stringify(anonymousPackage.body).slice(0, 200));

  // -------------------------------- 2. invalid credential → real auth says no

  const forgedTicket = await send(
    ctx.base,
    'POST',
    '/support/tickets',
    JSON.stringify({ workspaceId, category: 'technical', subject: 'جعلی', body: 'سلام' }),
    { authorization: 'Bearer not-a-real-session', ...from('198.51.100.5') }
  );
  assert.equal(forgedTicket.status, 401, JSON.stringify(forgedTicket.body));
  assert.equal(forgedTicket.body.error.code, 'UNAUTHORIZED');

  const forgedPackage = await send(
    ctx.base,
    'POST',
    `/workspaces/${workspaceId}/game-packages`,
    Buffer.from('<!doctype html><html><body>ok</body></html>', 'utf8'),
    {
      'content-type': 'text/html',
      authorization: 'Bearer not-a-real-session',
      'x-file-name': encodeURIComponent('forged.html'),
      ...from('198.51.100.6')
    }
  );
  assert.equal(forgedPackage.status, 401, JSON.stringify(forgedPackage.body));

  // ------------------------------- 3. the size limits are still where they were

  const tooLargeTicket = await send(ctx.base, 'POST', '/support/tickets', oversizedTicket, {
    authorization: 'Bearer not-a-real-session',
    ...from('198.51.100.7')
  });
  assert.equal(tooLargeTicket.status, 413, JSON.stringify(tooLargeTicket.body).slice(0, 200));
  assert.equal(tooLargeTicket.body.error.code, 'PAYLOAD_TOO_LARGE');

  const tooLargePackage = await send(ctx.base, 'POST', `/workspaces/${workspaceId}/game-packages`, oversizedPackage, {
    'content-type': 'application/zip',
    authorization: 'Bearer not-a-real-session',
    'x-file-name': encodeURIComponent('huge.zip'),
    ...from('198.51.100.8')
  });
  assert.equal(tooLargePackage.status, 413, JSON.stringify(tooLargePackage.body).slice(0, 200));
  assert.equal(tooLargePackage.body.error.code, 'PAYLOAD_TOO_LARGE');

  // ------------------------------ 4. an authorized client can still upload

  let ticketId = '';
  await t.test('an authorized teacher creates a ticket with an image', async () => {
    const created = await send(
      ctx.base,
      'POST',
      '/support/tickets',
      JSON.stringify({
        workspaceId,
        category: 'technical',
        subject: 'مشکل در ورود',
        body: 'هنگام ورود پیام خطا می‌گیرم.',
        attachments: [{ filename: 'screen.png', data: PNG }]
      }),
      { authorization: `Bearer ${teacherToken}`, ...from('198.51.100.11') }
    );
    assert.equal(created.status, 201, JSON.stringify(created.body).slice(0, 300));
    assert.equal(created.body.item.messages[0].attachments.length, 1);
    ticketId = created.body.item.id;
  });

  await t.test('an authorized teacher replies to the ticket with an image', async () => {
    const reply = await send(
      ctx.base,
      'POST',
      `/support/tickets/${ticketId}/messages`,
      JSON.stringify({ body: 'پیوست دوم', attachments: [{ filename: 'again.png', data: PNG }] }),
      { authorization: `Bearer ${teacherToken}`, ...from('198.51.100.12') }
    );
    assert.equal(reply.status, 201, JSON.stringify(reply.body).slice(0, 300));
  });

  await t.test('an authorized admin replies to the ticket with an image', async () => {
    const reply = await send(
      ctx.base,
      'POST',
      `/admin/support/tickets/${ticketId}/messages`,
      JSON.stringify({ body: 'پاسخ پشتیبانی', attachments: [{ filename: 'answer.png', data: PNG }] }),
      { authorization: `Bearer ${adminToken}`, ...from('198.51.100.13') }
    );
    assert.equal(reply.status, 201, JSON.stringify(reply.body).slice(0, 300));
  });

  await t.test('an authorized teacher uploads a game package', async () => {
    const html = [
      '<!doctype html><html dir="rtl"><head><meta charset="utf-8"><title>بازی</title></head><body>',
      '<script>window.parent.postMessage({ channel: "xdars-game", version: 1, type: "game_completed" }, "*");</script>',
      '</body></html>'
    ].join('\n');
    const uploaded = await send(
      ctx.base,
      'POST',
      `/workspaces/${workspaceId}/game-packages?resultMode=self_reported`,
      Buffer.from(html, 'utf8'),
      {
        'content-type': 'text/html',
        authorization: `Bearer ${teacherToken}`,
        'x-file-name': encodeURIComponent('bridge-game.html'),
        ...from('198.51.100.14')
      }
    );
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body).slice(0, 300));
    assert.equal(uploaded.body.validation.ok, true);
  });

  // --------------------------- 5. rate limit, and families stay independent

  await t.test('the per-address budget is enforced at ingress, per family', async () => {
    const ip = '198.51.100.21';
    const small = JSON.stringify({ body: 'پیام کوتاه' });
    const statuses: number[] = [];
    // SUPPORT_INGRESS_PER_MINUTE=4 above: the first four reach the app, the
    // fifth is refused at ingress with the API's own 429.
    for (let i = 0; i < 5; i += 1) {
      const result = await send(ctx.base, 'POST', `/support/tickets/${ticketId}/messages`, small, {
        authorization: `Bearer ${teacherToken}`,
        ...from(ip)
      });
      statuses.push(result.status);
      if (result.status === 429) assert.equal(result.body.error.code, 'RATE_LIMITED');
    }
    assert.deepEqual(statuses.slice(0, 4), [201, 201, 201, 201], 'the requests within budget reach the app: ' + JSON.stringify(statuses));
    assert.equal(statuses[4], 429, 'the request over budget is refused at ingress: ' + JSON.stringify(statuses));

    // A read of the same path from the same address is not charged.
    const read = await send(ctx.base, 'GET', '/support/tickets', undefined as any, {
      authorization: `Bearer ${teacherToken}`,
      ...from(ip)
    });
    assert.equal(read.status, 200, 'a read is never rate-limited by the upload budget');

    // The game window has its own budget, so the exhausted support budget does
    // not block a package upload from the same address.
    const secondHtml = [
      '<!doctype html><html dir="rtl"><head><meta charset="utf-8"><title>بازی دوم</title></head><body>',
      '<script>window.parent.postMessage({ channel: "xdars-game", version: 1, type: "game_completed" }, "*");</script>',
      '</body></html>'
    ].join('\n');
    const packageAfter = await send(
      ctx.base,
      'POST',
      `/workspaces/${workspaceId}/game-packages?resultMode=self_reported`,
      Buffer.from(secondHtml, 'utf8'),
      {
        'content-type': 'text/html',
        authorization: `Bearer ${teacherToken}`,
        'x-file-name': encodeURIComponent('second-game.html'),
        ...from(ip)
      }
    );
    assert.equal(packageAfter.status, 201, JSON.stringify(packageAfter.body).slice(0, 300));
  });
});
