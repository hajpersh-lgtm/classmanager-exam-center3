import { INestApplication, ValidationPipe } from '@nestjs/common';
import http from 'node:http';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import { DataSource } from 'typeorm';
import { installBodyParsers } from '../common/body-parsers';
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
 * Fixture: provisions a working teacher account directly in the database.
 *
 * Public registration creates a request, and the real approval path (admin API
 * → account with an administrator-set password) needs a super admin, which does
 * not exist yet when the first fixtures are built. Tests that are about other
 * features use this; the approval workflow itself is exercised end to end
 * through the admin API in the teacher identity suite.
 */
export async function provisionTeacherFixture(
  ctx: TestContext,
  options: { name: string; email: string; password: string; workspaceName: string }
) {
  const { hashSecret } = await import('../modules/auth/password');
  const email = options.email.trim().toLowerCase();
  const slug = `${options.workspaceName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30) || 'ws'}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const [user] = await ctx.dataSource.query(
    `INSERT INTO users (name, email, password_hash, status, is_platform_admin, must_change_password, approved_at)
     VALUES ($1, $2, $3, 'active', false, false, now())
     RETURNING id, name, email, status`,
    [options.name, email, hashSecret(options.password)]
  );
  const [workspace] = await ctx.dataSource.query(
    `INSERT INTO workspaces (name, slug, type, owner_user_id, status)
     VALUES ($1, $2, 'teacher', $3, 'active')
     RETURNING id, name, slug, status`,
    [options.workspaceName, slug, user.id]
  );
  await ctx.dataSource.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')`,
    [workspace.id, user.id]
  );
  return { user, workspace };
}

export function uniqueEmail(prefix = 'teacher') {
  return `${prefix}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}@example.com`;
}

/** Usernames are global, so every test run needs its own. */
export function uniqueUsername(prefix = 'student') {
  return `${prefix}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 6)}`;
}
