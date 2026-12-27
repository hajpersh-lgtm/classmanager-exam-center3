import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { installBodyParsers } from './common/body-parsers';
import { photoIngress } from './common/photo-ingress';
import { gamePackageIngress, supportIngress } from './common/bulk-ingress';
import { contentStudioIngress } from './common/content-studio-ingress';
import { cmqSourceIngress } from './common/cmq-ingress';
import { installStaticFrontend } from './common/static-frontend';
import { corsOptions, originGuard } from './common/cors';
import { ApiExceptionFilter } from './common/errors';
import { UuidParamsInterceptor } from './common/uuid-params.interceptor';
import { aiPayloadGuard } from './modules/ai/ai-payload';
import { assertConfig, config } from './config';
import { DataSource } from 'typeorm';
import { signUnsignedRegistryRows } from './modules/questions/cmq-question-registry';

async function bootstrap() {
  assertConfig();
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  // The CMQ registry migration back-fills rows from SQL, where no signing key is
  // available, so it leaves them unsigned and the application treats them as
  // unclassified. This one idempotent pass signs them with the server's key, so
  // a pre-existing CMQ question keeps its gate and a pre-existing unmarked
  // question stays explicitly unclassified. Without a configured key it signs
  // nothing, which is the same fail-closed state as an unsigned row.
  await signUnsignedRegistryRows(app.get(DataSource));
  // Single-process deployment (cPanel/LiteSpeed): the same process serves the
  // built page, so page requests are answered before helmet and the body
  // parsers — otherwise the API's own CSP would be added to every page response.
  // Unset CMEC_STATIC_ROOT keeps this process API-only, exactly as in the image.
  if (config.staticRoot) {
    installStaticFrontend(app, { root: config.staticRoot, repoRoot: config.repoRoot });
  }
  app.use('/api/v1/ai', aiPayloadGuard);
  // The photo route's body is buffered before any Nest guard can run, so its
  // ingress guard comes first: credential presence, per-address rate and a
  // concurrency window, all decided before a byte of the 14 MB body is read.
  app.use(photoIngress());
  // Support tickets/replies (24 MB) and game package uploads (26 MB raw) have
  // the same problem on their own paths: their parsers run before
  // `SessionGuard`, so each family gets its own ingress guard here, ahead of the
  // parsers, with separate budgets so one cannot exhaust the other.
  app.use(supportIngress());
  app.use(gamePackageIngress());
  app.use(contentStudioIngress());
  // The CMQ source-document upload has the same shape: a large body parsed
  // before SessionGuard, so it is refused before a byte is buffered.
  app.use(cmqSourceIngress());
  // Raw uploads and the smaller auth-body cap live in one shared module, so the
  // test server enforces exactly the same limits as this one.
  installBodyParsers(app);

  app.setGlobalPrefix('api/v1');
  app.use(
    helmet({
      // The API answers JSON only; the page-level CSP is set by nginx (and by
      // the dev server). A response can never be framed or used as a document.
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          'default-src': ["'none'"],
          'frame-ancestors': ["'none'"],
          'base-uri': ["'none'"],
          'form-action': ["'none'"]
        }
      },
      // The sandboxed game iframe has an opaque origin, so game assets must stay
      // readable cross-origin; no session data is ever served as an asset.
      crossOriginResourcePolicy: { policy: 'cross-origin' }
    })
  );
  // Nothing this process answers is a search result: the exam centre is an
  // authenticated application (the rules are in deploy/robots.txt). Page
  // responses carry the header from the static layer or from nginx; API and
  // /health responses — JSON, but still fetchable URLs — carry it from here, so
  // the rule holds on every deployment shape.
  app.use((_req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  });
  // Authenticated JSON must never sit in a shared cache.
  app.use('/api/v1', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(cookieParser());
  // Reject bodies that carry fields the DTO does not declare. Handlers that take
  // `body: any` have no DTO, so the pipe leaves them untouched.
  app.useGlobalPipes(
    new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true })
  );
  app.useGlobalInterceptors(new UuidParamsInterceptor());
  app.useGlobalFilters(new ApiExceptionFilter());
  app.enableCors(corsOptions());
  // In production a browser write must come from the application origin. The
  // local preview and tooling stay free to call the API from other ports.
  if (config.secureDeployment) app.use(originGuard());

  const server = app.getHttpAdapter().getInstance();
  // Express advertises its framework with X-Powered-By by default. Keep the
  // runtime fingerprint out of every response, including the cPanel static page.
  server.disable('x-powered-by');
  server.get('/health', (_req, res) => res.json({ status: 'ok', version: config.version }));
  if (config.trustProxy) server.set('trust proxy', 1);

  // A Passenger application receives a Unix socket path in PORT and must listen
  // on it; a normal process gets a numeric port and binds every interface.
  const portValue = String(process.env.PORT || '').trim();
  if (portValue && !/^\d+$/.test(portValue)) {
    await app.listen(portValue);
    // eslint-disable-next-line no-console
    console.log(`Xdars API ${config.version} on ${portValue} (${config.nodeEnv})`);
  } else {
    await app.listen(config.port, '0.0.0.0');
    // eslint-disable-next-line no-console
    console.log(`Xdars API ${config.version} on :${config.port} (${config.nodeEnv})`);
  }
}

bootstrap();
