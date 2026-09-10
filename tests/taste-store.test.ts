import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildIndex } from '../src/bookmarks-db.js';
import { openDb } from '../src/db.js';
import {
  appendAttempt,
  appendResult,
  closeTasteStore,
  exportJsonl,
  flushTasteStore,
  importJsonl,
  reconcileAttempts,
  searchTasteFts,
  staleAssets,
  untaggedAssets,
  upsertRows,
} from '../src/taste-store.js';
import { tasteAttemptsPath, tasteExportPath, twitterBookmarksIndexPath } from '../src/paths.js';

const RECORDS = [
  { id: 'b1', tweetId: '1', url: 'https://x.test/1', text: 'tweet one', syncedAt: '2026-01-01T00:00:00Z', mediaObjects: [], links: [], tags: [], ingestedVia: 'graphql' },
  { id: 'b2', tweetId: '2', url: 'https://x.test/2', text: 'tweet two dark', syncedAt: '2026-01-01T00:00:00Z', mediaObjects: [], links: [], tags: [], ingestedVia: 'graphql' },
];

async function isolated(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ft-taste-store-'));
  process.env.FT_DATA_DIR = dir;
  await writeFile(path.join(dir, 'bookmarks.jsonl'), `${RECORDS.map((record) => JSON.stringify(record)).join('\n')}\n`);
  await buildIndex();
  return dir;
}

async function finish(saved: string | undefined): Promise<void> {
  closeTasteStore();
  if (saved === undefined) delete process.env.FT_DATA_DIR;
  else process.env.FT_DATA_DIR = saved;
}

function row(assetKey: string, bookmarkId = 'b1', value = 'dark_neutral') {
  return {
    asset_key: assetKey,
    bookmark_id: bookmarkId,
    tweet_id: bookmarkId === 'b1' ? '1' : '2',
    source_url: `https://img.test/${assetKey}`,
    local_path: `/tmp/${assetKey}.png`,
    media_kind: 'still',
    record_json: JSON.stringify({
      surface_type: 'landing_web',
      palette: value,
      motifs: ['none'],
      relevance: 'design_relevant',
      summary: `summary ${assetKey}`,
      notes: `notes for ${assetKey}`,
    }),
    vocabulary_sha256: 'v1',
    prompt_sha256: 'p1',
    lineage: 'arrival',
    engine: 'test',
    model: 'fixture',
    cost_usd: 0.01,
    usage: { inputTokens: 12, cachedInputTokens: 3, cacheWriteInputTokens: 1, outputTokens: 4, reasoningOutputTokens: 2 },
    cost_source: 'derived',
    tagged_at: '2026-01-02T00:00:00Z',
  };
}

test('three rows for one bookmark derive one text with unique values and all summaries', async () => {
  const saved = process.env.FT_DATA_DIR;
  const dir = await isolated();
  try {
    await upsertRows([row('a1'), row('a2', 'b1', 'light_neutral'), row('a3')], { threshold: 1 });
    const db = await openDb(twitterBookmarksIndexPath());
    try {
      const text = String(db.exec('SELECT taste_text FROM bookmarks WHERE id = \'b1\'')[0].values[0][0]);
      assert.equal((text.match(/surface_type:landing_web/g) ?? []).length, 1);
      assert.equal((text.match(/palette:dark_neutral/g) ?? []).length, 1);
      assert.equal((text.match(/summary a1/g) ?? []).length, 1);
      assert.equal((text.match(/summary a2/g) ?? []).length, 1);
      assert.equal((text.match(/summary a3/g) ?? []).length, 1);
    } finally { db.close(); }
  } finally { await finish(saved); }
  assert.ok(dir);
});

