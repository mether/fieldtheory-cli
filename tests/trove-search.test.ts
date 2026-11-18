import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openTroveDb } from '../src/trove/db.js';
import { embedPending, normalise, type Embed } from '../src/trove/embed.js';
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
