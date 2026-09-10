import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildCli } from '../src/cli.js';
import { buildIndex, searchBookmarks } from '../src/bookmarks-db.js';
import { closeTasteStore, flushTasteStore, upsertRows } from '../src/taste-store.js';
import { resolveTasteProfile, runTasteClassify, type TasteClassifyOptions } from '../src/taste-classify.js';

function bookmark(id: string, mediaObjects: unknown[], text = `bookmark ${id}`): Record<string, unknown> {
  return {
    id,
    tweetId: `tweet-${id}`,
    url: `https://x.test/${id}`,
    text,
    syncedAt: '2026-01-01T00:00:00Z',
    mediaObjects,
  };
}

function photo(url: string): Record<string, unknown> {
  return { type: 'photo', url };
}

function manifest(tweetId: string, sourceUrl: string, localPath: string): Record<string, unknown> {
  return { tweetId, sourceUrl, localPath, status: 'downloaded', bookmarkId: 'b1' };
}

function tasteContract() {
  return {
    hashes: { vocabulary_sha256: 'v1', prompt_sha256: 'p1' },
    validateRecord(record: unknown): Record<string, unknown> {
      return record as Record<string, unknown>;
    },
  };
}

class FakeStore {
  rows: Record<string, unknown>[] = [];
  calls = 0;

  allRows(): Record<string, unknown>[] { return this.rows; }
  appendAttempt(): void {}
  appendResult(): void {}
  reconcileAttempts(): { outcomeUnknown: string[]; failureCounts: Map<string, number> } {
    return { outcomeUnknown: [], failureCounts: new Map() };
  }
  upsertRows(rows: Record<string, unknown>[]): void {
    this.calls += rows.length;
    this.rows.push(...rows);
  }
  flush(): void {}
}

