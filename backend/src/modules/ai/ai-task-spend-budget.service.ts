import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { errors } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { getAiTaskDefinition, listAiTaskDefinitions } from './ai-task.registry';
import { AiProviderUsage } from './providers/ai-provider';

export interface AiSpendReservation {
  id: string;
  taskKey: string;
  provider: string;
  model: string;
  reservedUsd: number;
}

function reasonOf(value: unknown): string {
  const reason = String(value == null ? '' : value).trim().slice(0, 500);
  if (reason.length < 3) throw errors.validation('ثبت دلیل تغییر هزینه الزامی است.');
  return reason;
}

function finiteRate(value: unknown): number {
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate < 0 || rate > 1_000_000) {
    throw errors.validation('قیمت هر میلیون توکن باید عددی معتبر و غیرمنفی باشد.');
  }
  return rate;
}

function roundUsd(value: number): number {
  return Number(value.toFixed(10));
}

/**
 * Hard per-task USD budgets. All counters are updated under a PostgreSQL
 * transaction/advisory lock, so concurrent workers cannot overspend by racing.
 * A reservation snapshots its price card; later price edits never rewrite history.
 */
@Injectable()
export class AiTaskSpendBudgetService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService
  ) {}

  async adminView() {
    const [prices, budgets, daily] = await Promise.all([
      this.dataSource.query(`SELECT provider, model, input_usd_per_million AS "inputUsdPerMillion",
        output_usd_per_million AS "outputUsdPerMillion", verified, version, updated_at AS "updatedAt",
        reason FROM ai_provider_price_cards ORDER BY provider, model`),
      this.dataSource.query(`SELECT task_key AS "taskKey", daily_budget_usd AS "dailyBudgetUsd",
        updated_at AS "updatedAt", reason FROM ai_task_spend_budgets ORDER BY task_key`),
      this.dataSource.query(`SELECT task_key AS "taskKey", utc_day AS "utcDay", spent_usd AS "spentUsd",
        reserved_usd AS "reservedUsd" FROM ai_task_spend_daily WHERE utc_day = (now() AT TIME ZONE 'UTC')::date ORDER BY task_key`)
    ]);
    return { tasks: listAiTaskDefinitions(), prices, budgets, daily };
  }

  async setPrice(actor: string, body: any, ip = '') {
    const provider = String(body?.provider || '').trim().toLowerCase();
    const model = String(body?.model || '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{1,59}$/.test(provider) ||
        !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(model)) {
      throw errors.validation('شناسه ارائه‌دهنده یا مدل معتبر نیست.');
    }
    const inputRate = finiteRate(body?.inputUsdPerMillion);
    const outputRate = finiteRate(body?.outputUsdPerMillion);
    if (typeof body?.verified !== 'boolean') throw errors.validation('وضعیت تأیید قیمت الزامی است.');
    const reason = reasonOf(body?.reason);
    const result = await this.dataSource.transaction(async (tx) => {
      const rows = await tx.query(`
        INSERT INTO ai_provider_price_cards
          (provider, model, input_usd_per_million, output_usd_per_million, verified, version, updated_by, reason)
        VALUES ($1, $2, $3, $4, $5, 1, $6, $7)
        ON CONFLICT (provider, model) DO UPDATE SET
          input_usd_per_million = EXCLUDED.input_usd_per_million,
          output_usd_per_million = EXCLUDED.output_usd_per_million,
          verified = EXCLUDED.verified,
          version = ai_provider_price_cards.version + 1,
          updated_by = EXCLUDED.updated_by, reason = EXCLUDED.reason, updated_at = now()
        RETURNING provider, model, input_usd_per_million AS "inputUsdPerMillion",
          output_usd_per_million AS "outputUsdPerMillion", verified, version`,
        [provider, model, inputRate, outputRate, body.verified, actor, reason]
      );
      await this.audit.record({
        actorUserId: actor, action: 'ai.provider_price.updated', entity: 'ai_provider_price',
        entityId: provider + ':' + model,
        metadata: { provider, model, inputRate, outputRate, verified: body.verified, version: rows[0].version, reason },
        ip
      }, tx);
      return rows[0];
    });
    return result;
  }

  async setBudget(actor: string, taskKeyValue: string, body: any, ip = '') {
    const taskKey = String(taskKeyValue || '').trim().toLowerCase();
    if (!getAiTaskDefinition(taskKey)) throw errors.notFound('وظیفه هوش مصنوعی معتبر نیست.');
    const clear = body?.dailyBudgetUsd === null;
    const amount = clear ? null : Number(body?.dailyBudgetUsd);
    if (!clear && (!Number.isFinite(amount) || amount! < 0 || amount! > 1_000_000)) {
      throw errors.validation('سقف روزانه باید عددی بین صفر تا یک میلیون دلار یا null برای حذف سقف باشد.');
    }
    const reason = reasonOf(body?.reason);
    return this.dataSource.transaction(async (tx) => {
      let result: any;
      if (clear) {
        await tx.query('DELETE FROM ai_task_spend_budgets WHERE task_key = $1', [taskKey]);
        result = { taskKey, dailyBudgetUsd: null };
      } else {
        const rows = await tx.query(`
          INSERT INTO ai_task_spend_budgets (task_key, daily_budget_usd, updated_by, reason)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT (task_key) DO UPDATE SET daily_budget_usd = EXCLUDED.daily_budget_usd,
            updated_by = EXCLUDED.updated_by, reason = EXCLUDED.reason, updated_at = now()
          RETURNING task_key AS "taskKey", daily_budget_usd AS "dailyBudgetUsd"`,
          [taskKey, amount, actor, reason]
        );
        result = rows[0];
      }
      await this.audit.record({
        actorUserId: actor, action: clear ? 'ai.task_spend_budget.cleared' : 'ai.task_spend_budget.updated',
        entity: 'ai_task_spend_budget', entityId: taskKey,
        metadata: { taskKey, dailyBudgetUsd: amount, cleared: clear, reason }, ip
      }, tx);
      return result;
    });
  }

  async reserve(
    taskKey: string, provider: string, model: string,
    prompt: string, system: string | undefined, maxOutputTokens: number
  ): Promise<AiSpendReservation | null> {
    const outcome = await this.dataSource.transaction(async (tx) => {
      const dayRows = await tx.query(`SELECT (now() AT TIME ZONE 'UTC')::date AS day`);
      const day = dayRows[0].day;
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [taskKey + ':' + String(day)]);
      const budgetRows = await tx.query(
        'SELECT daily_budget_usd FROM ai_task_spend_budgets WHERE task_key = $1 FOR UPDATE', [taskKey]
      );
      // No configured budget means legacy/unlimited behavior. Zero is a hard stop.
      if (!budgetRows.length) return null;
      const budget = Number(budgetRows[0].daily_budget_usd);
      if (budget === 0) return { blocked: true as const };
      const priceRows = await tx.query(`
        SELECT input_usd_per_million, output_usd_per_million, version
          FROM ai_provider_price_cards WHERE provider = $1 AND model = $2 AND verified = true LIMIT 1`,
        [provider, model]
      );
      if (!priceRows.length) throw errors.conflict('برای این مدل قیمت تأییدشده ثبت نشده است؛ درخواست ارسال نشد.');
      const price = priceRows[0];
      const inputTokens = Math.ceil(((prompt || '').length + (system || '').length) * 2);
      const outputTokens = Math.max(1, Math.min(8192, Math.floor(maxOutputTokens || 1)));
      const base = (inputTokens * Number(price.input_usd_per_million) +
        outputTokens * Number(price.output_usd_per_million)) / 1_000_000;
      const reserveUsd = roundUsd(base * 1.25);
      await tx.query(`
        INSERT INTO ai_task_spend_daily (task_key, utc_day) VALUES ($1, $2)
        ON CONFLICT (task_key, utc_day) DO NOTHING`, [taskKey, day]);
      const dailyRows = await tx.query(`
        SELECT spent_usd, reserved_usd FROM ai_task_spend_daily
         WHERE task_key = $1 AND utc_day = $2 FOR UPDATE`, [taskKey, day]);
      // Expired reservations are charged conservatively, never silently released.
      const expired = await tx.query(`
        UPDATE ai_task_spend_reservations SET state = 'charged',
          actual_usd = reserved_usd, settled_at = now()
        WHERE task_key = $1 AND utc_day = $2 AND state = 'reserved' AND expires_at <= now()
        RETURNING reserved_usd`, [taskKey, day]);
      const expiredUsd = expired.reduce((sum: number, row: any) => sum + Number(row.reserved_usd), 0);
      const spent = Number(dailyRows[0].spent_usd) + expiredUsd;
      const reserved = Number(dailyRows[0].reserved_usd) - expiredUsd;
      await tx.query(`
        UPDATE ai_task_spend_daily SET spent_usd = $3, reserved_usd = $4, updated_at = now()
         WHERE task_key = $1 AND utc_day = $2`, [taskKey, day, roundUsd(spent), roundUsd(reserved)]);
      if (spent + reserved + reserveUsd > budget + 1e-10) return { blocked: true as const };
      const inserted = await tx.query(`
        INSERT INTO ai_task_spend_reservations
          (task_key, utc_day, provider, model, estimated_input_tokens, max_output_tokens,
           reserved_usd, input_rate_snapshot, output_rate_snapshot, price_version, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + interval '3 minutes')
        RETURNING id`,
        [taskKey, day, provider, model, inputTokens, outputTokens, reserveUsd,
          price.input_usd_per_million, price.output_usd_per_million, price.version]
      );
      return { blocked: false as const, reservation: { id: String(inserted[0].id), taskKey, provider, model, reservedUsd: reserveUsd } };
    });
    if (outcome && 'blocked' in outcome && outcome.blocked) {
      throw errors.rateLimited('سقف هزینه روزانه این وظیفه به پایان رسیده است؛ درخواست به هیچ ارائه‌دهنده‌ای ارسال نشد.');
    }
    return outcome && 'reservation' in outcome ? outcome.reservation : null;
  }

  async settle(reservation: AiSpendReservation | null, usage?: AiProviderUsage, succeeded = true): Promise<void> {
    if (!reservation) return;
    await this.dataSource.transaction(async (tx) => {
      const identity = await tx.query(
        'SELECT task_key, utc_day FROM ai_task_spend_reservations WHERE id = $1 LIMIT 1', [reservation.id]
      );
      if (!identity.length) return;
      // Lock order matches reserve(): advisory key, daily counter, reservation.
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
        [reservation.taskKey + ':' + String(identity[0].utc_day)]);
      await tx.query('SELECT task_key FROM ai_task_spend_daily WHERE task_key = $1 AND utc_day = $2 FOR UPDATE',
        [reservation.taskKey, identity[0].utc_day]);
      const rows = await tx.query(
        'SELECT * FROM ai_task_spend_reservations WHERE id = $1 FOR UPDATE', [reservation.id]
      );
      const row = rows[0];
      if (!row || row.state !== 'reserved') return;
      let actual = Number(row.reserved_usd);
      if (succeeded && usage?.cost !== undefined && Number.isFinite(Number(usage.cost)) &&
          (usage.currency || 'USD').toUpperCase() === 'USD') {
        actual = Math.max(0, Number(usage.cost));
      } else if (succeeded && Number.isFinite(Number(usage?.promptTokens)) &&
          Number.isFinite(Number(usage?.completionTokens)) &&
          usage?.promptTokens !== undefined && usage?.completionTokens !== undefined) {
        actual = (Number(usage.promptTokens) * Number(row.input_rate_snapshot) +
          Number(usage.completionTokens) * Number(row.output_rate_snapshot)) / 1_000_000;
      }
      actual = roundUsd(actual);
      await tx.query(`
        UPDATE ai_task_spend_daily SET reserved_usd = GREATEST(0, reserved_usd - $3),
          spent_usd = spent_usd + $4, updated_at = now()
        WHERE task_key = $1 AND utc_day = $2`, [reservation.taskKey, row.utc_day, row.reserved_usd, actual]);
      await tx.query(`
        UPDATE ai_task_spend_reservations SET state = $2, actual_usd = $3, settled_at = now()
         WHERE id = $1 AND state = 'reserved'`,
        [reservation.id, succeeded ? 'settled' : 'charged', actual]
      );
    });
  }
}
