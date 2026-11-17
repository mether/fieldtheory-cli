import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { designSystemHits } from './design-systems.js';
import type { SourceSave } from './ft-source.js';
import { ghRepo, hostOf, isXUrl, normUrl, regDomain, tweetIdOf } from './url.js';

export interface ImportStats {
  saves: number;
  newSaves: number;
  resources: number;
  designSystems: number;
  designSystemSaves: number;
}

type Via = 'link' | 'quoted-link';

export const SHELF = 'design-systems';
export const REVIEW_SHELF = 'design-systems:review';
export const SPECS_SHELF = 'design-specs';

// DESIGN.md catalogs: agents can use them, but there is no component to compare across them (Mack, 2026-11-17).
const SPEC_SITES = new Set(['getdesign.md', 'design.how']);
const isSpec = (key: string, url: string) => SPEC_SITES.has(key) || /design\.md/i.test(url);

function shelfFor(key: string, url: string, evidence: string): string {
  if (isSpec(key, url)) return SPECS_SHELF;
  return evidence === 'text-context' ? REVIEW_SHELF : SHELF;
}

function resourceFor(url: string, designSystem: boolean): { key: string; kind: string; name: string } {
  const tweetId = tweetIdOf(url);
  if (tweetId) return { key: `x:${tweetId}`, kind: 'tweet', name: `x:${tweetId}` };
  const repo = ghRepo(url);
  if (repo) return { key: `github.com/${repo}`, kind: 'repo', name: repo };
  // A design system is the whole site; any other link is the page itself.
  if (designSystem) {
    const domain = regDomain(hostOf(url));
    return { key: domain, kind: 'site', name: domain };
  }
  const key = normUrl(url);
  return { key, kind: 'page', name: key };
}

class Importer {
  private readonly upsertItem: StatementSync;
  private readonly itemId: StatementSync;
  private readonly upsertResource: StatementSync;
  private readonly resourceId: StatementSync;
  private readonly link: StatementSync;
  private readonly shelve: StatementSync;
  private readonly now = new Date().toISOString();
  readonly designSystemKeys = new Set<string>();
  designSystemSaves = 0;

  constructor(private readonly db: DatabaseSync) {
    this.upsertItem = db.prepare(`
      INSERT INTO items (source, source_id, url, author, text, quoted_text, posted_at, first_seen_at, media_count, imported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (source, source_id) DO UPDATE SET
        url = excluded.url, author = excluded.author, text = excluded.text, quoted_text = excluded.quoted_text,
        posted_at = excluded.posted_at, media_count = excluded.media_count,
        first_seen_at = COALESCE(items.first_seen_at, excluded.first_seen_at)
      WHERE items.text IS NOT excluded.text OR items.quoted_text IS NOT excluded.quoted_text
         OR items.media_count IS NOT excluded.media_count OR items.first_seen_at IS NULL`);
    this.itemId = db.prepare('SELECT id FROM items WHERE source = ? AND source_id = ?');
    this.upsertResource = db.prepare(`
      INSERT INTO resources (key, kind, url, name, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (key) DO NOTHING`);
    this.resourceId = db.prepare('SELECT id FROM resources WHERE key = ?');
    this.link = db.prepare('INSERT OR IGNORE INTO item_resources (item_id, resource_id, url, via) VALUES (?, ?, ?, ?)');
    this.shelve = db.prepare(`
      INSERT INTO resource_shelves (resource_id, shelf, subkind, evidence) VALUES (?, ?, ?, ?)
      ON CONFLICT (resource_id, shelf) DO NOTHING`);
  }

  add(save: SourceSave): boolean {
    const before = this.itemId.get(save.source, save.sourceId);
    this.upsertItem.run(save.source, save.sourceId, save.url ?? null, save.author ?? null, save.text, save.quotedText,
      save.postedAt ?? null, save.firstSeenAt ?? null, save.mediaCount, this.now);
    const { id: itemId } = this.itemId.get(save.source, save.sourceId) as { id: number };

    // In a bookmark, X links are the post itself or its thread. In a note, an X post is the thing Mack saved.
    const keep = (u: string) => !isXUrl(u) || (save.source !== 'x' && tweetIdOf(u) !== undefined);
    const outbound = (urls: string[], via: Via) => urls.filter(keep).map((url) => ({ url, via }));
    const links = [...outbound(save.links, 'link'), ...outbound(save.quotedLinks, 'quoted-link')];
    const dsByUrl = new Map(designSystemHits(links.map((l) => l.url), `${save.text}\n${save.quotedText}`).map((h) => [h.url, h]));
    if (dsByUrl.size > 0) this.designSystemSaves += 1;

    for (const { url, via } of links) {
      const ds = dsByUrl.get(url);
      const resource = resourceFor(url, Boolean(ds));
      this.upsertResource.run(resource.key, resource.kind, url, resource.name, this.now);
      const { id: resourceId } = this.resourceId.get(resource.key) as { id: number };
      this.link.run(itemId, resourceId, url, via);
      if (ds) {
        // Tweet text alone was wrong in 2 of 3 misses in the 2026-11-17 hand check, so it needs Mack's review first.
        this.shelve.run(resourceId, shelfFor(resource.key, url, ds.evidence), ds.kind, ds.evidence);
        this.designSystemKeys.add(resource.key);
      }
    }
    return before === undefined;
  }
}

export async function importSaves(db: DatabaseSync, saves: AsyncIterable<SourceSave>): Promise<ImportStats> {
  const importer = new Importer(db);
  let count = 0;
  let fresh = 0;
  db.exec('BEGIN');
  try {
    for await (const save of saves) {
      count += 1;
      if (importer.add(save)) fresh += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const resources = (db.prepare('SELECT count(*) AS n FROM resources').get() as { n: number }).n;
  return {
    saves: count,
    newSaves: fresh,
    resources,
    designSystems: importer.designSystemKeys.size,
    designSystemSaves: importer.designSystemSaves,
  };
}
