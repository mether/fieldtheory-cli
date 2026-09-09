import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { closeTasteStore, upsertRows } from '../src/taste-store.js';
import { runTasteImport } from '../src/taste-import.js';

interface FixturePaths {
  root: string;
  crosswalk: string;
  corpus: string;
  manifest: string;
  bookmarks: string;
  db: string;
}

async function fixture(
  crosswalk: Record<string, unknown>,
  corpus: Record<string, unknown>[],
  options: { manifest?: unknown; bookmarks?: Record<string, unknown>[] } = {},
): Promise<FixturePaths> {
  const root = await mkdtemp(path.join(tmpdir(), 'ft-taste-import-'));
  const paths: FixturePaths = {
    root,
    crosswalk: path.join(root, 'asset-crosswalk.json'),
    corpus: path.join(root, 'taste-corpus.json'),
    manifest: path.join(root, 'media-manifest.json'),
    bookmarks: path.join(root, 'bookmarks.jsonl'),
    db: path.join(root, 'bookmarks.db'),
  };
  await writeFile(paths.crosswalk, JSON.stringify(crosswalk));
  await writeFile(paths.corpus, JSON.stringify(corpus));
  await writeFile(paths.manifest, JSON.stringify(options.manifest ?? { entries: [] }));
  await writeFile(
    paths.bookmarks,
    (options.bookmarks ?? []).map((bookmark) => JSON.stringify(bookmark)).join('\n')
      + ((options.bookmarks ?? []).length ? '\n' : ''),
  );
  return paths;
}

function importOptions(paths: FixturePaths) {
  return {
    crosswalkPath: paths.crosswalk,
    corpusPath: paths.corpus,
    dbPath: paths.db,
    manifestPath: paths.manifest,
    bookmarksPath: paths.bookmarks,
  };
}

async function rows(paths: FixturePaths): Promise<Record<string, unknown>[]> {
  closeTasteStore();
  const db = await openDb(paths.db);
  try {
    const result = db.exec(
      'SELECT asset_key, bookmark_id, tweet_id, source_url, local_path, media_kind, cover_of, record_json, vocabulary_sha256, prompt_sha256, lineage FROM bookmark_media_taste ORDER BY asset_key',
    );
    return (result[0]?.values ?? []).map((row) => ({
      asset_key: row[0],
      bookmark_id: row[1],
      tweet_id: row[2],
      source_url: row[3],
      local_path: row[4],
      media_kind: row[5],
      cover_of: row[6],
      record_json: row[7],
      vocabulary_sha256: row[8],
      prompt_sha256: row[9],
      lineage: row[10],
    }));
  } finally {
    db.close();
  }
}

function corpusRecord(imagePath: string, tweetId = 'tweet-1'): Record<string, unknown> {
  return {
    image_path: imagePath,
    tweet_id: tweetId,
    label: 'accepted',
    surface_type: 'landing_web',
    palette: 'dark_neutral',
    motifs: ['none'],
    notes: 'A fixture tag',
    relevance: 'design_relevant',
    tier: 'canonical',
    palette_hex: ['#000000'],
    theme: 'dark',
    saved_for: ['whole'],
    source_path: 'curated-ui/example.mp4',
  };
}

test('a crosswalk row imports its corpus tag fields as a legacy row', async () => {
  const localPath = path.join(tmpdir(), `fixture-${Date.now()}-one.jpg`);
  await writeFile(localPath, 'fixture');
  const paths = await fixture(
    {
      'curated-ui/example.jpg': {
        tweet_id: 'tweet-1',
        bookmark_id: 'bookmark-1',
        source_url: 'https://img.test/one.jpg',
        local_path: localPath,
        media_kind: 'still',
      },
    },
    [corpusRecord('curated-ui/example.jpg')],
  );
  try {
    const result = await runTasteImport(importOptions(paths));
    assert.deepEqual(result, { imported: 1, skipped: 0, unmatched: 0 });
    const [row] = await rows(paths);
    assert.ok(row);
    assert.equal(row.asset_key, path.basename(localPath, path.extname(localPath)));
    assert.equal(row.bookmark_id, 'bookmark-1');
    assert.equal(row.tweet_id, 'tweet-1');
    assert.equal(row.source_url, 'https://img.test/one.jpg');
    assert.equal(row.media_kind, 'still');
    assert.equal(row.lineage, 'legacy');
    assert.equal(row.vocabulary_sha256, null);
    assert.equal(row.prompt_sha256, null);
    assert.deepEqual(JSON.parse(String(row.record_json)), {
      surface_type: 'landing_web',
      palette: 'dark_neutral',
      motifs: ['none'],
      notes: 'A fixture tag',
      relevance: 'design_relevant',
    });
  } finally {
    closeTasteStore();
    fs.rmSync(paths.root, { recursive: true, force: true });
    fs.rmSync(localPath, { force: true });
  }
});

