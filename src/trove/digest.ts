import { DatabaseSync } from 'node:sqlite';
import { isoDate } from './review.js';
import { personKey } from './people.js';

// A save's week is the week the sync first saw it (first_seen_at). X gives no save date, and ft only
// records first_seen_at since 17 Nov 2026, so weeks before the first recorded date have no digest.
// The snapshot is frozen to a file: the agent writes its words against these ids, and a sync that adds
// saves in between must not move them. Apple Notes enter only as a count; their text never does.

export interface Week { start: Date; end: Date }

/** The local Monday-to-Monday week that holds `now`, moved `back` weeks earlier. */
export function localWeek(now: Date, back = 0): Week {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7) - 7 * back);
  return { start, end: new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7) };
}

export const localDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export interface SnapSave {
  id: string;
  author: string | null;
  /** Local date the sync first saw the save, YYYY-MM-DD. */
  day: string;
  text: string;
  link: string;
  image: string | null;
  likes: number | null;
  links: string[];
  /** X articles only: the title line, the length, and the opening for the agent to judge it by. */
  article: { title: string; words: number; opening: string } | null;
  liked: boolean;
}

export interface OlderMatch { id: string; author: string | null; posted: string | null; text: string; similarity: number }

export interface SnapGroup { id: string; saves: string[]; older: OlderMatch[] }

export interface Snapshot {
  version: 1;
  week: { start: string; end: string; monday: string };
  made: string;
  coverage: 'full' | 'partial' | 'none';
  recordedFrom: string | null;
  notes: number;
  saves: SnapSave[];
  /** Saves that sit together by meaning: 2 or more each. Saves in no group are listed only in `saves`. */
  groups: SnapGroup[];
  people: Array<{ handle: string; saves: number; before: number; trusted: boolean }>;
}

export interface FtMeta { likes: number | null; links: string[] }

const vectorOf = (blob: Uint8Array) => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * Average-link clustering that stops when no two clusters are `cut` alike. 0.45 was chosen on the
 * week of 16 Nov 2026: it put 80 of 140 saves in groups of 3 or more; 0.55 left almost all alone.
 */
export function clusterIds(vectors: Map<string, Float32Array>, cut = 0.45): string[][] {
  const ids = [...vectors.keys()];
  const members = ids.map((id) => [id]);
  const sim = ids.map((a) => ids.map((b) => dot(vectors.get(a)!, vectors.get(b)!)));
  const alive = ids.map(() => true);
  for (;;) {
    let best = -Infinity, bi = -1, bj = -1;
    for (let i = 0; i < ids.length; i++) {
      if (!alive[i]) continue;
      for (let j = i + 1; j < ids.length; j++) if (alive[j] && sim[i][j] > best) { best = sim[i][j]; bi = i; bj = j; }
    }
    if (bi < 0 || best < cut) break;
    const ni = members[bi].length, nj = members[bj].length;
    for (let k = 0; k < ids.length; k++) {
      if (!alive[k] || k === bi || k === bj) continue;
      sim[bi][k] = sim[k][bi] = (ni * sim[bi][k] + nj * sim[bj][k]) / (ni + nj);
    }
    members[bi] = [...members[bi], ...members[bj]];
    alive[bj] = false;
  }
  return members.filter((_, i) => alive[i]).sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
}

function coverageOf(db: DatabaseSync, week: Week): { coverage: Snapshot['coverage']; recordedFrom: string | null } {
  const first = (db.prepare(`SELECT min(first_seen_at) AS at FROM items WHERE source = 'x' AND first_seen_at IS NOT NULL`).get() as { at: string | null }).at;
  const recorded = first ? Date.parse(first) : Infinity;
  const coverage = recorded >= week.end.getTime() ? 'none' : recorded > week.start.getTime() ? 'partial' : 'full';
  return { coverage, recordedFrom: first };
}

function latestOn(db: DatabaseSync, kind: 'item' | 'resource', key: string, family: string, on: string, off: string): boolean {
  const r = db.prepare(`SELECT value FROM judgements WHERE target_kind = ? AND target_key = ? AND kind = ? AND value IN (?, ?)
    ORDER BY created_at DESC, id DESC LIMIT 1`).get(kind, key, family, on, off) as { value: string } | undefined;
  return r?.value === on;
}

const IMAGE = /\.(jpe?g|png|webp|gif)$/i;

