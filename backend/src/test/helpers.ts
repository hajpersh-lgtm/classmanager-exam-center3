import { INestApplication, ValidationPipe } from '@nestjs/common';
import http from 'node:http';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import express from 'express';
import { DataSource } from 'typeorm';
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
  app.use(
    express.raw({
      type: ['application/zip', 'application/x-zip-compressed', 'text/html', 'application/octet-stream'],
      limit: '26mb'
    })
  );
  app.use(express.json({ limit: '8mb' }));
  app.use(express.urlencoded({ extended: true, limit: '8mb' }));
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
 * Fixture: activates a teacher account that was created through the real
 * public registration route. The approval workflow itself is exercised through
 * the admin API in the identity suite; this helper only spares every unrelated
 * test from repeating that setup.
 */
export async function activateTeacherFixture(ctx: TestContext, userId: string, workspaceId: string) {
  await ctx.dataSource.query(`UPDATE users SET status = 'active', approved_at = now() WHERE id = $1`, [userId]);
  await ctx.dataSource.query(`UPDATE workspaces SET status = 'active' WHERE id = $1`, [workspaceId]);
}

export function uniqueEmail(prefix = 'teacher') {
  return `${prefix}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}@example.com`;
}

/** Usernames are global, so every test run needs its own. */
export function uniqueUsername(prefix = 'student') {
  return `${prefix}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 6)}`;
}
