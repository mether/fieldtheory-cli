/** Import the pre-fork taste corpus into Field Theory's taste store.
 *
 * The crosswalk is the identity boundary: corpus paths are retained only in
 * the corpus record, while the store key is derived from the downloaded
 * manifest path.  Missing media files do not invalidate a trusted corpus tag;
 * the import reports those rows as unmatched so the caller can investigate.
 */

import fs from 'node:fs';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { bookmarkMediaManifestPath, twitterBookmarksCachePath, twitterBookmarksIndexPath } from './paths.js';
import { openDb } from './db.js';
import { ensureTasteSchema } from './bookmarks-db.js';
import {
  flushTasteStore,
  upsertRows,
  type TasteRowInput,
} from './taste-store.js';

export interface TasteImportOptions {
  crosswalkPath: string;
  corpusPath: string;
  dbPath?: string;
  manifestPath?: string;
  bookmarksPath?: string;
}

export interface TasteImportResult {
  imported: number;
  skipped: number;
  unmatched: number;
}

interface CrosswalkEntry {
  tweet_id?: unknown;
  bookmark_id?: unknown;
  source_url?: unknown;
  local_path?: unknown;
  media_kind?: unknown;
  [key: string]: unknown;
}

interface CorpusRecord {
  image_path?: unknown;
  [key: string]: unknown;
}

interface ManifestEntry {
  tweetId?: unknown;
  tweet_id?: unknown;
  sourceUrl?: unknown;
  source_url?: unknown;
  localPath?: unknown;
  local_path?: unknown;
  status?: unknown;
  [key: string]: unknown;
}

interface MediaObject {
  type?: unknown;
  url?: unknown;
  mediaUrl?: unknown;
  previewUrl?: unknown;
  videoVariants?: unknown;
  variants?: unknown;
  [key: string]: unknown;
}

interface BookmarkSource {
  tweetId: string;
  mediaObjects: MediaObject[];
}

interface CrosswalkRow {
  imagePath: string;
  entry: CrosswalkEntry;
  assetKey: string;
}

const CORPUS_ONLY_FIELDS = new Set([
  'image_path',
  'tweet_id',
  'label',
  'tier',
  'palette_hex',
  'theme',
  'saved_for',
  'source_path',
]);

function stringValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function field(entry: Record<string, unknown>, snake: string, camel: string): unknown {
  return entry[snake] ?? entry[camel];
}