test('taste store connections set busy_timeout and preserve DELETE journal mode', async () => {
  const saved = process.env.FT_DATA_DIR;
  await isolated();
  try {
    const db = await openDb(twitterBookmarksIndexPath());
    try {
      assert.equal(db.exec('PRAGMA busy_timeout')[0]?.values[0]?.[0], 5000);
      assert.equal(String(db.exec('PRAGMA journal_mode')[0]?.values[0]?.[0]).toLowerCase(), 'delete');
    } finally {
      db.close();
    }
  } finally {
    await finish(saved);
  }
});

test('force buildIndex keeps taste rows and regenerates derived text', async () => {
  const saved = process.env.FT_DATA_DIR;
  await isolated();
  try {
    await upsertRows([row('a1')], { threshold: 1 });
    const result = await buildIndex({ force: true });
    assert.equal(result.recordCount, 2);
    const db = await openDb(twitterBookmarksIndexPath());
    try {
      assert.equal(db.exec('SELECT COUNT(*) FROM bookmark_media_taste')[0].values[0][0], 1);
      assert.match(String(db.exec('SELECT taste_text FROM bookmarks WHERE id = \'b1\'')[0].values[0][0]), /dark_neutral/);
    } finally { db.close(); }
  } finally { await finish(saved); }
});

test('untagged and stale selection respects vocabulary and legacy lineage', async () => {
  const saved = process.env.FT_DATA_DIR;
  await isolated();
  try {
    await upsertRows([
      row('matching'),
      { ...row('stale'), vocabulary_sha256: 'old' },
      { ...row('legacy'), vocabulary_sha256: null, lineage: 'legacy' },
    ], { threshold: 1 });
    const candidates = ['matching', 'stale', 'legacy', 'missing'];
    assert.deepEqual(await untaggedAssets(candidates, 'v1'), ['stale', 'missing']);
    assert.deepEqual((await staleAssets('v1')).map((entry) => entry.asset_key), ['stale']);
  } finally { await finish(saved); }
});

test('export then import reproduces every taste row', async () => {
  const saved = process.env.FT_DATA_DIR;
  const sourceDir = await isolated();
  try {
    await upsertRows([row('a1'), row('a2', 'b2')], { threshold: 1 });
    const exportPath = path.join(sourceDir, 'roundtrip.jsonl');
    assert.equal(await exportJsonl(exportPath), 2);
    closeTasteStore();
    const targetDir = await mkdtemp(path.join(tmpdir(), 'ft-taste-import-'));
    process.env.FT_DATA_DIR = targetDir;
    assert.equal(await importJsonl(exportPath), 2);
    const db = await openDb(twitterBookmarksIndexPath());
    try {
      assert.equal(db.exec('SELECT COUNT(*) FROM bookmark_media_taste')[0].values[0][0], 2);
      const metadata = db.exec('SELECT usage, cost_source FROM bookmark_media_taste WHERE asset_key = \'a1\'')[0].values[0];
      assert.deepEqual(JSON.parse(String(metadata[0])), row('a1').usage);
      assert.equal(metadata[1], 'derived');
    }
    finally { db.close(); }
  } finally { await finish(saved); }
});

test('stored and exported records omit null object properties', async () => {
  const saved = process.env.FT_DATA_DIR;
  const dir = await isolated();
  try {
    await upsertRows([{
      ...row('null-fields'),
      record_json: JSON.stringify({
        surface_type: 'other',
        subtype: null,
        nested: { keep: 'value', drop: null },
        array: [null, { drop: null, keep: 'value' }],
      }),
    }], { threshold: 1 });
    const db = await openDb(twitterBookmarksIndexPath());
    try {
      const stored = db.exec("SELECT record_json FROM bookmark_media_taste WHERE asset_key = 'null-fields'")[0].values[0][0];
      assert.deepEqual(JSON.parse(String(stored)), {
        surface_type: 'other',
        nested: { keep: 'value' },
        array: [null, { keep: 'value' }],
      });
    } finally { db.close(); }

    const exportPath = path.join(dir, 'null-fields.jsonl');
    assert.equal(await exportJsonl(exportPath), 1);
    const exported = JSON.parse((await fs.promises.readFile(exportPath, 'utf8')).trim()) as Record<string, unknown>;
    assert.deepEqual(JSON.parse(String(exported.record_json)), {
      surface_type: 'other',
      nested: { keep: 'value' },
      array: [null, { keep: 'value' }],
    });
  } finally { await finish(saved); }
});

