import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openTroveDb } from '../src/trove/db.js';
import { importSaves } from '../src/trove/import.js';
import { applyRegistryFacts, parseDirectory } from '../src/trove/registry-facts.js';
import { pageStatus, previewTarget, recordPreview, shelfResources } from '../src/trove/previews.js';
import type { SourceSave } from '../src/trove/ft-source.js';

const save = (o: Partial<SourceSave>): SourceSave => ({ source: 'x', sourceId: '1', text: '', quotedText: '', links: [], quotedLinks: [], mediaCount: 0, ...o });
async function* from(saves: SourceSave[]) { yield* saves; }

test('preview target: a site is shot at its root, not at the first saved link', () => {
  assert.deepEqual(previewTarget(1, 'beui.dev'), { resourceId: 1, key: 'beui.dev', method: 'screenshot', url: 'https://beui.dev/', file: 'beui.dev.png' });
});

test('preview target: a repo uses its homepage, else the GitHub social card', () => {
  assert.equal(previewTarget(2, 'github.com/a/b', 'https://b.dev').url, 'https://b.dev');
  const card = previewTarget(2, 'github.com/a/b', '');
  assert.deepEqual([card.method, card.url, card.file], ['github-card', 'https://opengraph.githubassets.com/1/a/b', 'github.com_a_b.png']);
});

test('previews: only the design-system shelf (not review, not unshelved links), and a preview keeps the registry facts', async () => {
  const db = openTroveDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trove-prev-')), 'trove.db'));
  await importSaves(db, from([
    save({ sourceId: '1', text: 'shadcn registry', links: ['https://beui.dev/r/badge.json'] }),
    save({ sourceId: '2', links: ['http://localhost:3000/'] }),
    save({ sourceId: '3', text: 'a design system', links: ['https://example.org/'] }),
  ]));
  applyRegistryFacts(db, parseDirectory([{ name: '@beui', homepage: 'https://beui.dev', url: 'https://beui.dev/r/{name}.json' }]));
  const shelf = shelfResources(db);
  assert.deepEqual(shelf.map((r) => r.key), ['beui.dev']);
  recordPreview(db, shelf[0].id, { status: 'ok', url: 'https://beui.dev/', file: 'beui.dev.png', capturedAt: 'now' });
  const facts = JSON.parse((db.prepare('SELECT facts_json FROM resources WHERE id = ?').get(shelf[0].id) as { facts_json: string }).facts_json);
  assert.ok(facts.shadcnRegistry, 'registry facts survive');
  assert.equal(facts.preview.status, 'ok');
});

test('page status: a bot wall is blocked, a missing or paused page is dead, a real page is ok', () => {
  assert.equal(pageStatus('Just a moment...', ''), 'blocked');
  assert.equal(pageStatus('', 'Failed to verify your browser'), 'blocked');
  assert.equal(pageStatus('shadcn-rss', "This page doesn't exist"), 'dead');
  assert.equal(pageStatus('', 'This deployment is temporarily paused'), 'dead');
  assert.equal(pageStatus('beui — Animated components', 'Animated components for React'), 'ok');
});

test('liveness: a gone resource leaves the shelf, survives a re-import, and a later alive verdict brings it back', async () => {
  const { markLiveness } = await import('../src/trove/liveness.js');
  const db = openTroveDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trove-live-')), 'trove.db'));
  const saves = [save({ sourceId: '1', links: ['https://beui.dev/'] }), save({ sourceId: '2', links: ['https://getappsui.com/'] })];
  await importSaves(db, from(saves));
  assert.equal(markLiveness(db, 'getappsui.com', 'gone', 'no DNS'), true);
  await importSaves(db, from(saves));
  assert.deepEqual(shelfResources(db).map((r) => r.key), ['beui.dev']);
  markLiveness(db, 'getappsui.com', 'alive', 'back online', 'mack');
  assert.deepEqual(shelfResources(db).map((r) => r.key), ['beui.dev', 'getappsui.com']);
});
