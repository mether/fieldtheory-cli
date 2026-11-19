import { DatabaseSync } from 'node:sqlite';
import { cardMedia, type Card, isoDate } from './review.js';
import { personKey } from './people.js';

// A save's week is the week the sync first saw it (first_seen_at). X gives no save date, and ft only
// records first_seen_at since 17 Nov 2026, so weeks before the first recorded date have no digest.
// ft labels new saves only with a cloud model, so a save without ft's area takes the most common area
// of its 5 nearest labelled saves by stored embedding. On 500 held-out saves this matched ft 72% of the time.
// Apple Notes count by their created date and show as a number only: their text stays out of the page.

export interface Week { start: Date; end: Date }

/** The local Monday-to-Monday week that holds `now`, moved `back` weeks earlier. */
export function localWeek(now: Date, back = 0): Week {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7) - 7 * back);
  return { start, end: new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7) };
}

export interface Topic { name: string; count: number }
export type Labels = Map<string, { domain: string | null; category: string | null }>;

export interface Pick { id: string; author: string | null; text: string; link: string; media: Card['media']; liked: boolean }

export interface Digest {
  week: { start: string; end: string };
  /** 'none': the week ends before ft recorded save dates. 'partial': recording began during the week. */
  coverage: 'full' | 'partial' | 'none';
  recordedFrom: string | null;
  saves: number;
  notes: number;
  people: Array<{ handle: string; saves: number; trusted: boolean }>;
  domains: Topic[];
  /** Saves whose area comes from their nearest neighbours, not from ft. */
  estimatedAreas: number;
  liked: Pick[];
  trustedThisWeek: string[];
  picks: Pick[];
}

const UNSORTED = new Set(['', 'unknown', 'unclassified']);

function topics(values: Array<string | null>, limit: number): Topic[] {
  const counts = new Map<string, number>();
  for (const v of values) if (v && !UNSORTED.has(v)) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, limit);
}

/** Marks of one family that Mack turned on during the week and that are still on. */
function marksOnThisWeek(db: DatabaseSync, kind: string, on: string, off: string, week: Week): string[] {
  const rows = db.prepare(`SELECT target_key, value, created_at FROM judgements WHERE kind = ? AND value IN (?, ?) ORDER BY created_at, id`)
    .all(kind, on, off) as Array<{ target_key: string; value: string; created_at: string }>;
  const latest = new Map<string, { on: boolean; at: number }>();
  for (const r of rows) latest.set(r.target_key, { on: r.value === on, at: Date.parse(r.created_at) });
  return [...latest].filter(([, m]) => m.on && m.at >= week.start.getTime() && m.at < week.end.getTime()).map(([key]) => key);
}

const known = (area: string | null | undefined): area is string => Boolean(area) && !UNSORTED.has(area as string);

function vectorOf(blob: Uint8Array): Float32Array {
  return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
}

