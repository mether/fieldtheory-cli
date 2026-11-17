import type { DatabaseSync } from 'node:sqlite';
import { KINDS } from './component-kinds.js';
import { SHELF } from './import.js';
import { IS_LIVE } from './liveness.js';

export interface FoundComponent {
  name: string;
  title: string | null;
  type: string;
  kind: string | null;
  itemUrl: string | null;
  isPro: boolean;
}

export interface FoundSystem {
  key: string;
  saves: number;
  preview: string | null;
  components: FoundComponent[];
}

/**
 * Systems that have a component for the query. A query that is a kind ("badge") matches by kind,
 * so status pills and tags count; anything else is a full-text search over names, titles and descriptions.
 * Live design-system shelf only, most-saved first.
 */
export function findComponents(db: DatabaseSync, query: string, perSystem = 5): FoundSystem[] {
  const kind = query.trim().toLowerCase().replace(/\s+/g, '-');
  const byKind = KINDS.includes(kind);
  const match = byKind ? 'c.kind = ?' : 'c.id IN (SELECT rowid FROM components_fts WHERE components_fts MATCH ?)';
  const term = byKind ? kind : query.trim().split(/\s+/).map((t) => `"${t.replace(/"/g, '')}"*`).join(' ');
  const rows = db.prepare(`
    SELECT r.key, json_extract(r.facts_json, '$.preview.file') AS preview,
      (SELECT count(DISTINCT ir.item_id) FROM item_resources ir WHERE ir.resource_id = r.id) AS saves,
      c.name, c.title, c.type, c.kind, c.item_url, c.is_pro
    FROM components c JOIN resources r ON r.id = c.resource_id
    JOIN resource_shelves s ON s.resource_id = r.id AND s.shelf = ?
    WHERE ${match} AND ${IS_LIVE}
    ORDER BY saves DESC, r.key, c.type = 'block', length(c.name), c.name`).all(SHELF, term) as Array<{
      key: string; preview: string | null; saves: number; name: string; title: string | null; type: string; kind: string | null; item_url: string | null; is_pro: number;
    }>;
  const systems = new Map<string, FoundSystem>();
  for (const row of rows) {
    const system = systems.get(row.key) ?? { key: row.key, saves: row.saves, preview: row.preview, components: [] };
    systems.set(row.key, system);
    if (system.components.length < perSystem) {
      system.components.push({ name: row.name, title: row.title, type: row.type, kind: row.kind, itemUrl: row.item_url, isPro: row.is_pro === 1 });
    }
  }
  return [...systems.values()];
}
