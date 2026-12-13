import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { MIN_NATIONAL_CODE_KEY_LENGTH, config } from '../../config';
import { MIGRATIONS } from '../../database/migrations';
import { migrationTimestamp } from '../backup/backup-restore-forward';
import { PageResult, pageResult, parsePagination } from '../../common/pagination';
import { OperationalErrorSample, recentOperationalErrors } from './error-buffer';

/**
 * Operational health for the Xdars API (Phase I-2).
 *
 * The service answers two very different callers:
 *
 *  - the public readiness probe, which must stay cheap and reveal nothing but
 *    "ready" / "not ready" (see `HealthController`), and
 *  - the Super Admin health centre, which gets the full per-component report,
 *    the incident history and the recent operational errors.
 *
 * A full evaluation touches PostgreSQL, the migration registry, a temporary
 * file and the process clock, so it is cached for a few seconds and coalesced
 * while one is already running: a probe loop cannot turn health checking into
 * the load that takes the service down.
 *
 * Nothing here reads or returns a secret. A failed check reports a fixed,
 * human-readable reason; the exception message is never propagated, because it
 * can carry a host name, a connection string or a stack frame.
 */

export type HealthStatus = 'healthy' | 'degraded' | 'unavailable';

export const HEALTH_COMPONENTS = ['api', 'database', 'migrations', 'storage', 'configuration'] as const;
export type HealthComponent = (typeof HEALTH_COMPONENTS)[number];

/**
 * The database's schema state, as a distinct concept from "the process
 * answers" and "the database accepts a connection".
 *
 *  - `current`       every migration this release registers is applied, and no
 *                    applied migration is unknown to this release;
 *  - `pending`       the code is ahead of the database: registered migrations
 *                    have not been applied;
 *  - `inconsistent`  the database carries a migration this release does not
 *                    know (an older release wrote it, or it was renamed);
 *  - `uninitialised` there is no migration table at all;
 *  - `unavailable`   the state could not be read.
 *
 * This is compared by migration *name*, not by counting rows: a renamed or
 * replaced migration has the same count and a different schema.
 */
export type SchemaState = 'current' | 'pending' | 'inconsistent' | 'uninitialised' | 'unavailable';

export interface SchemaReport {
  state: SchemaState;
  applied: number;
  registered: number;
  pending: number;
  /** Registered migrations the database has not applied (most recent first). */
  pendingMigrations: string[];
  /** Applied migrations this release does not register. */
  unknownMigrations: string[];
  appliedVersion: number;
  registeredVersion: number;
}

const COMPONENT_LABELS: Record<HealthComponent, string> = {
  api: 'سرویس API',
  database: 'پایگاه داده',
  migrations: 'مهاجرت‌های پایگاه داده',
  storage: 'فضای ذخیره‌سازی موقت',
  configuration: 'پیکربندی سامانه'
};

/** How long a completed evaluation is reused, in milliseconds. */
export const HEALTH_CACHE_TTL_MS = 10_000;
/** A database slower than this answers, but it is reported as degraded. */
export const SLOW_DATABASE_MS = 400;
/** A temporary-file write slower than this is reported as degraded. */
export const SLOW_STORAGE_MS = 300;

export interface HealthCheck {
  component: HealthComponent;
  label: string;
  status: HealthStatus;
  latencyMs: number;
  checkedAt: string;
  /** Last time this component was observed healthy; null if never. */
  lastSuccessAt: string | null;
  detail: string;
}

export interface HealthReport {
  status: HealthStatus;
  checkedAt: string;
  /** True when this answer came from the cache instead of a fresh probe. */
  cached: boolean;
  startedAt: string;
  uptimeSeconds: number;
  version: string;
  checks: HealthCheck[];
  migrations: { applied: number; registered: number; pending: number } | null;
  /** Schema readiness, kept separate from connectivity and from liveness. */
  schema: SchemaReport | null;
  openIncidents: number | null;
  recentErrors: OperationalErrorSample[];
}

export interface IncidentView {
  id: string;
  component: string;
  componentLabel: string;
  severity: 'degraded' | 'unavailable';
  status: 'open' | 'resolved';
  detail: string;
  occurrences: number;
  startedAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  durationSeconds: number | null;
}

interface PendingIncident {
  component: HealthComponent;
  severity: Exclude<HealthStatus, 'healthy'>;
  signature: string;
  detail: string;
  startedAt: Date;
  lastSeenAt: Date;
  occurrences: number;
}

