import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { buildDataSource } from '../database/data-source';
import { MIGRATIONS } from '../database/migrations';
import { HealthMonitoring1700000003200 } from '../database/migrations/1700000003200-HealthMonitoring';
import { ApiExceptionFilter } from '../common/errors';
import {
  HealthService,
  SLOW_DATABASE_MS,
  type HealthCheck,
  type HealthReport
} from '../modules/health/health.service';
import {
  clearOperationalErrors,
  recentOperationalErrors,
  recordOperationalError,
  sanitizePath
} from '../modules/health/error-buffer';

/**
 * Super Admin — operational health centre (Phase I-2).
 *
 * Proven here:
 *  - healthy, degraded and unavailable evaluations are distinguished, with
 *    latency and timestamps, and readiness follows the database only;
 *  - the public surface reveals nothing internal, while the detailed
 *    diagnostics are refused to anonymous callers and to teachers (also with a
 *    forged role header);
 *  - repeated identical failures produce one incident row with a counter, a
 *    recovery closes it, and a later failure opens a new episode;
 *  - the incident list paginates and filters, and an invalid filter is ignored;
 *  - a server-side 500 is sampled for the dashboard without its message or
 *    query string, so a leaked secret can never reach the screen;
 *  - the migration rolls back and re-applies cleanly.
 */
process.env.NATIONAL_CODE_HMAC_KEY = process.env.NATIONAL_CODE_HMAC_KEY || 'health-monitoring-hmac-key-2026-abcdef';
process.env.NATIONAL_CODE_ENC_KEY = process.env.NATIONAL_CODE_ENC_KEY || 'health-monitoring-encryption-key-2026-ab';
const BOOTSTRAP_SECRET = 'health-monitoring-bootstrap-secret-2026-very-long';
process.env.SUPER_ADMIN_BOOTSTRAP_SECRET = BOOTSTRAP_SECRET;
/**
 * The state tests below stub the DataSource, but the `configuration` check
 * reads the real process environment. CI sets only DATABASE_URL_TEST, so
 * without this the check correctly reports the database URL as missing and the
 * whole report becomes `unavailable` — the exact failure the three state tests
 * used to hit. These tests never open a connection; the integration test
 * replaces this value with its own throwaway database.
 */
process.env.DATABASE_URL =
  process.env.DATABASE_URL || process.env.DATABASE_URL_TEST || 'postgres://cmec@localhost:5432/cmec_test';

const BASE_URL = process.env.DATABASE_URL_TEST || 'postgres://******@localhost:55432/cmec_test';
const DB_NAME = `cmec_health_${process.pid}_${randomBytes(3).toString('hex')}_test`;

function withDatabase(url: string, name: string): string {
  const match = /^(postgres(?:ql)?:\/\/[^/]+\/)[^?]*(\?.*)?$/i.exec(url);
  if (!match) throw new Error('DATABASE_URL_TEST must look like postgres://******@host:5432/database');
  return `${match[1]}${name}${match[2] || ''}`;
}

async function createDatabase(admin: Client, name: string): Promise<boolean> {
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    return true;
  } catch (error: any) {
    if (error?.code === '42P04') return true;
    if (error?.code === '42501') return false;
    throw error;
  }
}

function component(report: HealthReport, name: string): HealthCheck {
  const found = report.checks.find((check) => check.component === name);
  assert.ok(found, `the report includes the ${name} check`);
  return found!;
}

/**
 * A DataSource stand-in for the state tests: it answers the three queries the
 * service makes, and can fail or slow down only the liveness probe so a
 * database fault is simulated without breaking the app under test.
 */
