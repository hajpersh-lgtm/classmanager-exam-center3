import { NextFunction, Request, Response } from 'express';
import express from 'express';

/**
 * AI requests carry a prompt, never an upload.
 */
export const AI_PAYLOAD_LIMIT_BYTES = 64 * 1024;

const PAYLOAD_TOO_LARGE = {
  error: { code: 'PAYLOAD_TOO_LARGE', message: 'حجم درخواست بیش از حد مجاز است.' }
};

/**
 * Reads the AI body itself, so the limit is enforced while the bytes arrive
 * instead of after the shared 8 MB parser has buffered them.
 */
const jsonWithinLimit = express.json({ limit: AI_PAYLOAD_LIMIT_BYTES });

function tooLarge(req: Request, res: Response): void {
  if (!res.headersSent) res.status(413).json(PAYLOAD_TOO_LARGE);
  // Discard whatever the client is still sending so it can read the response.
  if (!req.readableEnded) req.resume();
}

/**
 * Enforces the 64 KB AI payload limit before any unbounded buffering.
 *
 * A declared Content-Length over the limit is refused without reading a byte.
 * A request that omits Content-Length or streams with chunked transfer encoding
 * is counted as it is read: the parser aborts the moment the limit is crossed,
 * so the body is never buffered past 64 KB and never parsed as JSON.
 *
 * The parsed body is left on `req`, so the shared JSON parser downstream skips
 * it (`req._body`) and every other route keeps its existing limits.
 */
export function aiPayloadGuard(req: Request, res: Response, next: NextFunction): void {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > AI_PAYLOAD_LIMIT_BYTES) {
    tooLarge(req, res);
    return;
  }

  jsonWithinLimit(req, res, (error?: any) => {
    if (!error) {
      next();
      return;
    }
    if (res.headersSent) return;
    if (error.type === 'entity.too.large' || error.status === 413 || error.statusCode === 413) {
      tooLarge(req, res);
      return;
    }
    next(error);
  });
}
