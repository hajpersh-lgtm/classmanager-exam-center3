/**
 * Server-side image validation for student photos.
 *
 * The browser is not trusted: the declared MIME type and file name are only
 * hints. The real format is read from the bytes, the container structure is
 * checked (PNG chunk CRCs and IEND, JPEG frame header and EOI, WebP RIFF
 * sizing), and the dimensions are bounded before anything reaches the
 * database. There is deliberately no image decoder here — a header parser
 * rejects a corrupt or hostile file without ever expanding it into a pixel
 * buffer, so an upload cannot be used to exhaust server memory.
 */

/** Per-file ceiling for a student photo, applied to both stored files. */
export const PHOTO_MAX_BYTES = 5 * 1024 * 1024;

/** No stored photo may exceed this on either side… */
export const PHOTO_MAX_DIMENSION = 10000;

/** …or this many total pixels (a decompression-bomb guard). */
export const PHOTO_MAX_PIXELS = 40_000_000;

export type ImageFailure = 'missing' | 'invalid' | 'too_large' | 'unsupported' | 'corrupt' | 'dimensions' | 'mime_mismatch';

export class ImageValidationError extends Error {
  constructor(public readonly reason: ImageFailure, message: string) {
    super(message);
    this.name = 'ImageValidationError';
  }
}

export interface DetectedImage {
  mime: string;
  width: number;
  height: number;
}

/**
 * A plain result shape (rather than a discriminated union) keeps the checks
 * simple under this project's non-strict compiler settings: `ok` says whether
 * the bytes are a usable image, and the other fields are only meaningful then.
 */
export interface ImageCheck {
  ok: boolean;
  reason?: 'unsupported' | 'corrupt';
  mime?: string;
  width?: number;
  height?: number;
}

let crcTable: Uint32Array | null = null;

/** CRC-32 (IEEE) used by PNG chunk integrity checks. */
function crc32(buffer: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** PNG: signature, a valid IHDR (with matching CRC) and a trailing IEND. */
function parsePng(b: Buffer): ImageCheck | null {
  if (b.length < 8 || !b.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  // IHDR is always the first chunk and is exactly 13 bytes of data.
  if (b.length < 33) return { ok: false, reason: 'corrupt' };
  const ihdrLength = b.readUInt32BE(8);
  if (ihdrLength !== 13 || b.toString('latin1', 12, 16) !== 'IHDR') return { ok: false, reason: 'corrupt' };
  if (crc32(b.subarray(12, 29)) !== b.readUInt32BE(29)) return { ok: false, reason: 'corrupt' };
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  // A truncated PNG has no IEND; that is a corrupt upload, not a short one.
  if (b.length < 20) return { ok: false, reason: 'corrupt' };
  const iendLength = b.readUInt32BE(b.length - 12);
  const iendType = b.toString('latin1', b.length - 8, b.length - 4);
  if (iendLength !== 0 || iendType !== 'IEND') return { ok: false, reason: 'corrupt' };
  if (crc32(b.subarray(b.length - 8, b.length - 4)) !== b.readUInt32BE(b.length - 4)) {
    return { ok: false, reason: 'corrupt' };
  }
  return { ok: true, mime: 'image/png', width, height };
}

/** JPEG: SOI, a real frame header (SOFn) with dimensions, and a trailing EOI. */
function parseJpeg(b: Buffer): ImageCheck | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  // The last marker must be EOI; anything but padding after it is corruption.
  let eoi = b.length - 2;
  while (eoi > 1 && !(b[eoi] === 0xff && b[eoi + 1] === 0xd9)) eoi -= 1;
  if (eoi <= 1) return { ok: false, reason: 'corrupt' };
  for (let j = eoi + 2; j < b.length; j += 1) {
    if (b[j] !== 0x00 && b[j] !== 0x0a && b[j] !== 0x0d) return { ok: false, reason: 'corrupt' };
  }

  let i = 2;
  let width = 0;
  let height = 0;
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) {
      i += 1;
      continue;
    }
    let marker = b[i + 1];
    while (marker === 0xff) {
      i += 1;
      marker = b[i + 1];
    }
    i += 2;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (marker === 0xd9) break;
    if (i + 1 >= b.length) return { ok: false, reason: 'corrupt' };
    const length = b.readUInt16BE(i);
    if (length < 2 || i + length > b.length) return { ok: false, reason: 'corrupt' };
    const isFrameHeader =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      if (length < 7) return { ok: false, reason: 'corrupt' };
      height = b.readUInt16BE(i + 3);
      width = b.readUInt16BE(i + 5);
      break;
    }
    if (marker === 0xda) return { ok: false, reason: 'corrupt' }; // scan data before a frame header
    i += length;
  }
  if (!width || !height) return { ok: false, reason: 'corrupt' };
  return { ok: true, mime: 'image/jpeg', width, height };
}

