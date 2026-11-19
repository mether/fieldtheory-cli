import type { DatabaseSync } from 'node:sqlite';
import { personKey } from './people.js';
import { cardMedia, isoDate } from './review.js';
import type { Judge, RawFlag, SuggestionKind } from './suggest-judge.js';

// Suggestions never hide a save and never change search: they are a short list for Mack to confirm.
// Only X saves are judged; Apple Notes never reach a model. Saves Mack liked, and saves from people he
// marked trusted, are never suggested as slop. A stale suggestion always names the newer save that
// replaces it, and that save must be one the model was shown.

export const STALE_GAP_DAYS = 90;
export const STALE_SIMILARITY = 0.6;
const BATCH: Record<SuggestionKind, number> = { slop: 25, stale: 15 };

interface Post { id: string; author: string | null; posted: string; text: string }
interface Candidate extends Post { newer: Post[] }

const LINK = /https:\/\/t\.co\/\w+/g;

function postText(text: string | null, article: string | null): string {
  const a = (article ?? '').trim();
  const body = a ? `[article] ${a.slice(0, 600)}` : (text ?? '');
  return [...body.replace(LINK, '<link>').replace(/\s+/g, ' ').trim()].slice(0, 400).join('');
}

const hasWords = (text: string, min: number) => text.replace(/<link>/g, '').trim().length >= min;

type Row = { source_id: string; author: string | null; text: string | null; article_text: string | null; posted_at: string | null };

function xRows(db: DatabaseSync): Row[] {
  return db.prepare(`SELECT source_id, author, text, article_text, posted_at FROM items WHERE source = 'x'`).all() as Row[];
}

function latestOn(db: DatabaseSync, kind: 'item' | 'resource', key: string, family: string, on: string, off: string): boolean {
  const r = db.prepare(`SELECT value FROM judgements WHERE target_kind = ? AND target_key = ? AND kind = ? AND value IN (?, ?)
    ORDER BY created_at DESC, id DESC LIMIT 1`).get(kind, key, family, on, off) as { value: string } | undefined;
  return r?.value === on;
}

function seen(db: DatabaseSync, kind: SuggestionKind): { suggested: Set<string>; checked: Set<string> } {
  const suggested = new Set((db.prepare('SELECT target_key FROM suggestions WHERE kind = ?').all(kind) as Array<{ target_key: string }>).map((r) => r.target_key));
  const checked = new Set((db.prepare('SELECT target_key, method, basis FROM suggestion_checks WHERE kind = ?').all(kind) as Array<{ target_key: string; method: string; basis: string }>)
    .map((r) => `${r.target_key}|${r.method}|${r.basis}`));
  return { suggested, checked };
}

/** X saves to judge for slop: not judged by this method yet, not liked, not from a trusted person, with words to judge. */
export function slopCandidates(db: DatabaseSync, method: string): Post[] {
  const { suggested, checked } = seen(db, 'slop');
  const trusted = new Map<string, boolean>();
  const isTrusted = (author: string | null) => {
    if (!author) return false;
    if (!trusted.has(author)) trusted.set(author, latestOn(db, 'resource', personKey(author), 'label', 'trusted-source', 'not-trusted-source'));
    return trusted.get(author)!;
  };
  return xRows(db).flatMap((r) => {
    const key = `x:${r.source_id}`;
    const text = postText(r.text, r.article_text);
    if (suggested.has(key) || checked.has(`${key}|${method}|`) || !hasWords(text, 1)) return [];
    if (latestOn(db, 'item', key, 'verdict', 'like', 'unlike') || isTrusted(r.author)) return [];
    return [{ id: r.source_id, author: r.author, posted: (isoDate(r.posted_at) ?? '').slice(0, 10), text }];
  });
}

const vectorOf = (blob: Uint8Array) => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));