/** Area for each id: ft's own label, else the most common area of the k nearest labelled saves. */
export function areasFor(db: DatabaseSync, ids: string[], labels: Labels, k = 5): Map<string, { area: string; estimated: boolean }> {
  const out = new Map<string, { area: string; estimated: boolean }>();
  const missing = ids.filter((id) => {
    const area = labels.get(id)?.domain;
    if (known(area)) out.set(id, { area, estimated: false });
    return !known(area);
  });
  if (missing.length === 0) return out;
  const rows = db.prepare(`SELECT i.source_id AS id, v.vector FROM items i JOIN item_vectors v ON v.item_id = i.id WHERE i.source = 'x'`)
    .all() as Array<{ id: string; vector: Uint8Array }>;
  const pool = rows.filter((r) => known(labels.get(r.id)?.domain)).map((r) => ({ area: labels.get(r.id)!.domain!, v: vectorOf(r.vector) }));
  const byId = new Map(rows.map((r) => [r.id, r.vector]));
  for (const id of missing) {
    const blob = byId.get(id);
    if (!blob || pool.length === 0) continue;
    const q = vectorOf(blob);
    const nearest = pool.map((p) => {
      let s = 0;
      for (let i = 0; i < q.length; i++) s += q[i] * p.v[i];
      return { area: p.area, s };
    }).sort((a, b) => b.s - a.s).slice(0, k);
    const votes = new Map<string, number>();
    for (const n of nearest) votes.set(n.area, (votes.get(n.area) ?? 0) + 1);
    const [area] = [...votes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    out.set(id, { area, estimated: true });
  }
  return out;
}

export function weekDigest(db: DatabaseSync, week: Week, labels: Labels, media: Map<string, string[]>): Digest {
  const inWeek = (raw: string | null) => {
    const t = raw ? Date.parse(raw) : NaN;
    return t >= week.start.getTime() && t < week.end.getTime();
  };
  const first = (db.prepare(`SELECT min(first_seen_at) AS at FROM items WHERE source = 'x' AND first_seen_at IS NOT NULL`).get() as { at: string | null }).at;
  const recorded = first ? Date.parse(first) : Infinity;
  const coverage = recorded >= week.end.getTime() ? 'none' : recorded > week.start.getTime() ? 'partial' : 'full';

  const saves = (db.prepare(`SELECT source_id, author, text, article_text, first_seen_at FROM items WHERE source = 'x' AND first_seen_at IS NOT NULL`).all() as Array<{
    source_id: string; author: string | null; text: string; article_text: string; first_seen_at: string;
  }>).filter((r) => inWeek(r.first_seen_at)).sort((a, b) => b.first_seen_at.localeCompare(a.first_seen_at));
  const notes = (db.prepare(`SELECT posted_at FROM items WHERE source = 'apple-notes'`).all() as Array<{ posted_at: string | null }>)
    .filter((r) => inWeek(isoDate(r.posted_at))).length;

  const likedKeys = new Set(marksOnThisWeek(db, 'verdict', 'like', 'unlike', week));
  const trustedKeys = marksOnThisWeek(db, 'label', 'trusted-source', 'not-trusted-source', week);
  const trustedNow = new Set((db.prepare(`SELECT key FROM resources WHERE kind = 'person'`).all() as Array<{ key: string }>)
    .map((r) => r.key).filter((key) => {
      const v = db.prepare(`SELECT value FROM judgements WHERE target_kind = 'resource' AND target_key = ? AND kind = 'label'
        AND value IN ('trusted-source', 'not-trusted-source') ORDER BY created_at DESC, id DESC LIMIT 1`).get(key) as { value: string } | undefined;
      return v?.value === 'trusted-source';
    }));

  const pick = (r: { source_id: string; author: string | null; text: string; article_text: string }): Pick => ({
    id: r.source_id,
    author: r.author,
    text: (r.text || r.article_text).replace(/\s+/g, ' ').trim().slice(0, 200),
    link: `https://x.com/i/status/${r.source_id}`,
    media: cardMedia(media.get(r.source_id) ?? []),
    liked: likedKeys.has(`x:${r.source_id}`),
  });

  const byAuthor = new Map<string, number>();
  for (const s of saves) if (s.author) byAuthor.set(s.author, (byAuthor.get(s.author) ?? 0) + 1);
  const areas = areasFor(db, saves.map((s) => s.source_id), labels);
  const likedRows = db.prepare(`SELECT source_id, author, text, article_text FROM items WHERE source = 'x' AND source_id = ?`);

  return {
    week: { start: week.start.toISOString(), end: week.end.toISOString() },
    coverage,
    recordedFrom: first,
    saves: saves.length,
    notes,
    people: [...byAuthor].filter(([, n]) => n >= 2)
      .map(([handle, n]) => ({ handle, saves: n, trusted: trustedNow.has(personKey(handle)) }))
      .sort((a, b) => b.saves - a.saves || a.handle.localeCompare(b.handle)).slice(0, 8),
    domains: topics(saves.map((s) => areas.get(s.source_id)?.area ?? null), 8),
    estimatedAreas: [...areas.values()].filter((a) => a.estimated).length,
    liked: [...likedKeys].flatMap((key) => {
      if (!key.startsWith('x:')) return [];
      const r = likedRows.get(key.slice(2)) as Parameters<typeof pick>[0] | undefined;
      return r ? [pick(r)] : [];
    }),
    trustedThisWeek: trustedKeys.map((key) => key.replace(/^x\.com\//, '')),
    picks: saves.filter((s) => (media.get(s.source_id) ?? []).length > 0).slice(0, 6).map(pick),
  };
}

/** ft's own domain and category for each tweet, read from its bookmarks.db without writing to it. */
export function ftLabels(bookmarksDbPath: string): Labels {
  const db = new DatabaseSync(bookmarksDbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT tweet_id, primary_domain, primary_category FROM bookmarks').all() as Array<{
      tweet_id: string; primary_domain: string | null; primary_category: string | null;
    }>;
    return new Map(rows.map((r) => [r.tweet_id, { domain: r.primary_domain, category: r.primary_category }]));
  } finally {
    db.close();
  }
}
