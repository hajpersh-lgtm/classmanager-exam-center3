import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FeatureFlag } from '../../database/entities';
import { errors } from '../../common/errors';
import { FEATURE_FLAG_DEFINITIONS, FeatureFlagDefinition, featureFlagDefinition } from './feature-flags.registry';

export interface FeatureFlagView extends FeatureFlagDefinition {
  enabled: boolean;
  /** default | override — tells the operator whether a row really exists. */
  source: 'default' | 'override';
  updatedAt: Date | null;
  updatedBy: string | null;
}

/**
 * Backend enforcement point for feature flags.
 *
 * The database holds only explicit overrides; a missing row falls back to the
 * code registry. The small in-process cache keeps the per-request cost to one
 * map lookup; every write clears it immediately, so an emergency rollback in
 * the panel takes effect on the very next request of this process.
 */
@Injectable()
export class FeatureFlagsService {
  private cache: { at: number; flags: Map<string, FeatureFlag> } | null = null;
  private static readonly TTL_MS = 5_000;

  constructor(@InjectRepository(FeatureFlag) private readonly rows: Repository<FeatureFlag>) {}

  private async overrides(): Promise<Map<string, FeatureFlag>> {
    if (this.cache && Date.now() - this.cache.at < FeatureFlagsService.TTL_MS) return this.cache.flags;
    const rows = await this.rows.find();
    const map = new Map(rows.map((row) => [row.key, row]));
    this.cache = { at: Date.now(), flags: map };
    return map;
  }

  /**
   * The single question every protected operation asks. An unknown key is
   * refused instead of silently allowed, so a typo can never open a gate.
   */
  async isEnabled(key: string): Promise<boolean> {
    const definition = featureFlagDefinition(key);
    if (!definition) throw errors.validation('این قابلیت در سامانه تعریف نشده است.');
    const override = (await this.overrides()).get(key);
    return override ? override.enabled === true : definition.defaultEnabled;
  }

  async list(): Promise<FeatureFlagView[]> {
    const overrides = await this.overrides();
    return Object.values(FEATURE_FLAG_DEFINITIONS).map((definition) => {
      const override = overrides.get(definition.key);
      return {
        ...definition,
        enabled: override ? override.enabled === true : definition.defaultEnabled,
        source: override ? 'override' : 'default',
        updatedAt: override ? override.updatedAt : null,
        updatedBy: override ? override.updatedBy : null
      };
    });
  }

  /** Writes the explicit override and clears the cache for the next request. */
  async setEnabled(key: string, enabled: boolean, actorUserId: string): Promise<FeatureFlagView> {
    const definition = featureFlagDefinition(key);
    if (!definition) throw errors.validation('این قابلیت در سامانه تعریف نشده است.');
    await this.rows
      .createQueryBuilder()
      .insert()
      .into(FeatureFlag)
      .values({ key, enabled: enabled === true, updatedBy: actorUserId })
      .orUpdate(['enabled', 'updated_by', 'updated_at'], ['key'])
      .execute();
    this.cache = null;
    const view = (await this.list()).find((item) => item.key === key);
    if (!view) throw errors.conflict('ذخیرهٔ وضعیت قابلیت انجام نشد.');
    return view;
  }
}
