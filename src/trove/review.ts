import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { previewFile, shelfResources } from './previews.js';

// Marks are append-only judgements by Mack; the latest one per target and family wins.
// Stale and sloppy only record his view: they never hide a save or change search ranking.

export type Mark = 'like' | 'stale' | 'sloppy' | 'trusted';

const FAMILY: Record<Mark, { kind: 'verdict' | 'label'; on: string; off: string }> = {
  like: { kind: 'verdict', on: 'like', off: 'unlike' },
  stale: { kind: 'label', on: 'stale', off: 'not-stale' },
  sloppy: { kind: 'label', on: 'sloppy-useful', off: 'not-sloppy-useful' },
  trusted: { kind: 'label', on: 'trusted-source', off: 'not-trusted-source' },
};

export interface Target { kind: 'item' | 'resource'; key: string }
export type MarkState = Record<Mark, boolean>;

export interface Card {
  target: Target;
  type: 'save' | 'system';
  title: string;
  author: string | null;
  text: string;
  link: string;
  date: string | null;
  media: Array<{ file: string; video: boolean; poster?: string }>;
  marks: MarkState;
}

const latest = (family: Mark) => `SELECT value FROM judgements WHERE target_kind = ? AND target_key = ? AND kind = '${FAMILY[family].kind}'
  AND value IN ('${FAMILY[family].on}', '${FAMILY[family].off}') ORDER BY created_at DESC, id DESC LIMIT 1`;

export function markState(db: DatabaseSync, target: Target): MarkState {
  const on = (m: Mark) => (db.prepare(latest(m)).get(target.kind, target.key) as { value: string } | undefined)?.value === FAMILY[m].on;
  return { like: on('like'), stale: on('stale'), sloppy: on('sloppy'), trusted: on('trusted') };
}

/** Sets one mark on or off. Setting the state it already has writes nothing. */
export function setMark(db: DatabaseSync, target: Target, mark: Mark, on: boolean, now = new Date()): MarkState {
  if (!targetExists(db, target)) throw new Error(`not in Trove: ${target.kind} ${target.key}`);
  if (markState(db, target)[mark] !== on) {
    db.prepare(`INSERT INTO judgements (target_kind, target_key, kind, value, note, source, created_at)
      VALUES (?, ?, ?, ?, NULL, 'mack', ?)`).run(target.kind, target.key, FAMILY[mark].kind, on ? FAMILY[mark].on : FAMILY[mark].off, now.toISOString());
  }
  return markState(db, target);
}

function targetExists(db: DatabaseSync, target: Target): boolean {
  if (target.kind === 'resource') return Boolean(db.prepare('SELECT 1 FROM resources WHERE key = ?').get(target.key));
  const [source, ...rest] = target.key.split(':');
  return Boolean(db.prepare('SELECT 1 FROM items WHERE source = ? AND source_id = ?').get(source, rest.join(':')));
}