function elapsedMs(started: bigint): number {
  return Math.max(0, Math.round(Number(process.hrtime.bigint() - started) / 1_000_000));
}

export function overallStatus(checks: HealthCheck[]): HealthStatus {
  if (checks.some((check) => check.status === 'unavailable')) return 'unavailable';
  if (checks.some((check) => check.status === 'degraded')) return 'degraded';
  return 'healthy';
}

function isComponent(value: unknown): value is HealthComponent {
  return typeof value === 'string' && (HEALTH_COMPONENTS as readonly string[]).includes(value);
}

function signatureOf(check: HealthCheck): string {
  return `${check.component}:${check.status}`;
}

function iso(value: Date | string | null): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

@Injectable()
export class HealthService {
  private readonly startedAt = new Date();
  private readonly lastSuccess = new Map<HealthComponent, string>();
  private cached: HealthReport | null = null;
  private cachedAt = 0;
  private inFlight: Promise<HealthReport> | null = null;
  private lastMigrations: HealthReport['migrations'] = null;
  private lastSchema: SchemaReport | null = null;
  /**
   * Failures observed while PostgreSQL itself was unreachable. They cannot be
   * written at that moment, so they are held here and flushed as a closed
   * incident once the connection returns — an outage leaves a trace instead of
   * disappearing because the recorder needed the broken dependency.
   */
  private pendingIncidents: PendingIncident[] = [];

  constructor(private readonly dataSource: DataSource) {}

