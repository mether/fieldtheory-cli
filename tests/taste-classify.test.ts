import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildWorklist,
  repairPrompt,
  runTasteClassify,
  type TasteClassifyOptions,
  type TasteManifestEntry,
  type TasteSkipEntry,
} from '../src/taste-classify.js';
import { TasteValidationError } from '../src/taste-contract.js';

function bookmark(id: string, mediaObjects: unknown[], quoted?: unknown): Record<string, unknown> {
  return {
    id,
    tweetId: `tweet-${id}`,
    url: `https://x.test/${id}`,
    text: `bookmark ${id}`,
    syncedAt: '2026-01-01T00:00:00Z',
    mediaObjects,
    ...(quoted ? { quotedTweet: quoted } : {}),
  };
}

function quoted(id: string, mediaObjects: unknown[]): Record<string, unknown> {
  return { id, url: `https://x.test/${id}`, text: `quoted ${id}`, mediaObjects };
}

function manifest(
  tweetId: string,
  sourceUrl: string,
  localPath: string,
  status: string = 'downloaded',
  bookmarkId = 'b1',
): TasteManifestEntry {
  return { tweetId, sourceUrl, localPath, status, bookmarkId };
}

function photo(url: string): Record<string, unknown> { return { type: 'photo', url }; }
function video(url: string, variants: unknown[]): Record<string, unknown> {
  return { type: 'video', url, videoVariants: variants };
}
function variant(url: string, bitrate = 100): Record<string, unknown> {
  return { url, bitrate, contentType: 'video/mp4' };
}

function baseRecord(): Record<string, unknown> {
  return { surface_type: 'other', relevance: 'design_relevant', summary: 'tagged' };
}

class FakeStore {
  rows: Record<string, unknown>[] = [];
  calls = 0;
  attempts: string[] = [];
  failures = new Map<string, number>();
  unknown: string[] = [];
  costs: number[] = [];
  results: { key: string; outcome: string; costUsd?: number | null; detail?: string | null; usage?: unknown; repairAttempts?: number; repairReason?: string | null; normalised?: string[] | null; retryReason?: string | null }[] = [];
  async allRows(): Promise<Record<string, unknown>[]> { return this.rows; }
  appendAttempt(key: string): void { this.attempts.push(key); }
  appendResult(key: string, outcome: string, costUsd?: number | null, detail?: string | null, usage?: unknown, repairAttempts?: number, repairReason?: string | null, normalised?: string[] | null, retryReason?: string | null): void {
    this.results.push({ key, outcome, costUsd, detail, usage, repairAttempts, repairReason, normalised, retryReason });
    if (outcome.startsWith('failed:')) this.failures.set(key, (this.failures.get(key) ?? 0) + 1);
  }
  reconcileAttempts(): { outcomeUnknown: string[]; failureCounts: Map<string, number> } {
    return { outcomeUnknown: [...this.unknown], failureCounts: this.failures };
  }
  async upsertRows(rows: Record<string, unknown>[]): Promise<void> {
    this.rows.push(...rows);
  }
  flush(): void {}
}

function optionsFor(
  books: Record<string, unknown>[],
  entries: TasteManifestEntry[],
  extra: Partial<TasteClassifyOptions> = {},
): TasteClassifyOptions {
  return {
    bookmarks: books as never,
    manifest: { entries },
    vocabularyHash: 'v1',
    ...extra,
  };
}

test('tweet and quoted media produce stills, one video, and its cover reference', () => {
  const books = [bookmark('b1', [photo('p1'), photo('p2'), video('preview', [variant('mp4', 500)])], quoted('q1', [photo('qp')]))];
  const entries = [
    manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg'),
    manifest('tweet-b1', 'p2', '/tmp/tweet-b1-b.jpg'),
    manifest('tweet-b1', 'preview', '/tmp/tweet-b1-cover.jpg'),
    manifest('tweet-b1', 'mp4', '/tmp/tweet-b1-clip.mp4'),
    manifest('q1', 'qp', '/tmp/q1-photo.jpg'),
  ];
  const result = buildWorklist(books as never, entries, { includeVideo: true });
  assert.equal(result.worklist.length, 4);
  const clip = result.worklist.find((entry) => entry.mediaKind === 'video');
  assert.equal(clip?.coverOf, 'tweet-b1-cover');
  assert.equal(result.worklist.filter((entry) => entry.quoted).length, 1);
});

test('stills-only worklist parks downloaded clips and excludes their keys', () => {
  const books = [bookmark('b1', [photo('p1'), video('preview', [variant('mp4', 500)])])];
  const entries = [
    manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg'),
    manifest('tweet-b1', 'preview', '/tmp/tweet-b1-cover.jpg'),
    manifest('tweet-b1', 'mp4', '/tmp/tweet-b1-clip.mp4'),
  ];
  const result = buildWorklist(books as never, entries);
  assert.equal(result.worklist.filter((entry) => entry.mediaKind === 'video').length, 0);
  assert.equal(result.counts.videos, 0);
  assert.equal(result.counts.parkedVideos, 1);
  assert.deepEqual(result.worklist.map((entry) => entry.assetKey), ['tweet-b1-a']);
  const optedIn = buildWorklist(books as never, entries, { includeVideo: true });
  assert.equal(optedIn.counts.videos, 1);
  assert.equal(optedIn.counts.parkedVideos, 0);
  assert.deepEqual(optedIn.worklist.map((entry) => entry.assetKey), ['tweet-b1-a', 'tweet-b1-clip']);
});