/** X dates come as "Fri Apr 03 01:08:12 +0000 2026"; notes as ISO. Unparseable dates sort last. */
export function isoDate(raw: string | null): string | null {
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** Media files per tweet id, from the "<tweet id>-<n>.<ext>" names in ft's media folder. */
export function mediaIndex(dir: string): Map<string, string[]> {
  const index = new Map<string, string[]>();
  if (!fs.existsSync(dir)) return index;
  for (const file of fs.readdirSync(dir).sort()) {
    const id = file.split('-')[0];
    index.set(id, [...(index.get(id) ?? []), file]);
  }
  return index;
}

export interface CardQuery {
  type: 'save' | 'system';
  show: 'unreviewed' | 'liked' | 'stale' | 'sloppy' | 'all';
  order: 'newest' | 'oldest';
  offset: number;
  limit: number;
}

/** Cards with a picture only: X saves with local media, and design systems with a preview. */
export type Counts = Record<CardQuery['show'], number>;

const SHOW_MARK: Record<string, Mark> = { liked: 'like', stale: 'stale', sloppy: 'sloppy' };

function shows(show: CardQuery['show'], m: MarkState): boolean {
  if (show === 'all') return true;
  if (show === 'unreviewed') return !m.like && !m.stale && !m.sloppy;
  return m[SHOW_MARK[show]];
}

export function reviewCards(db: DatabaseSync, q: CardQuery, media: Map<string, string[]>, previewsDir: string): { total: number; counts: Counts; cards: Card[] } {
  const all = q.type === 'save' ? saveCards(db, media) : systemCards(db, previewsDir);
  const marks = allMarks(db);
  const marked = all.map((c) => ({ ...c, marks: marks.get(`${c.target.kind} ${c.target.key}`) ?? NO_MARKS }));
  const counts = Object.fromEntries((['unreviewed', 'liked', 'stale', 'sloppy', 'all'] as const)
    .map((s) => [s, marked.filter((c) => shows(s, c.marks)).length])) as Counts;
  const shown = marked
    .filter((c) => shows(q.show, c.marks))
    .sort((a, b) => {
      if (a.date === b.date) return a.target.key.localeCompare(b.target.key);
      if (!a.date) return 1;
      if (!b.date) return -1;
      return q.order === 'newest' ? b.date.localeCompare(a.date) : a.date.localeCompare(b.date);
    });
  return { total: shown.length, counts, cards: shown.slice(q.offset, q.offset + q.limit) };
}

const NO_MARKS: MarkState = { like: false, stale: false, sloppy: false, trusted: false };

/** The latest mark of every family for every target, read in one pass in time order. */
function allMarks(db: DatabaseSync): Map<string, MarkState> {
  const rows = db.prepare(`SELECT target_kind, target_key, kind, value FROM judgements
    WHERE kind IN ('verdict', 'label') ORDER BY created_at, id`).all() as Array<{ target_kind: string; target_key: string; kind: string; value: string }>;
  const out = new Map<string, MarkState>();
  for (const r of rows) {
    for (const m of Object.keys(FAMILY) as Mark[]) {
      const f = FAMILY[m];
      if (r.kind !== f.kind || (r.value !== f.on && r.value !== f.off)) continue;
      const key = `${r.target_kind} ${r.target_key}`;
      out.set(key, { ...(out.get(key) ?? NO_MARKS), [m]: r.value === f.on });
    }
  }
  return out;
}

const VIDEO = /\.(mp4|mov|webm)$/i;

/** ft stores a video and its poster image under hash names, so a post with video shows its videos, each over the first image. */
export function cardMedia(files: string[]): Card['media'] {
  const videos = files.filter((f) => VIDEO.test(f));
  const images = files.filter((f) => !VIDEO.test(f));
  if (videos.length === 0) return images.slice(0, 4).map((file) => ({ file, video: false }));
  return videos.slice(0, 4).map((file) => (images[0] ? { file, video: true, poster: images[0] } : { file, video: true }));
}

function saveCards(db: DatabaseSync, media: Map<string, string[]>): Card[] {
  const rows = db.prepare("SELECT source_id, author, text, article_text, posted_at FROM items WHERE source = 'x'").all() as Array<{
    source_id: string; author: string | null; text: string; article_text: string; posted_at: string | null;
  }>;
  return rows.flatMap((r) => {
    const files = media.get(r.source_id) ?? [];
    if (files.length === 0) return [];
    const text = (r.text || r.article_text).replace(/\s+/g, ' ').trim();
    return [{
      target: { kind: 'item' as const, key: `x:${r.source_id}` },
      type: 'save' as const,
      title: text.slice(0, 90),
      author: r.author,
      text: text.slice(0, 400),
      link: `https://x.com/i/status/${r.source_id}`,
      date: isoDate(r.posted_at),
      media: cardMedia(files),
      marks: NO_MARKS,
    }];
  });
}

function systemCards(db: DatabaseSync, previewsDir: string): Card[] {
  return shelfResources(db).flatMap(({ key }) => {
    const file = previewFile(key);
    if (!fs.existsSync(path.join(previewsDir, file))) return [];
    const r = db.prepare('SELECT url, name, created_at FROM resources WHERE key = ?').get(key) as { url: string; name: string; created_at: string };
    return [{
      target: { kind: 'resource' as const, key },
      type: 'system' as const,
      title: r.name,
      author: null,
      text: key,
      link: `https://${key}/`,
      date: isoDate(r.created_at),
      media: [{ file, video: false }],
      marks: NO_MARKS,
    }];
  });
}
