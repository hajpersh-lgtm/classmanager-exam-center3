/*
 * The static guard behind the package smoke test.
 *
 * `tools/release-health-surface.mjs` is what the publish workflow runs against
 * the tree it is about to upload. This keeps it honest cheaply: the compiled
 * decorator shapes it looks for are pinned here, a missing route is reported by
 * name, and the repository's own controller is checked so a route cannot be
 * dropped from the source and only noticed on the host.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEALTH_CONTROLLER, healthSurfaceProblem } from '../tools/release-health-surface.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** A compiled controller carrying exactly the routes it is given. */
function compiledTree(routes, { commitField = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-surface-'));
  const file = path.join(dir, HEALTH_CONTROLLER);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const decorators = routes
    .map((route) => (route === null ? '(0, common_1.Get)()' : `(0, common_1.Get)('${route}')`))
    .join('\n');
  const field = commitField ? '\n    deployedCommit: DEPLOYED_COMMIT,' : '';
  fs.writeFileSync(file, `"use strict";\n${decorators}\nfunction health() { return {${field} }; }\n`);
  return dir;
}

test('a package that serves the whole surface passes', () => {
  const dir = compiledTree([null, 'live', 'ready', 'db']);
  try {
    assert.equal(healthSurfaceProblem(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a package that lost the readiness route is refused, by name', () => {
  const dir = compiledTree([null, 'live', 'db']);
  try {
    const problem = healthSurfaceProblem(dir);
    assert.match(problem, /\/health\/ready/);
    assert.doesNotMatch(problem, /\/health\/live|\/health\/db/, 'only the missing route is named');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a package that cannot prove its commit is refused', () => {
  const dir = compiledTree([null, 'live', 'ready', 'db'], { commitField: false });
  try {
    assert.match(healthSurfaceProblem(dir), /deployedCommit/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a package without the compiled controller is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmec-surface-'));
  try {
    assert.match(healthSurfaceProblem(dir), new RegExp(HEALTH_CONTROLLER.replace(/\./g, '\\.')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the source controller still declares every route the release is probed for', () => {
  const source = fs.readFileSync(path.join(root, 'backend', 'src', 'modules', 'health', 'health.controller.ts'), 'utf8');
  assert.match(source, /@Get\(\)/, '/health');
  assert.match(source, /@Get\('live'\)/, '/health/live');
  assert.match(source, /@Get\('ready'\)/, '/health/ready');
  assert.match(source, /@Get\('db'\)/, '/health/db');
  assert.match(source, /deployedCommit/, 'the document reports the commit the process was started from');
});
