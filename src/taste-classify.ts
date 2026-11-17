/**
 * Arrival-time taste worklist and resumable tagging loop.
 *
 * The media manifest is deliberately joined on tweetId + sourceUrl.  A
 * source URL alone is not an identity: the same mp4 can be attached to two
 * tweets, and quoted-tweet rows keep the bookmarking tweet's bookmarkId.
 */

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { bookmarkMediaManifestPath, bookmarkFramesDir, dataDir, twitterBookmarksCachePath, twitterBookmarksIndexPath } from './paths.js';
import { readJson, readJsonLines } from './fs.js';
import { openDb } from './db.js';
import { acquireWriterLock, writerLockWaitMs } from './writer-lock.js';
import { ensureTasteSchema } from './bookmarks-db.js';
import {
  configureTasteStore,
  flushTasteStore,
  appendAttempt as defaultAppendAttempt,
  appendResult as defaultAppendResult,
  reconcileAttempts as defaultReconcileAttempts,
  upsertRows as defaultUpsertRows,
  type AttemptsReconciliation,
  type TasteRowInput,
} from './taste-store.js';
import {
  extractFrames as defaultExtractFrames,
  type FrameExtractionOptions,
  type FrameExtractionResult,
} from './taste-frames.js';
import {
  formatTasteValue,
  loadTasteContract,
  TasteValidationError,
  type JsonObject,
  type LoadedTasteContract,
  type MediaKind,
  type TasteValidationErrorDetails,
  type TasteValidationResult,
} from './taste-contract.js';
import {
  isCodexStartupFailure,
  runVisionCall as defaultRunVisionCall,
  VISION_RETRY_BACKOFF_MS,
  type VisionEngineName,
  type VisionFailureClass,
  type VisionMediaEntry,
  type VisionOutputSchemaState,
  type VisionUsage,
  type VisionValidationError,
} from './vision-engine.js';
import type { ResolvedEngine } from './engine.js';
import type { BookmarkMediaObject, BookmarkRecord, QuotedTweetSnapshot } from './types.js';

const FAILURE_CIRCUIT = 5;
const FAILURE_WINDOW = 40;
const FAILURE_WINDOW_MINIMUM = 20;
const DEFAULT_ABORT_CONSECUTIVE_FAILURES = 5;
const DEFAULT_ABORT_FAILURE_RATE = 0.25;
const DEFAULT_ABORT_STALL_SECONDS = 900;
const DEFAULT_EXPECTED_COST_USD = 0.005;
const DEFAULT_ABORT_OFF_TOPIC_SHARE = 0.5;
const DEFAULT_MAX_ASSETS = 200;
const DEFAULT_MAX_COST_USD = 5.00;

export const DEFAULT_TASTE_ENGINE = 'codex';
export const DEFAULT_TASTE_MODEL = 'gpt-5.6-luna';
export const DEFAULT_TASTE_EFFORT = 'medium';