function stubDataSource(options: {
  applied?: number;
  appliedNames?: string[];
  failSelectOne?: boolean;
  delaySelectOneMs?: number;
  failMigrations?: boolean;
  uninitialised?: boolean;
} = {}): { dataSource: DataSource; queries: () => number } {
  let queries = 0;
  const registered = MIGRATIONS.map((migration) => String((migration as any).name || ''));
  const applied = options.applied === undefined ? MIGRATIONS.length : options.applied;
  // The service reads migration *names*: a count alone cannot tell a renamed
  // migration from a missing one.
  const names = options.appliedNames || registered.slice(0, applied);
  const dataSource = {
    query: async (sql: string) => {
      queries += 1;
      if (/SELECT 1/.test(sql)) {
        if (options.delaySelectOneMs) {
          await new Promise((resolve) => setTimeout(resolve, options.delaySelectOneMs));
        }
        if (options.failSelectOne) throw new Error('connect ECONNREFUSED 10.0.0.7:5432 postgres://user:hunter2@host/db');
        return [{ '?column?': 1 }];
      }
      if (/FROM migrations/.test(sql)) {
        if (options.uninitialised) {
          throw Object.assign(new Error('relation "migrations" does not exist'), { code: '42P01' });
        }
        if (options.failMigrations) throw new Error('relation "migrations" does not exist');
        return names.map((name) => ({ name }));
      }
      if (/FROM health_incidents/.test(sql)) return [{ open: 0 }];
      return [];
    },
    transaction: async (fn: (manager: any) => Promise<unknown>) => fn({ query: async () => ({}) })
  };
  return { dataSource: dataSource as unknown as DataSource, queries: () => queries };
}

// ---------------------------------------------------------------- unit states

test('a healthy evaluation reports every component, latency and timestamps', async () => {
  const { dataSource } = stubDataSource();
  const service = new HealthService(dataSource);
  const report = await service.report(true);

  assert.equal(report.status, 'healthy');
  assert.equal(report.checks.length, 5);
  assert.deepEqual(
    report.checks.map((check) => check.component),
    ['api', 'database', 'migrations', 'storage', 'configuration']
  );
  report.checks.forEach((check) => {
    assert.equal(check.status, 'healthy', `${check.component} is healthy`);
    assert.equal(typeof check.latencyMs, 'number');
    assert.ok(Number.isFinite(check.latencyMs));
    assert.ok(!Number.isNaN(Date.parse(check.checkedAt)), `${check.component} carries a timestamp`);
    assert.ok(check.lastSuccessAt, `${check.component} remembers its last success`);
  });
  assert.deepEqual(report.migrations, { applied: MIGRATIONS.length, registered: MIGRATIONS.length, pending: 0 });
  assert.equal(report.schema!.state, 'current', 'the schema is reported separately from connectivity');
  assert.deepEqual(report.schema!.pendingMigrations, []);
  assert.deepEqual(report.schema!.unknownMigrations, []);
  assert.equal(report.schema!.appliedVersion, report.schema!.registeredVersion);
  assert.ok(report.uptimeSeconds >= 0);
  assert.equal(report.cached, false);
});

test('a slow database is degraded, not unavailable', async () => {
  const { dataSource } = stubDataSource({ delaySelectOneMs: SLOW_DATABASE_MS + 60 });
  const report = await new HealthService(dataSource).report(true);

  assert.equal(component(report, 'database').status, 'degraded');
  assert.ok(component(report, 'database').latencyMs > SLOW_DATABASE_MS);
  assert.equal(report.status, 'degraded', 'the overall status follows the worst component');
});

test('an unreachable database is unavailable and takes the schema check with it', async () => {
  const { dataSource } = stubDataSource({ failSelectOne: true });
  const report = await new HealthService(dataSource).report(true);

  assert.equal(component(report, 'database').status, 'unavailable');
  assert.equal(component(report, 'migrations').status, 'unavailable');
  assert.equal(report.status, 'unavailable');
  assert.equal(report.migrations, null);
  // The driver message names a host and a password; it must never be echoed.
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('hunter2'), false);
  assert.equal(serialized.includes('10.0.0.7'), false);
});

test('pending migrations degrade the schema check', async () => {
  const latest = String((MIGRATIONS[MIGRATIONS.length - 1] as any).name || '');
  const { dataSource } = stubDataSource({ applied: MIGRATIONS.length - 1 });
  const report = await new HealthService(dataSource).report(true);

  assert.equal(component(report, 'migrations').status, 'degraded');
  assert.equal(report.migrations!.pending, 1);
  assert.equal(report.schema!.state, 'pending');
  assert.deepEqual(report.schema!.pendingMigrations, [latest]);
  assert.equal(report.status, 'degraded');
});

