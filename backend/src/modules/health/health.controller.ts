import { Controller, Get, Res } from '@nestjs/common';
import { Response } from 'express';
import { DataSource } from 'typeorm';
import { config } from '../../config';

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