test('an arrival row is never overwritten and is counted as skipped', async () => {
  const localPath = path.join(tmpdir(), `fixture-${Date.now()}-arrival.jpg`);
  await writeFile(localPath, 'fixture');
  const paths = await fixture(
    {
      'curated-ui/example.jpg': {
        tweet_id: 'tweet-1',
        bookmark_id: 'bookmark-1',
        source_url: 'https://img.test/arrival.jpg',
        local_path: localPath,
        media_kind: 'still',
      },
    },
    [corpusRecord('curated-ui/example.jpg')],
  );
  try {
    await upsertRows([{
      asset_key: path.basename(localPath, path.extname(localPath)),
      bookmark_id: 'bookmark-1',
      tweet_id: 'tweet-1',
      source_url: 'https://img.test/arrival.jpg',
      local_path: localPath,
      media_kind: 'still',
      record_json: JSON.stringify({ surface_type: 'other', relevance: 'off_topic' }),
      lineage: 'arrival',
      vocabulary_sha256: 'v1',
      prompt_sha256: 'p1',
    }], { dbPath: paths.db, threshold: 1 });
    const result = await runTasteImport(importOptions(paths));
    assert.deepEqual(result, { imported: 0, skipped: 1, unmatched: 0 });
    const [row] = await rows(paths);
    assert.equal(row?.lineage, 'arrival');
    assert.deepEqual(JSON.parse(String(row?.record_json)), { surface_type: 'other', relevance: 'off_topic' });
  } finally {
    closeTasteStore();
    fs.rmSync(paths.root, { recursive: true, force: true });
    fs.rmSync(localPath, { force: true });
  }
});

test('a missing local path still imports its trusted tag and is flagged', async () => {
  const localPath = path.join(tmpdir(), `fixture-${Date.now()}-missing.jpg`);
  const paths = await fixture(
    {
      'curated-ui/missing.jpg': {
        tweet_id: 'tweet-1',
        bookmark_id: 'bookmark-1',
        source_url: 'https://img.test/missing.jpg',
        local_path: localPath,
        media_kind: 'still',
      },
    },
    [corpusRecord('curated-ui/missing.jpg')],
  );
  try {
    const result = await runTasteImport(importOptions(paths));
    assert.deepEqual(result, { imported: 1, skipped: 0, unmatched: 1 });
    assert.equal((await rows(paths)).length, 1);
  } finally {
    closeTasteStore();
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

test('re-running the import is idempotent', async () => {
  const localPath = path.join(tmpdir(), `fixture-${Date.now()}-repeat.jpg`);
  await writeFile(localPath, 'fixture');
  const paths = await fixture(
    {
      'curated-ui/repeat.jpg': {
        tweet_id: 'tweet-1',
        bookmark_id: 'bookmark-1',
        source_url: 'https://img.test/repeat.jpg',
        local_path: localPath,
        media_kind: 'still',
      },
    },
    [corpusRecord('curated-ui/repeat.jpg')],
  );
  try {
    assert.deepEqual(await runTasteImport(importOptions(paths)), { imported: 1, skipped: 0, unmatched: 0 });
    assert.deepEqual(await runTasteImport(importOptions(paths)), { imported: 0, skipped: 1, unmatched: 0 });
    assert.equal((await rows(paths)).length, 1);
  } finally {
    closeTasteStore();
    fs.rmSync(paths.root, { recursive: true, force: true });
    fs.rmSync(localPath, { force: true });
  }
});

test('a video media object links its preview still to the imported clip', async () => {
  const previewPath = path.join(tmpdir(), `fixture-${Date.now()}-cover.jpg`);
  const clipPath = path.join(tmpdir(), `fixture-${Date.now()}-clip.mp4`);
  await writeFile(previewPath, 'preview');
  await writeFile(clipPath, 'clip');
  const previewUrl = 'https://img.test/video-preview.jpg';
  const clipUrl = 'https://video.test/video.mp4';
  const paths = await fixture(
    {
      'curated-ui/video-cover.jpg': {
        tweet_id: 'tweet-video',
        bookmark_id: 'bookmark-video',
        source_url: previewUrl,
        local_path: previewPath,
        media_kind: 'still',
      },
      'taste/frames/video.poster.png': {
        tweet_id: 'tweet-video',
        bookmark_id: 'bookmark-video',
        source_url: clipUrl,
        local_path: clipPath,
        media_kind: 'video',
      },
    },
    [
      corpusRecord('curated-ui/video-cover.jpg', 'tweet-video'),
      { ...corpusRecord('taste/frames/video.poster.png', 'tweet-video'), media_kind: 'video' },
    ],
    {
      manifest: {
        entries: [
          { tweetId: 'tweet-video', sourceUrl: previewUrl, localPath: previewPath, status: 'downloaded' },
          { tweetId: 'tweet-video', sourceUrl: clipUrl, localPath: clipPath, status: 'downloaded' },
        ],
      },
      bookmarks: [{
        id: 'bookmark-video',
        tweetId: 'tweet-video',
        mediaObjects: [{ type: 'video', url: previewUrl, videoVariants: [{ url: clipUrl, bitrate: 100 }] }],
      }],
    },
  );
  try {
    const result = await runTasteImport(importOptions(paths));
    assert.deepEqual(result, { imported: 2, skipped: 0, unmatched: 0 });
    const imported = await rows(paths);
    const cover = imported.find((row) => row.media_kind === 'still');
    assert.equal(cover?.cover_of, path.basename(clipPath, path.extname(clipPath)));
  } finally {
    closeTasteStore();
    fs.rmSync(paths.root, { recursive: true, force: true });
    fs.rmSync(previewPath, { force: true });
    fs.rmSync(clipPath, { force: true });
  }
});

