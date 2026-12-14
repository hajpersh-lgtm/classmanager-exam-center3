#!/usr/bin/env node
/*
 * Which release key is this, and is it the one the host trusts?
 *
 * A production package is accepted only when its provenance was signed by the
 * key whose public half is installed as `release-signing.pub` in the agent root
 * (outside the FTP chroot). Both sides describe that key by the same two values:
 *
 *   keyId            sha256 of the public key's DER (SPKI) encoding, hex
 *                    — the value inside a package's `provenance.keyId`
 *   fingerprintSha256  the same digest as colon-separated bytes
 *                    — the value `openssl` prints, so the host file and the
 *                      workflow secret can be compared without either side
 *                      revealing private material
 *
 * This tool only ever reads a PUBLIC key. Pointing it at a private key is
 * refused, not silently accepted: the private half belongs on the trusted
 * machine that holds `RELEASE_PROVENANCE_KEY`, never on the host and never in a
 * shell where its bytes could end up in a log.
 *
 * Usage:
 *   node tools/release-key-id.mjs release-signing.pub
 *   openssl pkey -pubin -in release-signing.pub -outform DER | openssl dgst -sha256 -c
 *
 * Prints one JSON object on stdout. Exit 0 when the key is a usable Ed25519
 * public key, 1 otherwise.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { keyIdOf } from '../deploy/cpanel/agent/apply-release.mjs';

/** Colon-separated lowercase hex, the way `openssl dgst -c` prints a digest. */
export function colonHex(buffer) {
  return buffer.toString('hex').replace(/(..)(?=.)/g, '$1:');
}

/**
 * Describes a public key from its PEM text. Never throws: a key this tool
 * cannot vouch for is a problem for the caller to report, not a crash.
 */
export function describePublicKey(pem, file = null) {
  const text = typeof pem === 'string' ? pem : '';
  if (text.trim() === '') {
    return { ok: false, file, error: 'the file is empty' };
  }
  if (/PRIVATE KEY/.test(text)) {
    return {
      ok: false,
      file,
      error: 'this is a private key; pass the public half (release-signing.pub). The private key must stay on the trusted machine that holds RELEASE_PROVENANCE_KEY.',
    };
  }
  let key;
  try {
    key = crypto.createPublicKey(text);
  } catch (error) {
    return { ok: false, file, error: `the key could not be read as a public key: ${error.message}` };
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    return {
      ok: false,
      file,
      error: `the key is ${key.asymmetricKeyType}; the release provenance requires an Ed25519 key`,
    };
  }
  const der = key.export({ type: 'spki', format: 'der' });
  return {
    ok: true,
    file,
    type: 'ed25519',
    keyId: keyIdOf(key),
    fingerprintSha256: colonHex(crypto.createHash('sha256').update(der).digest()),
  };
}

export function describeKeyFile(file) {
  let pem;
  try {
    pem = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, file, error: `the key file could not be read: ${error.message}` };
  }
  return describePublicKey(pem, file);
}

function main(argv) {
  const file = argv.find((argument) => !argument.startsWith('-'));
  if (!file) {
    process.stderr.write('usage: node tools/release-key-id.mjs <public-key.pem>\n');
    process.stdout.write(`${JSON.stringify({ ok: false, error: 'no key file was given' })}\n`);
    return 1;
  }
  const result = describeKeyFile(file);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.ok ? 0 : 1;
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  process.exit(main(process.argv.slice(2)));
}