/** WebP: RIFF/WEBP with a consistent size and a VP8/VP8L/VP8X image chunk. */
function parseWebp(b: Buffer): ImageCheck | null {
  const riff = b.length >= 4 && b.toString('latin1', 0, 4) === 'RIFF';
  if (!riff) return null;
  if (b.length < 20 || b.toString('latin1', 8, 12) !== 'WEBP') return { ok: false, reason: 'corrupt' };
  if (b.readUInt32LE(4) + 8 !== b.length) return { ok: false, reason: 'corrupt' };
  const fourcc = b.toString('latin1', 12, 16);
  const chunkSize = b.readUInt32LE(16);
  const start = 20;
  if (start + chunkSize > b.length) return { ok: false, reason: 'corrupt' };

  if (fourcc === 'VP8 ') {
    if (chunkSize < 10) return { ok: false, reason: 'corrupt' };
    if (b[start + 3] !== 0x9d || b[start + 4] !== 0x01 || b[start + 5] !== 0x2a) {
      return { ok: false, reason: 'corrupt' };
    }
    const width = b.readUInt16LE(start + 6) & 0x3fff;
    const height = b.readUInt16LE(start + 8) & 0x3fff;
    return { ok: true, mime: 'image/webp', width, height };
  }
  if (fourcc === 'VP8L') {
    if (chunkSize < 5 || b[start] !== 0x2f) return { ok: false, reason: 'corrupt' };
    const bits = b.readUInt32LE(start + 1);
    return { ok: true, mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (fourcc === 'VP8X') {
    if (chunkSize < 10) return { ok: false, reason: 'corrupt' };
    const width = 1 + (b[start + 4] | (b[start + 5] << 8) | (b[start + 6] << 16));
    const height = 1 + (b[start + 7] | (b[start + 8] << 8) | (b[start + 9] << 16));
    return { ok: true, mime: 'image/webp', width, height };
  }
  return { ok: false, reason: 'corrupt' };
}

/** Reads the real image format and its dimensions from the bytes. */
export function detectImage(buffer: Buffer): ImageCheck {
  return parsePng(buffer) || parseJpeg(buffer) || parseWebp(buffer) || { ok: false, reason: 'unsupported' };
}

export function withinPixelLimit(width: number, height: number): boolean {
  return (
    width >= 1 &&
    height >= 1 &&
    width <= PHOTO_MAX_DIMENSION &&
    height <= PHOTO_MAX_DIMENSION &&
    width * height <= PHOTO_MAX_PIXELS
  );
}

function readBase64(raw: string): { base64: string; declaredMime: string } {
  const dataUrl = /^data:([^;,]*)?(?:;[^,]*)?,([\s\S]*)$/i.exec(raw.trim());
  const declaredMime = dataUrl ? String(dataUrl[1] || '').trim().toLowerCase() : '';
  const base64 = (dataUrl ? dataUrl[2] : raw).replace(/\s+/g, '');
  if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new ImageValidationError('invalid', 'photo is not valid base64');
  }
  return { base64, declaredMime };
}

/**
 * Decodes one base64 photo part and validates it completely. Throws an
 * `ImageValidationError` carrying the failure reason; the caller maps that to a
 * user-facing message. Nothing is written unless both parts pass.
 */
export function decodePhotoPart(part: unknown, maxBytes: number = PHOTO_MAX_BYTES): { mime: string; data: Buffer } {
  const raw =
    part && typeof part === 'object'
      ? String((part as { data?: unknown }).data || '')
      : typeof part === 'string'
      ? part
      : '';
  if (!raw.trim()) throw new ImageValidationError('missing', 'photo is missing');

  const { base64, declaredMime } = readBase64(raw);
  const data = Buffer.from(base64, 'base64');
  if (!data.length) throw new ImageValidationError('invalid', 'photo is empty');
  if (data.length > maxBytes) throw new ImageValidationError('too_large', 'photo exceeds the byte limit');

  const detected = detectImage(data);
  if (!detected.ok) {
    if (detected.reason === 'unsupported') throw new ImageValidationError('unsupported', 'not a JPEG, PNG or WebP image');
    throw new ImageValidationError('corrupt', 'the image is corrupt');
  }
  if (!withinPixelLimit(detected.width, detected.height)) {
    throw new ImageValidationError('dimensions', 'the image dimensions exceed the allowed limit');
  }
  // The declared type is never trusted, but an outright contradiction is a
  // clear sign the client sent the wrong file and is refused.
  if (declaredMime && declaredMime !== detected.mime) {
    throw new ImageValidationError('mime_mismatch', 'the declared type does not match the image bytes');
  }
  return { mime: detected.mime, data };
}