async function readJson(filePath: string, label: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    throw new Error(`Could not read ${label} ${filePath}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(`Invalid ${label} JSON ${filePath}: ${(error as Error).message}`);
  }
}

async function readJsonLines(filePath: string): Promise<Record<string, unknown>[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return [];
  }
  const rows: Record<string, unknown>[] = [];
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch (error) {
      throw new Error(`Invalid bookmarks JSON on line ${index + 1}: ${(error as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid bookmarks row on line ${index + 1}.`);
    }
    rows.push(parsed as Record<string, unknown>);
  }
  return rows;
}

function assetKeyForPath(localPath: string): string {
  const base = path.basename(localPath);
  const extension = path.extname(base);
  return extension ? base.slice(0, -extension.length) : base;
}

function mediaUrl(media: MediaObject): string | undefined {
  return stringValue(media.previewUrl) ?? stringValue(media.url) ?? stringValue(media.mediaUrl);
}

function variantUrls(media: MediaObject): string[] {
  const variants = Array.isArray(media.videoVariants)
    ? media.videoVariants
    : Array.isArray(media.variants) ? media.variants : [];
  return variants
    .filter((variant): variant is Record<string, unknown> => (
      Boolean(variant) && typeof variant === 'object' && !Array.isArray(variant)
    ))
    .map((variant) => stringValue(variant.url))
    .filter((url): url is string => Boolean(url));
}

function mediaObjects(value: unknown): MediaObject[] {
  if (Array.isArray(value)) {
    return value.filter((media): media is MediaObject => (
      Boolean(media) && typeof media === 'object' && !Array.isArray(media)
    ));
  }
  return [];
}

function photoObjects(value: unknown): MediaObject[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((url): MediaObject => ({ type: 'photo', url }))
    .filter((media) => Boolean(stringValue(media.url)));
}

function bookmarkSources(bookmark: Record<string, unknown>): BookmarkSource[] {
  const sources: BookmarkSource[] = [];
  const tweetId = stringValue(bookmark.tweetId) ?? stringValue(bookmark.tweet_id);
  if (tweetId) {
    const objects = mediaObjects(bookmark.mediaObjects ?? bookmark.media_objects);
    const fallback = objects.length > 0
      ? objects
      : photoObjects(bookmark.media);
    sources.push({ tweetId, mediaObjects: fallback });
  }

  const quoted = bookmark.quotedTweet ?? bookmark.quoted_tweet;
  if (quoted && typeof quoted === 'object' && !Array.isArray(quoted)) {
    const quotedRecord = quoted as Record<string, unknown>;
    const quotedId = stringValue(quotedRecord.id)
      ?? stringValue(quotedRecord.tweetId)
      ?? stringValue(quotedRecord.tweet_id);
    if (quotedId) {
      const objects = mediaObjects(quotedRecord.mediaObjects ?? quotedRecord.media_objects);
      const fallback = objects.length > 0
        ? objects
        : photoObjects(quotedRecord.media);
      sources.push({ tweetId: quotedId, mediaObjects: fallback });
    }
  }
  return sources;
}

function identity(tweetId: string, sourceUrl: string): string {
  return `${tweetId}\u0000${sourceUrl}`;
}

function manifestIdentities(value: unknown): Set<string> {
  const entries: unknown[] = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && !Array.isArray(value)
      && Array.isArray((value as Record<string, unknown>).entries)
      ? (value as Record<string, unknown>).entries as unknown[]
      : [];
  const identities = new Set<string>();
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as ManifestEntry;
    const tweetId = stringValue(field(entry, 'tweet_id', 'tweetId'));
    const sourceUrl = stringValue(field(entry, 'source_url', 'sourceUrl'));
    if (tweetId && sourceUrl && entry.status === 'downloaded') identities.add(identity(tweetId, sourceUrl));
  }
  return identities;
}

/**
 * Build preview -> clip asset-key relations from the media object that owns
 * both manifest entries.  A bookmark can carry ordinary stills next to a
 * video; URL ownership keeps those stills from being mistaken for covers.
 */
function coverRelations(
  bookmarks: Record<string, unknown>[],
  crosswalkByIdentity: Map<string, string>,
  downloadedManifest: Set<string>,
): Map<string, string> {
  const relations = new Map<string, string>();
  for (const bookmark of bookmarks) {
    for (const source of bookmarkSources(bookmark)) {
      for (const media of source.mediaObjects) {
        if (media.type !== 'video' && media.type !== 'animated_gif') continue;
        const previewUrl = mediaUrl(media);
        if (!previewUrl) continue;
        const previewIdentity = identity(source.tweetId, previewUrl);
        const previewKey = crosswalkByIdentity.get(previewIdentity);
        if (!previewKey || !downloadedManifest.has(previewIdentity)) continue;
        for (const variantUrl of variantUrls(media)) {
          const clipIdentity = identity(source.tweetId, variantUrl);
          const clipKey = crosswalkByIdentity.get(clipIdentity);
          if (!clipKey || !downloadedManifest.has(clipIdentity)) continue;
          // Legacy rows describe the preview itself, so cover_of points at
          // the clip row.  The arrival worklist uses the inverse relation;
          // downstream readers accept both forms during migration.
          relations.set(previewKey, clipKey);
          break;
        }
      }
    }
  }
  return relations;
}

function corpusTags(record: CorpusRecord): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => !CORPUS_ONLY_FIELDS.has(key)),
  );
}

async function existingTasteRows(dbPath: string): Promise<Map<string, string | null>> {
  const db = await openDb(dbPath);
  try {
    ensureTasteSchema(db);
    const rows = db.exec('SELECT asset_key, lineage FROM bookmark_media_taste');
    const existing = new Map<string, string | null>();
    for (const row of rows[0]?.values ?? []) {
      if (typeof row[0] !== 'string') continue;
      existing.set(row[0], typeof row[1] === 'string' ? row[1] : null);
    }
    return existing;
  } finally {
    db.close();
  }
}

/** Import the committed corpus without replacing arrival-time rows. */
export async function runTasteImport(options: TasteImportOptions): Promise<TasteImportResult> {
  if (!options || typeof options !== 'object') throw new Error('Taste import options are required.');
  const crosswalkValue = await readJson(options.crosswalkPath, 'crosswalk');
  const corpusValue = await readJson(options.corpusPath, 'corpus');
  if (!crosswalkValue || typeof crosswalkValue !== 'object' || Array.isArray(crosswalkValue)) {
    throw new Error(`Crosswalk must be an object keyed by image_path: ${options.crosswalkPath}`);
  }
  if (!Array.isArray(corpusValue)) {
    throw new Error(`Corpus must be a list of records: ${options.corpusPath}`);
  }

  const corpusByPath = new Map<string, CorpusRecord>();
  for (const raw of corpusValue) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const record = raw as CorpusRecord;
    const imagePath = stringValue(record.image_path);
    if (imagePath) corpusByPath.set(imagePath, record);
  }

  const crosswalkByIdentity = new Map<string, string>();
  const crosswalkRows: CrosswalkRow[] = [];
  for (const [rawImagePath, rawEntry] of Object.entries(crosswalkValue as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      crosswalkRows.push({ imagePath: rawImagePath, entry: {}, assetKey: '' });
      continue;
    }
    const entry = rawEntry as CrosswalkEntry;
    const localPath = stringValue(entry.local_path ?? entry.localPath);
    if (!localPath) {
      crosswalkRows.push({ imagePath: rawImagePath, entry, assetKey: '' });
      continue;
    }
    const assetKey = assetKeyForPath(localPath);
    crosswalkRows.push({ imagePath: rawImagePath, entry, assetKey });
    const tweetId = stringValue(entry.tweet_id ?? entry.tweetId);
    const sourceUrl = stringValue(entry.source_url ?? entry.sourceUrl);
    if (tweetId && sourceUrl && !crosswalkByIdentity.has(identity(tweetId, sourceUrl))) {
      crosswalkByIdentity.set(identity(tweetId, sourceUrl), assetKey);
    }
  }

  let downloadedManifest = new Set<string>();
  const manifestPath = options.manifestPath ?? bookmarkMediaManifestPath();
  if (fs.existsSync(manifestPath)) {
    downloadedManifest = manifestIdentities(await readJson(manifestPath, 'media manifest'));
  }
  const bookmarksPath = options.bookmarksPath ?? twitterBookmarksCachePath();
  const bookmarks = fs.existsSync(bookmarksPath) ? await readJsonLines(bookmarksPath) : [];
  const covers = coverRelations(bookmarks, crosswalkByIdentity, downloadedManifest);

  const dbPath = options.dbPath ?? twitterBookmarksIndexPath();
  // If another caller has buffered arrival rows, make them visible before the
  // identity check.  This keeps the arrival-protection rule true in-process.
  flushTasteStore();
  const existing = await existingTasteRows(dbPath);
  const rows: TasteRowInput[] = [];
  let skipped = 0;
  let unmatched = 0;

  const rowsByAsset = new Map<string, CrosswalkRow[]>();
  for (const row of crosswalkRows) {
    if (!row.assetKey) {
      unmatched += 1;
      continue;
    }
    rowsByAsset.set(row.assetKey, [...(rowsByAsset.get(row.assetKey) ?? []), row]);
  }
  const twins: Array<{ asset_key: string; kept: string; dropped: string }> = [];

  for (const [assetKey, groupedRows] of rowsByAsset) {
    const sortedRows = [...groupedRows].sort((a, b) => a.imagePath.localeCompare(b.imagePath));
    const [{ imagePath, entry }] = sortedRows;
    for (const duplicate of sortedRows.slice(1)) {
      twins.push({ asset_key: assetKey, kept: imagePath, dropped: duplicate.imagePath });
    }
    const record = corpusByPath.get(imagePath);
    if (!record) {
      unmatched += 1;
      continue;
    }
    const localPath = stringValue(entry.local_path ?? entry.localPath)!;
    // The crosswalk is trusted by byte hash.  A missing local file is still a
    // valid legacy tag, but is surfaced through the import summary.
    if (!fs.existsSync(localPath)) unmatched += 1;
    if (existing.has(assetKey)) {
      skipped += 1;
      continue;
    }
    rows.push({
      asset_key: assetKey,
      bookmark_id: stringValue(entry.bookmark_id ?? entry.bookmarkId) ?? null,
      tweet_id: stringValue(entry.tweet_id ?? entry.tweetId)
        ?? stringValue(record.tweet_id) ?? null,
      source_url: stringValue(entry.source_url ?? entry.sourceUrl) ?? null,
      local_path: localPath,
      media_kind: stringValue(entry.media_kind ?? entry.mediaKind)
        ?? stringValue(record.media_kind) ?? 'still',
      cover_of: covers.get(assetKey) ?? null,
      record_json: JSON.stringify(corpusTags(record)),
      vocabulary_sha256: null,
      prompt_sha256: null,
      lineage: 'legacy',
    });
    existing.set(assetKey, 'legacy');
  }

  if (twins.length > 0) {
    fs.writeFileSync(
      '/tmp/ft-taste-import-twins.json',
      `${JSON.stringify(twins.sort((a, b) => a.asset_key.localeCompare(b.asset_key) || a.dropped.localeCompare(b.dropped)), null, 2)}\n`,
      'utf8',
    );
  }

  if (rows.length > 0) await upsertRows(rows, { dbPath });
  // Import is a durability boundary even when all rows were skipped.
  flushTasteStore();
  return { imported: rows.length, skipped, unmatched };
}
