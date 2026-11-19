import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openTroveDb } from '../src/trove/db.js';
import { areasFor, localWeek, weekDigest, type Labels } from '../src/trove/digest.js';
import { digestPage } from '../src/trove/digest-page.js';
import { ensurePerson } from '../src/trove/people.js';
import { setMark } from '../src/trove/review.js';

process.env.TZ = 'Australia/Sydney';

function setup(): DatabaseSync {
  return openTroveDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trove-digest-')), 'trove.db'));
}

function save(db: DatabaseSync, id: string, author: string, firstSeen: string | null, vector?: number[]): void {
  const r = db.prepare("INSERT INTO items (source, source_id, author, text, posted_at, first_seen_at, imported_at) VALUES ('x', ?, ?, ?, 'Mon Nov 16 08:00:00 +0000 2026', ?, 'now')")
    .run(id, author, `post <b>${id}</b>`, firstSeen);
  if (vector) {
    db.prepare("INSERT INTO item_vectors (item_id, model, text_hash, vector) VALUES (?, 'test', 'h', ?)")
      .run(Number(r.lastInsertRowid), new Uint8Array(Float32Array.from(vector).buffer));
  }
}

const note = (db: DatabaseSync, id: string, created: string) =>
  db.prepare("INSERT INTO items (source, source_id, author, text, posted_at, imported_at) VALUES ('apple-notes', ?, 'Work', 'secret', ?, 'now')").run(id, created);

test('weeks run Monday to Monday in local time', () => {
  // Sunday 22 Nov 2026, 23:30 in Sydney is still the week that started Monday 16 Nov there.
  const w = localWeek(new Date('2026-11-22T12:30:00Z'));
  assert.equal(w.start.toISOString(), '2026-11-15T13:00:00.000Z');
  assert.equal(w.end.toISOString(), '2026-11-22T13:00:00.000Z');
  assert.equal(localWeek(new Date('2026-11-22T13:30:00Z')).start.toISOString(), '2026-11-22T13:00:00.000Z');
  assert.equal(localWeek(new Date('2026-11-22T12:30:00Z'), 1).start.toISOString(), '2026-11-08T13:00:00.000Z');
});

test('digest: counts the week by first-seen date, with coverage, notes, people and liked saves', () => {
  const db = setup();
  const week = localWeek(new Date('2026-11-19T00:00:00Z'));
  save(db, '1', 'maker', '2026-11-17T05:00:00Z');
  save(db, '2', 'maker', '2026-11-18T05:00:00Z');
  save(db, '3', 'other', '2026-11-23T00:00:00Z');
  save(db, '4', 'old', null);
  note(db, 'n1', '2026-11-18T01:00:00Z');
  note(db, 'n2', '2026-10-01T01:00:00Z');
  setMark(db, { kind: 'item', key: 'x:1' }, 'like', true, new Date('2026-11-18T00:00:00Z'));
  setMark(db, { kind: 'item', key: 'x:4' }, 'like', true, new Date('2026-11-01T00:00:00Z'));
  setMark(db, { kind: 'resource', key: ensurePerson(db, 'maker') }, 'trusted', true, new Date('2026-11-18T00:00:00Z'));
  const d = weekDigest(db, week, new Map(), new Map([['1', ['1-1.jpg']]]));
  assert.equal(d.coverage, 'partial');
  assert.equal(d.saves, 2);
  assert.equal(d.notes, 1);
  assert.deepEqual(d.people, [{ handle: 'maker', saves: 2, trusted: true }]);
  assert.deepEqual(d.liked.map((p) => p.id), ['1']);
  assert.deepEqual(d.trustedThisWeek, ['maker']);
  assert.deepEqual(d.picks.map((p) => p.id), ['1']);
  assert.equal(weekDigest(db, localWeek(new Date('2026-11-12T00:00:00Z')), new Map(), new Map()).coverage, 'none');
  assert.equal(weekDigest(db, localWeek(new Date('2026-11-26T00:00:00Z')), new Map(), new Map()).coverage, 'full');
});

test('areas: ft label first, else the most common area of the nearest labelled saves', () => {
  const db = setup();
  save(db, 'a1', 'x', null, [1, 0]);
  save(db, 'a2', 'x', null, [0.9, 0.1]);
  save(db, 'b1', 'x', null, [0, 1]);
  save(db, 'new', 'x', '2026-11-18T00:00:00Z', [0.95, 0.05]);
  save(db, 'own', 'x', '2026-11-18T00:00:00Z', [0, 1]);
  const labels: Labels = new Map([
    ['a1', { domain: 'design', category: null }], ['a2', { domain: 'design', category: null }],
    ['b1', { domain: 'ai', category: null }], ['own', { domain: 'finance', category: null }], ['new', { domain: 'unknown', category: null }],
  ]);
  const areas = areasFor(db, ['new', 'own'], labels, 3);
  assert.deepEqual(areas.get('new'), { area: 'design', estimated: true });
  assert.deepEqual(areas.get('own'), { area: 'finance', estimated: false });
});

test('page: escapes save text, keeps note text out, and shows the partial-week note', () => {
  const db = setup();
  save(db, '1', 'maker', '2026-11-18T05:00:00Z');
  note(db, 'n1', '2026-11-18T01:00:00Z');
  const html = digestPage(weekDigest(db, localWeek(new Date('2026-11-19T00:00:00Z')), new Map(), new Map([['1', ['1-1.jpg']]])), '/media');
  assert.ok(html.includes('post &lt;b&gt;1&lt;/b&gt;'));
  assert.ok(!html.includes('<b>1</b>'));
  assert.ok(!html.includes('secret'));
  assert.ok(html.includes('This week is partial'));
  assert.ok(html.includes('file:///media/1-1.jpg'));
});
