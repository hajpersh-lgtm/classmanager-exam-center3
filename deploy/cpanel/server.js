#!/usr/bin/env node
'use strict';
/*
 * Passenger startup file for a cPanel / LiteSpeed host.
 *
 * cPanel's Node.js Selector runs this file with `node` and hands the process a
 * Unix socket in PORT; the API already listens on that path when PORT is not a
 * number (see backend/src/main.ts). Nothing is forked and nothing is proxied:
 * this one process serves the built page from public/ and the /api/v1 routes,
 * so the browser stays on a single origin exactly like the shipped image.
 *
 * Set the application startup file to this path in cPanel, e.g.
 *   deploy/cpanel/server.js
 * If a cPanel build insists on a file in the application root, create app.js
 * there containing:  require('./deploy/cpanel/server.js');
 *
 * Migrations are deliberately NOT run here: they are a separate, explicitly
 * approved one-shot operation (deploy/cpanel/migrate.sh).
 */
const fs = require('node:fs');
const path = require('node:path');

/** Walks up from the startup file until the compiled API is found. */
function findAppRoot(start) {
  let dir = path.resolve(start);
  for (let depth = 0; depth < 8; depth += 1) {
    if (fs.existsSync(path.join(dir, 'backend', 'dist', 'main.js'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const appRoot = findAppRoot(process.env.CMEC_REPO_ROOT || __dirname);
if (!appRoot) {
  process.stderr.write(
    'cPanel startup: backend/dist/main.js was not found. Run deploy/cpanel/build.sh before starting the application.\n'
  );
  process.exit(1);
}

// Where src/core/* (the shared grading engine) and deploy/csp.js are read from.
process.env.CMEC_REPO_ROOT = appRoot;
// Serve the built page from this same process: one origin, first-party cookies.
process.env.CMEC_STATIC_ROOT = process.env.CMEC_STATIC_ROOT || path.join(appRoot, 'public');
// A cPanel application is a production deployment; NODE_ENV also turns on
// Secure session cookies and the startup guard for the two national-code keys.
process.env.NODE_ENV = process.env.NODE_ENV || 'production';

require(path.join(appRoot, 'backend', 'dist', 'main.js'));
