import { INestApplication } from '@nestjs/common';
import express from 'express';

/**
 * Request body limits.
 *
 * The API only ever needs a small JSON document, except for two routes:
 *  - an HTML5 game package upload, which carries the raw file (ZIP or HTML);
 *  - a workspace restore, which carries a full backup document.
 *
 * Accepting a 26 MB raw body on every route would let an unauthenticated client
 * make the server buffer that much memory per request, so the raw parser is
 * mounted only on the upload route and sign-in bodies are capped far lower than
 * the general JSON limit.
 */
export const JSON_BODY_LIMIT = '8mb';
export const AUTH_BODY_LIMIT = '64kb';
export const RAW_UPLOAD_LIMIT = '26mb';

/**
 * A student photo upload carries two base64 images (the original and the
 * standardized square copy) in one JSON body, so it gets its own, larger limit
 * on that single route — never globally.
 */
// Two files of 5 MB each become ~13.3 MB once base64-encoded, so the route
// limit covers the largest pair the per-file check accepts.
export const PHOTO_BODY_LIMIT = '14mb';

/**
 * A teacher avatar is one standardized square image, far smaller than a
 * student's original + copy pair, but still larger than the 64 kb sign-in cap
 * the `/auth` prefix applies — so that single route gets its own limit.
 */
export const AVATAR_BODY_LIMIT = '8mb';

/**
 * A support message may carry up to three validated images (5 MB each before
 * base64), so ticket creation and message routes get their own larger limit.
 */
export const SUPPORT_BODY_LIMIT = '24mb';

/**
 * A Content Studio source upload carries one base64 PDF (20 MB raw becomes
 * ~27 MB base64). Only the super-admin upload routes get this limit.
 */
export const CONTENT_STUDIO_BODY_LIMIT = '28mb';

/** POST /api/v1/support/tickets — the ticket plus its first message. */
const SUPPORT_TICKET_CREATE = /^\/api\/v1\/support\/tickets\/?$/;

/** POST /api/v1/(admin/)support/tickets/:id/messages — a reply with attachments. */
const SUPPORT_MESSAGE_UPLOAD = /^\/api\/v1\/(?:admin\/)?support\/tickets\/[^/]+\/messages\/?$/;

export function isSupportUpload(path: string | undefined): boolean {
  const clean = String(path || '').split('?')[0];
  return SUPPORT_TICKET_CREATE.test(clean) || SUPPORT_MESSAGE_UPLOAD.test(clean);
}

/** POST /api/v1/workspaces/:workspaceId/game-packages — the only raw-body route. */
const GAME_PACKAGE_UPLOAD = /^\/api\/v1\/workspaces\/[^/]+\/game-packages\/?$/;

/** PUT /api/v1/students/:studentId/photo — the only large JSON route. */
const STUDENT_PHOTO_UPLOAD = /^\/api\/v1\/students\/[^/]+\/photo\/?$/;

/** PUT /api/v1/auth/me/avatar — a single image behind the small auth cap. */
const TEACHER_AVATAR_UPLOAD = /^\/api\/v1\/auth\/me\/avatar\/?$/;

export function isTeacherAvatarUpload(path: string | undefined): boolean {
  return TEACHER_AVATAR_UPLOAD.test(String(path || '').split('?')[0]);
}

export function isGamePackageUpload(path: string | undefined): boolean {
  return GAME_PACKAGE_UPLOAD.test(String(path || '').split('?')[0]);
}

export function isStudentPhotoUpload(path: string | undefined): boolean {
  return STUDENT_PHOTO_UPLOAD.test(String(path || '').split('?')[0]);
}

/** POST /api/v1/admin/content-studio/sources and /sources/:id/versions. */
const CONTENT_STUDIO_UPLOAD = /^\/api\/v1\/admin\/content-studio\/sources(?:\/[^/]+\/versions)?\/?$/;

