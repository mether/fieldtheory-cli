import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openTroveDb } from '../src/trove/db.js';
import { markState, setMark } from '../src/trove/review.js';
import { startReviewServer } from '../src/trove/review-server.js';
import { ensurePerson } from '../src/trove/people.js';
import { decideSuggestion, listSuggestions, runSuggestions, slopCandidates, staleCandidates } from '../src/trove/suggest.js';
import type { Judge, RawFlag, SuggestionKind } from '../src/trove/suggest-judge.js';

function setup(): DatabaseSync {
  return openTroveDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trove-suggest-')), 'trove.db'));
}

function save(db: DatabaseSync, id: string, author: string, posted: string, text: string, vector?: number[]): void {
  const r = db.prepare("INSERT INTO items (source, source_id, author, text, posted_at, imported_at) VALUES ('x', ?, ?, ?, ?, 'now')").run(id, author, text, posted);
  if (vector) db.prepare("INSERT INTO item_vectors (item_id, model, text_hash, vector) VALUES (?, 'test', 'h', ?)").run(Number(r.lastInsertRowid), new Uint8Array(Float32Array.from(vector).buffer));
}

const LONG = ' with enough words to be judged by the model';

/** A fake model: records every input it sees and flags whatever `pick` returns. */
function fakeJudge(pick: (kind: SuggestionKind, input: string) => RawFlag[]): Judge & { inputs: string[] } {
  const inputs: string[] = [];
  const judge = (async (kind: SuggestionKind, input: string) => { inputs.push(input); return pick(kind, input); }) as Judge & { inputs: string[] };
  judge.inputs = inputs;
  return judge;
}

function world(): DatabaseSync {
  const db = setup();
  save(db, 'bait', 'hype', 'Mon Mar 02 08:00:00 +0000 2026', 'HOLY SHIT you are not ready');
  save(db, 'liked', 'hype', 'Mon Mar 02 08:00:00 +0000 2026', 'save this now');
  save(db, 'trusted', 'expert', 'Mon Mar 02 08:00:00 +0000 2026', 'bookmark this');
  save(db, 'old', 'maker', 'Mon Jan 05 08:00:00 +0000 2026', 'Tool v1 is out' + LONG, [1, 0, 0]);
  save(db, 'new', 'maker', 'Mon Jun 01 08:00:00 +0000 2026', 'Tool v2 is out' + LONG, [0.9, 0.1, 0]);
  save(db, 'soon', 'maker', 'Mon Feb 02 08:00:00 +0000 2026', 'Tool v1.1 is out' + LONG, [1, 0, 0]);
  db.prepare("INSERT INTO items (source, source_id, author, text, posted_at, imported_at) VALUES ('apple-notes', 'n1', 'Work', 'secret note: bookmark this', '2026-03-01T00:00:00Z', 'now')").run();
  setMark(db, { kind: 'item', key: 'x:liked' }, 'like', true);
  setMark(db, { kind: 'resource', key: ensurePerson(db, 'expert') }, 'trusted', true);
  return db;
}

test('candidates: X saves only; never liked saves or trusted people for slop; stale needs a newer save 90+ days later', () => {
  const db = world();
  assert.deepEqual(slopCandidates(db, 'm').map((p) => p.id).sort(), ['bait', 'new', 'old', 'soon']);
  const stale = staleCandidates(db, 'm');
  assert.deepEqual(stale.map((c) => [c.id, c.newer.map((n) => n.id)]), [['old', ['new']], ['soon', ['new']]]);
});

test('run: notes never reach the model, flags outside the batch or naming an unshown newer save are dropped', async () => {
  const db = world();
  const judge = fakeJudge((kind) => kind === 'slop'
    ? [{ id: 'bait', reason: 'hype hook' }, { id: 'n1', reason: 'not in batch' }, { id: 'bait', reason: 'twice' }]
    : [{ id: 'old', replacedBy: 'new', reason: 'v2 replaces v1' }, { id: 'soon', replacedBy: 'old', reason: 'not shown' }]);
  const slop = await runSuggestions(db, 'slop', judge, { method: 'm' });
  const stale = await runSuggestions(db, 'stale', judge, { method: 'm' });
  assert.deepEqual([slop.judged, slop.flagged, stale.judged, stale.flagged], [4, 1, 2, 1]);
  assert.ok(!judge.inputs.join('\n').includes('secret note'));
  const rows = db.prepare('SELECT target_key, kind, replaced_by FROM suggestions ORDER BY kind').all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { target_key: 'x:bait', kind: 'slop', replaced_by: null },
    { target_key: 'x:old', kind: 'stale', replaced_by: 'x:new' },
  ]);
});

test('run: a second run sends nothing already judged; stale is judged again when a closer newer save arrives', async () => {
  const db = world();
  const judge = fakeJudge(() => []);
  await runSuggestions(db, 'slop', judge, { method: 'm' });
  await runSuggestions(db, 'stale', judge, { method: 'm' });
  const before = judge.inputs.length;
  assert.equal((await runSuggestions(db, 'slop', judge, { method: 'm' })).judged, 0);
  assert.equal((await runSuggestions(db, 'stale', judge, { method: 'm' })).judged, 0);
  assert.equal(judge.inputs.length, before);
  save(db, 'newer', 'maker', 'Mon Sep 07 08:00:00 +0000 2026', 'Tool v3 is out' + LONG, [1, 0, 0]);
  assert.deepEqual(staleCandidates(db, 'm').map((c) => c.id).sort(), ['new', 'old', 'soon']);
});