/** Old X saves with up to 3 close saves posted at least 90 days later; judged again only when those newer saves change. */
export function staleCandidates(db: DatabaseSync, method: string): Candidate[] {
  const { suggested, checked } = seen(db, 'stale');
  const rows = (db.prepare(`SELECT i.source_id, i.author, i.text, i.article_text, i.posted_at, v.vector FROM items i
    JOIN item_vectors v ON v.item_id = i.id WHERE i.source = 'x'`).all() as Array<Row & { vector: Uint8Array }>)
    .map((r) => ({ post: { id: r.source_id, author: r.author, posted: (isoDate(r.posted_at) ?? '').slice(0, 10), text: postText(r.text, r.article_text) }, t: Date.parse(isoDate(r.posted_at) ?? ''), v: vectorOf(r.vector) }))
    .filter((r) => !Number.isNaN(r.t) && hasWords(r.post.text, 40));
  const gap = STALE_GAP_DAYS * 864e5;
  return rows.flatMap((old) => {
    if (suggested.has(`x:${old.post.id}`)) return [];
    const newer = rows.filter((n) => n.t - old.t >= gap)
      .map((n) => { let s = 0; for (let k = 0; k < old.v.length; k++) s += old.v[k] * n.v[k]; return { n, s }; })
      .filter((x) => x.s >= STALE_SIMILARITY).sort((a, b) => b.s - a.s).slice(0, 3).map((x) => x.n.post);
    if (newer.length === 0 || checked.has(`x:${old.post.id}|${method}|${basisOf(newer)}`)) return [];
    return [{ ...old.post, newer }];
  });
}

const basisOf = (newer: Post[]) => newer.map((n) => n.id).join(',');

export function formatBatch(kind: SuggestionKind, batch: Array<Post | Candidate>): string {
  return batch.map((x) => kind === 'slop'
    ? `id=${x.id} (${x.posted}, @${x.author}): ${x.text}`
    : `OLD id=${x.id} (${x.posted}, @${x.author}): ${x.text}\n` + (x as Candidate).newer.map((n) => `  NEWER id=${n.id} (${n.posted}, @${n.author}): ${n.text.slice(0, 280)}`).join('\n')).join('\n\n');
}

/** Keeps only flags about posts in the batch; a stale flag must name one of the newer posts that post was shown with. */
export function validFlags(kind: SuggestionKind, batch: Array<Post | Candidate>, flags: RawFlag[]): RawFlag[] {
  const byId = new Map(batch.map((x) => [x.id, x]));
  const out = new Map<string, RawFlag>();
  for (const f of flags) {
    const item = byId.get(String(f.id));
    const reason = typeof f.reason === 'string' ? f.reason.trim().slice(0, 200) : '';
    if (!item || !reason || out.has(item.id)) continue;
    if (kind === 'stale' && !(item as Candidate).newer.some((n) => n.id === String(f.replacedBy))) continue;
    out.set(item.id, kind === 'stale' ? { id: item.id, reason, replacedBy: String(f.replacedBy) } : { id: item.id, reason });
  }
  return [...out.values()];
}

export interface RunResult { judged: number; flagged: number; failedBatches: number; firstError?: string }

/** Judges the candidates in batches, a few at a time, and records each batch as soon as it returns. */
export async function runSuggestions(db: DatabaseSync, kind: SuggestionKind, judge: Judge, opts: { method: string; limit?: number; parallel?: number; now?: () => Date; progress?: (done: number, total: number) => void }): Promise<RunResult> {
  const all = kind === 'slop' ? slopCandidates(db, opts.method) : staleCandidates(db, opts.method);
  const items = all.slice(0, opts.limit ?? all.length);
  const batches: Array<Array<Post | Candidate>> = [];
  for (let i = 0; i < items.length; i += BATCH[kind]) batches.push(items.slice(i, i + BATCH[kind]));
  const now = opts.now ?? (() => new Date());
  const result: RunResult = { judged: 0, flagged: 0, failedBatches: 0 };
  const insert = db.prepare(`INSERT OR IGNORE INTO suggestions (target_key, kind, reason, replaced_by, method, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
  const check = db.prepare(`INSERT OR IGNORE INTO suggestion_checks (target_key, kind, method, basis, checked_at) VALUES (?, ?, ?, ?, ?)`);
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      let flags: RawFlag[];
      try {
        flags = validFlags(kind, batch, await judge(kind, formatBatch(kind, batch)));
      } catch (error) {
        result.failedBatches += 1;
        result.firstError ??= (error as Error).message;
        continue;
      }
      const at = now().toISOString();
      db.exec('BEGIN');
      try {
        for (const f of flags) insert.run(`x:${f.id}`, kind, f.reason, f.replacedBy ? `x:${f.replacedBy}` : null, opts.method, at);
        for (const x of batch) check.run(`x:${x.id}`, kind, opts.method, kind === 'stale' ? basisOf((x as Candidate).newer) : '', at);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      result.judged += batch.length;
      result.flagged += flags.length;
      opts.progress?.(result.judged, items.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.parallel ?? 4, batches.length) }, worker));
  return result;
}

const LABEL: Record<SuggestionKind, { on: string; off: string }> = { stale: { on: 'stale', off: 'not-stale' }, slop: { on: 'slop', off: 'not-slop' } };

/** Mack's answer to a suggestion. It becomes his judgement; the suggestion keeps its row, so it is never made again. */
export function decideSuggestion(db: DatabaseSync, key: string, kind: SuggestionKind, decision: 'confirm' | 'reject', now = new Date()): { status: 'confirmed' | 'rejected' } {
  const row = db.prepare('SELECT method FROM suggestions WHERE target_key = ? AND kind = ?').get(key, kind) as { method: string } | undefined;
  if (!row) throw new Error(`no ${kind} suggestion for ${key}`);
  const status = decision === 'confirm' ? 'confirmed' : 'rejected';
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO judgements (target_kind, target_key, kind, value, note, source, created_at) VALUES ('item', ?, 'label', ?, ?, 'mack', ?)`)
      .run(key, decision === 'confirm' ? LABEL[kind].on : LABEL[kind].off, `suggested by ${row.method}`, now.toISOString());
    db.prepare('UPDATE suggestions SET status = ?, decided_at = ? WHERE target_key = ? AND kind = ?').run(status, now.toISOString(), key, kind);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { status };
}

