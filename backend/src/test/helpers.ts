import { INestApplication, ValidationPipe } from '@nestjs/common';
import http from 'node:http';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import { DataSource } from 'typeorm';
import { installBodyParsers } from '../common/body-parsers';
import { photoIngress } from '../common/photo-ingress';
import { gamePackageIngress, supportIngress } from '../common/bulk-ingress';
import { contentStudioIngress } from '../common/content-studio-ingress';
import { corsOptions } from '../common/cors';
import { ApiExceptionFilter } from '../common/errors';
import { UuidParamsInterceptor } from '../common/uuid-params.interceptor';
import { aiPayloadGuard } from '../modules/ai/ai-payload';
import { buildDataSource } from '../database/data-source';

export const TEST_DB = process.env.DATABASE_URL_TEST || 'postgres://cmec@localhost:55432/cmec_test';

export async function prepareDatabase() {
  // The suite asserts on a virgin database (one-time super admin bootstrap,
  // unique codes), so every run starts from an empty schema. Only a database
  // whose name ends in *_test is ever reset.
  if (!/\/[^/?]*_test(\?|$)/.test(TEST_DB)) {
    throw new Error('prepareDatabase refuses to reset a database that is not named *_test.');
  }
  const dataSource = buildDataSource(TEST_DB);
  await dataSource.initialize();
  await dataSource.query('DROP SCHEMA IF EXISTS public CASCADE');
  await dataSource.query('CREATE SCHEMA public');
  await dataSource.runMigrations({ transaction: 'each' });
  await dataSource.destroy();
}

export interface TestContext {
  app: INestApplication;
  base: string;
  dataSource: DataSource;
}

export async function startApp(): Promise<TestContext> {
  process.env.DATABASE_URL = TEST_DB;
  // Imported after DATABASE_URL is set: AppModule builds its connection options
  // when the module loads, so a static import would keep the deployment database.
  const { AppModule } = await import('../app.module');
  const app = await NestFactory.create(AppModule, { logger: false, bodyParser: false });
  app.use('/api/v1/ai', aiPayloadGuard);
  // Mirrors main.ts: the photo route's ingress guard runs before its body is
  // buffered, so the suite proves the production order, not a looser one.
  app.use(photoIngress());
  // Mirrors main.ts: the support and game-package guards run before their large
  // bodies are buffered, with the same budgets the deployment uses.
  app.use(supportIngress());
  app.use(gamePackageIngress());
  app.use(contentStudioIngress());
  // The same parser pipeline and limits as main.ts, so the suite proves the
  // production limits rather than a looser copy of them.
  installBodyParsers(app);
  app.setGlobalPrefix('api/v1');
  // Same CORS policy as main.ts, so the upload preflight is exercised for real.
  app.enableCors(corsOptions());
  app.use(cookieParser());
  // Mirrors the production pipe in main.ts so the suite exercises the same
  // whitelist/forbidNonWhitelisted contract.
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
  // Same global pipeline as main.ts, so tests exercise the real request path.
  app.useGlobalInterceptors(new UuidParamsInterceptor());
  app.useGlobalFilters(new ApiExceptionFilter());
  // Mirrors main.ts: only a deployment behind a trusted proxy reads the client
  // address from X-Forwarded-For. Suites about per-address behaviour set
  // TRUST_PROXY=1 for their own process, exactly as such a deployment does.
  if (process.env.TRUST_PROXY === '1') app.getHttpAdapter().getInstance().set('trust proxy', 1);
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const base = url.replace('[::1]', '127.0.0.1') + '/api/v1';
  return { app, base, dataSource: app.get(DataSource) };
}

export interface ApiResult {
  status: number;
  body: any;
}

export async function api(
  ctx: TestContext,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
  extraHeaders?: Record<string, string>
): Promise<ApiResult> {
  const res = await fetch(ctx.base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(extraHeaders || {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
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

/** Raw-body request for the game package upload endpoint. */
export async function apiRaw(
  ctx: TestContext,
  method: string,
  path: string,
  body: Buffer,
  contentType: string,
  token?: string,
  extraHeaders?: Record<string, string>
): Promise<ApiResult> {
  const res = await fetch(ctx.base + path, {
    method,
    headers: {
      'content-type': contentType,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(extraHeaders || {})
    },
    body: new Uint8Array(body)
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

/**
 * Streams a body without a Content-Length header (Node then frames it as
 * `Transfer-Encoding: chunked`), so a limit that only trusts the header can be
 * tested on the wire. The body is written in 16 KB chunks, like a real client.
 */
export async function apiChunked(
  ctx: TestContext,
  method: string,
  path: string,
  body: string,
  token?: string,
  extraHeaders?: Record<string, string>
): Promise<ApiResult> {
  const target = new URL(ctx.base + path);
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method,
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(extraHeaders || {})
        }
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          let parsed: any = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = text;
          }
          resolve({ status: res.statusCode || 0, body: parsed });
        });
      }
    );
    req.on('error', (error: any) => {
      if (settled) return;
      // A 413 can reset the socket while the body is still being written; the
      // status is then reported as 0 instead of hanging the suite.
      if (error?.code === 'EPIPE' || error?.code === 'ECONNRESET') {
        settled = true;
        resolve({ status: 0, body: error.code });
        return;
      }
      settled = true;
      reject(error);
    });
    const size = 16 * 1024;
    for (let i = 0; i < body.length; i += size) req.write(body.slice(i, i + size));
    req.end();
  });
}