test('video preview is pending_mp4 until the selected mp4 downloads, then becomes video', () => {
  const books = [bookmark('b1', [video('preview', [variant('mp4', 500)])])];
  const pending = buildWorklist(books as never, [
    manifest('tweet-b1', 'preview', '/tmp/tweet-b1-cover.jpg'),
    manifest('tweet-b1', 'mp4', '/tmp/tweet-b1-clip.mp4', 'skipped_too_large'),
  ]);
  assert.equal(pending.worklist.length, 1);
  assert.equal(pending.worklist[0]?.mediaKind, 'still');
  assert.equal(pending.worklist[0]?.pendingMp4, true);

  const arrived = buildWorklist(books as never, [
    manifest('tweet-b1', 'preview', '/tmp/tweet-b1-cover.jpg'),
    manifest('tweet-b1', 'mp4', '/tmp/tweet-b1-clip.mp4'),
  ], { includeVideo: true });
  assert.equal(arrived.worklist.length, 1);
  assert.equal(arrived.worklist[0]?.mediaKind, 'video');
  assert.equal(arrived.worklist[0]?.coverOf, 'tweet-b1-cover');
});

test('requested downloaded video poster is unresolved and maps to the mp4 candidate', () => {
  const books = [bookmark('b1', [video('preview', [variant('mp4', 500)])])];
  const entries = [
    manifest('tweet-b1', 'preview', '/tmp/tweet-b1-cover.jpg'),
    manifest('tweet-b1', 'mp4', '/tmp/tweet-b1-clip.mp4'),
  ];
  const result = buildWorklist(books as never, entries, { assets: ['tweet-b1-cover'] });
  assert.deepEqual(result.worklist, []);
  assert.deepEqual(result.requestedUnresolved, [{
    assetKey: 'tweet-b1-cover',
    reason: 'parked-video-poster',
    mappedTo: 'tweet-b1-clip',
  }]);
  assert.equal(result.requestedCounts.parkedVideoPosters, 1);
  assert.equal(result.requestedCounts.unknown, 0);
});

test('requested video poster remains worklisted as pending_mp4 until the mp4 downloads', () => {
  const books = [bookmark('b1', [video('preview', [variant('mp4', 500)])])];
  const entries = [
    manifest('tweet-b1', 'preview', '/tmp/tweet-b1-cover.jpg'),
    manifest('tweet-b1', 'mp4', '/tmp/tweet-b1-clip.mp4', 'skipped_too_large'),
  ];
  const result = buildWorklist(books as never, entries, { assets: ['tweet-b1-cover'] });
  assert.equal(result.worklist.length, 1);
  assert.equal(result.worklist[0]?.assetKey, 'tweet-b1-cover');
  assert.equal(result.worklist[0]?.pendingMp4, true);
  assert.deepEqual(result.requestedUnresolved, []);
  assert.equal(result.requestedCounts.worklisted, 1);
});

test('the same mp4 URL under two tweets has two asset identities', () => {
  const books = [bookmark('b1', [video('p1', [variant('shared', 100)])]), bookmark('b2', [video('p2', [variant('shared', 100)])])];
  const entries = [
    manifest('tweet-b1', 'p1', '/tmp/tweet-b1-cover.jpg'),
    manifest('tweet-b1', 'shared', '/tmp/tweet-b1-a.mp4'),
    manifest('tweet-b2', 'p2', '/tmp/tweet-b2-cover.jpg'),
    manifest('tweet-b2', 'shared', '/tmp/tweet-b2-b.mp4'),
  ];
  const result = buildWorklist(books as never, entries, { includeVideo: true });
  assert.deepEqual(result.worklist.map((entry) => entry.assetKey), ['tweet-b1-a', 'tweet-b2-b']);
});