test('a skipped migration is detected by name, not by count', async () => {
  // The same number of applied rows, but one of them is not the migration this
  // release registers: a count comparison would call this healthy.
  const registered = MIGRATIONS.map((migration) => String((migration as any).name || ''));
  const latest = registered[registered.length - 1];
  const names = registered.slice(0, -1).concat('SkippedInDeployment1700000003400');
  const report = await new HealthService(stubDataSource({ appliedNames: names }).dataSource).report(true);

  assert.equal(component(report, 'migrations').status, 'degraded');
  assert.equal(report.schema!.state, 'inconsistent');
  assert.deepEqual(report.schema!.unknownMigrations, ['SkippedInDeployment1700000003400']);
  assert.deepEqual(report.schema!.pendingMigrations, [latest]);
});

test('a database that ran a migration this release does not know is inconsistent', async () => {
  const registered = MIGRATIONS.map((migration) => String((migration as any).name || ''));
  const report = await new HealthService(
    stubDataSource({ appliedNames: registered.concat('FutureRelease1700000003500') }).dataSource
  ).report(true);

  assert.equal(report.schema!.state, 'inconsistent');
  assert.equal(report.schema!.pending, 0, 'nothing is pending, the database is simply ahead');
  assert.deepEqual(report.schema!.unknownMigrations, ['FutureRelease1700000003500']);
  assert.equal(report.status, 'degraded');
});

test('an uninitialised schema is reported as such, not as a healthy database', async () => {
  const report = await new HealthService(stubDataSource({ uninitialised: true }).dataSource).report(true);

  assert.equal(component(report, 'database').status, 'healthy');
  assert.equal(component(report, 'migrations').status, 'degraded');
  assert.equal(report.schema!.state, 'uninitialised');
  assert.equal(report.schema!.applied, 0);
});

test('an unreadable migration table is reported without the driver message', async () => {
  const { dataSource } = stubDataSource({ failMigrations: true });
  const report = await new HealthService(dataSource).report(true);

  assert.equal(component(report, 'migrations').status, 'unavailable');
  assert.equal(JSON.stringify(report).includes('relation "migrations"'), false);
});

test('readiness follows the database only', async () => {
  const healthy = await new HealthService(stubDataSource().dataSource).readiness();
  assert.equal(healthy.ready, true);

  const dead = await new HealthService(stubDataSource({ failSelectOne: true }).dataSource).readiness();
  assert.equal(dead.ready, false);

  // A slow database still serves traffic, so it is ready even though degraded.
  const slow = await new HealthService(stubDataSource({ delaySelectOneMs: SLOW_DATABASE_MS + 60 }).dataSource).readiness();
  assert.equal(slow.ready, true);
});

test('the report is cached, and a forced evaluation probes again', async () => {
  const stub = stubDataSource();
  const service = new HealthService(stub.dataSource);
  const first = await service.report(false);
  const callsAfterFirst = stub.queries();
  const second = await service.report(false);

  assert.equal(second.cached, true, 'a second read within the TTL comes from the cache');
  assert.equal(second.checkedAt, first.checkedAt);
  assert.equal(second.openIncidents, 0, 'a cached answer still carries the open-incident count');
  assert.equal(stub.queries(), callsAfterFirst, 'a cached answer runs no query at all');

  const forced = await service.report(true);
  assert.equal(forced.cached, false);
  assert.ok(stub.queries() > callsAfterFirst, 'a forced refresh probes the dependencies again');
});

test('concurrent evaluations are coalesced into one probe', async () => {
  const stub = stubDataSource({ delaySelectOneMs: 60 });
  const service = new HealthService(stub.dataSource);
  const [a, b] = await Promise.all([service.report(true), service.report(true)]);
  assert.equal(a.checkedAt, b.checkedAt);
  // One database probe (SELECT 1) for both callers, not two.
  assert.equal(stub.queries(), 3, 'SELECT 1, migrations and the incident count ran once');
});

// ------------------------------------------------------- error buffer wiring

