/**
 * Server-side optimisation of a student photo.
 *
 * The browser sends the file it has; the server decides what is stored. Every
 * upload is decoded and re-encoded here, which is the only way to guarantee the
 * four things a stored photo needs:
 *
 *  - bounded dimensions (a 6000×4000 phone photo becomes a 512×512 profile copy
 *    and a 1600-pixel reference copy, never the raw megapixels);
 *  - no metadata (EXIF, GPS, XMP, ICC, comments — sharp writes none of them
 *    unless `withMetadata()` is asked for, so a location or a device serial
 *    never reaches the database);
 *  - a real format (WebP), independent of what the client declared;
 *  - a bounded size in bytes, so one upload cannot bloat the database.
 *
 * The aspect ratio is preserved: the square profile copy is produced with
 * `fit: 'cover'`, which centre-crops, and the reference copy with
 * `fit: 'inside'`, which only shrinks. Nothing is ever stretched.
 *
 * The file is decoded after `student-photo.ts` has already checked the real
 * container structure and dimensions, and with `limitInputPixels` set to the
 * same bomb guard, so a hostile header cannot expand into an unbounded buffer.
 */
import sharp from 'sharp';
import { detectImage, PHOTO_MAX_PIXELS } from './student-photo';

/** The square the profile, the student list and the mobile avatar show. */
export const PHOTO_PROFILE_SIZE = 512;

/** The reference copy keeps the full frame, bounded to this many pixels per side. */
export const PHOTO_REFERENCE_MAX_SIDE = 1600;

/** Ceiling for one stored file, applied after compression. */
export const PHOTO_OUTPUT_MAX_BYTES = 512 * 1024;

/** The only format stored, whichever format arrived. */
export const PHOTO_OUTPUT_MIME = 'image/webp';

/**
 * Quality ladder. The first entry is what a normal portrait is stored at; the
 * next ones are only used when that still exceeds the byte ceiling (a very
 * detailed or very large source), so quality is spent only where it is needed.
 */
const QUALITY_LADDER = [82, 70, 58, 45];

export class ImageProcessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageProcessingError';
  }
}

interface Variant {
  mime: string;
  data: Buffer;
}

export interface OptimizedPhoto {
  standardized: Variant;
  reference: Variant;
}

function open(input: Buffer) {
  return sharp(input, {
    // The same decompression-bomb guard the header parser applies.
    limitInputPixels: PHOTO_MAX_PIXELS,
    // Refuse a truncated or slightly broken stream instead of storing a
    // half-decoded image.
    failOn: 'warning',
    animated: false
  })
    // Apply the EXIF orientation to the pixels first: the metadata that carried
    // it is dropped below, so a portrait phone photo must be rotated now or it
    // would be stored sideways.
    .rotate();
}

/**
 * Encodes one variant at the first quality that fits the byte ceiling.
 * `resize` describes the geometry; the pixels are never stretched.
 */
async function encode(
  input: Buffer,
  resize: { width: number; height: number; fit: 'cover' | 'inside'; withoutEnlargement: boolean }
): Promise<Buffer> {
  let smallest: Buffer | null = null;
  for (const quality of QUALITY_LADDER) {
    const output = await open(input)
      .resize(resize.width, resize.height, {
        fit: resize.fit,
        position: 'centre',
        withoutEnlargement: resize.withoutEnlargement,
        background: { r: 255, g: 255, b: 255, alpha: 1 }
      })
      .webp({ quality, effort: 4 })
      .toBuffer();
    if (output.length <= PHOTO_OUTPUT_MAX_BYTES) return output;
    smallest = output;
  }
  throw new ImageProcessingError('the compressed photo still exceeds the stored size limit');
}

/**
 * Re-encodes a validated upload into the two stored copies.
 *
 * Throws `ImageProcessingError` when the bytes cannot be decoded (a header that
 * passed the structural check but carries no usable image) or when the result
 * still exceeds the ceiling. The caller maps that to a user-facing error and
 * stores nothing.
 */
export async function optimizeStudentPhoto(input: Buffer): Promise<OptimizedPhoto> {
  let standardized: Buffer;
  let reference: Buffer;
  try {
    standardized = await encode(input, {
      width: PHOTO_PROFILE_SIZE,
      height: PHOTO_PROFILE_SIZE,
      fit: 'cover',
      withoutEnlargement: false
    });
    reference = await encode(input, {
      width: PHOTO_REFERENCE_MAX_SIDE,
      height: PHOTO_REFERENCE_MAX_SIDE,
      fit: 'inside',
      withoutEnlargement: true
    });
  } catch (error) {
    if (error instanceof ImageProcessingError) throw error;
    throw new ImageProcessingError('the image could not be decoded');
  }
  // Defence in depth: what is about to be stored must still be a real image of
  // the expected shape, whichever bytes the encoder produced.
  const check = detectImage(standardized);
  if (!check.ok || check.mime !== PHOTO_OUTPUT_MIME || check.width !== PHOTO_PROFILE_SIZE || check.height !== PHOTO_PROFILE_SIZE) {
    throw new ImageProcessingError('the encoded profile copy is not a valid WebP image');
  }
  const referenceCheck = detectImage(reference);
  if (!referenceCheck.ok || referenceCheck.mime !== PHOTO_OUTPUT_MIME) {
    throw new ImageProcessingError('the encoded reference copy is not a valid WebP image');
  }
  return {
    standardized: { mime: PHOTO_OUTPUT_MIME, data: standardized },
    reference: { mime: PHOTO_OUTPUT_MIME, data: reference }
  };
}