test('run: a failed batch is not recorded, so the next run tries it again', async () => {
  const db = world();
  const failing: Judge = async () => { throw new Error('model down'); };
  const r = await runSuggestions(db, 'slop', failing, { method: 'm' });
  assert.deepEqual([r.judged, r.failedBatches], [0, 1]);
  assert.equal(slopCandidates(db, 'm').length, 4);
});

test('decide: confirm becomes a stale mark; reject is kept and the save is never suggested again', async () => {
  const db = world();
  const judge = fakeJudge((kind) => kind === 'slop' ? [{ id: 'bait', reason: 'hook' }] : [{ id: 'old', replacedBy: 'new', reason: 'v2' }]);
  await runSuggestions(db, 'slop', judge, { method: 'm' });
  await runSuggestions(db, 'stale', judge, { method: 'm' });
  assert.deepEqual(listSuggestions(db, new Map(), { status: 'open', limit: 10 }).counts, { stale: 1, slop: 1, answered: 0 });
  decideSuggestion(db, 'x:old', 'stale', 'confirm');
  assert.equal(markState(db, { kind: 'item', key: 'x:old' }).stale, true);
  decideSuggestion(db, 'x:bait', 'slop', 'reject');
  const label = db.prepare("SELECT value FROM judgements WHERE target_key = 'x:bait' AND kind = 'label'").get() as { value: string };
  assert.equal(label.value, 'not-slop');
  assert.equal(listSuggestions(db, new Map(), { status: 'open', limit: 10 }).total, 0);
  db.prepare("DELETE FROM suggestion_checks").run();
  assert.ok(!slopCandidates(db, 'other').some((p) => p.id === 'bait'));
  assert.throws(() => decideSuggestion(db, 'x:new', 'stale', 'confirm'), /no stale suggestion/);
});

test('list: answering a card does not shift the next page; answered cards can be changed', async () => {
  const db = world();
  save(db, 'b2', 'hype', 'Mon Mar 09 08:00:00 +0000 2026', 'top 1% only');
  save(db, 'b3', 'hype', 'Mon Mar 16 08:00:00 +0000 2026', 'you are not ready');
  await runSuggestions(db, 'slop', fakeJudge(() => [{ id: 'bait', reason: 'a' }, { id: 'b2', reason: 'b' }, { id: 'b3', reason: 'c' }]), { method: 'm' });
  const first = listSuggestions(db, new Map(), { status: 'open', limit: 2 });
  assert.deepEqual(first.cards.map((c) => c.key), ['x:bait', 'x:b2']);
  decideSuggestion(db, 'x:bait', 'slop', 'confirm');
  const next = listSuggestions(db, new Map(), { status: 'open', after: first.cards[1].cursor, limit: 2 });
  assert.deepEqual(next.cards.map((c) => c.key), ['x:b3']);
  const answered = listSuggestions(db, new Map(), { status: 'answered', limit: 10 });
  assert.deepEqual(answered.cards.map((c) => [c.key, c.status]), [['x:bait', 'confirmed']]);
  assert.equal(answered.counts.answered, 1);
  decideSuggestion(db, 'x:bait', 'slop', 'reject');
  const labels = db.prepare("SELECT value FROM judgements WHERE target_key = 'x:bait' AND kind = 'label' ORDER BY id").all() as Array<{ value: string }>;
  assert.deepEqual(labels.map((l) => l.value), ['slop', 'not-slop']);
  assert.equal(listSuggestions(db, new Map(), { status: 'answered', limit: 10 }).cards[0].status, 'rejected');
});

test('server: lists open suggestions with the newer save, and records a decision', async () => {
  const db = world();
  await runSuggestions(db, 'stale', fakeJudge(() => [{ id: 'old', replacedBy: 'new', reason: 'v2' }]), { method: 'm' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-suggest-srv-'));
  const server = await startReviewServer({ db, mediaDir: dir, previewsDir: dir, token: 'tok' });
  try {
    const base = server.url.split('?')[0];
    const list = await (await fetch(`${base}api/suggestions?t=tok`)).json() as { cards: Array<{ key: string; replacedBy: { link: string } | null }> };
    assert.equal(list.cards[0].key, 'x:old');
    assert.equal(list.cards[0].replacedBy?.link, 'https://x.com/i/status/new');
    const bad = await fetch(`${base}api/suggestion?t=tok`, { method: 'POST', body: JSON.stringify({ key: 'x:old', kind: 'stale', decision: 'maybe' }) });
    assert.equal(bad.status, 400);
    const ok = await fetch(`${base}api/suggestion?t=tok`, { method: 'POST', body: JSON.stringify({ key: 'x:old', kind: 'stale', decision: 'reject' }) });
    assert.deepEqual(await ok.json(), { status: 'rejected' });
  } finally {
    await server.close();
  }
});