test('current rows are excluded while stale rows are counted and opt-in retagged', () => {
  const books = [bookmark('b1', [photo('p1'), photo('p2')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/current.jpg'), manifest('tweet-b1', 'p2', '/tmp/stale.jpg')];
  const rows = [
    { asset_key: 'current', vocabulary_sha256: 'v1', lineage: 'arrival' },
    { asset_key: 'stale', vocabulary_sha256: 'old', lineage: 'arrival' },
  ];
  const normal = buildWorklist(books as never, entries, { vocabularyHash: 'v1', existingRows: rows });
  assert.deepEqual(normal.worklist, []);
  assert.equal(normal.stale, 1);
  const retag = buildWorklist(books as never, entries, { vocabularyHash: 'v1', existingRows: rows, retagStale: true });
  assert.deepEqual(retag.worklist.map((entry) => entry.assetKey), ['stale']);
});

test('requested stale rows are reported as stale-kept when retagging is disabled', () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-stale.jpg')];
  const result = buildWorklist(books as never, entries, {
    assets: ['tweet-b1-stale'],
    vocabularyHash: 'v1',
    existingRows: [{ asset_key: 'tweet-b1-stale', vocabulary_sha256: 'old', lineage: 'arrival' }],
  });
  assert.deepEqual(result.requestedUnresolved, [{ assetKey: 'tweet-b1-stale', reason: 'stale-kept' }]);
  assert.equal(result.requestedCounts.staleKept, 1);
});

test('requested downloaded video is reported as parked-video when video inclusion is disabled', () => {
  const books = [bookmark('b1', [video('preview', [variant('mp4', 500)])])];
  const entries = [
    manifest('tweet-b1', 'preview', '/tmp/tweet-b1-cover.jpg'),
    manifest('tweet-b1', 'mp4', '/tmp/tweet-b1-clip.mp4'),
  ];
  const result = buildWorklist(books as never, entries, { assets: ['tweet-b1-clip'] });
  assert.deepEqual(result.worklist, []);
  assert.deepEqual(result.requestedUnresolved, [{ assetKey: 'tweet-b1-clip', reason: 'parked-video' }]);
  assert.equal(result.requestedCounts.parkedVideos, 1);
});

test('outcome_unknown assets are excluded unless retryUnknown is enabled', async () => {
  const store = new FakeStore();
  store.unknown = ['tweet-b1-a'];
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  let calls = 0;
  const engine = async (): Promise<unknown> => { calls += 1; return { ok: true, record: baseRecord() }; };
  const first = await runTasteClassify(optionsFor(books, entries, { store, engine }));
  assert.equal(first.unknown, 1);
  assert.equal(calls, 0);
  store.unknown = [];
  const second = await runTasteClassify(optionsFor(books, entries, { store, engine, retryUnknown: true }));
  assert.equal(second.tagged, 1);
  assert.equal(calls, 1);
});

test('max-assets ceiling stops cleanly after the configured number', async () => {
  const books = Array.from({ length: 500 }, (_, i) => bookmark(`b${i}`, [photo(`p${i}`)]));
  const entries = books.map((book, i) => manifest(`tweet-b${i}`, `p${i}`, `/tmp/tweet-b${i}-a.jpg`));
  const store = new FakeStore();
  const result = await runTasteClassify(optionsFor(books, entries, {
    store,
    maxAssets: 100,
    engine: async () => ({ ok: true, record: baseRecord() }),
  }));
  assert.equal(result.tagged, 100);
  assert.equal(result.stopReason, 'max_assets');
  assert.equal(result.exitCode, 0);
});

test('max-cost ceiling stops cleanly when cumulative cost crosses it', async () => {
  const books = [bookmark('b1', [photo('p1')]), bookmark('b2', [photo('p2')]), bookmark('b3', [photo('p3')])];
  const entries = books.map((book, i) => manifest(`tweet-b${i + 1}`, `p${i + 1}`, `/tmp/tweet-b${i + 1}-a.jpg`));
  let calls = 0;
  const result = await runTasteClassify(optionsFor(books, entries, {
    store: new FakeStore(),
    maxCostUsd: 5,
    engine: async () => { calls += 1; return { ok: true, record: baseRecord(), costUsd: 3 }; },
  }));
  assert.equal(calls, 2);
  assert.equal(result.tagged, 2);
  assert.equal(result.stopReason, 'max_cost');
  assert.equal(result.exitCode, 0);
});

test('bounded concurrency preserves sequential results and serializes writes', async () => {
  const books = Array.from({ length: 6 }, (_, i) => bookmark(`b${i}`, [photo(`p${i}`)]));
  const entries = books.map((_, i) => manifest(`tweet-b${i}`, `p${i}`, `/tmp/tweet-b${i}-a.jpg`));
  const delays = [35, 5, 25, 10, 30, 1];
  const run = async (concurrency: number): Promise<{ result: Awaited<ReturnType<typeof runTasteClassify>>; store: FakeStore }> => {
    const store = new FakeStore();
    const result = await runTasteClassify(optionsFor(books, entries, {
      store,
      concurrency,
      clock: () => 0,
      engine: async (entry) => {
        const index = Number(entry.assetKey.match(/b(\d+)-a$/)?.[1] ?? 0);
        await new Promise((resolve) => setTimeout(resolve, delays[index]));
        return { ok: true, record: { ...baseRecord(), asset: entry.assetKey }, costUsd: 0.1 };
      },
    }));
    return { result, store };
  };

  const sequential = await run(1);
  const concurrent = await run(3);
  assert.deepEqual(concurrent.result, sequential.result);
  assert.deepEqual(concurrent.store.attempts, entries.map((entry) => `${entry.tweetId}-a`));
  assert.deepEqual(concurrent.store.results.map((result) => result.key), concurrent.store.attempts);
  assert.equal(concurrent.store.results.length, entries.length);
  assert.deepEqual(concurrent.store.rows.map((row) => row.asset_key), concurrent.store.attempts);
});

test('bounded concurrency never exceeds its worker count and respects ceilings', async () => {
  const books = Array.from({ length: 8 }, (_, i) => bookmark(`b${i}`, [photo(`p${i}`)]));
  const entries = books.map((_, i) => manifest(`tweet-b${i}`, `p${i}`, `/tmp/tweet-b${i}-a.jpg`));
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  const result = await runTasteClassify(optionsFor(books, entries, {
    store: new FakeStore(),
    concurrency: 3,
    maxAssets: 4,
    engine: async () => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 8));
      inFlight -= 1;
      return { ok: true, record: baseRecord(), costUsd: 0.1 };
    },
  }));
  assert.equal(calls, 4);
  assert.equal(result.tagged, 4);
  assert.equal(result.stopReason, 'max_assets');
  assert.equal(maxInFlight, 3);

  calls = 0;
  inFlight = 0;
  maxInFlight = 0;
  const costResult = await runTasteClassify(optionsFor(books, entries, {
    store: new FakeStore(),
    concurrency: 3,
    maxCostUsd: 0.25,
    engine: async () => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { ok: true, record: baseRecord(), costUsd: 0.1 };
    },
  }));
  // Three calls fit in the initial pool; at most n-1 further assets can be
  // started before completed costs reach the ceiling.
  assert.ok(calls >= 3 && calls <= 5);
  assert.equal(costResult.tagged, calls);
  assert.equal(costResult.stopReason, 'max_cost');
  assert.equal(maxInFlight, 3);
  assert.equal(costResult.costUsd, Number((calls * 0.1).toFixed(12)));
});