  /** The full report. Cached; `force` probes every component again. */
  async report(force = false): Promise<HealthReport> {
    const fresh = this.cached !== null && Date.now() - this.cachedAt < HEALTH_CACHE_TTL_MS;
    if (!force && fresh) {
      return { ...this.cached!, cached: true, recentErrors: recentOperationalErrors() };
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.compute().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /**
   * Minimal readiness answer. `ready` proves only that PostgreSQL accepts a
   * query right now; it is deliberately not a statement about the schema. The
   * schema state is returned alongside it (`current`, `pending`,
   * `inconsistent`, …) so a caller that cares about schema currency can say so,
   * and the public health controller keeps answering with `{ status }` only.
   */
  async readiness(): Promise<{ ready: boolean; schema: SchemaState | null; checkedAt: string }> {
    const report = await this.report(false);
    const database = report.checks.find((check) => check.component === 'database');
    return {
      ready: Boolean(database && database.status !== 'unavailable'),
      schema: report.schema?.state ?? null,
      checkedAt: report.checkedAt
    };
  }

  /** Filtered, paginated incident history (operational, never the audit trail). */
  async incidents(query: Record<string, unknown>): Promise<PageResult<IncidentView>> {
    const parsed = parsePagination(query as any, {
      sortable: { lastSeenAt: 'i.last_seen_at', startedAt: 'i.started_at' },
      defaultSort: 'lastSeenAt',
      defaultOrder: 'DESC',
      defaultPageSize: 20
    });

    const where: string[] = [];
    const params: unknown[] = [];
    const component = query?.component;
    if (isComponent(component)) {
      params.push(component);
      where.push(`i.component = $${params.length}`);
    }
    const status = String(query?.status || '');
    if (status === 'open') where.push('i.resolved_at IS NULL');
    else if (status === 'resolved') where.push('i.resolved_at IS NOT NULL');
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const rows = await this.dataSource.query(
      `SELECT i.id, i.component, i.severity, i.detail, i.occurrences, i.started_at, i.last_seen_at, i.resolved_at
         FROM health_incidents i
         ${clause}
        ORDER BY ${parsed.column} ${parsed.order}
        LIMIT ${parsed.take} OFFSET ${parsed.skip}`,
      params
    );
    const totals = await this.dataSource.query(`SELECT count(*)::int AS total FROM health_incidents i ${clause}`, params);
    return pageResult((rows || []).map((row: any) => this.incidentView(row)), Number(totals?.[0]?.total) || 0, parsed);
  }

  // ------------------------------------------------------------- evaluation

  private async compute(): Promise<HealthReport> {
    const checkedAt = new Date().toISOString();
    const checks: HealthCheck[] = [];

    checks.push(this.checkApi(checkedAt));
    const database = await this.checkDatabase(checkedAt);
    checks.push(database);
    checks.push(await this.checkMigrations(checkedAt, database));
    checks.push(await this.checkStorage(checkedAt));
    checks.push(this.checkConfiguration(checkedAt));

    const report: HealthReport = {
      status: overallStatus(checks),
      checkedAt,
      cached: false,
      startedAt: this.startedAt.toISOString(),
      uptimeSeconds: Math.max(0, Math.floor(process.uptime())),
      version: config.version,
      checks,
      migrations: this.lastMigrations,
      schema: this.lastSchema,
      openIncidents: null,
      recentErrors: recentOperationalErrors()
    };

    await this.recordIncidents(checks);
    report.openIncidents = await this.countOpenIncidents();
    // Cached only once complete, so a reader can never receive a report whose
    // open-incident count is still missing.
    this.cached = report;
    this.cachedAt = Date.now();
    return report;
  }

  private markSuccess(component: HealthComponent, checkedAt: string): void {
    this.lastSuccess.set(component, checkedAt);
  }

  private result(
    component: HealthComponent,
    status: HealthStatus,
    latencyMs: number,
    checkedAt: string,
    detail: string
  ): HealthCheck {
    if (status === 'healthy') this.markSuccess(component, checkedAt);
    return {
      component,
      label: COMPONENT_LABELS[component],
      status,
      latencyMs,
      checkedAt,
      lastSuccessAt: this.lastSuccess.get(component) || null,
      detail
    };
  }

  private checkApi(checkedAt: string): HealthCheck {
    return this.result('api', 'healthy', 0, checkedAt, 'پردازش درخواست‌ها در این فرایند فعال است.');
  }

  private async checkDatabase(checkedAt: string): Promise<HealthCheck> {
    const started = process.hrtime.bigint();
    try {
      await this.dataSource.query('SELECT 1');
      const latencyMs = elapsedMs(started);
      if (latencyMs > SLOW_DATABASE_MS) {
        return this.result('database', 'degraded', latencyMs, checkedAt, 'پایگاه داده پاسخ می‌دهد اما کندتر از حد انتظار است.');
      }
      return this.result('database', 'healthy', latencyMs, checkedAt, 'اتصال به پایگاه داده برقرار است.');
    } catch {
      // The driver's message can name a host, a user or a connection string.
      return this.result('database', 'unavailable', elapsedMs(started), checkedAt, 'اتصال به پایگاه داده برقرار نیست.');
    }
  }

  private async checkMigrations(checkedAt: string, database: HealthCheck): Promise<HealthCheck> {
    if (database.status === 'unavailable') {
      this.lastMigrations = null;
      this.lastSchema = null;
      return this.result('migrations', 'unavailable', 0, checkedAt, 'بدون اتصال به پایگاه داده، وضعیت مهاجرت‌ها قابل بررسی نیست.');
    }
    const started = process.hrtime.bigint();
    // Compared by name, not by row count: the newest migration file in the
    // repository proves nothing about what the database actually ran.
    const registered = MIGRATIONS.map((migration) => String((migration as any)?.name || '')).filter(Boolean);
    try {
      const rows = await this.dataSource.query('SELECT name FROM migrations ORDER BY timestamp, id');
      const appliedNames = (rows as any[]).map((row) => String(row?.name || '')).filter(Boolean);
      const appliedSet = new Set(appliedNames);
      const registeredSet = new Set(registered);
      const pendingMigrations = registered.filter((name) => !appliedSet.has(name));
      const unknownMigrations = appliedNames.filter((name) => !registeredSet.has(name));
      const appliedVersion = appliedNames.reduce((max, name) => Math.max(max, migrationTimestamp(name)), 0);
      const registeredVersion = registered.reduce((max, name) => Math.max(max, migrationTimestamp(name)), 0);
      const state: SchemaState = unknownMigrations.length
        ? 'inconsistent'
        : pendingMigrations.length
          ? 'pending'
          : 'current';
      this.lastMigrations = {
        applied: appliedNames.length,
        registered: registered.length,
        pending: pendingMigrations.length
      };
      this.lastSchema = {
        state,
        applied: appliedNames.length,
        registered: registered.length,
        pending: pendingMigrations.length,
        pendingMigrations: pendingMigrations.slice(-5),
        unknownMigrations: unknownMigrations.slice(0, 5),
        appliedVersion,
        registeredVersion
      };
      const latencyMs = elapsedMs(started);
      if (state === 'inconsistent') {
        return this.result(
          'migrations',
          'degraded',
          latencyMs,
          checkedAt,
          `${unknownMigrations.length} مهاجرت اعمال‌شده در این نسخهٔ کد شناخته نمی‌شود؛ وضعیت شِما با برنامه هم‌خوان نیست.`
        );
      }
      if (state === 'pending') {
        return this.result(
          'migrations',
          'degraded',
          latencyMs,
          checkedAt,
          `${pendingMigrations.length} مهاجرت اعمال‌نشده باقی مانده است؛ کد از ساختار پایگاه داده جلوتر است.`
        );
      }
      return this.result(
        'migrations',
        'healthy',
        latencyMs,
        checkedAt,
        'همهٔ مهاجرت‌های شناخته‌شده اعمال شده‌اند و مهاجرت ناشناخته‌ای در پایگاه داده نیست.'
      );
    } catch (error: any) {
      this.lastMigrations = null;
      const latencyMs = elapsedMs(started);
      // 42P01: the migrations table does not exist yet — an uninitialised
      // schema, not an unreachable database.
      if (error?.code === '42P01') {
        this.lastSchema = {
          state: 'uninitialised',
          applied: 0,
          registered: registered.length,
          pending: registered.length,
          pendingMigrations: registered.slice(-5),
          unknownMigrations: [],
          appliedVersion: 0,
          registeredVersion: registered.reduce((max, name) => Math.max(max, migrationTimestamp(name)), 0)
        };
        return this.result('migrations', 'degraded', latencyMs, checkedAt, 'ساختار پایگاه داده مقدار‌دهی نشده است؛ مهاجرت‌ها اجرا نشده‌اند.');
      }
      this.lastSchema = {
        state: 'unavailable',
        applied: 0,
        registered: registered.length,
        pending: registered.length,
        pendingMigrations: [],
        unknownMigrations: [],
        appliedVersion: 0,
        registeredVersion: 0
      };
      return this.result('migrations', 'unavailable', latencyMs, checkedAt, 'خواندن وضعیت مهاجرت‌ها ممکن نشد.');
    }
  }

  private async checkStorage(checkedAt: string): Promise<HealthCheck> {
    const directory = os.tmpdir();
    const file = path.join(directory, `xdars-health-${process.pid}-${Date.now()}.tmp`);
    const started = process.hrtime.bigint();
    try {
      fs.writeFileSync(file, 'ok', { mode: 0o600 });
      fs.readFileSync(file, 'utf8');
      const latencyMs = elapsedMs(started);
      if (latencyMs > SLOW_STORAGE_MS) {
        return this.result('storage', 'degraded', latencyMs, checkedAt, 'نوشتن در فضای ذخیره‌سازی موقت کند است.');
      }
      return this.result('storage', 'healthy', latencyMs, checkedAt, 'فضای ذخیره‌سازی موقت قابل نوشتن و خواندن است.');
    } catch {
      return this.result('storage', 'unavailable', elapsedMs(started), checkedAt, 'نوشتن در فضای ذخیره‌سازی موقت ممکن نیست.');
    } finally {
      try {
        fs.unlinkSync(file);
      } catch {
        /* the probe file is best-effort; a leftover in tmp is harmless */
      }
    }
  }

  private checkConfiguration(checkedAt: string): HealthCheck {
    // Names only, never a value: the dashboard tells an operator what is
    // missing, not what it should be.
    const missing: string[] = [];
    const url = String(config.databaseUrl || '');
    if (!/^postgres(ql)?:\/\//i.test(url)) missing.push('نشانی اتصال پایگاه داده');
    if (String(config.nationalCodeHmacKey || '').length < MIN_NATIONAL_CODE_KEY_LENGTH) missing.push('کلید امضای کد ملی');
    if (String(config.nationalCodeEncKey || '').length < MIN_NATIONAL_CODE_KEY_LENGTH) missing.push('کلید رمزنگاری کد ملی');
    if (!missing.length) {
      return this.result('configuration', 'healthy', 0, checkedAt, 'همهٔ مقادیر محیطی لازم تنظیم شده‌اند.');
    }
    const databaseMissing = missing.includes('نشانی اتصال پایگاه داده');
    return this.result(
      'configuration',
      databaseMissing ? 'unavailable' : 'degraded',
      0,
      checkedAt,
      'مقادیر محیطی ناقص: ' + missing.join('، ')
    );
  }

  // -------------------------------------------------------------- incidents

  private incidentView(row: any): IncidentView {
    const startedAt = iso(row.started_at);
    const resolvedAt = iso(row.resolved_at);
    const start = startedAt ? new Date(startedAt).getTime() : 0;
    const end = resolvedAt ? new Date(resolvedAt).getTime() : 0;
    return {
      id: row.id,
      component: row.component,
      componentLabel: isComponent(row.component) ? COMPONENT_LABELS[row.component] : row.component,
      severity: row.severity === 'unavailable' ? 'unavailable' : 'degraded',
      status: row.resolved_at ? 'resolved' : 'open',
      detail: row.detail || '',
      occurrences: Number(row.occurrences) || 1,
      startedAt: startedAt || '',
      lastSeenAt: iso(row.last_seen_at) || '',
      resolvedAt,
      durationSeconds: startedAt && resolvedAt ? Math.max(0, Math.round((end - start) / 1000)) : null
    };
  }

  private bufferPending(checks: HealthCheck[], now: Date): void {
    for (const check of checks) {
      if (check.status === 'healthy') continue;
      const severity = check.status as Exclude<HealthStatus, 'healthy'>;
      const existing = this.pendingIncidents.find((item) => item.component === check.component);
      if (existing) {
        existing.severity = severity;
        existing.signature = signatureOf(check);
        existing.detail = check.detail;
        existing.lastSeenAt = now;
        existing.occurrences += 1;
        continue;
      }
      this.pendingIncidents.push({
        component: check.component,
        severity,
        signature: signatureOf(check),
        detail: check.detail,
        startedAt: now,
        lastSeenAt: now,
        occurrences: 1
      });
    }
    // Keep the buffer bounded if the database stays down for a long time.
    if (this.pendingIncidents.length > HEALTH_COMPONENTS.length) {
      this.pendingIncidents = this.pendingIncidents.slice(0, HEALTH_COMPONENTS.length);
    }
  }

  /**
   * Turns one evaluation into incident rows:
   *  - a failure opens (or refreshes) the component's single open incident,
   *  - a healthy component closes it, which is the recovery event,
   *  - failures buffered during a database outage are written as a closed
   *    episode once the database answers again.
   */
  private async recordIncidents(checks: HealthCheck[]): Promise<void> {
    const now = new Date();
    try {
      await this.dataSource.transaction(async (tx) => {
        for (const check of checks) {
          if (check.status === 'healthy') {
            await tx.query(
              `UPDATE health_incidents
                  SET resolved_at = $2, last_seen_at = $2, updated_at = now()
                WHERE component = $1 AND resolved_at IS NULL`,
              [check.component, now]
            );
            continue;
          }
          await tx.query(
            `INSERT INTO health_incidents (component, severity, signature, detail, occurrences, started_at, last_seen_at)
             VALUES ($1, $2, $3, $4, 1, $5, $5)
             ON CONFLICT (component) WHERE resolved_at IS NULL
             DO UPDATE SET severity = EXCLUDED.severity,
                           signature = EXCLUDED.signature,
                           detail = EXCLUDED.detail,
                           occurrences = health_incidents.occurrences + 1,
                           last_seen_at = EXCLUDED.last_seen_at,
                           updated_at = now()`,
            [check.component, check.status, signatureOf(check), check.detail, now]
          );
        }
        await this.flushPending(tx, now);
      });
      this.pendingIncidents = [];
    } catch {
      // The database is unreachable: hold the failure so the recovery can be
      // written once it answers again.
      this.bufferPending(checks, now);
    }
  }

  private async flushPending(tx: EntityManager, now: Date): Promise<void> {
    for (const pending of this.pendingIncidents) {
      await tx.query(
        `INSERT INTO health_incidents
           (component, severity, signature, detail, occurrences, started_at, last_seen_at, resolved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (component) WHERE resolved_at IS NULL DO NOTHING`,
        [
          pending.component,
          pending.severity,
          pending.signature,
          pending.detail,
          pending.occurrences,
          pending.startedAt,
          pending.lastSeenAt,
          now
        ]
      );
    }
  }

  private async countOpenIncidents(): Promise<number | null> {
    try {
      const rows = await this.dataSource.query(
        'SELECT count(*)::int AS open FROM health_incidents WHERE resolved_at IS NULL'
      );
      return Number(rows?.[0]?.open) || 0;
    } catch {
      return null;
    }
  }
}
