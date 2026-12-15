#!/usr/bin/env node
/*
 * Does a built release answer the probes the release agent asks?
 *
 * Why this exists
 * ---------------
 * The release that failed on 2026-12-15 (commit 7984eb29, run 49604889026/1)
 * was rolled back with `health check failed: readiness answered 404`. The
 * package itself was fine: rebuilt from that commit with the official packager
 * it answers /api/v1/health/ready with 200. What it could not survive was a
 * probe URL that did not exist — and nothing in the pipeline checked, before
 * 11 531 files were copied to the host, that the package it was about to ship
 * actually serves the routes the probe asks for.
 *
 * The agent's pre-apply probe (`probeTarget`) asks the *running* release, so a
 * package that lost a route passes it and only fails after the whole tree has
 * been replaced — the most expensive possible moment. This module reads the
 * compiled controller of the package itself, so the same fact can be checked
 * before upload (publish workflow) and in the package smoke test.
 *
 * It is a static check of the compiled artifact, not of the source: a source
 * file that exists but was not compiled, a build that dropped the module, or a
 * release that shipped another `dist` all fail here.
 *
 * Usage:
 *   node tools/release-health-surface.mjs <tree>     exit 0 when the tree answers
 *                                                    every route, 1 otherwise
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The compiled controller every release must carry. */
export const HEALTH_CONTROLLER = 'backend/dist/modules/health/health.controller.js';

/**
 * The public health surface, exactly as `HealthController` declares it. The
 * base route is `@Get()` (no argument); the others name their path.
 */
export const HEALTH_ROUTES = [
  { route: '/health', method: 'Get', path: null },
  { route: '/health/live', method: 'Get', path: 'live' },
  { route: '/health/ready', method: 'Get', path: 'ready' },
  { route: '/health/db', method: 'Get', path: 'db' },
];

/** The field that proves which commit the answering process was started from. */
export const COMMIT_FIELD = 'deployedCommit';

/**
 * `null` when the tree serves the whole surface, otherwise one sentence naming
 * what is missing — the shape a workflow step and a test can both report.
 */
export function healthSurfaceProblem(treeDir) {
  const file = path.join(String(treeDir ?? ''), HEALTH_CONTROLLER);
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch {
    return `the package has no ${HEALTH_CONTROLLER}, so no health route can be served at all`;
  }

  const missing = [];
  for (const { route, method, path: routePath } of HEALTH_ROUTES) {
    // Compiled decorators read `(0, common_1.Get)('ready')`; the base route is
    // `(0, common_1.Get)()`.
    const pattern = routePath === null
      ? new RegExp(`${method}\\)\\(\\s*\\)`)
      : new RegExp(`${method}\\)\\(\\s*['"]${routePath}['"]\\s*\\)`);
    if (!pattern.test(source)) missing.push(route);
  }
  if (!source.includes(COMMIT_FIELD)) missing.push(`${COMMIT_FIELD} in /health`);

  if (missing.length > 0) {
    return `${HEALTH_CONTROLLER} does not serve ${missing.join(', ')}; the release agent's probe would answer 404 or could not prove which commit is running`;
  }
  return null;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const tree = process.argv[2];
  if (!tree) {
    process.stderr.write('usage: node tools/release-health-surface.mjs <release tree>\n');
    process.exitCode = 2;
  } else {
    const problem = healthSurfaceProblem(tree);
    if (problem) {
      process.stderr.write(`release-health-surface: ${problem}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(
        `release-health-surface: ${HEALTH_ROUTES.map((entry) => entry.route).join(', ')} and ${COMMIT_FIELD} are served by ${HEALTH_CONTROLLER}\n`,
      );
    }
  }
}