test('classify propagates provider usage and cost source to the row and attempts result', async () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const store = new FakeStore();
  const usage = {
    inputTokens: 22049,
    cachedInputTokens: 5888,
    cacheWriteInputTokens: 0,
    outputTokens: 544,
    reasoningOutputTokens: 313,
  };
  const result = await runTasteClassify(optionsFor(books, entries, {
    store,
    engine: async () => ({ ok: true, record: baseRecord(), costUsd: 0.00400276, costSource: 'derived', usage }),
  }));
  assert.equal(result.tagged, 1);
  assert.deepEqual(result.inputTokens, 22049);
  assert.deepEqual(result.cachedInputTokens, 5888);
  assert.deepEqual(result.outputTokens, 544);
  assert.deepEqual(store.rows[0]?.usage, usage);
  assert.equal(store.rows[0]?.cost_source, 'derived');
  assert.deepEqual(store.results[0]?.usage, usage);
});

test('invalid records get one repair retry and aggregate cost, usage, and metadata', async () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const store = new FakeStore();
  const usage = (inputTokens: number) => ({
    inputTokens,
    cachedInputTokens: 2,
    cacheWriteInputTokens: 1,
    outputTokens: 3,
    reasoningOutputTokens: 4,
  });
  let calls = 0;
  const profiles: Record<string, unknown>[] = [];
  const result = await runTasteClassify(optionsFor(books, entries, {
    store,
    contract: {
      hashes: { vocabulary_sha256: 'v1', prompt_sha256: 'p1' },
      validateRecord(record: unknown): Record<string, unknown> {
        if (!record || typeof record !== 'object' || (record as Record<string, unknown>).valid !== true) {
          throw new Error('$.surface_type is required');
        }
        return record as Record<string, unknown>;
      },
    },
    engine: async (_entry, options) => {
      profiles.push(options);
      calls += 1;
      if (calls === 1) return { ok: true, record: { valid: false }, costUsd: 0.1, usage: usage(10) };
      return { ok: true, record: { valid: true, surface_type: 'other' }, costUsd: 0.2, usage: usage(20) };
    },
  }));
  assert.equal(result.tagged, 1);
  assert.equal(result.repaired, 1);
  assert.equal(calls, 2);
  assert.equal(result.costUsd, 0.3);
  assert.equal(result.inputTokens, 30);
  assert.equal(result.cachedInputTokens, 4);
  assert.equal(result.outputTokens, 6);
  assert.equal(profiles[0]?.repairError, undefined);
  assert.match(String(profiles[1]?.repairError), /Your previous record was rejected: \$\.surface_type is required\./);
  assert.equal(store.results[0]?.outcome, 'succeeded');
  assert.equal(store.results[0]?.costUsd, 0.3);
  assert.equal(store.results[0]?.repairAttempts, 1);
  assert.equal(store.results[0]?.repairReason, '$.surface_type is required');
  assert.deepEqual(store.results[0]?.usage, {
    inputTokens: 30,
    cachedInputTokens: 4,
    cacheWriteInputTokens: 2,
    outputTokens: 6,
    reasoningOutputTokens: 8,
  });
  assert.equal(JSON.parse(String(store.rows[0]?.record_json)).repair_attempts, 1);
  assert.equal(JSON.parse(String(store.rows[0]?.record_json)).repair_reason, '$.surface_type is required');
  assert.equal(store.rows[0]?.repair_attempts, 1);
  assert.equal(store.rows[0]?.repair_reason, '$.surface_type is required');
});

test('repair prompt explains hard validation rules by error code', () => {
  const missingOther = repairPrompt(new TasteValidationError(
    'other_label_required',
    'ignored message',
    { field: 'surface_type', path: '$.other_values.surface_type' },
  ));
  assert.match(missingOther, /surface_type is `other` but other_values\.surface_type is missing/);
  assert.match(missingOther, /Either add other_values\.surface_type with a 2-5 word label, or choose the closest listed surface_type instead/);

  const subtype = repairPrompt(new TasteValidationError(
    'subtype_invalid',
    'ignored message',
    { field: 'subtype', surface: 'dashboard_saas', value: 'hero', allowed: ['overview', 'detail_view'] },
  ));
  assert.match(subtype, /allowed dashboard_saas subtypes: overview, detail_view/);
  assert.match(subtype, /choose a different surface_type/);

  const enumFailure = repairPrompt(new TasteValidationError(
    'enum_outside_vocabulary',
    'ignored message',
    { path: '$.elements[1]', value: 'unsupported', allowed: ['chart', 'table'] },
  ));
  assert.match(enumFailure, /\$\.elements\[1\] is outside the controlled vocabulary/);
  assert.match(enumFailure, /allowed values: chart, table/);

  const techniqueReading = repairPrompt(new TasteValidationError(
    'technique_reading_label', 'ignored message', { path: '$.techniques[0].reading' },
  ));
  assert.match(techniqueReading, /\$\.techniques\[0\]\.reading repeats a technique label/);
  assert.match(techniqueReading, /visible evidence in this image and its effect on the viewer/);
});

test('spawn startup failures retry once and record retry_reason', async () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const store = new FakeStore();
  let calls = 0;
  const startupFailure = 'ERROR codex_models_manager::manager: failed to refresh available models: timeout waiting for child process to exit';
  const result = await runTasteClassify(optionsFor(books, entries, {
    store,
    engine: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, failure: 'spawn', error: startupFailure };
      return { ok: true, record: baseRecord() };
    },
  }));
  assert.equal(result.tagged, 1);
  assert.equal(calls, 2);
  assert.equal(store.results[0]?.retryReason, startupFailure);
});

