import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformSetting } from '../../database/entities';
import { errors } from '../../common/errors';
import {
  PLATFORM_SETTING_DEFINITIONS,
  PlatformSettingDefinition,
  platformSettingDefinition
} from './platform-settings.registry';

export interface PlatformSettingView extends PlatformSettingDefinition {
  value: boolean | number | string;
  source: 'default' | 'override';
  updatedAt: Date | null;
  updatedBy: string | null;
}

/** Throws a Persian validation error; returns the typed, bounded value. */
export function validateSettingValue(definition: PlatformSettingDefinition, raw: unknown): boolean | number | string {
  if (definition.type === 'boolean') {
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    throw errors.validation('مقدار این تنظیم باید «فعال» یا «غیرفعال» باشد.');
  }
  if (definition.type === 'int') {
    const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw errors.validation('مقدار این تنظیم باید یک عدد صحیح باشد.');
    }
    const min = definition.min ?? Number.MIN_SAFE_INTEGER;
    const max = definition.max ?? Number.MAX_SAFE_INTEGER;
    if (value < min || value > max) {
      throw errors.validation(`مقدار این تنظیم باید بین ${min} و ${max} باشد.`);
    }
    return value;
  }
  const value = String(raw == null ? '' : raw).trim();
  if (!definition.values || definition.values.indexOf(value) < 0) {
    throw errors.validation('مقدار انتخاب‌شده برای این تنظیم مجاز نیست.');
  }
  return value;
}

/**
 * Reads and writes platform-wide settings.
 *
 * Reads fall back to the code default for a missing or invalid stored row, so
 * a hand-edited database value can never crash a request. Every write is
 * validated against the registry before it is stored, and the cache is cleared
 * immediately so an emergency change (maintenance mode, AI kill switch) takes
 * effect on the next request.
 */
@Injectable()
export class PlatformSettingsService {
  private cache: { at: number; rows: Map<string, PlatformSetting> } | null = null;
  private static readonly TTL_MS = 5_000;

  constructor(@InjectRepository(PlatformSetting) private readonly rows: Repository<PlatformSetting>) {}

  private async overrides(): Promise<Map<string, PlatformSetting>> {
    if (this.cache && Date.now() - this.cache.at < PlatformSettingsService.TTL_MS) return this.cache.rows;
    const rows = await this.rows.find();
    const map = new Map(rows.map((row) => [row.key, row]));
    this.cache = { at: Date.now(), rows: map };
    return map;
  }

  /** Typed effective value: the stored row when valid, otherwise the default. */
  async get<T extends boolean | number | string>(key: string): Promise<T> {
    const definition = platformSettingDefinition(key);
    if (!definition) throw errors.validation('این تنظیم در سامانه تعریف نشده است.');
    const row = (await this.overrides()).get(key);
    if (row) {
      try {
        return validateSettingValue(definition, row.value) as T;
      } catch {
        // A malformed stored value is ignored; the safe default wins.
      }
    }
    return definition.defaultValue as T;
  }

  async list(): Promise<PlatformSettingView[]> {
    const overrides = await this.overrides();
    return Object.values(PLATFORM_SETTING_DEFINITIONS).map((definition) => {
      const row = overrides.get(definition.key);
      let value = definition.defaultValue;
      let source: 'default' | 'override' = 'default';
      if (row) {
        try {
          value = validateSettingValue(definition, row.value);
          source = 'override';
        } catch {
          value = definition.defaultValue;
        }
      }
      return {
        ...definition,
        value,
        source,
        updatedAt: row ? row.updatedAt : null,
        updatedBy: row ? row.updatedBy : null
      };
    });
  }

  isSensitive(key: string): boolean {
    const definition = platformSettingDefinition(key);
    if (!definition) throw errors.validation('این تنظیم در سامانه تعریف نشده است.');
    return definition.sensitive;
  }

  /** Validates, stores and returns the previous and new effective values. */
  async update(
    key: string,
    raw: unknown,
    actorUserId: string
  ): Promise<{ previous: boolean | number | string; value: boolean | number | string; view: PlatformSettingView }> {
    const definition = platformSettingDefinition(key);
    if (!definition) throw errors.validation('این تنظیم در سامانه تعریف نشده است.');
    const previous = await this.get(key);
    const value = validateSettingValue(definition, raw);
    // A scalar written into a jsonb column is serialized explicitly, so the
    // driver sends a real JSON document rather than an untyped text parameter.
    await this.rows.query(
      `INSERT INTO platform_settings (key, value, updated_by)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [key, JSON.stringify(value), actorUserId]
    );
    this.cache = null;
    const view = (await this.list()).find((item) => item.key === key);
    if (!view) throw errors.conflict('ذخیرهٔ تنظیم انجام نشد.');
    return { previous, value, view };
  }
}
