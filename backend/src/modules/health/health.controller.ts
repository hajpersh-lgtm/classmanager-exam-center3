import fs from 'node:fs';
import path from 'node:path';
import { Controller, Get, Res } from '@nestjs/common';
import { Response } from 'express';
import { DataSource } from 'typeorm';
import { config } from '../../config';

/**
 * The commit this process was started from, read once at boot.
 *
 * A host deploy replaces files on disk and then restarts Passenger; until that
 * restart happens the old code keeps answering, so a readiness probe alone
 * cannot tell a finished release from a stale process. `deploy/cpanel/agent/
 * apply-release.mjs` writes `.deployed-sha` into the application root before it
 * touches `tmp/restart.txt`, so the restarted process reports the commit it is
 * actually serving. The file is absent in the container image and in tests, and
 * then this is null.
 */
export function readDeployedCommit(root: string): string | null {
  try {
    const sha = fs.readFileSync(path.join(root, '.deployed-sha'), 'utf8').trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

const DEPLOYED_COMMIT = readDeployedCommit(config.repoRoot);

@Controller('health')
export class HealthController {
  constructor(private readonly dataSource: DataSource) {}

  @Get()
  health() {
    return {
      status: 'ok',
      application: 'Xdars API',
      version: config.version,
      apiVersion: config.apiVersion,
      deployedCommit: DEPLOYED_COMMIT,
      time: new Date().toISOString()
    };
  }

  /** Readiness probe: 200 only while PostgreSQL is reachable, 503 otherwise. */
  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response) {
    try {
      await this.dataSource.query('SELECT 1');
      return { status: 'ok', database: 'connected' };
    } catch {
      res.status(503);
      return { status: 'error', database: 'unavailable' };
    }
  }

  /** Detail probe: a database it cannot reach is a 503, never a 200. */
  @Get('db')
  async database(@Res({ passthrough: true }) res: Response) {
    try {
      await this.dataSource.query('SELECT 1');
      const rows = await this.dataSource.query('SELECT count(*)::int AS migrations FROM migrations');
      return { status: 'ok', database: 'connected', migrations: rows[0]?.migrations ?? 0 };
    } catch {
      res.status(503);
      return { status: 'error', database: 'unavailable' };
    }
  }
}
