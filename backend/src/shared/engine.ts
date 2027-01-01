/*
 * The grading and validation rules of the standalone app live in src/core and
 * are plain UMD scripts. The backend loads those exact files so the official
 * score is produced by the same engine the UI has always used — one source of
 * truth, no duplicated scoring logic.
 */
import fs from 'node:fs';
import path from 'node:path';

function resolveRepoRoot(): string {
  const candidates = [
    process.env.CMEC_REPO_ROOT,
    process.cwd(),
    path.resolve(process.cwd(), '..'),
    path.resolve(__dirname, '../../..'),
    path.resolve(__dirname, '../..')
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'src', 'core', 'grading.js'))) return candidate;
  }
  throw new Error('Shared exam engine not found (src/core/grading.js). Set CMEC_REPO_ROOT.');
}

const repoRoot = resolveRepoRoot();
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(path.join(repoRoot, 'src', 'core', 'util.js'));
// The Jalali calendar loads right after util (it reads CM.util at load time).
// Every human-facing date in an export or a message comes from this one core,
// exactly like the browser: no second conversion is written server-side.
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(path.join(repoRoot, 'src', 'core', 'jalali.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(path.join(repoRoot, 'src', 'core', 'scoring.js'));
require(path.join(repoRoot, 'src', 'core', 'analytics.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(path.join(repoRoot, 'src', 'core', 'schema.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(path.join(repoRoot, 'src', 'core', 'curriculum.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(path.join(repoRoot, 'src', 'core', 'taxonomy.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(path.join(repoRoot, 'src', 'core', 'dedup.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const grading = require(path.join(repoRoot, 'src', 'core', 'grading.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const gameEngine = require(path.join(repoRoot, 'src', 'core', 'game-engine.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const sharedGames = require(path.join(repoRoot, 'src', 'core', 'shared-games.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const html5Package = require(path.join(repoRoot, 'src', 'core', 'html5-package.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const html5Prompt = require(path.join(repoRoot, 'src', 'core', 'html5-prompt.js'));
// The CMQ reader and its source matcher. The server re-runs the *same* content
// validation the browser shows the teacher, against text it extracted itself
// from the uploaded document, so an imported question is never grounded in the
// page text its own package carries.
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(path.join(repoRoot, 'src', 'core', 'cmq-source-evidence.js'));
// The delimiter reader and the visible-form module it feeds. The server runs the
// same "does this string still show raw code?" rule the review card shows, so
// the approval and publish gates hold a question back for exactly the fields the
// teacher sees marked, instead of trusting that the client normalized them.
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(path.join(repoRoot, 'src', 'core', 'math-text.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
require(path.join(repoRoot, 'src', 'core', 'cmq-visible-text.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const cmq = require(path.join(repoRoot, 'src', 'core', 'cmq.js'));

const CM = (globalThis as any).CM;

export const shared = {
  grading,
  gameEngine,
  sharedGames,
  cmq,
  cmqSource: CM.cmqSource,
  dedup: CM.dedup,
  html5Package,
  html5Prompt,
  util: CM.util,
  jalali: CM.jalali,
  schema: CM.schema,
  scoring: CM.scoring,
  analytics: CM.analytics,
  curriculum: CM.curriculum,
  taxonomy: CM.taxonomy,
  repoRoot
};
