#!/usr/bin/env node
/*
 * Verifies the migration evidence a release gate reads from the host.
 *
 * The migration runner writes its result into the FTP staging root, where the
 * FTP account can rewrite it — so the document is only a *claim* until its
 * signature verifies with the host state key, whose private half never leaves
 * `/home/xdars/xdars-deploy-agent`. The public half is the repository variable
 * `STATE_SIGNING_PUBLIC_KEY`, the same one that authenticates `deployed.json`.
 *
 * What this proves, and what it does not
 * --------------------------------------
 * It proves that a run on the host, signed by that host, applied an artifact
 * whose manifest digest is the one the owner passed in, for the commit the
 * release is publishing, against the database this path is allowed to migrate.
 * It does not prove the schema is correct — the migration run's own ledger and
 * the post-migration checks in docs/MIGRATION-ARTIFACT.md §5 do that.
 *
 * Usage:
 *   node tools/verify-migration-report.mjs --report latest-report.json \
 *     --commit "$GITHUB_SHA" --artifact-digest "$MIGRATION_ARTIFACT_DIGEST" \
 *     --database xdars_exam
 *
 * Exits 0 only when every check passes; prints the verdict as JSON either way.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPublicKey } from './verify-deployed-state.mjs';
import { REPORT_SCHEMA, TARGET_DATABASE, canonicalJson, keyIdOf } from '../deploy/cpanel/migration-runner.mjs';

export const REPORT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SHA_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const ACCEPTED_STATUS = ['succeeded', 'up_to_date'];

/**
 * Verifies one report document against what the release gate requires.
 *
 * Every argument is mandatory on purpose: a gate that silently skipped a
 * comparison because a value was absent would accept a report for another
 * commit, another artifact or another database.
 */
export function verifyMigrationReport(
  document,
  { publicKey = null, commit, artifactDigest, database = TARGET_DATABASE, now = Date.now(), maxAgeMs = REPORT_MAX_AGE_MS } = {},
) {
  const errors = [];
  const stated = String(commit || '').trim();
  if (!SHA_RE.test(stated)) errors.push('the gate has no release commit to compare the report with');
  if (!DIGEST_RE.test(String(artifactDigest || '').trim())) errors.push('the gate has no migration artifact digest to compare the report with');
  if (!publicKey) errors.push('no trusted state signing key is configured (set the STATE_SIGNING_PUBLIC_KEY repository variable)');
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return { ok: false, errors: [...errors, 'the report is not an object'], payload: null };
  }
  const payload = document.payload;
  if (!payload || typeof payload !== 'object') return { ok: false, errors: [...errors, 'the report has no payload'], payload: null };
  if (document.algorithm !== 'ed25519') errors.push(`the report algorithm is ${JSON.stringify(document.algorithm)}, not "ed25519"`);
  if (!document.signature) errors.push('the report is unsigned');
  if (publicKey && document.signature) {
    if (document.keyId !== keyIdOf(publicKey)) errors.push('the report was signed by a different key than STATE_SIGNING_PUBLIC_KEY');
    let verified = false;
    try {
      verified = crypto.verify(null, Buffer.from(canonicalJson(payload), 'utf8'), publicKey, Buffer.from(String(document.signature), 'base64'));
    } catch {
      verified = false;
    }
    if (!verified) errors.push('the report signature does not verify');
  }
  if (payload.schema !== REPORT_SCHEMA) errors.push(`the report schema is ${JSON.stringify(payload.schema)}, not ${REPORT_SCHEMA}`);
  if (!ACCEPTED_STATUS.includes(payload.status)) {
    errors.push(`the report status is ${JSON.stringify(payload.status)}, so the migrations are not known to be applied`);
  }
  if (payload.failedMigration) errors.push(`the report records a failed migration: ${payload.failedMigration}`);
  if (SHA_RE.test(stated) && payload.commit !== stated) {
    errors.push(`the report covers commit ${payload.commit || '(none)'}, the release publishes ${stated}`);
  }
  if (DIGEST_RE.test(String(artifactDigest || '').trim()) && payload.manifestDigest !== String(artifactDigest).trim()) {
    errors.push('the report belongs to a different migration artifact than the one this dispatch approved');
  }
  if (payload.targetDatabase !== database) {
    errors.push(`the report targets ${JSON.stringify(payload.targetDatabase)}, not "${database}"`);
  }
  if (!payload.database || payload.database.name !== database) {
    errors.push(`the run reached ${JSON.stringify(payload.database && payload.database.name)}, not "${database}"`);
  }
  const finished = Date.parse(String(payload.finishedAt || ''));
  if (Number.isNaN(finished)) errors.push('the report has no readable finishedAt');
  else {
    if (finished - now > 5 * 60 * 1000) errors.push('the report finishedAt is in the future');
    if (now - finished > maxAgeMs) errors.push('the report is older than this gate accepts; run the approved migration again');
  }
  return { ok: errors.length === 0, errors, payload };
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const [name, inline] = arg.slice(2).split('=');
    if (inline !== undefined) {
      args[name] = inline;
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args[name] = next;
      index += 1;
    } else {
      args[name] = true;
    }
  }
  return args;
}

function main(argv) {
  const args = parseArgs(argv);
  let document = null;
  let readProblem = null;
  if (!args.report) readProblem = 'no --report file was given';
  else if (!fs.existsSync(args.report)) readProblem = `the report ${args.report} was not found on the host mirror`;
  else {
    try {
      document = JSON.parse(fs.readFileSync(args.report, 'utf8'));
    } catch (error) {
      readProblem = `the report ${args.report} is not readable JSON: ${error.message}`;
    }
  }
  const pem = args['public-key-file'] && fs.existsSync(args['public-key-file'])
    ? fs.readFileSync(args['public-key-file'], 'utf8')
    : process.env.STATE_SIGNING_PUBLIC_KEY;
  const loaded = loadPublicKey(pem);
  const verdict = document
    ? verifyMigrationReport(document, {
      publicKey: loaded.key,
      commit: args.commit,
      artifactDigest: args['artifact-digest'],
      database: args.database || TARGET_DATABASE,
      maxAgeMs: Number(args['max-age-hours'] || 168) * 3600000,
    })
    : { ok: false, errors: [readProblem, ...(loaded.problem ? [loaded.problem] : [])], payload: null };
  if (document && loaded.problem) verdict.errors.unshift(loaded.problem);
  if (loaded.problem) verdict.ok = false;
  console.log(JSON.stringify({
    ok: verdict.ok,
    errors: verdict.errors,
    commit: verdict.payload ? verdict.payload.commit : null,
    manifestDigest: verdict.payload ? verdict.payload.manifestDigest : null,
    status: verdict.payload ? verdict.payload.status : null,
    database: verdict.payload && verdict.payload.database ? verdict.payload.database.name : null,
  }, null, 2));
  return verdict.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}