/** An X article's post text is only its link, so an article shows its own text, title first. */
const readable = (text: string, article: string, max: number) => ((article || '').trim() || text).replace(/\s+/g, ' ').trim().slice(0, max);

export interface SuggestionCard {
  key: string;
  kind: SuggestionKind;
  status: 'open' | 'confirmed' | 'rejected';
  reason: string;
  author: string | null;
  text: string;
  link: string;
  date: string | null;
  media: ReturnType<typeof cardMedia>;
  replacedBy: { author: string | null; text: string; link: string; date: string | null } | null;
  /** Where the next page starts. A cursor, not an offset: answering a card must not shift the pages after it. */
  cursor: string;
}

export interface SuggestionQuery { status: 'open' | 'answered'; kind?: SuggestionKind; after?: string; limit: number }

/** Stale before slop, then the oldest save first. Answered shows what Mack decided, so he can change it. */
export function listSuggestions(db: DatabaseSync, media: Map<string, string[]>, q: SuggestionQuery): { counts: { stale: number; slop: number; answered: number }; total: number; cards: SuggestionCard[] } {
  const rows = db.prepare(`SELECT s.target_key, s.kind, s.status, s.reason, s.replaced_by, i.author, i.text, i.article_text, i.posted_at
    FROM suggestions s JOIN items i ON i.source = 'x' AND 'x:' || i.source_id = s.target_key`).all() as Array<{
    target_key: string; kind: SuggestionKind; status: SuggestionCard['status']; reason: string; replaced_by: string | null; author: string | null; text: string; article_text: string; posted_at: string | null;
  }>;
  const open = rows.filter((r) => r.status === 'open');
  const counts = { stale: open.filter((r) => r.kind === 'stale').length, slop: open.filter((r) => r.kind === 'slop').length, answered: rows.length - open.length };
  const other = db.prepare(`SELECT author, text, article_text, posted_at FROM items WHERE source = 'x' AND source_id = ?`);
  const shown = rows.filter((r) => (q.status === 'open') === (r.status === 'open') && (!q.kind || r.kind === q.kind))
    .map((r) => ({ r, date: isoDate(r.posted_at), cursor: `${r.kind === 'slop' ? 1 : 0}|${isoDate(r.posted_at) ?? '9'}|${r.target_key}` }))
    .sort((a, b) => a.cursor.localeCompare(b.cursor));
  const page = shown.filter((x) => !q.after || x.cursor > q.after).slice(0, q.limit);
  const cards = page.map(({ r, date, cursor }): SuggestionCard => {
    const id = r.target_key.slice(2);
    const n = r.replaced_by ? other.get(r.replaced_by.slice(2)) as { author: string | null; text: string; article_text: string; posted_at: string | null } | undefined : undefined;
    return {
      key: r.target_key,
      kind: r.kind,
      status: r.status,
      reason: r.reason,
      author: r.author,
      text: readable(r.text, r.article_text, 400),
      link: `https://x.com/i/status/${id}`,
      date,
      media: cardMedia(media.get(id) ?? []),
      replacedBy: n && r.replaced_by ? { author: n.author, text: readable(n.text, n.article_text, 200), link: `https://x.com/i/status/${r.replaced_by.slice(2)}`, date: isoDate(n.posted_at) } : null,
      cursor,
    };
  });
  return { counts, total: shown.length, cards };
}