test('a second invalid record stays failed:invalid with the second error', async () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const store = new FakeStore();
  let calls = 0;
  const result = await runTasteClassify(optionsFor(books, entries, {
    store,
    engine: async () => {
      calls += 1;
      return { ok: false, failure: 'invalid', error: `validation-${calls}`, costUsd: calls / 10 };
    },
  }));
  assert.equal(calls, 2);
  assert.equal(result.failed, 1);
  assert.equal(result.costUsd, 0.3);
  assert.equal(store.results.length, 1);
  assert.equal(store.results[0]?.outcome, 'failed:invalid');
  assert.equal(store.results[0]?.detail, 'validation-2');
  assert.equal(store.results[0]?.repairReason, 'validation-1');
  assert.equal(store.results[0]?.costUsd, 0.3);
  assert.equal(store.results[0]?.repairAttempts, 1);
});

test('non-invalid failures do not trigger repair', async () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const store = new FakeStore();
  let calls = 0;
  const result = await runTasteClassify(optionsFor(books, entries, {
    store,
    engine: async () => {
      calls += 1;
      return { ok: false, failure: 'limit', error: 'provider limit', costUsd: 0.2 };
    },
  }));
  assert.equal(calls, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.costUsd, 0.2);
  assert.equal(store.results[0]?.outcome, 'failed:limit');
  assert.equal(store.results[0]?.repairAttempts, 0);
});

test('repair can be disabled for invalid records', async () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const store = new FakeStore();
  let calls = 0;
  const result = await runTasteClassify(optionsFor(books, entries, {
    store,
    repair: false,
    engine: async () => {
      calls += 1;
      return { ok: false, failure: 'invalid', error: 'bad record', costUsd: 0.1 };
    },
  }));
  assert.equal(calls, 1);
  assert.equal(result.failed, 1);
  assert.equal(store.results[0]?.outcome, 'failed:invalid');
  assert.equal(store.results[0]?.repairAttempts, 0);
});

