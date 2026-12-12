// Company settings: per-company rules without per-company code
// (book lesson 19.11).
//
// Every company has three settings: its currency, the day its
// fiscal year starts, and a sales threshold. They live in the
// company_settings table (migration 0006) in the company's OWN
// database, behind row-level security like every other table: a
// shared-tier company's settings are rows in the shared database,
// an enterprise company's settings live in its dedicated database,
// and the tenant router decides which, exactly as for orders.
//
// Reads are cached in Workers KV under tenantKey(ctx, "settings"),
// that is org:<orgId>:settings. The key starts with the company, so
// two companies can never share a cache entry, and the service only
// ever builds the key from the caller's own tenant context: there
// is no way to ask for another company's entry, because there is no
// input that names a company. Updates (admin only) write the
// database first, then invalidate and rewrite the cache entry, so
// the next read is fresh. A read of a company with no settings row
// returns the defaults and writes nothing: looking is not changing.
//
// The cache is an interface (SettingsCache) with two real
// implementations: Workers KV in production, and a plain in-memory
// map for local dev and tests, where the same key-building and
// invalidation logic runs. Only the storage behind the interface
// differs.

import type { QueryClient } from "./db";
import { tenantKey } from "./tenant";
import { requireAdmin, type TenantContext } from "./tenant-context";
import type { TenantDataLayer } from "./router";

export interface CompanySettings {
  currency: string;
  fiscal_year_start: string;
  sales_threshold: number;
}

// The defaults a company gets before anyone sets anything. The
// fiscal year start is 1 July: that is Pakistan's fiscal year,
// which is where Stockroom's customers are.
export const DEFAULT_SETTINGS: CompanySettings = {
  currency: "PKR",
  fiscal_year_start: "2026-07-01",
  sales_threshold: 100000,
};

export interface SettingsCache {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Workers KV in production. */
export function kvSettingsCache(kv: KVNamespace): SettingsCache {
  return {
    get: (key) => kv.get(key),
    put: async (key, value) => {
      await kv.put(key, value);
    },
    delete: async (key) => {
      await kv.delete(key);
    },
  };
}

/** A plain map, for local dev and the test suite. Same logic, no Cloudflare. */
export function memorySettingsCache(store: Map<string, string> = new Map()): SettingsCache {
  return {
    get: async (key) => store.get(key) ?? null,
    put: async (key, value) => {
      store.set(key, value);
    },
    delete: async (key) => {
      store.delete(key);
    },
  };
}

export class SettingsValidationError extends Error {}

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export interface SettingsPatch {
  currency?: string;
  fiscal_year_start?: string;
  sales_threshold?: number;
}

// Validate a partial update and return it cleaned. All problems are
// listed at once, like create_order does, so the model can fix the
// input in one go. Nothing here touches the database.
export function validateSettingsPatch(patch: SettingsPatch): SettingsPatch {
  const problems: string[] = [];
  const clean: SettingsPatch = {};
  if (patch.currency === undefined && patch.fiscal_year_start === undefined && patch.sales_threshold === undefined) {
    problems.push("Give at least one setting to change: currency, fiscal_year_start or sales_threshold.");
  }
  if (patch.currency !== undefined) {
    const currency = patch.currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      problems.push(`currency "${patch.currency}" is not a three-letter currency code. Use a code like PKR, USD or EUR.`);
    } else {
      clean.currency = currency;
    }
  }
  if (patch.fiscal_year_start !== undefined) {
    if (!isValidDate(patch.fiscal_year_start)) {
      problems.push(`fiscal_year_start "${patch.fiscal_year_start}" is not a real date. Use YYYY-MM-DD, for example 2026-07-01.`);
    } else {
      clean.fiscal_year_start = patch.fiscal_year_start;
    }
  }
  if (patch.sales_threshold !== undefined) {
    if (!Number.isFinite(patch.sales_threshold) || patch.sales_threshold < 0 || patch.sales_threshold > 1_000_000_000_000) {
      problems.push("sales_threshold must be a number from 0 to 1000000000000.");
    } else {
      clean.sales_threshold = patch.sales_threshold;
    }
  }
  if (problems.length > 0) {
    throw new SettingsValidationError(
      "These settings cannot be saved yet:\n- " + problems.join("\n- ") + "\nFix these and try again. Nothing was written."
    );
  }
  return clean;
}

async function readRow(tx: QueryClient, orgId: string): Promise<CompanySettings | null> {
  const rows = await tx.query(
    `SELECT currency, fiscal_year_start, sales_threshold FROM company_settings WHERE org_id = $1`,
    [orgId]
  );
  if (rows.length === 0) return null;
  return {
    currency: String(rows[0].currency),
    fiscal_year_start: String(rows[0].fiscal_year_start).slice(0, 10),
    sales_threshold: Number(rows[0].sales_threshold),
  };
}

export interface SettingsResult {
  settings: CompanySettings;
  fromCache: boolean;
  isDefault: boolean;
}

export interface SettingsService {
  get(ctx: TenantContext): Promise<SettingsResult>;
  update(ctx: TenantContext, patch: SettingsPatch): Promise<CompanySettings>;
}

export function createSettingsService(deps: {
  data: TenantDataLayer;
  cache: SettingsCache;
}): SettingsService {
  const { data, cache } = deps;
  return {
    async get(ctx: TenantContext): Promise<SettingsResult> {
      const key = tenantKey(ctx, "settings");
      const cached = await cache.get(key);
      if (cached) {
        try {
          return { settings: JSON.parse(cached) as CompanySettings, fromCache: true, isDefault: false };
        } catch {
          // A corrupt cache entry is a miss, not an answer: fall
          // through to the database and rewrite the entry below.
        }
      }
      const row = await data.run((tx) => readRow(tx, ctx.orgId));
      const settings = row ?? { ...DEFAULT_SETTINGS };
      await cache.put(key, JSON.stringify(settings));
      return { settings, fromCache: false, isDefault: row === null };
    },

    async update(ctx: TenantContext, patch: SettingsPatch): Promise<CompanySettings> {
      requireAdmin(ctx, "change the company settings");
      const clean = validateSettingsPatch(patch);
      const merged = await data.run(async (tx) => {
        const current = (await readRow(tx, ctx.orgId)) ?? { ...DEFAULT_SETTINGS };
        const next: CompanySettings = { ...current, ...clean };
        await tx.query(
          `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at, updated_by)
VALUES ($1, $2, $3, $4, now(), $5)
ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency, fiscal_year_start = EXCLUDED.fiscal_year_start, sales_threshold = EXCLUDED.sales_threshold, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
          [ctx.orgId, next.currency, next.fiscal_year_start, next.sales_threshold, ctx.userId]
        );
        return next;
      });
      // Invalidate first, then rewrite with the fresh value: a read
      // that lands between the two sees the new database row anyway,
      // and no read can ever see the old settings after this update.
      const key = tenantKey(ctx, "settings");
      await cache.delete(key);
      await cache.put(key, JSON.stringify(merged));
      return merged;
    },
  };
}
