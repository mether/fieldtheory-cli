import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openTroveDb } from '../src/trove/db.js';
import { markState, mediaIndex, reviewCards, setMark, type CardQuery } from '../src/trove/review.js';
import { startReviewServer } from '../src/trove/review-server.js';

function setup(): { db: DatabaseSync; media: string; previews: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-review-'));
  const db = openTroveDb(path.join(dir, 'trove.db'));
  const media = path.join(dir, 'media');
  const previews = path.join(dir, 'previews');
  fs.mkdirSync(media);
  fs.mkdirSync(previews);
  return { db, media, previews };
}

function addSave(db: DatabaseSync, media: string, id: string, posted: string, files: string[]): void {
  db.prepare("INSERT INTO items (source, source_id, author, text, posted_at, imported_at) VALUES ('x', ?, 'maker', ?, ?, 'now')").run(id, `save ${id}`, posted);
  for (const f of files) fs.writeFileSync(path.join(media, f), 'x');
}

/** fetch drops a custom Host header, so this sends one with node:http. */
function statusWithHost(url: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http.get(url, { headers: { host } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on('error', reject);
  });
}

const Q: CardQuery = { type: 'save', show: 'all', order: 'newest', offset: 0, limit: 50 };
const judgements = (db: DatabaseSync) => (db.prepare('SELECT count(*) AS n FROM judgements').get() as { n: number }).n;

test('marks: each family toggles on its own, the latest wins, and a repeat writes nothing', () => {
  const { db, media } = setup();
  addSave(db, media, '1', 'Fri Apr 03 01:08:12 +0000 2026', ['1-1.jpg']);
  const t = { kind: 'item' as const, key: 'x:1' };
  assert.deepEqual(setMark(db, t, 'stale', true), { like: false, stale: true, sloppy: false, trusted: false });
  assert.deepEqual(setMark(db, t, 'sloppy', true), { like: false, stale: true, sloppy: true, trusted: false });
  setMark(db, t, 'sloppy', true);
  assert.equal(judgements(db), 2);
  assert.deepEqual(setMark(db, t, 'stale', false), { like: false, stale: false, sloppy: true, trusted: false });
  assert.deepEqual(markState(db, t), { like: false, stale: false, sloppy: true, trusted: false });
  assert.throws(() => setMark(db, { kind: 'item', key: 'x:999' }, 'like', true), /not in Trove/);
});

test('cards: only saves with media, newest or oldest by the real X date, with filters and counts', () => {
  const { db, media, previews } = setup();
  addSave(db, media, '10', 'Wed Sep 30 21:30:52 +0000 2026', ['10-1.jpg', '10-2.mp4']);
  addSave(db, media, '20', 'Fri Apr 03 01:08:12 +0000 2026', ['20-1.png']);
  addSave(db, media, '30', 'Mon Jun 01 00:00:00 +0000 2026', []);
  const index = mediaIndex(media);
  const newest = reviewCards(db, Q, index, previews);
  assert.deepEqual(newest.cards.map((c) => c.target.key), ['x:10', 'x:20']);
  assert.deepEqual(newest.cards[0].media, [{ file: '10-2.mp4', video: true, poster: '10-1.jpg' }]);
  assert.deepEqual(reviewCards(db, { ...Q, order: 'oldest' }, index, previews).cards.map((c) => c.target.key), ['x:20', 'x:10']);
  setMark(db, { kind: 'item', key: 'x:20' }, 'like', true);
  const unreviewed = reviewCards(db, { ...Q, show: 'unreviewed' }, index, previews);
  assert.deepEqual(unreviewed.cards.map((c) => c.target.key), ['x:10']);
  assert.deepEqual(unreviewed.counts, { unreviewed: 1, liked: 1, stale: 0, sloppy: 0, all: 2 });
  assert.equal(reviewCards(db, { ...Q, show: 'liked' }, index, previews).cards[0].marks.like, true);
});

