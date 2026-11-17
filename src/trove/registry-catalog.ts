import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { kindOf } from './component-kinds.js';

// The component map: every item a shadcn-style registry lists in its registry.json.

export interface CatalogItem {
  name: string;
  type: string;
  title?: string;
  description?: string;
  categories: string[];
  dependencies: string[];
  isPro: boolean;
}

/** Item types worth comparing. Examples, hooks, libs, styles and themes are support files. */
export const COMPONENT_TYPES = new Set(['ui', 'component', 'block', 'page']);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Items from a registry index: `{ items: [...] }` (registry.json) or a bare array (older index.json). */
export function parseIndex(raw: unknown): CatalogItem[] {
  const list = Array.isArray(raw) ? raw : isObject(raw) && Array.isArray(raw.items) ? raw.items : undefined;
  if (!list) throw new Error('registry index: expected an items array');
  return list.flatMap((entry): CatalogItem[] => {
    if (!isObject(entry)) return [];
    const name = str(entry.name);
    if (!name) return [];
    return [{
      name,
      type: (str(entry.type) ?? 'registry:item').replace(/^registry:/, ''),
      title: str(entry.title),
      description: str(entry.description),
      categories: strings(entry.categories),
      dependencies: strings(entry.dependencies),
      isPro: entry.isPro === true,
    }];
  });
}

/** Where a resource's index may live, best guess first. The directory's item template is the strongest hint. */
export function indexCandidates(key: string, itemTemplate?: string, homepage?: string): string[] {
  const out: string[] = [];
  if (itemTemplate?.includes('{name}')) out.push(itemTemplate.replace('{name}', 'registry'), itemTemplate.replace('{name}', 'index'));
  for (const root of [homepage?.replace(/\/+$/, ''), `https://${key}`]) {
    if (root) out.push(`${root}/r/registry.json`, `${root}/registry.json`, `${root}/r/index.json`);
  }
  return [...new Set(out)];
}

// Styles that registries publish under /styles/<style>/ or fill into a {style} slot. The shadcn CLI
// picks the style from the project; Trove only needs one that answers to prove the links work.
const STYLES = ['new-york-v4', 'radix-nova', 'base-nova', 'new-york', 'default'];

/** Item URL templates to try for an index URL, most likely first. A {style} slot is filled with each known style. */
export function itemTemplates(indexUrl: string, directoryTemplate?: string): string[] {
  const base = indexUrl.replace(/\/(?:registry|index)(?:\.json)?$/, '');
  const raw = [directoryTemplate, `${base}/{name}.json`, `${base}/{name}`, `${base}/registry/{name}.json`, `${base}/styles/{style}/{name}.json`];
  const filled = raw.flatMap((t) => (t?.includes('{style}') ? STYLES.map((style) => t.replace('{style}', style)) : [t]));
  return [...new Set(filled.filter((t): t is string => Boolean(t?.includes('{name}'))))];
}

/** Two resources that serve the same list are one system. */
export function listHash(items: CatalogItem[]): string {
  return createHash('sha1').update(items.map((i) => i.name).sort().join('\n')).digest('hex');
}

export interface ListOwner {
  key: string;
  indexUrl: string;
  saves: number;
}

/** Which resource owns a list served by several: the one whose own host serves it, else the most-saved. */
export function canonicalOwner(owners: ListOwner[]): ListOwner {
  const host = (url: string) => new URL(url).hostname.replace(/^www\./, '');
  return [...owners].sort((a, b) =>
    Number(host(b.indexUrl) === b.key) - Number(host(a.indexUrl) === a.key) || b.saves - a.saves || a.key.localeCompare(b.key))[0];
}

/** Replaces the resource's components with this list. Returns the number stored. */
export function storeCatalog(db: DatabaseSync, resourceId: number, items: CatalogItem[], itemTemplate: string | undefined, fetchedAt: string): number {
  const insert = db.prepare(`
    INSERT INTO components (resource_id, name, type, title, description, kind, kind_group, categories_json, dependencies_json, item_url, is_pro, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (resource_id, name) DO NOTHING`);
  let stored = 0;
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM components WHERE resource_id = ?').run(resourceId);
    for (const item of items) {
      if (!COMPONENT_TYPES.has(item.type)) continue;
      const kind = kindOf(item);
      const url = itemTemplate ? itemTemplate.replace('{name}', item.name) : null;
      stored += Number(insert.run(resourceId, item.name, item.type, item.title ?? null, item.description ?? null, kind?.kind ?? null,
        kind?.group ?? null, JSON.stringify(item.categories), JSON.stringify(item.dependencies), url, item.isPro ? 1 : 0, fetchedAt).changes);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return stored;
}
