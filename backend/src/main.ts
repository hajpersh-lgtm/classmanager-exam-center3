import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { ApiExceptionFilter } from './common/errors';
import { UuidParamsInterceptor } from './common/uuid-params.interceptor';
import { assertConfig, config } from './config';

async function bootstrap() {
  assertConfig();
  // CMQ packages and backups carry inline images, so the JSON body is allowed
  // to exceed Express's 100 KB default.
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  // Uploaded HTML5 games arrive as the raw file, never multipart.
  app.use(
    express.raw({
      type: ['application/zip', 'application/x-zip-compressed', 'text/html', 'application/octet-stream'],
      limit: '26mb'
    })
  );
  app.use(express.json({ limit: '8mb' }));
  app.use(express.urlencoded({ extended: true, limit: '8mb' }));

  app.setGlobalPrefix('api/v1');
  app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cookieParser());
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: false }));
  app.useGlobalInterceptors(new UuidParamsInterceptor());
  app.useGlobalFilters(new ApiExceptionFilter());

  const origins = config.appOrigin.split(',').map((value) => value.trim()).filter(Boolean);
  app.enableCors({
    origin: origins.length ? origins : false,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token']
  });

  const server = app.getHttpAdapter().getInstance();
  server.get('/health', (_req, res) => res.json({ status: 'ok', version: config.version }));
  if (config.trustProxy) server.set('trust proxy', 1);

  await app.listen(config.port, '0.0.0.0');
  // eslint-disable-next-line no-console
  console.log(`Xdars API ${config.version} on :${config.port} (${config.nodeEnv})`);
}

bootstrap();
