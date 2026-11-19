import type { OlderMatch, SnapSave, Snapshot } from './digest.js';
import type { Words } from './digest-words.js';

// Everything countable on the page is computed here from the snapshot.

/** Reading speed for the article minutes the page shows as estimates. */
export const WORDS_PER_MINUTE = 230;

export interface ThreadView {
  n: number;
  title: string;
  summary: string;
  saves: SnapSave[];
  groups: Array<{ name: string; saves: SnapSave[] }>;
  loose: SnapSave[];
  picks: Array<{ save: SnapSave; note: string }>;
  /** The 2 older saves nearest to the thread's groups. */
  older: OlderMatch[];
}

export interface DigestView {
  snap: Snapshot;
  words: Words;
  threads: ThreadView[];
  other: SnapSave[];
  days: Array<{ day: string; label: string; counts: number[] }>;
  authors: Array<{ handle: string; saves: number; before: number; note: string | null }>;
  articles: Array<{ save: SnapSave; title: string; minutes: number; thread: number | null }>;
  apply: Array<{ title: string; body: string; source: string; posts: SnapSave[] }>;
  tries: Array<{ save: SnapSave; what: string; why: string; url: string }>;
  slop: Array<{ save: SnapSave; why: string }>;
  stats: { saves: number; inThreads: number; articles: number; readMinutes: number; newPeople: number; notes: number };
}

const minutes = (words: number) => Math.max(1, Math.ceil(words / WORDS_PER_MINUTE));

export function digestView(snap: Snapshot, words: Words): DigestView {
  const byId = new Map(snap.saves.map((s) => [s.id, s]));
  const groupById = new Map(snap.groups.map((g) => [g.id, g]));
  const threadOf = new Map<string, number>();

  const threads = words.threads.map((t, i): ThreadView => {
    const groups = t.groups.map((g) => ({ name: g.name, saves: groupById.get(g.id)!.saves.map((id) => byId.get(id)!) }));
    const inGroups = new Set(groups.flatMap((g) => g.saves.map((s) => s.id)));
    const loose = t.saves.filter((id) => !inGroups.has(id) && !threadOf.has(id)).map((id) => byId.get(id)!);
    const saves = [...groups.flatMap((g) => g.saves), ...loose].filter((s) => !threadOf.has(s.id));
    for (const s of saves) threadOf.set(s.id, i);
    const ranked = t.groups.flatMap((g) => groupById.get(g.id)!.older).sort((a, b) => b.similarity - a.similarity);
    const older = ranked.filter((o, k) => ranked.findIndex((x) => x.id === o.id) === k).slice(0, 2);
    return {
      n: i + 1,
      title: t.title,
      summary: t.summary,
      saves,
      groups,
      loose,
      picks: t.picks.map((p) => ({ save: byId.get(p.id)!, note: p.note })),
      older,
    };
  });
  const other = snap.saves.filter((s) => !threadOf.has(s.id));

  const start = new Date(snap.week.start);
  const days = Array.from({ length: 7 }, (_, d) => {
    const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + d);
    const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const counts = [...threads.map(() => 0), 0];
    for (const s of snap.saves) if (s.day === day) counts[threadOf.get(s.id) ?? threads.length] += 1;
    return { day, label: date.toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric' }), counts };
  });

  const notes = new Map(words.people.map((p) => [p.handle, p.note]));
  const articles = snap.saves.filter((s) => s.article).map((s) => ({ save: s, title: s.article!.title, minutes: minutes(s.article!.words), thread: threadOf.has(s.id) ? threadOf.get(s.id)! + 1 : null }))
    .sort((a, b) => (a.thread ?? 99) - (b.thread ?? 99) || b.minutes - a.minutes);

  return {
    snap,
    words,
    threads,
    other,
    days,
    authors: snap.people.slice(0, 10).map((p) => ({ handle: p.handle, saves: p.saves, before: p.before, note: notes.get(p.handle) ?? null })),
    articles,
    apply: words.apply.map((a) => ({ ...a, posts: a.posts.map((id) => byId.get(id)!) })),
    tries: words.try.map((t) => {
      const save = byId.get(t.id)!;
      return { save, what: t.what, why: t.why, url: save.links[0] ?? save.link };
    }),
    slop: words.slop.map((s) => ({ save: byId.get(s.id)!, why: s.why })),
    stats: {
      saves: snap.saves.length,
      inThreads: snap.saves.length - other.length,
      articles: articles.length,
      readMinutes: articles.reduce((n, a) => n + a.minutes, 0),
      newPeople: snap.people.filter((p) => p.before === 0).length,
      notes: snap.notes,
    },
  };
}
