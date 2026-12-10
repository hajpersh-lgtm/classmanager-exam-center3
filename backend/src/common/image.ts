/**
 * Uploaded-image intake shared by the profile and student-photo endpoints.
 *
 * The bytes arrive as JSON (a `dataUrl` or base64 `data`), are type-checked
 * against a small allowlist and size-capped, so a request cannot smuggle an
 * executable content type or an oversized body into the database.
 */

export const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

export type ImageParseError = 'INVALID_IMAGE' | 'UNSUPPORTED_TYPE' | 'EMPTY_IMAGE' | 'TOO_LARGE';

export function parseImagePayload(input: any, maxBytes: number = MAX_IMAGE_BYTES): {
  contentType: string;
  buffer: Buffer;
} {
  const body = input && typeof input === 'object' ? input : {};
  const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl : '';
  let contentType = String(body.contentType || '').trim().toLowerCase();
  let base64 = String(body.data || '').trim();
  if (dataUrl) {
    const match = /^data:([a-z0-9/+.-]+);base64,(.+)$/i.exec(dataUrl);
    if (!match) throw new Error('INVALID_IMAGE');
    contentType = match[1].toLowerCase();
    base64 = match[2];
  }
  if (!ALLOWED_IMAGE_TYPES.includes(contentType)) throw new Error('UNSUPPORTED_TYPE');
  if (!base64) throw new Error('EMPTY_IMAGE');
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) throw new Error('EMPTY_IMAGE');
  if (buffer.length > maxBytes) throw new Error('TOO_LARGE');
  return { contentType, buffer };
}
