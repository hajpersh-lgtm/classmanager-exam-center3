import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { png as headerOnlyPng } from './photo-fixtures';
import {
  ImageProcessingError,
  optimizeStudentPhoto,
  PHOTO_OUTPUT_MAX_BYTES,
  PHOTO_PROFILE_SIZE,
  PHOTO_REFERENCE_MAX_SIDE
} from '../modules/workspaces/student-photo-codec';

/**
 * Server-side optimisation of a student photo, without a database.
 *
 * The end-to-end suite (student-photo.test.ts) proves access control, storage
 * and replacement over HTTP; this one pins what the encoder actually does to
 * the bytes — format, dimensions, aspect ratio, metadata and size — which is
 * what the "compress before storing" requirement is about.
 */

/** A real image of the given size, encoded in the requested format. */
async function photo(width: number, height: number, format: 'jpeg' | 'png' | 'webp'): Promise<Buffer> {
  const base = sharp({
    create: { width, height, channels: 3, background: { r: 210, g: 180, b: 150 } }
  });
  if (format === 'jpeg') return base.jpeg({ quality: 95 }).toBuffer();
  if (format === 'png') return base.png().toBuffer();
  return base.webp({ quality: 95 }).toBuffer();
}

async function meta(buffer: Buffer) {
  return sharp(buffer).metadata();
}

test('a JPEG is stored as WebP at the profile size and a bounded reference size', async () => {
  const input = await photo(3000, 2000, 'jpeg');
  const out = await optimizeStudentPhoto(input);

  assert.equal(out.standardized.mime, 'image/webp');
  assert.equal(out.reference.mime, 'image/webp');

  const profile = await meta(out.standardized.data);
  assert.equal(profile.format, 'webp');
  assert.equal(profile.width, PHOTO_PROFILE_SIZE, 'the profile copy is the square the UI shows');
  assert.equal(profile.height, PHOTO_PROFILE_SIZE);

  const reference = await meta(out.reference.data);
  assert.equal(reference.format, 'webp');
  assert.ok(Math.max(reference.width!, reference.height!) <= PHOTO_REFERENCE_MAX_SIDE, 'the reference copy is bounded');

  assert.ok(out.standardized.data.length < input.length, 'the stored profile copy is smaller than the upload');
  assert.ok(out.reference.data.length < input.length, 'the stored reference copy is smaller than the upload');
});

test('PNG and WebP uploads are accepted and stored as WebP', async () => {
  for (const format of ['png', 'webp'] as const) {
    const input = await photo(800, 800, format);
    const out = await optimizeStudentPhoto(input);
    const profile = await meta(out.standardized.data);
    assert.equal(profile.format, 'webp', format + ' is stored as webp');
    assert.equal(profile.width, PHOTO_PROFILE_SIZE, format + ': profile width');
    assert.equal(profile.height, PHOTO_PROFILE_SIZE, format + ': profile height');
    assert.ok(out.standardized.data.length <= PHOTO_OUTPUT_MAX_BYTES, format + ': stored size ceiling');
  }
});

test('the aspect ratio is preserved, never stretched', async () => {
  const wide = await optimizeStudentPhoto(await photo(2000, 1000, 'jpeg'));
  const reference = await meta(wide.reference.data);
  assert.equal(reference.width, 1600);
  assert.equal(reference.height, 800, '2:1 stays 2:1');
  assert.ok(Math.abs(reference.width! / reference.height! - 2) < 0.01);

  const tall = await optimizeStudentPhoto(await photo(1000, 3000, 'jpeg'));
  const tallReference = await meta(tall.reference.data);
  assert.equal(tallReference.width, 533, '1:3 stays 1:3 (1600/3 rounded)');
  assert.equal(tallReference.height, 1600);

  // The square profile copy is a centre crop of the same frame, so its subject
  // is never squeezed: both sides are equal and the source is cropped, not scaled.
  const profile = await meta(wide.standardized.data);
  assert.equal(profile.width, profile.height);
});

test('a photo smaller than the reference ceiling is never enlarged', async () => {
  const out = await optimizeStudentPhoto(await photo(400, 300, 'png'));
  const reference = await meta(out.reference.data);
  assert.equal(reference.width, 400, 'the reference copy keeps its own size');
  assert.equal(reference.height, 300);
  const profile = await meta(out.standardized.data);
  assert.equal(profile.width, PHOTO_PROFILE_SIZE, 'the profile copy is always the UI square');
});

test('a very large photo is reduced to the stored bounds', async () => {
  const input = await photo(6000, 4000, 'jpeg');
  const out = await optimizeStudentPhoto(input);
  const profile = await meta(out.standardized.data);
  const reference = await meta(out.reference.data);
  assert.equal(profile.width, PHOTO_PROFILE_SIZE);
  assert.equal(reference.width, 1600);
  assert.equal(reference.height, 1067);
  assert.ok(out.standardized.data.length < input.length / 4, '24 megapixels do not reach the database');
  assert.ok(out.standardized.data.length <= PHOTO_OUTPUT_MAX_BYTES);
  assert.ok(out.reference.data.length <= PHOTO_OUTPUT_MAX_BYTES);
});

test('EXIF, GPS and other metadata never reach the stored copy', async () => {
  const input = await sharp({ create: { width: 900, height: 900, channels: 3, background: { r: 20, g: 40, b: 60 } } })
    .withMetadata({
      exif: {
        IFD0: { Copyright: 'Xdars test', Software: 'xdars-test' },
        IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '35/1 42/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '51/1 25/1 0/1' }
      }
    })
    .jpeg()
    .toBuffer();
  const before = await meta(input);
  assert.ok(before.exif, 'the fixture really carries EXIF (otherwise this test proves nothing)');

  const out = await optimizeStudentPhoto(input);
  const profile = await meta(out.standardized.data);
  const reference = await meta(out.reference.data);
  assert.equal(profile.exif, undefined, 'no EXIF in the profile copy');
  assert.equal(reference.exif, undefined, 'no EXIF in the reference copy');
  assert.equal(profile.xmp, undefined, 'no XMP');
  assert.equal(reference.icc, undefined, 'no ICC profile');
  assert.equal(Buffer.from(out.standardized.data).includes(Buffer.from('Exif', 'latin1')), false, 'no EXIF marker');
});

test('an EXIF orientation is applied to the pixels instead of being stored', async () => {
  // Orientation 6 means "rotate 90° clockwise for display"; the stored pixels
  // must already be upright, because the tag that said so is dropped.
  const input = await sharp({ create: { width: 800, height: 1200, channels: 3, background: { r: 1, g: 2, b: 3 } } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
  const out = await optimizeStudentPhoto(input);
  const reference = await meta(out.reference.data);
  assert.equal(reference.width, 1200, 'the stored frame is the rotated one');
  assert.equal(reference.height, 800);
  assert.equal(reference.orientation, undefined, 'the orientation tag is gone, so the pixels must be upright');
});

test('an image that passes the header check but cannot be decoded is refused', async () => {
  // A structurally valid PNG header with no pixel data: the container parser
  // accepts it, the decoder cannot.
  await assert.rejects(() => optimizeStudentPhoto(headerOnlyPng(10, 10)), ImageProcessingError);
});

test('a decompression bomb is refused instead of being expanded', async () => {
  const bomb = await photo(9000, 9000, 'png');
  await assert.rejects(() => optimizeStudentPhoto(bomb), ImageProcessingError);
});