test('committed skip list excludes a path and reports skipped count', () => {
  const books = [bookmark('b1', [photo('p1'), photo('p2')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/skip.jpg'), manifest('tweet-b1', 'p2', '/tmp/keep.jpg')];
  const skip: TasteSkipEntry[] = [{ path: '/tmp/skip.jpg', reason: 'refused', date: '2026-01-01' }];
  const result = buildWorklist(books as never, entries, { skipList: skip });
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.worklist.map((entry) => entry.localPath), ['/tmp/keep.jpg']);
});

test('twelve consecutive failures trip the circuit with a non-zero exit', async () => {
  const books = Array.from({ length: 12 }, (_, i) => bookmark(`b${i}`, [photo(`p${i}`)]));
  const entries = books.map((book, i) => manifest(`tweet-b${i}`, `p${i}`, `/tmp/tweet-b${i}-a.jpg`));
  const result = await runTasteClassify(optionsFor(books, entries, {
    store: new FakeStore(),
    abortConsecutiveFailures: 12,
    abortFailureRate: 0,
    abortOffTopicShare: 0,
    expectedCostUsd: 0,
    abortStallSeconds: 0,
    engine: async () => ({ ok: false, failure: 'limit', error: 'provider closed' }),
  }));
  assert.equal(result.failed, 12);
  assert.equal(result.stopReason, 'circuit');
  assert.equal(result.exitCode, 1);
  assert.equal(result.failureStreak, 12);
});

test('a success after eleven failures resets the circuit streak', async () => {
  const books = Array.from({ length: 12 }, (_, i) => bookmark(`b${i}`, [photo(`p${i}`)]));
  const entries = books.map((book, i) => manifest(`tweet-b${i}`, `p${i}`, `/tmp/tweet-b${i}-a.jpg`));
  let calls = 0;
  const result = await runTasteClassify(optionsFor(books, entries, {
    store: new FakeStore(),
    abortConsecutiveFailures: 12,
    abortFailureRate: 0,
    abortOffTopicShare: 0,
    expectedCostUsd: 0,
    abortStallSeconds: 0,
    engine: async () => {
      calls += 1;
      return calls < 12 ? { ok: false, failure: 'limit', error: 'temporary' } : { ok: true, record: baseRecord() };
    },
  }));
  assert.equal(result.failed, 11);
  assert.equal(result.tagged, 1);
  assert.equal(result.stopReason, 'complete');
  assert.equal(result.failureStreak, 0);
});

test('default consecutive-failure breaker trips at five and not at four', async () => {
  const makeRun = async (count: number) => {
    const books = Array.from({ length: count }, (_, i) => bookmark(`default-b${i}`, [photo(`default-p${i}`)]));
    const entries = books.map((_, i) => manifest(`tweet-default-b${i}`, `default-p${i}`, `/tmp/default-${i}.jpg`));
    return runTasteClassify(optionsFor(books, entries, {
      store: new FakeStore(),
      abortFailureRate: 0,
      abortOffTopicShare: 0,
      expectedCostUsd: 0,
      abortStallSeconds: 0,
      engine: async () => ({ ok: false, failure: 'limit', error: 'closed' }),
    }));
  };
  const below = await makeRun(4);
  assert.equal(below.failed, 4);
  assert.equal(below.stopReason, 'complete');
  const at = await makeRun(5);
  assert.equal(at.failed, 5);
  assert.equal(at.stopReason, 'circuit');
  assert.equal(at.breakerStatus, 'aborted: 5 consecutive failures');
  assert.equal(at.exitCode, 1);
});

test('failure-rate breaker trips above its threshold and not at it', async () => {
  const makeRun = async (failures: number) => {
    const books = Array.from({ length: 20 }, (_, i) => bookmark(`rate-b${i}-${failures}`, [photo(`rate-p${i}-${failures}`)]));
    const entries = books.map((_, i) => manifest(`tweet-rate-b${i}-${failures}`, `rate-p${i}-${failures}`, `/tmp/rate-${i}-${failures}.jpg`));
    let calls = 0;
    return runTasteClassify(optionsFor(books, entries, {
      store: new FakeStore(),
      abortConsecutiveFailures: 0,
      abortFailureRate: 0.25,
      abortOffTopicShare: 0,
      expectedCostUsd: 0,
      abortStallSeconds: 0,
      engine: async () => {
        calls += 1;
        return calls <= failures
          ? { ok: false, failure: 'limit', error: 'closed' }
          : { ok: true, record: baseRecord() };
      },
    }));
  };
  const at = await makeRun(5);
  assert.equal(at.stopReason, 'complete');
  assert.equal(at.windowFailureRate, 0.25);
  const above = await makeRun(6);
  assert.equal(above.stopReason, 'circuit');
  assert.equal(above.breakerStatus, 'aborted: failure rate 30.0% exceeds 25.0%');
  assert.equal(above.windowFailureRate, 0.3);
});

test('off-topic quality breaker uses succeeded records and trips above its threshold', async () => {
  const makeRun = async (offTopic: number) => {
    const books = Array.from({ length: 20 }, (_, i) => bookmark(`quality-b${i}-${offTopic}`, [photo(`quality-p${i}-${offTopic}`)]));
    const entries = books.map((_, i) => manifest(`tweet-quality-b${i}-${offTopic}`, `quality-p${i}-${offTopic}`, `/tmp/quality-${i}-${offTopic}.jpg`));
    let calls = 0;
    return runTasteClassify(optionsFor(books, entries, {
      store: new FakeStore(),
      abortConsecutiveFailures: 0,
      abortFailureRate: 0,
      abortOffTopicShare: 0.5,
      expectedCostUsd: 0,
      abortStallSeconds: 0,
      engine: async () => {
        calls += 1;
        return { ok: true, record: { ...baseRecord(), relevance: calls <= offTopic ? 'off_topic' : 'design_relevant' } };
      },
    }));
  };
  const at = await makeRun(10);
  assert.equal(at.stopReason, 'complete');
  assert.equal(at.windowOffTopicShare, 0.5);
  const above = await makeRun(11);
  assert.equal(above.stopReason, 'circuit');
  assert.equal(above.breakerStatus, 'aborted: off-topic share 55.0% exceeds 50.0%');
  assert.equal(above.windowOffTopicShare, 0.55);
});

test('cost pace breaker trips above three times expected cost and not at it', async () => {
  const makeRun = async (costUsd: number) => {
    const books = Array.from({ length: 20 }, (_, i) => bookmark(`cost-b${i}-${costUsd}`, [photo(`cost-p${i}-${costUsd}`)]));
    const entries = books.map((_, i) => manifest(`tweet-cost-b${i}-${costUsd}`, `cost-p${i}-${costUsd}`, `/tmp/cost-${i}-${costUsd}.jpg`));
    return runTasteClassify(optionsFor(books, entries, {
      store: new FakeStore(),
      abortConsecutiveFailures: 0,
      abortFailureRate: 0,
      abortOffTopicShare: 0,
      expectedCostUsd: 0.005,
      abortStallSeconds: 0,
      engine: async () => ({ ok: true, record: baseRecord(), costUsd }),
    }));
  };
  const at = await makeRun(0.015);
  assert.equal(at.stopReason, 'complete');
  assert.equal(at.windowCostPerSucceededStill, 0.015);
  const above = await makeRun(0.016);
  assert.equal(above.stopReason, 'circuit');
  assert.equal(above.breakerStatus, 'aborted: cost per succeeded still $0.0160 exceeds $0.0150');
  assert.equal(above.windowCostPerSucceededStill, 0.016);
});

test('--no-abort disables all breakers', async () => {
  const books = Array.from({ length: 20 }, (_, i) => bookmark(`no-abort-b${i}`, [photo(`no-abort-p${i}`)]));
  const entries = books.map((_, i) => manifest(`tweet-no-abort-b${i}`, `no-abort-p${i}`, `/tmp/no-abort-${i}.jpg`));
  let calls = 0;
  const result = await runTasteClassify(optionsFor(books, entries, {
    store: new FakeStore(),
    noAbort: true,
    abortConsecutiveFailures: 1,
    abortFailureRate: 0.01,
    abortOffTopicShare: 0.01,
    expectedCostUsd: 0.001,
    abortStallSeconds: 1,
    engine: async () => {
      calls += 1;
      return { ok: false, failure: 'limit', error: 'closed', costUsd: 0.1 };
    },
  }));
  assert.equal(calls, 20);
  assert.equal(result.failed, 20);
  assert.equal(result.stopReason, 'complete');
  assert.equal(result.exitCode, 0);
});

test('stall breaker uses the injected clock while in-flight calls finish', async () => {
  const books = [bookmark('stall-b1', [photo('stall-p1')])];
  const entries = [manifest('tweet-stall-b1', 'stall-p1', '/tmp/stall.jpg')];
  let now = 0;
  const result = await runTasteClassify(optionsFor(books, entries, {
    store: new FakeStore(),
    clock: () => now,
    abortConsecutiveFailures: 0,
    abortFailureRate: 0,
    abortOffTopicShare: 0,
    expectedCostUsd: 0,
    abortStallSeconds: 1,
    engine: async () => {
      now = 2_000;
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { ok: true, record: baseRecord() };
    },
  }));
  assert.equal(result.stopReason, 'circuit');
  assert.match(result.breakerStatus, /^aborted: stall for /);
  assert.equal(result.tagged, 0);
});

test('single-writer lock rejects a second run and releases after completion', async () => {
  const previous = process.env.FT_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-taste-lock-'));
  process.env.FT_DATA_DIR = dir;
  try {
    const books = [bookmark('lock-b1', [photo('lock-p1')])];
    const entries = [manifest('tweet-lock-b1', 'lock-p1', '/tmp/lock.jpg')];
    const store = new FakeStore();
    const options: TasteClassifyOptions = optionsFor(books, entries, {
      store,
      abortConsecutiveFailures: 0,
      abortFailureRate: 0,
      abortOffTopicShare: 0,
      expectedCostUsd: 0,
      abortStallSeconds: 0,
      engine: async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { ok: true, record: baseRecord() };
      },
    });
    const first = runTasteClassify(options);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await runTasteClassify({ ...options, engine: () => ({ ok: true, record: baseRecord() }) });
    assert.equal(second.skippedDueToLock, true);
    assert.equal(second.lockPid, process.pid);
    assert.match(String(second.lockStartedAt), /T/);
    assert.equal((await first).tagged, 1);
    assert.equal(fs.existsSync(path.join(dir, 'taste-classify.lock')), false);
  } finally {
    if (previous === undefined) delete process.env.FT_DATA_DIR;
    else process.env.FT_DATA_DIR = previous;
  }
});

test('single-writer lock reclaims a dead pid', async () => {
  const previous = process.env.FT_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-taste-stale-lock-'));
  process.env.FT_DATA_DIR = dir;
  fs.writeFileSync(path.join(dir, 'taste-classify.lock'), JSON.stringify({ pid: 999999, startedAt: '2020-01-01T00:00:00.000Z', host: 'dead-host' }));
  try {
    const result = await runTasteClassify(optionsFor(
      [bookmark('stale-b1', [photo('stale-p1')])],
      [manifest('tweet-stale-b1', 'stale-p1', '/tmp/stale.jpg')],
      {
        store: new FakeStore(),
        abortConsecutiveFailures: 0,
        abortFailureRate: 0,
        abortOffTopicShare: 0,
        expectedCostUsd: 0,
        abortStallSeconds: 0,
        engine: async () => ({ ok: true, record: baseRecord() }),
      },
    ));
    assert.equal(result.tagged, 1);
    assert.equal(fs.existsSync(path.join(dir, 'taste-classify.lock')), false);
  } finally {
    if (previous === undefined) delete process.env.FT_DATA_DIR;
    else process.env.FT_DATA_DIR = previous;
  }
});

test('invalid result writes no row and remains on the next worklist', async () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const store = new FakeStore();
  const first = await runTasteClassify(optionsFor(books, entries, {
    store,
    engine: async () => ({ ok: false, failure: 'invalid', error: 'pairing mismatch' }),
  }));
  assert.equal(first.failed, 1);
  assert.equal(store.rows.length, 0);
  const second = buildWorklist(books as never, entries, { existingRows: store.rows });
  assert.equal(second.worklist.length, 1);
});