function classifierOptions(extra: Partial<TasteClassifyOptions> = {}): TasteClassifyOptions {
  return {
    bookmarks: [bookmark('b1', [photo('p1')])] as never,
    manifest: { entries: [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')] },
    contract: tasteContract(),
    store: new FakeStore(),
    engine: async () => ({
      ok: true,
      record: { surface_type: 'other', relevance: 'design_relevant', summary: 'tagged' },
    }),
    ...extra,
  };
}

test('taste commands expose classify-taste flags and export/import subcommands', () => {
  const cli = buildCli();
  const classify = cli.commands.find((command) => command.name() === 'classify-taste');
  assert.ok(classify);
  const options = classify.options.map((option) => option.long);
  for (const expected of ['--limit', '--assets', '--max-assets', '--max-cost-usd', '--concurrency', '--dry-run', '--json', '--model', '--effort', '--retag-stale', '--retag-legacy', '--retry-unknown', '--no-repair', '--include-video', '--engine']) {
    assert.ok(options.includes(expected), `missing ${expected}`);
  }
  const taste = cli.commands.find((command) => command.name() === 'taste');
  assert.ok(taste);
  assert.ok(taste.commands.some((command) => command.name() === 'export'));
  assert.ok(taste.commands.some((command) => command.name() === 'import'));
});

test('taste profile defaults to luna medium on codex', () => {
  const previous = {
    engine: process.env.FT_TASTE_ENGINE,
    model: process.env.FT_TASTE_MODEL,
    effort: process.env.FT_TASTE_EFFORT,
  };
  delete process.env.FT_TASTE_ENGINE;
  delete process.env.FT_TASTE_MODEL;
  delete process.env.FT_TASTE_EFFORT;
  try {
    assert.deepEqual(resolveTasteProfile({}), {
      engine: 'codex', model: 'gpt-5.6-luna', effort: 'medium',
      label: 'codex/gpt-5.6-luna/effort=medium',
    });
  } finally {
    if (previous.engine === undefined) delete process.env.FT_TASTE_ENGINE; else process.env.FT_TASTE_ENGINE = previous.engine;
    if (previous.model === undefined) delete process.env.FT_TASTE_MODEL; else process.env.FT_TASTE_MODEL = previous.model;
    if (previous.effort === undefined) delete process.env.FT_TASTE_EFFORT; else process.env.FT_TASTE_EFFORT = previous.effort;
  }
});

test('taste profile environment settings override defaults', () => {
  const previous = {
    engine: process.env.FT_TASTE_ENGINE,
    model: process.env.FT_TASTE_MODEL,
    effort: process.env.FT_TASTE_EFFORT,
  };
  process.env.FT_TASTE_ENGINE = 'claude';
  process.env.FT_TASTE_MODEL = 'sonnet';
  process.env.FT_TASTE_EFFORT = 'high';
  try {
    assert.deepEqual(resolveTasteProfile({}), {
      engine: 'claude', model: 'sonnet', effort: 'high', label: 'claude/sonnet/effort=high',
    });
  } finally {
    if (previous.engine === undefined) delete process.env.FT_TASTE_ENGINE; else process.env.FT_TASTE_ENGINE = previous.engine;
    if (previous.model === undefined) delete process.env.FT_TASTE_MODEL; else process.env.FT_TASTE_MODEL = previous.model;
    if (previous.effort === undefined) delete process.env.FT_TASTE_EFFORT; else process.env.FT_TASTE_EFFORT = previous.effort;
  }
});

test('taste profile flags override environment settings', () => {
  const previous = {
    engine: process.env.FT_TASTE_ENGINE,
    model: process.env.FT_TASTE_MODEL,
    effort: process.env.FT_TASTE_EFFORT,
  };
  process.env.FT_TASTE_ENGINE = 'claude';
  process.env.FT_TASTE_MODEL = 'sonnet';
  process.env.FT_TASTE_EFFORT = 'high';
  try {
    assert.deepEqual(resolveTasteProfile({ engine: 'codex', model: 'gpt-5.6-luna', effort: 'medium' }), {
      engine: 'codex', model: 'gpt-5.6-luna', effort: 'medium', label: 'codex/gpt-5.6-luna/effort=medium',
    });
  } finally {
    if (previous.engine === undefined) delete process.env.FT_TASTE_ENGINE; else process.env.FT_TASTE_ENGINE = previous.engine;
    if (previous.model === undefined) delete process.env.FT_TASTE_MODEL; else process.env.FT_TASTE_MODEL = previous.model;
    if (previous.effort === undefined) delete process.env.FT_TASTE_EFFORT; else process.env.FT_TASTE_EFFORT = previous.effort;
  }
});

test('classify-taste dry-run JSON output includes worklist keys', () => {
  const source = fs.readFileSync(path.resolve('src/cli.ts'), 'utf8');
  const classifyStart = source.indexOf(".command('classify-taste')");
  const classifyEnd = source.indexOf("// ── classify", classifyStart);
  const classifySource = source.slice(classifyStart, classifyEnd);
  assert.match(classifySource, /JSON\.stringify\(\{[\s\S]*worklistCounts: summary\.worklistCounts,[\s\S]*keys,[\s\S]*engine:/);
});

test('classify-taste forwards model and effort to the vision engine profile', async () => {
  let profile: Record<string, unknown> | undefined;
  const result = await runTasteClassify({
    ...classifierOptions({
      model: 'claude-sonnet-4-5',
      effort: 'high',
      engine: async (_entry, options) => {
        profile = options;
        return { ok: true, record: { surface_type: 'other', relevance: 'design_relevant' } };
      },
    }),
  });
  assert.equal(result.tagged, 1);
  assert.equal(result.schemaMode, 'active');
  assert.equal(profile?.model, 'claude-sonnet-4-5');
  assert.equal(profile?.effort, 'high');
});

test('sync classify wiring runs category and domain classifiers before taste and honours --no-taste', () => {
  const source = fs.readFileSync(path.resolve('src/cli.ts'), 'utf8');
  const classifyNewStart = source.indexOf('async function classifyNew');
  const syncStart = source.indexOf(".command('sync')");
  const searchStart = source.indexOf(".command('search')", syncStart);
  assert.ok(classifyNewStart >= 0 && syncStart >= 0 && searchStart > syncStart);
  const syncSource = source.slice(classifyNewStart, searchStart);
  const categoryIndex = syncSource.indexOf('classifyWithLlm');
  const domainIndex = syncSource.indexOf('classifyDomainsWithLlm');
  const tasteIndex = syncSource.indexOf('await runTastePass(');
  assert.ok(categoryIndex >= 0, 'sync must run the category classifier');
  assert.ok(domainIndex > categoryIndex, 'sync must run domains after categories');
  assert.ok(tasteIndex > domainIndex, 'sync must run taste after categories and domains');
  assert.match(syncSource, /newCount > 0/);
  assert.match(syncSource, /\.option\('--no-taste'/);
  assert.match(syncSource, /options\.taste !== false/);
  assert.match(syncSource, /if \(options\.classify && options\.taste !== false\)[\s\S]*await runTastePass\(/);
});

test('classify-taste --limit 3 tags at most three assets', async () => {
  const books = Array.from({ length: 5 }, (_, index) => bookmark(`b${index}`, [photo(`p${index}`)]));
  const entries = books.map((_, index) => manifest(`tweet-b${index}`, `p${index}`, `/tmp/tweet-b${index}-a.jpg`));
  const store = new FakeStore();
  const result = await runTasteClassify({
    ...classifierOptions({ bookmarks: books as never, manifest: { entries }, store }),
    limit: 3,
  });
  assert.equal(result.tagged, 3);
  assert.equal(store.calls, 3);
  assert.equal(result.exitCode, 0);
});

test('classify-taste --assets restricts to listed keys and reports unknown keys', async () => {
  const books = [bookmark('b1', [photo('p1'), photo('p2')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg'), manifest('tweet-b1', 'p2', '/tmp/tweet-b1-b.jpg')];
  const store = new FakeStore();
  const result = await runTasteClassify({
    ...classifierOptions({ bookmarks: books as never, manifest: { entries }, store }),
    assets: ['tweet-b1-a'],
  });
  assert.equal(result.tagged, 1);
  const unknown = await runTasteClassify({ ...classifierOptions({ bookmarks: books as never, manifest: { entries } }), assets: ['missing'] });
  assert.equal(unknown.requestedCounts.unknown, 1);
  assert.deepEqual(unknown.requestedUnresolved, [{ assetKey: 'missing', reason: 'unknown' }]);
});

test('search matches taste rows immediately after a tagging run', async () => {
  const previous = process.env.FT_DATA_DIR;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ft-cli-taste-search-'));
  process.env.FT_DATA_DIR = dir;
  await writeFile(path.join(dir, 'bookmarks.jsonl'), `${JSON.stringify(bookmark('b1', [], 'plain tweet'))}\n`);
  try {
    await buildIndex();
    await upsertRows([{
      asset_key: 'asset-a', bookmark_id: 'b1', tweet_id: 'tweet-b1', source_url: 'https://img.test/a',
      local_path: '/tmp/a.jpg', media_kind: 'still', record_json: JSON.stringify({ palette: 'dark_neutral', summary: 'tagged' }),
      vocabulary_sha256: 'v1', lineage: 'arrival',
    }], { threshold: 1 });
    closeTasteStore();
    const results = await searchBookmarks({ query: 'dark_neutral' });
    assert.deepEqual(results.map((result) => result.id), ['b1']);
  } finally {
    flushTasteStore();
    closeTasteStore();
    if (previous === undefined) delete process.env.FT_DATA_DIR;
    else process.env.FT_DATA_DIR = previous;
  }
});

test('search merges prose and taste matches once by bookmark rowid', async () => {
  const previous = process.env.FT_DATA_DIR;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ft-cli-taste-merge-'));
  process.env.FT_DATA_DIR = dir;
  await writeFile(path.join(dir, 'bookmarks.jsonl'), `${JSON.stringify(bookmark('b1', [], 'dark_neutral in prose'))}\n`);
  try {
    await buildIndex();
    await upsertRows([{
      asset_key: 'asset-a', bookmark_id: 'b1', tweet_id: 'tweet-b1', source_url: 'https://img.test/a',
      local_path: '/tmp/a.jpg', media_kind: 'still', record_json: JSON.stringify({ palette: 'dark_neutral', summary: 'tagged' }),
      vocabulary_sha256: 'v1', lineage: 'arrival',
    }], { threshold: 1 });
    closeTasteStore();
    const results = await searchBookmarks({ query: 'dark_neutral' });
    assert.equal(results.filter((result) => result.id === 'b1').length, 1);
  } finally {
    flushTasteStore();
    closeTasteStore();
    if (previous === undefined) delete process.env.FT_DATA_DIR;
    else process.env.FT_DATA_DIR = previous;
  }
});
