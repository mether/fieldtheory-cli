import type { Snapshot } from './digest.js';

// The agent writes prose and ids only. Every count, date, link and reading time on the page comes
// from the snapshot, so a wrong number in the words cannot reach the page. Unknown ids are refused.

export interface Words {
  week: string;
  headline: string;
  lede: string;
  apply: Array<{ title: string; body: string; source: string; posts: string[] }>;
  threads: Array<{
    title: string;
    summary: string;
    groups: Array<{ id: string; name: string }>;
    saves: string[];
    picks: Array<{ id: string; note: string }>;
  }>;
  try: Array<{ id: string; what: string; why: string }>;
  slop: Array<{ id: string; why: string }>;
  people: Array<{ handle: string; note: string }>;
}

export const LIMITS = { threads: 5, picks: 3, apply: 5, try: 6, slop: 5 } as const;

type Raw = Record<string, unknown>;

function text(v: unknown, at: string, max: number): string {
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`${at}: expected text`);
  if (v.length > max) throw new Error(`${at}: longer than ${max} characters`);
  return v.trim();
}

function list(v: unknown, at: string, max: number): Raw[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${at}: expected a list`);
  if (v.length > max) throw new Error(`${at}: more than ${max} entries`);
  return v.map((x, i) => {
    if (typeof x !== 'object' || x === null || Array.isArray(x)) throw new Error(`${at}[${i}]: expected an object`);
    return x as Raw;
  });
}

function ids(v: unknown, at: string, known: Set<string>): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${at}: expected a list of save ids`);
  return v.map((x, i) => {
    const id = String(x);
    if (!known.has(id)) throw new Error(`${at}[${i}]: ${id} is not a save in this week's snapshot`);
    return id;
  });
}

/** Checks the agent's words against the snapshot they were written for. */
export function parseWords(input: unknown, snap: Snapshot): Words {
  if (typeof input !== 'object' || input === null) throw new Error('words: expected a JSON object');
  const w = input as Raw;
  if (w.week !== snap.week.monday) throw new Error(`week: the words are for ${String(w.week)}, the snapshot is for ${snap.week.monday}`);
  const saves = new Set(snap.saves.map((s) => s.id));
  const groups = new Set(snap.groups.map((g) => g.id));
  const handles = new Set(snap.people.map((p) => p.handle));
  const used = new Set<string>();

  const threads = list(w.threads, 'threads', LIMITS.threads).map((t, i) => {
    const at = `threads[${i}]`;
    const tg = list(t.groups, `${at}.groups`, 40).map((g, j) => {
      const id = text(g.id, `${at}.groups[${j}].id`, 10);
      if (!groups.has(id)) throw new Error(`${at}.groups[${j}]: ${id} is not a group in the snapshot`);
      if (used.has(id)) throw new Error(`${at}.groups[${j}]: ${id} is already in another thread`);
      used.add(id);
      return { id, name: text(g.name, `${at}.groups[${j}].name`, 60) };
    });
    const extra = ids(t.saves, `${at}.saves`, saves);
    if (tg.length === 0 && extra.length === 0) throw new Error(`${at}: a thread needs at least one group or save`);
    return {
      title: text(t.title, `${at}.title`, 90),
      summary: text(t.summary, `${at}.summary`, 600),
      groups: tg,
      saves: extra,
      picks: list(t.picks, `${at}.picks`, LIMITS.picks).map((p, j) => ({ id: ids([p.id], `${at}.picks[${j}].id`, saves)[0], note: text(p.note, `${at}.picks[${j}].note`, 160) })),
    };
  });

  return {
    week: snap.week.monday,
    headline: text(w.headline, 'headline', 140),
    lede: text(w.lede, 'lede', 420),
    apply: list(w.apply, 'apply', LIMITS.apply).map((a, i) => ({
      title: text(a.title, `apply[${i}].title`, 100),
      body: text(a.body, `apply[${i}].body`, 400),
      source: text(a.source, `apply[${i}].source`, 80),
      posts: ids(a.posts, `apply[${i}].posts`, saves),
    })),
    threads,
    try: list(w.try, 'try', LIMITS.try).map((t, i) => ({ id: ids([t.id], `try[${i}].id`, saves)[0], what: text(t.what, `try[${i}].what`, 80), why: text(t.why, `try[${i}].why`, 240) })),
    slop: list(w.slop, 'slop', LIMITS.slop).map((s, i) => ({ id: ids([s.id], `slop[${i}].id`, saves)[0], why: text(s.why, `slop[${i}].why`, 240) })),
    people: list(w.people, 'people', 20).map((p, i) => {
      const handle = text(p.handle, `people[${i}].handle`, 15);
      if (!handles.has(handle)) throw new Error(`people[${i}]: @${handle} is not among this week's people`);
      return { handle, note: text(p.note, `people[${i}].note`, 140) };
    }),
  };
}