test('a server-side error is sampled without its message or query string', () => {
  clearOperationalErrors();
  const filter = new ApiExceptionFilter();
  const res: any = { statusCode: 200, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  const host: any = {
    switchToHttp: () => ({
      getResponse: () => res,
      getRequest: () => ({ method: 'POST', originalUrl: '/api/v1/support/tickets/6f1e0b1e-7c1a-4c62-9f2b-2f6a1c0d9e11?token=super-secret#frag' })
    })
  };

  filter.catch(new Error('connect failed postgres://xdars:hunter2@db.internal:5432/xdars'), host);
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: { code: 'INTERNAL', message: 'خطای داخلی سرور. لطفاً دوباره تلاش کنید.' } });

  const samples = recentOperationalErrors(5);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].method, 'POST');
  assert.equal(samples[0].path, '/api/v1/support/tickets/:id');
  assert.equal(samples[0].status, 500);
  const serialized = JSON.stringify(samples);
  assert.equal(serialized.includes('hunter2'), false);
  assert.equal(serialized.includes('db.internal'), false);
  assert.equal(serialized.includes('super-secret'), false);

  // The same error twice is one entry with a counter, not two entries.
  filter.catch(new Error('again'), host);
  const collapsed = recentOperationalErrors(5);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].count, 2);
  clearOperationalErrors();
});

test('sanitizePath redacts national IDs, phone numbers and encoded identifiers', () => {
  // A plain ten-digit national ID in the path.
  assert.equal(
    sanitizePath('/api/v1/students/0012345678/answers?token=secret'),
    '/api/v1/students/:id/answers'
  );
  // An eleven-digit phone-like value.
  assert.equal(sanitizePath('/api/v1/parents/09123456789'), '/api/v1/parents/:id');
  // Percent-encoded digits must be decoded before the numeric redaction.
  assert.equal(
    sanitizePath('/api/v1/students/%30%30%31%32%33%34%35%36%37%38/answers'),
    '/api/v1/students/:id/answers'
  );
  // Double encoding cannot smuggle the identifier past the redaction either.
  assert.equal(
    sanitizePath('/api/v1/students/%2530%2530%2531%2532%2533%2534%2535%2536%2537%2538'),
    '/api/v1/students/:id'
  );
  // An encoded query separator is stripped after decoding, not before.
  assert.equal(sanitizePath('/api/v1/exams/42%3Ftoken%3Dsecret'), '/api/v1/exams/42');
  // Even a delimiter encoded more than twice cannot smuggle parameters in.
  assert.equal(sanitizePath('/api/v1/exams/42%253Ftoken%253Dsecret'), '/api/v1/exams/42');
  assert.equal(sanitizePath('/api/v1/exams/42%25253Ftoken%25253Dsecret'), '/api/v1/exams/42');
  // An identifier embedded in a longer segment keeps the segment readable.
  assert.equal(sanitizePath('/api/v1/receipts/INV-123456789'), '/api/v1/receipts/INV-:id');
  // UUIDs, query strings, fragments and an absolute URL's host never survive.
  assert.equal(
    sanitizePath('/api/v1/support/tickets/6f1e0b1e-7c1a-4c62-9f2b-2f6a1c0d9e11?token=secret#frag'),
    '/api/v1/support/tickets/:id'
  );
  assert.equal(
    sanitizePath('https://internal.example.com/api/v1/students/1234567890'),
    '/api/v1/students/:id'
  );
  // Normal route names stay readable.
  assert.equal(sanitizePath('/api/v1/admin/health/incidents?status=open'), '/api/v1/admin/health/incidents');
  assert.equal(sanitizePath('/api/v1/exams/42/results'), '/api/v1/exams/42/results');
});

test('an operational-error sample never carries an identifier, a token or a query string', () => {
  clearOperationalErrors();
  recordOperationalError({
    method: 'POST',
    path: '/api/v1/students/0012345678/answers?token=super-secret&nationalCode=0012345678#frag',
    status: 500,
    code: 'INTERNAL'
  });
  const samples = recentOperationalErrors(5);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].path, '/api/v1/students/:id/answers');
  const serialized = JSON.stringify(samples);
  for (const secret of ['0012345678', 'super-secret', 'nationalCode', 'frag', '%30']) {
    assert.equal(serialized.includes(secret), false, `the sample must not carry "${secret}"`);
  }
  clearOperationalErrors();
});

