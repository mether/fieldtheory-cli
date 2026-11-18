import type { DatabaseSync } from 'node:sqlite';
import { likedItemIds } from './likes.js';

// Three lanes fused by weighted reciprocal rank. On the frozen 34-query set (eval/M3-NOTES.md),
// vectors alone and this fusion both hit 24/34; the word lanes keep exact names safe.

const STOP = new Set(`a an the and or of to in on for with my i me id i'd im is it its was were be been some something
someone sort thing things stuff like that this there those these what which about can you find have had saved save
bookmark bookmarks bookmarked x twitter tweet recently kind kinda so do does did by from at as into their them they
his her our your more any really other people one ones all how way ways who where when`.split(/\s+/));

const LANE_DEPTH = 50;
const RRF_K = 10;

export function contentWords(query: string): string[] {
  const words = query.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return [...new Set(words.filter((w) => w.length > 1 && !STOP.has(w)))];
}

export function wordsLane(db: DatabaseSync, words: string[]): number[] {
  if (words.length === 0) return [];
  const match = words.map((w) => `"${w}"`).join(' OR ');
  return (db.prepare('SELECT rowid FROM items_words WHERE items_words MATCH ? ORDER BY bm25(items_words) LIMIT ?')
    .all(match, LANE_DEPTH) as Array<{ rowid: number }>).map((r) => r.rowid);
}

/** Adjacent query words run together, matched inside text: "dead simple sites" → deadsimplesites. */
export function joinedLane(db: DatabaseSync, words: string[]): number[] {
  const ids: number[] = [];
  const find = db.prepare('SELECT rowid FROM items_joined WHERE items_joined MATCH ? LIMIT 20');
  for (const n of [3, 2]) {
    for (let i = 0; i + n <= words.length; i += 1) {
      const joined = words.slice(i, i + n).join('');
      if (joined.length >= 8) ids.push(...(find.all(`"${joined}"`) as Array<{ rowid: number }>).map((r) => r.rowid));
    }
  }
  return [...new Set(ids)];
}

export function vectorLane(db: DatabaseSync, query: Float32Array): number[] {
  const rows = db.prepare('SELECT item_id, vector FROM item_vectors').all() as Array<{ item_id: number; vector: Uint8Array }>;
  const scored = rows.map((r) => {
    const v = new Float32Array(r.vector.buffer, r.vector.byteOffset, r.vector.byteLength / 4);
    let dot = 0;
    for (let i = 0; i < v.length; i += 1) dot += v[i] * query[i];
    return { id: r.item_id, dot };
  });
  return scored.sort((a, b) => b.dot - a.dot).slice(0, LANE_DEPTH).map((s) => s.id);
}

export function fuse(lanes: Array<{ ids: number[]; weight: number }>, k = RRF_K): number[] {
  const score = new Map<number, number>();
  for (const { ids, weight } of lanes) {
    ids.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + weight / (k + rank + 1)));
  }
  return [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)!);
}

export interface SearchHit {
  id: number;
  source: string;
  sourceId: string;
  url: string | null;
  author: string | null;
  text: string;
  postedAt: string | null;
  liked: boolean;
  /** The start of the X article body (title first), or '' when the save is not an article. */
  article: string;
}

/** Ranked saves for a query. Without a query vector it falls back to the two word lanes. */
export function searchItems(db: DatabaseSync, query: string, queryVector: Float32Array | null, limit = 10): SearchHit[] {
  const words = contentWords(query);
  const lanes = [{ ids: wordsLane(db, words), weight: 1 }, { ids: joinedLane(db, words), weight: 1 }];
  if (queryVector) lanes.push({ ids: vectorLane(db, queryVector), weight: 2 });
  // Saves Mack liked get one more lane, in their fused order, so a like lifts a match but never adds a non-match.
  const liked = likedItemIds(db);
  const found = fuse(lanes);
  const ids = fuse([...lanes, { ids: found.filter((id) => liked.has(id)), weight: 1 }]).slice(0, limit);
  const get = db.prepare('SELECT id, source, source_id, url, author, text, posted_at, article_text FROM items WHERE id = ?');
  return ids.map((id) => {
    const r = get.get(id) as { id: number; source: string; source_id: string; url: string | null; author: string | null; text: string; posted_at: string | null; article_text: string };
    return { id: r.id, source: r.source, sourceId: r.source_id, url: r.url, author: r.author, text: r.text, postedAt: r.posted_at, liked: liked.has(r.id), article: r.article_text.slice(0, 300) };
  });
}
