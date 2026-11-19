import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openTroveDb } from '../src/trove/db.js';
import { buildSnapshot, clusterIds, localWeek, type Snapshot } from '../src/trove/digest.js';
import { digestPage } from '../src/trove/digest-page.js';
import { digestView } from '../src/trove/digest-view.js';
import { parseWords } from '../src/trove/digest-words.js';
import { setMark } from '../src/trove/review.js';

process.env.TZ = 'Australia/Sydney';

const WEEK = localWeek(new Date('2026-11-19T00:00:00Z'));

function setup(): DatabaseSync {
  return openTroveDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trove-digest-')), 'trove.db'));
}

function save(db: DatabaseSync, id: string, author: string, firstSeen: string | null, vector: number[], text = `post <b>${id}</b>`, article = ''): void {
  const r = db.prepare("INSERT INTO items (source, source_id, author, text, article_text, posted_at, first_seen_at, imported_at) VALUES ('x', ?, ?, ?, ?, 'Mon Nov 16 08:00:00 +0000 2026', ?, 'now')")
    .run(id, author, text, article, firstSeen);
  db.prepare("INSERT INTO item_vectors (item_id, model, text_hash, vector) VALUES (?, 'test', 'h', ?)")
    .run(Number(r.lastInsertRowid), new Uint8Array(Float32Array.from(vector).buffer));
}

const note = (db: DatabaseSync, id: string, created: string) =>
  db.prepare("INSERT INTO items (source, source_id, author, text, posted_at, imported_at) VALUES ('apple-notes', ?, 'Work', 'secret note text', ?, 'now')").run(id, created);

function week(): { db: DatabaseSync; snap: Snapshot } {
  const db = setup();
  save(db, 'old1', 'maker', null, [1, 0, 0]);
  // 01:00 on 18 Nov in Sydney is still 17 Nov in UTC.
  save(db, 'a1', 'maker', '2026-11-17T14:00:00Z', [1, 0, 0]);
  save(db, 'a2', 'maker', '2026-11-18T05:00:00Z', [0.95, 0.05, 0]);
  save(db, 'b1', 'other', '2026-11-18T06:00:00Z', [0, 1, 0], 'long read', 'The title line\n' + 'word '.repeat(460));
  save(db, 'b2', 'third', '2026-11-18T07:00:00Z', [0, 0.97, 0.03]);
  save(db, 'c1', 'loner', '2026-11-18T08:00:00Z', [0, 0, 1]);
  save(db, 'late', 'maker', '2026-11-23T00:00:00Z', [1, 0, 0]);
  note(db, 'n1', '2026-11-18T01:00:00Z');
  note(db, 'n2', '2026-10-01T01:00:00Z');
  setMark(db, { kind: 'item', key: 'x:a1' }, 'like', true);
  const media = new Map([['a1', ['a1-1.jpg', 'a1-2.mp4']]]);
  const meta = new Map([['b1', { likes: 9, links: ['https://x.com/i/1', 'https://tool.dev'] }]]);
  return { db, snap: buildSnapshot(db, WEEK, media, meta, new Date('2026-11-19T00:00:00Z')) };
}

const words = (over: Record<string, unknown> = {}) => ({
  week: '2026-11-16',
  headline: 'Head <script>',
  lede: 'Lede',
  apply: [{ title: 'Do it', body: 'Body', source: 'repo', posts: ['a1'] }],
  threads: [{ title: 'T1', summary: 'S1', groups: [{ id: 'g1', name: 'Group one' }], saves: [], picks: [{ id: 'a1', note: 'n' }] }],
  try: [{ id: 'b1', what: 'Tool', why: 'why' }],
  slop: [],
  people: [],
  ...over,
});

test('weeks run Monday to Monday in local time', () => {
  const w = localWeek(new Date('2026-11-22T12:30:00Z'));
  assert.equal(w.start.toISOString(), '2026-11-15T13:00:00.000Z');
  assert.equal(w.end.toISOString(), '2026-11-22T13:00:00.000Z');
  assert.equal(localWeek(new Date('2026-11-22T13:30:00Z')).start.toISOString(), '2026-11-22T13:00:00.000Z');
  assert.equal(localWeek(new Date('2026-11-22T12:30:00Z'), 1).start.toISOString(), '2026-11-08T13:00:00.000Z');
});

