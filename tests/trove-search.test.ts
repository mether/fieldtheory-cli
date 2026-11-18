import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openTroveDb } from '../src/trove/db.js';
import { fetchArticles, pendingArticles, RateLimited } from '../src/trove/articles.js';
import { embedPending, fitting, normalise, type Embed, type Post } from '../src/trove/embed.js';
import { contentWords, fuse, joinedLane, searchItems, vectorLane, wordsLane } from '../src/trove/search.js';

function tempDb(): DatabaseSync {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-search-'));
  return openTroveDb(path.join(dir, 'trove.db'));
}

function add(db: DatabaseSync, sourceId: string, text: string): number {
  const row = db.prepare("INSERT INTO items (source, source_id, text, imported_at) VALUES ('x', ?, ?, 'now') RETURNING id").get(sourceId, text) as { id: number };
  return row.id;
}

// A fake model: one dimension per word it knows, so nearness is easy to reason about.
const VOCAB = ['logo', 'animation', 'colour', 'database'];
const fakeEmbed: Embed = async (texts) => texts.map((t) => normalise(VOCAB.map((w) => (t.toLowerCase().includes(w) ? 1 : 0.01))));

test('search: the word lane matches other word forms', () => {
  const db = tempDb();
  const id = add(db, '1', 'Design tokens decide whether your system lives or dies');
  add(db, '2', 'a pizza recipe');
  assert.deepEqual(wordsLane(db, contentWords('anything about token')), [id]);
});

test('search: the joined lane finds words that a site name runs together', () => {
  const db = tempDb();
  const id = add(db, '1', 'Tired of websites trying too hard? deadsimplesites.com');
  assert.deepEqual(wordsLane(db, contentWords('dead simple sites')), []);
  assert.deepEqual(joinedLane(db, contentWords('dead simple sites')), [id]);
});

test('search: an edited save is re-indexed, so its old words stop matching', () => {
  const db = tempDb();
  const id = add(db, '1', 'old words here');
  db.prepare('UPDATE items SET text = ? WHERE id = ?').run('brand new wording', id);
  assert.deepEqual(wordsLane(db, ['old']), []);
  assert.deepEqual(wordsLane(db, ['wording']), [id]);
});

test('search: fusion ranks by weight and by rank in each lane', () => {
  assert.deepEqual(fuse([{ ids: [1, 2], weight: 1 }, { ids: [2, 3], weight: 1 }]), [2, 1, 3]);
  assert.deepEqual(fuse([{ ids: [1], weight: 1 }, { ids: [3], weight: 2 }]), [3, 1]);
});

test('embed: embeds new saves once, and again only when their text changes', async () => {
  const db = tempDb();
  const id = add(db, '1', 'logo animation');
  add(db, '2', 'colour system');
  assert.deepEqual(await embedPending(db, fakeEmbed, 'fake'), { embedded: 2, current: 0 });
  assert.deepEqual(await embedPending(db, fakeEmbed, 'fake'), { embedded: 0, current: 2 });
  db.prepare('UPDATE items SET text = ? WHERE id = ?').run('database of systems', id);
  assert.deepEqual(await embedPending(db, fakeEmbed, 'fake'), { embedded: 1, current: 1 });
  assert.deepEqual(await embedPending(db, fakeEmbed, 'other-model'), { embedded: 2, current: 0 });
});

test('search: the vector lane finds a save that shares no word with the query', async () => {
  const db = tempDb();
  const logo = add(db, '1', 'Logomark as an animation component');
  add(db, '2', 'a colour system rebuilt');
  await embedPending(db, fakeEmbed, 'fake');
  const [query] = await fakeEmbed(['logo motion']);
  assert.equal(vectorLane(db, query)[0], logo);
  assert.equal(searchItems(db, 'logo motion', query, 1)[0].id, logo);
  assert.deepEqual(searchItems(db, 'logo motion', null, 1), []);
});

test('articles: a fetched article body is searchable; posts without one are not fetched twice', async () => {
  const db = tempDb();
  add(db, '10', 'x.com/i/article/2066852067671445504');
  add(db, '11', 'x.com/i/article/999');
  add(db, '12', 'not an article');
  const read = async (id: string) => (id === '10' ? { title: 'Colour', text: 'we rebuilt lovable entire color system' } : null);
  assert.deepEqual(pendingArticles(db).sort(), ['10', '11']);
  assert.deepEqual(await fetchArticles(db, read), { fetched: 1, empty: 1, failed: 0, left: 0 });
  assert.deepEqual(pendingArticles(db), []);
  const [hit] = searchItems(db, 'lovable color', null, 1);
  assert.equal(hit?.sourceId, '10');
  assert.equal(hit?.article, 'Colour\n\nwe rebuilt lovable entire color system');
});

test('articles: a rate limit stops the run and a failed read stays pending', async () => {
  const db = tempDb();
  add(db, '20', 'x.com/i/article/1');
  add(db, '21', 'x.com/i/article/2');
  const failing = async () => { throw new Error('post deleted'); };
  assert.equal((await fetchArticles(db, failing)).failed, 2);
  assert.equal(pendingArticles(db).length, 2);
  const limited = async () => { throw new RateLimited('429'); };
  assert.equal((await fetchArticles(db, limited)).stoppedBy, '429');
});

test('embed: a text over the model limit is shortened until it fits, and the rest of its batch still embeds', async () => {
  const limit = 100; // characters stand in for tokens
  const sent: string[][] = [];
  const post: Post = async (texts) => {
    sent.push(texts);
    const long = texts.find((t) => t.length > limit);
    return long ? { error: { message: 'too large', tokens: long.length, limit } } : { vectors: texts.map(() => normalise([1, 0])) };
  };
  const vectors = await fitting(post)(['short', 'x'.repeat(250), 'also short']);
  assert.equal(vectors.length, 3);
  assert.ok(sent.flat().some((t) => t.startsWith('x') && t.length <= limit));
  await assert.rejects(fitting(async () => ({ error: { message: 'model gone' } }))(['a']), /model gone/);
});
