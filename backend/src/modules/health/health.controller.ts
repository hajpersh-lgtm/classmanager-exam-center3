import fs from 'node:fs';
import path from 'node:path';
import { Controller, Get, Res } from '@nestjs/common';
import { Response } from 'express';
import { config } from '../../config';
import { HealthService } from './health.service';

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

/**
 * The public health surface.
 *
 * These routes are unauthenticated — a load balancer, the container
 * HEALTHCHECK, nginx and the deploy agent all read them — so they answer with
 * the bare minimum and nothing else:
 *
 *   GET /health       liveness + the version/commit a release is verified with
 *   GET /health/live  liveness only: the process is answering
 *   GET /health/ready readiness: 200 only while PostgreSQL is reachable
 *   GET /health/db    compatibility alias of readiness for existing monitors
 *
 * The detailed per-component diagnostics, the incident history and the recent
 * errors live behind Super Admin authorization in `HealthAdminController`;
 * they are never served here. No route on this controller returns a database
 * message, a host name, an environment value or a stack trace.
 */
@Controller('health')
export class HealthController {
  constructor(private readonly service: HealthService) {}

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

  /** Liveness: no dependency is touched, so a slow database never restarts a healthy process. */
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Readiness probe: 200 only while PostgreSQL is reachable, 503 otherwise. */
  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response) {
    return this.readinessAnswer(res);
  }

  /** Compatibility alias kept for the monitors that already poll it. */
  @Get('db')
  async database(@Res({ passthrough: true }) res: Response) {
    return this.readinessAnswer(res);
  }

  private async readinessAnswer(res: Response) {
    const readiness = await this.service.readiness();
    if (!readiness.ready) {
      res.status(503);
      return { status: 'error' };
    }
    return { status: 'ok' };
  }
}