test('cards: a design system shows only when its preview file exists', () => {
  const { db, previews } = setup();
  for (const key of ['reui.io', 'nopic.dev']) {
    const id = (db.prepare("INSERT INTO resources (key, kind, url, name, created_at) VALUES (?, 'design_system', ?, ?, 'now') RETURNING id").get(key, `https://${key}`, key) as { id: number }).id;
    db.prepare("INSERT INTO resource_shelves (resource_id, shelf, evidence) VALUES (?, 'design-systems', 'test')").run(id);
  }
  fs.writeFileSync(path.join(previews, 'reui.io.png'), 'x');
  const r = reviewCards(db, { ...Q, type: 'system' }, new Map(), previews);
  assert.deepEqual(r.cards.map((c) => c.target), [{ kind: 'resource', key: 'reui.io' }]);
});

test('server: refuses a wrong token, a foreign Host and paths outside the media folder; a mark round-trips', async () => {
  const { db, media, previews } = setup();
  addSave(db, media, '1', 'Fri Apr 03 01:08:12 +0000 2026', ['1-1.jpg']);
  const server = await startReviewServer({ db, mediaDir: media, previewsDir: previews, token: 'tok' });
  const base = new URL(server.url).origin;
  try {
    assert.equal((await fetch(`${base}/api/cards`)).status, 403);
    assert.equal((await fetch(`${base}/api/cards?t=nope`)).status, 403);
    assert.equal(await statusWithHost(`${base}/api/cards?t=tok`, 'evil.example'), 403);
    assert.equal(await statusWithHost(`${base}/api/cards?t=tok`, new URL(base).host), 200);
    assert.equal((await fetch(`${base}/media/save/..%2Ftrove.db?t=tok`)).status, 404);
    assert.equal((await fetch(`${base}/media/save/1-1.jpg?t=tok`)).status, 200);
    const post = await fetch(`${base}/api/mark`, { method: 'POST', headers: { 'x-trove-token': 'tok' }, body: JSON.stringify({ kind: 'item', key: 'x:1', mark: 'like', on: true }) });
    assert.deepEqual(await post.json(), { like: true, stale: false, sloppy: false, trusted: false });
    assert.equal(markState(db, { kind: 'item', key: 'x:1' }).like, true);
    const bad = await fetch(`${base}/api/mark`, { method: 'POST', headers: { 'x-trove-token': 'tok' }, body: JSON.stringify({ kind: 'item', key: 'x:1', mark: 'delete', on: true }) });
    assert.equal(bad.status, 400);
  } finally {
    await server.close();
  }
});

test('server: people list, a Trusted mark by handle, and recent posts through the reader', async () => {
  const { db, media, previews } = setup();
  for (const id of ['1', '2', '3']) addSave(db, media, id, 'Fri Apr 03 01:08:12 +0000 2026', []);
  const asked: string[] = [];
  const recentPosts = async (handle: string) => { asked.push(handle); return { posts: [], cached: false, fetchedAt: 'now' }; };
  const server = await startReviewServer({ db, mediaDir: media, previewsDir: previews, token: 'tok', recentPosts });
  const get = (p: string) => fetch(`${server.url.split('?')[0].replace(/\/$/, '')}${p}`, { headers: { 'x-trove-token': 'tok' } });
  try {
    const people = await (await get('/api/people')).json() as { total: number; people: Array<{ handle: string; trusted: boolean }> };
    assert.deepEqual(people.people.map((p) => [p.handle, p.trusted]), [['maker', false]]);
    const mark = (key: string) => fetch(`${server.url.split('?')[0].replace(/\/$/, '')}/api/mark`, { method: 'POST', headers: { 'x-trove-token': 'tok' }, body: JSON.stringify({ kind: 'resource', key, mark: 'trusted', on: true }) });
    assert.equal((await mark('maker')).status, 200);
    assert.equal((await mark('stranger')).status, 400);
    assert.equal((await (await get('/api/people')).json() as { trusted: number }).trusted, 1);
    assert.equal((await get('/api/people/recent?handle=maker')).status, 200);
    assert.equal((await get('/api/people/recent?handle=..%2Fx')).status, 400);
    assert.deepEqual(asked, ['maker']);
  } finally {
    await server.close();
  }
});
