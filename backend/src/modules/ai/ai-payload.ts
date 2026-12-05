import { NextFunction, Request, Response } from 'express';

/**
 * AI requests carry a prompt, never an upload. Reject oversized bodies before
 * the global JSON parser buffers them; the shared global limit stays in place
 * for the rest of the API.
 */
export const AI_PAYLOAD_LIMIT_BYTES = 64 * 1024;

export function aiPayloadGuard(req: Request, res: Response, next: NextFunction): void {
  const length = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(length) && length > AI_PAYLOAD_LIMIT_BYTES) {
    res.status(413).json({
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'حجم درخواست بیش از حد مجاز است.' }
    });
    return;
  }
  next();
}
