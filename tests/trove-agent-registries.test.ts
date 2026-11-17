import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openTroveDb } from '../src/trove/db.js';
import { importSaves } from '../src/trove/import.js';
import { markLiveness } from '../src/trove/liveness.js';
import { chooseRegistries, namespaceFor, registriesBlock } from '../src/trove/agent-registries.js';
import type { SourceSave } from '../src/trove/ft-source.js';

const save = (o: Partial<SourceSave>): SourceSave => ({ source: 'x', sourceId: '1', text: '', quotedText: '', links: [], quotedLinks: [], mediaCount: 0, ...o });
async function* from(saves: SourceSave[]) { yield* saves; }

test('namespaces: directory name first, else the site name without ui. or www.', () => {
  assert.equal(namespaceFor('beui.dev', '@beui'), '@beui');
  assert.equal(namespaceFor('ui.watermelon.sh'), '@watermelon');
  assert.equal(namespaceFor('ui-layouts.com'), '@ui-layouts');
});

test('registries: only live systems with a verified link; directory template wins; @shadcn is never redefined', async () => {
  const db = openTroveDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trove-reg-')), 'trove.db'));
  await importSaves(db, from(['https://reui.io/', 'https://beui.dev/', 'https://ui.shadcn.com/', 'https://getappsui.com/', 'https://kobra.systems/']
    .map((url, i) => save({ sourceId: String(i), links: [url] }))));
  const set = (key: string, facts: object) => db.prepare('UPDATE resources SET facts_json = ? WHERE key = ?').run(JSON.stringify(facts), key);
  set('reui.io', { shadcnRegistry: { name: '@reui', itemUrl: 'https://reui.io/r/{style}/{name}.json' }, registryCatalog: { itemTemplate: 'https://reui.io/r/radix-nova/{name}.json' } });
  set('beui.dev', { registryCatalog: { itemTemplate: 'https://beui.dev/r/{name}.json' } });
  set('ui.shadcn.com', { registryCatalog: { itemTemplate: 'https://ui.shadcn.com/r/styles/new-york-v4/{name}.json' } });
  set('getappsui.com', { registryCatalog: { itemTemplate: 'https://getappsui.com/r/{name}.json' } });
  set('kobra.systems', { registryCatalog: { itemTemplate: null, needsKey: true } });
  markLiveness(db, 'getappsui.com', 'gone', 'test');
  assert.deepEqual(registriesBlock(chooseRegistries(db)), { '@beui': 'https://beui.dev/r/{name}.json', '@reui': 'https://reui.io/r/{style}/{name}.json' });
  assert.deepEqual(chooseRegistries(db, new Set(['beui.dev'])).map((c) => c.key), ['beui.dev']);
});