test('repair metadata survives stored rows, exports, and result logs', async () => {
  const saved = process.env.FT_DATA_DIR;
  const dir = await isolated();
  try {
    const repairReason = 'first validation error';
    await upsertRows([{ ...row('repaired'), repair_attempts: 1, repair_reason: repairReason }], { threshold: 1 });
    const exportPath = path.join(dir, 'repaired.jsonl');
    assert.equal(await exportJsonl(exportPath), 1);
    const exported = JSON.parse((await fs.promises.readFile(exportPath, 'utf8')).trim()) as Record<string, unknown>;
    assert.equal(exported.repair_attempts, 1);
    assert.equal(exported.repair_reason, repairReason);
    assert.equal((JSON.parse(String(exported.record_json)) as Record<string, unknown>).repair_attempts, 1);
    assert.equal((JSON.parse(String(exported.record_json)) as Record<string, unknown>).repair_reason, repairReason);
    appendAttempt('repaired', { vocabulary_sha256: 'v1', prompt_sha256: 'p1' });
    appendResult('repaired', 'succeeded', 0.2, null, undefined, 1, repairReason);
    const resultLine = fs.readFileSync(tasteAttemptsPath(), 'utf8').trim().split(/\r?\n/).at(-1);
    assert.equal(JSON.parse(String(resultLine)).repair_attempts, 1);
    assert.equal(JSON.parse(String(resultLine)).repair_reason, repairReason);
  } finally { await finish(saved); }
});

test('batch saves happen at twenty-five rows or after the timer interval', async () => {
  const saved = process.env.FT_DATA_DIR;
  await isolated();
  let now = 1_000;
  try {
    await upsertRows(Array.from({ length: 24 }, (_, index) => row(`a${index}`)), {
      threshold: 25,
      intervalMs: 60_000,
      clock: () => now,
    });
    assert.equal(fs.existsSync(twitterBookmarksIndexPath()), true, 'buildIndex created the file');
    const before = await openDb(twitterBookmarksIndexPath());
    try { assert.equal(before.exec('SELECT COUNT(*) FROM bookmark_media_taste')[0].values[0][0], 0); }
    finally { before.close(); }
    now += 60_001;
    await upsertRows([row('timer-row')], { threshold: 100, intervalMs: 60_000, clock: () => now });
    const after = await openDb(twitterBookmarksIndexPath());
    try { assert.equal(after.exec('SELECT COUNT(*) FROM bookmark_media_taste')[0].values[0][0], 25); }
    finally { after.close(); }
  } finally { await finish(saved); }
});

test('taste FTS is available immediately and underscore values do not match tweet text fragments', async () => {
  const saved = process.env.FT_DATA_DIR;
  await isolated();
  try {
    await upsertRows([row('a1', 'b1'), row('a2', 'b2', 'light_neutral')], { threshold: 25 });
    assert.deepEqual((await searchTasteFts('dark_neutral')).map((entry) => entry.id), ['b1']);
    assert.deepEqual(await searchTasteFts('dark'), []);
  } finally { await finish(saved); }
});

