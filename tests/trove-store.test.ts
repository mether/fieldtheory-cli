import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openTroveDb, SCHEMA_VERSION } from '../src/trove/db.js';
import { importSaves } from '../src/trove/import.js';
import { importCurateLabels } from '../src/trove/mack-taste.js';
import { designSystemHits } from '../src/trove/design-systems.js';
import type { SourceSave } from '../src/trove/ft-source.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-test-'));
  return openTroveDb(path.join(dir, 'trove.db'));
}

function save(overrides: Partial<SourceSave>): SourceSave {
  return { source: 'x', sourceId: '1', text: '', quotedText: '', links: [], quotedLinks: [], mediaCount: 0, ...overrides };
}

async function* from(saves: SourceSave[]) {
  yield* saves;
}

test('trove db: opens in WAL mode at the current schema version', () => {
  const db = tempDb();
  assert.equal((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
});

test('trove db: judgements cannot be edited or deleted', () => {
  const db = tempDb();
  db.prepare("INSERT INTO judgements (target_kind, target_key, kind, value, source, created_at) VALUES ('resource', 'beui.dev', 'verdict', 'star', 'mack', 'now')").run();
  assert.throws(() => db.prepare("UPDATE judgements SET value = 'meh'").run(), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM judgements').run(), /append-only/);
});

test('import: one resource for a design system saved from two tweets, with both saves linked', async () => {
  const db = tempDb();
  const stats = await importSaves(db, from([
    save({ sourceId: '1', text: 'new shadcn registry', links: ['https://beui.dev/components/badge'] }),
    save({ sourceId: '2', text: 'animated badges', links: ['https://www.beui.dev/'] }),
  ]));
  assert.equal(stats.designSystems, 1);
  const rows = db.prepare("SELECT r.key, count(ir.item_id) AS saves FROM resources r JOIN item_resources ir ON ir.resource_id = r.id JOIN resource_shelves s ON s.resource_id = r.id WHERE s.shelf = 'design-systems' GROUP BY r.key").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ key: 'beui.dev', saves: 2 }]);
});

test('import: a link inside a quoted tweet counts, and is marked as quoted', async () => {
  const db = tempDb();
  await importSaves(db, from([save({ sourceId: '9', quotedText: 'our registry', quotedLinks: ['https://reui.io/r/badge.json'] })]));
  const row = db.prepare('SELECT via FROM item_resources').get() as { via: string };
  assert.equal(row.via, 'quoted-link');
});

test('import: running twice adds nothing and keeps the first-seen date', async () => {
  const db = tempDb();
  const first = save({ sourceId: '5', firstSeenAt: '2026-11-17T00:00:00Z', links: ['https://github.com/a/b'] });
  await importSaves(db, from([first]));
  const again = await importSaves(db, from([{ ...first, firstSeenAt: '2026-12-01T00:00:00Z' }]));
  assert.equal(again.newSaves, 0);
  const row = db.prepare('SELECT first_seen_at FROM items').get() as { first_seen_at: string };
  assert.equal(row.first_seen_at, '2026-11-17T00:00:00Z');
  assert.equal((db.prepare('SELECT count(*) AS n FROM resources').get() as { n: number }).n, 1);
});

test('mack-taste labels land on the save as labels, never as a resource verdict, and import once', () => {
  const db = tempDb();
  const decisions = new Map([['123', 'accepted'], ['456', 'rejected']]);
  assert.equal(importCurateLabels(db, decisions), 2);
  assert.equal(importCurateLabels(db, decisions), 0);
  const rows = db.prepare('SELECT target_kind, target_key, kind, value FROM judgements ORDER BY target_key').all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { target_kind: 'item', target_key: 'x:123', kind: 'label', value: 'images accepted' },
    { target_kind: 'item', target_key: 'x:456', kind: 'label', value: 'images rejected' },
  ]);
});

test('design-system rules: registry URL, deny list and collection sites', () => {
  assert.equal(designSystemHits(['https://reui.io/r/badge.json'], '')[0]?.evidence, 'url:registry');
  assert.deepEqual(designSystemHits(['https://medium.com/@x/my-ui-kit'], 'a ui kit'), []);
  assert.deepEqual(designSystemHits(['https://www.are.na/someone/components'], 'component library'), []);
});