test('failed results retain clipped detail and print one stderr line', async () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const store = new FakeStore();
  const writes: string[] = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const detail = 'validation detail '.repeat(40);
    const result = await runTasteClassify(optionsFor(books, entries, {
      store,
      engine: async () => ({ ok: false, failure: 'invalid', error: detail }),
    }));
    assert.equal(result.failed, 1);
    assert.equal(store.results.length, 1);
    assert.equal(store.results[0]?.outcome, 'failed:invalid');
    assert.equal(store.results[0]?.detail?.length, 500);
    assert.equal(writes.length, 1);
    assert.equal(writes[0], `  ✗ tweet-b1-a failed:invalid: ${detail.slice(0, 500)}\n`);
  } finally {
    process.stderr.write = originalWrite;
  }
});

test('three failures produce a skip proposal without writing the skip file', async () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const store = new FakeStore();
  store.failures.set('tweet-b1-a', 2);
  const result = await runTasteClassify(optionsFor(books, entries, {
    store,
    engine: async () => ({ ok: false, failure: 'refused', error: 'content refusal' }),
  }));
  assert.equal(result.skipProposals.length, 1);
  assert.equal(result.skipProposals[0]?.path, '/tmp/tweet-b1-a.jpg');
});

test('unchanged store performs zero engine calls', async () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const store = new FakeStore();
  store.rows.push({ asset_key: 'tweet-b1-a', vocabulary_sha256: 'v1', lineage: 'arrival' });
  let calls = 0;
  const result = await runTasteClassify(optionsFor(books, entries, {
    store,
    engine: async () => { calls += 1; return { ok: true, record: baseRecord() }; },
  }));
  assert.equal(calls, 0);
  assert.equal(result.tagged, 0);
});

test('dry run returns counts and never invokes the engine', async () => {
  const books = [bookmark('b1', [photo('p1'), video('preview', [variant('mp4')])])];
  const entries = [
    manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg'),
    manifest('tweet-b1', 'preview', '/tmp/tweet-b1-cover.jpg'),
    manifest('tweet-b1', 'mp4', '/tmp/tweet-b1-clip.mp4'),
  ];
  let calls = 0;
  const result = await runTasteClassify(optionsFor(books, entries, {
    dryRun: true,
    engine: async () => { calls += 1; return { ok: true, record: baseRecord() }; },
  }));
  assert.equal(result.dryRun, true);
  assert.equal(result.worklistCounts.stills, 1);
  assert.equal(result.worklistCounts.videos, 0);
  assert.equal(result.worklistCounts.parkedVideos, 1);
  assert.equal(calls, 0);
});

test('explicit assets report keys absent from the manifest as unknown', () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const result = buildWorklist(books as never, entries, { assets: ['missing-key'] });
  assert.deepEqual(result.requestedUnresolved, [{ assetKey: 'missing-key', reason: 'unknown' }]);
  assert.equal(result.requestedCounts.unknown, 1);
});