// ------------------------------------------------------------- integration

test('health centre: public surface, authorization, incidents and recovery', async (t) => {
  const testUrl = withDatabase(BASE_URL, DB_NAME);
  process.env.DATABASE_URL_TEST = testUrl;
  process.env.DATABASE_URL = testUrl;

  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  if (!(await createDatabase(admin, DB_NAME))) {
    await admin.end();
    t.skip('the test role cannot CREATE DATABASE; this test needs a role with CREATEDB (CI uses postgres)');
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

  const adminState = { token: '', password: 'HealthAdmin12345!' };

  async function bootstrapAdmin() {
    const created = await helpers.api(
      ctx,
      'POST',
      '/admin/bootstrap',
      { name: 'مدیر سلامت', email: helpers.uniqueEmail('health-admin'), password: 'BootstrapSecret12345!' },
      undefined,
      { 'x-super-admin-bootstrap-secret': BOOTSTRAP_SECRET }
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: 'BootstrapSecret12345!'
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const changed = await helpers.api(
      ctx,
      'POST',
      '/auth/password',
      { currentPassword: 'BootstrapSecret12345!', newPassword: adminState.password },
      login.body.accessToken
    );
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    const fresh = await helpers.api(ctx, 'POST', '/auth/teacher/login', {
      email: created.body.user.email,
      password: adminState.password
    });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    adminState.token = fresh.body.accessToken;
  }

  async function teacher(label: string) {
    await helpers.resetAuthLimits(ctx);
    const email = helpers.uniqueEmail('health-teacher');
    const registered = await helpers.api(ctx, 'POST', '/auth/teacher/register', {
      name: label,
      email,
      password: 'Secret12345',
      workspaceName: label + ' workspace'
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    await helpers.activateTeacherFixture(ctx, registered.body.user.id, registered.body.workspace.id);
    const login = await helpers.api(ctx, 'POST', '/auth/teacher/login', { email, password: 'Secret12345' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { token: login.body.accessToken, workspaceId: registered.body.workspace.id };
  }

  await bootstrapAdmin();
  const alice = await teacher('آلیس');

  await t.test('the public health surface reveals nothing internal', async () => {
    const health = await helpers.api(ctx, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.deepEqual(Object.keys(health.body).sort(), ['apiVersion', 'application', 'deployedCommit', 'status', 'time', 'version']);

    const live = await helpers.api(ctx, 'GET', '/health/live');
    assert.equal(live.status, 200);
    assert.deepEqual(live.body, { status: 'ok' });

    const ready = await helpers.api(ctx, 'GET', '/health/ready');
    assert.equal(ready.status, 200);
    assert.deepEqual(ready.body, { status: 'ok' });

    // The old detail alias stays, but answers like readiness: no diagnostics.
    const db = await helpers.api(ctx, 'GET', '/health/db');
    assert.equal(db.status, 200);
    assert.deepEqual(db.body, { status: 'ok' });
  });

  await t.test('anonymous callers and teachers cannot read the diagnostics', async () => {
    const anonymous = await helpers.api(ctx, 'GET', '/admin/health');
    assert.equal(anonymous.status, 401);
    const anonymousIncidents = await helpers.api(ctx, 'GET', '/admin/health/incidents');
    assert.equal(anonymousIncidents.status, 401);
    const anonymousRefresh = await helpers.api(ctx, 'POST', '/admin/health/refresh', {});
    assert.equal(anonymousRefresh.status, 401);

    const teacherReport = await helpers.api(ctx, 'GET', '/admin/health', undefined, alice.token);
    assert.equal(teacherReport.status, 403);
    const teacherIncidents = await helpers.api(ctx, 'GET', '/admin/health/incidents', undefined, alice.token);
    assert.equal(teacherIncidents.status, 403);
    const teacherRefresh = await helpers.api(ctx, 'POST', '/admin/health/refresh', {}, alice.token);
    assert.equal(teacherRefresh.status, 403);

    // A forged role header is never consulted: the role comes from the account.
    const forged = await helpers.api(ctx, 'GET', '/admin/health', undefined, alice.token, {
      'x-admin-role': 'super_admin',
      'x-platform-admin': 'true',
      'x-permission': 'admin.health.view'
    });
    assert.equal(forged.status, 403);
  });

  await t.test('the super admin gets the full, sanitized report', async () => {
    const response = await helpers.api(ctx, 'GET', '/admin/health', undefined, adminState.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const report = response.body;

    assert.equal(report.status, 'healthy', JSON.stringify(report.checks));
    // The readiness probes above already warmed the shared cache, so this read
    // may legitimately be cached; the refresh subtest below proves the flip.
    assert.equal(typeof report.cached, 'boolean');
    assert.equal(report.checks.length, 5);
    assert.equal(component(report, 'database').status, 'healthy');
    assert.equal(component(report, 'migrations').status, 'healthy');
    assert.equal(report.migrations.pending, 0);
    assert.equal(report.migrations.applied, MIGRATIONS.length);
    assert.ok(Number.isFinite(report.uptimeSeconds));
    assert.equal(typeof report.openIncidents, 'number');
    assert.ok(Array.isArray(report.recentErrors));

    // No environment value, connection string or key material is in the body.
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes(process.env.NATIONAL_CODE_HMAC_KEY!), false);
    assert.equal(serialized.includes(process.env.NATIONAL_CODE_ENC_KEY!), false);
    assert.equal(serialized.includes('postgres://'), false);
    assert.equal(serialized.includes('password'), false);
  });

  await t.test('the admin report never carries a national ID or a query-string secret', async () => {
    recordOperationalError({
      method: 'POST',
      path: '/api/v1/students/0012345678/answers?token=report-super-secret#frag',
      status: 500,
      code: 'INTERNAL'
    });
    const response = await helpers.api(ctx, 'GET', '/admin/health', undefined, adminState.token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.ok(Array.isArray(response.body.recentErrors));
    assert.ok(response.body.recentErrors.length >= 1, 'the recorded error is listed');
    const serialized = JSON.stringify(response.body);
    for (const secret of ['0012345678', 'report-super-secret', 'frag']) {
      assert.equal(serialized.includes(secret), false, `the report must not carry "${secret}"`);
    }
    assert.equal(
      response.body.recentErrors.some((sample: any) => sample.path === '/api/v1/students/:id/answers'),
      true,
      'the route shape stays useful to the operator'
    );
    clearOperationalErrors();
  });

  await t.test('the dashboard read is cached; the explicit refresh is a fresh probe', async () => {
    const cached = await helpers.api(ctx, 'GET', '/admin/health', undefined, adminState.token);
    assert.equal(cached.status, 200);
    assert.equal(cached.body.cached, true, 'a second read inside the TTL is served from the cache');

    const refreshed = await helpers.api(ctx, 'POST', '/admin/health/refresh', {}, adminState.token);
    assert.equal(refreshed.status, 201, JSON.stringify(refreshed.body));
    assert.equal(refreshed.body.cached, false);
    assert.equal(refreshed.body.status, 'healthy');
  });

  const flaky = () =>
    ({
      query: async (sql: string, params?: unknown[]) => {
        if (/SELECT 1/.test(sql)) throw new Error('connect ECONNREFUSED 10.9.9.9:5432 postgres://u:p@h/db');
        return ctx.dataSource.query(sql, params);
      },
      transaction: (fn: any) => ctx.dataSource.transaction(fn)
    }) as unknown as DataSource;

  await t.test('repeated identical failures dedupe; recovery closes the incident', async () => {
    const failing = new HealthService(flaky());
    await failing.report(true);
    await failing.report(true);

    const open = await failing.incidents({ status: 'open', component: 'database' });
    assert.equal(open.total, 1, 'two identical failures are one open incident');
    assert.equal(open.items[0].occurrences, 2, 'the repeat is counted, not duplicated');
    assert.equal(open.items[0].severity, 'unavailable');
    assert.equal(open.items[0].status, 'open');
    assert.equal(open.items[0].resolvedAt, null);
    assert.equal(JSON.stringify(open).includes('10.9.9.9'), false, 'the incident stores the fixed reason, never the driver message');

    const recovered = new HealthService(ctx.dataSource);
    await recovered.report(true);

    const stillOpen = await recovered.incidents({ status: 'open', component: 'database' });
    assert.equal(stillOpen.total, 0, 'recovery closes the open incident');
    const resolved = await recovered.incidents({ status: 'resolved', component: 'database' });
    assert.equal(resolved.total, 1);
    assert.ok(resolved.items[0].resolvedAt, 'the recovery time is recorded');
    assert.ok(resolved.items[0].durationSeconds >= 0);

    // A new failure after recovery is a new episode, not a reopen of the old row.
    await failing.report(true);
    const again = await failing.incidents({ status: 'open', component: 'database' });
    assert.equal(again.total, 1);
    assert.notEqual(again.items[0].id, resolved.items[0].id);
  });

  await t.test('the incident list paginates and filters, and ignores a bad filter', async () => {
    const page = await helpers.api(
      ctx,
      'GET',
      '/admin/health/incidents?status=resolved&component=database&page=1&pageSize=1',
      undefined,
      adminState.token
    );
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.body.total, 1);
    assert.equal(page.body.items.length, 1);
    assert.equal(page.body.pageSize, 1);

    const all = await helpers.api(ctx, 'GET', '/admin/health/incidents', undefined, adminState.token);
    assert.equal(all.status, 200);
    assert.ok(all.body.total >= 2, 'the open and the resolved episode are both listed');

    const hostile = await helpers.api(
      ctx,
      'GET',
      '/admin/health/incidents?component=' + encodeURIComponent("' OR 1=1 --") + '&pageSize=100000',
      undefined,
      adminState.token
    );
    assert.equal(hostile.status, 200, 'an unknown component filter is ignored, not interpolated');
    assert.equal(hostile.body.pageSize, 100, 'the page size is capped');
    assert.ok(hostile.body.total >= 2, 'the ignored filter does not narrow or widen the result');
  });

  await t.test('the report lists an open incident while the failure lasts', async () => {
    const failing = new HealthService(flaky());
    const report = await failing.report(true);
    assert.equal(report.status, 'unavailable');
    assert.ok(report.openIncidents >= 1);

    // Restore the real state so the remaining assertions see a healthy system.
    await new HealthService(ctx.dataSource).report(true);
  });
});

test('the health migration rolls back and re-applies cleanly', async (t) => {
  const database = `cmec_health_rollback_${process.pid}_${randomBytes(3).toString('hex')}`;
  const admin = new Client({ connectionString: BASE_URL });
  await admin.connect();
  if (!(await createDatabase(admin, database))) {
    await admin.end();
    t.skip('the test role cannot CREATE DATABASE; this test needs a role with CREATEDB (CI uses postgres)');
    return;
  }

  const dataSource = buildDataSource(withDatabase(BASE_URL, database));
  await dataSource.initialize();
  try {
    await dataSource.runMigrations({ transaction: 'each' });
    const runner = dataSource.createQueryRunner();
    await runner.connect();
    try {
      const migration = new HealthMonitoring1700000003200();
      await migration.down(runner);
      const dropped = await runner.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name = 'health_incidents'`
      );
      assert.equal(dropped.length, 0, 'a rollback drops the incident table');
      const kept = await runner.query(
        `SELECT count(*)::int AS n FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name IN ('users', 'audit_events', 'support_tickets')`
      );
      assert.equal(kept[0].n, 3, 'the audit trail and every other table survive the rollback');

      await migration.up(runner);
      const reapplied = await runner.query(
        `SELECT count(*)::int AS n FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name = 'health_incidents'`
      );
      assert.equal(reapplied[0].n, 1, 'the migration can be re-applied after a rollback');
    } finally {
      await runner.release();
    }
  } finally {
    await dataSource.destroy();
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.end();
  }
});
