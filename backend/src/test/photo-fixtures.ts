import { Buffer } from 'node:buffer';

/**
 * Image fixtures for the student-photo tests. They let a test build a file
 * whose header is structurally valid but whose declared dimensions are absurd,
 * or one that carries an image signature without a real body — exactly the
 * inputs the server-side validator has to refuse.
 */

let table: Uint32Array | null = null;

export function crc32(buffer: Buffer): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/** A PNG whose IHDR/IEND are well formed for the given dimensions. */
export function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IEND', Buffer.alloc(0))]);
}

/** A PNG signature followed by a non-image payload. */
export function fakePng(): Buffer {
  return Buffer.concat([PNG_SIGNATURE, Buffer.from('<html>not an image</html>', 'latin1')]);
}

/** A PNG header that is cut off before IEND. */
export function truncatedPng(): Buffer {
  return png(1, 1).subarray(0, 20);
}

/** A PNG whose IHDR CRC is deliberately wrong. */
export function corruptCrcPng(): Buffer {
  const good = png(1, 1);
  const copy = Buffer.from(good);
  copy[29] = copy[29] ^ 0xff; // first byte of the IHDR CRC
  return copy;
}

/** A minimal JPEG: SOI, a frame header carrying the dimensions, then EOI. */
export function jpeg(width: number, height: number): Buffer {
  const sof = Buffer.alloc(11);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(11, 2); // segment length
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1; // one component
  sof[10] = 0x11; // component id + sampling
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
}

/** A minimal extended WebP (VP8X) carrying the canvas dimensions. */
export function webp(width: number, height: number): Buffer {
  const data = Buffer.alloc(10);
  data[0] = 0; // flags
  const w = width - 1;
  const h = height - 1;
  data[4] = w & 0xff;
  data[5] = (w >> 8) & 0xff;
  data[6] = (w >> 16) & 0xff;
  data[7] = h & 0xff;
  data[8] = (h >> 8) & 0xff;
  data[9] = (h >> 16) & 0xff;
  const vp8x = Buffer.concat([Buffer.from('VP8X', 'latin1'), Buffer.alloc(4), data]);
  vp8x.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), vp8x]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'latin1');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}