test('explicit assets report a skip-list match as skipped', () => {
  const books = [bookmark('b1', [photo('p1')])];
  const entries = [manifest('tweet-b1', 'p1', '/tmp/tweet-b1-a.jpg')];
  const result = buildWorklist(books as never, entries, {
    assets: ['tweet-b1-a'],
    skipList: [{ path: '/tmp/tweet-b1-a.jpg', reason: 'refused', date: '2026-01-01' }],
  });
  assert.deepEqual(result.requestedUnresolved, [{ assetKey: 'tweet-b1-a', reason: 'skipped' }]);
  assert.equal(result.requestedCounts.skipped, 1);
});

test('classify-taste skips while another ft writer (sync) holds the writer lock', async () => {
  const previous = process.env.FT_DATA_DIR;
  const previousWait = process.env.FT_WRITER_LOCK_WAIT_SECONDS;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-taste-writer-lock-'));
  process.env.FT_DATA_DIR = dir;
  process.env.FT_WRITER_LOCK_WAIT_SECONDS = '0';
  fs.writeFileSync(path.join(dir, 'writer.lock'), JSON.stringify({ pid: process.ppid, command: 'sync', startedAt: '2026-11-17T07:00:00.000Z', host: 'test' }));
  let engineCalls = 0;
  try {
    const result = await runTasteClassify(optionsFor(
      [bookmark('wl-b1', [photo('wl-p1')])],
      [manifest('tweet-wl-b1', 'wl-p1', '/tmp/wl.jpg')],
      {
        store: new FakeStore(),
        abortConsecutiveFailures: 0,
        abortFailureRate: 0,
        abortOffTopicShare: 0,
        expectedCostUsd: 0,
        abortStallSeconds: 0,
        engine: async () => { engineCalls += 1; return { ok: true, record: baseRecord() }; },
      },
    ));
    assert.equal(result.skippedDueToLock, true);
    assert.equal(result.lockPid, process.ppid);
    assert.equal(engineCalls, 0);
    assert.equal(fs.existsSync(path.join(dir, 'taste-classify.lock')), false, 'the taste lock is released on skip');
  } finally {
    if (previous === undefined) delete process.env.FT_DATA_DIR;
    else process.env.FT_DATA_DIR = previous;
    if (previousWait === undefined) delete process.env.FT_WRITER_LOCK_WAIT_SECONDS;
    else process.env.FT_WRITER_LOCK_WAIT_SECONDS = previousWait;
  }
});

test('classify-taste --dry-run is not blocked by another ft writer', async () => {
  const previous = process.env.FT_DATA_DIR;
  const previousWait = process.env.FT_WRITER_LOCK_WAIT_SECONDS;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-taste-dryrun-lock-'));
  process.env.FT_DATA_DIR = dir;
  process.env.FT_WRITER_LOCK_WAIT_SECONDS = '0';
  fs.writeFileSync(path.join(dir, 'writer.lock'), JSON.stringify({ pid: process.ppid, command: 'sync', startedAt: '2026-11-17T07:00:00.000Z', host: 'test' }));
  try {
    const result = await runTasteClassify(optionsFor(
      [bookmark('dr-b1', [photo('dr-p1')])],
      [manifest('tweet-dr-b1', 'dr-p1', '/tmp/dr.jpg')],
      { store: new FakeStore(), dryRun: true, engine: async () => ({ ok: true, record: baseRecord() }) },
    ));
    assert.notEqual(result.skippedDueToLock, true);
    assert.equal(result.worklistCounts.stills, 1);
  } finally {
    if (previous === undefined) delete process.env.FT_DATA_DIR;
    else process.env.FT_DATA_DIR = previous;
    if (previousWait === undefined) delete process.env.FT_WRITER_LOCK_WAIT_SECONDS;
    else process.env.FT_WRITER_LOCK_WAIT_SECONDS = previousWait;
  }
});

test('sync --classify: the taste pass runs inside the sync writer lock without waiting', async () => {
  const { acquireWriterLock } = await import('../src/writer-lock.js');
  const previous = process.env.FT_DATA_DIR;
  const previousWait = process.env.FT_WRITER_LOCK_WAIT_SECONDS;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-sync-classify-lock-'));
  process.env.FT_DATA_DIR = `${dir}/`;
  process.env.FT_WRITER_LOCK_WAIT_SECONDS = '0';
  const outer = await acquireWriterLock({ dir, command: 'sync', waitMs: 0 });
  try {
    assert.equal(outer.acquired, true);
    const result = await runTasteClassify(optionsFor(
      [bookmark('sc-b1', [photo('sc-p1')])],
      [manifest('tweet-sc-b1', 'sc-p1', '/tmp/sc.jpg')],
      {
        store: new FakeStore(),
        dbPath: path.join(dir, '.', 'bookmarks.db'),
        abortConsecutiveFailures: 0,
        abortFailureRate: 0,
        abortOffTopicShare: 0,
        expectedCostUsd: 0,
        abortStallSeconds: 0,
        engine: async () => ({ ok: true, record: baseRecord() }),
      },
    ));
    assert.notEqual(result.skippedDueToLock, true);
    assert.equal(result.tagged, 1);
    assert.ok(fs.existsSync(path.join(dir, 'writer.lock')), 'the outer sync still holds the lock');
  } finally {
    if (outer.acquired) outer.lock.release();
    if (previous === undefined) delete process.env.FT_DATA_DIR;
    else process.env.FT_DATA_DIR = previous;
    if (previousWait === undefined) delete process.env.FT_WRITER_LOCK_WAIT_SECONDS;
    else process.env.FT_WRITER_LOCK_WAIT_SECONDS = previousWait;
  }
});
