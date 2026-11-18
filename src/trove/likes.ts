import type { DatabaseSync } from 'node:sqlite';
import { normUrl, tweetIdOf } from './url.js';

// A like is a 'verdict' judgement with value 'like' or 'unlike'; the latest one per target wins.
// Picks come back from a gather board as URLs, so a like is addressed by URL.

export const NOTE_URL = 'trove://apple-notes/';

export interface LikeTarget { kind: 'item' | 'resource'; key: string; label: string }

/** The Trove save, component or design system a URL points at, or null. */
export function resolveTarget(db: DatabaseSync, url: string): LikeTarget | null {
  const tweet = tweetIdOf(url);
  if (tweet) {
    const row = db.prepare("SELECT author FROM items WHERE source = 'x' AND source_id = ?").get(tweet) as { author: string | null } | undefined;
    return row ? { kind: 'item', key: `x:${tweet}`, label: `X post by @${row.author ?? 'unknown'}` } : null;
  }
  if (url.startsWith(NOTE_URL)) {
    const id = url.slice(NOTE_URL.length);
    const row = db.prepare("SELECT text FROM items WHERE source = 'apple-notes' AND source_id = ?").get(id) as { text: string } | undefined;
    return row ? { kind: 'item', key: `apple-notes:${id}`, label: `note "${row.text.split('\n')[0].slice(0, 60)}"` } : null;
  }
  const want = normUrl(url);
  const component = (db.prepare('SELECT r.key, c.name, c.item_url FROM components c JOIN resources r ON r.id = c.resource_id WHERE c.item_url IS NOT NULL')
    .all() as Array<{ key: string; name: string; item_url: string }>).find((c) => normUrl(c.item_url) === want);
  if (component) return { kind: 'resource', key: `${component.key}/${component.name}`, label: `component ${component.name} (${component.key})` };
  const resource = (db.prepare('SELECT key, url FROM resources').all() as Array<{ key: string; url: string }>)
    .map((r) => ({ ...r, norm: normUrl(r.url) }))
    .filter((r) => want === r.norm || want.startsWith(`${r.norm}/`))
    .sort((a, b) => b.norm.length - a.norm.length)[0];
  return resource ? { kind: 'resource', key: resource.key, label: `design system ${resource.key}` } : null;
}

const LATEST = `SELECT value FROM judgements WHERE target_kind = ? AND target_key = ? AND kind = 'verdict'
  AND value IN ('like', 'unlike') ORDER BY created_at DESC, id DESC LIMIT 1`;

export type LikeResult = { url: string; outcome: 'liked' | 'unliked' | 'already' | 'not-in-trove'; target?: LikeTarget };

/** Records a like (or an unlike). A target already in that state is skipped, so a pick saved twice is one like. */
export function setLike(db: DatabaseSync, url: string, value: 'like' | 'unlike', note: string | null = null): LikeResult {
  const target = resolveTarget(db, url);
  if (!target) return { url, outcome: 'not-in-trove' };
  const latest = (db.prepare(LATEST).get(target.kind, target.key) as { value: string } | undefined)?.value ?? 'unlike';
  if (latest === value) return { url, outcome: 'already', target };
  db.prepare(`INSERT INTO judgements (target_kind, target_key, kind, value, note, source, created_at)
    VALUES (?, ?, 'verdict', ?, ?, 'mack', ?)`).run(target.kind, target.key, value, note, new Date().toISOString());
  return { url, outcome: value === 'like' ? 'liked' : 'unliked', target };
}

/** Ids of saves whose latest like verdict is 'like'. */
export function likedItemIds(db: DatabaseSync): Set<number> {
  const rows = db.prepare(`
    SELECT i.id FROM items i
    WHERE (SELECT j.value FROM judgements j WHERE j.target_kind = 'item' AND j.target_key = i.source || ':' || i.source_id
      AND j.kind = 'verdict' AND j.value IN ('like', 'unlike') ORDER BY j.created_at DESC, j.id DESC LIMIT 1) = 'like'`).all() as Array<{ id: number }>;
  return new Set(rows.map((r) => r.id));
}