test('ft reader: a U+2028 inside tweet text does not split the record', async () => {
  const { readFtSaves } = await import('../src/trove/ft-source.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-reader-'));
  const file = path.join(dir, 'bookmarks.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ tweetId: '1', text: 'a b' })}\n${JSON.stringify({ tweetId: '2', text: 'c' })}\n`);
  const ids: string[] = [];
  for await (const s of readFtSaves(file)) ids.push(s.sourceId);
  assert.deepEqual(ids, ['1', '2']);
});

test('registry facts: a shelved design system gets its shadcn directory entry; others do not', async () => {
  const { applyRegistryFacts, parseDirectory } = await import('../src/trove/registry-facts.js');
  const db = tempDb();
  await importSaves(db, from([
    save({ sourceId: '1', text: 'shadcn registry', links: ['https://beui.dev/r/badge.json'] }),
    save({ sourceId: '2', links: ['https://example.com/'] }),
  ]));
  const directory = parseDirectory([
    { name: '@beui', homepage: 'https://beui.dev', url: 'https://beui.dev/r/{name}.json', health: { score: 97.5, status: 'healthy' } },
    { name: '@example', homepage: 'https://example.com', url: 'https://example.com/r/{name}.json' },
    { name: 'broken' },
  ]);
  assert.equal(directory.length, 2);
  assert.equal(applyRegistryFacts(db, directory), 1);
  const facts = JSON.parse((db.prepare("SELECT facts_json FROM resources WHERE key = 'beui.dev'").get() as { facts_json: string }).facts_json);
  assert.equal(facts.shadcnRegistry.healthScore, 97.5);
});

test('import: a match from tweet text alone goes to the review shelf, not the design-system shelf', async () => {
  const db = tempDb();
  await importSaves(db, from([save({ sourceId: '3', text: 'the best design system I have seen', links: ['https://example.org/'] })]));
  const row = db.prepare('SELECT shelf, evidence FROM resource_shelves').get() as { shelf: string; evidence: string };
  assert.deepEqual({ ...row }, { shelf: 'design-systems:review', evidence: 'text-context' });
});

test('import: a DESIGN.md catalog goes to the design-specs shelf', async () => {
  const db = tempDb();
  await importSaves(db, from([save({ sourceId: '4', text: 'DESIGN.md for every design system', links: ['https://getdesign.md/'] })]));
  const row = db.prepare('SELECT shelf FROM resource_shelves').get() as { shelf: string };
  assert.equal(row.shelf, 'design-specs');
});

test('design-system rules: "registry" in an article path is not a component registry', () => {
  assert.deepEqual(designSystemHits(['https://github.blog/changelog/2021-03-15-dependabot-private-registry-support-public-beta/'], ''), []);
  assert.equal(designSystemHits(['https://registry.example.dev/'], '')[0]?.evidence, 'url:registry');
});

test('design-system rules: an X post link is never a design system', () => {
  assert.deepEqual(designSystemHits(['https://twitter.com/a/status/1177279845648281600'], 'new shadcn registry'), []);
});

test('design-system rules: each workers.dev site is its own entity, and a denied domain covers its subdomains', () => {
  assert.equal(designSystemHits(['https://acme-ui.someone.workers.dev/'], '')[0]?.entity, 'acme-ui.someone.workers.dev');
  assert.deepEqual(designSystemHits(['https://morph-ui.anmol16.workers.dev/'], 'shadcn components'), []);
});

test('import: a design system on a named subdomain is that subdomain, not the company', async () => {
  const db = (await import('../src/trove/db.js')).openTroveDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trove-sub-')), 'trove.db'));
  await importSaves(db, from([
    save({ sourceId: '1', text: 'shadcn registry', links: ['https://ui.elevenlabs.io/r/orb.json'] }),
    save({ sourceId: '2', links: ['https://www.beui.dev/components/badge'] }),
  ]));
  const keys = db.prepare("SELECT r.key FROM resources r JOIN resource_shelves s ON s.resource_id = r.id ORDER BY r.key").all().map((r) => (r as { key: string }).key);
  assert.deepEqual(keys, ['beui.dev', 'ui.elevenlabs.io']);
});