test('clusters: average link joins only what is alike enough', () => {
  const v = (x: number[]) => Float32Array.from(x);
  const groups = clusterIds(new Map([['a', v([1, 0])], ['b', v([0.9, 0.1])], ['c', v([0, 1])]]), 0.5);
  assert.deepEqual(groups, [['a', 'b'], ['c']]);
});

test('snapshot: the week by first-seen date, groups with older matches, people, notes as a count only', () => {
  const { snap } = week();
  assert.equal(snap.coverage, 'partial');
  assert.equal(snap.week.monday, '2026-11-16');
  assert.deepEqual(snap.saves.map((s) => s.id).sort(), ['a1', 'a2', 'b1', 'b2', 'c1']);
  assert.equal(snap.saves.find((s) => s.id === 'a1')!.day, '2026-11-18');
  assert.equal(snap.saves.find((s) => s.id === 'a1')!.image, 'a1-1.jpg');
  assert.equal(snap.saves.find((s) => s.id === 'a1')!.liked, true);
  assert.deepEqual(snap.saves.find((s) => s.id === 'b1')!.links, ['https://tool.dev']);
  assert.deepEqual(snap.saves.find((s) => s.id === 'b1')!.article?.title, 'The title line');
  assert.equal(snap.saves.find((s) => s.id === 'b1')!.article?.words, 463);
  assert.ok(snap.saves.find((s) => s.id === 'b1')!.article!.opening.startsWith('The title line word'));
  assert.deepEqual(snap.groups.map((g) => g.saves.sort()), [['a1', 'a2'], ['b1', 'b2']]);
  assert.equal(snap.groups[0].older[0].id, 'old1');
  assert.deepEqual(snap.people, [{ handle: 'maker', saves: 2, before: 1, trusted: false }]);
  assert.equal(snap.notes, 1);
  assert.ok(!JSON.stringify(snap).includes('secret note text'));
});

test('words: refused when they name ids, groups or a week the snapshot does not have', () => {
  const { snap } = week();
  assert.doesNotThrow(() => parseWords(words(), snap));
  assert.throws(() => parseWords(words({ week: '2026-11-09' }), snap), /week/);
  assert.throws(() => parseWords(words({ try: [{ id: 'nope', what: 'x', why: 'y' }] }), snap), /not a save/);
  assert.throws(() => parseWords(words({ threads: [{ title: 'T', summary: 'S', groups: [{ id: 'g9', name: 'x' }], picks: [] }] }), snap), /not a group/);
  const twice = { title: 'T', summary: 'S', groups: [{ id: 'g1', name: 'x' }], picks: [] };
  assert.throws(() => parseWords(words({ threads: [twice, twice] }), snap), /already in another thread/);
  assert.throws(() => parseWords(words({ headline: '' }), snap), /headline/);
  assert.throws(() => parseWords(words({ people: [{ handle: 'loner', note: 'x' }] }), snap), /not among/);
});

test('view: counts, days and reading time come from the snapshot, not the words', () => {
  const { snap } = week();
  const v = digestView(snap, parseWords(words({ threads: [{ title: 'T1', summary: 'S1', groups: [{ id: 'g1', name: 'G' }], saves: ['c1'], picks: [] }] }), snap));
  assert.deepEqual(v.threads[0].saves.map((s) => s.id).sort(), ['a1', 'a2', 'c1']);
  assert.deepEqual(v.other.map((s) => s.id).sort(), ['b1', 'b2']);
  assert.deepEqual(v.days.map((d) => d.counts), [[0, 0], [0, 0], [3, 2], [0, 0], [0, 0], [0, 0], [0, 0]]);
  assert.equal(v.days[1].day, '2026-11-17');
  assert.deepEqual(v.articles.map((a) => [a.save.id, a.minutes]), [['b1', 3]]);
  assert.equal(v.tries[0].url, 'https://tool.dev');
  assert.deepEqual(v.stats, { saves: 5, inThreads: 3, articles: 1, readMinutes: 3, newPeople: 0, notes: 1 });
});

test('page: escapes agent words and post text, links only from the snapshot, no note text', () => {
  const { snap } = week();
  const html = digestPage(digestView(snap, parseWords(words(), snap)), '/media');
  assert.ok(html.includes('Head &lt;script&gt;'));
  assert.ok(!html.includes('Head <script>'));
  assert.ok(html.includes('post &lt;b&gt;a1&lt;/b&gt;'));
  assert.ok(html.includes('href="https://tool.dev"'));
  assert.ok(html.includes('file:///media/a1-1.jpg'));
  assert.ok(html.includes('Partial week'));
  assert.ok(!html.includes('secret note text'));
});
