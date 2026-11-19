import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { cardMedia, type Card, isoDate, markState } from './review.js';

// People are the X authors Mack saves from. Apple Notes rows are left out: their author is a folder name.
// Recent posts cost X reads from a budget his own browsing shares, so they load only on request,
// are cached for a day, and a server run fetches at most FRESH_FETCH_CAP of them.

export const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
export const personKey = (handle: string) => `x.com/${handle.toLowerCase()}`;

export interface Person {
  handle: string;
  saves: number;
  liked: number;
  lastSaved: string | null;
  media: Card['media'];
  trusted: boolean;
}

/** Authors with at least `minSaves` saves, ranked by likes, then saves. */
export function rankPeople(db: DatabaseSync, media: Map<string, string[]>, minSaves = 3): Person[] {
  const rows = db.prepare(`SELECT author, source_id, posted_at FROM items WHERE source = 'x' AND author IS NOT NULL AND author <> ''`).all() as Array<{
    author: string; source_id: string; posted_at: string | null;
  }>;
  const liked = likedTweetIds(db);
  const byAuthor = new Map<string, Array<{ id: string; date: string | null }>>();
  for (const r of rows) byAuthor.set(r.author, [...(byAuthor.get(r.author) ?? []), { id: r.source_id, date: isoDate(r.posted_at) }]);
  return [...byAuthor.entries()]
    .filter(([, saves]) => saves.length >= minSaves)
    .map(([handle, saves]) => {
      const newest = [...saves].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
      const withMedia = newest.filter((s) => (media.get(s.id) ?? []).length > 0).slice(0, 3);
      return {
        handle,
        saves: saves.length,
        liked: saves.filter((s) => liked.has(s.id)).length,
        lastSaved: newest[0]?.date ?? null,
        media: withMedia.map((s) => cardMedia(media.get(s.id) ?? [])[0]),
        trusted: markState(db, { kind: 'resource', key: personKey(handle) }).trusted,
      };
    })
    .sort((a, b) => b.liked - a.liked || b.saves - a.saves || a.handle.localeCompare(b.handle));
}

function likedTweetIds(db: DatabaseSync): Set<string> {
  const rows = db.prepare(`SELECT target_key, value FROM judgements WHERE target_kind = 'item' AND kind = 'verdict'
    AND value IN ('like', 'unlike') AND target_key LIKE 'x:%' ORDER BY created_at, id`).all() as Array<{ target_key: string; value: string }>;
  const state = new Map<string, boolean>();
  for (const r of rows) state.set(r.target_key.slice(2), r.value === 'like');
  return new Set([...state].filter(([, on]) => on).map(([id]) => id));
}

/** The resource a person's marks hang on; made the first time Mack marks someone he has saved from. */
export function ensurePerson(db: DatabaseSync, handle: string): string {
  if (!HANDLE.test(handle)) throw new Error(`not an X handle: ${handle}`);
  const saved = db.prepare("SELECT 1 FROM items WHERE source = 'x' AND lower(author) = lower(?) LIMIT 1").get(handle);
  if (!saved) throw new Error(`no saves from @${handle}`);
  const key = personKey(handle);
  db.prepare(`INSERT INTO resources (key, kind, url, name, created_at) VALUES (?, 'person', ?, ?, ?) ON CONFLICT(key) DO NOTHING`)
    .run(key, `https://x.com/${handle}`, `@${handle}`, new Date().toISOString());
  return key;
}

export interface RecentPost { url: string; date: string; likes: number; text: string }

export type RunXs = (args: string[]) => Promise<string>;

export const runXs: RunXs = (args) => new Promise((resolve, reject) => {
  execFile('xs', args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) reject(new Error((stderr || error.message).trim().split('\n').slice(-1)[0]));
    else resolve(stdout);
  });
});

export const FRESH_FETCH_CAP = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A person's posts from the last 30 days: from the day-old cache when it has them, else one xs call. */
export function recentPostsReader(cacheDir: string, run: RunXs = runXs, cap = FRESH_FETCH_CAP) {
  let fresh = 0;
  return async (handle: string, now = Date.now()): Promise<{ posts: RecentPost[]; cached: boolean; fetchedAt: string }> => {
    if (!HANDLE.test(handle)) throw new Error(`not an X handle: ${handle}`);
    const file = path.join(cacheDir, `${handle.toLowerCase()}.json`);
    if (fs.existsSync(file)) {
      const hit = JSON.parse(fs.readFileSync(file, 'utf8')) as { fetchedAt: string; posts: RecentPost[] };
      if (now - Date.parse(hit.fetchedAt) < DAY_MS) return { ...hit, cached: true };
    }
    if (fresh >= cap) throw new Error(`this review run already read ${cap} timelines from X; start ft trove review again later`);
    fresh += 1;
    const out = JSON.parse(await run(['posts', 'list', '--author', handle, '--since', '30d', '--limit', '8', '--json', '--quiet'])) as unknown;
    const posts = postRows(out);
    const record = { fetchedAt: new Date(now).toISOString(), posts };
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
    return { ...record, cached: false };
  };
}

function postRows(out: unknown): RecentPost[] {
  const rows = Array.isArray(out) ? out : ((out as { posts?: unknown[]; rows?: unknown[] }).posts ?? (out as { rows?: unknown[] }).rows ?? []);
  return (rows as Array<Record<string, unknown>>).map((r) => ({
    url: String(r.url ?? ''),
    date: String(r.date ?? ''),
    likes: Number(r.likes ?? 0),
    text: String(r.text ?? '').replace(/\s+/g, ' ').trim(),
  })).filter((p) => p.url);
}