export function buildSnapshot(db: DatabaseSync, week: Week, media: Map<string, string[]>, meta: Map<string, FtMeta>, now = new Date()): Snapshot {
  const inWeek = (raw: string | null) => {
    const t = raw ? Date.parse(raw) : NaN;
    return t >= week.start.getTime() && t < week.end.getTime();
  };
  const rows = (db.prepare(`SELECT i.source_id, i.author, i.text, i.article_text, i.posted_at, i.first_seen_at, v.vector
      FROM items i LEFT JOIN item_vectors v ON v.item_id = i.id WHERE i.source = 'x'`).all() as Array<{
    source_id: string; author: string | null; text: string; article_text: string; posted_at: string | null; first_seen_at: string | null; vector: Uint8Array | null;
  }>);
  const thisWeek = rows.filter((r) => inWeek(r.first_seen_at)).sort((a, b) => b.first_seen_at!.localeCompare(a.first_seen_at!));
  const older = rows.filter((r) => !r.first_seen_at || Date.parse(r.first_seen_at) < week.start.getTime());

  const saves: SnapSave[] = thisWeek.map((r) => {
    const article = r.article_text.trim();
    return {
      id: r.source_id,
      author: r.author,
      day: localDay(new Date(r.first_seen_at!)),
      text: (r.text || article).replace(/\s+/g, ' ').trim().slice(0, 500),
      link: `https://x.com/i/status/${r.source_id}`,
      image: (media.get(r.source_id) ?? []).find((f) => IMAGE.test(f)) ?? null,
      likes: meta.get(r.source_id)?.likes ?? null,
      links: (meta.get(r.source_id)?.links ?? []).filter((l) => !/^https?:\/\/(x|twitter)\.com\/|^https?:\/\/t\.co\//.test(l)).slice(0, 3),
      article: article ? { title: article.split('\n')[0].trim().slice(0, 140), words: article.split(/\s+/).length, opening: article.replace(/\s+/g, ' ').slice(0, 1200) } : null,
      liked: latestOn(db, 'item', `x:${r.source_id}`, 'verdict', 'like', 'unlike'),
    };
  });

  const vectors = new Map(thisWeek.filter((r) => r.vector).map((r) => [r.source_id, vectorOf(r.vector!)]));
  const olderVectors = older.filter((r) => r.vector).map((r) => ({ r, v: vectorOf(r.vector!) }));
  const groups = clusterIds(vectors).filter((g) => g.length >= 2).map((ids, i): SnapGroup => {
    const centre = new Float32Array(vectors.get(ids[0])!.length);
    for (const id of ids) vectors.get(id)!.forEach((x, k) => { centre[k] += x / ids.length; });
    const older = olderVectors.map(({ r, v }) => ({ r, s: dot(centre, v) })).sort((a, b) => b.s - a.s).slice(0, 3)
      .map(({ r, s }) => ({ id: r.source_id, author: r.author, posted: isoDate(r.posted_at), text: (r.text || r.article_text).replace(/\s+/g, ' ').trim().slice(0, 140), similarity: Number(s.toFixed(3)) }));
    return { id: `g${i + 1}`, saves: ids, older };
  });

  const byAuthor = new Map<string, number>();
  for (const s of saves) if (s.author) byAuthor.set(s.author, (byAuthor.get(s.author) ?? 0) + 1);
  const before = db.prepare(`SELECT count(*) AS n FROM items WHERE source = 'x' AND author = ? AND (first_seen_at IS NULL OR first_seen_at < ?)`);

  return {
    version: 1,
    week: { start: week.start.toISOString(), end: week.end.toISOString(), monday: localDay(week.start) },
    made: now.toISOString(),
    ...coverageOf(db, week),
    notes: (db.prepare(`SELECT posted_at FROM items WHERE source = 'apple-notes'`).all() as Array<{ posted_at: string | null }>)
      .filter((r) => inWeek(isoDate(r.posted_at))).length,
    saves,
    groups,
    people: [...byAuthor].filter(([, n]) => n >= 2).map(([handle, n]) => ({
      handle,
      saves: n,
      before: (before.get(handle, week.start.toISOString()) as { n: number }).n,
      trusted: latestOn(db, 'resource', personKey(handle), 'label', 'trusted-source', 'not-trusted-source'),
    })).sort((a, b) => b.saves - a.saves || a.handle.localeCompare(b.handle)),
  };
}

/** Likes and outside links for each tweet, read from ft's bookmarks.db without writing to it. */
export function ftMeta(bookmarksDbPath: string): Map<string, FtMeta> {
  const db = new DatabaseSync(bookmarksDbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT tweet_id, like_count, links_json FROM bookmarks').all() as Array<{ tweet_id: string; like_count: number | null; links_json: string | null }>;
    return new Map(rows.map((r) => {
      let links: string[] = [];
      try { links = (JSON.parse(r.links_json ?? '[]') as unknown[]).filter((l): l is string => typeof l === 'string'); } catch { links = []; }
      return [r.tweet_id, { likes: r.like_count, links }];
    }));
  } finally {
    db.close();
  }
}