test('taste FTS indexes retrieval terms, visible text, and evidence on upsert and import', async () => {
  const saved = process.env.FT_DATA_DIR;
  const sourceDir = await isolated();
  const retrievalRecord = {
    surface_type: 'dashboard_saas',
    subtype: 'overview',
    palette: 'dark_neutral',
    accent_hue: 'electric_blue',
    type_treatment: 'refined_sans',
    layout: 'card_based',
    dimensionality: 'flat',
    density: 'medium',
    mood: 'clinical_technical',
    motifs: ['none'],
    relevance: 'design_relevant',
    elements: ['chart', 'table'],
    summary: 'A calm risk cockpit',
    notes: 'Risk analytics dashboard with a dense table.',
    key_takeaway: 'Use restrained hierarchy to surface risk.',
    reuse_notes: 'Useful for operational dashboards.',
    search_terms: ['fraud risk', 'dense table'],
    visible_text: 'Open investigations 42',
    evidence: ['Metric cards show a clear severity hierarchy.'],
    ambiguous: [],
    other_values: {},
  };
  try {
    await upsertRows([{ ...row('retrieval'), record_json: JSON.stringify(retrievalRecord) }], { threshold: 1 });
    const beforeImport = await openDb(twitterBookmarksIndexPath());
    try {
      const text = String(beforeImport.exec("SELECT taste_text FROM bookmarks WHERE id = 'b1'")[0].values[0][0]);
      assert.match(text, /fraud risk/);
      assert.match(text, /dense table/);
      assert.match(text, /Open investigations 42/);
      assert.match(text, /Metric cards show a clear severity hierarchy/);
    } finally { beforeImport.close(); }

    const exportPath = path.join(sourceDir, 'retrieval.jsonl');
    assert.equal(await exportJsonl(exportPath), 1);
    closeTasteStore();
    const targetDir = await mkdtemp(path.join(tmpdir(), 'ft-taste-import-retrieval-'));
    process.env.FT_DATA_DIR = targetDir;
    await writeFile(path.join(targetDir, 'bookmarks.jsonl'), `${RECORDS.map((record) => JSON.stringify(record)).join('\n')}\n`);
    await buildIndex();
    assert.equal(await importJsonl(exportPath), 1);
    const afterImport = await openDb(twitterBookmarksIndexPath());
    try {
      const text = String(afterImport.exec("SELECT taste_text FROM bookmarks WHERE id = 'b1'")[0].values[0][0]);
      assert.match(text, /fraud risk/);
      assert.match(text, /Open investigations 42/);
      assert.match(text, /Metric cards show a clear severity hierarchy/);
      const stored = afterImport.exec("SELECT record_json FROM bookmark_media_taste WHERE asset_key = 'retrieval'")[0].values[0][0];
      assert.deepEqual(JSON.parse(String(stored)), retrievalRecord);
    } finally { afterImport.close(); }
  } finally { await finish(saved); }
});

test('attempts reconciliation reports unknown outcomes and cross-run failures', async () => {
  const saved = process.env.FT_DATA_DIR;
  await isolated();
  try {
    appendAttempt('unknown', { vocabulary_sha256: 'v1', prompt_sha256: 'p1' });
    appendAttempt('failed-three', { vocabulary_sha256: 'v1', prompt_sha256: 'p1' });
    appendResult('failed-three', 'failed:validation', 0.1);
    appendAttempt('failed-three', { vocabulary_sha256: 'v1', prompt_sha256: 'p1' });
    appendResult('failed-three', 'failed:validation', 0.1);
    appendAttempt('failed-three', { vocabulary_sha256: 'v1', prompt_sha256: 'p1' });
    appendResult('failed-three', 'failed:validation', 0.1);
    const reconciliation = reconcileAttempts();
    assert.deepEqual(reconciliation.outcomeUnknown, ['unknown']);
    assert.equal(reconciliation.failureCounts.get('failed-three'), 3);
    assert.ok(fs.existsSync(tasteAttemptsPath()));
  } finally { await finish(saved); }
});

test('export defaults to the data-dir path', async () => {
  const saved = process.env.FT_DATA_DIR;
  await isolated();
  try {
    await upsertRows([row('a1')], { threshold: 1 });
    assert.equal(await exportJsonl(), 1);
    assert.ok(fs.existsSync(tasteExportPath()));
  } finally { await finish(saved); }
});