export function isContentStudioUpload(path: string | undefined): boolean {
  return CONTENT_STUDIO_UPLOAD.test(String(path || '').split('?')[0]);
}

/**
 * POST /api/v1/workspaces/:workspaceId/cmq-source-documents — one base64 PDF,
 * the document a CMQ package is grounded in. Same size class as a Content Studio
 * source, so it shares that limit and stays off every other route.
 */
const CMQ_SOURCE_UPLOAD = /^\/api\/v1\/workspaces\/[^/]+\/cmq-source-documents\/?$/;

export function isCmqSourceUpload(path: string | undefined): boolean {
  return CMQ_SOURCE_UPLOAD.test(String(path || '').split('?')[0]);
}

/**
 * Installs the body parsers in the order the API expects. Shared by the real
 * server and the integration test server so both exercise the same limits.
 */
export function installBodyParsers(app: INestApplication): void {
  const rawUpload = express.raw({
    type: ['application/zip', 'application/x-zip-compressed', 'text/html', 'application/octet-stream'],
    limit: RAW_UPLOAD_LIMIT
  });
  // The large route limits are mounted for the upload method only: a read of the
  // same path carries no body, and it must not become a way to reach the big
  // parser past the ingress guard, which is scoped to POST too.
  app.use((req: any, res: any, next: any) => {
    if (req.method === 'POST' && isGamePackageUpload(req.path)) return rawUpload(req, res, next);
    return next();
  });
  // The avatar route carries one image; mount it before the small auth cap so
  // the sign-in limit still protects every other auth route.
  const avatarJson = express.json({ limit: AVATAR_BODY_LIMIT });
  app.use((req: any, res: any, next: any) => {
    if (isTeacherAvatarUpload(req.path)) return avatarJson(req, res, next);
    return next();
  });
  // Credentials are tiny; a large sign-in body is only a memory/DoS vector.
  app.use('/api/v1/auth', express.json({ limit: AUTH_BODY_LIMIT }));
  // The photo route alone accepts the larger body two base64 images need; every
  // other JSON route keeps the general limit.
  const photoJson = express.json({ limit: PHOTO_BODY_LIMIT });
  app.use((req: any, res: any, next: any) => {
    if (isStudentPhotoUpload(req.path)) return photoJson(req, res, next);
    return next();
  });
  // Support tickets and replies can carry a few validated images; every other
  // JSON route keeps the general limit.
  const supportJson = express.json({ limit: SUPPORT_BODY_LIMIT });
  app.use((req: any, res: any, next: any) => {
    if (req.method === 'POST' && isSupportUpload(req.path)) return supportJson(req, res, next);
    return next();
  });
  // Content Studio PDF uploads carry one base64 PDF; every other admin JSON
  // route keeps the general limit.
  const contentStudioJson = express.json({ limit: CONTENT_STUDIO_BODY_LIMIT });
  app.use((req: any, res: any, next: any) => {
    if (req.method === 'POST' && isContentStudioUpload(req.path)) return contentStudioJson(req, res, next);
    return next();
  });
  // The CMQ source document is one base64 PDF of the same size class.
  app.use((req: any, res: any, next: any) => {
    if (req.method === 'POST' && isCmqSourceUpload(req.path)) return contentStudioJson(req, res, next);
    return next();
  });
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  app.use(express.urlencoded({ extended: true, limit: JSON_BODY_LIMIT }));
  // A body the parser rejected is the client's error, and its raw parser text
  // must not reach the client. Handling it here keeps the response in the API's
  // own error shape before the Nest router is involved.
  app.use((err: any, _req: any, res: any, next: any) => {
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'REQUEST_FAILED', message: 'بدنه درخواست معتبر نیست.' } });
      return;
    }
    if (err?.type === 'entity.too.large' || err?.status === 413 || err?.statusCode === 413) {
      res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'حجم درخواست بیش از حد مجاز است.' } });
      return;
    }
    next(err);
  });
}
