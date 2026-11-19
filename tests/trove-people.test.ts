import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openTroveDb } from '../src/trove/db.js';
import { ensurePerson, rankPeople, recentPostsReader, type RunXs } from '../src/trove/people.js';
import { mediaIndex, setMark } from '../src/trove/review.js';

function setup(): { db: DatabaseSync; dir: string; media: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-people-'));
  const db = openTroveDb(path.join(dir, 'trove.db'));
  const media = path.join(dir, 'media');
  fs.mkdirSync(media);
  return { db, dir, media };
}

function add(db: DatabaseSync, source: 'x' | 'notes', id: string, author: string, posted: string): void {
  db.prepare('INSERT INTO items (source, source_id, author, text, posted_at, imported_at) VALUES (?, ?, ?, ?, ?, \'now\')').run(source, id, author, `save ${id}`, posted);
}

test('people: X authors with 3+ saves, ranked by likes then saves, notes left out', () => {
  const { db, media } = setup();
  for (const id of ['1', '2', '3', '4']) add(db, 'x', id, 'many', `2026-0${id}-01T00:00:00Z`);
  for (const id of ['5', '6', '7']) add(db, 'x', id, 'liked', `2026-0${id}-01T00:00:00Z`);
  for (const id of ['8', '9']) add(db, 'x', id, 'few', '2026-01-01T00:00:00Z');
  for (const id of ['n1', 'n2', 'n3']) add(db, 'notes', id, 'Work', '2026-01-01T00:00:00Z');
  fs.writeFileSync(path.join(media, '3-1.jpg'), 'x');
  setMark(db, { kind: 'item', key: 'x:5' }, 'like', true);
  const people = rankPeople(db, mediaIndex(media));
  assert.deepEqual(people.map((p) => [p.handle, p.saves, p.liked]), [['liked', 3, 1], ['many', 4, 0]]);
  assert.equal(people[1].lastSaved, '2026-04-01T00:00:00.000Z');
  assert.deepEqual(people[1].media, [{ file: '3-1.jpg', video: false }]);
});

test('people: trusted marks need a saved X author and show on the ranking', () => {
  const { db, media } = setup();
  for (const id of ['1', '2', '3']) add(db, 'x', id, 'Maker', '2026-01-01T00:00:00Z');
  add(db, 'notes', 'n1', 'Work', '2026-01-01T00:00:00Z');
  assert.throws(() => ensurePerson(db, 'stranger'), /no saves/);
  assert.throws(() => ensurePerson(db, 'Work'), /no saves/);
  assert.throws(() => ensurePerson(db, '../etc'), /not an X handle/);
  const key = ensurePerson(db, 'maker');
  assert.equal(key, 'x.com/maker');
  setMark(db, { kind: 'resource', key }, 'trusted', true);
  assert.equal(rankPeople(db, mediaIndex(media))[0].trusted, true);
});

test('recent posts: cached for a day, capped per run, handles checked', async () => {
  const { dir } = setup();
  const calls: string[][] = [];
  const run: RunXs = async (args) => {
    calls.push(args);
    return JSON.stringify({ posts: [{ url: 'https://x.com/a/status/1', date: '2026-11-01', likes: 5, text: 'hi\n there' }] });
  };
  const read = recentPostsReader(path.join(dir, 'people'), run, 2);
  const now = Date.parse('2026-11-19T00:00:00Z');
  const first = await read('Alice', now);
  assert.equal(first.cached, false);
  assert.deepEqual(first.posts, [{ url: 'https://x.com/a/status/1', date: '2026-11-01', likes: 5, text: 'hi there' }]);
  assert.equal((await read('alice', now + 1000)).cached, true);
  assert.equal(calls.length, 1);
  assert.equal(fs.statSync(path.join(dir, 'people', 'alice.json')).mode & 0o777, 0o600);
  assert.equal((await read('alice', now + 25 * 3600_000)).cached, false);
  await assert.rejects(read('bob', now), /already read 2 timelines/);
  await assert.rejects(read('a;rm', now), /not an X handle/);
  assert.equal(calls.length, 2);
});
