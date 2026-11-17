import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openTroveDb } from '../src/trove/db.js';
import { importSaves } from '../src/trove/import.js';
import { markLiveness } from '../src/trove/liveness.js';
import { canonicalOwner, itemTemplates, listHash, parseIndex, storeCatalog } from '../src/trove/registry-catalog.js';
import { findComponents } from '../src/trove/find.js';
import type { SourceSave } from '../src/trove/ft-source.js';

const save = (o: Partial<SourceSave>): SourceSave => ({ source: 'x', sourceId: '1', text: '', quotedText: '', links: [], quotedLinks: [], mediaCount: 0, ...o });
async function* from(saves: SourceSave[]) { yield* saves; }
const idOf = (db: ReturnType<typeof openTroveDb>, key: string) => (db.prepare('SELECT id FROM resources WHERE key = ?').get(key) as { id: number }).id;

async function shelf() {
  const db = openTroveDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trove-cat-')), 'trove.db'));
  await importSaves(db, from([
    save({ sourceId: '1', links: ['https://beui.dev/'] }), save({ sourceId: '2', links: ['https://beui.dev/x'] }),
    save({ sourceId: '3', links: ['https://reui.io/'] }), save({ sourceId: '4', links: ['https://getappsui.com/'] }),
  ]));
  return db;
}

test('catalog: parses registry.json and a bare index array; skips nameless entries', () => {
  assert.deepEqual(parseIndex({ items: [{ name: 'badge', type: 'registry:ui', isPro: true }, { type: 'registry:ui' }] }).map((i) => [i.name, i.type, i.isPro]), [['badge', 'ui', true]]);
  assert.equal(parseIndex([{ name: 'button' }])[0].type, 'item');
  assert.throws(() => parseIndex({ nope: 1 }), /items array/);
});

test('catalog: item URL templates follow the index location', () => {
  assert.deepEqual(itemTemplates('https://a.dev/r/registry.json').slice(0, 3), ['https://a.dev/r/{name}.json', 'https://a.dev/r/{name}', 'https://a.dev/r/registry/{name}.json']);
  assert.ok(itemTemplates('https://ui.shadcn.com/r/index.json').includes('https://ui.shadcn.com/r/styles/new-york-v4/{name}.json'));
  assert.ok(itemTemplates('https://reui.io/r/registry.json', 'https://reui.io/r/{style}/{name}.json').includes('https://reui.io/r/radix-nova/{name}.json'));
  assert.ok(itemTemplates('x').every((t) => !t.includes('{style}')));
  assert.equal(itemTemplates('https://a.dev/r/registry', 'https://cdn.a.dev/{name}.json')[0], 'https://cdn.a.dev/{name}.json');
});

test('catalog: a list served by two resources belongs to the one whose own host serves it', () => {
  const items = parseIndex({ items: [{ name: 'b' }, { name: 'a' }] });
  assert.equal(listHash(items), listHash([...items].reverse()));
  const owner = canonicalOwner([
    { key: 'aceternity.com', indexUrl: 'https://ui.aceternity.com/registry.json', saves: 3 },
    { key: 'ui.aceternity.com', indexUrl: 'https://ui.aceternity.com/registry.json', saves: 2 },
  ]);
  assert.equal(owner.key, 'ui.aceternity.com');
});

test('catalog: stores comparable items with their kind and install URL, and a refresh replaces the list', async () => {
  const db = await shelf();
  const id = idOf(db, 'beui.dev');
  const items = parseIndex({ items: [{ name: 'c-badge-4', type: 'registry:ui' }, { name: 'use-thing', type: 'registry:hook' }, { name: 'hero2', type: 'registry:block' }] });
  assert.equal(storeCatalog(db, id, items, 'https://beui.dev/r/{name}.json', 'now'), 2);
  const row = db.prepare("SELECT kind, item_url FROM components WHERE name = 'c-badge-4'").get() as { kind: string; item_url: string };
  assert.deepEqual({ ...row }, { kind: 'badge', item_url: 'https://beui.dev/r/c-badge-4.json' });
  storeCatalog(db, id, items.slice(0, 1), undefined, 'later');
  assert.equal((db.prepare('SELECT count(*) AS n FROM components').get() as { n: number }).n, 1);
});

test('find: a kind query finds every system with that kind, most-saved first, and skips gone systems', async () => {
  const db = await shelf();
  storeCatalog(db, idOf(db, 'beui.dev'), parseIndex({ items: [{ name: 'status-pill', type: 'registry:ui' }] }), undefined, 'now');
  storeCatalog(db, idOf(db, 'reui.io'), parseIndex({ items: [{ name: 'c-badge-1', type: 'registry:ui' }, { name: 'hero1', type: 'registry:block' }] }), undefined, 'now');
  storeCatalog(db, idOf(db, 'getappsui.com'), parseIndex({ items: [{ name: 'badge', type: 'registry:ui' }] }), undefined, 'now');
  markLiveness(db, 'getappsui.com', 'gone', 'test');
  assert.deepEqual(findComponents(db, 'badge').map((s) => [s.key, s.components.map((c) => c.name)]), [['beui.dev', ['status-pill']], ['reui.io', ['c-badge-1']]]);
  assert.deepEqual(findComponents(db, 'hero1').map((s) => s.key), ['reui.io']);
});
