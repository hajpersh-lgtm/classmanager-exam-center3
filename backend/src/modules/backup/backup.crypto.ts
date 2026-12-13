import crypto from 'node:crypto';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

/**
 * Encrypted archive format for the Backup & Restore Center.
 *
 * Layout (binary):
 *
 *   magic     8 bytes   "XDRSBKP1"
 *   nonce    12 bytes   random, unique per archive
 *   cipher   n bytes    AES-256-GCM ciphertext of a UTF-8 NDJSON payload
 *   tag      16 bytes   GCM authentication tag
 *
 * The header and the backup id are passed as additional authenticated data, so
 * changing either invalidates the archive. The key never enters the archive:
 * it is read from `BACKUP_ENCRYPTION_KEY` on each use, and only a short,
 * non-secret key fingerprint (`keyId`) is recorded as metadata.
 *
 * The archive contains only JSON metadata and row values. It is not a `pg_dump`
 * and needs no PostgreSQL client binary, so the same implementation works in
 * the Docker image and on cPanel/Passenger.
 */

export const BACKUP_MAGIC = Buffer.from('XDRSBKP1', 'utf8');
export const BACKUP_NONCE_BYTES = 12;
export const BACKUP_TAG_BYTES = 16;
export const BACKUP_HEADER_BYTES = BACKUP_MAGIC.length + BACKUP_NONCE_BYTES;
export const BACKUP_FORMAT = 'xdars-backup';
export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_ENCRYPTION = 'aes-256-gcm';
/** A single JSON line is capped so a damaged archive cannot exhaust memory. */
export const MAX_LINE_BYTES = 96 * 1024 * 1024;

export function keyFingerprint(key: Buffer): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function aadFor(backupId: string): Buffer {
  return Buffer.concat([BACKUP_MAGIC, Buffer.from(String(backupId), 'utf8')]);
}

export interface EncryptedWriter {
  /** Appends one already-serialised JSON line (without the trailing newline). */
  writeLine(line: string): Promise<void>;
  finish(): Promise<{ fileChecksum: string; plaintextChecksum: string; bytes: number }>;
  abort(): Promise<void>;
}

export async function createEncryptedWriter(filePath: string, key: Buffer, backupId: string): Promise<EncryptedWriter> {
  const nonce = crypto.randomBytes(BACKUP_NONCE_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aadFor(backupId));
  const out = fs.createWriteStream(filePath, { mode: 0o600, flags: 'wx' });
  const fileHash = crypto.createHash('sha256');
  const plainHash = crypto.createHash('sha256');
  let bytes = 0;
  let closed = false;

  const writeBytes = (buffer: Buffer) =>
    new Promise<void>((resolve, reject) => {
      if (!buffer.length) return resolve();
      fileHash.update(buffer);
      bytes += buffer.length;
      out.write(buffer, (error) => (error ? reject(error) : resolve()));
    });

  await writeBytes(BACKUP_MAGIC);
  await writeBytes(nonce);

  return {
    async writeLine(line: string): Promise<void> {
      const plain = Buffer.from(line + '\n', 'utf8');
      plainHash.update(plain);
      const encrypted = cipher.update(plain);
      await writeBytes(encrypted);
    },
    async finish() {
      const last = cipher.final();
      await writeBytes(last);
      await writeBytes(cipher.getAuthTag());
      await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
      closed = true;
      return { fileChecksum: fileHash.digest('hex'), plaintextChecksum: plainHash.digest('hex'), bytes };
    },
    async abort() {
      if (closed) return;
      closed = true;
      out.destroy();
      await new Promise<void>((resolve) => out.once('close', () => resolve()));
      await fs.promises.rm(filePath, { force: true });
    }
  };
}

async function readHeader(filePath: string): Promise<{ nonce: Buffer; size: number }> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size < BACKUP_HEADER_BYTES + BACKUP_TAG_BYTES) {
      throw new Error('archive is truncated');
    }
    const header = Buffer.alloc(BACKUP_HEADER_BYTES);
    await handle.read(header, 0, BACKUP_HEADER_BYTES, 0);
    const magic = header.subarray(0, BACKUP_MAGIC.length);
    if (!magic.equals(BACKUP_MAGIC)) throw new Error('archive header is invalid');
    return { nonce: header.subarray(BACKUP_MAGIC.length), size: stat.size };
  } finally {
    await handle.close();
  }
}

export interface DecryptedReader {
  /** Yields decrypted UTF-8 chunks. Throws if the authentication tag is wrong. */
  chunks: AsyncGenerator<Buffer>;
  size: number;
}

export async function createDecryptedReader(filePath: string, key: Buffer, backupId: string): Promise<DecryptedReader> {
  const { nonce, size } = await readHeader(filePath);
  const handle = await fs.promises.open(filePath, 'r');
  let tag: Buffer;
  try {
    tag = Buffer.alloc(BACKUP_TAG_BYTES);
    await handle.read(tag, 0, BACKUP_TAG_BYTES, size - BACKUP_TAG_BYTES);
  } finally {
    await handle.close();
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(aadFor(backupId));
  decipher.setAuthTag(tag);
  const stream = fs.createReadStream(filePath, {
    start: BACKUP_HEADER_BYTES,
    end: size - BACKUP_TAG_BYTES - 1
  });

  async function* chunks(): AsyncGenerator<Buffer> {
    for await (const chunk of stream) {
      const plain = decipher.update(chunk as Buffer);
      if (plain.length) yield plain;
    }
    // final() authenticates the whole ciphertext; a modified archive fails here.
    const tail = decipher.final();
    if (tail.length) yield tail;
  }

  return { chunks: chunks(), size };
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export interface ParsedLine {
  type: string;
  [key: string]: unknown;
}

/**
 * Turns decrypted bytes into parsed NDJSON objects. The caller supplies a
 * plaintext hash so the whole archive can be compared with the checksum the
 * database recorded at creation time.
 */
export async function* readJsonLines(
  chunks: AsyncGenerator<Buffer>,
  plainHash: crypto.Hash
): AsyncGenerator<ParsedLine> {
  let buffer = '';
  // A chunk boundary can fall inside a multi-byte UTF-8 sequence — Persian text
  // and emoji make that likely — and decoding each chunk on its own would turn
  // the split character into two replacement characters. That silently corrupts
  // the row, which then fails its table checksum on verification and would be
  // restored as mojibake. StringDecoder holds the incomplete tail until the
  // next chunk completes it.
  const decoder = new StringDecoder('utf8');
  for await (const chunk of chunks) {
    plainHash.update(chunk);
    buffer += decoder.write(chunk as Buffer);
    if (buffer.length > MAX_LINE_BYTES) throw new Error('archive contains an oversized line');
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) yield parseLine(line);
      index = buffer.indexOf('\n');
    }
  }
  buffer += decoder.end();
  if (buffer.trim()) yield parseLine(buffer);
}

function parseLine(line: string): ParsedLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error('archive contains malformed JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('archive line is not an object');
  }
  const record = parsed as ParsedLine;
  if (typeof record.type !== 'string') throw new Error('archive line has no type');
  return record;
}

export function sha256Json(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