/**
 * The shared sign-in limiter lives in PostgreSQL, so its window survives across
 * tests. Cases that create several accounts reset it first.
 */
export async function resetAuthLimits(ctx: TestContext) {
  await ctx.dataSource.query('DELETE FROM auth_rate_limits');
}

/**
 * Fixture: activates a teacher account that was created through the real
 * public registration route. The approval workflow itself is exercised through
 * the admin API in the identity suite; this helper only spares every unrelated
 * test from repeating that setup.
 */
export async function activateTeacherFixture(
  ctx: TestContext,
  userId: string,
  workspaceId: string,
  options: { allowMultipleClasses?: boolean } = {}
) {
  await ctx.dataSource.query(`UPDATE users SET status = 'active', approved_at = now() WHERE id = $1`, [userId]);
  await ctx.dataSource.query(`UPDATE workspaces SET status = 'active' WHERE id = $1`, [workspaceId]);
  // A teacher cannot reach the workspace APIs until their own profile is
  // complete. Tests about other features get a finished profile; the
  // completion workflow itself is asserted separately.
  await ensureTeacherProfile(ctx, userId);
  // The platform allows one active class per teacher unless an administrator
  // grants the permission. A suite that is not about that policy builds its
  // classes as an already-granted account; the policy itself is asserted in
  // class-allowance-and-poster, which asks for the default here.
  if (options.allowMultipleClasses !== false) {
    await ctx.dataSource.query(`UPDATE teacher_profiles SET allow_multiple_classes = true WHERE user_id = $1`, [userId]);
  }
}

/** A valid Iranian national code for a fixture teacher, unique per seed. */
export function fixtureNationalCode(seed: number): string {
  const digits = ('1' + String(seed).padStart(8, '0')).slice(-9);
  let sum = 0;
  for (let i = 0; i < 9; i += 1) sum += Number(digits[i]) * (10 - i);
  const remainder = sum % 11;
  return digits + String(remainder < 2 ? remainder : 11 - remainder);
}

const fixtureStudentCodeBase = 20000000 + Math.floor(Math.random() * 50000000);
let fixtureStudentCodeSeed = 0;

/**
 * A valid Iranian national code for a fixture student, unique within this test
 * process. The random base keeps the code space clear of the fixed seeds the
 * suites use for their own fixtures.
 */
export function uniqueNationalCode(): string {
  fixtureStudentCodeSeed += 1;
  return fixtureNationalCode(fixtureStudentCodeBase + fixtureStudentCodeSeed);
}

let fixtureProfileSeed = 0;

/**
 * Inserts (or refreshes) a complete teacher profile row for a fixture account.
 * Uses the same encrypted/HMAC storage the API writes, so nothing in the test
 * setup bypasses the real identity rules.
 */
export async function ensureTeacherProfile(
  ctx: TestContext,
  userId: string,
  overrides: { firstName?: string; lastName?: string; phone?: string; grade?: string; displayName?: string } = {}
) {
  // Imported lazily: the national-code keys are read at call time.
  const { encryptNationalCode, lastFour, nationalCodeHmac } = await import('../modules/auth/national-code');
  fixtureProfileSeed += 1;
  const code = fixtureNationalCode(100000 + fixtureProfileSeed);
  const phone = overrides.phone || '0912' + String(1000000 + fixtureProfileSeed).slice(-7);
  await ctx.dataSource.query(
    `INSERT INTO teacher_profiles
       (user_id, first_name, last_name, national_code_hmac, national_code_enc, national_code_last4, phone, grade, display_name, completed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
     ON CONFLICT (user_id) DO UPDATE SET
       first_name = EXCLUDED.first_name,
       last_name = EXCLUDED.last_name,
       national_code_hmac = EXCLUDED.national_code_hmac,
       national_code_enc = EXCLUDED.national_code_enc,
       national_code_last4 = EXCLUDED.national_code_last4,
       phone = EXCLUDED.phone,
       grade = EXCLUDED.grade,
       display_name = CASE WHEN EXCLUDED.display_name = '' THEN teacher_profiles.display_name ELSE EXCLUDED.display_name END,
       completed_at = now(),
       updated_at = now()`,
    [
      userId,
      overrides.firstName || 'معلم',
      overrides.lastName || 'آزمایشی',
      nationalCodeHmac(code),
      encryptNationalCode(code),
      lastFour(code),
      phone,
      overrides.grade == null ? 'ششم' : overrides.grade,
      overrides.displayName || ''
    ]
  );
}

/**
 * Reverts the newest applied migrations until `targetName` is the most recent
 * one, so a rollback test never hardcodes how many migrations happen to follow
 * the migration it exercises. The caller then undoes the target itself.
 */
export async function undoMigrationsNewerThan(dataSource: DataSource, targetName: string): Promise<void> {
  for (;;) {
    const latest = await dataSource.query('SELECT name FROM migrations ORDER BY id DESC LIMIT 1');
    if (!latest.length || latest[0].name === targetName) return;
    await dataSource.undoLastMigration({ transaction: 'each' });
  }
}

export function uniqueEmail(prefix = 'teacher') {
  return `${prefix}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}@example.com`;
}

/** Usernames are global, so every test run needs its own. */
export function uniqueUsername(prefix = 'student') {
  return `${prefix}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 6)}`;
}
