/** D1 access for the `config` key/value table (engine + app settings). */

export type ConfigMap = Record<string, string>;

/** Load the whole config table into a plain map. */
export async function getAllConfig(db: D1Database): Promise<ConfigMap> {
  const { results } = await db.prepare('SELECT key, value FROM config').all<{ key: string; value: string }>();
  const map: ConfigMap = {};
  for (const row of results) map[row.key] = row.value;
  return map;
}

/*
 * The config table is read on nearly every governed request (budget guard, engine config, progress
 * floor). Cache it per isolate for a short TTL to keep D1 row-reads down; writes through
 * `setConfigValues` invalidate this isolate's copy immediately (others converge within the TTL).
 */
const CONFIG_TTL_MS = 30_000;
let cached: { db: D1Database; map: ConfigMap; at: number } | null = null;

export async function getAllConfigCached(db: D1Database): Promise<ConfigMap> {
  if (cached && cached.db === db && Date.now() - cached.at < CONFIG_TTL_MS) return cached.map;
  const map = await getAllConfig(db);
  cached = { db, map, at: Date.now() };
  return map;
}

export function invalidateConfigCache(): void {
  cached = null;
}

/** Read one config value, or a fallback if absent. */
export async function getConfigValue(db: D1Database, key: string, fallback: string): Promise<string> {
  const map = await getAllConfigCached(db);
  return map[key] ?? fallback;
}

/** Numeric helper. */
export function num(map: ConfigMap, key: string, fallback: number): number {
  const raw = map[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? v : fallback;
}

/** Upsert several config values atomically (one D1 batch). Each row is one D1 write. */
export async function setConfigValues(db: D1Database, entries: Array<[string, string]>): Promise<void> {
  if (entries.length === 0) return;
  const stmt = db.prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  await db.batch(entries.map(([k, v]) => stmt.bind(k, v)));
  invalidateConfigCache();
}
