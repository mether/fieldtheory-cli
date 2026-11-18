import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openTroveDb } from '../src/trove/db.js';
import { likedItemIds, resolveTarget, setLike } from '../src/trove/likes.js';
import { searchItems } from '../src/trove/search.js';

function tempDb(): DatabaseSync {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-likes-'));
  return openTroveDb(path.join(dir, 'trove.db'));
}

function add(db: DatabaseSync, source: string, sourceId: string, text: string): number {
  return (db.prepare("INSERT INTO items (source, source_id, author, text, imported_at) VALUES (?, ?, 'maker', ?, 'now') RETURNING id")
    .get(source, sourceId, text) as { id: number }).id;
}

function addSystem(db: DatabaseSync, key: string, url: string, component?: { name: string; itemUrl: string }): void {
  const id = (db.prepare("INSERT INTO resources (key, kind, url, name, created_at) VALUES (?, 'design_system', ?, ?, 'now') RETURNING id")
    .get(key, url, key) as { id: number }).id;
  if (component) {
    db.prepare("INSERT INTO components (resource_id, name, type, item_url, fetched_at) VALUES (?, ?, 'registry:block', ?, 'now')")
      .run(id, component.name, component.itemUrl);
  }
}

test('likes: an X post is liked by its URL once, and an unlike takes it back', () => {
  const db = tempDb();
  const id = add(db, 'x', '123', 'a settings page');
  assert.equal(setLike(db, 'https://x.com/maker/status/123?s=20', 'like').outcome, 'liked');
  assert.equal(setLike(db, 'https://twitter.com/i/status/123', 'like').outcome, 'already');
  assert.deepEqual([...likedItemIds(db)], [id]);
  assert.equal(setLike(db, 'https://x.com/maker/status/123', 'unlike').outcome, 'unliked');
  assert.deepEqual([...likedItemIds(db)], []);
  const count = db.prepare("SELECT count(*) AS n FROM judgements WHERE kind = 'verdict'").get() as { n: number };
  assert.equal(count.n, 2);
});

test('likes: a URL Trove does not hold is refused, not stored', () => {
  const db = tempDb();
  assert.equal(setLike(db, 'https://x.com/maker/status/999', 'like').outcome, 'not-in-trove');
  assert.equal(setLike(db, 'https://mobbin.com/screens/abc', 'like').outcome, 'not-in-trove');
  assert.equal((db.prepare('SELECT count(*) AS n FROM judgements').get() as { n: number }).n, 0);
});

test('likes: a registry item URL names its component; a page URL names its design system', () => {
  const db = tempDb();
  addSystem(db, 'reui.io', 'https://reui.io', { name: 'sheet-18', itemUrl: 'https://reui.io/r/sheet-18.json' });
  addSystem(db, 'example.com/ui', 'https://example.com/ui');
  assert.deepEqual(resolveTarget(db, 'https://reui.io/r/sheet-18.json')?.key, 'reui.io/sheet-18');
  assert.deepEqual(resolveTarget(db, 'https://www.reui.io/blocks/settings')?.key, 'reui.io');
  assert.deepEqual(resolveTarget(db, 'https://example.com/ui/button')?.key, 'example.com/ui');
  assert.equal(resolveTarget(db, 'https://example.com/uikit'), null);
});

test('likes: a note is liked by its trove:// link', () => {
  const db = tempDb();
  const id = add(db, 'apple-notes', 'ABC-1', 'RBAC ideas\nroles and scopes');
  assert.equal(setLike(db, 'trove://apple-notes/ABC-1', 'like').outcome, 'liked');
  assert.deepEqual([...likedItemIds(db)], [id]);
});

test('search: a liked save ranks above an equal match, and a liked non-match stays out', () => {
  const db = tempDb();
  add(db, 'x', '1', 'permission builder with role rows');
  const second = add(db, 'x', '2', 'permission builder with role rows');
  add(db, 'x', '3', 'a pizza recipe');
  setLike(db, 'https://x.com/maker/status/2', 'like');
  setLike(db, 'https://x.com/maker/status/3', 'like');
  const hits = searchItems(db, 'permission builder', null);
  assert.equal(hits[0].id, second);
  assert.equal(hits[0].liked, true);
  assert.deepEqual(hits.map((h) => h.sourceId).sort(), ['1', '2']);
});

test('misses: each logged miss is one JSON line, appended', async () => {
  const { logMiss } = await import('../src/trove/misses.js');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trove-miss-')), 'misses.jsonl');
  logMiss('pixel loading icons', 'https://x.com/i/status/1', null, file);
  logMiss('braille spinner', null, 'answer only in the video', file);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.query, l.found, l.note]), [['pixel loading icons', 'https://x.com/i/status/1', null], ['braille spinner', null, 'answer only in the video']]);
});
