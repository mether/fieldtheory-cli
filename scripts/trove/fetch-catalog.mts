// Fetches every live design system's registry index into the component map.
// Run: TROVE_DB=<path> tsx scripts/trove/fetch-catalog.mts
import { openTroveDb } from '../../src/trove/db.ts';
import { shelfResources } from '../../src/trove/previews.ts';
import {
  canonicalOwner, COMPONENT_TYPES, indexCandidates, itemTemplates, listHash, parseIndex, storeCatalog, type CatalogItem,
} from '../../src/trove/registry-catalog.ts';

const db = openTroveDb(process.env.TROVE_DB!);
const fetchedAt = new Date().toISOString();

class HttpError extends Error { constructor(readonly status: number) { super(`HTTP ${status}`); } }

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'trove-catalog' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new HttpError(res.status);
  return res.json();
}

interface Found { id: number; key: string; indexUrl: string; items: CatalogItem[]; template?: string; needsKey: boolean; saves: number }

async function probe(r: { id: number; key: string }): Promise<Found | undefined> {
  if (r.key.startsWith('github.com/')) return undefined;
  const facts = JSON.parse((db.prepare('SELECT facts_json FROM resources WHERE id = ?').get(r.id) as { facts_json: string }).facts_json);
  const dir = facts.shadcnRegistry as { itemUrl?: string; homepage?: string } | undefined;
  for (const url of indexCandidates(r.key, dir?.itemUrl, dir?.homepage)) {
    let items: CatalogItem[];
    try { items = parseIndex(await getJson(url)); } catch { continue; }
    if (items.length === 0) continue;
    // Check one real item so the stored install URLs are known to work.
    // Up to three items, free ui items first: some registries lock blocks behind a key without saying so.
    const comparable = items.filter((i) => COMPONENT_TYPES.has(i.type) && !i.isPro);
    const samples = [...new Set([comparable.find((i) => i.type === 'ui'), comparable[0], comparable.at(-1), items[0]].filter((i): i is CatalogItem => Boolean(i)))].slice(0, 3);
    let template: string | undefined;
    let needsKey = false;
    for (const t of itemTemplates(url, dir?.itemUrl)) {
      for (const sample of samples) {
        try { if (await getJson(t.replace('{name}', sample.name))) { template = t; break; } } catch (error) {
          // 401/403 means the item exists behind a licence key: the link is right, it is just not free.
          if (error instanceof HttpError && (error.status === 401 || error.status === 403)) needsKey = true;
        }
      }
      if (template) break;
    }
    const saves = (db.prepare('SELECT count(DISTINCT item_id) AS n FROM item_resources WHERE resource_id = ?').get(r.id) as { n: number }).n;
    return { id: r.id, key: r.key, indexUrl: url, items, template, needsKey, saves };
  }
  return undefined;
}

const shelf = shelfResources(db);
const found: Found[] = [];
for (let i = 0; i < shelf.length; i += 12) {
  const batch = await Promise.all(shelf.slice(i, i + 12).map(probe));
  found.push(...batch.filter((f): f is Found => Boolean(f)));
}

const byList = new Map<string, Found[]>();
for (const f of found) byList.set(listHash(f.items), [...(byList.get(listHash(f.items)) ?? []), f]);

const update = db.prepare('UPDATE resources SET facts_json = json_set(facts_json, ?, json(?)) WHERE id = ?');
let stored = 0;
for (const owners of byList.values()) {
  const owner = canonicalOwner(owners) as Found;
  for (const f of owners) {
    if (f !== owner) {
      db.prepare('DELETE FROM components WHERE resource_id = ?').run(f.id);
      update.run('$.registryCatalog', JSON.stringify({ duplicateOf: owner.key, indexUrl: f.indexUrl, fetchedAt }), f.id);
      console.log(`dup   ${f.key} -> ${owner.key}`);
      continue;
    }
    const n = storeCatalog(db, f.id, f.items, f.template, fetchedAt);
    stored += n;
    update.run('$.registryCatalog', JSON.stringify({ indexUrl: f.indexUrl, itemTemplate: f.template ?? null, needsKey: f.needsKey, items: f.items.length, comparable: n, fetchedAt }), f.id);
    console.log(`ok    ${f.key.padEnd(26)} ${String(n).padStart(5)} comparable / ${f.items.length}  install: ${f.template ? `verified${f.needsKey ? ', some items need a licence key' : ''}` : f.needsKey ? 'needs a licence key' : 'NOT verified'}`);
  }
}
console.log(JSON.stringify({ shelf: shelf.length, withIndex: found.length, systems: byList.size, components: stored }));