export interface TasteManifestEntry {
  bookmarkId?: string;
  bookmark_id?: string;
  tweetId?: string;
  tweet_id?: string;
  sourceUrl?: string;
  source_url?: string;
  localPath?: string;
  local_path?: string;
  contentType?: string;
  content_type?: string;
  status?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface TasteManifest {
  entries: TasteManifestEntry[];
  [key: string]: unknown;
}

export interface TasteSkipEntry {
  path: string;
  reason: string;
  date: string;
}

export interface TasteWorklistEntry extends VisionMediaEntry {
  assetKey: string;
  asset_key: string;
  bookmarkId: string;
  bookmark_id: string;
  tweetId: string;
  tweet_id: string;
  sourceUrl: string;
  source_url: string;
  localPath: string;
  local_path: string;
  mediaKind: MediaKind;
  media_kind: MediaKind;
  coverOf?: string;
  cover_of?: string;
  pendingMp4?: boolean;
  pending_mp4?: boolean;
  caption: string;
  quoted: boolean;
  /** True for the fallback preview, so the next successful mp4 download wins. */
  pendingMp4Reason?: string;
}

export interface ExistingTasteRow {
  asset_key?: string;
  assetKey?: string;
  vocabulary_sha256?: string | null;
  vocabularyHash?: string | null;
  vocabularySha256?: string | null;
  lineage?: string | null;
  local_path?: string | null;
  localPath?: string | null;
  pending_mp4?: number | boolean | null;
  pendingMp4?: number | boolean | null;
  [key: string]: unknown;
}

export interface BuildWorklistOptions {
  vocabularyHash?: string | null;
  retagStale?: boolean;
  retagLegacy?: boolean;
  /** Include downloaded video clips; stills are the default arrival pass. */
  includeVideo?: boolean;
  assets?: string[];
  skipList?: TasteSkipEntry[];
  skipEntries?: TasteSkipEntry[];
  existingRows?: Iterable<ExistingTasteRow> | Map<string, ExistingTasteRow>;
  tasteRows?: Iterable<ExistingTasteRow> | Map<string, ExistingTasteRow>;
  rows?: Iterable<ExistingTasteRow> | Map<string, ExistingTasteRow>;
}

export interface WorklistCounts {
  stills: number;
  videos: number;
  /** Downloaded clips held out by the stills-only default. */
  parkedVideos: number;
  pendingMp4: number;
  quoted: number;
  skippedProfile: number;
}

export type RequestedAssetReason =
  | 'skipped'
  | 'legacy-kept'
  | 'stale-kept'
  | 'current'
  | 'parked-video-poster'
  | 'parked-video'
  | 'not-downloaded'
  | 'unknown';

export interface RequestedAssetUnresolved {
  assetKey: string;
  reason: RequestedAssetReason;
  mappedTo?: string;
}

export interface RequestedAssetCounts {
  worklisted: number;
  skipped: number;
  legacyKept: number;
  staleKept: number;
  current: number;
  parkedVideoPosters: number;
  parkedVideos: number;
  notDownloaded: number;
  unknown: number;
}

export interface WorklistResult {
  worklist: TasteWorklistEntry[];
  stale: number;
  skipped: number;
  profileSkipped: number;
  counts: WorklistCounts;
  /** Requested asset keys that were not added to the worklist, with reasons. */
  requestedUnresolved: RequestedAssetUnresolved[];
  /** Exactly-one bucket counts for the explicit asset request, when present. */
  requestedCounts: RequestedAssetCounts;
  /** Every key present in the manifest, including assets filtered by status. */
  knownAssetKeys: string[];
  /** Make the result convenient to consume as an iterable in small scripts. */
  [Symbol.iterator](): IterableIterator<TasteWorklistEntry>;
}

interface BuildWorklistInput extends BuildWorklistOptions {
  bookmarks: BookmarkRecord[];
  manifest: TasteManifest | TasteManifestEntry[];
}

interface NormalizedMediaSource {
  tweetId: string;
  tweetUrl: string;
  text: string;
  mediaObjects: BookmarkMediaObject[];
  quoted: boolean;
}

interface CandidateManifest {
  entry: TasteManifestEntry;
  assetKey: string;
}

interface StorePort {
  upsertRows?: (rows: TasteRowInput[], options?: Record<string, unknown>) => Promise<unknown> | unknown;
  appendAttempt?: (assetKey: string, hashes: Record<string, string | null>) => Promise<void> | void;
  appendResult?: (
    assetKey: string,
    outcome: string,
    costUsd?: number | null,
    detail?: string | null,
    usage?: VisionUsage | null,
    repairAttempts?: number,
    repairReason?: string | null,
    normalised?: string[] | null,
    retryReason?: string | null,
  ) => Promise<void> | void;
  reconcileAttempts?: () => Promise<AttemptsReconciliation> | AttemptsReconciliation;
  allRows?: () => Promise<ExistingTasteRow[]> | ExistingTasteRow[];
  rows?: () => Promise<ExistingTasteRow[]> | ExistingTasteRow[];
  staleAssets?: (vocabularyHash: string) => Promise<ExistingTasteRow[]> | ExistingTasteRow[];
  untaggedAssets?: (candidates: unknown[], vocabularyHash: string) => Promise<unknown[]> | unknown[];
  flush?: () => Promise<void> | void;
}

type EngineRunner = (
  entry: TasteWorklistEntry,
  options: Record<string, unknown>,
) => Promise<unknown> | unknown;

interface EngineObject {
  run?: EngineRunner;
  invoke?: EngineRunner;
  classify?: EngineRunner;
  tag?: EngineRunner;
}

type FramesRunner = (
  assetKey: string,
  mp4Path: string,
  outputDir: string,
  options?: FrameExtractionOptions,
) => Promise<FrameExtractionResult> | FrameExtractionResult;

export interface TasteClassifyOptions extends BuildWorklistOptions {
  limit?: number;
  retryUnknown?: boolean;
  dbPath?: string;
  bookmarks?: BookmarkRecord[];
  manifest?: TasteManifest | TasteManifestEntry[];
  bookmarksPath?: string;
  bookmarkPath?: string;
  manifestPath?: string;
  contract?: LoadedTasteContract | TasteContractLike;
  contractPath?: string;
  model?: string;
  effort?: string;
  engine?: VisionEngineName | string | ResolvedEngine | EngineRunner | EngineObject;
  frames?: FramesRunner | { extractFrames?: FramesRunner; extract?: FramesRunner; run?: FramesRunner };
  frameOptions?: FrameExtractionOptions;
  store?: StorePort;
  clock?: () => number;
  maxAssets?: number;
  maxCostUsd?: number;
  /** Maximum number of concurrent vision calls (default: 1). */
  concurrency?: number;
  /** Retry one vision call after a contract validation failure (default: true). */
  repair?: boolean;
  /** Disable Codex's provider-side output schema and retain the inline schema. */
  noOutputSchema?: boolean;
  dryRun?: boolean;
  /** Override the committed list in tests or an embedding CLI. */
  skipListPath?: string;
  /** An alternate output directory for extracted frame files. */
  framesDir?: string;
  /** Abort after this many consecutive non-successful result outcomes (0 disables). */
  abortConsecutiveFailures?: number;
  /** Abort when the recent result failure rate exceeds this ratio (0 disables). */
  abortFailureRate?: number;
  /** Abort when no result completes for this many seconds while work is in flight (0 disables). */
  abortStallSeconds?: number;
  /** Expected provider cost per successful asset, used by the cost-pace breaker (0 disables). */
  expectedCostUsd?: number;
  /** Abort when the recent successful records' off-topic share exceeds this ratio (0 disables). */
  abortOffTopicShare?: number;
  /** Disable all failure and quality breakers. */
  noAbort?: boolean;
}

export interface TasteContractLike {
  prompt?: string;
  contract?: { hashes?: { vocabulary_sha256?: string; prompt_sha256?: string } };
  hashes?: { vocabulary_sha256?: string; prompt_sha256?: string };
  schemaFor?: (mediaKind: MediaKind) => JsonObject;
  validateRecord?: (record: unknown, mediaKind: MediaKind) => JsonObject;
  validateRecordDetailed?: (record: unknown, mediaKind: MediaKind) => TasteValidationResult;
}

export interface TasteClassifySummary {
  tagged: number;
  failed: number;
  repaired: number;
  skipped: number;
  stale: number;
  unknown: number;
  stopReason: 'complete' | 'circuit' | 'max_assets' | 'max_cost';
  costUsd: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  skipProposals: TasteSkipEntry[];
  exitCode: 0 | 1;
  failureStreak: number;
  stopDetail?: string;
  lastError?: string;
  worklistCounts: WorklistCounts;
  engine: string;
  model: string;
  effort: string;
  schemaMode: 'active' | 'inline' | 'fallback';
  /** Exact post-join asset keys for dry-run consumers (calibration/QA). */
  worklistKeys?: string[];
  requestedUnresolved: RequestedAssetUnresolved[];
  requestedCounts: RequestedAssetCounts;
  dryRun?: boolean;
  /** `true` when an active classify-taste lock caused this invocation to skip. */
  skippedDueToLock?: boolean;
  lockPid?: number;
  lockStartedAt?: string;
  breakers: 'ok' | `aborted: ${string}`;
  breakerStatus: 'ok' | `aborted: ${string}`;
  windowFailureRate: number;
  windowOffTopicShare: number;
  windowCostPerSucceededStill: number;
}

export interface TasteEngineProfile {
  engine: string;
  model: string;
  effort: string;
  label: string;
}

function cleanTasteSetting(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Resolve taste-specific defaults; generic classifier preferences do not apply. */
export function resolveTasteProfile(options: Pick<TasteClassifyOptions, 'engine' | 'model' | 'effort'> = {}): TasteEngineProfile {
  const optionEngine = typeof options.engine === 'string' ? cleanTasteSetting(options.engine) : undefined;
  const objectEngine = options.engine && typeof options.engine === 'object' && 'name' in options.engine
    ? cleanTasteSetting((options.engine as ResolvedEngine).name)
    : undefined;
  const objectModel = options.engine && typeof options.engine === 'object' && 'model' in options.engine
    ? cleanTasteSetting((options.engine as ResolvedEngine).model)
    : undefined;
  const objectEffort = options.engine && typeof options.engine === 'object' && 'effort' in options.engine
    ? cleanTasteSetting((options.engine as ResolvedEngine).effort)
    : undefined;
  const engine = optionEngine ?? objectEngine ?? cleanTasteSetting(process.env.FT_TASTE_ENGINE) ?? DEFAULT_TASTE_ENGINE;
  const model = cleanTasteSetting(options.model) ?? objectModel ?? cleanTasteSetting(process.env.FT_TASTE_MODEL) ?? DEFAULT_TASTE_MODEL;
  const effort = cleanTasteSetting(options.effort) ?? objectEffort ?? cleanTasteSetting(process.env.FT_TASTE_EFFORT) ?? DEFAULT_TASTE_EFFORT;
  return { engine, model, effort, label: `${engine}/${model}/effort=${effort}` };
}

function valueString(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function entryField(entry: TasteManifestEntry, snake: string, camel: string): unknown {
  return entry[camel] ?? entry[snake];
}

function sourceUrlOf(media: BookmarkMediaObject): string | undefined {
  return valueString(media.previewUrl) ?? valueString(media.url) ?? valueString(media.mediaUrl);
}

function variantUrlOf(variant: unknown): string | undefined {
  if (!variant || typeof variant !== 'object' || Array.isArray(variant)) return undefined;
  const candidate = variant as Record<string, unknown>;
  return valueString(candidate.url);
}

function variantContentTypeOf(variant: unknown): string | undefined {
  if (!variant || typeof variant !== 'object' || Array.isArray(variant)) return undefined;
  return valueString((variant as Record<string, unknown>).contentType)
    ?? valueString((variant as Record<string, unknown>).content_type);
}

function variantBitrateOf(variant: unknown): number {
  if (!variant || typeof variant !== 'object' || Array.isArray(variant)) return 0;
  const value = Number((variant as Record<string, unknown>).bitrate ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function mp4Variants(media: BookmarkMediaObject): unknown[] {
  const values = media.videoVariants ?? media.variants ?? [];
  return [...values]
    .filter((variant) => {
      const url = variantUrlOf(variant);
      const contentType = variantContentTypeOf(variant);
      return Boolean(url) && (!contentType || contentType === 'video/mp4');
    })
    .sort((a, b) => variantBitrateOf(b) - variantBitrateOf(a));
}

function mediaKindOf(media: BookmarkMediaObject): 'still' | 'video' {
  return media.type === 'video' || media.type === 'animated_gif' ? 'video' : 'still';
}

function manifestEntriesOf(manifest: TasteManifest | TasteManifestEntry[]): TasteManifestEntry[] {
  return Array.isArray(manifest) ? manifest : (Array.isArray(manifest.entries) ? manifest.entries : []);
}

function mediaKey(tweetId: string, sourceUrl: string): string {
  return `${tweetId}::${sourceUrl}`;
}

function assetKeyForPath(localPath: string): string {
  const base = path.basename(localPath);
  const ext = path.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

function normalizedManifest(manifest: TasteManifest | TasteManifestEntry[]): {
  bySource: Map<string, CandidateManifest>;
  known: Set<string>;
  profile: Set<string>;
} {
  const bySource = new Map<string, CandidateManifest>();
  const known = new Set<string>();
  const profile = new Set<string>();
  for (const raw of manifestEntriesOf(manifest)) {
    const tweetId = valueString(entryField(raw, 'tweet_id', 'tweetId'));
    const sourceUrl = valueString(entryField(raw, 'source_url', 'sourceUrl'));
    const localPath = valueString(entryField(raw, 'local_path', 'localPath'));
    if (!tweetId || !sourceUrl) continue;
    const isProfile = sourceUrl.includes('profile_images');
    if (isProfile) profile.add(mediaKey(tweetId, sourceUrl));
    if (localPath) {
      const key = assetKeyForPath(localPath);
      known.add(key);
      bySource.set(mediaKey(tweetId, sourceUrl), { entry: raw, assetKey: key });
    }
  }
  return { bySource, known, profile };
}

function rowKey(row: ExistingTasteRow): string | undefined {
  return valueString(row.asset_key) ?? valueString(row.assetKey);
}

function rowHash(row: ExistingTasteRow): string | null | undefined {
  return row.vocabulary_sha256 ?? row.vocabularyHash ?? row.vocabularySha256;
}

function rowLineage(row: ExistingTasteRow): string | undefined {
  return valueString(row.lineage);
}

function rowsMap(rows?: Iterable<ExistingTasteRow> | Map<string, ExistingTasteRow>): Map<string, ExistingTasteRow> {
  if (!rows) return new Map();
  if (rows instanceof Map) return new Map(rows);
  const result = new Map<string, ExistingTasteRow>();
  for (const row of rows) {
    const key = rowKey(row);
    if (key) result.set(key, row);
  }
  return result;
}

function skipMap(entries: TasteSkipEntry[]): Map<string, TasteSkipEntry> {
  const result = new Map<string, TasteSkipEntry>();
  for (const entry of entries) {
    if (entry && typeof entry.path === 'string' && entry.path) result.set(entry.path, entry);
  }
  return result;
}

function sourceFor(bookmark: BookmarkRecord, quoted: QuotedTweetSnapshot | undefined): NormalizedMediaSource {
  if (quoted) {
    return {
      tweetId: quoted.id,
      tweetUrl: quoted.url,
      text: quoted.text,
      mediaObjects: quoted.mediaObjects?.length ? quoted.mediaObjects : (quoted.media ?? []).map((url) => ({ type: 'photo', url })),
      quoted: true,
    };
  }
  return {
    tweetId: bookmark.tweetId,
    tweetUrl: bookmark.url,
    text: bookmark.text,
    mediaObjects: bookmark.mediaObjects?.length ? bookmark.mediaObjects : (bookmark.media ?? []).map((url) => ({ type: 'photo', url })),
    quoted: false,
  };
}

function isDownloaded(candidate: CandidateManifest | undefined): boolean {
  if (!candidate) return false;
  const status = valueString(entryField(candidate.entry, 'status', 'status'));
  const localPath = valueString(entryField(candidate.entry, 'local_path', 'localPath'));
  return status === 'downloaded' && Boolean(localPath);
}

function candidateFromManifest(
  candidate: CandidateManifest,
  base: Omit<TasteWorklistEntry, 'assetKey' | 'asset_key' | 'localPath' | 'local_path' | 'sourceUrl' | 'source_url' | 'mediaKind' | 'media_kind'>,
  mediaKind: MediaKind,
  coverOf?: string,
  pendingMp4 = false,
): TasteWorklistEntry {
  const localPath = valueString(entryField(candidate.entry, 'local_path', 'localPath'))!;
  const sourceUrl = valueString(entryField(candidate.entry, 'source_url', 'sourceUrl'))!;
  const assetKey = candidate.assetKey;
  const entry: TasteWorklistEntry = {
    ...base,
    assetKey,
    asset_key: assetKey,
    localPath,
    local_path: localPath,
    sourceUrl,
    source_url: sourceUrl,
    mediaKind,
    media_kind: mediaKind,
    imagePath: mediaKind === 'still' ? localPath : undefined,
    image_path: mediaKind === 'still' ? localPath : undefined,
    ...(coverOf ? { coverOf, cover_of: coverOf } : {}),
    ...(pendingMp4 ? { pendingMp4: true, pending_mp4: true, pendingMp4Reason: 'mp4 not downloaded' } : {}),
  };
  return entry;
}

/**
 * Build the deterministic worklist from bookmarks and the media manifest.
 *
 * The function is synchronous and pure with respect to its arguments.  The
 * object form is useful to callers that already loaded the two files; the
 * positional form keeps small scripts and tests concise.
 */
export function buildWorklist(input: BuildWorklistInput): WorklistResult;
export function buildWorklist(
  bookmarks: BookmarkRecord[],
  manifest: TasteManifest | TasteManifestEntry[],
  options?: BuildWorklistOptions,
): WorklistResult;
export function buildWorklist(
  inputOrBookmarks: BuildWorklistInput | BookmarkRecord[],
  manifestArg?: TasteManifest | TasteManifestEntry[],
  optionsArg: BuildWorklistOptions = {},
): WorklistResult {
  const input: BuildWorklistInput = Array.isArray(inputOrBookmarks)
    ? { bookmarks: inputOrBookmarks, manifest: manifestArg ?? [], ...optionsArg }
    : inputOrBookmarks;
  const options = input;
  const { bySource, known, profile } = normalizedManifest(input.manifest);
  const requestedAssets = options.assets;
  const requestedKeys = requestedAssets ? [...new Set(requestedAssets)] : undefined;
  const requested = requestedKeys ? new Set(requestedKeys) : undefined;

  const existing = rowsMap(options.existingRows ?? options.tasteRows ?? options.rows);
  const skips = skipMap(options.skipList ?? options.skipEntries ?? []);
  const worklist: TasteWorklistEntry[] = [];
  const seenAssets = new Set<string>();
  const requestedUnresolved = new Map<string, RequestedAssetUnresolved>();
  const requestedWorklisted = new Set<string>();
  const requestedCounts: RequestedAssetCounts = {
    worklisted: 0,
    skipped: 0,
    legacyKept: 0,
    staleKept: 0,
    current: 0,
    parkedVideoPosters: 0,
    parkedVideos: 0,
    notDownloaded: 0,
    unknown: 0,
  };
  const markRequested = (assetKey: string, reason: RequestedAssetReason, mappedTo?: string): void => {
    if (!requested?.has(assetKey) || requestedWorklisted.has(assetKey) || requestedUnresolved.has(assetKey)) return;
    requestedUnresolved.set(assetKey, { assetKey, reason, ...(mappedTo ? { mappedTo } : {}) });
    if (reason === 'skipped') requestedCounts.skipped += 1;
    else if (reason === 'legacy-kept') requestedCounts.legacyKept += 1;
    else if (reason === 'stale-kept') requestedCounts.staleKept += 1;
    else if (reason === 'current') requestedCounts.current += 1;
    else if (reason === 'parked-video-poster') requestedCounts.parkedVideoPosters += 1;
    else if (reason === 'parked-video') requestedCounts.parkedVideos += 1;
    else if (reason === 'not-downloaded') requestedCounts.notDownloaded += 1;
    else requestedCounts.unknown += 1;
  };
  const markWorklisted = (assetKey: string): void => {
    if (!requested?.has(assetKey) || requestedWorklisted.has(assetKey) || requestedUnresolved.has(assetKey)) return;
    requestedWorklisted.add(assetKey);
    requestedCounts.worklisted += 1;
  };
  let stale = 0;
  let skipped = 0;
  // Profile images are not represented as mediaObjects on the bookmark. Count
  // them from the manifest itself so a dry run explains the full exclusion,
  // even when a bookmark is otherwise media-free.
  let profileSkipped = profile.size;
  const counts: WorklistCounts = { stills: 0, videos: 0, parkedVideos: 0, pendingMp4: 0, quoted: 0, skippedProfile: profile.size };

  const maybeAdd = (
    source: NormalizedMediaSource,
    bookmarkId: string,
    media: BookmarkMediaObject,
  ): void => {
    const kind = mediaKindOf(media);
    const previewUrl = sourceUrlOf(media);
    if (!previewUrl) return;
    const preview = bySource.get(mediaKey(source.tweetId, previewUrl));
    if (preview && profile.has(mediaKey(source.tweetId, previewUrl))) {
      return;
    }

    const base = {
      bookmarkId,
      bookmark_id: bookmarkId,
      tweetId: source.tweetId,
      tweet_id: source.tweetId,
      caption: source.text ?? '',
      quoted: source.quoted,
    };

    let candidate: TasteWorklistEntry | undefined;
    if (kind === 'video') {
      const variants = mp4Variants(media);
      const selected = variants[0];
      const mp4Url = variantUrlOf(selected);
      const mp4 = mp4Url ? bySource.get(mediaKey(source.tweetId, mp4Url)) : undefined;
      const previewDownloaded = isDownloaded(preview);
      const mp4Downloaded = isDownloaded(mp4);
      if (mp4Downloaded) {
        if (previewDownloaded && preview && requested?.has(preview.assetKey)) {
          markRequested(preview.assetKey, 'parked-video-poster', mp4!.assetKey);
        }
        const cover = previewDownloaded ? preview!.assetKey : undefined;
        candidate = candidateFromManifest(mp4!, base, 'video', cover);
        const mp4Path = valueString(entryField(mp4!.entry, 'local_path', 'localPath'))!;
        candidate.localPath = mp4Path;
        candidate.local_path = mp4Path;
        candidate.posterPath = previewDownloaded
          ? valueString(entryField(preview!.entry, 'local_path', 'localPath'))
          : undefined;
        candidate.poster_path = candidate.posterPath;
      } else if (previewDownloaded) {
        candidate = candidateFromManifest(preview!, base, 'still', undefined, true);
      }
      if (mp4 && requested?.has(mp4.assetKey) && !mp4Downloaded) {
        markRequested(mp4.assetKey, 'not-downloaded');
      }
      if (preview && requested?.has(preview.assetKey) && !previewDownloaded && !mp4Downloaded) {
        markRequested(preview.assetKey, 'not-downloaded');
      }
    } else if (isDownloaded(preview)) {
      candidate = candidateFromManifest(preview!, base, 'still');
    } else if (preview && requested?.has(preview.assetKey)) {
      markRequested(preview.assetKey, 'not-downloaded');
    }
    if (!candidate) return;

    if (requested && !requested.has(candidate.assetKey)) return;
    const skip = skips.get(candidate.localPath) ?? skips.get(candidate.assetKey);
    if (skip) {
      markRequested(candidate.assetKey, 'skipped');
      skipped += 1;
      return;
    }

    const prior = existing.get(candidate.assetKey);
    if (prior) {
      const lineage = rowLineage(prior);
      const hash = rowHash(prior);
      const isLegacy = lineage === 'legacy';
      const isStale = !isLegacy && options.vocabularyHash != null && hash !== options.vocabularyHash;
      if (isStale) stale += 1;
      if (!options.retagLegacy && isLegacy) {
        markRequested(candidate.assetKey, 'legacy-kept');
        return;
      }
      if (!options.retagStale && isStale) {
        markRequested(candidate.assetKey, 'stale-kept');
        return;
      }
      if (!isStale && !isLegacy) {
        markRequested(candidate.assetKey, 'current');
        return;
      }
    }

    if (seenAssets.has(candidate.assetKey)) return;
    seenAssets.add(candidate.assetKey);
    if (candidate.mediaKind === 'video' && !options.includeVideo) {
      counts.parkedVideos += 1;
      markRequested(candidate.assetKey, 'parked-video');
      return;
    }
    markWorklisted(candidate.assetKey);
    worklist.push(candidate);
    if (candidate.mediaKind === 'video') counts.videos += 1;
    else counts.stills += 1;
    if (candidate.pendingMp4) counts.pendingMp4 += 1;
    if (candidate.quoted) counts.quoted += 1;
  };

  for (const bookmark of input.bookmarks) {
    const main = sourceFor(bookmark, undefined);
    for (const media of main.mediaObjects) maybeAdd(main, bookmark.id, media);
    if (bookmark.quotedTweet) {
      const quoted = sourceFor(bookmark, bookmark.quotedTweet);
      for (const media of quoted.mediaObjects) maybeAdd(quoted, bookmark.id, media);
    }
  }

  if (requested) {
    for (const key of requested) {
      if (!known.has(key) || (!requestedWorklisted.has(key) && !requestedUnresolved.has(key))) {
        markRequested(key, 'unknown');
      }
    }
  }

  const iterableResult: WorklistResult = {
    worklist,
    stale,
    skipped,
    profileSkipped,
    counts,
    requestedUnresolved: requestedKeys
      ? requestedKeys.flatMap((assetKey) => requestedUnresolved.get(assetKey) ?? [])
      : [],
    requestedCounts,
    knownAssetKeys: [...known].sort(),
    [Symbol.iterator](): IterableIterator<TasteWorklistEntry> {
      return worklist[Symbol.iterator]();
    },
  };
  return iterableResult;
}

function contractHashes(contract: TasteContractLike | undefined): { vocabulary: string | null; prompt: string | null } {
  const hashes = contract?.contract?.hashes ?? contract?.hashes;
  return {
    vocabulary: valueString(hashes?.vocabulary_sha256) ?? null,
    prompt: valueString(hashes?.prompt_sha256) ?? null,
  };
}

async function loadRowsFromDatabase(dbPath: string): Promise<ExistingTasteRow[]> {
  const db = await openDb(dbPath);
  try {
    ensureTasteSchema(db);
    const rows = db.exec(
      `SELECT asset_key, vocabulary_sha256, lineage, local_path, pending_mp4
       FROM bookmark_media_taste ORDER BY asset_key`,
    );
    return (rows[0]?.values ?? []).map((row) => ({
      asset_key: String(row[0]),
      vocabulary_sha256: row[1] == null ? null : String(row[1]),
      lineage: row[2] == null ? null : String(row[2]),
      local_path: row[3] == null ? null : String(row[3]),
      pending_mp4: row[4] == null ? null : Number(row[4]),
    }));
  } finally {
    db.close();
  }
}

async function loadContract(options: TasteClassifyOptions): Promise<LoadedTasteContract | TasteContractLike | undefined> {
  if (options.contract) return options.contract;
  const contractPath = options.contractPath;
  if (contractPath) return loadTasteContract(contractPath);
  return undefined;
}

interface NormalizedEngineResult {
  ok: boolean;
  record?: JsonObject;
  costUsd: number;
  failure?: VisionFailureClass | string;
  error?: string;
  engine?: string;
  usage?: VisionUsage;
  normalised?: string[];
  retryReason?: string;
  validationError?: VisionValidationError;
  costSource?: 'reported' | 'derived' | 'unknown' | string;
}

interface ValidationIssue {
  code?: string;
  details?: TasteValidationErrorDetails;
  message: string;
}

function normalisedFields(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const fields = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return fields.length ? [...new Set(fields)] : [];
}

function validationIssue(value: unknown): ValidationIssue | undefined {
  if (value instanceof TasteValidationError) return { code: value.code, details: value.details, message: value.message };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const object = value as Record<string, unknown>;
  const message = valueString(object.message);
  if (!message) return undefined;
  const details = object.details && typeof object.details === 'object' && !Array.isArray(object.details)
    ? object.details as TasteValidationErrorDetails
    : undefined;
  return { code: valueString(object.code), details, message };
}

function normalizeEngineResult(value: unknown): NormalizedEngineResult {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const costRaw = object.costUsd ?? object.totalCostUsd ?? object.cost_usd ?? 0;
    const cost = Number(costRaw);
    const costUsd = Number.isFinite(cost) && cost >= 0 ? cost : 0;
    if ((object.ok === true || object.status === 'success') && object.record && typeof object.record === 'object' && !Array.isArray(object.record)) {
      return {
        ok: true,
        record: object.record as JsonObject,
        costUsd,
        engine: valueString(object.engine),
        usage: normalizeUsage(object.usage),
        normalised: normalisedFields(object.normalised),
        retryReason: valueString(object.retryReason ?? object.retry_reason),
        costSource: valueString(object.costSource ?? object.cost_source),
      };
    }
    if (object.ok === false || object.status === 'failed' || object.failure || object.failureClass) {
      return {
        ok: false,
        costUsd,
        failure: valueString(object.failure) ?? valueString(object.failureClass) ?? 'spawn',
        error: valueString(object.error) ?? 'vision call failed',
        engine: valueString(object.engine),
        usage: normalizeUsage(object.usage),
        retryReason: valueString(object.retryReason ?? object.retry_reason),
        validationError: validationIssue(object.validationError ?? object.validation_error) as VisionValidationError | undefined,
        costSource: valueString(object.costSource ?? object.cost_source),
      };
    }
    // An injected engine may return the bare record for convenience.
    if ('surface_type' in object || 'relevance' in object) {
      return {
        ok: true,
        record: object as JsonObject,
        costUsd,
        usage: normalizeUsage(object.usage),
        normalised: normalisedFields(object.normalised),
        retryReason: valueString(object.retryReason ?? object.retry_reason),
        costSource: valueString(object.costSource ?? object.cost_source),
      };
    }
  }
  return { ok: false, costUsd: 0, failure: 'invalid', error: 'vision engine returned no record' };
}

function normalizeUsage(value: unknown): VisionUsage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const object = value as Record<string, unknown>;
  const number = (camel: string, snake: string): number => {
    const parsed = Number(object[camel] ?? object[snake] ?? 0);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  };
  return {
    inputTokens: number('inputTokens', 'input_tokens'),
    cachedInputTokens: number('cachedInputTokens', 'cached_input_tokens'),
    cacheWriteInputTokens: number('cacheWriteInputTokens', 'cache_write_input_tokens'),
    outputTokens: number('outputTokens', 'output_tokens'),
    reasoningOutputTokens: number('reasoningOutputTokens', 'reasoning_output_tokens'),
  };
}

function addUsage(total: VisionUsage, next?: VisionUsage): void {
  if (!next) return;
  total.inputTokens += next.inputTokens;
  total.cachedInputTokens += next.cachedInputTokens;
  total.cacheWriteInputTokens += next.cacheWriteInputTokens;
  total.outputTokens += next.outputTokens;
  total.reasoningOutputTokens += next.reasoningOutputTokens;
}

function emptyUsage(): VisionUsage {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
  };
}

function hasUsage(usage: VisionUsage): boolean {
  return Object.values(usage).some((value) => value > 0);
}

function repairEnabled(options: TasteClassifyOptions): boolean {
  return options.repair !== false && process.env.FT_TASTE_NO_REPAIR !== '1';
}

export function repairPrompt(error: unknown): string {
  const issue = validationIssue(error);
  if (!issue?.code) {
    const clipped = (issue?.message ?? String(error)).slice(0, 500);
    return `Your previous record was rejected: ${clipped}. Return a corrected record that satisfies every rule.`;
  }

  const details = issue.details ?? {};
  const path = details.path ?? '$';
  const field = details.field ?? path.replace(/^\$\.?/, '');
  const surface = details.surface ?? 'the selected surface';
  const allowed = (details.allowed ?? []).map((value) => String(value)).join(', ');
  const got = Object.prototype.hasOwnProperty.call(details, 'value')
    ? ` (got ${formatTasteValue(details.value)})`
    : '';
  let rule: string;
  switch (issue.code) {
    case 'other_label_required':
      rule = `${field} is \`other\` but other_values.${field} is missing. Either add other_values.${field} with a 2-5 word label, or choose the closest listed ${field} instead.`;
      break;
    case 'subtype_required':
      rule = `surface_type is \`${surface}\` but subtype is missing. Either choose one of the allowed ${surface} subtypes: ${allowed}, or choose a different surface_type with a matching subtype.`;
      break;
    case 'subtype_invalid':
      rule = `subtype does not belong to surface_type \`${surface}\`${got}. Either choose one of the allowed ${surface} subtypes: ${allowed}, or choose a different surface_type whose subtype matches.`;
      break;
    case 'subtype_unsupported':
      rule = `surface_type is \`${surface}\`, which does not accept subtype${got}. Either omit subtype, or choose a surface_type with a matching subtype.`;
      break;
    case 'enum_outside_vocabulary':
      rule = `${path} is outside the controlled vocabulary${got}. Either choose one of the allowed values: ${allowed}, or choose the closest listed value instead.`;
      break;
    case 'required_field':
      rule = `${path} is required. Either provide a valid value for it, or choose a different valid record shape that does not require it.`;
      break;
    case 'other_without_selection':
      rule = `other_values.${field} has no matching \`${field}=other\` selection. Either remove that label, or choose ${field}=other and keep the label.`;
      break;
    case 'summary_duplicate':
      rule = `summary must add an evocative register or metaphor rather than duplicate notes. Either rewrite summary with synthesis, or change notes so the two fields are distinct.`;
      break;
    case 'technique_reading_label':
      rule = `${path} repeats a technique label. Rewrite it as a short sentence naming visible evidence in this image and its effect on the viewer. Do not substitute another label.`;
      break;
    default:
      rule = `${path} violates a hard contract rule. Either provide a value that satisfies the rule, or choose another allowed value.`;
      break;
  }
  return `Your previous record was rejected. Rule: ${rule} Return a corrected record that satisfies every rule.`;
}

function engineRunnerOf(engine: TasteClassifyOptions['engine']): EngineRunner {
  if (typeof engine === 'function') return engine;
  if (engine && typeof engine === 'object') {
    const object = engine as EngineObject;
    const runner = object.run ?? object.invoke ?? object.classify ?? object.tag;
    if (runner) return runner.bind(engine);
  }
  return async (entry, runOptions) => defaultRunVisionCall(entry, {
    ...runOptions,
    ...(engine ? { engine: engine as VisionEngineName } : {}),
  });
}

function framesRunnerOf(frames: TasteClassifyOptions['frames']): FramesRunner {
  if (typeof frames === 'function') return frames;
  if (frames?.extractFrames) return frames.extractFrames.bind(frames);
  if (frames?.extract) return frames.extract.bind(frames);
  if (frames?.run) return frames.run.bind(frames);
  return defaultExtractFrames;
}

function isValidationCapable(contract: TasteContractLike | undefined): contract is TasteContractLike & {
  validateRecord: (record: unknown, mediaKind: MediaKind) => JsonObject;
} {
  return typeof contract?.validateRecord === 'function';
}

function finiteLimit(value: number | undefined, fallback: number): number {
  if (value == null) return fallback;
  if (!Number.isFinite(value) || value < 0) throw new Error('Taste classify ceilings must be finite and non-negative.');
  return value;
}

function envFiniteLimit(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be finite and non-negative.`);
  return parsed;
}

function ratioLimit(value: number | undefined, envName: string, fallback: number): number {
  const configured = value ?? (process.env[envName] == null || process.env[envName]!.trim() === ''
    ? fallback
    : Number(process.env[envName]));
  if (!Number.isFinite(configured) || configured < 0 || configured > 1) {
    throw new Error(`${envName} must be between 0 and 1.`);
  }
  return configured;
}

interface TasteBreakerConfig {
  consecutiveFailures: number;
  failureRate: number;
  stallSeconds: number;
  expectedCostUsd: number;
  offTopicShare: number;
  noAbort: boolean;
}

function breakerConfig(options: TasteClassifyOptions): TasteBreakerConfig {
  const consecutiveRaw = options.abortConsecutiveFailures
    ?? envFiniteLimit('FT_TASTE_ABORT_CONSECUTIVE', DEFAULT_ABORT_CONSECUTIVE_FAILURES);
  if (!Number.isInteger(consecutiveRaw) || consecutiveRaw < 0) {
    throw new Error('Taste consecutive-failure breaker must be a non-negative integer.');
  }
  const stallSeconds = finiteLimit(
    options.abortStallSeconds,
    envFiniteLimit('FT_TASTE_ABORT_STALL', DEFAULT_ABORT_STALL_SECONDS),
  );
  const expectedCostUsd = finiteLimit(
    options.expectedCostUsd,
    envFiniteLimit('FT_TASTE_EXPECTED_COST_USD', DEFAULT_EXPECTED_COST_USD),
  );
  return {
    consecutiveFailures: consecutiveRaw,
    failureRate: ratioLimit(options.abortFailureRate, 'FT_TASTE_ABORT_FAILURE_RATE', DEFAULT_ABORT_FAILURE_RATE),
    stallSeconds,
    expectedCostUsd,
    offTopicShare: ratioLimit(options.abortOffTopicShare, 'FT_TASTE_ABORT_OFF_TOPIC_SHARE', DEFAULT_ABORT_OFF_TOPIC_SHARE),
    noAbort: options.noAbort ?? process.env.FT_TASTE_NO_ABORT === '1',
  };
}

interface TasteRunLock {
  path: string;
  pid: number;
  startedAt: string;
  release: () => void;
}

interface TasteLockPayload {
  pid: number;
  startedAt: string;
  host: string;
}

function lockDirectory(options: TasteClassifyOptions): string | undefined {
  if (options.dbPath) return path.dirname(path.resolve(options.dbPath));
  // Fixture stores intentionally do not acquire the operator's default lock;
  // integration tests can opt into the lock by setting FT_DATA_DIR.
  if (options.store && !process.env.FT_DATA_DIR) return undefined;
  return dataDir();
}

function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function lockPayload(value: unknown): TasteLockPayload | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const object = value as Record<string, unknown>;
  const pid = Number(object.pid);
  const startedAt = valueString(object.startedAt ?? object.started_at);
  const host = valueString(object.host);
  if (!Number.isInteger(pid) || pid <= 0 || !startedAt || !host) return undefined;
  return { pid, startedAt, host };
}

function successesIn(window: Array<{ succeeded: boolean }>): number {
  return window.reduce((count, result) => count + (result.succeeded ? 1 : 0), 0);
}

function formatSeconds(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function acquireTasteRunLock(options: TasteClassifyOptions, clock: () => number): {
  lock?: TasteRunLock;
  active?: TasteLockPayload;
  reclaimed?: TasteLockPayload;
} {
  const directory = lockDirectory(options);
  if (!directory) return {};
  const lockPath = path.join(directory, 'taste-classify.lock');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const payload: TasteLockPayload = {
    pid: process.pid,
    startedAt: new Date(clock()).toISOString(),
    host: os.hostname(),
  };
  let reclaimed: TasteLockPayload | undefined;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return {
        lock: {
          path: lockPath,
          pid: payload.pid,
          startedAt: payload.startedAt,
          release: () => {
            try { fs.unlinkSync(lockPath); } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
          },
        },
        reclaimed,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let existing: TasteLockPayload | undefined;
      try {
        existing = lockPayload(JSON.parse(fs.readFileSync(lockPath, 'utf8')) as unknown);
      } catch { /* malformed or disappearing locks are safe to reclaim */ }
      if (existing && pidIsAlive(existing.pid)) return { active: existing };
      reclaimed = existing;
      try { fs.unlinkSync(lockPath); } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
      }
    }
  }
}

function skippedSummary(options: TasteClassifyOptions, active: TasteLockPayload): TasteClassifySummary {
  const profile = resolveTasteProfile(options);
  return {
    tagged: 0,
    failed: 0,
    repaired: 0,
    skipped: 0,
    stale: 0,
    unknown: 0,
    stopReason: 'complete',
    costUsd: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    skipProposals: [],
    exitCode: 0,
    failureStreak: 0,
    worklistCounts: { stills: 0, videos: 0, parkedVideos: 0, pendingMp4: 0, quoted: 0, skippedProfile: 0 },
    engine: profile.engine,
    model: profile.model,
    effort: profile.effort,
    schemaMode: 'active',
    requestedUnresolved: [],
    requestedCounts: { worklisted: 0, skipped: 0, legacyKept: 0, staleKept: 0, current: 0, parkedVideoPosters: 0, parkedVideos: 0, notDownloaded: 0, unknown: 0 },
    skippedDueToLock: true,
    lockPid: active.pid,
    lockStartedAt: active.startedAt,
    breakers: 'ok',
    breakerStatus: 'ok',
    windowFailureRate: 0,
    windowOffTopicShare: 0,
    windowCostPerSucceededStill: 0,
  };
}

function tasteConcurrency(value: number | undefined): number {
  const raw = value == null ? process.env.FT_TASTE_CONCURRENCY : undefined;
  const parsed = value ?? (raw == null || raw.trim() === '' ? 1 : Number(raw));
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error('Taste concurrency must be a positive integer.');
  }
  return parsed;
}

async function readSkipList(filePath: string): Promise<TasteSkipEntry[]> {
  try {
    const parsed = await readJson<unknown>(filePath);
    if (!Array.isArray(parsed)) throw new Error('taste-skip.json must be an array.');
    return parsed.filter((entry): entry is TasteSkipEntry => (
      Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
      && typeof (entry as Record<string, unknown>).path === 'string'
    ));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function resolveInput(options: TasteClassifyOptions): Promise<{ bookmarks: BookmarkRecord[]; manifest: TasteManifest | TasteManifestEntry[] }> {
  const bookmarks = options.bookmarks ?? await readJsonLines<BookmarkRecord>(options.bookmarksPath ?? options.bookmarkPath ?? twitterBookmarksCachePath());
  const manifest = options.manifest ?? await readJson<TasteManifest>(options.manifestPath ?? bookmarkMediaManifestPath());
  return { bookmarks, manifest };
}

function summaryCounts(worklist: WorklistResult): WorklistCounts {
  return { ...worklist.counts };
}

interface TasteWriteQueue {
  enqueue: (operation: () => Promise<unknown> | unknown) => Promise<void>;
  flush: () => Promise<void>;
}

function createTasteWriteQueue(): TasteWriteQueue {
  let tail: Promise<void> = Promise.resolve();
  return {
    enqueue(operation) {
      const next = tail.then(async () => { await operation(); });
      // Keep the queue moving after a failed write; the operation that asked
      // for the write still receives the rejection from its own `next`.
      tail = next.catch(() => undefined);
      return next;
    },
    async flush() {
      await tail;
    },
  };
}

/** Run the bounded, durable arrival-time tagging loop. */
export async function runTasteClassify(options: TasteClassifyOptions = {}): Promise<TasteClassifySummary> {
  const clock = options.clock ?? (() => Date.now());
  const acquired = acquireTasteRunLock(options, clock);
  if (acquired.active) return skippedSummary(options, acquired.active);
  if (acquired.reclaimed) {
    process.stderr.write(`  Taste: reclaimed stale lock (pid ${acquired.reclaimed.pid} since ${acquired.reclaimed.startedAt})\n`);
  }
  if (!acquired.lock) return runTasteClassifyUnlocked(options);
  try {
    const directory = lockDirectory(options);
    // A dry run only counts the worklist, so it must not queue behind a writer.
    if (!directory || options.dryRun) return await runTasteClassifyUnlocked(options);
    // Outwaits the CoS daily sync (killed at 900 s) instead of skipping, which the tick reports as a failure.
    const writer = await acquireWriterLock({ dir: directory, command: 'classify-taste', waitMs: writerLockWaitMs(960) });
    if (!writer.acquired) return skippedSummary(options, writer.holder);
    try {
      return await runTasteClassifyUnlocked(options);
    } finally {
      writer.lock.release();
    }
  } finally {
    acquired.lock.release();
  }
}

async function runTasteClassifyUnlocked(options: TasteClassifyOptions): Promise<TasteClassifySummary> {
  const breakers = breakerConfig(options);
  const input = await resolveInput(options);
  const contract = await loadContract(options);
  const profile = resolveTasteProfile(options);
  const hashes = contractHashes(contract);
  const vocabularyHash = options.vocabularyHash ?? hashes.vocabulary;
  const promptHash = hashes.prompt;
  const skipPath = options.skipListPath ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'taste-skip.json');
  const skipList = options.skipList ?? await readSkipList(skipPath);
  const store: StorePort = options.store ?? {
    upsertRows: defaultUpsertRows,
    appendAttempt: defaultAppendAttempt,
    appendResult: defaultAppendResult,
    reconcileAttempts: defaultReconcileAttempts,
    flush: flushTasteStore,
  } satisfies StorePort;
  if (options.clock && !options.store) configureTasteStore({ clock: options.clock });

  let existingRows: ExistingTasteRow[] = [];
  if (store.allRows) existingRows = await store.allRows();
  else if (store.rows) existingRows = await store.rows();
  else if (options.store && store.staleAssets && vocabularyHash != null) {
    existingRows = await store.staleAssets(vocabularyHash);
  }
  else if (options.dbPath || (!options.store && !options.bookmarks && !options.manifest
    && !options.bookmarksPath && !options.bookmarkPath && !options.manifestPath)) {
    // An injected store owns its own fixture state.  Do not accidentally open
    // the operator's live database merely because a test double omitted an
    // optional rows reader.
    existingRows = await loadRowsFromDatabase(options.dbPath ?? twitterBookmarksIndexPath());
  }
  const reconciliation = store.reconcileAttempts
    ? await store.reconcileAttempts()
    : { outcomeUnknown: [], failureCounts: new Map<string, number>() };
  const reconciliationRecord = reconciliation as AttemptsReconciliation & {
    outcome_unknown?: string[];
    failure_counts?: Map<string, number>;
  };
  const unknownKeys = new Set(reconciliationRecord.outcomeUnknown ?? reconciliationRecord.outcome_unknown ?? []);

  const built = buildWorklist({
    ...input,
    vocabularyHash,
    retagStale: options.retagStale,
    retagLegacy: options.retagLegacy,
    includeVideo: options.includeVideo,
    assets: options.assets,
    skipList,
    existingRows,
  });
  let candidates = built.worklist.filter((entry) => options.retryUnknown || !unknownKeys.has(entry.assetKey));
  // A small embedding may expose only U6's candidate-filtering method rather
  // than a complete row reader. Honour that seam without opening a database
  // owned by the caller.
  if (options.store && !store.allRows && !store.rows && store.untaggedAssets) {
    const filtered = await store.untaggedAssets(candidates, vocabularyHash ?? '');
    const keys = new Set((Array.isArray(filtered) ? filtered : []).flatMap((item) => {
      if (typeof item === 'string') return [item];
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const object = item as Record<string, unknown>;
      const key = valueString(object.asset_key ?? object.assetKey ?? object.key);
      return key ? [key] : [];
    }));
    candidates = candidates.filter((entry) => keys.has(entry.assetKey));
  }
  const unknown = unknownKeys.size;
  const maxAssets = finiteLimit(options.maxAssets, DEFAULT_MAX_ASSETS);
  const maxCostUsd = finiteLimit(options.maxCostUsd, DEFAULT_MAX_COST_USD);
  const concurrency = tasteConcurrency(options.concurrency);
  if (options.limit != null) candidates = candidates.slice(0, finiteLimit(options.limit, 0));

  const summary: TasteClassifySummary = {
    tagged: 0,
    failed: 0,
    repaired: 0,
    skipped: built.skipped,
    stale: built.stale,
    unknown,
    stopReason: 'complete',
    costUsd: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    skipProposals: [],
    exitCode: 0,
    failureStreak: 0,
    worklistCounts: summaryCounts(built),
    engine: profile.engine,
    model: profile.model,
    effort: profile.effort,
    schemaMode: options.noOutputSchema || process.env.FT_TASTE_NO_OUTPUT_SCHEMA === '1' ? 'inline' : 'active',
    worklistKeys: built.worklist.map((entry) => entry.assetKey),
    requestedUnresolved: built.requestedUnresolved,
    requestedCounts: built.requestedCounts,
    breakers: 'ok',
    breakerStatus: 'ok',
    windowFailureRate: 0,
    windowOffTopicShare: 0,
    windowCostPerSucceededStill: 0,
    ...(options.dryRun ? { dryRun: true } : {}),
  };
  if (options.dryRun) return summary;

  const runEngine = engineRunnerOf(options.engine);
  const outputSchemaState: VisionOutputSchemaState = { rejected: false, noticePrinted: false };
  const runFrames = framesRunnerOf(options.frames);
  const writes = createTasteWriteQueue();
  const attemptedFailures = new Map<string, { path: string; reason: string }>();
  let streak = 0;
  let circuitIndex: number | undefined;
  let nextCandidate = 0;
  let startedAssets = 0;
  let stopped = false;
  let circuitReason: string | undefined;
  let lastResultCompletedAt = (options.clock ?? (() => Date.now()))();
  let inFlight = 0;
  let stallTimer: ReturnType<typeof setInterval> | undefined;
  const outcomeWindow: Array<{ succeeded: boolean; costUsd: number; offTopic: boolean }> = [];

  const updateWindowSummary = (): void => {
    const resultCount = outcomeWindow.length;
    const failures = outcomeWindow.filter((result) => !result.succeeded).length;
    const successes = outcomeWindow.filter((result) => result.succeeded);
    const offTopic = successes.filter((result) => result.offTopic).length;
    const totalCost = outcomeWindow.reduce((sum, result) => sum + result.costUsd, 0);
    summary.windowFailureRate = resultCount > 0 ? failures / resultCount : 0;
    summary.windowOffTopicShare = successes.length > 0 ? offTopic / successes.length : 0;
    summary.windowCostPerSucceededStill = successes.length > 0
      ? Number((totalCost / successes.length).toFixed(12))
      : 0;
  };

  const tripBreaker = (reason: string, index = nextOutcome - 1): void => {
    if (stopped && circuitReason) return;
    circuitReason = reason;
    summary.stopReason = 'circuit';
    summary.exitCode = 1;
    summary.stopDetail = reason;
    summary.breakers = `aborted: ${reason}`;
    summary.breakerStatus = `aborted: ${reason}`;
    summary.lastError = reason;
    circuitIndex = index;
    stopped = true;
  };

  const observeOutcome = (outcome: AssetOutcome): void => {
    outcomeWindow.push({
      succeeded: outcome.status === 'tagged',
      costUsd: outcome.costUsd,
      offTopic: outcome.status === 'tagged' && outcome.relevance !== 'design_relevant',
    });
    if (outcomeWindow.length > FAILURE_WINDOW) outcomeWindow.shift();
    updateWindowSummary();
    lastResultCompletedAt = (options.clock ?? (() => Date.now()))();
    if (breakers.noAbort || outcomeWindow.length < FAILURE_WINDOW_MINIMUM) return;
    if (breakers.failureRate > 0 && summary.windowFailureRate > breakers.failureRate) {
      tripBreaker(`failure rate ${(summary.windowFailureRate * 100).toFixed(1)}% exceeds ${(breakers.failureRate * 100).toFixed(1)}%`);
      return;
    }
    if (breakers.offTopicShare > 0 && summary.windowOffTopicShare > breakers.offTopicShare) {
      tripBreaker(`off-topic share ${(summary.windowOffTopicShare * 100).toFixed(1)}% exceeds ${(breakers.offTopicShare * 100).toFixed(1)}%`);
      return;
    }
    const costThreshold = breakers.expectedCostUsd * 3;
    const costTolerance = Math.max(1e-12, Math.abs(costThreshold) * 1e-10);
    if (breakers.expectedCostUsd > 0 && successesIn(outcomeWindow) > 0
        && summary.windowCostPerSucceededStill > costThreshold + costTolerance) {
      tripBreaker(`cost per succeeded still $${summary.windowCostPerSucceededStill.toFixed(4)} exceeds $${(breakers.expectedCostUsd * 3).toFixed(4)}`);
    }
  };

  const startStallWatch = (): void => {
    if (breakers.noAbort || breakers.stallSeconds <= 0 || stallTimer) return;
    const intervalMs = Math.min(1000, Math.max(10, breakers.stallSeconds * 1000 / 10));
    stallTimer = setInterval(() => {
      if (!stopped && inFlight > 0) {
        const elapsed = ((options.clock ?? (() => Date.now()))() - lastResultCompletedAt) / 1000;
        if (elapsed >= breakers.stallSeconds) {
          tripBreaker(`stall for ${formatSeconds(elapsed)}s without a completed result`);
        }
      }
    }, intervalMs);
    stallTimer.unref?.();
  };

  const stopStallWatch = (): void => {
    if (stallTimer) clearInterval(stallTimer);
    stallTimer = undefined;
  };

  type AssetOutcome = {
    entry: TasteWorklistEntry;
    status: 'tagged' | 'failed';
    relevance?: string;
    costUsd: number;
    resultCostUsd: number;
    usage?: VisionUsage;
    repairAttempts: number;
    repairReason?: string;
    normalised: string[];
    retryReason?: string;
    failureClass?: string;
    detail?: string;
    persist: () => Promise<void>;
  };

  const appendFailure = (
    entry: TasteWorklistEntry,
    failureClass: string,
    detail: string,
    costUsd = 0,
    usage?: VisionUsage,
    repairAttempts = 0,
    repairReason?: string,
    resultCostUsd = costUsd,
    normalised: string[] = [],
    retryReason?: string,
  ): AssetOutcome => {
    const clippedDetail = detail.slice(0, 500);
    return {
      entry,
      status: 'failed',
      costUsd,
      resultCostUsd,
      usage,
      repairAttempts,
      repairReason,
      normalised,
      retryReason,
      failureClass,
      detail,
      persist: async () => {
        await writes.enqueue(() => store.appendResult?.(
          entry.assetKey,
          `failed:${failureClass}`,
          resultCostUsd,
          clippedDetail,
          usage,
          repairAttempts,
          repairReason,
          normalised,
          retryReason,
        ));
      },
    };
  };

  const runAsset = async (entry: TasteWorklistEntry): Promise<AssetOutcome> => {
    await writes.enqueue(() => store.appendAttempt?.(entry.assetKey, {
      ...(vocabularyHash != null ? { vocabulary_sha256: vocabularyHash } : {}),
      ...(promptHash != null ? { prompt_sha256: promptHash } : {}),
    }));

    let engineEntry: TasteWorklistEntry = { ...entry };
    try {
      if (entry.mediaKind === 'video') {
        const frames = await runFrames(entry.assetKey, entry.localPath, options.framesDir ?? bookmarkFramesDir(), options.frameOptions);
        const frameObject = frames as FrameExtractionResult & { poster?: string; montage?: string };
        const posterPath = frameObject?.posterPath ?? frameObject?.poster;
        const montagePath = frameObject?.montagePath ?? frameObject?.montage;
        const frameOk = Boolean(frameObject) && (frameObject.status === 'ok' || (!frameObject.status && posterPath && montagePath));
        if (!frameOk) {
          return appendFailure(entry, 'frames', frameObject?.error ?? 'frame extraction failed');
        }
        engineEntry = {
          ...engineEntry,
          posterPath,
          poster_path: posterPath,
          montagePath,
          montage_path: montagePath,
          imagePath: posterPath,
          image_path: posterPath,
        };
      }
      const baseEngineOptions = {
        contract,
        model: profile.model,
        effort: profile.effort,
        engine: profile.engine,
        ...(options.noOutputSchema ? { noOutputSchema: true } : {}),
        outputSchemaState,
      };
      let result: NormalizedEngineResult = { ok: false, costUsd: 0, failure: 'invalid', error: 'vision call failed' };
      let record: JsonObject | undefined;
      let validationError: ValidationIssue | string | undefined;
      let repairReason: string | undefined;
      let repairAttempts = 0;
      let spawnRetryAttempts = 0;
      let retryReason: string | undefined;
      const normalised = new Set<string>();
      let totalCostUsd = 0;
      const totalUsage = emptyUsage();
      let sawUsage = false;
      while (true) {
        result = normalizeEngineResult(await runEngine(engineEntry, {
          ...baseEngineOptions,
          ...(validationError ? { repairError: repairPrompt(validationError) } : {}),
        }));
        totalCostUsd = Number((totalCostUsd + result.costUsd).toFixed(12));
        if (result.retryReason && !retryReason) retryReason = result.retryReason;
        for (const field of result.normalised ?? []) normalised.add(field);
        sawUsage = sawUsage || Boolean(result.usage);
        addUsage(totalUsage, result.usage);

        if (!result.ok || !result.record) {
          if (result.failure === 'spawn' && !result.retryReason && spawnRetryAttempts === 0
              && isCodexStartupFailure(result.error ?? '')) {
            spawnRetryAttempts = 1;
            retryReason = result.error ?? 'Codex startup failure';
            await new Promise<void>((resolve) => setTimeout(resolve, VISION_RETRY_BACKOFF_MS));
            continue;
          }
          if (result.failure === 'invalid' && repairEnabled(options) && repairAttempts === 0) {
            repairAttempts = 1;
            validationError = result.validationError ?? result.error ?? 'vision call returned an invalid record';
            repairReason = result.error ?? result.validationError?.message ?? 'vision call returned an invalid record';
            continue;
          }
          break;
        }

        record = result.record;
        if (isValidationCapable(contract)) {
          try {
            const validated = contract.validateRecordDetailed
              ? contract.validateRecordDetailed(record, entry.mediaKind)
              : { record: contract.validateRecord(record, entry.mediaKind), normalised: [] };
            record = validated.record;
            for (const field of validated.normalised) normalised.add(field);
          } catch (error) {
            if (repairEnabled(options) && repairAttempts === 0) {
              repairAttempts = 1;
              const issue = validationIssue(error);
              validationError = issue ?? (error as Error).message;
              repairReason = issue?.message ?? (error as Error).message;
              continue;
            }
            result = {
              ...result,
              ok: false,
              failure: 'invalid',
              error: (error as Error).message,
            };
            break;
          }
        }
        break;
      }

      const usage = sawUsage || hasUsage(totalUsage) ? totalUsage : undefined;
      if (!result.ok || !record) {
        return appendFailure(
          entry,
          result.failure ?? 'spawn',
          result.error ?? 'vision call failed',
          totalCostUsd,
          usage,
          repairAttempts,
          repairReason,
          totalCostUsd,
          [...normalised],
          retryReason,
        );
      }

      const storedRepairReason = repairAttempts > 0
        ? (repairReason ?? 'unknown validation failure').slice(0, 500)
        : undefined;
      const storedRecord = repairAttempts > 0
        ? { ...record, repair_attempts: repairAttempts, repair_reason: storedRepairReason }
        : record;
      const row: TasteRowInput = {
        asset_key: entry.assetKey,
        bookmark_id: entry.bookmarkId,
        tweet_id: entry.tweetId,
        source_url: entry.sourceUrl,
        local_path: entry.localPath,
        media_kind: entry.mediaKind,
        cover_of: entry.coverOf ?? null,
        pending_mp4: entry.pendingMp4 ? 1 : null,
        record_json: JSON.stringify(storedRecord),
        vocabulary_sha256: vocabularyHash,
        prompt_sha256: promptHash,
        lineage: 'arrival',
        engine: result.engine && result.engine !== profile.engine ? result.engine : profile.label,
        model: profile.model,
        cost_usd: totalCostUsd,
        usage: usage ?? null,
        cost_source: result.costSource ?? null,
        ...(repairAttempts > 0 ? { repair_attempts: repairAttempts } : {}),
        ...(storedRepairReason ? { repair_reason: storedRepairReason } : {}),
        tagged_at: new Date((options.clock ?? (() => Date.now()))()).toISOString(),
      };
      let outcome: AssetOutcome;
      outcome = {
        entry,
        status: 'tagged',
        relevance: valueString(record.relevance),
        costUsd: totalCostUsd,
        resultCostUsd: totalCostUsd,
        usage,
        repairAttempts,
        repairReason: storedRepairReason,
        normalised: [...normalised],
        retryReason,
        persist: async () => {
          try {
            await writes.enqueue(() => store.appendResult?.(
              entry.assetKey,
              'succeeded',
              totalCostUsd,
              null,
              usage,
              repairAttempts,
              storedRepairReason,
              [...normalised],
              retryReason,
            ));
            await writes.enqueue(() => store.upsertRows?.([row], options as unknown as Record<string, unknown>));
          } catch (error) {
            // The paid call is already recorded as succeeded. Keep the save
            // failure visible so the untagged row is retried next run.
            outcome.status = 'failed';
            outcome.resultCostUsd = 0;
            outcome.failureClass = 'spawn';
            outcome.detail = `taste row save failed: ${(error as Error).message}`;
            await appendFailure(entry, 'spawn', outcome.detail).persist();
          }
        },
      };
      return outcome;
    } catch (error) {
      return appendFailure(entry, 'spawn', error instanceof Error ? error.message : String(error));
    }
  };

  const applyOutcome = (index: number, outcome: AssetOutcome): void => {
    observeOutcome(outcome);
    // Workers may already have started a few assets when the ordered result
    // stream trips the circuit. They still finish and persist their provider
    // outcomes, but they are outside the sequential run's summary boundary.
    if (circuitIndex != null && index > circuitIndex) return;
    summary.costUsd = Number((summary.costUsd + outcome.costUsd).toFixed(12));
    if (outcome.usage) {
      summary.inputTokens += outcome.usage.inputTokens;
      summary.cachedInputTokens += outcome.usage.cachedInputTokens;
      summary.outputTokens += outcome.usage.outputTokens;
    }
    if (outcome.status === 'failed') {
      summary.failed += 1;
      streak += 1;
      summary.failureStreak = streak;
      const failureClass = outcome.failureClass ?? 'spawn';
      const detail = outcome.detail ?? 'unknown failure';
      const clippedDetail = detail.slice(0, 500);
      const lineDetail = clippedDetail.replace(/\s+/g, ' ').trim() || 'unknown failure';
      attemptedFailures.set(outcome.entry.assetKey, { path: outcome.entry.localPath, reason: detail });
      process.stderr.write(`  ✗ ${outcome.entry.assetKey} failed:${failureClass}: ${lineDetail}\n`);
    } else {
      if (outcome.repairAttempts > 0) {
        summary.repaired += 1;
        const lineDetail = (outcome.repairReason ?? 'unknown validation failure').replace(/\s+/g, ' ').trim();
        process.stderr.write(`  ↻ ${outcome.entry.assetKey} repaired: ${lineDetail}\n`);
      }
      summary.tagged += 1;
      streak = 0;
      summary.failureStreak = 0;
    }
    if (!breakers.noAbort && breakers.consecutiveFailures > 0 && streak >= breakers.consecutiveFailures) {
      tripBreaker(`${breakers.consecutiveFailures} consecutive failures`, index);
    }
  };

  const pendingOutcomes = new Map<number, {
    outcome: AssetOutcome;
    resolve: () => void;
    reject: (error: unknown) => void;
  }>();
  let nextOutcome = 0;
  let drainingOutcomes = false;
  const drainOutcomes = async (): Promise<void> => {
    if (drainingOutcomes) return;
    drainingOutcomes = true;
    try {
      while (pendingOutcomes.has(nextOutcome)) {
        const index = nextOutcome;
        const pending = pendingOutcomes.get(index);
        if (!pending) break;
        pendingOutcomes.delete(index);
        nextOutcome += 1;
        try {
          await pending.outcome.persist();
          applyOutcome(index, pending.outcome);
          pending.resolve();
        } catch (error) {
          pending.reject(error);
        }
      }
    } finally {
      drainingOutcomes = false;
      if (pendingOutcomes.has(nextOutcome)) void drainOutcomes();
    }
  };
  const applyOutcomeInOrder = (index: number, outcome: AssetOutcome): Promise<void> => new Promise((resolve, reject) => {
    pendingOutcomes.set(index, { outcome, resolve, reject });
    void drainOutcomes();
  });

  const claimCandidate = (): { index: number; entry: TasteWorklistEntry } | undefined => {
    if (stopped) return undefined;
    if (nextCandidate >= candidates.length) return undefined;
    if (startedAssets >= maxAssets) {
      summary.stopReason = 'max_assets';
      stopped = true;
      return undefined;
    }
    if (summary.costUsd >= maxCostUsd) {
      summary.stopReason = 'max_cost';
      stopped = true;
      return undefined;
    }
    const index = nextCandidate;
    nextCandidate += 1;
    startedAssets += 1;
    return { index, entry: candidates[index] };
  };

  if (concurrency > 1) process.stderr.write(`  ${concurrency} in flight\n`);
  const onSignal = (signal: NodeJS.Signals): void => {
    tripBreaker(`received ${signal}`);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const worker = async (): Promise<void> => {
    while (true) {
      const claimed = claimCandidate();
      if (!claimed) return;
      inFlight += 1;
      startStallWatch();
      let outcome: AssetOutcome;
      try {
        outcome = await runAsset(claimed.entry);
      } catch (error) {
        outcome = appendFailure(claimed.entry, 'spawn', error instanceof Error ? error.message : String(error));
      } finally {
        inFlight -= 1;
      }
      await applyOutcomeInOrder(claimed.index, outcome);
    }
  };
  const workerCount = Math.min(concurrency, Math.max(candidates.length, 1));
  try {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } finally {
    stopStallWatch();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }

  if (!stopped && startedAssets >= maxAssets && startedAssets < candidates.length) {
    summary.stopReason = 'max_assets';
  }
  if (!stopped && summary.costUsd >= maxCostUsd && startedAssets < candidates.length) {
    summary.stopReason = 'max_cost';
  }
  await writes.flush();
  if (store.flush) await Promise.resolve(store.flush());
  else if (!options.store) flushTasteStore();

  if (outputSchemaState.rejected) summary.schemaMode = 'fallback';

  const after = store.reconcileAttempts ? await store.reconcileAttempts() : reconciliation;
  const afterRecord = after as AttemptsReconciliation & {
    outcome_unknown?: string[];
    failure_counts?: Map<string, number>;
  };
  const priorRecord = reconciliation as AttemptsReconciliation & { failure_counts?: Map<string, number> };
  const failureCounts = afterRecord.failureCounts ?? afterRecord.failure_counts
    ?? priorRecord.failureCounts ?? priorRecord.failure_counts ?? new Map<string, number>();
  for (const [assetKey, detail] of attemptedFailures) {
    if ((failureCounts.get(assetKey) ?? 0) >= 3) {
      summary.skipProposals.push({
        path: detail.path,
        reason: detail.reason,
        date: new Date((options.clock ?? (() => Date.now()))()).toISOString().slice(0, 10),
      });
    }
  }
  return summary;
}

export { FAILURE_CIRCUIT, DEFAULT_MAX_ASSETS, DEFAULT_MAX_COST_USD };
