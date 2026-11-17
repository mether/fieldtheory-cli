import type { DatabaseSync } from 'node:sqlite';
import { SHELF } from './import.js';
import { IS_LIVE } from './liveness.js';

// The "registries" block of a shadcn components.json, so `shadcn search`, `shadcn view`, `shadcn add`
// and the shadcn MCP work across the systems Trove trusts. shadcn does the install; Trove picks the list.

/** A namespace from the directory name (@beui) when there is one, else from the site name. */
export function namespaceFor(key: string, directoryName?: string): string {
  const fromDirectory = directoryName?.replace(/^@/, '');
  const base = fromDirectory || key.replace(/^(?:ui|www|components)\./, '').split('.')[0];
  return `@${base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')}`;
}

export interface RegistryChoice {
  key: string;
  namespace: string;
  url: string;
}

/**
 * Live shelf systems with a verified install link, most-saved first. `only` limits the list (Mack's
 * starred systems, once there are stars). A {style} slot in the directory template is kept, because
 * the shadcn CLI fills it from the project's style.
 */
export function chooseRegistries(db: DatabaseSync, only?: Set<string>): RegistryChoice[] {
  const rows = db.prepare(`
    SELECT r.key,
      json_extract(r.facts_json, '$.shadcnRegistry.name') AS dir_name,
      json_extract(r.facts_json, '$.shadcnRegistry.itemUrl') AS dir_url,
      json_extract(r.facts_json, '$.registryCatalog.itemTemplate') AS verified,
      (SELECT count(DISTINCT ir.item_id) FROM item_resources ir WHERE ir.resource_id = r.id) AS saves
    FROM resources r JOIN resource_shelves s ON s.resource_id = r.id AND s.shelf = ?
    WHERE json_extract(r.facts_json, '$.registryCatalog.itemTemplate') IS NOT NULL AND ${IS_LIVE}
    ORDER BY saves DESC, r.key`).all(SHELF) as Array<{ key: string; dir_name: string | null; dir_url: string | null; verified: string; saves: number }>;
  const taken = new Set<string>();
  const out: RegistryChoice[] = [];
  for (const row of rows) {
    // shadcn's own registry is built in as @shadcn and must not be redefined.
    if (row.key === 'ui.shadcn.com' || (only && !only.has(row.key))) continue;
    let namespace = namespaceFor(row.key, row.dir_name ?? undefined);
    for (let n = 2; taken.has(namespace); n += 1) namespace = `${namespaceFor(row.key, row.dir_name ?? undefined)}-${n}`;
    taken.add(namespace);
    const url = row.dir_url?.includes('{name}') ? row.dir_url : row.verified;
    out.push({ key: row.key, namespace, url });
  }
  return out;
}

export function registriesBlock(choices: RegistryChoice[]): Record<string, string> {
  return Object.fromEntries(choices.map((c) => [c.namespace, c.url]));
}
