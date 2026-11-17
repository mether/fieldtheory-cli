import type { DatabaseSync } from 'node:sqlite';
import { hostOf, regDomain } from './url.js';

export const SHADCN_DIRECTORY_URL = 'https://ui.shadcn.com/r/registries.json';

export interface RegistryEntry {
  name: string;
  homepage: string;
  itemUrl: string;
  description?: string;
  healthScore?: number;
  healthStatus?: string;
  checkedAt?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export function parseDirectory(raw: unknown): RegistryEntry[] {
  if (!Array.isArray(raw)) throw new Error('shadcn registry directory: expected an array');
  return raw.flatMap((entry): RegistryEntry[] => {
    if (!isObject(entry)) return [];
    const name = str(entry.name);
    const homepage = str(entry.homepage);
    const itemUrl = str(entry.url);
    if (!name || !homepage || !itemUrl) return [];
    const health = isObject(entry.health) ? entry.health : {};
    return [{
      name,
      homepage,
      itemUrl,
      description: str(entry.description),
      healthScore: typeof health.score === 'number' ? health.score : undefined,
      healthStatus: str(health.status),
      checkedAt: str(health.checkedAt),
    }];
  });
}

/** Attach the directory entry to each design-system resource whose site matches. Returns the number matched. */
export function applyRegistryFacts(db: DatabaseSync, directory: RegistryEntry[]): number {
  const bySite = new Map<string, RegistryEntry>();
  for (const entry of directory) {
    for (const url of [entry.homepage, entry.itemUrl]) bySite.set(regDomain(hostOf(url)), entry);
  }
  const resources = db.prepare(`
    SELECT r.id, r.key, r.facts_json FROM resources r
    JOIN resource_shelves s ON s.resource_id = r.id AND s.shelf LIKE 'design-systems%'`).all() as Array<{ id: number; key: string; facts_json: string }>;
  const update = db.prepare('UPDATE resources SET facts_json = ? WHERE id = ?');
  let matched = 0;
  db.exec('BEGIN');
  try {
    for (const resource of resources) {
      const entry = bySite.get(resource.key);
      if (!entry) continue;
      const facts = { ...(JSON.parse(resource.facts_json) as Record<string, unknown>), shadcnRegistry: entry };
      update.run(JSON.stringify(facts), resource.id);
      matched += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return matched;
}
