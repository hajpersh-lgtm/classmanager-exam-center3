import { Controller, Get } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { config } from '../../config';

@Controller('health')
export class HealthController {
  constructor(private readonly dataSource: DataSource) {}

  @Get()
  health() {
    return {
      status: 'ok',
      application: 'ClassManager Exam Center API',
      version: config.version,
      apiVersion: config.apiVersion,
      time: new Date().toISOString()
    };
  }

  @Get('db')
  async database() {
    try {
      await this.dataSource.query('SELECT 1');
      const rows = await this.dataSource.query('SELECT count(*)::int AS migrations FROM migrations');
      return { status: 'ok', database: 'connected', migrations: rows[0]?.migrations ?? 0 };
    } catch {
      return { status: 'error', database: 'unavailable' };
    }
  }
}
